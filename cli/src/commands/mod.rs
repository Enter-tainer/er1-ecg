use clap::Args;

use crate::output::is_json_output;

pub mod auth;
pub mod backfill;
pub mod blob;
pub mod compact;
pub mod daily;
pub mod day;
pub mod night;
pub mod records;
pub mod sleep;
pub mod sql;
pub mod summary;
pub mod workouts;

#[derive(Debug, Clone, Default, Args)]
pub struct GlobalOpts {
    /// Override ER1 ECG Worker base URL (or env ER1_URL)
    #[arg(long, global = true)]
    pub url: Option<String>,

    /// Override Bearer token (or env ER1_TOKEN)
    #[arg(long, global = true)]
    pub token: Option<String>,

    /// Force compact JSON output (automatic when stdout is not a TTY)
    #[arg(long, global = true)]
    pub json: bool,

    /// Force human-readable output even when piped
    #[arg(long, global = true)]
    pub pretty: bool,

    /// Bypass local R2 parquet blob cache
    #[arg(long = "no-cache", global = true)]
    pub no_cache: bool,
}

impl GlobalOpts {
    pub fn json_mode(&self) -> bool {
        is_json_output(self.json, self.pretty)
    }
}
