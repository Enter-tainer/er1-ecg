use clap::{Args, Subcommand};

use crate::api::Er1Client;
use crate::commands::GlobalOpts;
use crate::error::Result;
use crate::output::{parse_iso_to_epoch, to_shanghai_dt, write_json};

#[derive(Debug, Clone, Subcommand)]
pub enum RecordsSubcmd {
    /// List published ECG records
    List(RecordsListArgs),
    /// Show detailed metadata and R2 file artifacts for one record
    Show { record_id: String },
}

#[derive(Debug, Clone, Args)]
pub struct RecordsListArgs {
    #[arg(long, default_value_t = 20)]
    pub limit: usize,
    #[arg(long, default_value_t = 0)]
    pub offset: usize,
}

pub fn run(client: &Er1Client, cmd: &RecordsSubcmd, global: &GlobalOpts) -> Result<i32> {
    match cmd {
        RecordsSubcmd::List(args) => {
            let page = client.list_records(args.limit, args.offset)?;
            if global.json_mode() {
                write_json(&page, global.pretty)?;
            } else {
                println!(
                    "Records ({} shown / {} total, offset {}):",
                    page.count, page.total, page.offset
                );
                println!(
                    "{:<16} {:<17} {:<17} {:>6} {:>6} {:>6} {:>8}",
                    "RECORD_ID", "START (+08)", "END (+08)", "DUR_H", "VALID%", "SQI", "BEATS"
                );
                for r in &page.records {
                    let s0 = parse_iso_to_epoch(&r.t0)
                        .and_then(to_shanghai_dt)
                        .map(|d| d.format("%Y-%m-%d %H:%M").to_string())
                        .unwrap_or_else(|| r.t0.clone());
                    let s1 = parse_iso_to_epoch(&r.t_end)
                        .and_then(to_shanghai_dt)
                        .map(|d| d.format("%Y-%m-%d %H:%M").to_string())
                        .unwrap_or_else(|| r.t_end.clone());
                    println!(
                        "{:<16} {:<17} {:<17} {:>6.2} {:>6.1} {:>6.3} {:>8}",
                        r.record_id,
                        s0,
                        s1,
                        r.duration_h,
                        r.valid_pct.unwrap_or(0.0),
                        r.mean_sqi.unwrap_or(0.0),
                        r.n_rr.unwrap_or(0)
                    );
                }
            }
            Ok(0)
        }
        RecordsSubcmd::Show { record_id } => {
            let rec = client.get_record(record_id)?;
            if global.json_mode() {
                write_json(&rec, global.pretty)?;
            } else {
                println!("Record   : {}", rec.record_id);
                println!("Span     : {} -> {} ({:.2}h)", rec.t0, rec.t_end, rec.duration_h);
                println!(
                    "Quality  : valid={:.2}% sqi={:.3} rr={} nn={}",
                    rec.valid_pct.unwrap_or(0.0),
                    rec.mean_sqi.unwrap_or(0.0),
                    rec.n_rr.unwrap_or(0),
                    rec.n_nn.unwrap_or(0)
                );
                println!("Files ({}):", rec.files.len());
                for f in &rec.files {
                    println!(
                        "  {:<8} {:<15} {:>9} B  {}",
                        f.layer,
                        f.tbl.as_deref().unwrap_or("-"),
                        f.bytes.unwrap_or(0),
                        f.key
                    );
                }
            }
            Ok(0)
        }
    }
}
