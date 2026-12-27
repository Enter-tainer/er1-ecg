use std::io::{self, IsTerminal, Write};

use chrono::{DateTime, FixedOffset, NaiveDate, TimeZone, Utc};
use serde::Serialize;

use crate::error::{CliError, Result};

/// Fixed Asia/Shanghai offset (+08:00), matching Worker and dashboard conventions.
pub const SHANGHAI_OFFSET_SEC: i32 = 8 * 3600;

pub fn shanghai_tz() -> FixedOffset {
    FixedOffset::east_opt(SHANGHAI_OFFSET_SEC).expect("valid +08:00 offset")
}

pub fn today_shanghai() -> NaiveDate {
    Utc::now().with_timezone(&shanghai_tz()).date_naive()
}

pub fn to_shanghai_dt(epoch_sec: f64) -> Option<DateTime<FixedOffset>> {
    if !epoch_sec.is_finite() {
        return None;
    }
    let sec = epoch_sec.floor() as i64;
    let nsec = ((epoch_sec - epoch_sec.floor()) * 1e9).clamp(0.0, 999_999_999.0) as u32;
    DateTime::<Utc>::from_timestamp(sec, nsec).map(|dt| dt.with_timezone(&shanghai_tz()))
}

pub fn parse_ymd(raw: &str, label: &str) -> Result<NaiveDate> {
    NaiveDate::parse_from_str(raw.trim(), "%Y-%m-%d").map_err(|_| {
        CliError::InvalidArgs(format!(
            "Invalid {label} date \"{raw}\". Expected YYYY-MM-DD."
        ))
    })
}

pub fn parse_iso_to_epoch(iso: &str) -> Option<f64> {
    DateTime::parse_from_rfc3339(iso.trim())
        .ok()
        .map(|dt| dt.timestamp() as f64 + (dt.timestamp_subsec_nanos() as f64) * 1e-9)
}

pub fn day_bounds_shanghai(day: NaiveDate) -> (f64, f64) {
    let tz = shanghai_tz();
    let start = tz
        .from_local_datetime(&day.and_hms_opt(0, 0, 0).unwrap())
        .single()
        .unwrap()
        .timestamp() as f64;
    (start, start + 86_400.0)
}

pub fn format_hhmm_from_shifted_hours(h_val: f64) -> String {
    let h_mod = h_val.rem_euclid(24.0);
    let mut hh = h_mod.floor() as u32;
    let mut mm = ((h_mod - h_mod.floor()) * 60.0).round() as u32;
    if mm >= 60 {
        hh = (hh + 1) % 24;
        mm = 0;
    }
    format!("{hh:02}:{mm:02}")
}

pub fn is_json_output(json: bool, pretty: bool) -> bool {
    if json {
        return true;
    }
    if pretty {
        return false;
    }
    !io::stdout().is_terminal()
}

pub fn write_json<T: Serialize + ?Sized>(data: &T, pretty: bool) -> Result<()> {
    let s = if pretty {
        serde_json::to_string_pretty(data)
    } else {
        serde_json::to_string(data)
    }
    .map_err(|e| CliError::Message(format!("JSON serialization failed: {e}")))?;
    let mut out = io::stdout().lock();
    writeln!(out, "{s}")?;
    Ok(())
}

pub fn to_iso_utc(ts: i64) -> String {
    DateTime::<Utc>::from_timestamp(ts, 0)
        .map(|dt| dt.format("%Y-%m-%dT%H:%M:%S%.3fZ").to_string())
        .unwrap_or_else(|| "1970-01-01T00:00:00.000Z".to_string())
}

pub fn print_error(err: &CliError, json_mode: bool) {
    let code = err.error_code();
    let message = err.to_string();
    if json_mode {
        let obj = serde_json::json!({ "error": code, "message": message });
        let _ = writeln!(io::stdout(), "{obj}");
    } else {
        let _ = writeln!(io::stderr(), "Error [{code}]: {message}");
    }
}

pub fn round_opt(v: Option<f64>, decimals: i32) -> Option<f64> {
    let v = v?;
    if !v.is_finite() {
        return None;
    }
    let f = 10_f64.powi(decimals);
    Some((v * f).round() / f)
}

pub fn round_val(v: f64, decimals: i32) -> f64 {
    let f = 10_f64.powi(decimals);
    (v * f).round() / f
}
