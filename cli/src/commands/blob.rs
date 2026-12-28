use std::fs;
use std::path::PathBuf;

use chrono::Duration;
use clap::Args;
use serde::Serialize;

use crate::analysis::records_overlapping;
use crate::api::Er1Client;
use crate::commands::GlobalOpts;
use crate::error::Result;
use crate::output::{day_bounds_shanghai, parse_ymd, today_shanghai, write_json};

#[derive(Debug, Clone, Args)]
pub struct BlobArgs {
    /// R2 object key (e.g. data/metrics/hr_1min/record_id=R20261227132848/data.parquet)
    pub key: String,
    /// Output file path (defaults to stdout if omitted)
    #[arg(short = 'o', long = "out")]
    pub out: Option<PathBuf>,
}

#[derive(Debug, Clone, Args)]
pub struct PullArgs {
    /// Number of recent days to pull (ignored when --from is set)
    #[arg(long, default_value_t = 7)]
    pub days: i64,
    /// Start date (YYYY-MM-DD, inclusive)
    #[arg(long)]
    pub from: Option<String>,
    /// End date (YYYY-MM-DD, inclusive)
    #[arg(long)]
    pub to: Option<String>,
    /// Comma-separated tables/layers to pull: hr_1min, hrv_5min, hourly, record_summary, events, signal
    #[arg(long, default_value = "hr_1min,hrv_5min,hourly")]
    pub tables: String,
    /// Destination directory (preserves R2 Hive-partitioned layout for DuckDB / Python)
    #[arg(short = 'o', long = "out", default_value = ".er1-lake")]
    pub out: PathBuf,
}

#[derive(Serialize)]
struct PulledFile {
    record_id: String,
    layer: String,
    tbl: Option<String>,
    key: String,
    path: String,
    bytes: usize,
}

#[derive(Serialize)]
struct PullOutput {
    from: String,
    to: String,
    out_dir: String,
    records: usize,
    files: Vec<PulledFile>,
    total_bytes: usize,
}

pub fn run_blob(client: &Er1Client, args: &BlobArgs, global: &GlobalOpts) -> Result<i32> {
    let bytes = client.fetch_blob(&args.key, None, global.no_cache)?;
    if let Some(out_path) = &args.out {
        if let Some(parent) = out_path.parent() {
            if !parent.as_os_str().is_empty() {
                fs::create_dir_all(parent)?;
            }
        }
        fs::write(out_path, &bytes)?;
        if global.json_mode() {
            write_json(
                &serde_json::json!({
                    "ok": true,
                    "key": args.key,
                    "path": out_path.to_string_lossy(),
                    "bytes": bytes.len()
                }),
                global.pretty,
            )?;
        } else {
            println!("Saved {} ({} bytes) -> {}", args.key, bytes.len(), out_path.display());
        }
    } else {
        use std::io::Write;
        let mut out = std::io::stdout().lock();
        out.write_all(&bytes)?;
        out.flush()?;
    }
    Ok(0)
}

pub fn run_pull(client: &Er1Client, args: &PullArgs, global: &GlobalOpts) -> Result<i32> {
    let to_date = match args.to.as_deref() {
        Some(s) => parse_ymd(s, "to")?,
        None => today_shanghai(),
    };
    let from_date = match args.from.as_deref() {
        Some(s) => parse_ymd(s, "from")?,
        None => to_date - Duration::days((args.days.max(1)) - 1),
    };
    let (t0, _) = day_bounds_shanghai(from_date);
    let (_, t1) = day_bounds_shanghai(to_date);

    let wanted: Vec<String> = args
        .tables
        .split(',')
        .map(|s| s.trim().to_ascii_lowercase())
        .filter(|s| !s.is_empty())
        .collect();

    let catalog = client.list_catalog_all()?;
    let matched = records_overlapping(&catalog.records, t0, t1);
    let mut pulled = Vec::new();
    let mut seen_keys = std::collections::HashSet::new();
    let mut total_bytes = 0usize;

    let mut pull_file = |rid: String, f: &crate::api::FileRow| -> Result<()> {
        let hit = wanted.iter().any(|w| {
            w == "all"
                || (f.layer == "signal" && w == "signal")
                || (f.layer == "events" && w == "events")
                || f.tbl.as_deref().is_some_and(|t| t.eq_ignore_ascii_case(w))
        });
        if !hit || !seen_keys.insert(f.key.clone()) {
            return Ok(());
        }
        let bytes = client.fetch_blob(&f.key, f.etag.as_deref(), global.no_cache)?;
        let rel = f.key.trim_start_matches('/');
        let dest = args.out.join(rel);
        if let Some(parent) = dest.parent() {
            fs::create_dir_all(parent)?;
        }
        fs::write(&dest, &bytes)?;
        total_bytes += bytes.len();
        pulled.push(PulledFile {
            record_id: rid,
            layer: f.layer.clone(),
            tbl: f.tbl.clone(),
            key: f.key.clone(),
            path: dest.to_string_lossy().into_owned(),
            bytes: bytes.len(),
        });
        Ok(())
    };

    // Pull compacted partitioned files covering [t0, t1)
    for (layer, tbl) in [
        ("events", None),
        ("metrics", Some("hr_1min")),
        ("metrics", Some("hrv_5min")),
        ("metrics", Some("hourly")),
    ] {
        for f in catalog.files_covering(layer, tbl, Some((t0, t1))) {
            let rid = f.record_id.clone();
            pull_file(rid, &f)?;
        }
    }
    // Pull per-record files (signal, record_summary, and any uncompacted files)
    for rec in &matched {
        for f in &rec.files {
            pull_file(rec.record_id.clone(), f)?;
        }
    }

    let out = PullOutput {
        from: from_date.format("%Y-%m-%d").to_string(),
        to: to_date.format("%Y-%m-%d").to_string(),
        out_dir: args.out.to_string_lossy().into_owned(),
        records: matched.len(),
        files: pulled,
        total_bytes,
    };

    if global.json_mode() {
        write_json(&out, global.pretty)?;
    } else {
        println!(
            "Pulled {} file(s) ({:.1} KB) across {} record(s) into {}",
            out.files.len(),
            (out.total_bytes as f64) / 1024.0,
            out.records,
            out.out_dir
        );
    }
    Ok(0)
}
