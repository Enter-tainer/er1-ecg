/**
 * multiday 数据层：DuckDB 查询（湖） + 纯统计函数（本文件里，无 DOM / 无 IO）。
 *
 * 只**只读复用**既有口径，不改它们的行为：
 *   - `src/duck.ts`  的 `parquetScan` / `query`（DuckDB-WASM 封装）；
 *   - `src/api.ts`   的 `dailyFiles` / `filesOf` / `refsOf` / `loadCatalog`（catalog 契约）；
 *   - `src/charts/theme.ts` 的常量（COVER_HOURS_MIN / BASE_* / DAY_MS / SH_OFFSET_MS）。
 *
 * ## 口径（一律照 data-audit §2 / view-design §9，不许在渲染层另立一套）
 *
 * 1. **有效日 = `coverage_min ≥ 720`（12 h）**。所有聚合（KPI 中位、ISO 周、周内节律、
 *    矩阵参照、月参照、环比）**只对有效日**做；无效日只画格子（灰 + —），不进任何统计。
 * 2. **不混口径 / 不回退**：`night_hr_clock` 缺值就是缺值（3 天因 `circadian_ok=false`），
 *    不拿 `rest_hr` 顶上；`rest_rmssd` 缺值不拿日级 pooled `rmssd` 顶上（ρ=−0.892，会被活动量绑架）。
 *    NULL 的天数写进 footer，不偷偷补。
 * 3. **环比门槛**：两个 7 天窗各 ≥ 5 个有效日才做环比（`MIN_COMPARE_DAYS`）；噪声带 = 上周 IQR。
 * 4. **60d 基线**：窗口 = 本周开始前 60 天，只算有效日，需 ≥ 30；不足就**明说不足**，
 *    不拿本周自己的中位冒充基线。
 * 5. **MAD 异常检测需要参照期 ≥ 14 天**（data-audit §2.3），本库 9 天 → 不启用。
 */
import { parquetScan, query } from '../duck';
import type { Row } from '../duck';
import { dailyFiles, fetchDailyRows, filesOf, refsOf, sourceMode } from '../api';
import type { Catalog, DailyApiRow } from '../api';
import {
  BASE_LONG_NEED,
  COVER_HOURS_MIN,
  DAY_MS,
  SH_OFFSET_MS,
  shDayStartOf,
} from '../charts/theme';

// ---------------------------------------------------------------- 门槛常量

/**
 * 周级环比的最低样本：两个 7 天窗各 ≥5 个有效日（短基线门槛，与 Garmin「前 6 个完整日」
 * 同类的保守口径）。**卡片、导航、本周读法共用这一个常量**：任一窗 <5 → 不判 up/down、
 * 不写「超噪声带」，只给本周数值 + 「样本不足 n/5，不比较」。
 */
export const MIN_COMPARE_DAYS = 5;
/** MAD 稳健 z 的参照期门槛（data-audit §2.3） */
export const MIN_MAD_DAYS = 14;
/** 静息门通过率低于此值 → 日历上打「门低」纹理（view-design §5.2 四态之一） */
export const GATE_FRAC_MIN = 0.3;

// ---------------------------------------------------------------- 数值工具

function num(v: unknown): number | null {
  if (v == null) return null;
  const n = typeof v === 'number' ? v : Number(v);
  return Number.isFinite(n) ? n : null;
}

/** 中位数（偶数取中间两个均值，与 pandas / charts/derive.ts 一致） */
export function median(values: number[]): number | null {
  if (!values.length) return null;
  const s = values.slice().sort((a, b) => a - b);
  const mid = s.length >> 1;
  return s.length % 2 ? s[mid]! : (s[mid - 1]! + s[mid]!) / 2;
}

/** 分位数（线性插值，与 numpy / pandas 默认一致） */
export function quantile(values: number[], p: number): number | null {
  if (!values.length) return null;
  const s = values.slice().sort((a, b) => a - b);
  const pos = (s.length - 1) * p;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  const w = pos - lo;
  if (lo === hi) return s[lo]!;
  return s[lo]! * (1 - w) + s[hi]! * w;
}

/** IQR = q75 − q25（设计 §2.3：基线用中位 + IQR，不用均值±SD） */
export function iqr(values: number[]): number | null {
  const q1 = quantile(values, 0.25);
  const q3 = quantile(values, 0.75);
  return q1 == null || q3 == null ? null : q3 - q1;
}

export function sum(values: number[]): number {
  return values.reduce((a, b) => a + b, 0);
}

// ---------------------------------------------------------------- 日期工具（UTC+8 日历日）

/** YYYY-MM-DD 加减天数 */
export function addDays(day: string, n: number): string {
  return new Date(shDayStartOf(day) + n * DAY_MS + SH_OFFSET_MS).toISOString().slice(0, 10);
}

/** 该日所在 ISO 周的周一 */
export function weekStartOf(day: string): string {
  const dow = (new Date(shDayStartOf(day) + SH_OFFSET_MS).getUTCDay() + 6) % 7; // 周一=0
  return addDays(day, -dow);
}

/** 周一..周日 7 个日期 */
export function weekDates(weekStart: string): string[] {
  return Array.from({ length: 7 }, (_, i) => addDays(weekStart, i));
}

/** 该日对应星期的中文（一..日） */
export const DOW_CN = ['一', '二', '三', '四', '五', '六', '日'] as const;

export function dowOf(day: string): number {
  return (new Date(shDayStartOf(day) + SH_OFFSET_MS).getUTCDay() + 6) % 7;
}

export function dowCn(day: string): string {
  return DOW_CN[dowOf(day)] ?? '';
}

export function daysInMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

/** `YYYY-MM` → 该月 1..N 号 */
export function monthDates(month: string): string[] {
  const [y, m] = month.split('-').map(Number) as [number, number];
  return Array.from({ length: daysInMonth(y, m) }, (_, i) =>
    `${month}-${String(i + 1).padStart(2, '0')}`,
  );
}

/** ISO 周号（1..53，周一为一周之始，取周四所在年） */
export function isoWeekOf(day: string): number {
  const local = new Date(shDayStartOf(day) + SH_OFFSET_MS);
  const target = new Date(Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate()));
  const dow = (target.getUTCDay() + 6) % 7;
  target.setUTCDate(target.getUTCDate() - dow + 3); // 本周周四
  const firstThu = new Date(Date.UTC(target.getUTCFullYear(), 0, 4));
  const fDow = (firstThu.getUTCDay() + 6) % 7;
  firstThu.setUTCDate(firstThu.getUTCDate() - fDow + 3);
  return 1 + Math.round((target.getTime() - firstThu.getTime()) / (7 * DAY_MS));
}

/** `2026-10` + n 个月 */
export function addMonths(month: string, n: number): string {
  const [y, m] = month.split('-').map(Number) as [number, number];
  const d = new Date(Date.UTC(y, m - 1 + n, 1));
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
}

export function monthLabel(month: string): string {
  const [y, m] = month.split('-').map(Number) as [number, number];
  return `${y} 年 ${m} 月`;
}

// ---------------------------------------------------------------- 日行

/** `daily` 一行（只取本页要用的列；列名 = parquet 真实列名） */
export interface DailyPoint {
  t: number;
  day: string;
  nRecords: number | null;
  coverageMin: number | null;
  coverageH: number | null;
  coveragePct: number | null;
  spanH: number | null;
  /** 有效日 = 当日覆盖 ≥ 12 h（与 charts/theme.ts: COVER_HOURS_MIN 同口径；不是 daily 的列） */
  valid: boolean;
  /** 佩戴日 = 当日有任何覆盖 */
  wearing: boolean;
  // ---- 心率（P0）----
  meanHr: number | null;
  minHr: number | null;
  maxHr: number | null;
  // ---- 静息档（P0：周/月 HRV 唯一合法来源）----
  restHr: number | null;
  restRmssd: number | null;
  restSdnn: number | null;
  restFrac: number | null;
  restWinN: number | null;
  restHrGate: number | null;
  /** RHR：1 min HR 的 30 min 滚动中位取最小（与 rest_hr 是两个量） */
  rhr: number | null;
  /** 静息档的另外三个核心指标（与 dayPanels 五联图一致） */
  restDfa: number | null;
  restDc: number | null;
  restAc: number | null;
  // ---- 昼夜节律 ----
  nightHr: number | null;
  dayHr: number | null;
  cosAmp: number | null;
  cosPeakHour: number | null;
  /** night_hr_clock 为 NULL 的原因：circadian_ok=false（不是"夜间心率=0"） */
  circadianOk: boolean;
  // ---- 负荷 / 呼吸 / 异位 ----
  activeMin: number | null;
  rsp: number | null;
  rspHours: number | null;
  ectopicCount: number | null;
  pvcBurdenPct: number | null;
}

function toDaily(r: Row): DailyPoint {
  const t = num(r['t']) ?? 0;
  const coverageMin = num(r['coverage_min']);
  return {
    t,
    day: new Date(t + SH_OFFSET_MS).toISOString().slice(0, 10),
    nRecords: num(r['n_records']),
    coverageMin,
    coverageH: coverageMin == null ? null : coverageMin / 60,
    coveragePct: num(r['coverage_pct']),
    spanH: num(r['span_h']),
    valid: (coverageMin ?? 0) >= COVER_HOURS_MIN * 60,
    wearing: (coverageMin ?? 0) > 0,
    meanHr: num(r['mean_hr']),
    minHr: num(r['min_hr']),
    maxHr: num(r['max_hr']),
    restHr: num(r['rest_hr']),
    restRmssd: num(r['rest_rmssd']),
    restSdnn: num(r['rest_sdnn']),
    restFrac: num(r['rest_frac']),
    restWinN: num(r['rest_win_n']),
    restHrGate: num(r['rest_hr_gate']),
    rhr: num(r['resting_hr']),
    restDfa: num(r['rest_dfa_a1']),
    restDc: num(r['rest_dc_ms']),
    restAc: num(r['rest_ac_ms']),
    nightHr: num(r['night_hr_clock']),
    dayHr: num(r['day_hr_clock']),
    cosAmp: num(r['cos_amp_bpm']),
    cosPeakHour: num(r['cos_peak_hour']),
    circadianOk: r['circadian_ok'] === true,
    activeMin: num(r['active_min']),
    rsp: num(r['rsp_bpm_median']),
    rspHours: num(r['rsp_hours']),
    ectopicCount: num(r['ectopic_count']),
    pvcBurdenPct: num(r['pvc_burden_pct']),
  };
}

/** `GET /api/daily`（D1 `daily` 表）→ DailyPoint；布尔列 D1 存 0/1。 */
function fromApiDaily(r: DailyApiRow): DailyPoint | null {
  const day = String(r['day'] ?? '');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return null;
  const coverageMin = num(r['coverage_min']);
  return {
    t: shDayStartOf(day),
    day,
    nRecords: num(r['n_records']),
    coverageMin,
    coverageH: coverageMin == null ? null : coverageMin / 60,
    coveragePct: num(r['coverage_pct']),
    spanH: num(r['span_h']),
    valid: (coverageMin ?? 0) >= COVER_HOURS_MIN * 60,
    wearing: (coverageMin ?? 0) > 0,
    meanHr: num(r['mean_hr']),
    minHr: num(r['min_hr']),
    maxHr: num(r['max_hr']),
    restHr: num(r['rest_hr']),
    restRmssd: num(r['rest_rmssd']),
    restSdnn: num(r['rest_sdnn']),
    restFrac: num(r['rest_frac']),
    restWinN: num(r['rest_win_n']),
    restHrGate: num(r['rest_hr_gate']),
    rhr: num(r['resting_hr']),
    restDfa: num(r['rest_dfa_a1']),
    restDc: num(r['rest_dc_ms']),
    restAc: num(r['rest_ac_ms']),
    nightHr: num(r['night_hr_clock']),
    dayHr: num(r['day_hr_clock']),
    cosAmp: num(r['cos_amp_bpm']),
    cosPeakHour: num(r['cos_peak_hour']),
    circadianOk: r['circadian_ok'] === 1 || r['circadian_ok'] === '1',
    activeMin: num(r['active_min']),
    rsp: num(r['rsp_bpm_median']),
    rspHours: num(r['rsp_hours']),
    ectopicCount: num(r['ectopic_count']),
    pvcBurdenPct: num(r['pvc_burden_pct']),
  };
}
/** 窗口里「这一天没有记录」的占位行（所有值为 null，wearing=false）—— 不许填 0 */
export function emptyDay(day: string): DailyPoint {
  return {
    t: shDayStartOf(day),
    day,
    nRecords: null,
    coverageMin: null,
    coverageH: null,
    coveragePct: null,
    spanH: null,
    valid: false,
    wearing: false,
    meanHr: null,
    minHr: null,
    maxHr: null,
    restHr: null,
    restRmssd: null,
    restSdnn: null,
    restFrac: null,
    restWinN: null,
    restHrGate: null,
    rhr: null,
    restDfa: null,
    restDc: null,
    restAc: null,
    nightHr: null,
    dayHr: null,
    cosAmp: null,
    cosPeakHour: null,
    circadianOk: false,
    activeMin: null,
    rsp: null,
    rspHours: null,
    ectopicCount: null,
    pvcBurdenPct: null,
  };
}

const DAILY_COLS = `
      CAST(epoch_ms(day_ts) AS DOUBLE) AS t,
      CAST(n_records AS DOUBLE) AS n_records,
      CAST(coverage_min AS DOUBLE) AS coverage_min,
      CAST(coverage_pct AS DOUBLE) AS coverage_pct,
      CAST(span_h AS DOUBLE) AS span_h,
      CAST(mean_hr AS DOUBLE) AS mean_hr,
      CAST(min_hr AS DOUBLE) AS min_hr,
      CAST(max_hr AS DOUBLE) AS max_hr,
      CAST(rest_hr AS DOUBLE) AS rest_hr,
      CAST(rest_rmssd AS DOUBLE) AS rest_rmssd,
      CAST(rest_sdnn AS DOUBLE) AS rest_sdnn,
      CAST(rest_dfa_a1 AS DOUBLE) AS rest_dfa_a1,
      CAST(rest_dc_ms AS DOUBLE) AS rest_dc_ms,
      CAST(rest_ac_ms AS DOUBLE) AS rest_ac_ms,
      CAST(rest_frac AS DOUBLE) AS rest_frac,
      CAST(rest_win_n AS DOUBLE) AS rest_win_n,
      CAST(rest_hr_gate AS DOUBLE) AS rest_hr_gate,
      CAST(resting_hr AS DOUBLE) AS resting_hr,
      CAST(night_hr_clock AS DOUBLE) AS night_hr_clock,
      CAST(day_hr_clock AS DOUBLE) AS day_hr_clock,
      CAST(cos_amp_bpm AS DOUBLE) AS cos_amp_bpm,
      CAST(cos_peak_hour AS DOUBLE) AS cos_peak_hour,
      CAST(circadian_ok AS BOOLEAN) AS circadian_ok,
      CAST(active_min AS DOUBLE) AS active_min,
      CAST(rsp_bpm_median AS DOUBLE) AS rsp_bpm_median,
      CAST(rsp_hours AS DOUBLE) AS rsp_hours,
      CAST(ectopic_count AS DOUBLE) AS ectopic_count,
      CAST(pvc_burden_pct AS DOUBLE) AS pvc_burden_pct`;

/**
 * 读跨记录日表。
 *
 * 线上主路径是 D1 `daily` 表：浏览器入库后由 wasm 重算当天并 upsert
 * （`cf/web/src/daily/auto.ts` → `POST /api/daily` → `cf/worker/src/daily.ts`），
 * 所以日表与记录同步，不再需要前端现场汇总缺失日。
 * 本地 dev / 旧部署回退 R2 上的 daily parquet。
 *
 * 老 parquet 可能缺新列（`rest_*` / `cos_*` 是后加的）。DuckDB 缺列会在**查询阶段**
 * 抛 Binder Error，所以 try/catch 必须包住 query() 本身；缺列就退回核心列（缺的显示 —）。
 */
export async function loadDailyRows(): Promise<DailyPoint[]> {
  // 线上主路径：D1 `daily` 表（行级、可更新）；本地 dev / 旧部署回退 parquet。
  if (sourceMode() === 'api') {
    try {
      const rows = await fetchDailyRows();
      const out = rows.map(fromApiDaily).filter((d): d is DailyPoint => d != null);
      if (out.length) return out;
    } catch (e) {
      console.warn('[daily] /api/daily 不可用，回退 R2 daily.parquet（旧部署兼容）', e);
    }
  }
  const files = await dailyFiles();
  if (!files.length) return [];
  const scan = await parquetScan(refsOf(files), { hive: false });
  let rows: Row[];
  try {
    rows = await query(`SELECT ${DAILY_COLS} FROM ${scan} ORDER BY day_ts`);
  } catch {
    rows = await query(
      `SELECT CAST(epoch_ms(day_ts) AS DOUBLE) AS t,
              CAST(n_records AS DOUBLE) AS n_records,
              CAST(coverage_min AS DOUBLE) AS coverage_min,
              CAST(coverage_pct AS DOUBLE) AS coverage_pct,
              CAST(mean_hr AS DOUBLE) AS mean_hr,
              CAST(rest_hr AS DOUBLE) AS rest_hr,
              CAST(rest_rmssd AS DOUBLE) AS rest_rmssd,
              CAST(night_hr_clock AS DOUBLE) AS night_hr_clock,
              CAST(resting_hr AS DOUBLE) AS resting_hr,
              CAST(active_min AS DOUBLE) AS active_min,
              CAST(ectopic_count AS DOUBLE) AS ectopic_count
       FROM ${scan} ORDER BY day_ts`,
    );
  }
  return rows.map(toDaily).filter((d) => d.t > 0);
}

// ---------------------------------------------------------------- 全库原始指标（一次读，内存里切）

/** 一条 5 min 窗（列名与 hrv_5min parquet 一致；时间已转 epoch ms + 本地日） */
export interface RawHrvWindow {
  t: number;
  day: string;
  rmssd: number | null;
  sdnn: number | null;
  dfaA1: number | null;
  dcMs: number | null;
  acMs: number | null;
  meanHr: number | null;
  nNn: number | null;
  usable: boolean;
}

/** 一条小时聚合（热力图 + 呼吸率） */
export interface RawHourly {
  t: number;
  day: string;
  hour: number;
  meanHr: number | null;
}

const HH = 3_600_000;

let hrvAllPromise: Promise<RawHrvWindow[]> | null = null;
let hourlyAllPromise: Promise<RawHourly[]> | null = null;

export function dayOfMs(t: number): string {
  return new Date(t + SH_OFFSET_MS).toISOString().slice(0, 10);
}

/**
 * 全库 `hrv_5min` 窗，**一次查询**读完并在内存里按日切。
 *
 * 为什么不分周查：线上 `/f/*` 每个 parquet 至少两次边缘往返，按周查 = 每次切周
 * 6–10 s（实测）。全库 5 min 窗只有 ~1 万行 / 1.5 MB，读一次，后面切周/切月都是 0 IO。
 */
export async function loadAllHrvWindows(cat: Catalog): Promise<RawHrvWindow[]> {
  if (!hrvAllPromise) {
    hrvAllPromise = (async () => {
      const refs = (cat.records ?? []).flatMap((r) => refsOf(filesOf(r, 'metrics', 'hrv_5min')));
      if (!refs.length) return [];
      const scan = await parquetScan(refs, { hive: false });
      const rows = await query(
        `SELECT CAST(epoch_ms(ts) AS DOUBLE) AS t,
                CAST(rmssd AS DOUBLE) AS rmssd,
                CAST(sdnn AS DOUBLE) AS sdnn,
                CAST(dfa_a1 AS DOUBLE) AS dfa_a1,
                CAST(dc_ms AS DOUBLE) AS dc_ms,
                CAST(ac_ms AS DOUBLE) AS ac_ms,
                CAST(mean_hr AS DOUBLE) AS mean_hr,
                CAST(n_nn AS DOUBLE) AS n_nn,
                CAST(usable AS BOOLEAN) AS usable
         FROM ${scan}`,
      );
      return rows
        .map((r) => {
          const t = num(r['t']);
          if (t == null) return null;
          return {
            t,
            day: dayOfMs(t),
            rmssd: num(r['rmssd']),
            sdnn: num(r['sdnn']),
            dfaA1: num(r['dfa_a1']),
            dcMs: num(r['dc_ms']),
            acMs: num(r['ac_ms']),
            meanHr: num(r['mean_hr']),
            nNn: num(r['n_nn']),
            usable: r['usable'] === true,
          } satisfies RawHrvWindow;
        })
        .filter((x): x is RawHrvWindow => x != null);
    })().catch((e) => {
      hrvAllPromise = null;
      throw e;
    });
  }
  return hrvAllPromise;
}

export async function loadAllHourly(cat: Catalog): Promise<RawHourly[]> {
  if (!hourlyAllPromise) {
    hourlyAllPromise = (async () => {
      const refs = (cat.records ?? []).flatMap((r) => refsOf(filesOf(r, 'metrics', 'hourly')));
      if (!refs.length) return [];
      const scan = await parquetScan(refs, { hive: false });
      const rows = await query(
        `SELECT CAST(epoch_ms(hour_ts) AS DOUBLE) AS t,
                CAST(mean_hr AS DOUBLE) AS mean_hr
         FROM ${scan}`,
      );
      return rows
        .map((r) => {
          const t = num(r['t']);
          if (t == null) return null;
          const day = dayOfMs(t);
          const hour = Math.floor((((t + SH_OFFSET_MS) % DAY_MS) + DAY_MS) % DAY_MS / HH);
          return { t, day, hour, meanHr: num(r['mean_hr']) } satisfies RawHourly;
        })
        .filter((x): x is RawHourly => x != null);
    })().catch((e) => {
      hourlyAllPromise = null;
      throw e;
    });
  }
  return hourlyAllPromise;
}

// ---------------------------------------------------------------- 小时网格（24h × 7d 热力图）

export interface HourCell {
  day: string;
  /** 0..23 */
  hour: number;
  /** 该小时 mean_hr 中位（同一天多条记录重叠时取中位） */
  hr: number | null;
  /** 参与中位的小时行数 */
  n: number;
}

interface HourlyResult {
  cells: HourCell[];
  files: number;
  ms: number;
}

/**
 * 一周的「日 × 小时」HR 网格。
 *
 * 在 SQL 里聚合：hourly 是**每条记录一张表**（同一小时可能跨两条记录，本库 219 行只有
 * 213 个不同的 (日,小时) 桶），所以先按 (日, 小时) 分桶再取中位。用 +8h 偏移后的 epoch
 * 整除做桶，避免依赖 DuckDB-WASM 的时区函数（上海无夏令时，整除精确）。
 */
export async function loadHourlyGrid(cat: Catalog, weekStart: string): Promise<HourlyResult> {
  const t0 = shDayStartOf(weekStart);
  const t1 = t0 + 7 * DAY_MS;
  const started = performance.now();
  const all = await loadAllHourly(cat);
  const buckets = new Map<string, { vals: number[]; rows: number }>();
  for (const h of all) {
    if (h.t < t0 || h.t >= t1) continue;
    const key = `${h.day}#${h.hour}`;
    let b = buckets.get(key);
    if (!b) {
      b = { vals: [], rows: 0 };
      buckets.set(key, b);
    }
    b.rows++;
    if (h.meanHr != null) b.vals.push(h.meanHr);
  }
  const cells: HourCell[] = [];
  for (const [key, b] of buckets) {
    const [day, hourStr] = key.split('#') as [string, string];
    cells.push({ day, hour: Number(hourStr), hr: median(b.vals), n: b.rows });
  }
  cells.sort((a, b) => (a.day === b.day ? a.hour - b.hour : a.day < b.day ? -1 : 1));
  const files = (cat.records ?? []).filter(
    (r) => filesOf(r, 'metrics', 'hourly').length > 0,
  ).length;
  return { cells, files, ms: Math.round(performance.now() - started) };
}

// ---------------------------------------------------------------- 日内分布（5 min 窗）

/**
 * 一天之内同一指标的**分布**（而不是一个中位数）。
 * 周/月视图里的「一个点」丢掉的信息都在这里：同样是静息 RMSSD 中位 87，
 * 一天可能是 70–110 很稳，另一天可能是 40–160 忽高忽低。
 */
export interface DistStat {
  /** 过门窗数（= 该日该指标的样本量） */
  n: number;
  p05: number | null;
  q1: number | null;
  median: number | null;
  q3: number | null;
  p95: number | null;
  /** 原始过门窗值（小提琴图的核密度用；只在内存里，不落盘） */
  values: number[];
}

export type DayDistMap = Map<string, Partial<Record<MetricKey, DistStat>>>;

export interface DistResult {
  days: DayDistMap;
  /** 读到的 hrv_5min 对象数 */
  files: number;
  /** 参与统计的过门窗总数 */
  windows: number;
  /** 静息门（bpm）；null = 数据里没有 rest_hr_gate（回退 100） */
  gate: number | null;
  ms: number;
}

function distStat(values: number[]): DistStat {
  return {
    n: values.length,
    p05: quantile(values, 0.05),
    q1: quantile(values, 0.25),
    median: quantile(values, 0.5),
    q3: quantile(values, 0.75),
    p95: quantile(values, 0.95),
    values,
  };
}

export interface AllDist {
  days: DayDistMap;
  /** 全库过门窗总数 */
  windows: number;
  /** 参与统计的 hrv_5min 对象数 */
  files: number;
  gate: number | null;
  ms: number;
}

let distAllCache: { key: string; promise: Promise<AllDist> } | null = null;

/**
 * 全库 5 min 窗分布，**一次读完**（与周/月无关），之后切周/切月只做内存切片。
 *
 * 准入与 daily 的静息档完全一致：`usable ∧ mean_hr ≤ rest_hr_gate ∧ n_nn ≥ 100`。
 * 缺列（老 parquet）就抛错，由调用方降级为「只有中位数」——不静默补 0。
 */
export async function loadAllDistributions(cat: Catalog, gate: number | null): Promise<AllDist> {
  const cacheKey = String(gate ?? 'null');
  if (distAllCache?.key === cacheKey) return distAllCache.promise;
  const promise = (async (): Promise<AllDist> => {
    const started = performance.now();
    const hrv = await loadAllHrvWindows(cat);
    const gateVal = gate ?? 100;
    const buckets = new Map<string, Map<MetricKey, number[]>>();
    const fields: { key: MetricKey; get: (w: RawHrvWindow) => number | null }[] = [
      { key: 'rest_hr', get: (w) => w.meanHr },
      { key: 'rest_rmssd', get: (w) => w.rmssd },
      { key: 'rest_sdnn', get: (w) => w.sdnn },
      { key: 'rest_dfa', get: (w) => w.dfaA1 },
      { key: 'rest_dc', get: (w) => w.dcMs },
      { key: 'rest_ac', get: (w) => w.acMs },
    ];
    let windows = 0;
    for (const w of hrv) {
      if (!w.usable) continue;
      if (w.meanHr == null || w.meanHr > gateVal) continue;
      if (w.nNn == null || w.nNn < 100) continue;
      let byMetric = buckets.get(w.day);
      if (!byMetric) {
        byMetric = new Map();
        buckets.set(w.day, byMetric);
      }
      windows++;
      for (const { key, get } of fields) {
        const v = get(w);
        if (v == null || !Number.isFinite(v)) continue;
        const arr = byMetric.get(key);
        if (arr) arr.push(v);
        else byMetric.set(key, [v]);
      }
    }
    const days: DayDistMap = new Map();
    for (const [day, byMetric] of buckets) {
      const out: Partial<Record<MetricKey, DistStat>> = {};
      for (const [key, vals] of byMetric) out[key] = distStat(vals);
      days.set(day, out);
    }
    const files = (cat.records ?? []).filter(
      (r) => filesOf(r, 'metrics', 'hrv_5min').length > 0,
    ).length;
    return { days, windows, files, gate, ms: Math.round(performance.now() - started) };
  })().catch((e) => {
    distAllCache = null;
    throw e;
  });
  distAllCache = { key: cacheKey, promise };
  return promise;
}

/** 从全库分布里切出 [startDay, endDay) 的窗口；`windows` 只数这个区间内的过门窗。 */
export function sliceDist(all: AllDist, startDay: string, endDay: string): DistResult {
  const days: DayDistMap = new Map();
  let windows = 0;
  for (const [day, stats] of all.days) {
    if (day < startDay || day >= endDay) continue;
    days.set(day, stats);
    windows += stats['rest_hr']?.n ?? 0;
  }
  return { days, files: all.files, windows, gate: all.gate, ms: 0 };
}

export interface CircadianHrPoint {
  hour: number;
  median: number | null;
  q1: number | null;
  q3: number | null;
  n: number;
}

export interface CircadianHrvPoint {
  hour: number;
  allMed: number | null;
  allQ1: number | null;
  allQ3: number | null;
  allN: number;
  gatedMed: number | null;
  gatedQ1: number | null;
  gatedQ3: number | null;
  gatedN: number;
}

/** 按钟点（0..23 时，UTC+8）聚合 [startDay, endDay) 内的逐小时心率中位与 IQR。 */
export function buildHourlyCircadian(
  hourly: RawHourly[],
  startDay: string,
  endDay: string,
): CircadianHrPoint[] {
  const buckets: number[][] = Array.from({ length: 24 }, () => []);
  for (const h of hourly) {
    if (h.day < startDay || h.day >= endDay) continue;
    if (h.meanHr == null || !Number.isFinite(h.meanHr)) continue;
    if (h.hour >= 0 && h.hour < 24) buckets[h.hour]!.push(h.meanHr);
  }
  return buckets.map((vals, hour) => ({
    hour,
    median: median(vals),
    q1: quantile(vals, 0.25),
    q3: quantile(vals, 0.75),
    n: vals.length,
  }));
}

/** 按钟点（0..23 时，UTC+8）聚合 [startDay, endDay) 内的 RMSSD（全可用窗 vs 静息过门窗）。 */
export function buildHrvCircadian(
  hrv: RawHrvWindow[],
  startDay: string,
  endDay: string,
  gate: number | null,
): CircadianHrvPoint[] {
  const gateVal = gate ?? 100;
  const allByHour: number[][] = Array.from({ length: 24 }, () => []);
  const gatedByHour: number[][] = Array.from({ length: 24 }, () => []);
  for (const w of hrv) {
    if (w.day < startDay || w.day >= endDay) continue;
    if (!w.usable || w.rmssd == null || !Number.isFinite(w.rmssd)) continue;
    const hour = Math.floor((((w.t + SH_OFFSET_MS) % DAY_MS) + DAY_MS) % DAY_MS / HH);
    if (hour < 0 || hour >= 24) continue;
    allByHour[hour]!.push(w.rmssd);
    if (w.meanHr != null && w.meanHr <= gateVal && w.nNn != null && w.nNn >= 100) {
      gatedByHour[hour]!.push(w.rmssd);
    }
  }
  return Array.from({ length: 24 }, (_, hour) => {
    const a = allByHour[hour]!;
    const g = gatedByHour[hour]!;
    return {
      hour,
      allMed: median(a),
      allQ1: quantile(a, 0.25),
      allQ3: quantile(a, 0.75),
      allN: a.length,
      gatedMed: median(g),
      gatedQ1: quantile(g, 0.25),
      gatedQ3: quantile(g, 0.75),
      gatedN: g.length,
    };
  });
}

export type WeekViewMetric = 'overview' | MetricKey;



export type MetricKey =
  | 'coverage'
  | 'rest_hr'
  | 'rest_rmssd'
  | 'rest_sdnn'
  | 'rest_dfa'
  | 'rest_dc'
  | 'rest_ac'
  | 'rhr'
  | 'night_hr'
  | 'rsp'
  | 'ectopic'
  | 'active_min'
  | 'cos_amp';

/** 指标色族：蓝=HR · 青=HRV · 蓝灰=DFA/覆盖 · 珊瑚=AC · 琥珀=待复核 */
export type MetricFamily = 'hr' | 'hrv' | 'sdnn' | 'dc' | 'ac' | 'amber' | 'slate';

export interface MetricDef {
  key: MetricKey;
  label: string;
  unit: string;
  family: MetricFamily;
  /** 取一天的**原始列**。缺列返回 null —— 不回退、不补 0。 */
  value: (d: DailyPoint) => number | null;
  /**
   * 统计准入：
   *   - `valid`   ：只算有效日（覆盖 ≥ 12 h）—— 所有生理指标；
   *   - `wearing` ：有数据日就算 —— **只有「覆盖」这类依从性指标**，
   *                 因为覆盖本来就是「戴了多久」，不能要求先戴满 12 h。
   * footer / 图注必须把这条写出来（维护者 review #1 的更正）。
   */
  gate: 'valid' | 'wearing';
  /** 周/月聚合方式：中位（默认）或合计（只有计数类） */
  aggregate: 'median' | 'sum';
  /** footer 里写的口径（每个数字都要能自证，设计 §2.4） */
  caliber: string;
  digits: number;
  range?: [number, number];
}

/**
 * 十项指标（全部来自 `daily`，选型 = data-audit §7 / view-design §9 的 P0 集）。
 * 明确**不出现**日级 pooled `rmssd` / `sdnn` / pnn50（受活动量支配，ρ=−0.892）。
 */
export const METRICS: Record<MetricKey, MetricDef> = {
  coverage: {
    key: 'coverage',
    label: '覆盖时长',
    unit: 'h',
    family: 'slate',
    value: (d) => d.coverageH,
    gate: 'wearing',
    aggregate: 'median',
    caliber: 'coverage_min / 60（有效日 = coverage_min ≥ 720）',
    digits: 1,
    range: [0, 24],
  },
  rest_hr: {
    key: 'rest_hr',
    label: '静息 HR',
    unit: 'bpm',
    family: 'hr',
    value: (d) => d.restHr,
    gate: 'valid',
    aggregate: 'median',
    caliber: 'rest_hr：过自适应门（rest_hr_gate 67.7）的 5 min 窗 mean_hr 中位',
    digits: 1,
  },
  rest_rmssd: {
    key: 'rest_rmssd',
    label: '静息 RMSSD',
    unit: 'ms',
    family: 'hrv',
    value: (d) => d.restRmssd,
    gate: 'valid',
    aggregate: 'median',
    caliber: 'rest_rmssd：过门 5 min 窗 RMSSD 中位（主 HRV 指标，不用日级 pooled rmssd）',
    digits: 1,
  },
  rest_sdnn: {
    key: 'rest_sdnn',
    label: '静息 SDNN',
    unit: 'ms',
    family: 'sdnn',
    value: (d) => d.restSdnn,
    gate: 'valid',
    aggregate: 'median',
    caliber: 'rest_sdnn：过门 5 min 窗 SDNN 中位',
    digits: 1,
  },
  rest_dfa: {
    key: 'rest_dfa',
    label: 'DFA α1',
    unit: '',
    family: 'slate',
    value: (d) => d.restDfa,
    gate: 'valid',
    aggregate: 'median',
    caliber: 'rest_dfa_a1：过门 5 min 窗 DFA α1 中位（只与同 HR 带比）',
    digits: 2,
  },
  rest_dc: {
    key: 'rest_dc',
    label: 'DC',
    unit: 'ms',
    family: 'dc',
    value: (d) => d.restDc,
    gate: 'valid',
    aggregate: 'median',
    caliber: 'rest_dc_ms：过门 5 min 窗 PRSA 解耦指数 DC 中位',
    digits: 1,
  },
  rest_ac: {
    key: 'rest_ac',
    label: 'AC',
    unit: 'ms',
    family: 'ac',
    value: (d) => d.restAc,
    gate: 'valid',
    aggregate: 'median',
    caliber: 'rest_ac_ms：过门 5 min 窗 PRSA 耦合指数 AC 中位',
    digits: 1,
  },
  rhr: {
    key: 'rhr',
    label: 'RHR 静息心率',
    unit: 'bpm',
    family: 'hr',
    value: (d) => d.rhr,
    gate: 'valid',
    aggregate: 'median',
    caliber: 'resting_hr：1 min HR 的 30 min 滚动中位取最小（≥20 个 1 min 点）',
    digits: 1,
  },
  night_hr: {
    key: 'night_hr',
    label: '夜间 HR（00–06）',
    unit: 'bpm',
    family: 'hr',
    value: (d) => d.nightHr,
    gate: 'valid',
    aggregate: 'median',
    caliber: 'night_hr_clock：00:00–06:00 NN 拍平均 HR（≥60 拍；circadian_ok=false 为 NULL，不回退）',
    digits: 1,
  },
  rsp: {
    key: 'rsp',
    label: '呼吸率',
    unit: 'bpm',
    family: 'hr',
    value: (d) => d.rsp,
    gate: 'valid',
    aggregate: 'median',
    caliber: 'rsp_bpm_median：可用小时呼吸率中位（⚠️ 无伪影门，rsp_hours ≥3）',
    digits: 1,
  },
  ectopic: {
    key: 'ectopic',
    label: '心律不整候选',
    unit: '次',
    family: 'amber',
    value: (d) => d.ectopicCount,
    gate: 'valid',
    aggregate: 'sum',
    caliber: 'ectopic_count 日计数 · 周/月合计 · 候选/待复核口径，非诊断（0 ≠ 正常）',
    digits: 0,
  },
  active_min: {
    key: 'active_min',
    label: '高心率分钟',
    unit: 'min',
    family: 'amber',
    value: (d) => d.activeMin,
    gate: 'valid',
    aggregate: 'median',
    caliber: 'active_min：1 min HR>100 的分钟数（纯测量事实，不是运动识别）',
    digits: 0,
  },
  cos_amp: {
    key: 'cos_amp',
    label: '节律幅度',
    unit: 'bpm',
    family: 'hr',
    value: (d) => d.cosAmp,
    gate: 'valid',
    aggregate: 'median',
    caliber: 'cos_amp_bpm：24 h cosinor 振幅（需 ≥18 个有效小时；7/11 天有值）',
    digits: 1,
  },
};

/**
 * 周视图 6 张 KPI 卡 = 与单日五联图同一组核心指标：
 * 静息 HR / RMSSD / SDNN / DFA α1 / DC / AC。
 * 呼吸率、心律不齐候选、依从性等**不进 KPI**（用户明确：不重要）；
 * 它们仍保留在 METRICS 里，需要时可后续放「更多指标」。
 */
export const WEEK_KPI: MetricKey[] = [
  'rest_hr',
  'rest_rmssd',
  'rest_sdnn',
  'rest_dfa',
  'rest_dc',
  'rest_ac',
];

/** 周视图「本周 vs 上周」下拉：同一组核心指标 */
export const WEEK_COMPARE_METRICS: MetricKey[] = [
  'rest_hr',
  'rest_rmssd',
  'rest_sdnn',
  'rest_dfa',
  'rest_dc',
  'rest_ac',
];

/** 月历热力图分段选项 */
export const MONTH_CAL_METRICS: MetricKey[] = [
  'rest_rmssd',
  'rest_hr',
  'rest_sdnn',
  'coverage',
  'rest_dfa',
  'rest_dc',
  'rest_ac',
];

/** 月视图趋势下拉 */
export const MONTH_TREND_METRICS: MetricKey[] = [
  'rest_rmssd',
  'rest_sdnn',
  'rest_hr',
  'rest_dfa',
  'rest_dc',
  'rest_ac',
];

/** 7 天 × 指标矩阵（6 行 = 与 KPI 卡同一组核心指标） */
export const MATRIX_METRICS: MetricKey[] = [
  'rest_hr',
  'rest_rmssd',
  'rest_sdnn',
  'rest_dfa',
  'rest_dc',
  'rest_ac',
];

// ---------------------------------------------------------------- 窗口统计

export interface MetricWindow {
  def: MetricDef;
  /** 逐日值（与传入 days 等长；null = 无数据 / 无效日 / 该列 NULL） */
  values: (number | null)[];
  /** 参与统计的非空值（只来自有效日） */
  used: number[];
  /** 中位或合计（按 def.aggregate） */
  stat: number | null;
  nWearing: number;
  nValid: number;
  /** 有效日里该列是 NULL 的天数（如 night_hr_clock 的 3 天） */
  missing: number;
}

/**
 * 一个日期窗口内的某项指标。
 *
 * **只对有效日取数**（设计 §9 聚合规则第 1 条）：无效日即使有值也不进 `used`，
 * 只在 `values` 里留 null，供图表断线。分母永远是「有效日数」，不是 7 / 31。
 */
export function windowOf(days: DailyPoint[], key: MetricKey): MetricWindow {
  const def = METRICS[key];
  const nWearing = days.filter((d) => d.wearing).length;
  const nValid = days.filter((d) => d.valid).length;
  const inGate = (d: DailyPoint) => (def.gate === 'wearing' ? d.wearing : d.valid);
  const gateN = days.filter(inGate).length;
  const values = days.map((d) => {
    if (!inGate(d)) return null;
    const v = def.value(d);
    return v == null || !Number.isFinite(v) ? null : v;
  });
  const used = values.filter((v): v is number => v != null);
  const stat = def.aggregate === 'sum' ? (used.length ? sum(used) : null) : median(used);
  return { def, values, used, stat, nWearing, nValid, missing: gateN - used.length };
}

export type CompareVerdict = 'up' | 'down' | 'flat' | 'no-prev' | 'no-data' | 'thin';

export interface WeekCompare {
  cur: number | null;
  prev: number | null;
  delta: number | null;
  /** 上周 IQR（噪声带）；上周不足 3 天时为 null */
  noise: number | null;
  verdict: CompareVerdict;
  curN: number;
  prevN: number;
}

/**
 * 本周 vs 上周：Δ（中位差 / 合计差），噪声带 = 上周 IQR。
 * 判据（写进页面）：|Δ| > 1×上周 IQR 才算「变化」，否则「在噪声带内」。
 * 两周各 <3 个有效日 → `thin`，页面只写「不可比」，不给结论。
 */
export function compareWeeks(cur: MetricWindow, prev: MetricWindow): WeekCompare {
  const base = { cur: cur.stat, prev: prev.stat, curN: cur.used.length, prevN: prev.used.length };
  if (cur.stat == null) return { ...base, delta: null, noise: null, verdict: 'no-data' };
  if (prev.stat == null) return { ...base, delta: null, noise: null, verdict: 'no-prev' };
  const delta = cur.stat - prev.stat;
  if (cur.used.length < MIN_COMPARE_DAYS || prev.used.length < MIN_COMPARE_DAYS) {
    return { ...base, delta, noise: null, verdict: 'thin' };
  }
  const noise = iqr(prev.used);
  let verdict: CompareVerdict;
  if (noise == null) verdict = 'flat';
  else if (noise === 0) verdict = delta === 0 ? 'flat' : delta > 0 ? 'up' : 'down';
  else verdict = Math.abs(delta) > noise ? (delta > 0 ? 'up' : 'down') : 'flat';
  return { ...base, delta, noise, verdict };
}

export interface Baseline {
  ok: boolean;
  need: number;
  n: number;
  median: number | null;
  q1: number | null;
  q3: number | null;
  span: number;
}

/**
 * 长基线（既往 60 天）：窗口 = [beforeDay − 60 d, beforeDay)，只算有效日。
 * 少于 30 个有效日 → ok=false；页面写「无参照 · 60d 基线需 30 有效日，当前 n」，
 * **绝不**拿本周自己的中位冒充基线（维护者 review #2）。
 */
export function longBaseline(all: DailyPoint[], key: MetricKey, beforeDay: string): Baseline {
  const end = shDayStartOf(beforeDay);
  const start = end - 60 * DAY_MS;
  const win = windowOf(
    all.filter((d) => d.t >= start && d.t < end),
    key,
  );
  const vals = win.used;
  const q1 = quantile(vals, 0.25);
  const q3 = quantile(vals, 0.75);
  return {
    ok: vals.length >= BASE_LONG_NEED,
    need: BASE_LONG_NEED,
    n: vals.length,
    median: median(vals),
    q1,
    q3,
    span: q1 != null && q3 != null && q3 > q1 ? q3 - q1 : 1,
  };
}

// ---------------------------------------------------------------- 周聚合（ISO 周 / 星期几）

export interface BarAgg {
  /** x 轴标签 */
  label: string;
  /** 桶的说明（tooltip / footer） */
  key: string;
  median: number | null;
  q1: number | null;
  q3: number | null;
  n: number;
}

/** 把有效日按 ISO 周聚合成「周中位 + IQR」 */
export function isoWeekAggregates(days: DailyPoint[], key: MetricKey): BarAgg[] {
  const def = METRICS[key];
  const buckets = new Map<string, { start: string; vals: number[] }>();
  for (const d of days) {
    if (def.gate === 'valid' && !d.valid) continue;
    if (def.gate === 'wearing' && !d.wearing) continue;
    const v = def.value(d);
    if (v == null || !Number.isFinite(v)) continue;
    const ws = weekStartOf(d.day);
    const b = buckets.get(ws);
    if (b) b.vals.push(v);
    else buckets.set(ws, { start: ws, vals: [v] });
  }
  return [...buckets.entries()]
    .sort((a, b) => (a[0] < b[0] ? -1 : 1))
    .map(([start, b]) => ({
      key: start,
      label: `W${isoWeekOf(start)}`,
      median: median(b.vals),
      q1: quantile(b.vals, 0.25),
      q3: quantile(b.vals, 0.75),
      n: b.vals.length,
    }));
}

/** 把有效日按「周一..周日」聚合成「中位 + IQR」 */
export function weekdayAggregates(days: DailyPoint[], key: MetricKey): BarAgg[] {
  const def = METRICS[key];
  const buckets: number[][] = Array.from({ length: 7 }, () => []);
  for (const d of days) {
    if (def.gate === 'valid' && !d.valid) continue;
    if (def.gate === 'wearing' && !d.wearing) continue;
    const v = def.value(d);
    if (v == null || !Number.isFinite(v)) continue;
    buckets[dowOf(d.day)]!.push(v);
  }
  return buckets.map((vals, i) => ({
    key: `dow-${i}`,
    label: `周${DOW_CN[i]}`,
    median: median(vals),
    q1: quantile(vals, 0.25),
    q3: quantile(vals, 0.75),
    n: vals.length,
  }));
}

// ---------------------------------------------------------------- 月统计

export interface MonthStats {
  month: string;
  days: number;
  /** 有记录的天数 */
  wearing: number;
  /** 有效日（覆盖 ≥ 12 h） */
  valid: number;
  /** 本月第一条有记录的日（用于「月内自 X 起」与日历 pre 态） */
  firstDataDay: string | null;
  /** 从 firstDataDay 到月末的天数（含首尾）；无记录时 0 */
  elapsedDays: number;
  medianCoveragePct: number | null;
  best: { day: string; hours: number } | null;
  worst: { day: string; hours: number } | null;
  /** 参照（本月有效日中位） */
  ref: { value: number | null; q1: number | null; q3: number | null; n: number; source: 'month' | 'none' };
  /** 偏离典型范围（参考 IQR 之外）的有效日 */
  outlierDays: { day: string; value: number; tier: 'low' | 'high' }[];
  /** 可评估的有效日数（该指标非空） */
  outlierN: number;
  /** MAD 异常检测是否启用（需 ≥14 个参照日；本库 9 天 → false） */
  anomalyEnabled: boolean;
  anomalyReason: string;
  /** 最长连续有效日 */
  longestStreak: { days: number; from: string; to: string } | null;
  /** 有效但静息门通过率 <30% 的天数（日历四态之一） */
  gateLowDays: number;
  medianRestFrac: number | null;
  medianRestWinN: number | null;
  /** 本月有效日的静息门中位（rest_hr_gate，全库一次定门，本库 67.66） */
  restHrGate: number | null;
}

/**
 * 月度汇总（口径：见文件头 1/5）。
 *
 * 「偏离典型范围」= 值在 [q25, q75] 之外的有效日 —— 这是**描述**（相对个人参照的位置），
 * 不是异常检测。MAD 稳健 z 需要参照期 ≥14 天，本库 9 天 → 不启用，如实写原因。
 */
export function monthStats(month: string, all: DailyPoint[], metric: MetricKey): MonthStats {
  const dates = monthDates(month);
  const set = new Set(dates);
  const days = all.filter((d) => set.has(d.day));
  const wearing = days.filter((d) => d.wearing);
  const valid = days.filter((d) => d.valid);
  const def = METRICS[metric];

  // 覆盖依从性按「有数据日」统计（维护者 review #1 更正：覆盖不需要先满 12 h）
  const covs = wearing
    .map((d) => ({ day: d.day, hours: d.coverageH }))
    .filter((x): x is { day: string; hours: number } => x.hours != null)
    .sort((a, b) => a.hours - b.hours);

  const win = windowOf(days, metric);
  const vals = win.used;
  const refMed = median(vals);
  const q1 = quantile(vals, 0.25);
  const q3 = quantile(vals, 0.75);
  const outlierDays = days
    .filter((d) => (def.gate === 'wearing' ? d.wearing : d.valid))
    .map((d) => {
      const v = def.value(d);
      if (v == null || refMed == null || q1 == null || q3 == null) return null;
      if (v > q3) return { day: d.day, value: v, tier: 'high' as const };
      if (v < q1) return { day: d.day, value: v, tier: 'low' as const };
      return null;
    })
    .filter((x): x is { day: string; value: number; tier: 'low' | 'high' } => x != null);

  const firstData = wearing.length ? wearing[0]!.day : null;
  const elapsedDays = firstData
    ? dates.length - Number(firstData.slice(8)) + 1
    : 0;

  // 最长连续有效日（相邻日历日）
  let bestRun: { days: number; from: string; to: string } | null = null;
  let runStart: string | null = null;
  let prev: string | null = null;
  for (const d of valid) {
    if (prev == null || d.day !== addDays(prev, 1)) runStart = d.day;
    prev = d.day;
    const runLen = Math.round((shDayStartOf(d.day) - shDayStartOf(runStart!)) / DAY_MS) + 1;
    if (!bestRun || runLen > bestRun.days) bestRun = { days: runLen, from: runStart!, to: d.day };
  }

  const restFracs = valid.map((d) => d.restFrac).filter((v): v is number => v != null);
  const restWins = valid.map((d) => d.restWinN).filter((v): v is number => v != null);
  const gates = valid.map((d) => d.restHrGate).filter((v): v is number => v != null);

  return {
    month,
    days: dates.length,
    wearing: wearing.length,
    valid: valid.length,
    firstDataDay: firstData,
    elapsedDays,
    medianCoveragePct: median(
      wearing.map((d) => d.coveragePct).filter((v): v is number => v != null),
    ),
    best: covs.length ? covs[covs.length - 1]! : null,
    worst: covs.length ? covs[0]! : null,
    ref: { value: refMed, q1, q3, n: vals.length, source: vals.length ? 'month' : 'none' },
    outlierDays,
    outlierN: vals.length,
    anomalyEnabled: false,
    // 不用「异常日/偏离典型」这类会被读成检测的词：当前参照=本月内中位，
    // 只做「本月内相对深浅」；跨月/历史比较与 MAD 异常检测都要参照期 ≥14 天。
    anomalyReason:
      `个人 60d 基线需 30 有效日（当前 ${vals.length}）→ 本次只做「本月内相对深浅」，` +
      `不做跨月比较、不做异常判定（MAD 也需参照期 ≥ ${MIN_MAD_DAYS} 天）`,
    longestStreak: bestRun,
    gateLowDays: valid.filter((d) => d.restFrac != null && d.restFrac < GATE_FRAC_MIN).length,
    medianRestFrac: median(restFracs),
    medianRestWinN: median(restWins),
    restHrGate: median(gates),
  };
}

// ---------------------------------------------------------------- 本周读法（纯规则）

export interface WeekReadout {
  ok: boolean;
  sentences: string[];
  criteria: string;
  facts: Record<string, number | string | null>;
}

function signed(v: number, digits = 1): string {
  const s = v.toFixed(digits);
  return v > 0 ? `+${s}` : s;
}

function describeCmp(name: string, win: MetricWindow, cmp: WeekCompare, unit: string): string {
  if (win.stat == null) {
    return `${name}本周无可算的有效日（n=0），不给结论。`;
  }
  if (cmp.verdict === 'no-prev') {
    return `${name} ${win.stat.toFixed(1)} ${unit}（上周无有效值，无法对比）。`;
  }
  if (cmp.verdict === 'thin') {
    return `${name} ${win.stat.toFixed(1)} ${unit}（本周 n=${cmp.curN} / 上周 n=${cmp.prevN}，不足 ${MIN_COMPARE_DAYS} 天，环比不可评）。`;
  }
  if (cmp.delta == null) return `${name} ${win.stat.toFixed(1)} ${unit}。`;
  const d = `${signed(cmp.delta)} ${unit}`;
  if (cmp.verdict === 'flat') {
    return `${name} ${win.stat.toFixed(1)} ${unit}，在自身噪声带内（Δ ${d}，上周 IQR ±${fmt1(cmp.noise)} ${unit}）。`;
  }
  return `${name} ${win.stat.toFixed(1)} ${unit}，${cmp.delta > 0 ? '高于' : '低于'}上周 ${d}（超噪声带 ±${fmt1(cmp.noise)} ${unit}，本周 n=${cmp.curN} / 上周 n=${cmp.prevN}）。`;
}

function fmt1(v: number | null): string {
  return v == null ? '—' : v.toFixed(1);
}

/**
 * 规则生成「本周读法」（view-design §4.6）：无 LLM、纯阈值，2–4 句。
 * 有效日 < 5 → 只说覆盖率事实 + 「有效日不足不给周级判断」。
 */
export function weekReadout(args: {
  week: DailyPoint[];
  coverage: MetricWindow;
  restHr: MetricWindow;
  restRmssd: MetricWindow;
  restHrCmp: WeekCompare;
  restRmssdCmp: WeekCompare;
  activeMin: MetricWindow;
  ectopic: MetricWindow;
  nightHr: MetricWindow;
  distWindows?: number;
  distGate?: number | null;
}): WeekReadout {
  const { week, coverage, restHr, restRmssd, restHrCmp, restRmssdCmp, distWindows, distGate } = args;
  const wearing = week.filter((d) => d.wearing).length;
  const valid = week.filter((d) => d.valid).length;
  const sentences: string[] = [
    `本周佩戴 ${wearing}/7 天，有效 ${valid}/7（有效 = 覆盖 ≥ 12 h）；有数据日中位覆盖 ${
      coverage.stat == null ? '—' : coverage.stat.toFixed(1)
    } h（n=${coverage.used.length}）。`,
  ];

  if (valid >= MIN_COMPARE_DAYS) {
    sentences.push(describeCmp('静息 RMSSD', restRmssd, restRmssdCmp, 'ms'));
    sentences.push(describeCmp('静息 HR', restHr, restHrCmp, 'bpm'));
    sentences.push(
      `本周共 ${distWindows ?? 0} 个过门 5 min 窗（门 ${distGate == null ? '—' : distGate.toFixed(1)} bpm）；` +
        `KPI 小提琴与对照图小提琴是**日内**分布 —— 同一天里窗与窗的差，不是跨日误差。`,
    );
  } else {
    sentences.push(`本周有效日不足（需 ≥ ${MIN_COMPARE_DAYS} 个有效日，当前 ${valid}），不给周级对比；先看下面的逐日矩阵。`);
  }

  return {
    ok: valid >= MIN_COMPARE_DAYS,
    sentences,
    criteria:
      `判据：周中位只算有效日（coverage_min ≥ 720，分母 = 有效日数）；` +
      `周级环比要求本周有效日 ≥ ${MIN_COMPARE_DAYS}（短基线门槛）且上周 ≥ ${MIN_COMPARE_DAYS}；` +
      `满足时 |Δ| > 1×上周 IQR 记「超噪声带」，否则「在噪声带内」；` +
      `日内分布 = 过门 5 min 窗的分位数（同一套门：usable ∧ mean_hr ≤ rest_hr_gate ∧ n_nn ≥ 100）。`,
    facts: {
      wearing,
      valid,
      coverageH: coverage.stat,
      restHr: restHr.stat,
      restHrDelta: restHrCmp.delta,
      restRmssd: restRmssd.stat,
      restRmssdDelta: restRmssdCmp.delta,
      distWindows: distWindows ?? 0,
    },
  };
}
