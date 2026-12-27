use std::io::{self, Read};

use clap::Args;
use serde_json::Value;

use crate::api::Er1Client;
use crate::commands::GlobalOpts;
use crate::error::{CliError, Result};
use crate::output::write_json;

#[derive(Debug, Clone, Args)]
pub struct SqlArgs {
    /// Read-only SQL query against D1 (tables: daily, daily_extra, sleep_nights, workouts, records, files). Pass "-" or omit to read from stdin.
    pub query: Option<String>,
    /// Positional bind parameters (repeatable, e.g. --param 2026-12-20 --param 2026-12-27)
    #[arg(long = "param", short = 'p')]
    pub params: Vec<String>,
    /// Max rows returned (default 1000, max 5000)
    #[arg(long)]
    pub limit: Option<usize>,
}

fn parse_param_value(raw: &str) -> Value {
    if raw.eq_ignore_ascii_case("null") {
        return Value::Null;
    }
    if let Ok(i) = raw.parse::<i64>() {
        return Value::Number(i.into());
    }
    if let Ok(f) = raw.parse::<f64>() {
        if let Some(n) = serde_json::Number::from_f64(f) {
            return Value::Number(n);
        }
    }
    Value::String(raw.to_string())
}

fn format_cell(v: &Value) -> String {
    match v {
        Value::Null => "-".to_string(),
        Value::Bool(b) => b.to_string(),
        Value::Number(n) => {
            if let Some(f) = n.as_f64() {
                if n.is_i64() || n.is_u64() {
                    n.to_string()
                } else {
                    format!("{f:.3}")
                }
            } else {
                n.to_string()
            }
        }
        Value::String(s) => {
            if s.chars().count() > 48 {
                let mut t: String = s.chars().take(45).collect();
                t.push_str("...");
                t
            } else {
                s.clone()
            }
        }
        other => {
            let s = other.to_string();
            if s.chars().count() > 48 {
                let mut t: String = s.chars().take(45).collect();
                t.push_str("...");
                t
            } else {
                s
            }
        }
    }
}

pub fn run(client: &Er1Client, args: &SqlArgs, global: &GlobalOpts) -> Result<i32> {
    let sql = match args.query.as_deref() {
        Some("-") | None => {
            let mut buf = String::new();
            io::stdin().read_to_string(&mut buf)?;
            buf
        }
        Some(q) => q.to_string(),
    };
    let trimmed = sql.trim();
    if trimmed.is_empty() {
        return Err(CliError::InvalidArgs(
            "SQL query is empty. Example: er1 sql \"SELECT day, resting_hr, rest_rmssd FROM daily ORDER BY day DESC LIMIT 7\""
                .to_string(),
        ));
    }

    let params: Vec<Value> = args.params.iter().map(|s| parse_param_value(s)).collect();
    let resp = client.run_sql(trimmed, &params, args.limit)?;

    if global.json_mode() {
        write_json(&resp, global.pretty)?;
    } else if resp.rows.is_empty() {
        println!("(0 rows)");
    } else {
        let cols = &resp.columns;
        let mut widths: Vec<usize> = cols.iter().map(|c| c.chars().count()).collect();
        let formatted: Vec<Vec<String>> = resp
            .rows
            .iter()
            .map(|row| {
                cols.iter()
                    .enumerate()
                    .map(|(i, c)| {
                        let s = row.get(c).map(format_cell).unwrap_or_else(|| "-".into());
                        widths[i] = widths[i].max(s.chars().count());
                        s
                    })
                    .collect()
            })
            .collect();

        let header: Vec<String> = cols
            .iter()
            .enumerate()
            .map(|(i, c)| format!("{:<width$}", c, width = widths[i]))
            .collect();
        println!("{}", header.join("  "));
        let sep: Vec<String> = widths.iter().map(|w| "-".repeat(*w)).collect();
        println!("{}", sep.join("  "));
        for row in formatted {
            let line: Vec<String> = row
                .iter()
                .enumerate()
                .map(|(i, cell)| format!("{:<width$}", cell, width = widths[i]))
                .collect();
            println!("{}", line.join("  "));
        }
        println!(
            "\n({} row{}{})",
            resp.count,
            if resp.count == 1 { "" } else { "s" },
            if resp.truncated { ", truncated" } else { "" }
        );
    }
    Ok(0)
}
