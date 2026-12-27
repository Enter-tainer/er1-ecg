use chrono::Duration;
use clap::Args;

use crate::analysis::{daily_f64, daily_i64, daily_str};
use crate::api::Er1Client;
use crate::commands::GlobalOpts;
use crate::error::Result;
use crate::output::{parse_ymd, today_shanghai, write_json};

#[derive(Debug, Clone, Args)]
pub struct DailyArgs {
    /// Number of recent days to show (ignored when --from is specified)
    #[arg(long, default_value_t = 14)]
    pub days: i64,
    /// Start date (YYYY-MM-DD, inclusive)
    #[arg(long)]
    pub from: Option<String>,
    /// End date (YYYY-MM-DD, inclusive)
    #[arg(long)]
    pub to: Option<String>,
    /// Include 17 extra frequency/nonlinear columns from daily_extra (lf_hf, hf_nu, sampen, etc.)
    #[arg(long)]
    pub extra: bool,
}

pub fn run(client: &Er1Client, args: &DailyArgs, global: &GlobalOpts) -> Result<i32> {
    let to_date = match args.to.as_deref() {
        Some(s) => parse_ymd(s, "to")?,
        None => today_shanghai(),
    };
    let from_date = match args.from.as_deref() {
        Some(s) => parse_ymd(s, "from")?,
        None => to_date - Duration::days((args.days.max(1)) - 1),
    };
    let from_s = from_date.format("%Y-%m-%d").to_string();
    let to_s = to_date.format("%Y-%m-%d").to_string();
    let resp = client.list_daily(Some(&from_s), Some(&to_s), args.extra)?;

    if global.json_mode() {
        write_json(&resp, global.pretty)?;
    } else {
        println!("Daily ECG metrics ({from_s} to {to_s}, {} rows):", resp.count);
        if args.extra {
            println!(
                "{:<10} {:>5} {:>5} {:>6} {:>6} {:>6} {:>5} {:>5} {:>4} {:>4} {:>5} {:>5}",
                "DAY", "COV%", "RHR", "rHR", "RMSSD", "NgtHR", "Dip%", "DC", "ActM", "Ect", "LF/HF", "HFnu"
            );
        } else {
            println!(
                "{:<10} {:>5} {:>5} {:>6} {:>6} {:>6} {:>5} {:>5} {:>4} {:>4}",
                "DAY", "COV%", "RHR", "rHR", "RMSSD", "NgtHR", "Dip%", "DC", "ActM", "Ect"
            );
        }
        let f1 = |v: Option<f64>| v.map(|x| format!("{x:.1}")).unwrap_or_else(|| "-".into());
        let f2 = |v: Option<f64>| v.map(|x| format!("{x:.2}")).unwrap_or_else(|| "-".into());
        let fi = |v: Option<i64>| v.map(|x| format!("{x}")).unwrap_or_else(|| "-".into());
        for row in &resp.rows {
            let day = daily_str(row, "day").unwrap_or("-");
            let cov = daily_f64(row, "coverage_pct")
                .map(|x| format!("{x:.0}"))
                .unwrap_or_else(|| "-".into());
            if args.extra {
                println!(
                    "{:<10} {:>5} {:>5} {:>6} {:>6} {:>6} {:>5} {:>5} {:>4} {:>4} {:>5} {:>5}",
                    day,
                    cov,
                    f1(daily_f64(row, "resting_hr")),
                    f1(daily_f64(row, "rest_hr")),
                    f1(daily_f64(row, "rest_rmssd")),
                    f1(daily_f64(row, "night_hr_clock")),
                    f1(daily_f64(row, "hr_dip_pct")),
                    f1(daily_f64(row, "rest_dc_ms")),
                    fi(daily_i64(row, "active_min")),
                    fi(daily_i64(row, "ectopic_count")),
                    f2(daily_f64(row, "lf_hf")),
                    f1(daily_f64(row, "hf_nu")),
                );
            } else {
                println!(
                    "{:<10} {:>5} {:>5} {:>6} {:>6} {:>6} {:>5} {:>5} {:>4} {:>4}",
                    day,
                    cov,
                    f1(daily_f64(row, "resting_hr")),
                    f1(daily_f64(row, "rest_hr")),
                    f1(daily_f64(row, "rest_rmssd")),
                    f1(daily_f64(row, "night_hr_clock")),
                    f1(daily_f64(row, "hr_dip_pct")),
                    f1(daily_f64(row, "rest_dc_ms")),
                    fi(daily_i64(row, "active_min")),
                    fi(daily_i64(row, "ectopic_count")),
                );
            }
        }
    }
    Ok(0)
}
