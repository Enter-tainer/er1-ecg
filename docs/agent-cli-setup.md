# Agent CLI (`er1`) & Cloudflare Access Device Auth Setup

This guide explains how to connect the native Rust `er1` CLI and companion Agent Skill
([`skills/er1-ecg/SKILL.md`](../skills/er1-ecg/SKILL.md)) to your Cloudflare-hosted
`er1-ecg` deployment protected by **Cloudflare Access** using **Managed OAuth + Device
Authorization Grant (RFC 8628)** — with **zero** Access Bypass rules, **zero** local
callback port juggling, and seamless support across desktop, SSH, WSL, and containers.

## Architecture Overview

```text
1. One-time Login (RFC 9728 / RFC 8414 / RFC 7591 + RFC 8628 Device Flow + RFC 8707)
   er1 auth login --url https://<your-ecg-host>
     -> probes /api/agent/me (Accept: application/json) -> 401 + resource_metadata
     -> discovers /.well-known/oauth-authorization-server (device_authorization_endpoint)
     -> dynamically registers a public device client (DCR)
     -> prints Verification URL + short User Code (and optionally opens browser)
     -> user approves in any browser (phone / laptop) via normal Cloudflare Access login
     -> CLI polls token_endpoint -> stores access_token & long-lived refresh_token (0600)

2. Free-form D1 SQL + Structured Health Analytics
   er1 sql "SELECT day, resting_hr, rest_rmssd FROM daily ORDER BY day DESC LIMIT 7"
     -> Authorization: Bearer <access_token> (auto-refreshed via refresh_token)
     -> POST /api/agent/sql (strict single-statement read-only SQL guard in Worker)

   er1 night / er1 day / er1 workouts --analyze / er1 pull
     -> fetches R2 parquet metrics (/f/*) with local ETag cache
     -> decodes hr_1min / hrv_5min / hourly natively in Rust (or exports Hive dir for DuckDB)
```

---

## Step 1: Enable Managed OAuth + Device Authorization in Cloudflare Access

In **Cloudflare Zero Trust Dashboard**:

1. Go to **Access** → **Applications** and open your `er1-ecg` self-hosted application.
2. Open **Settings / Additional settings** → **OAuth** → **Managed OAuth**:
   - Turn **Managed OAuth** **ON**.
   - Turn **Allow device authorization** **ON** (RFC 8628 — recommended for CLI/SSH/agents).
   - *(Optional)* Turn **Allow localhost / loopback clients** **ON** if you also want `--pkce` fallback.
   - Set **Grant session duration** (refresh token lifetime) to e.g. `30d` or `1y` so you rarely need to re-login.
3. Save the application.

---

## Step 2: Deploy the Updated Worker

The Worker now includes:
- `GET /api/agent/me` — Managed OAuth discovery probe & session identity check
- `POST /api/agent/sql` — read-only single-statement D1 SQL query endpoint
- `GET /api/daily?extra=1` — optional merge of `daily_extra` (17 spectral/nonlinear columns)
- `cf/worker/src/auth.ts` — unchanged; Cloudflare Access validates the Managed OAuth Bearer token at the edge and injects the standard `Cf-Access-Jwt-Assertion` RS256 JWT (`POLICY_AUD`) before invoking the Worker

Deploy from `cf/worker`:

```bash
pnpm --dir cf/worker test
pnpm --dir cf/worker typecheck
pnpm --dir cf/worker deploy
```

Verify Managed OAuth discovery from your terminal:

```bash
curl -sS -o /dev/null -D - -H "Accept: application/json" https://<your-ecg-host>/api/agent/me
# Expected: HTTP 401 with Www-Authenticate: Bearer ..., resource_metadata="..."
```

---

## Step 3: Build & Install the `er1` CLI

Requires the Rust toolchain (`cargo`). On Windows, if `%TEMP%` is unwritable for `cl.exe`, point `TMP`/`TEMP` to a writable directory first.

```bash
cargo install --path cli   # installs `er1` onto your PATH
```

Or build locally without installing:

```bash
cargo build --release --manifest-path cli/Cargo.toml
# binary at cli/target/release/er1(.exe)
```

Log in and query:

```bash
# Default RFC 8628 Device Flow (works locally and over SSH):
er1 auth login --url https://<your-ecg-host>

# Headless / SSH without attempting to launch a local browser:
er1 auth login --url https://<your-ecg-host> --no-browser

# Check auth status:
er1 auth status

# Free-form read-only D1 SQL:
er1 sql "SELECT day, resting_hr, rest_rmssd, ectopic_count FROM daily ORDER BY day DESC LIMIT 7"

# High-level & intraday commands:
er1 summary --days 30
er1 night
er1 day --freq 30m
er1 workouts --days 14 --analyze
er1 pull --days 7 --tables hr_1min,hrv_5min,hourly -o .er1-lake

# Single-source-of-truth compaction (daily events + monthly metrics) & L0 backfill:
er1 compact --status
er1 compact                # merges uncompacted Parquets and deletes old fragments
er1 backfill --dry-run     # preview full L0 (signal/*.ecgl0) -> L1/L2 + daily rebuild
er1 backfill --yes         # reset derived views and rebuild cleanly from L0
```

Credentials are saved in your OS application data directory (`0600` on Unix):
- Windows: `%LOCALAPPDATA%\er1-ecg\oauth.json`
- macOS: `~/Library/Application Support/er1-ecg/oauth.json`
- Linux: `$XDG_DATA_HOME/er1-ecg/oauth.json` (default `~/.local/share/er1-ecg/oauth.json`)

Environment overrides: `ER1_URL`, `ER1_TOKEN`, `ER1_AUTH_FILE`, `ER1_CONFIG_DIR`, `ER1_CACHE_DIR`.

### Local Development Mode (No Cloudflare Required)

When running `pnpm --dir cf/worker dev` (`http://127.0.0.1:8787`, `DEV_NO_AUTH=1`), the CLI detects `local_dev: true` automatically:

```bash
er1 --url http://127.0.0.1:8787 auth status
er1 --url http://127.0.0.1:8787 sql "SELECT name FROM sqlite_master WHERE type='table'"
```
