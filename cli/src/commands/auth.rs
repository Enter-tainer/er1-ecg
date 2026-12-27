use chrono::Utc;
use clap::{Args, Subcommand};
use serde::Serialize;
use serde_json::Value;

use crate::commands::GlobalOpts;
use crate::config::{
    get_credentials_path, load_credentials, normalize_base_url, remove_credentials,
};
use crate::error::{CliError, Result};
use crate::http::{http_request, HttpRequestInit};
use crate::oidc::{
    decode_jwt_payload, login_with_managed_oauth, refresh_credentials, revoke_credentials,
    LoginOptions,
};
use crate::output::{to_iso_utc, write_json};

#[derive(Debug, Clone, Subcommand)]
pub enum AuthSubcmd {
    /// Log in via Cloudflare Access Managed OAuth (Device Flow RFC 8628 by default, or --pkce)
    Login(AuthLoginArgs),
    /// Check current authentication session status
    Status,
    /// Print current access token (auto-refreshing if expired)
    Token,
    /// Revoke remote token (if supported) and remove local credentials
    Logout,
}

#[derive(Debug, Clone, Default, Args)]
pub struct AuthLoginArgs {
    /// Force legacy PKCE localhost-callback flow instead of Device Authorization (RFC 8628)
    #[arg(long)]
    pub pkce: bool,
    /// Legacy manual copy-paste callback URL mode (implies --pkce)
    #[arg(long)]
    pub manual: bool,
    /// Do not automatically open the browser (still prints verification URL + code)
    #[arg(long = "no-browser")]
    pub no_browser: bool,
    /// Loopback callback port (only used with --pkce)
    #[arg(long)]
    pub port: Option<u16>,
    #[arg(long = "redirect-host")]
    pub redirect_host: Option<String>,
    #[arg(long = "redirect-uri")]
    pub redirect_uri: Option<String>,
    #[arg(long)]
    pub resource: Option<String>,
    #[arg(long)]
    pub scope: Option<String>,
    #[arg(long = "client-id")]
    pub client_id: Option<String>,
}

fn env_trimmed(key: &str) -> Option<String> {
    std::env::var(key)
        .ok()
        .map(|v| v.trim().to_string())
        .filter(|v| !v.is_empty())
}

fn write_error_json(error: &str, message: &str, pretty: bool) -> Result<()> {
    let obj = serde_json::json!({ "error": error, "message": message });
    write_json(&obj, pretty)
}

#[derive(Serialize)]
struct LoginSummary {
    authenticated: bool,
    url: String,
    resource: String,
    email: Option<String>,
    sub: Option<String>,
    expires_at: i64,
    expires_iso: String,
    has_refresh_token: bool,
    credentials_path: String,
}

#[derive(Serialize)]
struct CredentialsStatusOutput {
    authenticated: bool,
    source: &'static str,
    url: String,
    resource: String,
    email: Option<String>,
    sub: Option<String>,
    expires_at: i64,
    expires_iso: Option<String>,
    seconds_remaining: i64,
    has_refresh_token: bool,
    refreshed: bool,
    credentials_path: String,
}

pub fn run(cmd: &AuthSubcmd, global: &GlobalOpts) -> Result<i32> {
    let json_mode = global.json_mode();
    let pretty = global.pretty;
    let credentials_path = get_credentials_path().to_string_lossy().into_owned();

    match cmd {
        AuthSubcmd::Login(args) => {
            let target_url = global
                .url
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string)
                .or_else(|| env_trimmed("ER1_URL"))
                .or_else(|| load_credentials().map(|c| c.url).filter(|u| !u.is_empty()));
            let Some(target_url) = target_url else {
                return Err(CliError::Message(
                    "Missing target URL. Pass `--url https://<your-ecg-host>` or set ER1_URL."
                        .to_string(),
                ));
            };

            let creds = login_with_managed_oauth(LoginOptions {
                url: target_url,
                port: args.port,
                redirect_host: args.redirect_host.clone(),
                redirect_uri: args.redirect_uri.clone(),
                resource: args.resource.clone(),
                scope: args.scope.clone(),
                pkce: args.pkce,
                manual: args.manual,
                no_browser: args.no_browser,
                timeout_sec: None,
                client_id: args.client_id.clone(),
            })?;

            let summary = LoginSummary {
                authenticated: true,
                url: creds.url.clone(),
                resource: creds.resource.clone(),
                email: creds.email.clone(),
                sub: creds.sub.clone(),
                expires_at: creds.expires_at,
                expires_iso: to_iso_utc(creds.expires_at),
                has_refresh_token: creds
                    .refresh_token
                    .as_deref()
                    .is_some_and(|t| !t.is_empty()),
                credentials_path,
            };
            if json_mode {
                write_json(&summary, pretty)?;
            } else {
                let email_part = summary
                    .email
                    .as_deref()
                    .map(|e| format!(" as {e}"))
                    .unwrap_or_default();
                println!(
                    "Logged in to {}{}\nToken expires: {} (refresh_token: {})\nCredentials saved: {}",
                    summary.url,
                    email_part,
                    summary.expires_iso,
                    if summary.has_refresh_token { "yes" } else { "no" },
                    summary.credentials_path
                );
            }
            Ok(0)
        }
        AuthSubcmd::Token => {
            if let Some(env_token) = env_trimmed("ER1_TOKEN") {
                if json_mode {
                    write_json(
                        &serde_json::json!({
                            "access_token": env_token,
                            "source": "env:ER1_TOKEN"
                        }),
                        pretty,
                    )?;
                } else {
                    println!("{env_token}");
                }
                return Ok(0);
            }

            let Some(mut creds) = load_credentials() else {
                let msg = "Not logged in. Run `er1 auth login --url https://<your-ecg-host>`.";
                if json_mode {
                    write_error_json("auth_required", msg, pretty)?;
                } else {
                    eprintln!("{msg}");
                }
                return Ok(2);
            };

            let now_sec = Utc::now().timestamp();
            if now_sec >= creds.expires_at - 60 {
                let has_refresh = creds
                    .refresh_token
                    .as_deref()
                    .is_some_and(|t| !t.is_empty());
                if !has_refresh {
                    let msg = format!(
                        "Session expired and no refresh_token is available. Run `er1 auth login --url {}`.",
                        creds.url
                    );
                    if json_mode {
                        write_error_json("auth_required", &msg, pretty)?;
                    } else {
                        eprintln!("{msg}");
                    }
                    return Ok(2);
                }
                creds = refresh_credentials(&creds)?;
            }

            if json_mode {
                write_json(
                    &serde_json::json!({
                        "access_token": creds.access_token,
                        "expires_at": creds.expires_at,
                        "expires_iso": to_iso_utc(creds.expires_at),
                        "url": creds.url
                    }),
                    pretty,
                )?;
            } else {
                println!("{}", creds.access_token);
            }
            Ok(0)
        }
        AuthSubcmd::Status => {
            let url_flag = global
                .url
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string)
                .or_else(|| env_trimmed("ER1_URL"));

            if let Some(env_token) = env_trimmed("ER1_TOKEN") {
                let payload = decode_jwt_payload(&env_token);
                let exp = payload
                    .as_ref()
                    .and_then(|v| v.get("exp"))
                    .and_then(|v| v.as_f64())
                    .map(|n| n as i64);
                let now_sec = Utc::now().timestamp();
                let authenticated = exp.is_none_or(|e| now_sec < e);
                let url = match url_flag.as_deref() {
                    Some(raw) => Some(normalize_base_url(raw)?),
                    None => None,
                };
                let email = payload
                    .as_ref()
                    .and_then(|v| v.get("email"))
                    .and_then(Value::as_str)
                    .map(str::to_string);
                let sub = payload
                    .as_ref()
                    .and_then(|v| v.get("sub"))
                    .and_then(Value::as_str)
                    .map(str::to_string);
                if json_mode {
                    write_json(
                        &serde_json::json!({
                            "authenticated": authenticated,
                            "source": "env:ER1_TOKEN",
                            "url": url,
                            "email": email,
                            "sub": sub,
                            "expires_at": exp,
                            "expires_iso": exp.filter(|&e| e != 0).map(to_iso_utc)
                        }),
                        pretty,
                    )?;
                } else {
                    let id = email.as_deref().or(sub.as_deref()).unwrap_or("token");
                    println!("Authenticated via ER1_TOKEN ({id})");
                }
                return Ok(if authenticated { 0 } else { 2 });
            }

            let Some(mut creds) = load_credentials() else {
                if let Some(raw_url) = url_flag.as_deref() {
                    if let Ok(base_url) = normalize_base_url(raw_url) {
                        let mut headers = std::collections::HashMap::new();
                        headers.insert("Accept".to_string(), "application/json".to_string());
                        if let Ok(resp) = http_request(
                            &format!("{base_url}/api/agent/me"),
                            HttpRequestInit {
                                method: "GET".to_string(),
                                headers,
                                body: None,
                                follow_redirects: false,
                                timeout_ms: 5_000,
                                attempts: 1,
                            },
                        ) {
                            if resp.status == 200 {
                                if let Ok(cfg) = resp.json::<Value>() {
                                    if cfg
                                        .get("local_dev")
                                        .and_then(|v| v.as_bool())
                                        .unwrap_or(false)
                                    {
                                        if json_mode {
                                            write_json(
                                                &serde_json::json!({
                                                    "authenticated": true,
                                                    "source": "local_dev",
                                                    "url": base_url,
                                                    "email": "dev@localhost",
                                                    "local_dev": true
                                                }),
                                                pretty,
                                            )?;
                                        } else {
                                            println!(
                                                "Target {base_url} is running in local dev mode (no Cloudflare Access auth required)."
                                            );
                                        }
                                        return Ok(0);
                                    }
                                }
                            }
                        }
                    }
                }

                let msg = "Not logged in. Run `er1 auth login --url https://<your-ecg-host>`.";
                if json_mode {
                    write_json(
                        &serde_json::json!({
                            "authenticated": false,
                            "error": "auth_required",
                            "message": msg,
                            "credentials_path": credentials_path
                        }),
                        pretty,
                    )?;
                } else {
                    println!("{msg}");
                }
                return Ok(2);
            };

            let now_sec = Utc::now().timestamp();
            let mut refreshed = false;
            let has_refresh = creds
                .refresh_token
                .as_deref()
                .is_some_and(|t| !t.is_empty());
            if now_sec >= creds.expires_at - 60 && has_refresh {
                if let Ok(updated) = refresh_credentials(&creds) {
                    creds = updated;
                    refreshed = true;
                }
            }

            let exp = creds.expires_at;
            let valid = now_sec < exp;
            let status_obj = CredentialsStatusOutput {
                authenticated: valid,
                source: "credentials_file",
                url: creds.url.clone(),
                resource: creds.resource.clone(),
                email: creds.email.clone(),
                sub: creds.sub.clone(),
                expires_at: exp,
                expires_iso: if exp != 0 {
                    Some(to_iso_utc(exp))
                } else {
                    None
                },
                seconds_remaining: (exp - now_sec).max(0),
                has_refresh_token: has_refresh,
                refreshed,
                credentials_path,
            };

            if json_mode {
                write_json(&status_obj, pretty)?;
            } else {
                let account = creds
                    .email
                    .as_deref()
                    .or(creds.sub.as_deref())
                    .unwrap_or("(unknown)");
                println!(
                    "Status   : {}\nServer   : {}\nAccount  : {}\nExpires  : {} ({}s remaining)\nRefresh  : {}",
                    if valid { "authenticated" } else { "expired" },
                    creds.url,
                    account,
                    status_obj.expires_iso.as_deref().unwrap_or("null"),
                    status_obj.seconds_remaining,
                    if status_obj.has_refresh_token { "available" } else { "none" }
                );
            }
            Ok(if valid { 0 } else { 2 })
        }
        AuthSubcmd::Logout => {
            let existing = load_credentials();
            let revoked = existing.as_ref().is_some_and(revoke_credentials);
            let removed = remove_credentials();
            if json_mode {
                write_json(
                    &serde_json::json!({
                        "logged_out": true,
                        "revoked": revoked,
                        "removed_credentials": removed,
                        "credentials_path": credentials_path
                    }),
                    pretty,
                )?;
            } else if removed {
                println!(
                    "Logged out (removed {}{}).",
                    credentials_path,
                    if revoked { ", revoked remote token" } else { "" }
                );
            } else {
                println!("Already logged out (no credentials file found).");
            }
            Ok(0)
        }
    }
}
