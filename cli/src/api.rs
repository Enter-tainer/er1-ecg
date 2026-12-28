use std::collections::HashMap;
use std::fs;
use std::path::PathBuf;
use std::sync::Mutex;

use chrono::Utc;
use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};

use crate::config::{get_blob_cache_dir, load_credentials, normalize_base_url, StoredCredentials};
use crate::error::{CliError, Result};
use crate::http::{http_request, HttpRequestInit, HttpResponse};
use crate::oidc::refresh_credentials;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct FileRow {
    pub record_id: String,
    pub layer: String,
    pub tbl: Option<String>,
    pub key: String,
    pub rows: Option<i64>,
    pub bytes: Option<i64>,
    pub t0: Option<String>,
    pub t_end: Option<String>,
    pub version: Option<String>,
    pub etag: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RecordRow {
    pub record_id: String,
    pub t0: String,
    pub t_end: String,
    pub n_samples: i64,
    pub duration_h: f64,
    pub n_valid: Option<i64>,
    pub valid_pct: Option<f64>,
    pub n_rr: Option<i64>,
    pub n_nn: Option<i64>,
    pub mean_sqi: Option<f64>,
    pub signal_version: String,
    pub events_version: Option<String>,
    pub metrics_version: Option<String>,
    pub source: String,
    pub published_at: i64,
    #[serde(default)]
    pub compacted_at: Option<i64>,
    #[serde(default)]
    pub files: Vec<FileRow>,
}

#[derive(Debug, Clone, Default)]
pub struct CatalogSnapshot {
    pub records: Vec<RecordRow>,
    pub files: Vec<FileRow>,
}

impl CatalogSnapshot {
    /// Return all files (compacted partitioned files + uncompacted per-record files)
    /// matching `(layer, tbl)` and overlapping `[start_sec, end_sec)` when provided.
    pub fn files_covering(
        &self,
        layer: &str,
        tbl: Option<&str>,
        range_sec: Option<(f64, f64)>,
    ) -> Vec<FileRow> {
        let mut out = Vec::new();
        let mut seen = std::collections::HashSet::new();

        let mut push_if = |f: &FileRow, fallback_rec: Option<&RecordRow>| {
            if f.layer != layer {
                return;
            }
            match tbl {
                Some(t) => {
                    if f.tbl.as_deref() != Some(t) {
                        return;
                    }
                }
                None if layer == "events" && f.tbl.as_deref().is_some_and(|s| !s.is_empty()) => {
                    return;
                }
                None => {}
            }
            if !seen.insert(f.key.clone()) {
                return;
            }
            if let Some((start_sec, end_sec)) = range_sec {
                if let Some((a, b)) = file_span_sec(f, fallback_rec) {
                    if !(a < end_sec && b >= start_sec) {
                        return;
                    }
                }
            }
            out.push(f.clone());
        };

        for f in &self.files {
            push_if(f, None);
        }
        for r in &self.records {
            for f in &r.files {
                push_if(f, Some(r));
            }
        }
        out
    }
}

fn file_span_sec(f: &FileRow, fallback_rec: Option<&RecordRow>) -> Option<(f64, f64)> {
    let parse_iso = |s: &str| chrono::DateTime::parse_from_rfc3339(s).ok().map(|dt| dt.timestamp_millis() as f64 / 1000.0);
    if let (Some(a), Some(b)) = (
        f.t0.as_deref().and_then(parse_iso),
        f.t_end.as_deref().and_then(parse_iso),
    ) {
        return Some((a, b));
    }
    if let Some(pos) = f.key.find("/day=") {
        let part = &f.key[pos + 5..];
        if part.len() >= 10 {
            if let Ok(d) = chrono::NaiveDate::parse_from_str(&part[..10], "%Y-%m-%d") {
                let (a, b) = crate::output::day_bounds_shanghai(d);
                return Some((a, b));
            }
        }
    }
    if let Some(pos) = f.key.find("/month=") {
        let part = &f.key[pos + 7..];
        if part.len() >= 7 {
            if let (Ok(y), Ok(m)) = (part[0..4].parse::<i32>(), part[5..7].parse::<u32>()) {
                if let Some(d0) = chrono::NaiveDate::from_ymd_opt(y, m, 1) {
                    let (ny, nm) = if m == 12 { (y + 1, 1) } else { (y, m + 1) };
                    if let Some(d1) = chrono::NaiveDate::from_ymd_opt(ny, nm, 1) {
                        let (a, _) = crate::output::day_bounds_shanghai(d0);
                        let (b, _) = crate::output::day_bounds_shanghai(d1);
                        return Some((a, b));
                    }
                }
            }
        }
    }
    if let Some(rec) = fallback_rec {
        if let (Some(a), Some(b)) = (parse_iso(&rec.t0), parse_iso(&rec.t_end)) {
            return Some((a, b));
        }
    }
    None
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RecordsPage {
    pub records: Vec<RecordRow>,
    #[serde(default)]
    pub files: Vec<FileRow>,
    pub count: usize,
    pub total: usize,
    pub limit: usize,
    pub offset: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DailyListResponse {
    pub rows: Vec<serde_json::Map<String, Value>>,
    pub count: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SleepNight {
    pub night: String,
    pub in_bed_start: Option<String>,
    pub in_bed_end: Option<String>,
    pub sleep_start: Option<String>,
    pub sleep_end: Option<String>,
    pub tst_min: Option<i64>,
    pub waso_min: Option<i64>,
    pub efficiency: Option<f64>,
    pub deep_min: Option<i64>,
    pub core_min: Option<i64>,
    pub rem_min: Option<i64>,
    pub unspecified_min: Option<i64>,
    pub awake_min: Option<i64>,
    #[serde(default)]
    pub staged: bool,
    pub source: Option<String>,
    pub source_name: Option<String>,
    #[serde(default)]
    pub segments: Vec<[i64; 3]>,
    pub tz: Option<String>,
    pub device: Option<String>,
    #[serde(default)]
    pub captured_at: i64,
    #[serde(default)]
    pub synced_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SleepNightsResponse {
    pub nights: Vec<SleepNight>,
    pub count: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkoutRow {
    pub uuid: String,
    pub start_ts: f64,
    pub end_ts: f64,
    pub activity_type: i64,
    pub duration_s: f64,
    pub source: String,
    pub source_name: Option<String>,
    #[serde(default)]
    pub captured_at: i64,
    #[serde(default)]
    pub synced_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct WorkoutsResponse {
    pub workouts: Vec<WorkoutRow>,
    pub count: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AgentSqlMeta {
    pub duration_ms: Option<f64>,
    pub rows_read: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AgentSqlResponse {
    pub ok: bool,
    pub rows: Vec<serde_json::Map<String, Value>>,
    pub columns: Vec<String>,
    pub count: usize,
    pub truncated: bool,
    #[serde(default)]
    pub meta: Option<AgentSqlMeta>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PutObjectResponse {
    pub key: String,
    pub size: usize,
    pub etag: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CompactionInputSpec {
    pub record_id: String,
    pub key: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub etag: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CompactionOutputSpec {
    pub layer: String,
    pub tbl: Option<String>,
    pub key: String,
    pub rows: Option<i64>,
    pub bytes: i64,
    pub t0: String,
    pub t_end: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub version: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub etag: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CompactionRecordUpdate {
    pub record_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub events_version: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub metrics_version: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub n_rr: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub n_nn: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub mean_sqi: Option<f64>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct CompactionCommitBody {
    pub inputs: Vec<CompactionInputSpec>,
    pub outputs: Vec<CompactionOutputSpec>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub compacted_records: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub record_updates: Vec<CompactionRecordUpdate>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CompactionCommitResponse {
    pub deleted_files: usize,
    pub inserted_files: usize,
    pub compacted_records: usize,
    #[serde(default)]
    pub updated_records: usize,
    pub deleted_r2_objects: usize,
    #[serde(default)]
    pub r2_delete_errors: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ResetDerivedResponse {
    pub deleted_files: usize,
    pub deleted_r2_objects: usize,
    pub cleared_daily: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct UpsertDailyResponse {
    pub days: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct ClearCacheResult {
    pub cache_dir: String,
    pub removed_files: usize,
}

struct ClientState {
    creds: Option<StoredCredentials>,
    local_dev_checked: bool,
    is_local_dev: bool,
}

pub struct Er1Client {
    base_url: String,
    explicit_token: Option<String>,
    state: Mutex<ClientState>,
}

fn env_trimmed(key: &str) -> Option<String> {
    std::env::var(key)
        .ok()
        .map(|v| v.trim().to_string())
        .filter(|v| !v.is_empty())
}

fn trim_nonempty(value: Option<&str>) -> Option<String> {
    value
        .map(str::trim)
        .filter(|v| !v.is_empty())
        .map(str::to_string)
}

impl Er1Client {
    pub fn new(url_opt: Option<&str>, token_opt: Option<&str>) -> Result<Self> {
        let creds = load_credentials();
        let explicit_token = trim_nonempty(token_opt).or_else(|| env_trimmed("ER1_TOKEN"));
        let raw_url = trim_nonempty(url_opt)
            .or_else(|| env_trimmed("ER1_URL"))
            .or_else(|| creds.as_ref().map(|c| c.url.clone()))
            .ok_or_else(|| {
                CliError::auth_required(
                    "Not logged in and no --url / ER1_URL configured. Run `er1 auth login --url https://<your-ecg-host>`.",
                )
            })?;
        let base_url = normalize_base_url(&raw_url)?;
        Ok(Self {
            base_url,
            explicit_token,
            state: Mutex::new(ClientState {
                creds,
                local_dev_checked: false,
                is_local_dev: false,
            }),
        })
    }

    pub fn base_url(&self) -> &str {
        &self.base_url
    }

    fn detect_local_dev(&self) -> bool {
        let mut st = self.state.lock().unwrap();
        if st.local_dev_checked {
            return st.is_local_dev;
        }
        st.local_dev_checked = true;
        drop(st);

        let mut headers = HashMap::new();
        headers.insert("Accept".to_string(), "application/json".to_string());
        let ok_dev = http_request(
            &format!("{}/api/agent/me", self.base_url),
            HttpRequestInit {
                method: "GET".to_string(),
                headers,
                body: None,
                follow_redirects: false,
                timeout_ms: 5_000,
                attempts: 1,
            },
        )
        .ok()
        .filter(|r| r.status == 200)
        .and_then(|r| r.json::<Value>().ok())
        .is_some_and(|v| v.get("local_dev").and_then(|x| x.as_bool()).unwrap_or(false));

        let mut st = self.state.lock().unwrap();
        st.is_local_dev = ok_dev;
        ok_dev
    }

    fn resolve_bearer(&self, force_refresh: bool) -> Result<Option<String>> {
        if let Some(tok) = &self.explicit_token {
            return Ok(Some(tok.clone()));
        }

        let creds_opt = { self.state.lock().unwrap().creds.clone() };
        let Some(creds) = creds_opt else {
            if self.detect_local_dev() {
                return Ok(None);
            }
            return Err(CliError::auth_required(format!(
                "Not logged in. Run `er1 auth login --url {}`.",
                self.base_url
            )));
        };

        // Credentials only apply if they match the target origin
        let target_origin = url::Url::parse(&self.base_url)
            .ok()
            .map(|u| u.origin().ascii_serialization());
        let cred_origin = url::Url::parse(&creds.url)
            .ok()
            .map(|u| u.origin().ascii_serialization());
        if target_origin != cred_origin {
            if self.detect_local_dev() {
                return Ok(None);
            }
            return Err(CliError::auth_required(format!(
                "Stored credentials are for {}, not {}. Run `er1 auth login --url {}`.",
                creds.url, self.base_url, self.base_url
            )));
        }

        let now_sec = Utc::now().timestamp();
        let needs_refresh = force_refresh || now_sec >= creds.expires_at - 60;
        if needs_refresh {
            let has_refresh = creds
                .refresh_token
                .as_deref()
                .is_some_and(|t| !t.is_empty());
            if !has_refresh {
                return Err(CliError::auth_required(format!(
                    "Session expired. Run `er1 auth login --url {}`.",
                    self.base_url
                )));
            }
            match refresh_credentials(&creds) {
                Ok(updated) => {
                    let tok = updated.access_token.clone();
                    self.state.lock().unwrap().creds = Some(updated);
                    return Ok(Some(tok));
                }
                Err(e) => {
                    return Err(CliError::auth_required(format!(
                        "Session refresh failed ({e}). Run `er1 auth login --url {}`.",
                        self.base_url
                    )));
                }
            }
        }

        Ok(Some(creds.access_token))
    }

    fn authed_request(
        &self,
        method: &str,
        path_and_query: &str,
        accept: &str,
        body: Option<Vec<u8>>,
        extra_headers: Option<&HashMap<String, String>>,
    ) -> Result<HttpResponse> {
        let url = format!("{}{}", self.base_url, path_and_query);
        for attempt in 0..2 {
            let token = self.resolve_bearer(attempt == 1)?;
            let mut headers = HashMap::new();
            headers.insert("Accept".to_string(), accept.to_string());
            if let Some(tok) = token {
                headers.insert("Authorization".to_string(), format!("Bearer {tok}"));
            }
            if let Some(extra) = extra_headers {
                for (k, v) in extra {
                    headers.insert(k.clone(), v.clone());
                }
            }
            let resp = http_request(
                &url,
                HttpRequestInit {
                    method: method.to_string(),
                    headers,
                    body: body.clone(),
                    follow_redirects: false,
                    timeout_ms: 30_000,
                    attempts: 2,
                },
            )?;
            if resp.status == 401 || (300..400).contains(&resp.status) {
                let can_retry = attempt == 0
                    && self.explicit_token.is_none()
                    && self
                        .state
                        .lock()
                        .unwrap()
                        .creds
                        .as_ref()
                        .and_then(|c| c.refresh_token.as_deref())
                        .is_some_and(|t| !t.is_empty());
                if can_retry {
                    continue;
                }
                return Err(CliError::auth_required(format!(
                    "Authentication required or session expired (HTTP {}). Run `er1 auth login --url {}`.",
                    resp.status, self.base_url
                )));
            }
            return Ok(resp);
        }
        Err(CliError::auth_required("Authentication failed"))
    }

    fn parse_json_response<T: DeserializeOwned>(&self, path_and_query: &str, resp: HttpResponse) -> Result<T> {
        if !resp.ok() {
            let text = resp.text();
            let (code, msg) = serde_json::from_str::<Value>(&text)
                .ok()
                .map(|v| {
                    let c = v
                        .get("code")
                        .and_then(|x| x.as_str())
                        .unwrap_or("api_error")
                        .to_string();
                    let m = v
                        .get("error")
                        .or_else(|| v.get("message"))
                        .and_then(|x| x.as_str())
                        .unwrap_or(&text)
                        .to_string();
                    (c, m)
                })
                .unwrap_or_else(|| ("api_error".to_string(), text));
            return Err(CliError::api(resp.status, code, msg));
        }
        resp.json::<T>().map_err(|e| {
            CliError::Message(format!(
                "Failed to parse JSON from {path_and_query}: {e}"
            ))
        })
    }

    fn get_json<T: DeserializeOwned>(&self, path_and_query: &str) -> Result<T> {
        let resp = self.authed_request("GET", path_and_query, "application/json", None, None)?;
        self.parse_json_response(path_and_query, resp)
    }

    pub fn run_sql(
        &self,
        sql: &str,
        params: &[Value],
        limit: Option<usize>,
    ) -> Result<AgentSqlResponse> {
        let mut payload = serde_json::Map::new();
        payload.insert("sql".to_string(), Value::String(sql.to_string()));
        if !params.is_empty() {
            payload.insert("params".to_string(), Value::Array(params.to_vec()));
        }
        if let Some(lim) = limit {
            payload.insert("limit".to_string(), Value::Number((lim as u64).into()));
        }
        let body = serde_json::to_vec(&payload)
            .map_err(|e| CliError::Message(format!("Failed to serialize SQL request: {e}")))?;
        let mut extra = HashMap::new();
        extra.insert("Content-Type".to_string(), "application/json".to_string());
        let resp = self.authed_request(
            "POST",
            "/api/agent/sql",
            "application/json",
            Some(body),
            Some(&extra),
        )?;
        self.parse_json_response("/api/agent/sql", resp)
    }

    pub fn list_records(&self, limit: usize, offset: usize) -> Result<RecordsPage> {
        self.get_json(&format!("/api/records?limit={limit}&offset={offset}"))
    }

    pub fn list_catalog_all(&self) -> Result<CatalogSnapshot> {
        let mut records = Vec::new();
        let mut shared_files = Vec::new();
        let mut offset = 0usize;
        let limit = 200usize;
        loop {
            let page = self.list_records(limit, offset)?;
            if offset == 0 {
                shared_files = page.files;
            }
            let got = page.records.len();
            records.extend(page.records);
            offset += got;
            if got == 0 || records.len() >= page.total {
                break;
            }
        }
        Ok(CatalogSnapshot {
            records,
            files: shared_files,
        })
    }

    pub fn list_all_records(&self) -> Result<Vec<RecordRow>> {
        Ok(self.list_catalog_all()?.records)
    }

    pub fn put_object(&self, key: &str, bytes: Vec<u8>) -> Result<PutObjectResponse> {
        let clean = key.trim_start_matches('/');
        let encoded_path = clean
            .split('/')
            .map(|seg| url::form_urlencoded::byte_serialize(seg.as_bytes()).collect::<String>())
            .collect::<Vec<_>>()
            .join("/");
        let path = format!("/api/obj/{encoded_path}");
        let mut extra = HashMap::new();
        extra.insert(
            "Content-Type".to_string(),
            "application/octet-stream".to_string(),
        );
        let resp = self.authed_request(
            "PUT",
            &path,
            "application/json",
            Some(bytes),
            Some(&extra),
        )?;
        self.parse_json_response(&path, resp)
    }

    pub fn commit_compaction(
        &self,
        body: &CompactionCommitBody,
    ) -> Result<CompactionCommitResponse> {
        let bytes = serde_json::to_vec(body)
            .map_err(|e| CliError::Message(format!("Failed to serialize compaction commit: {e}")))?;
        let mut extra = HashMap::new();
        extra.insert("Content-Type".to_string(), "application/json".to_string());
        let resp = self.authed_request(
            "POST",
            "/api/compaction/commit",
            "application/json",
            Some(bytes),
            Some(&extra),
        )?;
        self.parse_json_response("/api/compaction/commit", resp)
    }

    pub fn reset_derived(&self, include_daily: bool) -> Result<ResetDerivedResponse> {
        let payload = serde_json::json!({
            "confirm": "RESET_DERIVED",
            "include_daily": include_daily
        });
        let bytes = serde_json::to_vec(&payload)
            .map_err(|e| CliError::Message(format!("Failed to serialize reset request: {e}")))?;
        let mut extra = HashMap::new();
        extra.insert("Content-Type".to_string(), "application/json".to_string());
        let resp = self.authed_request(
            "POST",
            "/api/compaction/reset-derived",
            "application/json",
            Some(bytes),
            Some(&extra),
        )?;
        self.parse_json_response("/api/compaction/reset-derived", resp)
    }

    pub fn upsert_daily(&self, rows: &[Value]) -> Result<UpsertDailyResponse> {
        let payload = serde_json::json!({ "days": rows });
        let bytes = serde_json::to_vec(&payload)
            .map_err(|e| CliError::Message(format!("Failed to serialize daily upsert: {e}")))?;
        let mut extra = HashMap::new();
        extra.insert("Content-Type".to_string(), "application/json".to_string());
        let resp = self.authed_request(
            "POST",
            "/api/daily",
            "application/json",
            Some(bytes),
            Some(&extra),
        )?;
        self.parse_json_response("/api/daily", resp)
    }

    pub fn get_record(&self, rid: &str) -> Result<RecordRow> {
        self.get_json(&format!("/api/records/{rid}"))
    }

    pub fn list_daily(
        &self,
        from: Option<&str>,
        to: Option<&str>,
        extra: bool,
    ) -> Result<DailyListResponse> {
        let mut q = Vec::new();
        if let Some(f) = from {
            q.push(format!("from={f}"));
        }
        if let Some(t) = to {
            q.push(format!("to={t}"));
        }
        if extra {
            q.push("extra=1".to_string());
        }
        let path = if q.is_empty() {
            "/api/daily".to_string()
        } else {
            format!("/api/daily?{}", q.join("&"))
        };
        self.get_json(&path)
    }

    pub fn list_sleep(&self, from: &str, to: &str) -> Result<Vec<SleepNight>> {
        // Worker enforces max span 400 days; split cleanly into 365-day windows if wider.
        let d0 = crate::output::parse_ymd(from, "from")?;
        let d1 = crate::output::parse_ymd(to, "to")?;
        let mut out = Vec::new();
        let mut cur = d0;
        while cur <= d1 {
            let end = (cur + chrono::Duration::days(364)).min(d1);
            let resp: SleepNightsResponse = self.get_json(&format!(
                "/api/sleep/nights?from={}&to={}",
                cur.format("%Y-%m-%d"),
                end.format("%Y-%m-%d")
            ))?;
            out.extend(resp.nights);
            cur = end + chrono::Duration::days(1);
        }
        Ok(out)
    }

    pub fn list_workouts(&self, from_ts: f64, to_ts: f64) -> Result<Vec<WorkoutRow>> {
        // Worker enforces <= 31 days per call; chunk into 30-day slices and deduplicate by uuid.
        let chunk = 30.0 * 86_400.0;
        let mut seen: HashMap<String, WorkoutRow> = HashMap::new();
        let mut cur = from_ts;
        while cur < to_ts {
            let end = (cur + chunk).min(to_ts);
            let resp: WorkoutsResponse = self.get_json(&format!(
                "/api/workouts?from={}&to={}",
                cur.floor() as i64,
                end.ceil() as i64
            ))?;
            for w in resp.workouts {
                let id = w.uuid.to_ascii_lowercase();
                seen.entry(id)
                    .and_modify(|existing| {
                        if w.synced_at >= existing.synced_at {
                            *existing = w.clone();
                        }
                    })
                    .or_insert(w);
            }
            cur = end;
        }
        let mut list: Vec<WorkoutRow> = seen.into_values().collect();
        list.sort_by(|a, b| {
            a.start_ts
                .total_cmp(&b.start_ts)
                .then_with(|| a.end_ts.total_cmp(&b.end_ts))
                .then_with(|| a.uuid.cmp(&b.uuid))
        });
        Ok(list)
    }

    pub fn fetch_blob(
        &self,
        key: &str,
        etag_hint: Option<&str>,
        no_cache: bool,
    ) -> Result<Vec<u8>> {
        let clean_key = key.trim_start_matches('/');
        let (blob_path, etag_path) = cache_paths_for_key(clean_key);
        let cached_etag = if !no_cache {
            fs::read_to_string(&etag_path)
                .ok()
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty())
        } else {
            None
        };

        // Fast-path: if caller already gave the exact current catalog ETag and blob exists on disk, skip network!
        if !no_cache {
            if let (Some(hint), Some(ce)) = (etag_hint, cached_etag.as_deref()) {
                if normalize_etag(hint) == normalize_etag(ce) && blob_path.exists() {
                    if let Ok(bytes) = fs::read(&blob_path) {
                        if !bytes.is_empty() {
                            return Ok(bytes);
                        }
                    }
                }
            }
        }

        let mut extra = HashMap::new();
        if let Some(ce) = cached_etag.as_deref() {
            if blob_path.exists() {
                extra.insert("If-None-Match".to_string(), ce.to_string());
            }
        }
        let path = format!("/f/{clean_key}");
        let resp = self.authed_request(
            "GET",
            &path,
            "application/octet-stream",
            None,
            if extra.is_empty() { None } else { Some(&extra) },
        )?;
        if resp.status == 304 && blob_path.exists() {
            return Ok(fs::read(&blob_path)?);
        }
        if !resp.ok() {
            return Err(CliError::api(
                resp.status,
                "blob_fetch_failed",
                format!("Failed to fetch /f/{clean_key} (HTTP {})", resp.status),
            ));
        }

        if !no_cache {
            if let Some(parent) = blob_path.parent() {
                let _ = fs::create_dir_all(parent);
            }
            let _ = fs::write(&blob_path, &resp.body);
            if let Some(etag) = resp.header("etag").or(etag_hint) {
                let _ = fs::write(&etag_path, etag.trim());
            }
        }
        Ok(resp.body)
    }
}

fn normalize_etag(s: &str) -> &str {
    s.trim().trim_start_matches("W/").trim_matches('"')
}

fn cache_paths_for_key(key: &str) -> (PathBuf, PathBuf) {
    let mut h = Sha256::new();
    h.update(key.as_bytes());
    let digest = h.finalize();
    let hex: String = digest.iter().map(|b| format!("{b:02x}")).collect();
    let dir = get_blob_cache_dir();
    (dir.join(format!("{hex}.bin")), dir.join(format!("{hex}.etag")))
}

pub fn clear_blob_cache() -> ClearCacheResult {
    let dir = get_blob_cache_dir();
    let mut removed = 0usize;
    if let Ok(entries) = fs::read_dir(&dir) {
        for entry in entries.flatten() {
            let p = entry.path();
            if p.is_file() && fs::remove_file(&p).is_ok() {
                removed += 1;
            }
        }
    }
    ClearCacheResult {
        cache_dir: dir.to_string_lossy().into_owned(),
        removed_files: removed,
    }
}
