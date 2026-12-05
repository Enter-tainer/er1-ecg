/**
 * multiday 周 / 月视图入口（独立页 + 嵌入页共用）。
 *
 * 只做四件事：读状态 → 拉数据（DuckDB-WASM + 可选睡眠/锻炼旁路）→ 装配模型 → 渲染。
 */
import '../multiday.css';
import { duckStats, initDuck } from '../duck';
import { mountSegmented } from '../segmented';
import type { SegmentedHandle } from '../segmented';
import { loadCatalog, loadSleepNights, loadWorkouts, sourceMode } from '../api';
import type { Catalog, SleepNight, Workout } from '../api';
import { bindAutoResize, resizeAllCharts } from '../charts';
import { DAY_MS, shDayStartOf } from '../charts/theme';
import {
  METRICS,
  MONTH_CAL_METRICS,
  MONTH_TREND_METRICS,
  WEEK_COMPARE_METRICS,
  addDays,
  addMonths,
  dayOfMs,
  daysInMonth,
  isoWeekOf,
  loadAllDistributions,
  loadAllHourly,
  loadAllHrvWindows,
  loadDailyRows,
  loadHourlyGrid,
  monthLabel,
  sliceDist,
  weekStartOf,
} from './queries';
import type { DailyPoint, DistResult, HourCell, MetricKey, WeekViewMetric } from './queries';
import { buildMonthModel, buildWeekModel } from './model';
import type { MonthModel, WeekModel } from './model';
import { renderMonth, renderMonthEmpty } from './renderMonth';
import { renderWeek, renderWeekEmpty } from './renderWeek';
import { mountMultidaySkeleton } from './skeleton';
import { esc, must } from './ui';

// ---------------------------------------------------------------- 状态

interface HourlySlot {
  cells: HourCell[];
  files: number;
  ms: number;
  error?: string;
}

interface PeriodSidecars {
  sleepByDay: Map<string, SleepNight>;
  workoutsByDay: Map<string, Workout[]>;
}

export type MultidayView = 'week' | 'month';

export interface MultidayUrlState {
  view: MultidayView;
  date: string;
  weekMetric: WeekViewMetric;
  monthMetric: MetricKey;
  trendMetric: MetricKey;
}

export interface OpenMultidayOpts {
  /** 嵌入时的容器；独立页不传（用页面自带骨架） */
  root?: HTMLElement;
  view: MultidayView;
  date?: string;
  metric?: string;
  trend?: string;
  src?: string | null;
  /** true = 嵌入 index.html：不写自身 URL、不跳转、点日走 onDayClick */
  embedded?: boolean;
  onStateChange?: (s: MultidayUrlState) => void;
  onDayClick?: (day: string) => void;
}

const state = {
  view: 'week' as MultidayView,
  /** 锚定日期：周视图 = 该周内任意一天；月视图 = 该月内任意一天（取 01 号算月） */
  date: '',
  weekMetric: 'overview' as WeekViewMetric,
  monthMetric: 'rest_rmssd' as MetricKey,
  trendMetric: 'rest_rmssd' as MetricKey,
  catalog: null as Catalog | null,
  daily: [] as DailyPoint[],
  latestDay: '',
  /** 已加载的小时网格（按周缓存） */
  hourly: new Map<string, HourlySlot>(),
  /** 5 min 窗分布（按周/月缓存；key = w:weekStart / m:month） */
  dist: new Map<string, DistResult>(),
  /** 睡眠与锻炼旁路（按周期缓存；失败降级为空） */
  sidecars: new Map<string, Promise<PeriodSidecars>>(),
  weekModel: null as WeekModel | null,
  monthModel: null as MonthModel | null,
  srcParam: null as string | null,
  // ---- 嵌入模式 ----
  embedded: false,
  visible: false,
  onStateChange: null as ((s: MultidayUrlState) => void) | null,
  onDayClick: null as ((day: string) => void) | null,
};

/** 渲染令牌：快速切周时丢掉过期的那次异步渲染 */
let renderSeq = 0;
let firstPaint = false;
const bootStarted = performance.now();
let bootMs = 0;
let bootPromise: Promise<void> | null = null;

declare global {
  interface Window {
    __multiday?: Record<string, unknown>;
    __multidayReady?: boolean;
  }
}

// ---------------------------------------------------------------- 状态读写

function applyOpts(opts: OpenMultidayOpts): void {
  if (opts.src !== undefined) state.srcParam = opts.src;
  state.view = opts.view === 'month' ? 'month' : 'week';
  const date = opts.date ?? '';
  if (/^\d{4}-\d{2}-\d{2}$/.test(date)) state.date = date;
  const metric = opts.metric ?? '';
  if (state.view === 'week') {
    state.weekMetric =
      metric === 'overview' || WEEK_COMPARE_METRICS.includes(metric as MetricKey)
        ? (metric as WeekViewMetric)
        : 'overview';
  } else {
    state.monthMetric = MONTH_CAL_METRICS.includes(metric as MetricKey)
      ? (metric as MetricKey)
      : 'rest_rmssd';
    const trend = (opts.trend ?? '') as MetricKey;
    state.trendMetric = MONTH_TREND_METRICS.includes(trend) ? trend : 'rest_rmssd';
  }
}

function writeUrl(): void {
  if (state.embedded) {
    state.onStateChange?.({
      view: state.view,
      date: state.date,
      weekMetric: state.weekMetric,
      monthMetric: state.monthMetric,
      trendMetric: state.trendMetric,
    });
    return;
  }
  const p = new URLSearchParams();
  if (state.srcParam) p.set('src', state.srcParam);
  p.set('view', state.view);
  p.set('date', state.date);
  if (state.view === 'week') {
    if (state.weekMetric !== 'overview') p.set('metric', state.weekMetric);
  } else {
    p.set('metric', state.monthMetric);
    p.set('trend', state.trendMetric);
  }
  history.replaceState(null, '', `${location.pathname}?${p.toString()}${location.hash}`);
}

function hrefDay(day: string): string {
  if (state.embedded) return `#day-${day}`;
  const p = new URLSearchParams();
  p.set('date', day);
  if (state.srcParam) p.set('src', state.srcParam);
  return `./index.html?${p.toString()}`;
}

// ---------------------------------------------------------------- 小工具

function setBadge(text: string, kind: '' | 'ok' | 'warn' | 'err' = ''): void {
  const el = must('#mode-badge');
  el.textContent = text;
  el.className = 'badge' + (kind ? ' ' + kind : '');
}

let statusTimer = 0;
function setStatus(msg: string): void {
  const el = document.querySelector('#status');
  if (!el) return;
  el.textContent = msg;
  el.parentElement?.classList.add('show');
  window.clearTimeout(statusTimer);
  statusTimer = window.setTimeout(() => {
    if (el.textContent === msg) el.parentElement?.classList.remove('show');
  }, 4500);
}

// ---------------------------------------------------------------- 指标选择（分段按钮）

let weekSeg: SegmentedHandle<WeekViewMetric> | null = null;
let monthSeg: SegmentedHandle<MetricKey> | null = null;
let trendSeg: SegmentedHandle<MetricKey> | null = null;

function metricOptions(keys: MetricKey[]): { value: MetricKey; label: string; title: string }[] {
  return keys.map((k) => {
    const d = METRICS[k];
    return {
      value: k,
      label: d.label,
      title: `${d.label}${d.unit ? `（${d.unit}）` : ''} · ${d.caliber}`,
    };
  });
}

function ensureMetricSegs(): void {
  if (weekSeg) return;
  weekSeg = mountSegmented<WeekViewMetric>(must('#week-metric'), {
    ariaLabel: '一周走势指标',
    value: state.weekMetric,
    options: [
      { value: 'overview', label: '总览 (HR+HRV)', title: '同步查看静息 HR 与静息 RMSSD 7 日走势' },
      ...metricOptions(WEEK_COMPARE_METRICS),
    ],
    onChange: (v) => {
      state.weekMetric = v;
      void render();
    },
  });
  monthSeg = mountSegmented<MetricKey>(must('#month-metric'), {
    ariaLabel: '月历指标',
    value: state.monthMetric,
    options: metricOptions(MONTH_CAL_METRICS),
    onChange: (v) => {
      state.monthMetric = v;
      void render();
    },
  });
  trendSeg = mountSegmented<MetricKey>(must('#month-trend-metric'), {
    ariaLabel: '月趋势指标',
    value: state.trendMetric,
    options: metricOptions(MONTH_TREND_METRICS),
    onChange: (v) => {
      state.trendMetric = v;
      void render();
    },
  });
}

function syncMetricSegs(): void {
  weekSeg?.setValue(state.weekMetric);
  monthSeg?.setValue(state.monthMetric);
  trendSeg?.setValue(state.trendMetric);
}

function emptyReason(kind: 'no-data' | 'no-valid', week: boolean): string {
  return kind === 'no-data'
    ? `这${week ? '一周' : '个月'}没有记录。`
    : `这${week ? '一周' : '个月'}有记录，但没有覆盖 ≥ 12 h 的有效日，不给周/月级结论。`;
}

// ---------------------------------------------------------------- 导航

function syncNav(): void {
  const weekView = state.view === 'week';
  const weekTab = must<HTMLButtonElement>('[data-view="week"]');
  const monthTab = must<HTMLButtonElement>('[data-view="month"]');
  weekTab.classList.toggle('active', weekView);
  monthTab.classList.toggle('active', !weekView);
  weekTab.setAttribute('aria-selected', String(weekView));
  monthTab.setAttribute('aria-selected', String(!weekView));
  must('#view-week').hidden = !weekView;
  must('#view-month').hidden = weekView;
  must('#period-latest').textContent = weekView ? '回到最近一周' : '回到最近一月';
  must('#kbd-hint').textContent = weekView ? '← / → 切上一周 / 下一周' : '← / → 切上一月 / 下一月';

  if (weekView) {
    const ws = weekStartOf(state.date);
    const we = addDays(ws, 6);
    must('#period-label').textContent = `${ws} ~ ${we.slice(5)}`;
    must('#period-sub').textContent = `第 ${isoWeekOf(ws)} 周（周一开始）`;
  } else {
    const month = state.date.slice(0, 7);
    must('#period-label').textContent = monthLabel(month);
    must('#period-sub').textContent =
      `${daysInMonth(Number(month.slice(0, 4)), Number(month.slice(5)))} 天 · UTC+8 生物日`;
  }
}

// ---------------------------------------------------------------- 分布与旁路数据

function restGate(): number | null {
  for (let i = state.daily.length - 1; i >= 0; i--) {
    const g = state.daily[i]!.restHrGate;
    if (g != null) return g;
  }
  return null;
}

async function ensureWeekDist(weekStart: string): Promise<DistResult | null> {
  const key = `w:${weekStart}`;
  const hit = state.dist.get(key);
  if (hit) return hit;
  if (!state.catalog) return null;
  try {
    const all = await loadAllDistributions(state.catalog, restGate());
    const r = sliceDist(all, addDays(weekStart, -7), addDays(weekStart, 7));
    r.windows = sliceDist(all, weekStart, addDays(weekStart, 7)).windows;
    state.dist.set(key, r);
    return r;
  } catch {
    return null;
  }
}

async function ensureMonthDist(month: string): Promise<DistResult | null> {
  const key = `m:${month}`;
  const hit = state.dist.get(key);
  if (hit) return hit;
  if (!state.catalog) return null;
  try {
    const all = await loadAllDistributions(state.catalog, restGate());
    const r = sliceDist(all, `${month}-01`, `${addMonths(month, 1)}-01`);
    state.dist.set(key, r);
    return r;
  } catch {
    return null;
  }
}

function ensureSidecars(cacheKey: string, fromDay: string, toDay: string): Promise<PeriodSidecars> {
  const hit = state.sidecars.get(cacheKey);
  if (hit) return hit;
  const fromSec = shDayStartOf(fromDay) / 1000;
  const toSec = (shDayStartOf(toDay) + DAY_MS) / 1000;
  const job = (async (): Promise<PeriodSidecars> => {
    const [nights, workouts] = await Promise.all([
      loadSleepNights(fromDay, toDay).catch(() => [] as SleepNight[]),
      loadWorkouts(fromSec, toSec).catch(() => [] as Workout[]),
    ]);
    const sleepByDay = new Map<string, SleepNight>();
    for (const n of nights) sleepByDay.set(n.night, n);
    const workoutsByDay = new Map<string, Workout[]>();
    for (const w of workouts) {
      const day = dayOfMs(w.startTs * 1000);
      const list = workoutsByDay.get(day);
      if (list) list.push(w);
      else workoutsByDay.set(day, [w]);
    }
    return { sleepByDay, workoutsByDay };
  })();
  state.sidecars.set(cacheKey, job);
  return job;
}

// ---------------------------------------------------------------- 渲染

async function render(): Promise<void> {
  const seq = ++renderSeq;
  syncNav();
  try {
    if (state.view === 'week') await renderWeekView(seq);
    else await renderMonthView(seq);
  } catch (e) {
    showError(e);
  }
  if (seq !== renderSeq) return;
  writeUrl();
  syncNav();
  requestAnimationFrame(resizeAllCharts);
  publishProbe();
  if (!firstPaint) {
    firstPaint = true;
    bootMs = Math.round(performance.now() - bootStarted);
    window.__multidayReady = true;
    document.getElementById('boot-hint')?.remove();
    console.log(
      `%c[multiday] 首帧 ${bootMs} ms · 预取 ${duckStats.fetchedFiles} 个 parquet / ` +
        `${(duckStats.fetchedBytes / 1024).toFixed(0)} KB / ${duckStats.totalFetchMs} ms（并发下载）· ` +
        `回退 Range ${duckStats.fetchFallbacks} 次`,
      'color:#0D9488;font-weight:600',
    );
  }
}

async function renderWeekView(seq: number): Promise<void> {
  if (!state.daily.length) {
    state.weekModel = null;
    renderWeekEmpty('还没有可用记录：catalog 是空的');
    return;
  }
  const weekStart = weekStartOf(state.date);
  const weekEnd = addDays(weekStart, 6);
  let slot = state.hourly.get(weekStart);
  const hourlyPromise = slot
    ? Promise.resolve(slot)
    : (() => {
        must('#rhythm-heatmap').innerHTML = '<div class="md-empty">正在读小时网格（hourly）…</div>';
        return loadHourlyGrid(state.catalog!, weekStart)
          .then((r): HourlySlot => ({ cells: r.cells, files: r.files, ms: r.ms }))
          .catch((e): HourlySlot => ({ cells: [], files: 0, ms: 0, error: String((e as Error).message) }));
      })();

  const [resolvedSlot, dist, sidecars] = await Promise.all([
    hourlyPromise,
    ensureWeekDist(weekStart),
    ensureSidecars(`w:${weekStart}`, weekStart, weekEnd),
  ]);
  slot = resolvedSlot;
  state.hourly.set(weekStart, slot);
  if (seq !== renderSeq) return;

  const model = buildWeekModel({
    all: state.daily,
    weekStart,
    compareMetric: state.weekMetric,
    hourly: slot.cells,
    hourlyFiles: slot.files,
    hourlyMs: slot.ms,
    distDays: dist?.days ?? null,
    distWindowN: dist?.windows ?? 0,
    distFiles: dist?.files ?? 0,
    distGate: dist?.gate ?? restGate(),
    sleepByDay: sidecars.sleepByDay,
    workoutsByDay: sidecars.workoutsByDay,
  });
  state.weekModel = model;
  state.monthModel = null;

  const onNavigateDay = state.embedded ? (d: string) => state.onDayClick?.(d) : undefined;
  if (model.wearing === 0) {
    renderWeekEmpty(emptyReason('no-data', true));
  } else {
    renderWeek(model, { hrefDay, focusDay: state.date, onNavigateDay });
    if (slot.error) {
      must('#rhythm-heatmap').innerHTML =
        `<div class="md-empty err">小时网格读取失败（系统错误）：${esc(slot.error)}</div>`;
      const foot = document.querySelector('#rhythm-foot');
      if (foot) foot.innerHTML = '';
    }
    if (model.valid === 0) {
      const el = document.querySelector('#week-readout');
      if (el) {
        el.innerHTML =
          `<div class="md-empty">本周有记录，但没有 1 个有效日（覆盖 ≥ 12 h），因此不给周级读数。</div>`;
      }
    }
  }
  setStatus(
    `周视图 ${weekStart} ~ ${weekEnd} · 有数据 ${model.wearing}/7 · 有效 ${model.valid}/7`,
  );
}

async function renderMonthView(seq: number): Promise<void> {
  if (!state.daily.length) {
    state.monthModel = null;
    renderMonthEmpty('还没有可用记录：catalog 是空的');
    return;
  }
  const month = state.date.slice(0, 7);
  const [y, mo] = month.split('-').map(Number) as [number, number];
  const monthStart = `${month}-01`;
  const monthEnd = `${month}-${String(daysInMonth(y, mo)).padStart(2, '0')}`;

  const [dist, hourlyAll, hrvAll, sidecars] = await Promise.all([
    ensureMonthDist(month),
    loadAllHourly(state.catalog!).catch(() => []),
    loadAllHrvWindows(state.catalog!).catch(() => []),
    ensureSidecars(`m:${month}`, monthStart, monthEnd),
  ]);
  if (seq !== renderSeq) return;

  const model = buildMonthModel({
    all: state.daily,
    month,
    calMetric: state.monthMetric,
    trendMetric: state.trendMetric,
    distDays: dist?.days ?? null,
    distWindowN: dist?.windows ?? 0,
    distFiles: dist?.files ?? 0,
    distGate: dist?.gate ?? restGate(),
    hourlyAll,
    hrvAll,
    sleepByDay: sidecars.sleepByDay,
    workoutsByDay: sidecars.workoutsByDay,
  });
  state.monthModel = model;
  state.weekModel = null;
  const onNavigateDay = state.embedded ? (d: string) => state.onDayClick?.(d) : undefined;
  if (model.stats.wearing === 0) {
    renderMonthEmpty(emptyReason('no-data', false));
  } else {
    renderMonth(model, { hrefDay, focusDay: state.date, onNavigateDay });
  }
  setStatus(
    `${monthLabel(month)} · 有记录 ${model.stats.wearing}/${model.stats.elapsedDays || model.stats.days} · 有效 ${model.stats.valid}`,
  );
}

// ---------------------------------------------------------------- 验证探针

function publishProbe(): void {
  const wk = state.weekModel;
  const mo = state.monthModel;
  window.__multiday = {
    view: state.view,
    date: state.date,
    source: sourceMode(),
    latestDay: state.latestDay,
    bootMs,
    fetchedFiles: duckStats.fetchedFiles,
    fetchedBytes: duckStats.fetchedBytes,
    totalFetchMs: duckStats.totalFetchMs,
    dailyDays: state.daily.map((d) => d.day),
    week: wk
      ? {
          weekStart: wk.weekStart,
          weekMetric: wk.weekMetric,
          dates: wk.dates,
          wearing: wk.wearing,
          valid: wk.valid,
          medianCoverageH: wk.medianCoverageH,
          medianCoveragePct: wk.medianCoveragePct,
          cards: wk.cards.map((c) => ({
            key: c.key,
            label: c.def.label,
            gate: c.def.gate,
            aggregate: c.def.aggregate,
            stat: c.win.stat,
            n: c.win.used.length,
            missing: c.win.missing,
            prevStat: c.prevWin.stat,
            prevN: c.prevWin.used.length,
            delta: c.cmp.delta,
            verdict: c.cmp.verdict,
            noise: c.cmp.noise,
            baseline: { ok: c.base.ok, value: c.base.value, n: c.base.n, need: c.base.need },
          })),
          readout: wk.readout,
          matrix: wk.matrix.map((r) => ({
            key: r.key,
            values: r.values,
            ref: { ok: r.ref.ok, value: r.ref.value, n: r.ref.n },
          })),
          hourlyFilled: wk.hourly.filter((c) => c.hr != null).length,
        }
      : null,
    month: mo
      ? {
          month: mo.month,
          calMetric: mo.calMetric,
          trendMetric: mo.trendMetric,
          wearing: mo.stats.wearing,
          valid: mo.stats.valid,
          days: mo.stats.days,
          elapsedDays: mo.stats.elapsedDays,
          firstDataDay: mo.stats.firstDataDay,
          medianCoveragePct: mo.stats.medianCoveragePct,
          best: mo.stats.best,
          worst: mo.stats.worst,
          ref: mo.stats.ref,
          outlierDays: mo.stats.outlierDays,
          outlierN: mo.stats.outlierN,
          anomalyEnabled: mo.stats.anomalyEnabled,
          anomalyReason: mo.stats.anomalyReason,
          longestStreak: mo.stats.longestStreak,
          gateLowDays: mo.stats.gateLowDays,
          medianRestFrac: mo.stats.medianRestFrac,
          restHrGate: mo.stats.restHrGate,
          isoWeeks: mo.isoWeeks.map((w) => ({
            label: w.label,
            key: w.key,
            median: w.median,
            q1: w.q1,
            q3: w.q3,
            n: w.n,
          })),
          weekdays: mo.weekdays.map((w) => ({ label: w.label, median: w.median, q1: w.q1, q3: w.q3, n: w.n })),
          trendPoints: mo.trendPoints.length,
          trendBand: mo.trendBand,
          trendBaseN: mo.trendBaseN,
          firstEverDay: mo.firstEverDay,
          lastEverDay: mo.lastEverDay,
          calValues: [...mo.calValues.entries()],
        }
      : null,
  };
}

// ---------------------------------------------------------------- 事件

function shiftPeriod(delta: number): void {
  state.weekModel = null;
  state.monthModel = null;
  if (state.view === 'week') {
    state.date = addDays(weekStartOf(state.date), delta * 7);
  } else {
    state.date = `${addMonths(state.date.slice(0, 7), delta)}-01`;
  }
  void render();
}

function wireEvents(): void {
  const monthAnalysis = must<HTMLDetailsElement>('#month-analysis');
  monthAnalysis.addEventListener('toggle', () => {
    if (!monthAnalysis.open) return;
    requestAnimationFrame(resizeAllCharts);
  });

  for (const btn of document.querySelectorAll<HTMLButtonElement>('[data-view]')) {
    btn.addEventListener('click', () => {
      const v = btn.dataset.view === 'month' ? 'month' : 'week';
      if (v === state.view) return;
      state.view = v;
      void render();
    });
  }
  must('#period-prev').addEventListener('click', () => shiftPeriod(-1));
  must('#period-next').addEventListener('click', () => shiftPeriod(1));
  must('#period-latest').addEventListener('click', () => {
    state.date = state.latestDay || state.date;
    void render();
  });

  window.addEventListener('keydown', (e) => {
    if (!state.visible) return;
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    const t = e.target as HTMLElement | null;
    if (t && /^(INPUT|SELECT|TEXTAREA)$/.test(t.tagName)) return;
    if (t?.closest('.seg, #day-matrix') || e.defaultPrevented) return;
    if (e.key === 'ArrowLeft') {
      shiftPeriod(-1);
      e.preventDefault();
    } else if (e.key === 'ArrowRight') {
      shiftPeriod(1);
      e.preventDefault();
    }
  });

  if (state.embedded) {
    document.addEventListener('click', (e) => {
      const a = (e.target as HTMLElement | null)?.closest?.('a[href^="#day-"]') as HTMLAnchorElement | null;
      if (!a) return;
      const day = (a.getAttribute('href') ?? '').slice('#day-'.length);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return;
      e.preventDefault();
      state.onDayClick?.(day);
    });
  }
}

// ---------------------------------------------------------------- 错误

function showError(e: unknown): void {
  const msg = e instanceof Error ? `${e.name}: ${e.message}` : String(e);
  console.error('[multiday]', e);
  setBadge('页面异常', 'err');
  let box = document.querySelector<HTMLElement>('.md-fatal');
  if (!box) {
    box = document.createElement('div');
    box.className = 'md-fatal';
    document.body.prepend(box);
  }
  box.textContent = `页面出错（细节见控制台）\n${msg}`;
}

window.addEventListener('error', (ev) => showError(ev.error ?? ev.message));
window.addEventListener('unhandledrejection', (ev) => showError(ev.reason));

// ---------------------------------------------------------------- 启动

async function initApp(): Promise<void> {
  bindAutoResize();
  window.__multidayReady = false;
  if (!state.embedded) setBadge('初始化…');
  const { version } = await initDuck();
  const cat = await loadCatalog({ refresh: true });
  state.catalog = cat;
  state.daily = await loadDailyRows();
  state.latestDay = state.daily.length
    ? state.daily[state.daily.length - 1]!.day
    : (cat.records[0]?.t_end ?? '').slice(0, 10);
  if (!state.date) state.date = state.latestDay;
  ensureMetricSegs();
  syncMetricSegs();
  if (!state.embedded) {
    setBadge(
      sourceMode() === 'api' ? '线上 · D1 + R2(/f)' : '本地 devdata（无 Worker）',
      sourceMode() === 'api' ? 'ok' : 'warn',
    );
    console.log(
      `%c[multiday] duckdb ${version} · 数据源 ${sourceMode()} · daily ${state.daily.length} 天 · 最新 ${state.latestDay}`,
      'color:#0D9488;font-weight:600',
    );
  }
  wireEvents();
}

// ---------------------------------------------------------------- 对外 API

export function getMultidayState(): MultidayUrlState {
  return {
    view: state.view,
    date: state.date,
    weekMetric: state.weekMetric,
    monthMetric: state.monthMetric,
    trendMetric: state.trendMetric,
  };
}

export function setMultidayVisible(visible: boolean): void {
  state.visible = visible;
  if (visible) requestAnimationFrame(resizeAllCharts);
}

export function setMultidayView(view: MultidayView): void {
  if (state.view === view) return;
  state.view = view;
  void render();
}

export function setMultidayDate(date: string): void {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || state.date === date) return;
  state.date = date;
  void render();
}

export async function openMultiday(opts: OpenMultidayOpts): Promise<void> {
  if (opts.root && !opts.root.querySelector('#nav-card')) mountMultidaySkeleton(opts.root);
  state.embedded = Boolean(opts.embedded);
  state.onStateChange = opts.onStateChange ?? null;
  state.onDayClick = opts.onDayClick ?? null;
  applyOpts(opts);
  if (!bootPromise) bootPromise = initApp();
  try {
    await bootPromise;
  } catch (e) {
    setBadge('初始化失败', 'err');
    window.__multidayReady = true;
    showError(e);
    return;
  }
  if (!state.date) state.date = state.latestDay;
  ensureMetricSegs();
  syncMetricSegs();
  state.visible = true;
  await render();
}

const standaloneRoot = document.getElementById('multiday-standalone');
if (standaloneRoot) {
  const p = new URLSearchParams(location.search);
  void openMultiday({
    root: standaloneRoot,
    view: p.get('view') === 'month' ? 'month' : 'week',
    date: p.get('date') ?? undefined,
    metric: p.get('metric') ?? undefined,
    trend: p.get('trend') ?? undefined,
    src: p.get('src'),
    embedded: false,
  }).catch((e) => showError(e));
}
