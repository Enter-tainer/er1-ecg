use chrono::Duration;
use clap::Args;
use serde::Serialize;

use crate::analysis::{
    analyze_workout_hr, deduplicate_workouts, records_overlapping, workout_label,
    WorkoutHrAnalysis,
};
use crate::api::{Er1Client, WorkoutRow};
use crate::commands::GlobalOpts;
use crate::error::Result;
use crate::output::{day_bounds_shanghai, parse_ymd, round_val, to_shanghai_dt, today_shanghai, write_json};
use crate::parquet_read::{read_hr_1min, Hr1Min};

#[derive(Debug, Clone, Args)]
pub struct WorkoutsArgs {
    /// Number of recent days to query (ignored when --from or --day is given)
    #[arg(long, default_value_t = 30)]
    pub days: i64,
    /// Start date (YYYY-MM-DD, inclusive)
    #[arg(long)]
    pub from: Option<String>,
    /// End date (YYYY-MM-DD, inclusive)
    #[arg(long)]
    pub to: Option<String>,
    /// Query and analyze workouts on a single date (YYYY-MM-DD, implies --analyze)
    #[arg(long)]
    pub day: Option<String>,
    /// Join with R2 hr_1min parquet to compute HR zones and post-exercise HR recovery (HRR1, +30m, +1h, +2h)
    #[arg(long)]
    pub analyze: bool,
    /// Disable automatic deduplication of overlapping dual-recorded workouts
    #[arg(long)]
    pub raw: bool,
}

#[derive(Serialize)]
struct WorkoutListItem {
    uuid: String,
    date: String,
    start: String,
    end: String,
    activity_type: i64,
    label: String,
    duration_min: f64,
    source_name: Option<String>,
}

#[derive(Serialize)]
struct WorkoutsOutput {
    from: String,
    to: String,
    count: usize,
    deduplicated: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    workouts: Option<Vec<WorkoutListItem>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    analyzed: Option<Vec<WorkoutHrAnalysis>>,
}

pub fn run(client: &Er1Client, args: &WorkoutsArgs, global: &GlobalOpts) -> Result<i32> {
    let (from_date, to_date, do_analyze) = if let Some(d_str) = args.day.as_deref() {
        let d = parse_ymd(d_str, "day")?;
        (d, d, true)
    } else {
        let to_d = match args.to.as_deref() {
            Some(s) => parse_ymd(s, "to")?,
            None => today_shanghai(),
        };
        let from_d = match args.from.as_deref() {
            Some(s) => parse_ymd(s, "from")?,
            None => to_d - Duration::days((args.days.max(1)) - 1),
        };
        (from_d, to_d, args.analyze)
    };

    let (t0, _) = day_bounds_shanghai(from_date);
    let (_, t1) = day_bounds_shanghai(to_date);
    let raw_list = client.list_workouts(t0, t1)?;
    let list: Vec<WorkoutRow> = if args.raw {
        raw_list
    } else {
        deduplicate_workouts(&raw_list)
    };

    let from_s = from_date.format("%Y-%m-%d").to_string();
    let to_s = to_date.format("%Y-%m-%d").to_string();

    if do_analyze {
        let records = client.list_all_records()?;
        let mut hr1_all: Vec<Hr1Min> = Vec::new();
        if !list.is_empty() {
            let min_ts = list.first().unwrap().start_ts;
            let max_ts = list.last().unwrap().end_ts + 9000.0;
            let matched_recs = records_overlapping(&records, min_ts, max_ts);
            for rec in matched_recs {
                if let Some(f) = rec
                    .files
                    .iter()
                    .find(|f| f.layer == "metrics" && f.tbl.as_deref() == Some("hr_1min"))
                {
                    let bytes = client.fetch_blob(&f.key, f.etag.as_deref(), global.no_cache)?;
                    hr1_all.extend(read_hr_1min(bytes)?);
                }
            }
            hr1_all.sort_by(|a, b| a.ts_sec.total_cmp(&b.ts_sec));
        }

        let analyzed: Vec<WorkoutHrAnalysis> = list
            .iter()
            .map(|w| analyze_workout_hr(w, &hr1_all))
            .collect();

        if global.json_mode() {
            write_json(
                &WorkoutsOutput {
                    from: from_s,
                    to: to_s,
                    count: analyzed.len(),
                    deduplicated: !args.raw,
                    workouts: None,
                    analyzed: Some(analyzed),
                },
                global.pretty,
            )?;
        } else {
            println!("Analyzed workouts ({from_s} to {to_s}, {} sessions):", analyzed.len());
            for a in &analyzed {
                println!(
                    "\n{} {}–{} | {} ({:.1}m) | ECG matched={}m",
                    a.date, a.start, a.end, a.label, a.duration_min, a.ecg_matched_min
                );
                if let Some(mean) = a.mean_hr {
                    println!(
                        "  HR mean={:.1} med={} peak1m={} (p95={})",
                        mean,
                        a.median_hr.map(|v| format!("{v:.1}")).unwrap_or_else(|| "-".into()),
                        a.peak_1m_hr.map(|v| format!("{v:.1}")).unwrap_or_else(|| "-".into()),
                        a.peak_p95_hr.map(|v| format!("{v:.1}")).unwrap_or_else(|| "-".into()),
                    );
                    if let Some(z) = &a.zones_min {
                        println!(
                            "  Zones(min): <115:{} | 115-135:{} | 135-155:{} | 155-170:{} | >=170:{}",
                            z.lt_115, z.z_115_135, z.z_135_155, z.z_155_170, z.ge_170
                        );
                    }
                    println!(
                        "  Recovery: end3m={} | HRR1={} | +30m={} | +1h={} | +2h={}",
                        a.end_3m_hr.map(|v| format!("{v:.1}")).unwrap_or_else(|| "-".into()),
                        a.hrr_1m.map(|v| format!("{v:+.1}")).unwrap_or_else(|| "-".into()),
                        a.post_30m_hr.map(|v| format!("{v:.1}")).unwrap_or_else(|| "-".into()),
                        a.post_1h_hr.map(|v| format!("{v:.1}")).unwrap_or_else(|| "-".into()),
                        a.post_2h_hr.map(|v| format!("{v:.1}")).unwrap_or_else(|| "-".into()),
                    );
                } else {
                    println!("  (No ECG data recorded during this workout)");
                }
            }
        }
        return Ok(0);
    }

    let items: Vec<WorkoutListItem> = list
        .iter()
        .map(|w| {
            let d0 = to_shanghai_dt(w.start_ts);
            let d1 = to_shanghai_dt(w.end_ts);
            WorkoutListItem {
                uuid: w.uuid.clone(),
                date: d0.map(|d| d.format("%Y-%m-%d").to_string()).unwrap_or_default(),
                start: d0.map(|d| d.format("%H:%M").to_string()).unwrap_or_default(),
                end: d1.map(|d| d.format("%H:%M").to_string()).unwrap_or_default(),
                activity_type: w.activity_type,
                label: workout_label(w.activity_type),
                duration_min: round_val(w.duration_s / 60.0, 1),
                source_name: w.source_name.clone(),
            }
        })
        .collect();

    if global.json_mode() {
        write_json(
            &WorkoutsOutput {
                from: from_s,
                to: to_s,
                count: items.len(),
                deduplicated: !args.raw,
                workouts: Some(items),
                analyzed: None,
            },
            global.pretty,
        )?;
    } else {
        println!("Workouts ({from_s} to {to_s}, {} sessions):", items.len());
        println!(
            "{:<10} {:<11} {:<10} {:>7}  SOURCE",
            "DATE", "TIME", "TYPE", "MIN"
        );
        for item in &items {
            println!(
                "{:<10} {}–{} {:<10} {:>7.1}  {}",
                item.date,
                item.start,
                item.end,
                item.label,
                item.duration_min,
                item.source_name.as_deref().unwrap_or("-")
            );
        }
    }
    Ok(0)
}
