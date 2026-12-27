use std::io::{Read, Write};
use std::net::TcpListener;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;
use std::thread;

use er1_ecg_cli::oidc::{discover_managed_oauth, login_with_managed_oauth, LoginOptions, ManagedDiscoveryResult};

fn start_mock_server<F>(handler: F) -> (String, thread::JoinHandle<()>)
where
    F: Fn(&str, &str, &str) -> (u16, Vec<(&'static str, String)>, String) + Send + Sync + 'static,
{
    let listener = TcpListener::bind(("127.0.0.1", 0)).expect("bind mock server");
    let port = listener.local_addr().unwrap().port();
    let base_url = format!("http://127.0.0.1:{port}");
    let handler = Arc::new(handler);
    let handle = thread::spawn(move || {
        for stream in listener.incoming().flatten() {
            let mut stream = stream;
            let mut buf = [0u8; 16384];
            let n = match stream.read(&mut buf) {
                Ok(n) if n > 0 => n,
                _ => continue,
            };
            let req_str = String::from_utf8_lossy(&buf[..n]).into_owned();
            let mut lines = req_str.lines();
            let first = lines.next().unwrap_or("");
            let mut parts = first.split_whitespace();
            let method = parts.next().unwrap_or("GET");
            let target = parts.next().unwrap_or("/");
            let body = req_str
                .split_once("\r\n\r\n")
                .map(|(_, b)| b)
                .unwrap_or("");

            if target == "/__shutdown" {
                let _ = stream.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok");
                break;
            }

            let (status, hdrs, resp_body) = handler(method, target, body);
            let reason = match status {
                200 => "OK",
                400 => "Bad Request",
                401 => "Unauthorized",
                _ => "Status",
            };
            let mut head = format!("HTTP/1.1 {status} {reason}\r\n");
            for (k, v) in hdrs {
                head.push_str(&format!("{k}: {v}\r\n"));
            }
            head.push_str(&format!(
                "Content-Length: {}\r\nConnection: close\r\n\r\n",
                resp_body.len()
            ));
            let _ = stream.write_all(head.as_bytes());
            let _ = stream.write_all(resp_body.as_bytes());
            let _ = stream.flush();
        }
    });
    (base_url, handle)
}

#[test]
fn device_authorization_flow_end_to_end() {
    let poll_count = Arc::new(AtomicUsize::new(0));
    let poll_count_srv = poll_count.clone();
    let base_holder = Arc::new(std::sync::Mutex::new(String::new()));
    let base_srv = base_holder.clone();

    let (base_url, handle) = start_mock_server(move |method, target, body| {
        let base = base_srv.lock().unwrap().clone();
        match (method, target) {
            ("GET", "/api/agent/me") => {
                // First unauthed probe returns 401 + resource_metadata; later authed probe would succeed
                (
                    401,
                    vec![(
                        "Www-Authenticate",
                        format!(
                            "Bearer resource_metadata=\"{base}/.well-known/cloudflare-access-protected-resource/\""
                        ),
                    )],
                    r#"{"error":"missing_access_jwt"}"#.to_string(),
                )
            }
            ("GET", "/.well-known/cloudflare-access-protected-resource/") => (
                200,
                vec![("Content-Type", "application/json".to_string())],
                serde_json::json!({
                    "resource": base,
                    "authorization_servers": [base]
                })
                .to_string(),
            ),
            ("GET", "/.well-known/oauth-authorization-server") => (
                200,
                vec![("Content-Type", "application/json".to_string())],
                serde_json::json!({
                    "issuer": base,
                    "authorization_endpoint": format!("{base}/authorize"),
                    "token_endpoint": format!("{base}/token"),
                    "device_authorization_endpoint": format!("{base}/device_authorization"),
                    "registration_endpoint": format!("{base}/register"),
                    "revocation_endpoint": format!("{base}/revoke")
                })
                .to_string(),
            ),
            ("POST", "/register") => {
                assert!(body.contains("urn:ietf:params:oauth:grant-type:device_code"));
                (
                    200,
                    vec![("Content-Type", "application/json".to_string())],
                    serde_json::json!({ "client_id": "dyn-device-client-1" }).to_string(),
                )
            }
            ("POST", "/device_authorization") => {
                assert!(body.contains("client_id=dyn-device-client-1"));
                assert!(body.contains("resource="));
                (
                    200,
                    vec![("Content-Type", "application/json".to_string())],
                    serde_json::json!({
                        "device_code": "dev-code-xyz",
                        "user_code": "ABCD-EFGH",
                        "verification_uri": format!("{base}/device"),
                        "verification_uri_complete": format!("{base}/device?user_code=ABCD-EFGH"),
                        "expires_in": 60,
                        "interval": 1
                    })
                    .to_string(),
                )
            }
            ("POST", "/token") => {
                assert!(body.contains("grant_type=urn%3Aietf%3Aparams%3Aoauth%3Agrant-type%3Adevice_code"));
                assert!(body.contains("device_code=dev-code-xyz"));
                let n = poll_count_srv.fetch_add(1, Ordering::SeqCst);
                if n == 0 {
                    (
                        400,
                        vec![("Content-Type", "application/json".to_string())],
                        r#"{"error":"authorization_pending"}"#.to_string(),
                    )
                } else {
                    (
                        200,
                        vec![("Content-Type", "application/json".to_string())],
                        serde_json::json!({
                            "access_token": "eyJhbGciOiJSUzI1NiJ9.eyJlbWFpbCI6InVzZXJAZXhhbXBsZS5jb20iLCJzdWIiOiJ1MSIsImV4cCI6MTk5OTk5OTk5OX0.sig",
                            "refresh_token": "rt-1year-token",
                            "expires_in": 900,
                            "token_type": "Bearer"
                        })
                        .to_string(),
                    )
                }
            }
            _ => (404, vec![], "not found".to_string()),
        }
    });
    *base_holder.lock().unwrap() = base_url.clone();

    let tmp = tempfile::tempdir().unwrap();
    let auth_file = tmp.path().join("oauth.json");
    std::env::set_var("ER1_AUTH_FILE", &auth_file);

    // 1. Discovery sees device_authorization_endpoint
    let disc = discover_managed_oauth(&base_url).unwrap();
    match disc {
        ManagedDiscoveryResult::Managed { as_meta, .. } => {
            assert_eq!(
                as_meta.device_authorization_endpoint.as_deref(),
                Some(format!("{base_url}/device_authorization").as_str())
            );
        }
        _ => panic!("expected Managed discovery"),
    }

    // 2. Login automatically selects Device Flow, polls through authorization_pending, saves creds
    let creds = login_with_managed_oauth(LoginOptions {
        url: base_url.clone(),
        no_browser: true,
        timeout_sec: Some(30),
        ..LoginOptions::default()
    })
    .unwrap();
    assert_eq!(creds.client_id, "dyn-device-client-1");
    assert_eq!(creds.refresh_token.as_deref(), Some("rt-1year-token"));
    assert_eq!(creds.email.as_deref(), Some("user@example.com"));
    assert!(auth_file.exists());
    assert!(poll_count.load(Ordering::SeqCst) >= 2);

    // Shut down mock server cleanly
    let _ = reqwest::blocking::get(format!("{base_url}/__shutdown"));
    let _ = handle.join();
}
