/**
 * 入库 commit 后自动重算受影响的本地日 daily。
 *
 * 数据流（source of truth = 浏览器里的 Rust/WASM）：
 *   1. 从 record 的 t0/t_end 算受影响本地日；
 *   2. 从 catalog 找与这些日相交的**所有记录**（不只当前记录）；
 *   3. DuckDB-WASM 读这些记录的 events + hourly；
 *   4. 拍成 typed arrays → `computeDailyJson` → 109 列；
 *   5. POST /api/daily，Worker 整行 upsert。
 *
 * 这里不做任何指标计算，只做取数/搬运；失败由上传页降级成 warning。
 */
import { filesCovering, loadCatalog, refsOf, upsertDaily } from '../api';
import type { Catalog, DailyUpsertRow, RecordRow } from '../api';
import { parquetScan, query } from '../duck';
import type { Row } from '../duck';
import { DAY_MS, SH_OFFSET_MS } from '../charts/theme';

/** 只声明 auto.ts 用到的 wasm 导出，避免和 upload 的 mock 类型耦合。 */
export interface DailyWasm {
  computeDailyJson: (
    day: string,
    rids: string,
    tMs: Float64Array,
    rrMs: Float64Array,
    isNn: Uint8Array,
    quality: Float32Array,
    ectopic: Uint8Array,
    missed: Uint8Array,
    recordIdx: Uint16Array,
    hourlyTMs: Float64Array,
    hourlyRsp: Float32Array,
    hourlyPause2: Int32Array,
    hourlyPause3: Int32Array,
    hourlyEctopic: Int32Array,
    hourlyTachy: Float32Array,
    hr1Ms: Float64Array,
    hr1Hr: Float32Array,
  ) => string;
}

export function dayOfMs(t: number): string {
  return new Date(t + SH_OFFSET_MS).toISOString().slice(0, 10);
}

/** 一条记录覆盖的本地日（含首尾；24 h 记录通常两天） */
export function affectedLocalDays(t0: string, tEnd: string): string[] {
  const a = Date.parse(t0);
  const b = Date.parse(tEnd);
  if (!Number.isFinite(a) || !Number.isFinite(b) || b < a) return [];
  const out: string[] = [];
  let day = dayOfMs(a);
  const end = dayOfMs(b);
  for (let guard = 0; day <= end && guard < 400; guard++) {
    out.push(day);
    day = dayOfMs(Date.parse(`${day}T00:00:00+08:00`) + DAY_MS);
  }
  return out;
}

function dayStartMs(day: string): number {
  return Date.parse(`${day}T00:00:00+08:00`);
}

function overlaps(r: RecordRow, start: number, end: number): boolean {
  const a = Date.parse(r.t0);
  const b = Date.parse(r.t_end);
  return Number.isFinite(a) && Number.isFinite(b) && a < end && b >= start;
}

function num(v: unknown): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : NaN;
}

function bool(v: unknown): boolean {
  return v === true;
}

function str(v: unknown): string {
  return v == null ? '' : String(v);
}

async function loadEvents(cat: Catalog, records: RecordRow[]): Promise<{
  rids: string[];
  tMs: Float64Array;
  rrMs: Float64Array;
  isNn: Uint8Array;
  quality: Float32Array;
  ectopic: Uint8Array;
  missed: Uint8Array;
  recordIdx: Uint16Array;
}> {
  const startMs = Math.min(...records.map((r) => Date.parse(r.t0)).filter(Number.isFinite));
  const endMs = Math.max(...records.map((r) => Date.parse(r.t_end)).filter(Number.isFinite));
  const refs = Number.isFinite(startMs) && Number.isFinite(endMs)
    ? refsOf(filesCovering(cat, 'events', null, startMs, endMs))
    : [];
  if (!refs.length) {
    return {
      rids: [],
      tMs: new Float64Array(),
      rrMs: new Float64Array(),
      isNn: new Uint8Array(),
      quality: new Float32Array(),
      ectopic: new Uint8Array(),
      missed: new Uint8Array(),
      recordIdx: new Uint16Array(),
    };
  }
  const scan = await parquetScan(refs, { hive: true, unionByName: true });
  const ridSet = new Set(records.map((r) => r.record_id));
  const aIso = new Date(startMs).toISOString();
  const bIso = new Date(endMs + 1000).toISOString();
  const rows = await query(
    `SELECT record_id,
            CAST(epoch_ms(r_peak_ts) AS DOUBLE) AS t,
            CAST(rr_ms AS DOUBLE) AS rr,
            CAST(is_nn AS BOOLEAN) AS nn,
            CAST(quality AS DOUBLE) AS q,
            ectopic_class,
            CAST(missed_beat_suspect AS BOOLEAN) AS miss
     FROM ${scan}
     WHERE r_peak_ts >= TIMESTAMPTZ '${aIso}' AND r_peak_ts <= TIMESTAMPTZ '${bIso}'
     ORDER BY r_peak_ts`,
  );
  const filtered = rows.filter((row) => {
    const rid = str(row['record_id']);
    return !rid || ridSet.has(rid);
  });
  const rids: string[] = [];
  const ridIdx = new Map<string, number>();
  const tMs = new Float64Array(filtered.length);
  const rrMs = new Float64Array(filtered.length);
  const isNn = new Uint8Array(filtered.length);
  const quality = new Float32Array(filtered.length);
  const ectopic = new Uint8Array(filtered.length);
  const missed = new Uint8Array(filtered.length);
  const recordIdx = new Uint16Array(filtered.length);
  filtered.forEach((row: Row, i: number) => {
    const rid = str(row['record_id']);
    let ri = ridIdx.get(rid);
    if (ri == null) {
      ri = rids.length;
      ridIdx.set(rid, ri);
      rids.push(rid);
    }
    tMs[i] = num(row['t']);
    rrMs[i] = num(row['rr']);
    isNn[i] = bool(row['nn']) ? 1 : 0;
    quality[i] = num(row['q']);
    const cls = str(row['ectopic_class']);
    ectopic[i] = cls === 'PVC_like' ? 1 : cls === 'PAC_like' ? 2 : 0;
    missed[i] = bool(row['miss']) ? 1 : 0;
    recordIdx[i] = ri;
  });
  return { rids, tMs, rrMs, isNn, quality, ectopic, missed, recordIdx };
}

async function loadHourly(cat: Catalog, records: RecordRow[]): Promise<{
  tMs: Float64Array;
  rsp: Float32Array;
  pause2: Int32Array;
  pause3: Int32Array;
  ectopic: Int32Array;
  tachy: Float32Array;
}> {
  const startMs = Math.min(...records.map((r) => Date.parse(r.t0)).filter(Number.isFinite));
  const endMs = Math.max(...records.map((r) => Date.parse(r.t_end)).filter(Number.isFinite));
  const refs = Number.isFinite(startMs) && Number.isFinite(endMs)
    ? refsOf(filesCovering(cat, 'metrics', 'hourly', startMs, endMs))
    : [];
  if (!refs.length) {
    return {
      tMs: new Float64Array(),
      rsp: new Float32Array(),
      pause2: new Int32Array(),
      pause3: new Int32Array(),
      ectopic: new Int32Array(),
      tachy: new Float32Array(),
    };
  }
  const scan = await parquetScan(refs, { hive: false, unionByName: true });
  const aIso = new Date(startMs - 3600_000).toISOString();
  const bIso = new Date(endMs + 3600_000).toISOString();
  const rows = await query(
    `SELECT CAST(epoch_ms(hour_ts) AS DOUBLE) AS t,
            CAST(rsp_bpm AS DOUBLE) AS rsp,
            CAST(pause_count_gt2s AS INTEGER) AS pause2,
            CAST(pause_count_gt3s AS INTEGER) AS pause3,
            CAST(ectopic_count AS INTEGER) AS ectopic,
            CAST(tachycardia_burden_pct AS DOUBLE) AS tachy
     FROM ${scan}
     WHERE hour_ts >= TIMESTAMPTZ '${aIso}' AND hour_ts <= TIMESTAMPTZ '${bIso}'`,
  );
  const tMs = new Float64Array(rows.length);
  const rsp = new Float32Array(rows.length);
  const pause2 = new Int32Array(rows.length);
  const pause3 = new Int32Array(rows.length);
  const ectopic = new Int32Array(rows.length);
  const tachy = new Float32Array(rows.length);
  rows.forEach((row: Row, i: number) => {
    tMs[i] = num(row['t']);
    rsp[i] = num(row['rsp']);
    pause2[i] = num(row['pause2']) || 0;
    pause3[i] = num(row['pause3']) || 0;
    ectopic[i] = num(row['ectopic']) || 0;
    tachy[i] = num(row['tachy']);
  });
  return { tMs, rsp, pause2, pause3, ectopic, tachy };
}

async function loadHr1(cat: Catalog): Promise<{ tMs: Float64Array; hr: Float32Array }> {
  const refs = refsOf(filesCovering(cat, 'metrics', 'hr_1min'));
  if (!refs.length) return { tMs: new Float64Array(), hr: new Float32Array() };
  const scan = await parquetScan(refs, { hive: false, unionByName: true });
  const rows = await query(
    `SELECT CAST(epoch_ms(ts) AS DOUBLE) AS t, CAST(mean_hr AS DOUBLE) AS hr FROM ${scan}`,
  );
  const tMs = new Float64Array(rows.length);
  const hr = new Float32Array(rows.length);
  rows.forEach((row: Row, i: number) => {
    tMs[i] = num(row['t']);
    hr[i] = num(row['hr']);
  });
  return { tMs, hr };
}

/**
 * 重算 `records` 覆盖的本地日并写回 D1。返回写入天数。
 *
 * `records` 只用来确定受影响日；真正的取数按 catalog 里的全部相交记录做，
 * 所以同一天有多条记录（跨零点）时也是合并结果。
 */
export async function refreshDailyForRecords(mod: DailyWasm, records: RecordRow[]): Promise<number> {
  const days = new Set<string>();
  for (const r of records) {
    for (const d of affectedLocalDays(r.t0, r.t_end)) days.add(d);
  }
  if (!days.size) return 0;

  const cat = await loadCatalog({ refresh: true });
  const hr1 = await loadHr1(cat);
  const rows: DailyUpsertRow[] = [];
  for (const day of [...days].sort()) {
    const start = dayStartMs(day);
    const end = start + DAY_MS;
    const dayRecords = (cat.records ?? []).filter((r) => overlaps(r, start, end));
    if (!dayRecords.length) continue;
    const ev = await loadEvents(cat, dayRecords);
    if (!ev.tMs.length) continue;
    const hourly = await loadHourly(cat, dayRecords);
    const json = mod.computeDailyJson(
      day,
      ev.rids.join('|'),
      ev.tMs,
      ev.rrMs,
      ev.isNn,
      ev.quality,
      ev.ectopic,
      ev.missed,
      ev.recordIdx,
      hourly.tMs,
      hourly.rsp,
      hourly.pause2,
      hourly.pause3,
      hourly.ectopic,
      hourly.tachy,
      hr1.tMs,
      hr1.hr,
    );
    const row = JSON.parse(json) as DailyUpsertRow;
    row.day = day;
    rows.push(row);
  }
  if (!rows.length) return 0;
  const res = await upsertDaily(rows);
  return res.days;
}
