/**
 * 周 / 月视图的**模型层**：把 daily、5min 窗、hourly 与可选旁路（睡眠/锻炼）装配成纯渲染模型（无 DOM）。
 *
 * 口径全部在 `queries.ts`（有效日 / 有数据日 / 60d 基线 / 环比门槛）。
 * 这里只做「窗口切分 + 卡片/关注点装配」，绝不偷偷补一个假基线。
 */
import type { SleepNight, Workout } from '../api';
import { rollingMedian } from '../charts/derive';
import { DAY_MS, shDayStartOf } from '../charts/theme';
import type {
  BarAgg,
  CircadianHrPoint,
  CircadianHrvPoint,
  DailyPoint,
  DayDistMap,
  DistStat,
  HourCell,
  MetricDef,
  MetricKey,
  MetricWindow,
  MonthStats,
  RawHourly,
  RawHrvWindow,
  WeekCompare,
  WeekReadout,
  WeekViewMetric,
} from './queries';
import {
  MATRIX_METRICS,
  METRICS,
  MIN_COMPARE_DAYS,
  WEEK_KPI,
  addDays,
  addMonths,
  buildHourlyCircadian,
  buildHrvCircadian,
  compareWeeks,
  dowCn,
  emptyDay,
  isoWeekAggregates,
  longBaseline,
  median,
  monthDates,
  monthStats,
  quantile,
  weekDates,
  weekReadout,
  weekdayAggregates,
  windowOf,
} from './queries';

/** 「个人参照」：**只**来自既往 60 天有效日；不足 30 天就明确 ok=false，绝不回退到本周中位 */
export interface BaselineRef {
  ok: boolean;
  need: number;
  n: number;
  value: number | null;
  q1: number | null;
  q3: number | null;
  /** 用于描边/热度的离散度（q3−q1，退化时 1） */
  span: number;
  source: 'baseline60' | 'none';
}

export interface CompareRefBand {
  ok: boolean;
  source: 'baseline60' | 'prior-windows' | 'all-windows' | 'none';
  value: number | null;
  q1: number | null;
  q3: number | null;
  /** 参照覆盖的有效日数 */
  n: number;
  /** source=*-windows 时的过门窗数（与 violins 同量纲） */
  nWindows: number;
}

function baselineRef(all: DailyPoint[], key: MetricKey, beforeDay: string): BaselineRef {
  const b = longBaseline(all, key, beforeDay);
  return {
    ok: b.ok,
    need: b.need,
    n: b.n,
    value: b.ok ? b.median : null,
    q1: b.q1,
    q3: b.q3,
    span: b.span,
    source: b.ok ? 'baseline60' : 'none',
  };
}

function buildCompareRef(
  all: DailyPoint[],
  byDay: Map<string, DailyPoint>,
  distDays: DayDistMap | null | undefined,
  metric: MetricKey,
  weekStart: string,
  weekEnd: string,
): CompareRefBand {
  const baseRef = baselineRef(all, metric, weekStart);
  const refWindowVals: number[] = [];
  let refDays = 0;
  const priorWindowVals: number[] = [];
  let priorDays = 0;
  if (distDays) {
    for (const [day, stats] of distDays) {
      if (day > weekEnd) continue;
      if (!byDay.get(day)?.valid) continue;
      const vals = stats[metric]?.values;
      if (!vals || !vals.length) continue;
      refWindowVals.push(...vals);
      refDays++;
      if (day < weekStart) {
        priorWindowVals.push(...vals);
        priorDays++;
      }
    }
  }
  const priorOk = priorDays >= 3 && priorWindowVals.length >= 20;
  if (baseRef.ok) {
    return {
      ok: true,
      source: 'baseline60',
      value: baseRef.value,
      q1: baseRef.q1,
      q3: baseRef.q3,
      n: baseRef.n,
      nWindows: 0,
    };
  }
  if (priorOk) {
    return {
      ok: true,
      source: 'prior-windows',
      value: median(priorWindowVals),
      q1: quantile(priorWindowVals, 0.25),
      q3: quantile(priorWindowVals, 0.75),
      n: priorDays,
      nWindows: priorWindowVals.length,
    };
  }
  if (refWindowVals.length >= 20) {
    return {
      ok: true,
      source: 'all-windows',
      value: median(refWindowVals),
      q1: quantile(refWindowVals, 0.25),
      q3: quantile(refWindowVals, 0.75),
      n: refDays,
      nWindows: refWindowVals.length,
    };
  }
  return { ok: false, source: 'none', value: null, q1: null, q3: null, n: refDays, nWindows: 0 };
}

export interface WeekCard {
  key: MetricKey;
  def: MetricDef;
  win: MetricWindow;
  prevWin: MetricWindow;
  cmp: WeekCompare;
  base: BaselineRef;
}

export interface WeekMatrixRow {
  key: MetricKey;
  def: MetricDef;
  values: (number | null)[];
  ref: BaselineRef;
}

export interface SleepPeriodSummary {
  nights: number;
  medianTstMin: number | null;
  medianDeepMin: number | null;
  medianRemMin: number | null;
  dailyTst: (number | null)[];
}

export interface WeekModel {
  weekStart: string;
  dates: string[];
  days: DailyPoint[];
  prevDays: DailyPoint[];
  cards: WeekCard[];
  /** 当前周走势图选中的视图：overview（HR + RMSSD 双联）或单个 MetricKey */
  weekMetric: WeekViewMetric;
  /** 对应的单一指标（当 weekMetric==='overview' 时取 'rest_rmssd' 供深度统计区使用） */
  compareMetric: MetricKey;
  compareWin: MetricWindow;
  comparePrevWin: MetricWindow;
  matrix: WeekMatrixRow[];
  readout: WeekReadout;
  wearing: number;
  valid: number;
  /** 有数据日的覆盖中位（h / %） */
  medianCoverageH: number | null;
  medianCoveragePct: number | null;
  restHrWin: MetricWindow;
  restHrPrevWin: MetricWindow;
  restHrCmp: WeekCompare;
  restRmssdWin: MetricWindow;
  restRmssdPrevWin: MetricWindow;
  restRmssdCmp: WeekCompare;
  nightHrWin: MetricWindow;
  nightHrPrevWin: MetricWindow;
  nightHrCmp: WeekCompare;
  rspWin: MetricWindow;
  activeMinWin: MetricWindow;
  ectopicWin: MetricWindow;
  hourly: HourCell[];
  hourlyFiles: number;
  hourlyMs: number;
  /** 本周 / 上周每天各核心指标的日内分布（来自 hrv_5min 过门窗，仅有效日） */
  dist: Partial<Record<MetricKey, (DistStat | null)[]>>;
  prevDist: Partial<Record<MetricKey, (DistStat | null)[]>>;
  /** 包含覆盖 <12h 天的原始分布（仅用于在趋势图上诚实标注半天样本点，不进统计） */
  rawDist: Partial<Record<MetricKey, (DistStat | null)[]>>;
  distWindowN: number;
  distFiles: number;
  distGate: number | null;
  compareRef: CompareRefBand;
  compareRefHr: CompareRefBand;
  compareRefRmssd: CompareRefBand;
  sleepByDay: Map<string, SleepNight>;
  workoutsByDay: Map<string, Workout[]>;
  sleepSummary: SleepPeriodSummary;
  workoutCount: number;
  workoutTotalMin: number;
  humanSummary: string;
}

/** 分布只对「有效日」有意义：无效日（覆盖 <12 h）即使有窗，也不参与小提琴/统计 */
function maskInvalidDist(
  dates: string[],
  days: DailyPoint[],
  arr: Partial<Record<MetricKey, (DistStat | null)[]>>,
): Partial<Record<MetricKey, (DistStat | null)[]>> {
  const out: Partial<Record<MetricKey, (DistStat | null)[]>> = {};
  for (const key of Object.keys(arr) as MetricKey[]) {
    const list = arr[key];
    if (!list) continue;
    out[key] = dates.map((_, i) => (days[i]?.valid ? list[i] ?? null : null));
  }
  return out;
}

function distArrays(
  dates: string[],
  map: DayDistMap | null | undefined,
  keys: MetricKey[],
): Partial<Record<MetricKey, (DistStat | null)[]>> {
  const out: Partial<Record<MetricKey, (DistStat | null)[]>> = {};
  if (!map) return out;
  for (const key of keys) {
    out[key] = dates.map((d) => map.get(d)?.[key] ?? null);
  }
  return out;
}

function fmtSleepMinCn(min: number | null): string {
  if (min == null || !Number.isFinite(min) || min <= 0) return '—';
  const total = Math.round(min);
  const h = Math.floor(total / 60);
  const m = total % 60;
  return h ? `${h}h${String(m).padStart(2, '0')}m` : `${m}m`;
}

function summarizeSleep(dates: string[], sleepByDay: Map<string, SleepNight>): SleepPeriodSummary {
  const dailyTst = dates.map((d) => {
    const s = sleepByDay.get(d);
    return s?.tstMin != null && Number.isFinite(s.tstMin) && s.tstMin > 0 ? s.tstMin : null;
  });
  const tstVals = dailyTst.filter((v): v is number => v != null);
  const deepVals = dates
    .map((d) => sleepByDay.get(d)?.deepMin)
    .filter((v): v is number => v != null && Number.isFinite(v) && v > 0);
  const remVals = dates
    .map((d) => sleepByDay.get(d)?.remMin)
    .filter((v): v is number => v != null && Number.isFinite(v) && v > 0);
  return {
    nights: tstVals.length,
    medianTstMin: median(tstVals),
    medianDeepMin: median(deepVals),
    medianRemMin: median(remVals),
    dailyTst,
  };
}

function summarizeWorkouts(dates: string[], workoutsByDay: Map<string, Workout[]>): { count: number; totalMin: number } {
  let count = 0;
  let totalSec = 0;
  for (const d of dates) {
    const list = workoutsByDay.get(d);
    if (!list?.length) continue;
    count += list.length;
    for (const w of list) totalSec += Math.max(0, w.durationS);
  }
  return { count, totalMin: Math.round(totalSec / 60) };
}

function cmpPhrase(cmp: WeekCompare, unit: string, digits = 1): string {
  if (cmp.verdict === 'flat') return '（与上周持平）';
  if ((cmp.verdict === 'up' || cmp.verdict === 'down') && cmp.delta != null) {
    const sign = cmp.delta > 0 ? '+' : '';
    return `（较上周 ${sign}${cmp.delta.toFixed(digits)} ${unit}）`;
  }
  return '';
}

function buildWeekHumanSummary(args: {
  days: DailyPoint[];
  wearing: number;
  valid: number;
  medianCoverageH: number | null;
  restHrWin: MetricWindow;
  restHrCmp: WeekCompare;
  restRmssdWin: MetricWindow;
  restRmssdCmp: WeekCompare;
  sleepSummary: SleepPeriodSummary;
  workoutCount: number;
  workoutTotalMin: number;
}): string {
  const { days, wearing, valid, medianCoverageH, restHrWin, restHrCmp, restRmssdWin, restRmssdCmp, sleepSummary, workoutCount, workoutTotalMin } = args;
  if (wearing === 0) return '本周暂无佩戴记录，可点上方日期切换查看其他周期。';
  if (valid === 0) {
    return `本周共有 ${wearing} 天佩戴片段，但单日覆盖均不足 12 小时，暂不计算周级静息结论；点击下方日期可查看局部波形。`;
  }
  const parts: string[] = [
    `本周有效佩戴 ${valid}/7 天（中位 ${medianCoverageH == null ? '—' : medianCoverageH.toFixed(1)} h）`,
  ];
  if (sleepSummary.nights > 0) {
    parts.push(`夜间中位睡眠 ${fmtSleepMinCn(sleepSummary.medianTstMin)}（${sleepSummary.nights} 晚）`);
  }
  if (workoutCount > 0) {
    parts.push(`共记录 ${workoutCount} 次锻炼（${workoutTotalMin} 分钟）`);
  }
  const sentence1 = parts.join('，') + '。';
  const sentence2Parts: string[] = [];
  if (restHrWin.stat != null) {
    sentence2Parts.push(`静息 HR ${restHrWin.stat.toFixed(1)} bpm${cmpPhrase(restHrCmp, 'bpm')}`);
  }
  if (restRmssdWin.stat != null) {
    sentence2Parts.push(`静息 RMSSD ${restRmssdWin.stat.toFixed(1)} ms${cmpPhrase(restRmssdCmp, 'ms')}`);
  }
  const partialDays = days.filter((d) => d.wearing && !d.valid).map((d) => `周${dowCn(d.day)}`);
  if (partialDays.length) {
    sentence2Parts.push(`${partialDays.join('、')} 覆盖不足 12h 已标灰且未进中位`);
  }
  return sentence2Parts.length ? `${sentence1} ${sentence2Parts.join('；')}。` : sentence1;
}

export function buildWeekModel(args: {
  all: DailyPoint[];
  weekStart: string;
  compareMetric: WeekViewMetric;
  hourly: HourCell[];
  hourlyFiles: number;
  hourlyMs: number;
  /** 本周 + 上周的 5 min 窗分布（null = 没读到，退回只有中位数） */
  distDays?: DayDistMap | null;
  distWindowN?: number;
  distFiles?: number;
  distGate?: number | null;
  sleepByDay?: Map<string, SleepNight>;
  workoutsByDay?: Map<string, Workout[]>;
}): WeekModel {
  const byDay = new Map(args.all.map((d) => [d.day, d]));
  const dates = weekDates(args.weekStart);
  const days = dates.map((d) => byDay.get(d) ?? emptyDay(d));
  const prevDates = weekDates(addDays(args.weekStart, -7));
  const prevDays = prevDates.map((d) => byDay.get(d) ?? emptyDay(d));

  const cards: WeekCard[] = WEEK_KPI.map((key) => {
    const win = windowOf(days, key);
    const prevWin = windowOf(prevDays, key);
    return {
      key,
      def: METRICS[key],
      win,
      prevWin,
      cmp: compareWeeks(win, prevWin),
      base: baselineRef(args.all, key, args.weekStart),
    };
  });

  const weekMetric = args.compareMetric;
  const singleMetric: MetricKey = weekMetric === 'overview' ? 'rest_rmssd' : weekMetric;
  const compareWin = windowOf(days, singleMetric);
  const comparePrevWin = windowOf(prevDays, singleMetric);

  const matrix: WeekMatrixRow[] = MATRIX_METRICS.map((key) => {
    const win = windowOf(days, key);
    return {
      key,
      def: METRICS[key],
      values: win.values,
      ref: baselineRef(args.all, key, args.weekStart),
    };
  });

  const restHrWin = windowOf(days, 'rest_hr');
  const restHrPrevWin = windowOf(prevDays, 'rest_hr');
  const restHrCmp = compareWeeks(restHrWin, restHrPrevWin);
  const restRmssdWin = windowOf(days, 'rest_rmssd');
  const restRmssdPrevWin = windowOf(prevDays, 'rest_rmssd');
  const restRmssdCmp = compareWeeks(restRmssdWin, restRmssdPrevWin);
  const nightHrWin = windowOf(days, 'night_hr');
  const nightHrPrevWin = windowOf(prevDays, 'night_hr');
  const rspWin = windowOf(days, 'rsp');
  const activeMinWin = windowOf(days, 'active_min');
  const ectopicWin = windowOf(days, 'ectopic');
  const coverageWin = windowOf(days, 'coverage');

  const readout = weekReadout({
    week: days,
    coverage: coverageWin,
    restHr: restHrWin,
    restRmssd: restRmssdWin,
    restHrCmp,
    restRmssdCmp,
    activeMin: activeMinWin,
    ectopic: ectopicWin,
    nightHr: nightHrWin,
    distWindows: args.distWindowN,
    distGate: args.distGate ?? null,
  });

  const weekEnd = addDays(args.weekStart, 6);
  const compareRef = buildCompareRef(args.all, byDay, args.distDays, singleMetric, args.weekStart, weekEnd);
  const compareRefHr = buildCompareRef(args.all, byDay, args.distDays, 'rest_hr', args.weekStart, weekEnd);
  const compareRefRmssd = buildCompareRef(args.all, byDay, args.distDays, 'rest_rmssd', args.weekStart, weekEnd);

  const sleepByDay = args.sleepByDay ?? new Map<string, SleepNight>();
  const workoutsByDay = args.workoutsByDay ?? new Map<string, Workout[]>();
  const sleepSummary = summarizeSleep(dates, sleepByDay);
  const { count: workoutCount, totalMin: workoutTotalMin } = summarizeWorkouts(dates, workoutsByDay);
  const wearing = days.filter((d) => d.wearing).length;
  const valid = days.filter((d) => d.valid).length;

  const rawDist = distArrays(dates, args.distDays, WEEK_KPI);
  const prevRawDist = distArrays(prevDates, args.distDays, WEEK_KPI);

  return {
    weekStart: args.weekStart,
    dates,
    days,
    prevDays,
    cards,
    weekMetric,
    compareMetric: singleMetric,
    compareWin,
    comparePrevWin,
    matrix,
    readout,
    wearing,
    valid,
    medianCoverageH: coverageWin.stat,
    medianCoveragePct: median(
      days.filter((d) => d.wearing && d.coveragePct != null).map((d) => d.coveragePct as number),
    ),
    restHrWin,
    restHrPrevWin,
    restHrCmp,
    restRmssdWin,
    restRmssdPrevWin,
    restRmssdCmp,
    nightHrWin,
    nightHrPrevWin,
    nightHrCmp: compareWeeks(nightHrWin, nightHrPrevWin),
    rspWin,
    activeMinWin,
    ectopicWin,
    hourly: args.hourly,
    hourlyFiles: args.hourlyFiles,
    hourlyMs: args.hourlyMs,
    dist: maskInvalidDist(dates, days, rawDist),
    prevDist: maskInvalidDist(prevDates, prevDays, prevRawDist),
    rawDist,
    distWindowN: args.distWindowN ?? 0,
    distFiles: args.distFiles ?? 0,
    distGate: args.distGate ?? null,
    compareRef,
    compareRefHr,
    compareRefRmssd,
    sleepByDay,
    workoutsByDay,
    sleepSummary,
    workoutCount,
    workoutTotalMin,
    humanSummary: buildWeekHumanSummary({
      days,
      wearing,
      valid,
      medianCoverageH: coverageWin.stat,
      restHrWin,
      restHrCmp,
      restRmssdWin,
      restRmssdCmp,
      sleepSummary,
      workoutCount,
      workoutTotalMin,
    }),
  };
}

export interface NotableDay {
  day: string;
  tag: string;
  detail: string;
  tone: 'teal' | 'rose' | 'amber' | 'indigo';
}

export interface MonthTrendDayPoint {
  t: number;
  day: string;
  v: number;
  covH: number | null;
  winN: number | null;
}

export interface MonthModel {
  month: string;
  dates: string[];
  days: DailyPoint[];
  stats: MonthStats;
  calMetric: MetricKey;
  /** 每格的原始值（null = 该指标不可用；四态另看 days） */
  calValues: Map<string, number | null>;
  /** 数据集首/末日（日历上区分「记录开始前 / 结束后」与「那几天没戴」） */
  firstEverDay: string | null;
  lastEverDay: string | null;
  isoWeeks: BarAgg[];
  weekdays: BarAgg[];
  trendMetric: MetricKey;
  trendPoints: MonthTrendDayPoint[];
  /** 覆盖不足 12h 但有数据的日期（P0-2：琥珀标注且不进滚动中位） */
  lowCovTrendPoints: MonthTrendDayPoint[];
  trendRoll: { t: number; v: number }[];
  trendBand: { q1: number; q3: number; n: number } | null;
  trendMonthMedian: number | null;
  trendBaseN: number;
  t0: number;
  t1: number;
  /** 本月每天各核心指标的日内分布（来自 hrv_5min 过门窗；仅有效日） */
  dist: Partial<Record<MetricKey, (DistStat | null)[]>>;
  distWindowN: number;
  distFiles: number;
  distGate: number | null;
  /** 月 KPI：六项核心指标的「本月日中位」（只算有效日，n = 有效日数） */
  monthKpi: {
    key: MetricKey;
    label: string;
    unit: string;
    digits: number;
    median: number | null;
    q1: number | null;
    q3: number | null;
    n: number;
  }[];
  sleepByDay: Map<string, SleepNight>;
  workoutsByDay: Map<string, Workout[]>;
  sleepSummary: SleepPeriodSummary;
  workoutCount: number;
  workoutTotalMin: number;
  prevMonthSummary: {
    restHrDelta: number | null;
    restRmssdDelta: number | null;
    prevValid: number;
  };
  notableDays: NotableDay[];
  circadianHr: CircadianHrPoint[];
  circadianHrv: CircadianHrvPoint[];
  humanSummary: string;
}

function buildNotableDays(days: DailyPoint[], validDays: DailyPoint[], workoutsByDay: Map<string, Workout[]>): NotableDay[] {
  const out: NotableDay[] = [];
  const seen = new Set<string>();
  const add = (item: NotableDay) => {
    if (out.length >= 5) return;
    if (seen.has(`${item.day}:${item.tag}`)) return;
    seen.add(`${item.day}:${item.tag}`);
    out.push(item);
  };

  // 1. 低覆盖警示（P0-2：防止半天数据冒充异常低谷）
  const partials = days
    .filter((d) => d.wearing && !d.valid)
    .sort((a, b) => (a.coverageH ?? 0) - (b.coverageH ?? 0));
  for (const p of partials.slice(0, 2)) {
    add({
      day: p.day,
      tag: '佩戴不足',
      detail: `仅覆盖 ${p.coverageH == null ? '—' : p.coverageH.toFixed(1)} h（<12h，未计入月中位）`,
      tone: 'amber',
    });
  }

  // 2. HRV 最低 / 最高有效日
  const hrvValid = validDays.filter((d) => d.restRmssd != null).sort((a, b) => a.restRmssd! - b.restRmssd!);
  if (hrvValid.length >= 3) {
    const low = hrvValid[0]!;
    const med = median(hrvValid.map((d) => d.restRmssd!))!;
    const pct = Math.round(((low.restRmssd! - med) / Math.max(1, med)) * 100);
    add({
      day: low.day,
      tag: 'HRV 最低',
      detail: `静息 RMSSD ${low.restRmssd!.toFixed(1)} ms（较月中位 ${pct}%）`,
      tone: 'rose',
    });
    const high = hrvValid[hrvValid.length - 1]!;
    const pctHi = Math.round(((high.restRmssd! - med) / Math.max(1, med)) * 100);
    add({
      day: high.day,
      tag: '恢复峰值',
      detail: `静息 RMSSD ${high.restRmssd!.toFixed(1)} ms（较月中位 +${pctHi}%）`,
      tone: 'teal',
    });
  }

  // 3. 静息心率最高有效日
  const hrValid = validDays.filter((d) => d.restHr != null).sort((a, b) => b.restHr! - a.restHr!);
  if (hrValid.length >= 3) {
    const hiHr = hrValid[0]!;
    const wList = workoutsByDay.get(hiHr.day);
    add({
      day: hiHr.day,
      tag: '静息偏高',
      detail: `静息 HR ${hiHr.restHr!.toFixed(1)} bpm${wList?.length ? ` · 当天有 ${wList.length} 段锻炼` : ''}`,
      tone: 'rose',
    });
  }

  // 4. 待复核候选较多日
  const ect = validDays.filter((d) => (d.ectopicCount ?? 0) >= 15).sort((a, b) => (b.ectopicCount ?? 0) - (a.ectopicCount ?? 0));
  if (ect.length) {
    const top = ect[0]!;
    add({
      day: top.day,
      tag: '节律候选',
      detail: `待复核候选 ${Math.round(top.ectopicCount!)} 次（仅提示回顾波形）`,
      tone: 'indigo',
    });
  }

  return out;
}

export function buildMonthModel(args: {
  all: DailyPoint[];
  month: string;
  calMetric: MetricKey;
  trendMetric: MetricKey;
  distDays?: DayDistMap | null;
  distWindowN?: number;
  distFiles?: number;
  distGate?: number | null;
  hourlyAll?: RawHourly[];
  hrvAll?: RawHrvWindow[];
  sleepByDay?: Map<string, SleepNight>;
  workoutsByDay?: Map<string, Workout[]>;
}): MonthModel {
  const dates = monthDates(args.month);
  const set = new Set(dates);
  const byDay = new Map(args.all.map((d) => [d.day, d]));
  const days = dates.map((d) => byDay.get(d) ?? emptyDay(d));
  const stats = monthStats(args.month, args.all, args.calMetric);

  const def = METRICS[args.calMetric];
  const calValues = new Map<string, number | null>();
  for (const d of days) {
    const inGate = def.gate === 'wearing' ? d.wearing : d.valid;
    if (!inGate) {
      calValues.set(d.day, null);
      continue;
    }
    const v = def.value(d);
    calValues.set(d.day, v == null || !Number.isFinite(v) ? null : v);
  }

  const trendDef = METRICS[args.trendMetric];
  const sortedMonthDays = args.all.filter((d) => set.has(d.day)).sort((a, b) => a.t - b.t);
  const trendPoints: MonthTrendDayPoint[] = [];
  const lowCovTrendPoints: MonthTrendDayPoint[] = [];

  for (const d of sortedMonthDays) {
    const v = trendDef.value(d);
    if (v == null || !Number.isFinite(v)) continue;
    const distWin = args.distDays?.get(d.day)?.[args.trendMetric]?.n ?? d.restWinN;
    const pt: MonthTrendDayPoint = {
      t: d.t,
      day: d.day,
      v,
      covH: d.coverageH,
      winN: distWin ?? null,
    };
    if (d.valid) trendPoints.push(pt);
    else if (d.wearing) lowCovTrendPoints.push(pt);
  }

  const roll = rollingMedian(
    trendPoints.map((p) => p.v),
    7,
    3,
  );
  const trendRoll = trendPoints
    .map((p, i) => ({ t: p.t, v: roll[i] }))
    .filter((p): p is { t: number; v: number } => p.v != null);

  const base = longBaseline(args.all, args.trendMetric, `${args.month}-01`);
  const trendBand =
    base.ok && base.q1 != null && base.q3 != null ? { q1: base.q1, q3: base.q3, n: base.n } : null;
  const trendMonthMedian = median(trendPoints.map((p) => p.v));

  const monthStart = shDayStartOf(`${args.month}-01`);
  const monthEnd = monthStart + dates.length * DAY_MS - 1;
  const wearingInMonth = days.filter((d) => d.wearing);
  const firstW = wearingInMonth[0]?.day;
  const lastW = wearingInMonth[wearingInMonth.length - 1]?.day;
  const t0 = firstW ? shDayStartOf(firstW) : monthStart;
  const t1 = lastW ? Math.min(monthEnd, shDayStartOf(lastW) + 2 * DAY_MS - 1) : monthEnd;
  const wearingDays = args.all.filter((d) => d.wearing).map((d) => d.day);

  const validDays = days.filter((d) => d.valid);
  const monthKpi = WEEK_KPI.map((key) => {
    const kdef = METRICS[key];
    const vals = validDays
      .map((d) => kdef.value(d))
      .filter((v): v is number => v != null && Number.isFinite(v));
    return {
      key,
      label: kdef.label,
      unit: kdef.unit,
      digits: kdef.digits,
      median: median(vals),
      q1: quantile(vals, 0.25),
      q3: quantile(vals, 0.75),
      n: vals.length,
    };
  });

  // 上月同期对比（要求两月均 >= 5 个有效日，防止半个月对比误导）
  const prevMonth = addMonths(args.month, -1);
  const prevSet = new Set(monthDates(prevMonth));
  const prevValidDays = args.all.filter((d) => prevSet.has(d.day) && d.valid);
  const curHr = median(validDays.map((d) => d.restHr).filter((v): v is number => v != null));
  const prevHr = median(prevValidDays.map((d) => d.restHr).filter((v): v is number => v != null));
  const curRmssd = median(validDays.map((d) => d.restRmssd).filter((v): v is number => v != null));
  const prevRmssd = median(prevValidDays.map((d) => d.restRmssd).filter((v): v is number => v != null));
  const canPrev = validDays.length >= MIN_COMPARE_DAYS && prevValidDays.length >= MIN_COMPARE_DAYS;
  const prevMonthSummary = {
    restHrDelta: canPrev && curHr != null && prevHr != null ? curHr - prevHr : null,
    restRmssdDelta: canPrev && curRmssd != null && prevRmssd != null ? curRmssd - prevRmssd : null,
    prevValid: prevValidDays.length,
  };

  const sleepByDay = args.sleepByDay ?? new Map<string, SleepNight>();
  const workoutsByDay = args.workoutsByDay ?? new Map<string, Workout[]>();
  const sleepSummary = summarizeSleep(dates, sleepByDay);
  const { count: workoutCount, totalMin: workoutTotalMin } = summarizeWorkouts(dates, workoutsByDay);
  const nextMonthStart = `${addMonths(args.month, 1)}-01`;
  const monthStartDay = `${args.month}-01`;
  const circadianHr = buildHourlyCircadian(args.hourlyAll ?? [], monthStartDay, nextMonthStart);
  const circadianHrv = buildHrvCircadian(args.hrvAll ?? [], monthStartDay, nextMonthStart, args.distGate ?? null);
  const notableDays = buildNotableDays(days, validDays, workoutsByDay);

  let humanSummary = '';
  if (stats.wearing === 0) {
    humanSummary = '本月暂无佩戴记录。';
  } else if (stats.valid === 0) {
    humanSummary = `本月有 ${stats.wearing} 天佩戴片段，但单日覆盖均不足 12 小时，暂不生成月度统计。`;
  } else {
    const p1 = [
      `本月共佩戴 ${stats.wearing}/${stats.elapsedDays || stats.days} 天（有效 ${stats.valid} 天，连续最长 ${stats.longestStreak?.days ?? 0} 天）`,
    ];
    if (sleepSummary.nights > 0) p1.push(`中位睡眠 ${fmtSleepMinCn(sleepSummary.medianTstMin)}`);
    if (workoutCount > 0) p1.push(`${workoutCount} 次锻炼（${workoutTotalMin} 分钟）`);
    const p2: string[] = [];
    if (curHr != null) p2.push(`静息 HR 中位 ${curHr.toFixed(1)} bpm`);
    if (curRmssd != null) p2.push(`静息 RMSSD ${curRmssd.toFixed(1)} ms`);
    if (stats.wearing > stats.valid) p2.push(`${stats.wearing - stats.valid} 天覆盖不足 12h 已在日历和趋势上单独标出`);
    humanSummary = `${p1.join('，')}。${p2.length ? ' ' + p2.join('，') + '。' : ''}`;
  }

  return {
    month: args.month,
    dates,
    days,
    stats,
    calMetric: args.calMetric,
    calValues,
    firstEverDay: wearingDays.length ? wearingDays.reduce((a, b) => (a < b ? a : b)) : null,
    lastEverDay: wearingDays.length ? wearingDays.reduce((a, b) => (a > b ? a : b)) : null,
    isoWeeks: isoWeekAggregates(days, args.calMetric),
    weekdays: weekdayAggregates(days, args.calMetric),
    trendMetric: args.trendMetric,
    trendPoints,
    lowCovTrendPoints,
    trendRoll,
    trendBand,
    trendMonthMedian,
    trendBaseN: base.n,
    t0,
    t1,
    dist: maskInvalidDist(dates, days, distArrays(dates, args.distDays, [...WEEK_KPI])),
    distWindowN: args.distWindowN ?? 0,
    distFiles: args.distFiles ?? 0,
    distGate: args.distGate ?? null,
    monthKpi,
    sleepByDay,
    workoutsByDay,
    sleepSummary,
    workoutCount,
    workoutTotalMin,
    prevMonthSummary,
    notableDays,
    circadianHr,
    circadianHrv,
    humanSummary,
  };
}
