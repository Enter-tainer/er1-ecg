use bytes::Bytes;
use parquet::file::reader::{FileReader, SerializedFileReader};
use parquet::record::Field;
use serde::Serialize;

use crate::error::{CliError, Result};

#[derive(Debug, Clone, Serialize)]
pub struct Hr1Min {
    pub ts_sec: f64,
    pub mean_hr: Option<f64>,
    pub min_hr: Option<f64>,
    pub max_hr: Option<f64>,
    pub hr_p05: Option<f64>,
    pub hr_p95: Option<f64>,
    pub artifact_frac: Option<f64>,
    pub mean_sqi: Option<f64>,
}

#[derive(Debug, Clone, Serialize)]
pub struct Hrv5Min {
    pub ts_sec: f64,
    pub mean_hr: Option<f64>,
    pub min_hr: Option<f64>,
    pub max_hr: Option<f64>,
    pub rmssd: Option<f64>,
    pub sdnn: Option<f64>,
    pub dfa_a1: Option<f64>,
    pub dc_ms: Option<f64>,
    pub lf_hf: Option<f64>,
    pub hf_nu: Option<f64>,
    pub mean_sqi: Option<f64>,
    pub usable: bool,
}

#[derive(Debug, Clone, Serialize)]
pub struct HourlyRow {
    pub ts_sec: f64,
    pub mean_hr: Option<f64>,
    pub min_hr: Option<f64>,
    pub max_hr: Option<f64>,
    pub rmssd: Option<f64>,
    pub sdnn: Option<f64>,
    pub mean_sqi: Option<f64>,
    pub ectopic_count: i64,
    pub rr_gt2s_count: i64,
    pub pause_count_gt2s: i64,
    pub missed_beat_suspect_count: i64,
    pub couplets: i64,
    pub triplets: i64,
    pub nsvt: i64,
}

fn field_to_f64(f: &Field) -> Option<f64> {
    let v = match f {
        Field::Double(x) => *x,
        Field::Float(x) => *x as f64,
        Field::Long(x) => *x as f64,
        Field::Int(x) => *x as f64,
        Field::Short(x) => *x as f64,
        Field::Byte(x) => *x as f64,
        Field::ULong(x) => *x as f64,
        Field::UInt(x) => *x as f64,
        _ => return None,
    };
    if v.is_finite() {
        Some(v)
    } else {
        None
    }
}

fn field_to_i64(f: &Field) -> Option<i64> {
    match f {
        Field::Long(x) => Some(*x),
        Field::Int(x) => Some(*x as i64),
        Field::Short(x) => Some(*x as i64),
        Field::Byte(x) => Some(*x as i64),
        Field::ULong(x) => i64::try_from(*x).ok(),
        Field::UInt(x) => Some(*x as i64),
        Field::Double(x) if x.is_finite() => Some(x.round() as i64),
        Field::Float(x) if x.is_finite() => Some(x.round() as i64),
        _ => None,
    }
}

fn field_to_bool(f: &Field) -> Option<bool> {
    match f {
        Field::Bool(b) => Some(*b),
        Field::Int(x) => Some(*x != 0),
        Field::Long(x) => Some(*x != 0),
        _ => None,
    }
}

fn field_to_epoch_sec(f: &Field) -> Option<f64> {
    match f {
        Field::TimestampMillis(ms) => Some((*ms as f64) / 1e3),
        Field::TimestampMicros(us) => Some((*us as f64) / 1e6),
        Field::Long(raw) => {
            // Heuristic for TimestampNanos or raw epoch integers
            let v = *raw as f64;
            if v.abs() > 1e17 {
                Some(v / 1e9)
            } else if v.abs() > 1e14 {
                Some(v / 1e6)
            } else if v.abs() > 1e11 {
                Some(v / 1e3)
            } else {
                Some(v)
            }
        }
        _ => field_to_f64(f),
    }
}

pub fn read_hr_1min(bytes: Vec<u8>) -> Result<Vec<Hr1Min>> {
    let reader = SerializedFileReader::new(Bytes::from(bytes))
        .map_err(|e| CliError::Message(format!("Failed to open hr_1min parquet: {e}")))?;
    let iter = reader
        .get_row_iter(None)
        .map_err(|e| CliError::Message(format!("Failed to iterate hr_1min parquet: {e}")))?;
    let mut out = Vec::new();
    for row_res in iter {
        let row = row_res
            .map_err(|e| CliError::Message(format!("Failed reading hr_1min row: {e}")))?;
        let mut ts_sec = None;
        let mut mean_hr = None;
        let mut min_hr = None;
        let mut max_hr = None;
        let mut hr_p05 = None;
        let mut hr_p95 = None;
        let mut artifact_frac = None;
        let mut mean_sqi = None;
        for (name, field) in row.get_column_iter() {
            match name.as_str() {
                "ts" => ts_sec = field_to_epoch_sec(field),
                "mean_hr" => mean_hr = field_to_f64(field),
                "min_hr" => min_hr = field_to_f64(field),
                "max_hr" => max_hr = field_to_f64(field),
                "hr_p05" => hr_p05 = field_to_f64(field),
                "hr_p95" => hr_p95 = field_to_f64(field),
                "artifact_frac" => artifact_frac = field_to_f64(field),
                "mean_sqi" => mean_sqi = field_to_f64(field),
                _ => {}
            }
        }
        if let Some(ts_sec) = ts_sec {
            out.push(Hr1Min {
                ts_sec,
                mean_hr,
                min_hr,
                max_hr,
                hr_p05,
                hr_p95,
                artifact_frac,
                mean_sqi,
            });
        }
    }
    Ok(out)
}

pub fn read_hrv_5min(bytes: Vec<u8>) -> Result<Vec<Hrv5Min>> {
    let reader = SerializedFileReader::new(Bytes::from(bytes))
        .map_err(|e| CliError::Message(format!("Failed to open hrv_5min parquet: {e}")))?;
    let iter = reader
        .get_row_iter(None)
        .map_err(|e| CliError::Message(format!("Failed to iterate hrv_5min parquet: {e}")))?;
    let mut out = Vec::new();
    for row_res in iter {
        let row = row_res
            .map_err(|e| CliError::Message(format!("Failed reading hrv_5min row: {e}")))?;
        let mut ts_sec = None;
        let mut mean_hr = None;
        let mut min_hr = None;
        let mut max_hr = None;
        let mut rmssd = None;
        let mut sdnn = None;
        let mut dfa_a1 = None;
        let mut dc_ms = None;
        let mut lf_hf = None;
        let mut hf_nu = None;
        let mut mean_sqi = None;
        let mut usable = true;
        for (name, field) in row.get_column_iter() {
            match name.as_str() {
                "ts" => ts_sec = field_to_epoch_sec(field),
                "mean_hr" => mean_hr = field_to_f64(field),
                "min_hr" => min_hr = field_to_f64(field),
                "max_hr" => max_hr = field_to_f64(field),
                "rmssd" => rmssd = field_to_f64(field),
                "sdnn" => sdnn = field_to_f64(field),
                "dfa_a1" => dfa_a1 = field_to_f64(field),
                "dc_ms" => dc_ms = field_to_f64(field),
                "lf_hf" => lf_hf = field_to_f64(field),
                "hf_nu" => hf_nu = field_to_f64(field),
                "mean_sqi" => mean_sqi = field_to_f64(field),
                "usable" => {
                    if let Some(b) = field_to_bool(field) {
                        usable = b;
                    }
                }
                _ => {}
            }
        }
        if let Some(ts_sec) = ts_sec {
            out.push(Hrv5Min {
                ts_sec,
                mean_hr,
                min_hr,
                max_hr,
                rmssd,
                sdnn,
                dfa_a1,
                dc_ms,
                lf_hf,
                hf_nu,
                mean_sqi,
                usable,
            });
        }
    }
    Ok(out)
}

pub fn read_hourly(bytes: Vec<u8>) -> Result<Vec<HourlyRow>> {
    let reader = SerializedFileReader::new(Bytes::from(bytes))
        .map_err(|e| CliError::Message(format!("Failed to open hourly parquet: {e}")))?;
    let iter = reader
        .get_row_iter(None)
        .map_err(|e| CliError::Message(format!("Failed to iterate hourly parquet: {e}")))?;
    let mut out = Vec::new();
    for row_res in iter {
        let row = row_res
            .map_err(|e| CliError::Message(format!("Failed reading hourly row: {e}")))?;
        let mut ts_sec = None;
        let mut mean_hr = None;
        let mut min_hr = None;
        let mut max_hr = None;
        let mut rmssd = None;
        let mut sdnn = None;
        let mut mean_sqi = None;
        let mut ectopic_count = 0i64;
        let mut rr_gt2s_count = 0i64;
        let mut pause_count_gt2s = 0i64;
        let mut missed_beat_suspect_count = 0i64;
        let mut couplets = 0i64;
        let mut triplets = 0i64;
        let mut nsvt = 0i64;
        for (name, field) in row.get_column_iter() {
            match name.as_str() {
                "hour_ts" | "ts" => ts_sec = field_to_epoch_sec(field),
                "mean_hr" => mean_hr = field_to_f64(field),
                "min_hr" => min_hr = field_to_f64(field),
                "max_hr" => max_hr = field_to_f64(field),
                "rmssd" => rmssd = field_to_f64(field),
                "sdnn" => sdnn = field_to_f64(field),
                "mean_sqi" => mean_sqi = field_to_f64(field),
                "ectopic_count" => ectopic_count = field_to_i64(field).unwrap_or(0),
                "rr_gt2s_count" => rr_gt2s_count = field_to_i64(field).unwrap_or(0),
                "pause_count_gt2s" => pause_count_gt2s = field_to_i64(field).unwrap_or(0),
                "missed_beat_suspect_count" => {
                    missed_beat_suspect_count = field_to_i64(field).unwrap_or(0)
                }
                "couplets" => couplets = field_to_i64(field).unwrap_or(0),
                "triplets" => triplets = field_to_i64(field).unwrap_or(0),
                "nsvt" => nsvt = field_to_i64(field).unwrap_or(0),
                _ => {}
            }
        }
        if let Some(ts_sec) = ts_sec {
            out.push(HourlyRow {
                ts_sec,
                mean_hr,
                min_hr,
                max_hr,
                rmssd,
                sdnn,
                mean_sqi,
                ectopic_count,
                rr_gt2s_count,
                pause_count_gt2s,
                missed_beat_suspect_count,
                couplets,
                triplets,
                nsvt,
            });
        }
    }
    Ok(out)
}
