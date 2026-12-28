use std::collections::{BTreeSet, HashMap, HashSet};

use chrono::{NaiveDate, Utc};
use clap::Args;
use rand::rngs::OsRng;
use rand::RngCore;
use serde::Serialize;

use crate::api::{
    CatalogSnapshot, CompactionCommitBody, CompactionInputSpec, CompactionOutputSpec, Er1Client,
    FileRow, RecordRow,
};
use crate::commands::GlobalOpts;
use crate::compact_parquet::merge_parquet_partition;
use crate::error::Result;
use crate::output::{day_bounds_shanghai, parse_iso_to_epoch, write_json};

const TZ_OFFSET_MS: i64 = 8 * 3600 * 1000;
const DAY_MS: i64 = 86_400_000;

#[derive(Debug, Clone, Args)]
pub struct CompactArgs {
    /// Only compact records whose t_end is at least this many hours old (default 0 = all uncompacted)
    #[arg(long = "min-age-hours", default_value_t = 0.0)]
    pub min_age_hours: f64,

    /// Comma-separated tables to compact: events,hr_1min,hrv_5min,hourly
    #[arg(long, default_value = "events,hr_1min,hrv_5min,hourly")]
    pub tables: String,

    /// Inspect current compaction status without making changes
    #[arg(long)]
    pub status: bool,

    /// Plan and run merges locally without uploading or committing to cloud
    #[arg(long = "dry-run")]
    pub dry_run: bool,
}

#[derive(Clone, Copy)]
enum Granularity {
    Day,
    Month,
}

#[derive(Clone, Copy)]
struct TableSpec {
    name: &'static str,
    layer: &'static str,
    tbl: Option<&'static str>,
    ts_col: &'static str,
    granularity: Granularity,
}

const ALL_TABLES: [TableSpec; 4] = [
    TableSpec {
        name: "events",
        layer: "events",
        tbl: None,
        ts_col: "r_peak_ts",
        granularity: Granularity::Day,
    },
    TableSpec {
        name: "hr_1min",
        layer: "metrics",
        tbl: Some("hr_1min"),
        ts_col: "ts",
        granularity: Granularity::Month,
    },
    TableSpec {
        name: "hrv_5min",
        layer: "metrics",
        tbl: Some("hrv_5min"),
        ts_col: "ts",
        granularity: Granularity::Month,
    },
    TableSpec {
        name: "hourly",
        layer: "metrics",
        tbl: Some("hourly"),
        ts_col: "hour_ts",
        granularity: Granularity::Month,
    },
];

#[derive(Debug, Serialize)]
struct StatusOutput {
    total_records: usize,
    uncompacted_records: usize,
    uncompacted_events_files: usize,
    uncompacted_metrics_files: usize,
    compacted_day_files: usize,
    compacted_month_files: usize,
}

#[derive(Debug, Serialize)]
struct CompactOutput {
    dry_run: bool,
    commits: usize,
    consumed_files: usize,
    written_files: usize,
    compacted_records: usize,
    deleted_r2_objects: usize,
}

fn inspect_status(cat: &CatalogSnapshot) -> StatusOutput {
    let mut uncompacted_records = 0usize;
    let mut uncompacted_events_files = 0usize;
    let mut uncompacted_metrics_files = 0usize;
    for r in &cat.records {
        let mut has_pending = false;
        for f in &r.files {
            if f.layer == "events" {
                uncompacted_events_files += 1;
                has_pending = true;
            } else if f.layer == "metrics"
                && matches!(f.tbl.as_deref(), Some("hr_1min" | "hrv_5min" | "hourly"))
            {
                uncompacted_metrics_files += 1;
                has_pending = true;
            }
        }
        if has_pending || r.compacted_at.is_none() {
            uncompacted_records += 1;
        }
    }
    let mut compacted_day_files = 0usize;
    let mut compacted_month_files = 0usize;
    for f in &cat.files {
        if f.layer == "events" && f.key.contains("/day=") {
            compacted_day_files += 1;
        }
        if f.layer == "metrics" && f.key.contains("/month=") {
            compacted_month_files += 1;
        }
    }
    StatusOutput {
        total_records: cat.records.len(),
        uncompacted_records,
        uncompacted_events_files,
        uncompacted_metrics_files,
        compacted_day_files,
        compacted_month_files,
    }
}

pub fn sh_day_of_ms(ms: i64) -> String {
    let local = ms + TZ_OFFSET_MS;
    let days = local.div_euclid(DAY_MS);
    let (y, m, d) = ecg_core::types::civil_from_days(days);
    format!("{y:04}-{m:02}-{d:02}")
}

pub fn sh_month_of_ms(ms: i64) -> String {
    sh_day_of_ms(ms)[..7].to_string()
}

fn days_covering(t0_iso: &str, t_end_iso: &str) -> Vec<String> {
    let (Some(a), Some(b)) = (parse_iso_to_epoch(t0_iso), parse_iso_to_epoch(t_end_iso)) else {
        return Vec::new();
    };
    if b < a {
        return Vec::new();
    }
    let a_ms = (a * 1000.0).floor() as i64;
    let b_ms = (b * 1000.0).ceil() as i64;
    let mut out = Vec::new();
    let mut day_num = (a_ms + TZ_OFFSET_MS).div_euclid(DAY_MS);
    let end_num = (b_ms + TZ_OFFSET_MS).div_euclid(DAY_MS);
    let mut guard = 0;
    while day_num <= end_num && guard < 400 {
        let (y, m, d) = ecg_core::types::civil_from_days(day_num);
        out.push(format!("{y:04}-{m:02}-{d:02}"));
        day_num += 1;
        guard += 1;
    }
    out
}

fn months_covering(t0_iso: &str, t_end_iso: &str) -> Vec<String> {
    let set: BTreeSet<String> = days_covering(t0_iso, t_end_iso)
        .into_iter()
        .map(|d| d[..7].to_string())
        .collect();
    set.into_iter().collect()
}

pub fn partition_bounds_ms(part: &str, granularity_day: bool) -> (i64, i64) {
    if granularity_day {
        let d = NaiveDate::parse_from_str(part, "%Y-%m-%d").expect("valid YYYY-MM-DD");
        let (a, b) = day_bounds_shanghai(d);
        return ((a * 1000.0).round() as i64, (b * 1000.0).round() as i64);
    }
    let y: i32 = part[0..4].parse().expect("year");
    let m: u32 = part[5..7].parse().expect("month");
    let d0 = NaiveDate::from_ymd_opt(y, m, 1).expect("month start");
    let (ny, nm) = if m == 12 { (y + 1, 1) } else { (y, m + 1) };
    let d1 = NaiveDate::from_ymd_opt(ny, nm, 1).expect("next month start");
    let (a, _) = day_bounds_shanghai(d0);
    let (b, _) = day_bounds_shanghai(d1);
    ((a * 1000.0).round() as i64, (b * 1000.0).round() as i64)
}

fn partition_of_key(key: &str, gran: Granularity) -> Option<String> {
    match gran {
        Granularity::Day => {
            let pos = key.find("/day=")?;
            let rest = &key[pos + 5..];
            (rest.len() >= 10).then(|| rest[..10].to_string())
        }
        Granularity::Month => {
            let pos = key.find("/month=")?;
            let rest = &key[pos + 7..];
            (rest.len() >= 7).then(|| rest[..7].to_string())
        }
    }
}

pub fn random_gen() -> String {
    let mut bytes = [0u8; 6];
    let mut rng = OsRng;
    rng.fill_bytes(&mut bytes);
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

fn make_output_key(spec: TableSpec, part: &str, gen: &str) -> String {
    match spec.granularity {
        Granularity::Day => format!("data/events/day={part}/gen={gen}.parquet"),
        Granularity::Month => format!(
            "data/metrics/{}/month={part}/gen={gen}.parquet",
            spec.tbl.unwrap_or(spec.name)
        ),
    }
}

struct PendingFile {
    record_id: String,
    file: FileRow,
    partitions: Vec<String>,
}

fn group_connected(items: Vec<PendingFile>) -> Vec<(Vec<PendingFile>, Vec<String>)> {
    let n = items.len();
    let mut visited = vec![false; n];
    let mut by_part: HashMap<String, Vec<usize>> = HashMap::new();
    for (idx, it) in items.iter().enumerate() {
        for p in &it.partitions {
            by_part.entry(p.clone()).or_default().push(idx);
        }
    }
    let mut slot: Vec<Option<PendingFile>> = items.into_iter().map(Some).collect();
    let mut groups = Vec::new();
    for i in 0..n {
        if visited[i] {
            continue;
        }
        let mut queue = vec![i];
        visited[i] = true;
        let mut idxs = Vec::new();
        let mut parts = BTreeSet::new();
        while let Some(cur) = queue.pop() {
            idxs.push(cur);
            if let Some(ref it) = slot[cur] {
                for p in &it.partitions {
                    parts.insert(p.clone());
                    if let Some(neighbors) = by_part.get(p) {
                        for &nxt in neighbors {
                            if !visited[nxt] {
                                visited[nxt] = true;
                                queue.push(nxt);
                            }
                        }
                    }
                }
            }
        }
        let files: Vec<PendingFile> = idxs.into_iter().filter_map(|k| slot[k].take()).collect();
        groups.push((files, parts.into_iter().collect()));
    }
    groups
}

pub fn run(client: &Er1Client, args: &CompactArgs, global: &GlobalOpts) -> Result<i32> {
    let cat = client.list_catalog_all()?;

    if args.status {
        let st = inspect_status(&cat);
        if global.json_mode() {
            write_json(&st, global.pretty)?;
        } else {
            println!(
                "Records: {} total, {} uncompacted (pending files: events={}, metrics={})",
                st.total_records,
                st.uncompacted_records,
                st.uncompacted_events_files,
                st.uncompacted_metrics_files
            );
            println!(
                "Compacted partitions: events daily={}, metrics monthly={}",
                st.compacted_day_files, st.compacted_month_files
            );
        }
        return Ok(0);
    }

    let wanted: HashSet<String> = args
        .tables
        .split(',')
        .map(|s| s.trim().to_ascii_lowercase())
        .filter(|s| !s.is_empty())
        .collect();
    let specs: Vec<TableSpec> = ALL_TABLES
        .into_iter()
        .filter(|s| wanted.contains("all") || wanted.contains(s.name))
        .collect();

    let cutoff_sec = Utc::now().timestamp() as f64 - args.min_age_hours.max(0.0) * 3600.0;
    let eligible: Vec<&RecordRow> = cat
        .records
        .iter()
        .filter(|r| parse_iso_to_epoch(&r.t_end).is_some_and(|e| e <= cutoff_sec))
        .collect();

    let mut remaining_per_rec: HashMap<String, HashSet<String>> = HashMap::new();
    for r in &eligible {
        let mut set = HashSet::new();
        for f in &r.files {
            if f.layer == "events"
                || (f.layer == "metrics"
                    && matches!(f.tbl.as_deref(), Some("hr_1min" | "hrv_5min" | "hourly")))
            {
                set.insert(f.key.clone());
            }
        }
        if !set.is_empty() || r.compacted_at.is_none() {
            remaining_per_rec.insert(r.record_id.clone(), set);
        }
    }

    let mut out = CompactOutput {
        dry_run: args.dry_run,
        commits: 0,
        consumed_files: 0,
        written_files: 0,
        compacted_records: 0,
        deleted_r2_objects: 0,
    };

    for spec in specs {
        let mut pending = Vec::new();
        for r in &eligible {
            for f in &r.files {
                if f.layer != spec.layer {
                    continue;
                }
                if spec.tbl.is_some() {
                    if f.tbl.as_deref() != spec.tbl {
                        continue;
                    }
                } else if f.tbl.as_deref().is_some_and(|s| !s.is_empty()) {
                    continue;
                }
                let t0 = f.t0.as_deref().unwrap_or(&r.t0);
                let t_end = f.t_end.as_deref().unwrap_or(&r.t_end);
                let partitions = match spec.granularity {
                    Granularity::Day => days_covering(t0, t_end),
                    Granularity::Month => months_covering(t0, t_end),
                };
                if !partitions.is_empty() {
                    pending.push(PendingFile {
                        record_id: r.record_id.clone(),
                        file: f.clone(),
                        partitions,
                    });
                }
            }
        }
        if pending.is_empty() {
            continue;
        }

        let mut existing_by_part: HashMap<String, Vec<FileRow>> = HashMap::new();
        for f in &cat.files {
            if f.layer != spec.layer {
                continue;
            }
            if spec.tbl.is_some() {
                if f.tbl.as_deref() != spec.tbl {
                    continue;
                }
            } else if f.tbl.as_deref().is_some_and(|s| !s.is_empty()) {
                continue;
            }
            if let Some(p) = partition_of_key(&f.key, spec.granularity) {
                existing_by_part.entry(p).or_default().push(f.clone());
            }
        }

        let groups = group_connected(pending);
        eprintln!(
            "[compact] {}: {} uncompacted file(s) in {} batch(es)",
            spec.name,
            groups.iter().map(|(fs, _)| fs.len()).sum::<usize>(),
            groups.len()
        );

        for (gi, (grp_files, grp_parts)) in groups.into_iter().enumerate() {
            let mut commit_inputs: Vec<CompactionInputSpec> = grp_files
                .iter()
                .map(|pf| CompactionInputSpec {
                    record_id: pf.record_id.clone(),
                    key: pf.file.key.clone(),
                    etag: pf.file.etag.clone(),
                })
                .collect();
            for p in &grp_parts {
                if let Some(efs) = existing_by_part.get(p) {
                    for ef in efs {
                        commit_inputs.push(CompactionInputSpec {
                            record_id: "*".to_string(),
                            key: ef.key.clone(),
                            etag: ef.etag.clone(),
                        });
                    }
                }
            }

            let version = grp_files
                .iter()
                .find_map(|pf| pf.file.version.clone().filter(|v| !v.is_empty()));
            let mut commit_outputs: Vec<CompactionOutputSpec> = Vec::new();

            for part in &grp_parts {
                let mut raw_inputs: Vec<(Option<String>, Vec<u8>)> = Vec::new();
                if let Some(efs) = existing_by_part.get(part) {
                    for ef in efs {
                        let b = client.fetch_blob(&ef.key, ef.etag.as_deref(), global.no_cache)?;
                        raw_inputs.push((None, b));
                    }
                }
                for pf in grp_files.iter().filter(|pf| pf.partitions.contains(part)) {
                    let b = client.fetch_blob(&pf.file.key, pf.file.etag.as_deref(), global.no_cache)?;
                    raw_inputs.push((Some(pf.record_id.clone()), b));
                }

                let (p_start, p_end) =
                    partition_bounds_ms(part, matches!(spec.granularity, Granularity::Day));
                let merged = merge_parquet_partition(&raw_inputs, spec.ts_col, p_start, p_end)?;
                let Some(m) = merged else {
                    continue;
                };
                let out_key = make_output_key(spec, part, &random_gen());
                eprintln!(
                    "  [batch {}/{}] {} -> {} rows ({:.1} KB)",
                    gi + 1,
                    grp_parts.len(),
                    part,
                    m.rows,
                    m.bytes.len() as f64 / 1024.0
                );
                if args.dry_run {
                    out.written_files += 1;
                    continue;
                }
                let put_res = client.put_object(&out_key, m.bytes)?;
                commit_outputs.push(CompactionOutputSpec {
                    layer: spec.layer.to_string(),
                    tbl: spec.tbl.map(str::to_string),
                    key: out_key,
                    rows: Some(m.rows as i64),
                    bytes: put_res.size as i64,
                    t0: ecg_core::types::unix_ms_to_iso8601(m.min_ts_ms),
                    t_end: ecg_core::types::unix_ms_to_iso8601(m.max_ts_ms),
                    version: version.clone(),
                    etag: Some(put_res.etag),
                });
            }

            let mut newly_compacted = Vec::new();
            for pf in &grp_files {
                if let Some(rem) = remaining_per_rec.get_mut(&pf.record_id) {
                    rem.remove(&pf.file.key);
                    if rem.is_empty() {
                        newly_compacted.push(pf.record_id.clone());
                        remaining_per_rec.remove(&pf.record_id);
                    }
                }
            }

            if args.dry_run {
                out.commits += 1;
                out.consumed_files += commit_inputs.len();
                out.compacted_records += newly_compacted.len();
                continue;
            }

            let res = client.commit_compaction(&CompactionCommitBody {
                inputs: commit_inputs,
                outputs: commit_outputs,
                compacted_records: newly_compacted,
                record_updates: Vec::new(),
            })?;
            out.commits += 1;
            out.consumed_files += res.deleted_files;
            out.written_files += res.inserted_files;
            out.compacted_records += res.compacted_records;
            out.deleted_r2_objects += res.deleted_r2_objects;
        }
    }

    let leftover: Vec<String> = remaining_per_rec
        .into_iter()
        .filter(|(_, rem)| rem.is_empty())
        .map(|(rid, _)| rid)
        .collect();
    if !leftover.is_empty() && !args.dry_run {
        let res = client.commit_compaction(&CompactionCommitBody {
            inputs: Vec::new(),
            outputs: Vec::new(),
            compacted_records: leftover,
            record_updates: Vec::new(),
        })?;
        out.commits += 1;
        out.compacted_records += res.compacted_records;
    }

    if global.json_mode() {
        write_json(&out, global.pretty)?;
    } else {
        println!(
            "{}Compaction done: {} commit(s), consumed {} -> wrote {} file(s), marked {} record(s), deleted {} old R2 object(s)",
            if out.dry_run { "[dry-run] " } else { "" },
            out.commits,
            out.consumed_files,
            out.written_files,
            out.compacted_records,
            out.deleted_r2_objects
        );
    }
    Ok(0)
}
