use std::process::ExitCode;

use clap::{Parser, Subcommand};

use er1_ecg_cli::api::{clear_blob_cache, Er1Client};
use er1_ecg_cli::commands::auth::{self, AuthSubcmd};
use er1_ecg_cli::commands::backfill::{self, BackfillArgs};
use er1_ecg_cli::commands::blob::{self, BlobArgs, PullArgs};
use er1_ecg_cli::commands::compact::{self, CompactArgs};
use er1_ecg_cli::commands::daily::{self, DailyArgs};
use er1_ecg_cli::commands::day::{self, DayArgs};
use er1_ecg_cli::commands::night::{self, NightArgs};
use er1_ecg_cli::commands::records::{self, RecordsSubcmd};
use er1_ecg_cli::commands::sleep::{self, SleepArgs};
use er1_ecg_cli::commands::sql::{self, SqlArgs};
use er1_ecg_cli::commands::summary::{self, SummaryArgs};
use er1_ecg_cli::commands::workouts::{self, WorkoutsArgs};
use er1_ecg_cli::commands::GlobalOpts;
use er1_ecg_cli::error::{CliError, Result};
use er1_ecg_cli::output::{is_json_output, print_error, write_json};

#[derive(Debug, Parser)]
#[command(
    name = "er1",
    version,
    about = "Fast native CLI for querying cloud ER1 ECG, HRV, sleep, and workout data via Cloudflare Access Managed OAuth (Device Flow RFC 8628)",
    after_help = "Exit Codes:\n  0  Success\n  1  Usage, validation, or API error\n  2  Authentication required / expired (run `er1 auth login`)"
)]
struct Cli {
    #[command(flatten)]
    global: GlobalOpts,

    #[command(subcommand)]
    command: Commands,
}

#[derive(Debug, Subcommand)]
enum Commands {
    /// Authenticate with Cloudflare Access Managed OAuth (Device Flow RFC 8628 by default)
    Auth {
        #[command(subcommand)]
        command: AuthSubcmd,
    },
    /// Execute a read-only SQL query directly against cloud D1 (daily, daily_extra, sleep_nights, workouts, records, files)
    Sql(SqlArgs),
    /// Download a single R2 object (/f/<key>) with ETag cache
    Blob(BlobArgs),
    /// Sync R2 parquet/ECGL0 files for a date range into a local DuckDB-ready Hive directory
    Pull(PullArgs),
    /// Aggregated health & lifestyle summary (ECG/HRV + sleep + workouts)
    Summary(SummaryArgs),
    /// List daily ECG/HRV metrics (pass --extra for lf_hf, hf_nu, sampen, etc.)
    Daily(DailyArgs),
    /// List or inspect published ECG records and R2 file artifacts
    Records {
        #[command(subcommand)]
        command: RecordsSubcmd,
    },
    /// Query sleep nights, architecture stats, weekday/weekend and bedtime buckets
    Sleep(SleepArgs),
    /// List or analyze HealthKit workouts (use --analyze or --day for ECG HR zones & recovery)
    Workouts(WorkoutsArgs),
    /// Deep overnight recovery analysis: true asleep HR/RMSSD, 30m nadir timing, sleep-stage HR, 30m curve
    Night(NightArgs),
    /// Intraday timeline (1h/30m/5m/1m): HR, p05-p95, RMSSD, DFA a1, LF/HF, and elevated-HR bouts
    Day(DayArgs),
    /// Compact uncompacted per-record Parquets into daily events / monthly metrics (single source of truth)
    Compact(CompactArgs),
    /// Rebuild all L1/L2 materialized Parquet + daily rows cleanly from L0 signal/*.ecgl0
    Backfill(BackfillArgs),
    /// Manage local R2 parquet blob cache
    Cache {
        #[command(subcommand)]
        command: CacheSubcmd,
    },
}

#[derive(Debug, Subcommand)]
enum CacheSubcmd {
    /// Remove all locally cached R2 parquet blobs and .etag files
    Clear,
}

fn dispatch(cli: Cli) -> Result<i32> {
    let g = &cli.global;
    match &cli.command {
        Commands::Auth { command } => auth::run(command, g),
        Commands::Cache {
            command: CacheSubcmd::Clear,
        } => {
            let res = clear_blob_cache();
            if g.json_mode() {
                write_json(
                    &serde_json::json!({
                        "ok": true,
                        "cache_dir": res.cache_dir,
                        "removed_files": res.removed_files
                    }),
                    g.pretty,
                )?;
            } else {
                println!(
                    "Cleared {} cached file(s) from {}",
                    res.removed_files, res.cache_dir
                );
            }
            Ok(0)
        }
        other => {
            let client = Er1Client::new(g.url.as_deref(), g.token.as_deref())?;
            match other {
                Commands::Sql(args) => sql::run(&client, args, g),
                Commands::Blob(args) => blob::run_blob(&client, args, g),
                Commands::Pull(args) => blob::run_pull(&client, args, g),
                Commands::Summary(args) => summary::run(&client, args, g),
                Commands::Daily(args) => daily::run(&client, args, g),
                Commands::Records { command } => records::run(&client, command, g),
                Commands::Sleep(args) => sleep::run(&client, args, g),
                Commands::Workouts(args) => workouts::run(&client, args, g),
                Commands::Night(args) => night::run(&client, args, g),
                Commands::Day(args) => day::run(&client, args, g),
                Commands::Compact(args) => compact::run(&client, args, g),
                Commands::Backfill(args) => backfill::run(&client, args, g),
                Commands::Auth { .. } | Commands::Cache { .. } => unreachable!(),
            }
        }
    }
}

fn main() -> ExitCode {
    let raw_args: Vec<String> = std::env::args().collect();
    let json_hint = is_json_output(
        raw_args.iter().any(|a| a == "--json"),
        raw_args.iter().any(|a| a == "--pretty"),
    );

    let cli = match Cli::try_parse() {
        Ok(c) => c,
        Err(e) => {
            use clap::error::ErrorKind;
            if matches!(e.kind(), ErrorKind::DisplayHelp | ErrorKind::DisplayVersion) {
                let _ = e.print();
                return ExitCode::SUCCESS;
            }
            if json_hint {
                print_error(&CliError::InvalidArgs(e.to_string()), true);
            } else {
                let _ = e.print();
            }
            return ExitCode::from(1);
        }
    };

    let json_mode = cli.global.json_mode();
    match dispatch(cli) {
        Ok(code) => ExitCode::from((code.clamp(0, 255)) as u8),
        Err(err) => {
            print_error(&err, json_mode);
            ExitCode::from(err.exit_code() as u8)
        }
    }
}
