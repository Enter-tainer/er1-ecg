---
name: er1-ecg
description: >
  Query personal cloud ER1 single-lead ECG, HRV, circadian rhythm, sleep staging,
  and HealthKit workout records using the `er1` native CLI backed by Cloudflare
  Access Managed OAuth (Device Authorization Grant RFC 8628). Supports both free-form
  read-only D1 SQL (`er1 sql`) and R2 intraday parquet analytics (`night`, `day`,
  `workouts --analyze`, `pull`). Trigger whenever the user asks about their ECG,
  heart rate, HRV, RMSSD, sleep quality, workout cardiac load, fatigue/recovery,
  or recent health trends.
---

# ER1 ECG & Health Data Query Skill

Use the `er1` CLI to query personal cloud ECG/HRV/sleep/workout archives stored in
Cloudflare D1 + R2.

## 1. Authentication Preflight (Required First Step)

Always check session status before running query commands:

```bash
er1 auth status --json
```

- **Exit code `0`**: Authenticated (or targeting local `wrangler dev` with `--url`).
  Proceed with query commands.
- **Exit code `2`** (`"error": "auth_required"`): Not logged in or session expired.
  **Do NOT try to bypass Cloudflare Access or scrape web pages.** Ask the user to
  authenticate in their terminal via Cloudflare Access **Device Authorization (RFC 8628)**:
  ```bash
  er1 auth login --url https://<your-ecg-host>
  ```
  The CLI prints a short `User Code` and `Verification URL` (and opens the browser
  locally unless `--no-browser` is passed). Works identically on desktop, SSH, WSL,
  and containers — no localhost callback port or URL copy-paste needed.
  *(Legacy PKCE callback fallback is still available via `--pkce` or `--manual`.)*

*(Note: When stdout is piped by an agent, `er1` emits compact JSON automatically;
passing `--json` explicitly guarantees machine-readable output and structured
`{ "error": ..., "message": ... }` errors. Access tokens auto-refresh transparently
using `refresh_token`.)*

## 2. Data Layout: What Lives in D1 vs R2 Parquet

- **Cloudflare D1 (free-form read-only SQL via `er1 sql`)**:
  - `daily` (92 cols): per-day `resting_hr`, `rest_hr`, `rest_rmssd`, `rest_sdnn`,
    `rest_dfa_a1`, `rest_dc_ms`, `night_hr_clock`, `day_hr_clock`, `hr_dip_pct`,
    `cos_peak_hour`, `active_min`, `ectopic_count`, `couplets`, `triplets`, `nsvt`,
    `pause_candidate_gt2s`, `missed_beat_suspect_count`, `coverage_pct`, `mean_sqi`.
  - `daily_extra` (17 cols): `lf_hf`, `hf_nu`, `lf_nu`, `tp_ms2`, `ulf_ms2`, `vlf_ms2`,
    `lf_ms2`, `hf_ms2`, `f_slope`, `sampen`, `pip`, `ials`, `pss`, `pas`, `dr2/dr4/dr8`.
  - `sleep_nights`: `night` (wake-up date in `Asia/Shanghai`), `sleep_start`, `sleep_end`,
    `tst_min`, `deep_min`, `core_min`, `rem_min`, `waso_min`, `efficiency`, `staged`,
    `segments` (`[[k, start_epoch, end_epoch], ...]`, `k`: 0=inBed 1=asleep 2=awake 3=core 4=deep 5=rem).
  - `workouts`: `uuid`, `start_ts`, `end_ts`, `activity_type` (HKWorkoutActivityType), `duration_s`, `source_name`, `deleted_at`.
  - `records` & `files`: R2 catalog index.
  - **D1 100-column limit**: Never `SELECT d.*, e.* FROM daily d JOIN daily_extra e` (109 cols > D1 100-col limit). Select only the columns you need, or query `daily` and `daily_extra` separately.
- **Cloudflare R2 Parquet (intraday metrics, cached locally via ETag)**:
  - `hr_1min` (~20 KB/day): 1-min `mean_hr`, `hr_p05`, `hr_p95`, `artifact_frac`, `mean_sqi`.
  - `hrv_5min` (~40 KB/day): 5-min `rmssd`, `sdnn`, `dfa_a1`, `lf_hf`, `hf_nu`, `dc_ms`, `usable`.
  - `hourly` (~10 KB/day): hourly `ectopic_count`, `pause_count_gt2s`, `missed_beat_suspect_count`.
  - `events` (~1–2 MB/day): beat-by-beat R-peaks & RR intervals.
  - `signal` (`data.ecgl0`, ~7 MB/day): lossless 125 Hz single-lead ECG waveform.

## 3. Intent -> Command Routing

| User Question / Intent | Command |
| --- | --- |
| Arbitrary ad-hoc D1 query (trends, weekly rollups, correlations, schema) | `er1 sql "SELECT day, resting_hr, rest_rmssd FROM daily ORDER BY day DESC LIMIT 14" --json` |
| Overall health & lifestyle summary (ECG + sleep + workouts) | `er1 summary [--days 30 \| --from YYYY-MM-DD --to YYYY-MM-DD] --json` |
| Daily metrics table (optionally with `daily_extra` spectral/nonlinear cols) | `er1 daily [--days 14 \| --from ... --to ...] [--extra] --json` |
| Last night / specific night deep recovery (true asleep HR/RMSSD, nadir %, stages, 30m curve) | `er1 night [YYYY-MM-DD] --json` |
| Intraday detail (nap check, afternoon dip, activity bouts, 1m/5m/30m/1h curve) | `er1 day [YYYY-MM-DD] [--freq 1h\|30m\|5m\|1m] [--from HH:MM --to HH:MM] --json` |
| Sleep summary, weekday vs weekend, bedtime buckets | `er1 sleep [--days 30 \| --night YYYY-MM-DD] [--segments] --json` |
| Workout list or ECG HR zones & post-exercise HR recovery (HRR1/+30m/+1h) | `er1 workouts [--days 30 \| --day YYYY-MM-DD] [--analyze] --json` |
| List or inspect ECG records & R2 object keys | `er1 records list [--limit 20] --json` / `er1 records show <RID> --json` |
| Compact per-record Parquets into daily `events` + monthly `metrics` | `er1 compact [--status \| --dry-run \| --min-age-hours 0]` |
| Full L0 (`signal/*.ecgl0`) → L1/L2 + `daily` materialized view rebuild | `er1 backfill [--dry-run \| --yes] [--no-daily] [-j 8]` |
| Pull R2 parquet/ECGL0 into local Hive dir for custom DuckDB/Python SQL | `er1 pull [--days 7] [--tables hr_1min,hrv_5min,hourly] [-o .er1-lake] --json` |
| Download a single R2 object | `er1 blob <r2-key> -o <file>` |
| Clear local R2 blob cache | `er1 cache clear --json` |

## 4. Critical Domain Pitfalls (Always Respect)

1. **Single-Lead ECG Cannot Separate PVC vs PAC**:
   - Report total reliable ectopic count/burden (`ectopic_count`), never interpret `pvc_burden_pct` vs `pac_burden_pct` separately as clinical PVC/PAC load.
2. **Pauses vs Electrode Detachment / Missed Beats**:
   - Raw `rr_gt2s_count` is usually motion artifact; check `pause_candidate_gt2s` AND inspect `hourly_audit` (`min_hr < 10 bpm` or dropping `valid_pct`/`sqi` indicates loose electrode patch, not sinus pause).
3. **`night_hr_clock` (00–06) vs True Asleep HR**:
   - For late sleepers (onset 01:00–03:30), `night_hr_clock` includes awake pre-sleep hours and `day_hr_clock` (08–20) may include sleeping morning hours. Always prefer `er1 night` (`asleep_hr_median`, `nadir_30m_hr`) for genuine sleep cardiac recovery.
4. **Filter Partial Sleep Fragments (`tst_min < 180`)**:
   - Watch/HealthKit sync can occasionally store a short morning snooze fragment (<3h). Separate `complete_nights (>=180m)` from `partial_nights (<180m)` before computing averages or correlations.
5. **Medical Disclaimer**:
   - Single-lead ER1 and wearable analytics are for personal health tracking and training reflection, never medical diagnosis.
