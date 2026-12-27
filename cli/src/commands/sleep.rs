use chrono::Duration;
use clap::Args;
use serde::Serialize;

use crate::analysis::{summarize_sleep, SleepSummaryStats};
use crate::api::{Er1Client, SleepNight};
use crate::commands::GlobalOpts;
use crate::error::Result;
use crate::output::{parse_ymd, today_shanghai, write_json};

#[derive(Debug, Clone, Args)]
pub struct SleepArgs {
    /// Number of recent nights to query (ignored when --from or --night is given)
    #[arg(long, default_value_t = 30)]
    pub days: i64,
    /// Start wake-date (YYYY-MM-DD, inclusive)
    #[arg(long)]
    pub from: Option<String>,
    /// End wake-date (YYYY-MM-DD, inclusive)
    #[arg(long)]
    pub to: Option<String>,
    /// Inspect a single wake-date (YYYY-MM-DD)
    #[arg(long)]
    pub night: Option<String>,
    /// Include raw sleep stage segments array in JSON output
    #[arg(long)]
    pub segments: bool,
}

#[derive(Serialize)]
struct SleepOutput {
    from: String,
    to: String,
    summary: SleepSummaryStats,
    nights: Vec<SleepNight>,
}

pub fn run(client: &Er1Client, args: &SleepArgs, global: &GlobalOpts) -> Result<i32> {
    let (from_s, to_s) = if let Some(n) = args.night.as_deref() {
        let d = parse_ymd(n, "night")?.format("%Y-%m-%d").to_string();
        (d.clone(), d)
    } else {
        let to_date = match args.to.as_deref() {
            Some(s) => parse_ymd(s, "to")?,
            None => today_shanghai(),
        };
        let from_date = match args.from.as_deref() {
            Some(s) => parse_ymd(s, "from")?,
            None => to_date - Duration::days((args.days.max(1)) - 1),
        };
        (
            from_date.format("%Y-%m-%d").to_string(),
            to_date.format("%Y-%m-%d").to_string(),
        )
    };

    let mut nights = client.list_sleep(&from_s, &to_s)?;
    let summary = summarize_sleep(&nights);

    if !args.segments {
        for n in &mut nights {
            n.segments.clear();
        }
    }

    if global.json_mode() {
        write_json(
            &SleepOutput {
                from: from_s,
                to: to_s,
                summary,
                nights,
            },
            global.pretty,
        )?;
    } else {
        println!(
            "Sleep ({from_s} to {to_s}): {} total ({} complete >=3h, {} partial <3h)",
            summary.total_nights, summary.complete_nights, summary.partial_nights
        );
        if let Some(tst) = &summary.tst_min {
            println!(
                "  Onset med={} | Wake med={} | Midpoint={} | TST med={:.2}h (mean {:.2}h, IQR {:.2}–{:.2}h)",
                summary.onset_median.as_deref().unwrap_or("-"),
                summary.wake_median.as_deref().unwrap_or("-"),
                summary.midpoint_median.as_deref().unwrap_or("-"),
                tst.median / 60.0,
                tst.mean / 60.0,
                tst.p25 / 60.0,
                tst.p75 / 60.0,
            );
            println!(
                "  Stages med: Deep {}% | Core {}% | REM {}% | >=7h: {}% | <6h: {}%",
                summary.deep_pct_median.map(|v| format!("{v:.1}")).unwrap_or_else(|| "-".into()),
                summary.core_pct_median.map(|v| format!("{v:.1}")).unwrap_or_else(|| "-".into()),
                summary.rem_pct_median.map(|v| format!("{v:.1}")).unwrap_or_else(|| "-".into()),
                summary.pct_ge_7h.map(|v| format!("{v:.0}")).unwrap_or_else(|| "-".into()),
                summary.pct_lt_6h.map(|v| format!("{v:.0}")).unwrap_or_else(|| "-".into()),
            );
        }
        if !summary.partial_dates.is_empty() {
            println!("  Partial (<3h) nights: {}", summary.partial_dates.join(", "));
        }
        println!();
        println!(
            "{:<10} {:>6} {:>6} {:>6} {:>5} {:>5} {:>5} {:>5}",
            "NIGHT", "ONSET", "WAKE", "TST_H", "DEEP%", "REM%", "WASO", "FLAG"
        );
        for n in &nights {
            let on = n
                .sleep_start
                .as_deref()
                .and_then(|s| s.get(11..16))
                .unwrap_or("-");
            let wk = n
                .sleep_end
                .as_deref()
                .and_then(|s| s.get(11..16))
                .unwrap_or("-");
            let tst = n.tst_min.unwrap_or(0);
            let dp = if n.staged && tst > 0 {
                format!("{:.0}", 100.0 * (n.deep_min.unwrap_or(0) as f64) / (tst as f64))
            } else {
                "-".into()
            };
            let rm = if n.staged && tst > 0 {
                format!("{:.0}", 100.0 * (n.rem_min.unwrap_or(0) as f64) / (tst as f64))
            } else {
                "-".into()
            };
            let flag = if tst < 180 { "partial" } else { "" };
            println!(
                "{:<10} {:>6} {:>6} {:>6.2} {:>5} {:>5} {:>5} {:>5}",
                n.night,
                on,
                wk,
                (tst as f64) / 60.0,
                dp,
                rm,
                n.waso_min.unwrap_or(0),
                flag
            );
        }
    }
    Ok(0)
}
