use std::collections::{BTreeMap, BTreeSet};
use std::sync::Mutex;

use chrono::Utc;
use clap::Args;
use serde::Serialize;
use serde_json::Value;

use crate::api::{
    CompactionCommitBody, CompactionOutputSpec, CompactionRecordUpdate, Er1Client,
};
use crate::commands::compact::{random_gen, sh_day_of_ms, sh_month_of_ms};
use crate::commands::GlobalOpts;
use crate::error::{CliError, Result};
use crate::output::write_json;

#[derive(Debug, Clone, Args)]
pub struct BackfillArgs {
    /// Confirm resetting all derived Parquet + daily rows and rebuilding cleanly from L0 signal/*.ecgl0
    #[arg(long)]
    pub yes: bool,

    /// Compute everything locally from L0 and print summary without resetting/uploading to cloud
    #[arg(long = "dry-run")]
    pub dry_run: bool,

    /// Skip recomputing & upserting D1 daily rows
    #[arg(long = "no-daily")]
    pub no_daily: bool,

    /// Parallel CPU worker threads for L0 decoding & ecg-core compute (defaults to CPU count, max 8)
    #[arg(long, short = 'j')]
    pub jobs: Option<usize>,
}

struct ComputedRecord {
    rid: String,
    t0_ms: i64,
    t_end_ms: i64,
    beats: ecg_core::Beats,
    metrics: ecg_core::metrics::MetricsTables,
    n_rr: i64,
    n_nn: i64,
    mean_sqi: Option<f64>,
}

#[derive(Debug, Serialize)]
struct BackfillOutput {
    dry_run: bool,
    records_processed: usize,
    events_day_files: usize,
    hr_1min_month_files: usize,
    hrv_5min_month_files: usize,
    hourly_month_files: usize,
    daily_days: usize,
    total_parquet_bytes: usize,
    reset_deleted_r2_objects: usize,
}

fn compute_one_record(rid: String, l0_bytes: Vec<u8>) -> std::result::Result<ComputedRecord, String> {
    let decoded = ecg_core::l0::decode_l0(&l0_bytes).map_err(|e| format!("{rid}: decode_l0 failed: {e}"))?;
    let mut adc = decoded.adc;
    if let Some(valid) = &decoded.valid {
        for (a, &v) in adc.iter_mut().zip(valid.iter()) {
            if v == 0 {
                *a = ecg_core::types::PAD_ADC;
            }
        }
    }
    let rec = ecg_core::Record {
        meta: ecg_core::RecordMeta {
            rid: rid.clone(),
            t0_unix_ms: decoded.t0_unix_ms,
            fs: decoded.fs_hz,
        },
        adc,
    };
    let n_samples = rec.len();
    let t0_ms = rec.meta.t0_unix_ms;
    let t_end_ms = rec.meta.sample_ts_ms(n_samples.saturating_sub(1));

    let mv = rec.to_mv();
    let peaks = ecg_core::rpeak::detect_rpeaks(&mv, rec.meta.fs);
    let mut beats = ecg_core::rr::build_beats(&rec.meta, &peaks);
    ecg_core::ectopy::annotate_ectopy(&mv, rec.meta.fs, &mut beats);
    let metrics = ecg_core::metrics::compute(&beats);

    let mut n_rr = 0i64;
    let mut n_nn = 0i64;
    let mut sqi_sum = 0.0f64;
    for b in &beats.beats {
        if b.is_nn {
            n_nn += 1;
        }
        if b.rr_ms.is_finite() {
            n_rr += 1;
            sqi_sum += b.quality as f64;
        }
    }
    let mean_sqi = if n_rr > 0 {
        Some(sqi_sum / n_rr as f64)
    } else {
        None
    };

    Ok(ComputedRecord {
        rid,
        t0_ms,
        t_end_ms,
        beats,
        metrics,
        n_rr,
        n_nn,
        mean_sqi,
    })
}

fn build_daily_rows(computed: &[ComputedRecord]) -> Vec<Value> {
    // Gather global hr_1min baseline (used for adaptive rest_hr_gate)
    let mut all_hr1_ms: Vec<f64> = Vec::new();
    let mut all_hr1_hr: Vec<f32> = Vec::new();
    for cr in computed {
        for r in &cr.metrics.hr_1min {
            all_hr1_ms.push(r.ts_ms as f64);
            all_hr1_hr.push(r.mean_hr);
        }
    }

    // Collect every local Asia/Shanghai day covered by any record
    let mut all_days: BTreeSet<String> = BTreeSet::new();
    for cr in computed {
        let mut d = (cr.t0_ms + ecg_core::types::TZ_OFFSET_MS).div_euclid(ecg_core::types::DAY_MS);
        let d_end = (cr.t_end_ms + ecg_core::types::TZ_OFFSET_MS).div_euclid(ecg_core::types::DAY_MS);
        let mut guard = 0;
        while d <= d_end && guard < 400 {
            let (y, mo, day) = ecg_core::types::civil_from_days(d);
            all_days.insert(format!("{y:04}-{mo:02}-{day:02}"));
            d += 1;
            guard += 1;
        }
    }

    let mut out = Vec::new();
    for day in all_days {
        let y: i32 = day[0..4].parse().unwrap();
        let mo: u32 = day[5..7].parse().unwrap();
        let da: u32 = day[8..10].parse().unwrap();
        let day_start_ms = ecg_core::types::days_from_civil(y, mo, da) * ecg_core::types::DAY_MS
            - ecg_core::types::TZ_OFFSET_MS;
        let day_end_ms = day_start_ms + ecg_core::types::DAY_MS;

        let overlapping: Vec<&ComputedRecord> = computed
            .iter()
            .filter(|cr| cr.t0_ms < day_end_ms && cr.t_end_ms >= day_start_ms)
            .collect();
        if overlapping.is_empty() {
            continue;
        }

        let rids_joined = overlapping
            .iter()
            .map(|cr| cr.rid.as_str())
            .collect::<Vec<_>>()
            .join("|");

        let mut beat_tuples: Vec<(i64, f64, u8, f32, u8, u8, u16)> = Vec::new();
        let mut hourly_t_ms: Vec<f64> = Vec::new();
        let mut hourly_rsp: Vec<f32> = Vec::new();
        let mut hourly_pause2: Vec<i32> = Vec::new();
        let mut hourly_pause3: Vec<i32> = Vec::new();
        let mut hourly_ectopic: Vec<i32> = Vec::new();
        let mut hourly_tachy: Vec<f32> = Vec::new();

        for (ri, cr) in overlapping.iter().enumerate() {
            for b in &cr.beats.beats {
                if !b.rr_ms.is_finite() {
                    continue;
                }
                let ec = match b.ectopic_class {
                    Some(ecg_core::EctopicClass::PvcLike) => 1u8,
                    Some(ecg_core::EctopicClass::PacLike) => 2u8,
                    None => 0u8,
                };
                beat_tuples.push((
                    b.r_peak_ts_ms,
                    b.rr_ms as f64,
                    u8::from(b.is_nn),
                    b.quality,
                    ec,
                    u8::from(b.missed_beat_suspect),
                    ri as u16,
                ));
            }
            for h in &cr.metrics.hourly {
                hourly_t_ms.push(h.hour_ts_ms as f64);
                hourly_rsp.push(h.rsp_bpm.map(|v| v as f32).unwrap_or(f32::NAN));
                hourly_pause2.push(h.pause_count_gt2s as i32);
                hourly_pause3.push(h.pause_count_gt3s as i32);
                hourly_ectopic.push(h.ectopic_count as i32);
                hourly_tachy.push(h.tachycardia_burden_pct.map(|v| v as f32).unwrap_or(f32::NAN));
            }
        }
        if beat_tuples.is_empty() {
            continue;
        }
        beat_tuples.sort_by_key(|x| x.0);

        let n = beat_tuples.len();
        let mut t_ms = Vec::with_capacity(n);
        let mut rr_ms = Vec::with_capacity(n);
        let mut is_nn = Vec::with_capacity(n);
        let mut quality = Vec::with_capacity(n);
        let mut ectopic = Vec::with_capacity(n);
        let mut missed = Vec::with_capacity(n);
        let mut record_idx = Vec::with_capacity(n);
        for (t, rr, nn, q, ec, mi, ri) in beat_tuples {
            t_ms.push(t as f64);
            rr_ms.push(rr);
            is_nn.push(nn);
            quality.push(q);
            ectopic.push(ec);
            missed.push(mi);
            record_idx.push(ri);
        }

        let input = ecg_core::daily::DailyInput {
            day: &day,
            rids: &rids_joined,
            t_ms: &t_ms,
            rr_ms: &rr_ms,
            is_nn: &is_nn,
            quality: &quality,
            ectopic: &ectopic,
            missed: &missed,
            record_idx: &record_idx,
            hourly_t_ms: &hourly_t_ms,
            hourly_rsp: &hourly_rsp,
            hourly_pause2: &hourly_pause2,
            hourly_pause3: &hourly_pause3,
            hourly_ectopic: &hourly_ectopic,
            hourly_tachy: &hourly_tachy,
            hr1_ms: &all_hr1_ms,
            hr1_hr: &all_hr1_hr,
        };
        let row_json = ecg_core::daily::compute(&input).to_json();
        if let Ok(mut val) = serde_json::from_str::<Value>(&row_json) {
            if let Some(obj) = val.as_object_mut() {
                obj.insert("day".to_string(), Value::String(day));
            }
            out.push(val);
        }
    }
    out
}

pub fn run(client: &Er1Client, args: &BackfillArgs, global: &GlobalOpts) -> Result<i32> {
    if !args.dry_run && !args.yes {
        return Err(CliError::InvalidArgs(
            "Backfill resets all derived Parquet (+ daily) and rebuilds from L0 signal/*.ecgl0. Pass --yes to proceed, or --dry-run to preview locally.".to_string(),
        ));
    }

    let cat = client.list_catalog_all()?;
    let mut signal_jobs: Vec<(String, String, Option<String>)> = Vec::new();
    for r in &cat.records {
        if let Some(sf) = r.files.iter().find(|f| f.layer == "signal") {
            signal_jobs.push((r.record_id.clone(), sf.key.clone(), sf.etag.clone()));
        }
    }
    signal_jobs.sort_by(|a, b| a.0.cmp(&b.0));

    if signal_jobs.is_empty() {
        return Err(CliError::Message(
            "No records with L0 signal/*.ecgl0 files found in catalog.".to_string(),
        ));
    }

    eprintln!(
        "[backfill] Step 1/4: Downloading/verifying {} L0 signal/*.ecgl0 file(s) (ETag cached)...",
        signal_jobs.len()
    );
    let mut l0_blobs: Vec<(String, Vec<u8>)> = Vec::with_capacity(signal_jobs.len());
    for (idx, (rid, key, etag)) in signal_jobs.iter().enumerate() {
        let bytes = client.fetch_blob(key, etag.as_deref(), global.no_cache)?;
        if (idx + 1) % 20 == 0 || idx + 1 == signal_jobs.len() {
            eprintln!("  fetched {}/{} ({})", idx + 1, signal_jobs.len(), rid);
        }
        l0_blobs.push((rid.clone(), bytes));
    }

    let threads = args.jobs.unwrap_or_else(|| {
        std::thread::available_parallelism()
            .map(|n| n.get().min(8))
            .unwrap_or(4)
    }).max(1);

    eprintln!(
        "[backfill] Step 2/4: Computing L1/L2 from L0 across {} record(s) using {} thread(s)...",
        l0_blobs.len(),
        threads
    );

    let queue = Mutex::new(l0_blobs);
    let done: Mutex<Vec<ComputedRecord>> = Mutex::new(Vec::new());
    let first_err: Mutex<Option<String>> = Mutex::new(None);
    let processed_count = Mutex::new(0usize);
    let total_recs = signal_jobs.len();

    std::thread::scope(|s| {
        for _ in 0..threads {
            s.spawn(|| loop {
                if first_err.lock().unwrap().is_some() {
                    break;
                }
                let item = { queue.lock().unwrap().pop() };
                let Some((rid, bytes)) = item else {
                    break;
                };
                match compute_one_record(rid, bytes) {
                    Ok(cr) => {
                        let c = {
                            let mut n = processed_count.lock().unwrap();
                            *n += 1;
                            *n
                        };
                        if c % 10 == 0 || c == total_recs {
                            eprintln!("  computed {c}/{total_recs} ({})", cr.rid);
                        }
                        done.lock().unwrap().push(cr);
                    }
                    Err(e) => {
                        let mut guard = first_err.lock().unwrap();
                        if guard.is_none() {
                            *guard = Some(e);
                        }
                        break;
                    }
                }
            });
        }
    });

    if let Some(err) = first_err.into_inner().unwrap() {
        return Err(CliError::Message(err));
    }
    let mut computed = done.into_inner().unwrap();
    computed.sort_by(|a, b| a.t0_ms.cmp(&b.t0_ms).then_with(|| a.rid.cmp(&b.rid)));

    let computed_at_ms = Utc::now().timestamp_millis();
    eprintln!("[backfill] Step 3/4: Building partitioned Parquets (events by day, metrics by month)...");

    // Partition events by day, metrics by month
    let mut ev_by_day: BTreeMap<String, Vec<(&str, &ecg_core::Beat)>> = BTreeMap::new();
    let mut hr1_by_mon: BTreeMap<String, Vec<(&str, &ecg_core::metrics::Hr1MinRow)>> = BTreeMap::new();
    let mut hrv_by_mon: BTreeMap<String, Vec<(&str, &ecg_core::metrics::Hrv5MinRow)>> = BTreeMap::new();
    let mut hrly_by_mon: BTreeMap<String, Vec<(&str, &ecg_core::metrics::HourlyRow)>> = BTreeMap::new();

    for cr in &computed {
        for b in &cr.beats.beats {
            if b.rr_ms.is_finite() {
                ev_by_day
                    .entry(sh_day_of_ms(b.r_peak_ts_ms))
                    .or_default()
                    .push((cr.rid.as_str(), b));
            }
        }
        for r in &cr.metrics.hr_1min {
            hr1_by_mon
                .entry(sh_month_of_ms(r.ts_ms))
                .or_default()
                .push((cr.rid.as_str(), r));
        }
        for r in &cr.metrics.hrv_5min {
            hrv_by_mon
                .entry(sh_month_of_ms(r.ts_ms))
                .or_default()
                .push((cr.rid.as_str(), r));
        }
        for r in &cr.metrics.hourly {
            hrly_by_mon
                .entry(sh_month_of_ms(r.hour_ts_ms))
                .or_default()
                .push((cr.rid.as_str(), r));
        }
    }

    struct ReadyObject {
        layer: &'static str,
        tbl: Option<&'static str>,
        key: String,
        rows: i64,
        t0: String,
        t_end: String,
        version: &'static str,
        bytes: Vec<u8>,
    }

    let mut ready: Vec<ReadyObject> = Vec::new();
    for (day, mut items) in ev_by_day {
        items.sort_by(|a, b| a.1.r_peak_ts_ms.cmp(&b.1.r_peak_ts_ms).then_with(|| a.0.cmp(b.0)));
        if items.is_empty() {
            continue;
        }
        let min_ts = items.first().unwrap().1.r_peak_ts_ms;
        let max_ts = items.last().unwrap().1.r_peak_ts_ms;
        let bytes = ecg_core::parquet_out::write_events_with_rid(&items, computed_at_ms)
            .map_err(CliError::Message)?;
        ready.push(ReadyObject {
            layer: "events",
            tbl: None,
            key: format!("data/events/day={day}/gen={}.parquet", random_gen()),
            rows: items.len() as i64,
            t0: ecg_core::types::unix_ms_to_iso8601(min_ts),
            t_end: ecg_core::types::unix_ms_to_iso8601(max_ts),
            version: ecg_core::EVENTS_VERSION,
            bytes,
        });
    }
    let events_day_files = ready.len();

    let mut hr_1min_month_files = 0usize;
    for (mon, mut items) in hr1_by_mon {
        items.sort_by(|a, b| a.1.ts_ms.cmp(&b.1.ts_ms).then_with(|| a.0.cmp(b.0)));
        if items.is_empty() {
            continue;
        }
        let min_ts = items.first().unwrap().1.ts_ms;
        let max_ts = items.last().unwrap().1.ts_ms;
        let bytes = ecg_core::parquet_out::write_hr_1min_with_rid(&items, computed_at_ms)
            .map_err(CliError::Message)?;
        hr_1min_month_files += 1;
        ready.push(ReadyObject {
            layer: "metrics",
            tbl: Some("hr_1min"),
            key: format!("data/metrics/hr_1min/month={mon}/gen={}.parquet", random_gen()),
            rows: items.len() as i64,
            t0: ecg_core::types::unix_ms_to_iso8601(min_ts),
            t_end: ecg_core::types::unix_ms_to_iso8601(max_ts),
            version: ecg_core::METRICS_VERSION,
            bytes,
        });
    }

    let mut hrv_5min_month_files = 0usize;
    for (mon, mut items) in hrv_by_mon {
        items.sort_by(|a, b| a.1.ts_ms.cmp(&b.1.ts_ms).then_with(|| a.0.cmp(b.0)));
        if items.is_empty() {
            continue;
        }
        let min_ts = items.first().unwrap().1.ts_ms;
        let max_ts = items.last().unwrap().1.ts_ms;
        let bytes = ecg_core::parquet_out::write_hrv_5min_with_rid(&items, computed_at_ms)
            .map_err(CliError::Message)?;
        hrv_5min_month_files += 1;
        ready.push(ReadyObject {
            layer: "metrics",
            tbl: Some("hrv_5min"),
            key: format!("data/metrics/hrv_5min/month={mon}/gen={}.parquet", random_gen()),
            rows: items.len() as i64,
            t0: ecg_core::types::unix_ms_to_iso8601(min_ts),
            t_end: ecg_core::types::unix_ms_to_iso8601(max_ts),
            version: ecg_core::METRICS_VERSION,
            bytes,
        });
    }

    let mut hourly_month_files = 0usize;
    for (mon, mut items) in hrly_by_mon {
        items.sort_by(|a, b| a.1.hour_ts_ms.cmp(&b.1.hour_ts_ms).then_with(|| a.0.cmp(b.0)));
        if items.is_empty() {
            continue;
        }
        let min_ts = items.first().unwrap().1.hour_ts_ms;
        let max_ts = items.last().unwrap().1.hour_ts_ms;
        let bytes = ecg_core::parquet_out::write_hourly_with_rid(&items, computed_at_ms)
            .map_err(CliError::Message)?;
        hourly_month_files += 1;
        ready.push(ReadyObject {
            layer: "metrics",
            tbl: Some("hourly"),
            key: format!("data/metrics/hourly/month={mon}/gen={}.parquet", random_gen()),
            rows: items.len() as i64,
            t0: ecg_core::types::unix_ms_to_iso8601(min_ts),
            t_end: ecg_core::types::unix_ms_to_iso8601(max_ts),
            version: ecg_core::METRICS_VERSION,
            bytes,
        });
    }

    let total_parquet_bytes: usize = ready.iter().map(|r| r.bytes.len()).sum();
    let daily_rows = if args.no_daily {
        Vec::new()
    } else {
        eprintln!("[backfill] Computing D1 daily summaries...");
        build_daily_rows(&computed)
    };

    if args.dry_run {
        let out = BackfillOutput {
            dry_run: true,
            records_processed: computed.len(),
            events_day_files,
            hr_1min_month_files,
            hrv_5min_month_files,
            hourly_month_files,
            daily_days: daily_rows.len(),
            total_parquet_bytes,
            reset_deleted_r2_objects: 0,
        };
        if global.json_mode() {
            write_json(&out, global.pretty)?;
        } else {
            println!(
                "[dry-run] Ready to rebuild {} record(s): events={}d, hr_1min={}m, hrv_5min={}m, hourly={}m ({:.2} MB total), daily={} day(s)",
                out.records_processed,
                out.events_day_files,
                out.hr_1min_month_files,
                out.hrv_5min_month_files,
                out.hourly_month_files,
                out.total_parquet_bytes as f64 / (1024.0 * 1024.0),
                out.daily_days
            );
        }
        return Ok(0);
    }

    eprintln!("[backfill] Step 4/4: Resetting old derived files and uploading freshly built partitions...");
    let reset_res = client.reset_derived(!args.no_daily)?;
    eprintln!(
        "  reset-derived cleared {} D1 file row(s) and {} R2 object(s)",
        reset_res.deleted_files, reset_res.deleted_r2_objects
    );

    let mut outputs: Vec<CompactionOutputSpec> = Vec::with_capacity(ready.len());
    let total_objs = ready.len();
    for (idx, obj) in ready.into_iter().enumerate() {
        let put_res = client.put_object(&obj.key, obj.bytes)?;
        outputs.push(CompactionOutputSpec {
            layer: obj.layer.to_string(),
            tbl: obj.tbl.map(str::to_string),
            key: obj.key,
            rows: Some(obj.rows),
            bytes: put_res.size as i64,
            t0: obj.t0,
            t_end: obj.t_end,
            version: Some(obj.version.to_string()),
            etag: Some(put_res.etag),
        });
        if (idx + 1) % 20 == 0 || idx + 1 == total_objs {
            eprintln!("  uploaded {}/{total_objs} parquet file(s)", idx + 1);
        }
    }

    let record_updates: Vec<CompactionRecordUpdate> = computed
        .iter()
        .map(|cr| CompactionRecordUpdate {
            record_id: cr.rid.clone(),
            events_version: Some(ecg_core::EVENTS_VERSION.to_string()),
            metrics_version: Some(ecg_core::METRICS_VERSION.to_string()),
            n_rr: Some(cr.n_rr),
            n_nn: Some(cr.n_nn),
            mean_sqi: cr.mean_sqi,
        })
        .collect();

    // Commit outputs in safe batches (max 150 outputs per D1 batch), then record_updates
    for chunk in outputs.chunks(150) {
        client.commit_compaction(&CompactionCommitBody {
            inputs: Vec::new(),
            outputs: chunk.to_vec(),
            compacted_records: Vec::new(),
            record_updates: Vec::new(),
        })?;
    }
    for chunk in record_updates.chunks(150) {
        client.commit_compaction(&CompactionCommitBody {
            inputs: Vec::new(),
            outputs: Vec::new(),
            compacted_records: Vec::new(),
            record_updates: chunk.to_vec(),
        })?;
    }

    if !daily_rows.is_empty() {
        for chunk in daily_rows.chunks(20) {
            client.upsert_daily(chunk)?;
        }
    }

    let out = BackfillOutput {
        dry_run: false,
        records_processed: computed.len(),
        events_day_files,
        hr_1min_month_files,
        hrv_5min_month_files,
        hourly_month_files,
        daily_days: daily_rows.len(),
        total_parquet_bytes,
        reset_deleted_r2_objects: reset_res.deleted_r2_objects,
    };
    if global.json_mode() {
        write_json(&out, global.pretty)?;
    } else {
        println!(
            "Backfill complete: {} record(s) -> events={}d, hr_1min={}m, hrv_5min={}m, hourly={}m ({:.2} MB), daily={} day(s), wiped {} old R2 object(s)",
            out.records_processed,
            out.events_day_files,
            out.hr_1min_month_files,
            out.hrv_5min_month_files,
            out.hourly_month_files,
            out.total_parquet_bytes as f64 / (1024.0 * 1024.0),
            out.daily_days,
            out.reset_deleted_r2_objects
        );
    }
    Ok(0)
}
