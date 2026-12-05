/**
 * 看板页入口（index.html）。
 *
 * 顺序刻意这样：先「链路自检」——证明浏览器里 DuckDB-WASM 真的通过 `/f/*` 读到 parquet
 * 并跑出 SQL 结果；自检失败时下面的图一条都不画（宁可显示"链路没通"，
 * 也不要用空图冒充"没数据"——那是两件完全不同的事）。
 *
 * 自检的明细**只打控制台（F12）**，不再占页面顶部：那块地方应该放数据，不该放
 * "duckdb 版本 / 毫秒数 / 对象 key"。要看明细或重跑：控制台里的 `[自检]` 日志、
 * `window.__probe`（完整 JSON）、`await __recheck()`（相当于原来的「重新自检」按钮）。
 *
 * 图全部来自 DuckDB 查询结果，前端不自己算任何物理量（派生只做画图必须的分桶/分段，
 * 且与 `nk2/pipeline/dashboard_st.py` 一一对应，见 `src/charts/derive.ts`）。
 */
import './style.css';
import { initDuck, parquetScan, query, probeObject } from './duck';
import { mountSegmented } from './segmented';
import {
  loadCatalog,
  loadSleepNights,
  loadWorkouts,
  refsOf,
  filesOf,
  dailyFiles,
  fetchDailyRows,
  sourceMode,
  fileUrl,
  fetchObjectBytes,
} from './api';
import type { Catalog, FileRef, RecordRow, SleepNight, Workout } from './api';
import { DAY_HR_GRID } from './charts/dayPanels';
import { workoutBands, workoutLabel, workoutsAtPoint } from './charts/workout';
import { loadEcgModule } from './wasm';
import type { EcgL0Module, L0Header } from './wasm';
import {
  bindAutoResize,
  resizeAllCharts,
  chartDailyTrend,
  chartDayPanels,
  chartEctopyHourly,
  chartHrvTimeline,
  chartRsp,
  chartSleepHypnogram,
  dayPanelMeta,
  emptyOption,
  errorOption,
  fmtSleepDur,
  gaps,
  highHrBouts,
  median,
  mountChart,
  NIGHT_LABEL,
  shDayStartOf,
  shDayStr,
  shHm,
  shLocal,
  sleepStageSpans,
  sleepSummary,
  sleepWindow,
  beatHrSeries,
  bucket10s,
  chartWave,
  hrModeLabel,
  pickHrMode,
  HR_GATE,
  MIN_NN,
} from './charts';
import './timeline.css';
import type { BeatRow, DailyMetric, DailyRow, DayPanelInput, EctopicEventRow, EctopyHourlyBucket, HourlyRow, HrMode, HrRow, HrvRow } from './charts';
import { DAY_MS } from './charts/theme';
import { axisWindow, boundedCache, clampWindow, containsWindow } from './day/timeline';
import type { TimeWindow } from './day/timeline';
import { bindDayPan } from './day/pan';
import type { PanHandle } from './day/pan';

const $ = <T extends HTMLElement>(sel: string): T => {
  const el = document.querySelector(sel);
  if (!el) throw new Error(`缺少 DOM 节点 ${sel}`);
  return el as T;
};

const state = {
  catalog: null as Catalog | null,
  /** **唯一索引**：选中的日期（YYYY-MM-DD，上海时区）。不保留"当前记录"概念。 */
  day: '',
  /** 全湖日期索引（哪天有数据、覆盖多久），由 buildDayIndex() 算一次 */
  days: [] as DayInfo[],
  /** 「中心时刻」上一次属于哪条记录；换了记录要丢 ECGL0 字节缓存 */
  waveRid: '',
  /**
   * 波形卡当前的中心时刻（epoch ms）。**不再由用户手输**：点五联图任意位置就设成那一刻，
   * 也可以什么都不点（那就用当天 03:00 附近，卡进视口时再按需加载）。
   */
  waveCenter: null as number | null,

  dailyRows: null as DailyRow[] | null,
};


function setBadge(text: string, kind: 'ok' | 'warn' | 'err' | '' = '') {
  const el = $('#mode-badge');
  el.textContent = text;
  el.className = 'badge' + (kind ? ' ' + kind : '');
}

// ---------------------------------------------------------------- 时间轴（P1：日/周/月/趋势）

/**
 * 同一根时间轴的四档缩放（设计 §3/§15）：日 = 现有五联图等卡片（不动）；
 * 周/月 = 嵌入 `src/multiday/main.ts`（懒加载，首次切换时才拉 ~50 KB 模块）；
 * 趋势 = 复用现有趋势卡，只放大不搬 DOM。
 */
type Scale = 'day' | 'week' | 'month' | 'trend';
type MultidayModule = typeof import('./multiday/main');

let scale: Scale = 'day';
let multidayMod: MultidayModule | null = null;
/** 切档令牌：快速连点「周→日」时，防止已过期的 openMultiday 回调把尺度翻回去 */
let scaleSeq = 0;
/** 嵌入的周/月视图当前指标（由 onStateChange 回传；也用于 URL 持久化与刷新恢复） */
const mdState = {
  weekMetric: 'overview',
  monthMetric: 'rest_rmssd',
  trendMetric: 'rest_rmssd',
};

// ---------------------------------------------------------------- 趋势 / 波形控件
// 全部用分段按钮（src/segmented.ts），**禁止 <select>**：指标/窗口必须一直可见、一下点中。
const TREND_WINDOWS = [7, 30, 90, 365] as const;
const TREND_METRIC_OPTIONS: { value: DailyMetric; label: string; title: string }[] = [
  { value: 'rest_rmssd', label: '静息 RMSSD', title: '静息 RMSSD（ms）· 过门 5 min 窗中位' },
  { value: 'rest_hr', label: '静息 HR', title: '静息 HR（bpm）· 过门 5 min 窗中位' },
  { value: 'rest_sdnn', label: '静息 SDNN', title: '静息 SDNN（ms）· 过门 5 min 窗中位' },
  { value: 'night_hr_clock', label: '夜间 HR', title: '夜间 HR（bpm）· 00–06 固定时钟窗' },
  { value: 'dfa_a1', label: 'DFA α1', title: 'DFA α1 · 日级 pooled' },
  { value: 'rmssd', label: 'RMSSD', title: 'RMSSD（ms）· 日级 pooled' },
  { value: 'mean_hr', label: '平均 HR', title: '平均 HR（bpm）· 日级' },
];
let trendWinDays = 30;
let trendMetric: DailyMetric = 'rest_rmssd';
let trendFirstDay = '';
let trendLastDay = '';
let trendRange = '';
let trendRequest = 0;
let waveSec = 30;

async function ensureMultiday(): Promise<MultidayModule> {
  if (!multidayMod) multidayMod = await import('./multiday/main');
  return multidayMod;
}

function applyScaleDom(): void {
  document.body.dataset.scale = scale;
  for (const btn of document.querySelectorAll<HTMLButtonElement>('.tl-scale')) {
    const on = btn.dataset.scale === scale;
    btn.classList.toggle('active', on);
    btn.setAttribute('aria-selected', String(on));
  }
  const dayEl = document.getElementById('scale-day');
  const mdEl = document.getElementById('scale-multiday');
  if (dayEl) dayEl.hidden = !(scale === 'day' || scale === 'trend');
  if (mdEl) mdEl.hidden = !(scale === 'week' || scale === 'month');
}

/** URL 只记 `scale / date`（缩放、悬浮不进 URL）；`src` 等既有参数原样保留。 */
function writeScaleUrl(): void {
  const p = new URLSearchParams(location.search);
  p.delete('view'); // 旧深链参数（multiday 独立页用），在 index 上不再使用
  if (scale === 'day') p.delete('scale');
  else p.set('scale', scale);
  if (state.day) p.set('date', state.day);
  // 指标也进 URL：刷新/收藏后不会退回默认指标
  if (scale === 'week') {
    if (mdState.weekMetric === 'overview') p.delete('metric');
    else p.set('metric', mdState.weekMetric);
    p.delete('trend');
  } else if (scale === 'month') {
    p.set('metric', mdState.monthMetric);
    p.set('trend', mdState.trendMetric);
  } else {
    p.delete('metric');
    p.delete('trend');
  }
  const q = p.toString();
  history.replaceState(null, '', `${location.pathname}${q ? '?' + q : ''}${location.hash}`);
  syncTimelineHeader();
}

/** 时间轴右侧的常驻状态：数据截止 / 滞后 / 日表有效日。数字都来自 catalog 与 daily。 */
async function updateTimelineStatus(): Promise<void> {
  const el = document.getElementById('tl-status');
  if (!el) return;
  const recs = state.catalog?.records ?? [];
  let endMs = 0;
  for (const r of recs) {
    const t = r.t_end ? Date.parse(r.t_end) : NaN;
    if (Number.isFinite(t) && t > endMs) endMs = t;
  }
  const endTxt = endMs ? shLocal(endMs) : '—';
  const lagH = endMs ? Math.max(0, Math.round((Date.now() - endMs) / 3_600_000)) : null;
  const lagTxt = lagH == null ? '—' : lagH > 72 ? `${lagH} h（未同步）` : `${lagH} h`;
  let dailyTxt = '日表加载中…';
  try {
    const daily = await loadDaily();
    const valid = daily.filter((d) => d.valid).length;
    const dailyLast = daily[daily.length - 1]?.day ?? '—';
    // 日表现在跟记录同步（浏览器入库后 wasm 重算并 upsert D1）。仍把「日表到哪一天」
    // 写出来：若某次入库漏写 daily，这里能立刻看到「日表滞后」。
    const recLast = endMs ? shLocal(endMs).slice(0, 10) : '—';
    const stale = recLast !== '—' && dailyLast !== '—' && recLast > dailyLast ? ' · 日表滞后' : '';
    dailyTxt = `日表 ${daily.length} 天（至 ${dailyLast}）· 有效 ${valid}${stale}`;
  } catch {
    dailyTxt = '日表不可用';
  }
  el.textContent = `数据截止 ${endTxt} · 滞后 ${lagTxt} · ${dailyTxt}`;
}

async function setScale(next: Scale): Promise<void> {
  if (next === scale) {
    applyScaleDom();
    return;
  }
  const prev = scale;
  const seq = ++scaleSeq;
  if (prev === 'day') dayPanHandle?.stop();
  scale = next;
  applyScaleDom();
  writeScaleUrl();

  if (next === 'day' || next === 'trend') {
    multidayMod?.setMultidayVisible(false);
    if (next === 'trend') {
      await renderTrend();
    } else if (state.day) {
      calMonth = state.day.slice(0, 7);
      await applyDay(state.day);
    }
    if (seq !== scaleSeq) return;
    // Same chart elements; resize only visible ones after the new layout is in place.
    requestAnimationFrame(() => resizeAllCharts());
    void updateTimelineStatus();
    return;
  }

  try {
    const mod = await ensureMultiday();
    if (seq !== scaleSeq) return;
    const mdEl = document.getElementById('scale-multiday')!;
    mdEl.classList.add('md-embedded');
    await mod.openMultiday({
      root: mdEl,
      view: next,
      date: state.day || undefined,
      metric: next === 'week' ? mdState.weekMetric : mdState.monthMetric,
      trend: mdState.trendMetric,
      embedded: true,
      onStateChange: (s) => {
        // 过期请求：用户已经切回日/趋势，或又切了别的尺度 → 不把 URL/尺度翻回去
        if (seq !== scaleSeq) return;
        if (s.view !== scale) {
          scale = s.view;
          applyScaleDom();
        }
        if (s.date) state.day = s.date;
        mdState.weekMetric = s.weekMetric;
        mdState.monthMetric = s.monthMetric;
        mdState.trendMetric = s.trendMetric;
        writeScaleUrl();
        void updateTimelineStatus();
      },
      onDayClick: (day) => {
        state.day = day;
        void setScale('day');
      },
    });
    if (seq !== scaleSeq) {
      mod.setMultidayVisible(false);
      return;
    }
    mod.setMultidayVisible(true);
  } catch (e) {
    if (seq !== scaleSeq) return;
    scale = prev;
    applyScaleDom();
    showFatal(e);
  }
  void updateTimelineStatus();
}

function shiftIsoDate(day: string, offset: number): string {
  return shDayStr(shDayStartOf(day) + offset * DAY_MS);
}

function syncTimelineHeader(): void {
  const titles: Record<Scale, string> = { day: '日记录', week: '周概览', month: '月概览', trend: '长期记录' };
  $('#tl-context').textContent = titles[scale];
  const d = state.day;
  const first = state.days.find((item) => item.has)?.day;
  const last = state.days.slice().reverse().find((item) => item.has)?.day;
  const period = scale === 'week' || scale === 'month';
  let range = d || '暂无记录';
  if (d && scale === 'day') range = `${d}　${weekdayCn(d)}`;
  if (d && scale === 'week') {
    const monday = shiftIsoDate(d, -((new Date(d + 'T00:00:00Z').getUTCDay() + 6) % 7));
    range = `${monday} — ${shiftIsoDate(monday, 6).slice(5)}`;
  }
  if (d && scale === 'month') range = `${d.slice(0, 4)} 年 ${Number(d.slice(5, 7))} 月`;
  if (scale === 'trend') range = trendRange || '长期趋势';
  $('#tl-range').textContent = range;
  $<HTMLButtonElement>('#tl-prev').disabled = period ? !d : scale === 'trend' ? !trendFirstDay || d <= trendFirstDay : !first || d <= first;
  $<HTMLButtonElement>('#tl-next').disabled = period ? !d : scale === 'trend' ? !trendLastDay || d >= trendLastDay : !last || d >= last;
  $<HTMLButtonElement>('#tl-latest').disabled = scale === 'trend' ? !trendLastDay : !last;
}

function navigateTimeline(direction: -1 | 0 | 1): void {
  if (scale === 'week' || scale === 'month') {
    document.getElementById(direction < 0 ? 'period-prev' : direction > 0 ? 'period-next' : 'period-latest')?.click();
    return;
  }
  const first = state.days.find((item) => item.has)?.day;
  const last = state.days.slice().reverse().find((item) => item.has)?.day;
  const min = scale === 'trend' ? trendFirstDay : first;
  const max = scale === 'trend' ? trendLastDay : last;
  if (!min || !max || !state.day) return;
  const target = direction === 0 ? max : shiftIsoDate(state.day, direction * (scale === 'trend' ? trendWinDays : 1));
  const day = target < min ? min : target > max ? max : target;
  if (scale === 'trend') {
    state.day = day;
    writeScaleUrl();
    void renderTrend();
  } else {
    calMonth = day.slice(0, 7);
    void applyDay(day);
  }
}

function wireTimeline(): void {
  for (const btn of document.querySelectorAll<HTMLButtonElement>('.tl-scale')) {
    btn.addEventListener('click', () => void setScale(btn.dataset.scale as Scale));
  }
  $('#tl-prev').addEventListener('click', () => navigateTimeline(-1));
  $('#tl-next').addEventListener('click', () => navigateTimeline(1));
  $('#tl-latest').addEventListener('click', () => navigateTimeline(0));
  applyScaleDom();
  syncTimelineHeader();
}


function fmtNum(v: number | null | undefined, nd = 1): string {
  if (v == null || !Number.isFinite(v)) return '—';
  return v.toFixed(nd);
}

function num(v: unknown): number | null {
  const n = typeof v === 'number' ? v : Number(v);
  return v == null || !Number.isFinite(n) ? null : n;
}

// ---------------------------------------------------------------- ECGL0 波形
//
// L0（signal 层）已经不是 parquet，而是自研 ECGL0 容器。所以波形不走 DuckDB：
//   `fetch(/f/<key>)` 整块拿字节 → `decodeL0HeaderJson` 读头 → `decodeL0Window` 只解目标窗口。
// 一条 24 h 记录约 7.3 MB，几十秒的窗口也一样要整块拉 —— 所以按 rid 缓存字节，
// 切窗口/切记录时不要重复下载（这是"窗口解码"能比 SQL 快的前提）。

interface L0Cached {
  bytes: Uint8Array;
  hdr: L0Header;
  /**
   * valid 位图（整条记录，`1` = 有效；容器没带位图时为空数组 = 全部有效）。
   *
   * **必须缓存**：`decodeL0Valid` 解的是整条记录的位图，24 h 记录是 1075 万个元素。
   * 原来放在 `l0Window()` 里每次取窗口都解一遍 —— 拖一次时间轴就白解 10 MB，
   * 线上还要叠加 7 MB 的 ECGL0 下载，体感就是"卡一下"。
   */
  vmap?: Uint8Array;
}

/** 每条记录的 ECGL0 字节缓存（含 header / valid 位图）。换记录才重拉。 */
const l0Cache = new Map<string, L0Cached>();

async function l0For(rec: RecordRow, mod: EcgL0Module): Promise<L0Cached> {
  const hit = l0Cache.get(rec.record_id);
  if (hit) return hit;
  const ref = filesOf(rec, 'signal')[0];
  if (!ref) throw new Error(`${rec.record_id} 的 signal（ECGL0）对象不在 catalog 里`);
  // 带上版本串：同一条记录重传覆盖后内容会变，没有 `?v=` 的话浏览器会继续给旧字节。
  const bytes = await fetchObjectBytes(ref.key, ref.etag ?? ref.version);
  const hdr = JSON.parse(mod.decodeL0HeaderJson(bytes)) as L0Header;
  const got: L0Cached = { bytes, hdr };
  l0Cache.set(rec.record_id, got);
  return got;
}

/** wasm 模块（懒加载；看板只在第一次读波形时才需要它）。 */
let l0Mod: EcgL0Module | null = null;
async function l0Module(): Promise<EcgL0Module> {
  if (l0Mod) return l0Mod;
  const loaded = await loadEcgModule();
  if (!loaded.module) throw new Error(`wasm 未就绪（${loaded.error}），无法解码 ECGL0`);
  l0Mod = loaded.module;
  return l0Mod;
}

/**
 * 从 ECGL0 里取出 `[centerMs - sec/2, centerMs + sec/2)` 这一段。
 *
 * 时间→样本下标是**纯换算**（ECGL0 头里带 `t0UnixMs` 与 `fsHz`，网格严格等间隔，
 * 这一点由 `l0::check_regular_ts` 在编码时保证），不做插值也不查表。
 * 窗口越界按记录范围夹取 —— 比抛错更有用（用户把中心时刻拖到边缘时还能看到东西）。
 */
function l0Window(
  mod: EcgL0Module,
  l0: L0Cached,
  centerMs: number,
  sec: number,
): { t: number[]; adc: number[]; valid: boolean[]; start: number } {
  const { bytes, hdr } = l0;
  const stepMs = 1000 / hdr.fsHz;
  const wantLen = Math.round(sec * hdr.fsHz);
  let start = Math.round((centerMs - (sec * 1000) / 2 - hdr.t0UnixMs) / stepMs);
  start = Math.max(0, Math.min(start, Math.max(0, hdr.nSamples - 1)));
  const len = Math.min(wantLen, hdr.nSamples - start);
  if (len <= 0) throw new Error('该窗口没有样本（超出记录范围？）');
  const adcArr = mod.decodeL0Window(bytes, start, len);
  // valid 位图是全记录的：只在第一次用到时解一次并挂在缓存上（见 L0Cached.vmap）。
  if (!l0.vmap) l0.vmap = mod.decodeL0Valid(bytes);
  const vmap = l0.vmap;
  const t: number[] = [];
  const adc: number[] = [];
  const valid: boolean[] = [];
  for (let i = 0; i < adcArr.length; i++) {
    const idx = start + i;
    t.push(hdr.t0UnixMs + idx * stepMs);
    adc.push(adcArr[i]!);
    valid.push(vmap.length ? vmap[idx] === 1 : true);
  }
  return { t, adc, valid, start };
}

// ---------------------------------------------------------------- 链路自检

interface ProbeResult {
  duckVersion: string;
  mode: string;
  objects: { key: string; rows: number; columns: string[]; ms: number; url: string }[];
  window: { sqlMs: number; rows: number; t0: string; t1: string; start: number } | null;
  /** signal 层（ECGL0）的容器指标；没有 signal 对象时为 undefined */
  ecgl0?: { bytes: number; bytesPerSample: number; nInvalid: number; hasValidBitmap: boolean };
  ok: boolean;
  errors: string[];
}

declare global {
  interface Window {
    __probe?: ProbeResult;
    /** 控制台里重跑链路自检：`await __recheck()`（相当于原来的「重新自检」按钮） */
    __recheck?: () => Promise<boolean>;
    /** 图表用到的数据点数量，浏览器验证时直接读这个 */
    __charts?: Record<string, unknown>;
  }
}

async function runProbe(): Promise<boolean> {
  console.log('%c[自检] 完整诊断：DuckDB + 小 parquet + ECGL0 头 + 30 s 窗口', 'color:#17A2A2');
  const t0 = performance.now();
  const result: ProbeResult = {
    duckVersion: '',
    mode: sourceMode(),
    objects: [],
    window: null,
    ok: false,
    errors: [],
  };
  try {
    const { version } = await initDuck();
    result.duckVersion = version;

    const cat = await loadCatalog({ refresh: true });
    state.catalog = cat;
    if (!cat.records.length) throw new Error('catalog 里没有记录');
    result.mode = sourceMode();
    setBadge(
      sourceMode() === 'api' ? '线上 · D1 + R2(/f)' : '本地 devdata（无 Worker）',
      sourceMode() === 'api' ? 'ok' : 'warn',
    );

    // 自检只是抽样证明链路通：挑一条有 hr_1min 的记录和 daily 各读一次。
    // 这只是**自检取样**，不是"当前记录"——看板本身不按记录浏览。
    const rec = cat.records.find((r) => filesOf(r, 'metrics', 'hr_1min').length) ?? cat.records[0]!;

    // parquet 层：用 DuckDB 读（hr_1min 与跨记录 daily）
    const targets: { files: FileRef[] }[] = [
      { files: filesOf(rec, 'metrics', 'hr_1min') },
      { files: await dailyFiles() },
    ];
    for (const t of targets) {
      if (!t.files.length) {
        result.errors.push('catalog 里缺某层对象（见记录清单的「文件」列）');
        continue;
      }
      const f = t.files[0]!;
      result.objects.push(
        await probeObject({ key: f.key, url: fileUrl(f.key, f.etag ?? f.version), bytes: f.bytes ?? null }),
      );
    }

    // signal 层：ECGL0 容器，不走 DuckDB。这里报头里的 nSamples / 字节数 / B/点，
    // 与 parquet 时代"signal N 行"是同一个意思（但来源是容器头，不是 count(*)）。
    const sigFiles = filesOf(rec, 'signal');
    if (sigFiles.length) {
      const sig = sigFiles[0]!;
      const ts = performance.now();
      const mod = await l0Module();
      const { bytes, hdr } = await l0For(rec, mod);
      result.objects.push({
        key: sig.key,
        url: fileUrl(sig.key, sig.etag ?? sig.version),
        rows: hdr.nSamples,
        columns: [`ECGL0 v${hdr.version}`, `fs=${hdr.fsHz}Hz`, `blocks=${hdr.nBlocks}`],
        ms: Math.round(performance.now() - ts),
      });
      result.ecgl0 = {
        bytes: bytes.length,
        bytesPerSample: Number(hdr.bytesPerSample.toFixed(4)),
        nInvalid: hdr.nInvalid,
        hasValidBitmap: hdr.hasValidBitmap,
      };
    }

    // 真正的证据：从 1000 万点的 L0 里只解 30 s（窗口随机访问，不是全量解码）
    if (sigFiles.length) {
      const center = Date.parse(rec.t0) + 3600_000;
      const tw = performance.now();
      const mod = await l0Module();
      const { t, adc, start } = l0Window(mod, await l0For(rec, mod), center, 30);
      const stepMs = 30_000 / Math.max(1, adc.length);
      result.window = {
        sqlMs: Math.round(performance.now() - tw),
        rows: adc.length,
        t0: new Date(t[0] ?? center).toISOString(),
        t1: new Date((t[t.length - 1] ?? center) + stepMs).toISOString(),
        start,
      };
    }
    result.ok = result.objects.length > 0;
  } catch (e) {
    result.errors.push(String(e));
    setBadge('链路异常', 'err');
    console.error('[probe]', e);
  }
  window.__probe = result;
  logProbe(result, Math.round(performance.now() - t0));
  return result.ok;
}

/**
 * 控制台里的链路诊断（原来的「重新自检」按钮）。**不在启动时跑** —— 见 boot() 注释。
 * 它会产生额外流量（读 ECGL0 整条记录），所以只在怀疑出问题时手动调用。
 */
window.__recheck = runProbe;

/**
 * 自检结果只写控制台（F12）。页面上原来那张「链路自检」卡已经删掉 —— 顶部那块地方
 * 留给数据本身，不留给"duckdb 版本 / 毫秒数 / 对象 key"。
 * 想再核对（比如第一次没开控制台）：F12 里看 `[自检]`、`window.__probe`，或 `await __recheck()`。
 */
function logProbe(r: ProbeResult, totalMs: number): void {
  const head =
    `${r.ok ? '✔ 链路通了' : '✘ 链路未打通'} · duckdb ${r.duckVersion || '?'}` +
    ` · 数据源 ${r.mode} · ${totalMs} ms`;
  if (r.ok) console.log(`%c[自检] ${head}`, 'color:#17A2A2;font-weight:600');
  else console.error(`[自检] ${head}`);

  for (const o of r.objects) {
    const isL0 = o.columns[0]?.startsWith('ECGL0') === true;
    console.log(
      `[自检] ✔ ${o.key} → ${o.rows.toLocaleString()} ${isL0 ? '样本' : '行'}` +
        ` · ${o.columns.length} ${isL0 ? '项头字段' : '列'} · ${o.ms} ms`,
    );
  }
  if (r.ecgl0) {
    console.log(
      `[自检] ✔ ECGL0 容器 → ${(r.ecgl0.bytes / 1048576).toFixed(2)} MB` +
        ` · ${r.ecgl0.bytesPerSample} B/点 · 无效 ${r.ecgl0.nInvalid.toLocaleString()}` +
        ` · valid 位图 ${r.ecgl0.hasValidBitmap ? '有' : '无'}`,
    );
  }
  if (r.window) {
    console.log(
      `[自检] ✔ 30 s 窗口解码（ECGL0 随机访问）→ ${r.window.rows} 点` +
        ` · ${r.window.sqlMs} ms · 起点 #${r.window.start.toLocaleString()}` +
        ` · ${r.window.t0.slice(11, 19)}–${r.window.t1.slice(11, 19)}Z`,
    );
  }
  for (const e of r.errors) console.error('[自检] ✘', e);
  console.log('[自检] 完整结果：window.__probe');
}

/** 按 record_id 取记录。注意不能像原来那样用 `currentRecord()`，
 *  否则 `loadHr(otherRid)` 会去读"当前记录"的文件 —— 是对的 rid、错的文件。 */
function recById(rid: string): RecordRow | undefined {
  return state.catalog?.records.find((r) => r.record_id === rid);
}

/** 覆盖某个时刻的记录（可能没有：记录之间有空档）。 */
function recordAt(ms: number): RecordRow | undefined {
  return (state.catalog?.records ?? []).find((r) => {
    const t0 = Date.parse(r.t0);
    const t1 = Date.parse(r.t_end);
    return ms >= t0 && ms <= t1;
  });
}

/** 按 t 排序并去掉重复时刻（相邻记录重叠时同一分钟可能出现两次）。 */
function mergeByT<T extends { t: number }>(rows: T[]): T[] {
  rows.sort((a, b) => a.t - b.t);
  const out: T[] = [];
  for (const r of rows) {
    if (out.length && out[out.length - 1]!.t === r.t) continue;
    out.push(r);
  }
  return out;
}

// ---------------------------------------------------------------- 数据装载

// Narrow parquet layers are small and shared with the night card; cache by record.
const cachedHr = boundedCache<HrRow[]>(24);
const cachedHrv = boundedCache<HrvRow[]>(24);
const cachedHourly = boundedCache<HourlyRow[]>(24);

function loadHr(rid: string): Promise<HrRow[]> {
  return cachedHr(rid, () => queryHr(rid));
}

async function queryHr(rid: string): Promise<HrRow[]> {
  const rec = recById(rid);
  if (!rec) throw new Error(`catalog 里没有 ${rid}`);
  const files = filesOf(rec, 'metrics', 'hr_1min');
  if (!files.length) throw new Error(`${rid} 没有 hr_1min 对象`);
  const scan = await parquetScan(refsOf(files), { hive: false });
  const base = `CAST(epoch_ms(ts) AS DOUBLE) AS t,
            CAST(mean_hr AS DOUBLE) AS mean_hr,
            CAST(min_hr  AS DOUBLE) AS min_hr,
            CAST(max_hr  AS DOUBLE) AS max_hr`;
  // `hr_p05` / `hr_p95`（分钟内 5%/95% 分位）是**新列**，旧 parquet 没有。
  // DuckDB 缺列是在**查询阶段**就抛 Binder Error 的，所以 try/catch 必须包住
  // `query()` 本身（只包后面的行映射没用）。缺列 → 走旧 SELECT，p05/p95 留 null，
  // 图上的波动带回退 min_hr/max_hr（见 charts/dayPanels.ts），tooltip 不显示范围。
  let rows: Awaited<ReturnType<typeof query>> | null = null;
  try {
    rows = await query(
      `SELECT ${base},
            CAST(hr_p05 AS DOUBLE) AS p05,
            CAST(hr_p95 AS DOUBLE) AS p95
     FROM ${scan} ORDER BY ts`,
    );
  } catch {
    rows = null;
  }
  if (rows === null) rows = await query(`SELECT ${base} FROM ${scan} ORDER BY ts`);
  const out = rows.map((r) => ({
    t: num(r['t']) ?? 0,
    mean_hr: num(r['mean_hr']),
    min_hr: num(r['min_hr']),
    max_hr: num(r['max_hr']),
    p05: num(r['p05']),
    p95: num(r['p95']),
    record_id: rid,
  }));
  return out;
}

function loadHrv(rid: string): Promise<HrvRow[]> {
  return cachedHrv(rid, () => queryHrv(rid));
}

async function queryHrv(rid: string): Promise<HrvRow[]> {
  const rec = recById(rid);
  if (!rec) throw new Error(`catalog 里没有 ${rid}`);
  const files = filesOf(rec, 'metrics', 'hrv_5min');
  if (!files.length) throw new Error(`${rid} 没有 hrv_5min 对象`);
  const scan = await parquetScan(refsOf(files), { hive: false });
  const rows = await query(
    `SELECT CAST(epoch_ms(ts) AS DOUBLE) AS t,
            CAST(n_nn AS BIGINT) AS n_nn,
            CAST(mean_hr AS DOUBLE) AS mean_hr,
            CAST(sdnn AS DOUBLE) AS sdnn,
            CAST(rmssd AS DOUBLE) AS rmssd,
            CAST(dfa_a1 AS DOUBLE) AS dfa_a1,
            CAST(dc_ms AS DOUBLE) AS dc_ms,
            CAST(ac_ms AS DOUBLE) AS ac_ms,
            CAST(usable AS BOOLEAN) AS usable
     FROM ${scan} ORDER BY ts`,
  );
  const out = rows.map((r) => ({
    t: num(r['t']) ?? 0,
    n_nn: num(r['n_nn']),
    mean_hr: num(r['mean_hr']),
    sdnn: num(r['sdnn']),
    rmssd: num(r['rmssd']),
    dfa_a1: num(r['dfa_a1']),
    dc_ms: num(r['dc_ms']),
    ac_ms: num(r['ac_ms']),
    usable: r['usable'] === true,
    record_id: rid,
  }));
  return out;
}

async function loadDaily(): Promise<DailyRow[]> {
  if (state.dailyRows) return state.dailyRows;
  // 线上主路径：daily 已从 R2 单 Parquet 迁到 D1 表 `daily`（行级、可更新、无 immutable 缓存）
  if (sourceMode() === 'api') {
    try {
      const out = await loadDailyFromApi();
      if (out.length) {
        state.dailyRows = out;
        return out;
      }
      console.warn('[daily] /api/daily 返回 0 行，回退 R2 daily.parquet（旧部署兼容）');
    } catch (e) {
      console.warn('[daily] /api/daily 不可用，回退 R2 daily.parquet（旧部署兼容）', e);
    }
  }
  const files = await dailyFiles();
  if (!files.length) throw new Error('catalog 里没有 daily 对象（且 /api/daily 不可用）');
  const scan = await parquetScan(refsOf(files), { hive: false });
  const rows = await query(
    `SELECT CAST(epoch_ms(day_ts) AS DOUBLE) AS t,
            CAST(coverage_min AS DOUBLE) AS coverage_min,
            CAST(coverage_pct AS DOUBLE) AS coverage_pct,
            CAST(mean_hr AS DOUBLE) AS mean_hr,
            CAST(night_hr_clock AS DOUBLE) AS night_hr_clock,
            CAST(rest_hr AS DOUBLE) AS rest_hr,
            CAST(rest_hr_gate AS DOUBLE) AS rest_hr_gate,
            CAST(rmssd AS DOUBLE) AS rmssd,
            CAST(sdnn AS DOUBLE) AS sdnn,
            CAST(dfa_a1 AS DOUBLE) AS dfa_a1,
            CAST(rest_rmssd AS DOUBLE) AS rest_rmssd,
            CAST(rest_sdnn AS DOUBLE) AS rest_sdnn,
            CAST(rsp_bpm_median AS DOUBLE) AS rsp_bpm_median
     FROM ${scan} ORDER BY day_ts`,
  );
  const out: DailyRow[] = rows.map((r) => {
    const t = num(r['t']) ?? 0;
    const covMin = num(r['coverage_min']);
    return {
      t,
      day: shDayStr(t),
      coverage_h: covMin == null ? null : covMin / 60,
      coverage_pct: num(r['coverage_pct']),
      // 有效日口径：当日覆盖 >= 12 h（dashboard_st.py: COVER_HOURS_MIN）
      valid: (covMin ?? 0) >= 12 * 60,
      mean_hr: num(r['mean_hr']),
      night_hr_clock: num(r['night_hr_clock']),
      rest_hr: num(r['rest_hr']),
      rest_hr_gate: num(r['rest_hr_gate']),
      rmssd: num(r['rmssd']),
      sdnn: num(r['sdnn']),
      dfa_a1: num(r['dfa_a1']),
      rest_rmssd: num(r['rest_rmssd']),
      rest_sdnn: num(r['rest_sdnn']),
      rsp_bpm_median: num(r['rsp_bpm_median']),
    };
  });
  state.dailyRows = out;
  return out;
}

/** `/api/daily`（D1）→ 看板用的 DailyRow。列名与 D1 daily 表一致。 */
async function loadDailyFromApi(): Promise<DailyRow[]> {
  const rows = await fetchDailyRows();
  return rows
    .map((r) => {
      const day = String(r['day'] ?? '');
      if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return null;
      const t = shDayStartOf(day);
      const covMin = num(r['coverage_min']);
      return {
        t,
        day,
        coverage_h: covMin == null ? null : covMin / 60,
        coverage_pct: num(r['coverage_pct']),
        valid: (covMin ?? 0) >= 12 * 60,
        mean_hr: num(r['mean_hr']),
        night_hr_clock: num(r['night_hr_clock']),
        rest_hr: num(r['rest_hr']),
        rest_hr_gate: num(r['rest_hr_gate']),
        rmssd: num(r['rmssd']),
        sdnn: num(r['sdnn']),
        dfa_a1: num(r['dfa_a1']),
        rest_rmssd: num(r['rest_rmssd']),
        rest_sdnn: num(r['rest_sdnn']),
        rsp_bpm_median: num(r['rsp_bpm_median']),
      } satisfies DailyRow;
    })
    .filter((d): d is DailyRow => d != null);
}

/** 自适应静息门：L2 daily 里算好的门（个人 P25+12），没有就退回固定 100 */
async function gateFor(day: string): Promise<number> {
  try {
    const daily = await loadDaily();
    const hit = daily.find((d) => d.day === day);
    if (hit?.rest_hr_gate != null && Number.isFinite(hit.rest_hr_gate)) return hit.rest_hr_gate;
    // 历史行可能没有 rest_hr_gate（旧公式版本 / 早期导入）。**门是全库一次定的**
    // （daily 用全量 1 min HR 算一个 rest_hr_gate），所以取最近一个非空值，别退回固定 100。
    for (let i = daily.length - 1; i >= 0; i--) {
      const g = daily[i]!.rest_hr_gate;
      if (g != null && Number.isFinite(g)) return g;
    }
  } catch {
    /* daily 缺失不是致命错误 */
  }
  return HR_GATE;
}

function loadHourly(rid: string): Promise<HourlyRow[]> {
  return cachedHourly(rid, () => queryHourly(rid));
}

async function queryHourly(rid: string): Promise<HourlyRow[]> {
  const rec = recById(rid);
  if (!rec) throw new Error(`catalog 里没有 ${rid}`);
  const files = filesOf(rec, 'metrics', 'hourly');
  if (!files.length) return [];
  const scan = await parquetScan(refsOf(files), { hive: false });
  const rows = await query(
    `SELECT CAST(epoch_ms(hour_ts) AS DOUBLE) AS t,
            CAST(mean_hr AS DOUBLE) AS mean_hr,
            CAST(min_hr AS DOUBLE) AS min_hr,
            CAST(max_hr AS DOUBLE) AS max_hr,
            CAST(rsp_bpm AS DOUBLE) AS rsp_bpm,
            CAST(n_beats AS DOUBLE) AS n_beats,
            CAST(pvc_like_count AS DOUBLE) AS pvc_like_count,
            CAST(pac_like_count AS DOUBLE) AS pac_like_count,
            CAST(couplets AS DOUBLE) AS couplets,
            CAST(triplets AS DOUBLE) AS triplets,
            CAST(bigeminy_runs AS DOUBLE) AS bigeminy_runs,
            CAST(nsvt AS DOUBLE) AS nsvt
     FROM ${scan} ORDER BY hour_ts`,
  );
  const out = rows.map((r) => ({
    t: num(r['t']) ?? 0,
    mean_hr: num(r['mean_hr']),
    min_hr: num(r['min_hr']),
    max_hr: num(r['max_hr']),
    rsp_bpm: num(r['rsp_bpm']),
    n_beats: num(r['n_beats']),
    pvc_like_count: num(r['pvc_like_count']),
    pac_like_count: num(r['pac_like_count']),
    couplets: num(r['couplets']),
    triplets: num(r['triplets']),
    bigeminy_runs: num(r['bigeminy_runs']),
    nsvt: num(r['nsvt']),
    record_id: rid,
  }));
  return out;
}

// ------------------------------------------------- 按「天」取数（跨记录拼接）

/**
 * 某一天的全部数据 = 所有覆盖这天的记录的指标行拼起来。
 *
 * 这是"看板以日期为索引、不在界面上暴露记录"的关键：一条记录常常只覆盖某天的
 * 一部分（比如 23:06 才开始），相邻两天各属不同记录，人看的是"这一天"，
 * 所以必须把当天所有记录的行按时间合并，而不是先选记录再看它的某一天。
 */
async function loadMetricWindow<T extends { t: number }>(
  w: TimeWindow,
  load: (rid: string) => Promise<T[]>,
  layer: string,
  optional = false,
): Promise<T[]> {
  const recs = recordsCoveringWindow(w).filter((r) => filesOf(r, 'metrics', layer).length > 0);
  const settled = await Promise.allSettled(recs.map((r) => load(r.record_id)));
  const failed = settled.find((r) => r.status === 'rejected');
  if (failed && !optional) throw failed.reason;
  return mergeByT(settled.flatMap((r) => r.status === 'fulfilled' ? r.value : [])
    .filter((r) => r.t >= w.startValue && r.t < w.endValue));
}

// ------------------------------------------------- HR 细粒度（events / RR，按需加载）

/**
 * 某一天的**每一拍**（跨记录合并）。
 *
 * 只在五联图放大到 < 1 h 时才拉（一条记录 events 约 1.9 MB），因为 1 min 表已经是
 * 更差的聚合了。RR 本身是逐拍真实测量，所以从它算出的瞬时 HR / 10 s 桶都是"测出来的"。
 */
const EVENT_CHUNK_MS = 15 * 60_000;
const cachedEvents = boundedCache<BeatRow[]>(32);

async function queryEventChunk(startValue: number): Promise<BeatRow[]> {
  const endValue = startValue + EVENT_CHUNK_MS;
  const a = new Date(startValue).toISOString();
  const b = new Date(endValue).toISOString();
  const lists = await Promise.all(recordsCoveringWindow({ startValue, endValue }).map(async (rec) => {
    const files = filesOf(rec, 'events');
    if (!files.length) return [];
    const scan = await parquetScan(refsOf(files), { hive: false });
    const rows = await query(
      `SELECT CAST(epoch_ms(r_peak_ts) AS DOUBLE) AS t, CAST(rr_ms AS DOUBLE) AS rr
       FROM ${scan}
       WHERE r_peak_ts >= TIMESTAMPTZ '${a}' AND r_peak_ts < TIMESTAMPTZ '${b}'
       ORDER BY r_peak_ts`,
    );
    return rows.flatMap((r) => {
      const t = num(r['t']);
      return t == null ? [] : [{ t, rr: num(r['rr']) }];
    });
  }));
  return mergeByT(lists.flat());
}

async function loadEventsWindow(w: TimeWindow): Promise<BeatRow[]> {
  const requests: Promise<BeatRow[]>[] = [];
  // Round outward, also retaining neighbor chunks for whole 10-second buckets at the edges.
  for (let t = Math.floor((w.startValue - 10_000) / EVENT_CHUNK_MS) * EVENT_CHUNK_MS;
    t < w.endValue + 10_000; t += EVENT_CHUNK_MS) {
    requests.push(cachedEvents(String(t), () => queryEventChunk(t)));
  }
  return (await Promise.all(requests)).flat();
}

let dayWindow: TimeWindow | null = null;
let dayAxis: TimeWindow | null = null;
let dayRebuildTimer = 0;
let dayRequest = 0;
let dayDragOrigin: TimeWindow | null = null;
let dayChart: ReturnType<typeof mountChart> | null = null;
let dayPanHandle: PanHandle | null = null;
let dayInput: DayPanelInput | null = null;
let dayApplySeq = 0;
let nightRequest = 0;

// ---------------------------------------------------------------- 五联图：可见窗口与轴缓冲区分离

function dayBounds(): TimeWindow | null {
  const first = state.days.find((d) => d.has);
  const last = state.days.slice().reverse().find((d) => d.has);
  if (!first || !last) return null;
  return { startValue: shDayStartOf(first.day), endValue: shDayStartOf(last.day) + DAY_MS };
}

function setDayRangeText(w: TimeWindow): void {
  const format = (ms: number) => {
    const sec = Math.floor((ms % 60_000) / 1000);
    return shLocal(ms) + (sec ? `:${String(sec).padStart(2, '0')}` : '');
  };
  const range = `${format(w.startValue)} → ${format(w.endValue)} UTC+8`;
  const label = document.getElementById('day-visible-range');
  if (label) label.textContent = range;
  else $('#chart-day').dataset.visibleRange = range;
}

function setDayHint(text: string): void {
  const range = $('#chart-day').dataset.visibleRange;
  const bounds = dayBounds();
  const notes = [];
  if (dayWindow && bounds) {
    if (dayWindow.endValue - dayWindow.startValue === DAY_MS) notes.push('24 小时总览');
    if (dayWindow.startValue === bounds.startValue) notes.push('已到最早日期');
    if (dayWindow.endValue === bounds.endValue) notes.push('已到最新日期');
  }
  $('#day-card .hint').textContent = [range, text, ...notes]
    .filter(Boolean).join(' · ');
}

/** A missing range still keeps a pannable five-panel chart and its time axis. */
function paintDay(input: DayPanelInput): void {
  const el = $('#chart-day');
  dayInput = input;
  dayAxis = { startValue: input.t0, endValue: input.t1 };
  const first = !dayChart;
  dayChart = mountChart(el, chartDayPanels(input));
  if (first) bindDayInteractions(dayChart, el);
}

let dayRenderJob: Promise<void> | null = null;

async function renderDay(): Promise<void> {
  // Keep at most one running and one latest pending query batch. A slow old query
  // never paints over a newer jump/zoom, nor queues all intermediate drag frames.
  const seq = ++dayRequest;
  if (dayRenderJob) await dayRenderJob;
  if (seq !== dayRequest) return;
  const job = queryAndPaintDay(seq);
  dayRenderJob = job;
  await job;
  if (dayRenderJob === job) dayRenderJob = null;
}

async function queryAndPaintDay(seq: number): Promise<void> {
  const w = dayWindow;
  const bounds = dayBounds();
  if (!w || !bounds || !state.day) return;
  const axis = axisWindow(w, bounds);
  const t0 = axis.startValue;
  const t1 = axis.endValue;
  const day = state.day;
  // Sidecar starts immediately but is deliberately outside the ECG Promise.all.
  const workoutsJob = loadWorkouts(t0 / 1000, t1 / 1000);
  hideWorkoutTooltip();
  // Retain already loaded annotations through both the metric refresh and the
  // sidecar request. Their original timestamps move/clip with the current axis.
  // A completed request (including an empty result) replaces them below.
  const retainedWorkouts = dayInput?.workouts;
  const spanMs = w.endValue - w.startValue;
  const mode = pickHrMode(spanMs);
  const sleepJobs: Promise<SleepNight | null>[] = [];
  for (let t = shDayStartOf(shDayStr(t0)); t < t1 + DAY_MS; t += DAY_MS) {
    sleepJobs.push(nightSleepOf(shDayStr(t)));
  }
  try {
    const [hr, hrv, gate, nights] = await Promise.all([
      loadMetricWindow(axis, loadHr, 'hr_1min'),
      loadMetricWindow(axis, loadHrv, 'hrv_5min'),
      gateFor(day),
      Promise.all(sleepJobs),
    ]);
    if (seq !== dayRequest) return;
    let hrDetail: DayPanelInput['hrDetail'];
    if (mode !== 'min1') {
      const beats = await loadEventsWindow(w).catch((e: unknown) => {
        console.warn('[day] 逐拍读取失败，回退 1 min', e);
        return [] as BeatRow[];
      });
      if (seq !== dayRequest) return;
      if (beats.some((b) => b.t >= w.startValue && b.t < w.endValue)) {
        hrDetail = mode === 'sec10' ? { mode, ...bucket10s(beats) } : { mode, line: beatHrSeries(beats) };
      }
    }
    const input: DayPanelInput = {
      t0, t1, hr, hrv, gate, minNn: MIN_NN, bouts: highHrBouts(hr), hrDetail,
      sleeps: nights.filter((n): n is SleepNight => n != null), zoom: w, workouts: retainedWorkouts,
    };
      paintDay(input);
      const dayA = shDayStartOf(day);
      const dayB = dayA + DAY_MS;
      const dayWorkouts = (retainedWorkouts ?? []).filter((wk) => wk.endTs * 1000 > dayA && wk.startTs * 1000 < dayB);
      const gatedDay = hrv.filter((r) => r.t >= dayA && r.t < dayB && !!r.usable && (r.mean_hr ?? Infinity) <= gate && (r.n_nn ?? 0) >= MIN_NN);
      const hrDayVals = hr.filter((r) => r.t >= dayA && r.t < dayB && r.mean_hr != null).map((r) => r.mean_hr!);
      dayHero.gate = gate;
      dayHero.dayHrMed = median(gatedDay.map((r) => r.mean_hr).filter((v): v is number => v != null)) ?? median(hrDayVals);
      dayHero.dayHrMin = hrDayVals.length ? Math.min(...hrDayVals) : null;
      dayHero.dayHrMax = hrDayVals.length ? Math.max(...hrDayVals) : null;
      dayHero.dayRmssdMed = median(gatedDay.map((r) => r.rmssd).filter((v): v is number => v != null));
      dayHero.daySdnnMed = median(gatedDay.map((r) => r.sdnn).filter((v): v is number => v != null));
      dayHero.dayGated = gatedDay.length;
      dayHero.dayTotal = hrv.filter((r) => r.t >= dayA && r.t < dayB).length;
      dayHero.workouts = dayWorkouts;
      renderDayHero();
      void workoutsJob.then(workouts => {
        if (seq !== dayRequest || scale !== 'day' || dayWindow !== w || dayInput !== input) return;
        if (workouts.length || input.workouts?.length) paintDay({ ...input, workouts });
        dayHero.workouts = workouts.filter((wk) => wk.endTs * 1000 > dayA && wk.startTs * 1000 < dayB);
        renderDayHero();
        window.__charts = { ...(window.__charts ?? {}), workout: { count: workouts.length, ...w } };
      }).catch(error => console.warn('[workout] 补画失败，保留 ECG：', error));
    const hrMode: HrMode = hrDetail?.mode ?? 'min1';
    const meta = dayPanelMeta(input);
    const longest = gaps(hr).reduce((max, g) => Math.max(max,
      (Math.min(w.endValue, g.t1) - Math.max(w.startValue, g.t0)) / 60_000), 0);
    const empty = !meta.nHr && !meta.nHrv && !hrDetail;
    setDayHint(empty ? '可见窗口没有指标数据' :
      `1 min 点 ${meta.nHr} · 5 min 窗 ${meta.nHrv}（过门 ${meta.nGated}）· ` +
      `静息门 ${gate.toFixed(1)} bpm · 缺口最长 ${longest.toFixed(0)} min · HR ${hrModeLabel(hrMode)}`);
    window.__charts = {
      ...(window.__charts ?? {}),
      day: { ...meta, gate, longestGap: longest, hrMode, spanMin: spanMs / 60_000, ...w },
    };
    setDayStats('day', empty ? [] : [
      { k: 'HR 档位', v: hrModeLabel(hrMode) },
      { k: '1 min 点', v: meta.nHr.toLocaleString() },
      { k: '5 min 窗', v: meta.nHrv.toLocaleString() },
      { k: '过门窗', v: meta.nGated.toLocaleString() },
      { k: '静息门', v: gate.toFixed(1), u: 'bpm' },
      { k: '最长缺口', v: longest.toFixed(0), u: 'min' },
    ]);
    flushDayStats();
  } catch (e) {
    if (seq !== dayRequest) return;
    console.error('[day]', e);
    setDayStats('day', []);
    flushDayStats();
    setDayHint('指标查询失败（可拖动重试，细节见控制台）');
  }
}

/** Calendar jumps are full local days; panning instead anchors on the visible midpoint. */
function resetDayWindow(day: string): void {
  dayPanHandle?.stop();
  window.clearTimeout(dayRebuildTimer);
  ++dayRequest;
  dayDragOrigin = null;
  const startValue = shDayStartOf(day);
  const bounds = dayBounds();
  if (!bounds) return;
  const w = clampWindow({ startValue, endValue: startValue + DAY_MS }, bounds);
  dayWindow = w;
  const axis = axisWindow(w, bounds);
  setDayRangeText(w);
  setDayHint('正在读取指标…');
  paintDay({ t0: axis.startValue, t1: axis.endValue, hr: [], hrv: [], gate: HR_GATE, minNn: MIN_NN, zoom: w });
}

function finishDayWindow(): void {
  if (scale !== 'day' || !dayWindow) return;
  const { startValue, endValue } = dayWindow;
  const day = shDayStr(startValue + (endValue - startValue) / 2);
  if (day !== state.day) {
    ++dayApplySeq;
    state.day = day;
    calMonth = day.slice(0, 7);
    renderCalendar();
    renderDayMeta(day);
    resetDayHero(day);
    writeScaleUrl();
    setDayStats('night', []);
    flushDayStats();
    void renderNight().then(flushDayStats);
    void renderEctopy(day);
    void renderTrend();
  }
  void renderDay();
}

function scheduleDayWindow(): void {
  window.clearTimeout(dayRebuildTimer);
  dayRebuildTimer = window.setTimeout(finishDayWindow, 160);
}

function moveDayWindow(origin: TimeWindow, fraction: number): void {
  const bounds = dayBounds();
  if (!bounds || !dayChart || !dayAxis || !dayInput || scale !== 'day') return;
  const delta = fraction * (origin.endValue - origin.startValue);
  const w = clampWindow({ startValue: origin.startValue + delta, endValue: origin.endValue + delta }, bounds);
  if (w.startValue === dayWindow?.startValue && w.endValue === dayWindow.endValue) return;
  ++dayRequest;
  dayWindow = w;
  setDayRangeText(w);
  setDayHint('正在浏览时间轴…');
  if (containsWindow(dayAxis, w)) {
    dayChart.dispatchAction({ type: 'dataZoom', ...w }, { silent: true });
  } else {
    const axis = axisWindow(w, bounds);
    paintDay({ ...dayInput, t0: axis.startValue, t1: axis.endValue, zoom: w });
  }
}

let workoutTooltip: HTMLDivElement | null = null;
function hideWorkoutTooltip(): void { if (workoutTooltip) workoutTooltip.hidden = true; }

function showWorkoutTooltip(workouts: Workout[], x: number, y: number): void {
  if (!workoutTooltip) {
    workoutTooltip = document.createElement('div');
    workoutTooltip.className = 'workout-tooltip';
    workoutTooltip.setAttribute('role', 'tooltip');
    document.body.append(workoutTooltip);
    document.addEventListener('pointerdown', hideWorkoutTooltip, true);
  }
  workoutTooltip.textContent = [...new Set(workouts.map(w => `来源：${w.sourceName || w.source}`))].join('\n');
  workoutTooltip.hidden = false;
  const rect = workoutTooltip.getBoundingClientRect();
  workoutTooltip.style.left = `${Math.max(8, Math.min(x + 10, window.innerWidth - rect.width - 8))}px`;
  workoutTooltip.style.top = `${Math.max(8, Math.min(y + 10, window.innerHeight - rect.height - 8))}px`;
}

function bindDayInteractions(chart: ReturnType<typeof mountChart>, el: HTMLElement): void {
  (window as unknown as Record<string, unknown>)['__dayChart'] = chart;
  const grids = [0, 1, 2, 3, 4];
  const activeAt = (x: number, y: number) => scale === 'day' &&
    grids.some((gridIndex) => chart.containPixel({ gridIndex }, [x, y]));
  const panActiveAt = (x: number, y: number) => scale === 'day' &&
    x >= 74 && x <= chart.getWidth() - 18 && y >= DAY_HR_GRID.top && y <= 636;
  dayPanHandle = bindDayPan(el, {
    activeAt: panActiveAt,
    plotWidth: () => chart.getWidth() - 74 - 18,
    start: () => {
      window.clearTimeout(dayRebuildTimer);
      dayDragOrigin = dayWindow;
    },
    drag: (fraction) => { if (dayDragOrigin) moveDayWindow(dayDragOrigin, fraction); },
    end: () => { dayDragOrigin = null; scheduleDayWindow(); },
    // 惯性滑动撞到时间轴两端就收手；方向要分开判，否则"已经在最新一天"会把往回的甩动也掐掉
    atEdge: (direction) => {
      const bounds = dayBounds();
      if (!bounds || !dayWindow) return false;
      return direction > 0
        ? dayWindow.endValue >= bounds.endValue
        : dayWindow.startValue <= bounds.startValue;
    },
    wheel: (fraction) => {
      if (!dayWindow) return;
      moveDayWindow(dayWindow, fraction);
      scheduleDayWindow();
    },
  });

  chart.getZr().on('click', (ev) => {
    if (dayPanHandle?.isClickSuppressed() || !activeAt(ev.offsetX, ev.offsetY)) return;
    const bands = workoutBands(dayInput?.workouts, dayInput?.t0 ?? 0, dayInput?.t1 ?? 0);
    const grid = { x: 74, y: DAY_HR_GRID.top, width: chart.getWidth() - 74 - 18, height: DAY_HR_GRID.height };
    const v = chart.convertFromPixel({ gridIndex: 0 }, [ev.offsetX, ev.offsetY]);
    const t = Array.isArray(v) ? Number(v[0]) : Number(v);
    if (!Number.isFinite(t)) return;
    const records = workoutsAtPoint(bands, grid, ev.offsetX, ev.offsetY,
      ms => Number(chart.convertToPixel({ xAxisIndex: 0 }, ms)), t);
    if (records) {
      chart.dispatchAction({ type: 'hideTip' });
      const rect = el.getBoundingClientRect();
      showWorkoutTooltip(records, rect.left + ev.offsetX, rect.top + ev.offsetY);
      return;
    }
    hideWorkoutTooltip();
    setWaveCenter(t);
    void loadWave(t);
  });

  chart.on('datazoom', (ev) => {
    if (scale !== 'day' || !dayAxis) return;
    dayPanHandle?.stop();
    const { startValue: a, endValue: b } = dayAxis;
    const event = ev as { batch?: Record<string, unknown>[] } & Record<string, unknown>;
    const data = event.batch?.[0] ?? event;
    const startValue = num(data['startValue']) ?? (a + (num(data['start']) ?? 0) * (b - a) / 100);
    const endValue = num(data['endValue']) ?? (a + (num(data['end']) ?? 100) * (b - a) / 100);
    if (endValue <= startValue) return;
    dayWindow = clampWindow({ startValue, endValue }, dayAxis);
    ++dayRequest;
    setDayRangeText(dayWindow);
    setDayHint('正在浏览时间轴…');
    scheduleDayWindow();
  });
}

/** 只更新"要看的时刻"+标签，**不加载**（真正的加载在 loadWave 里，按需） */
let waveRequest = 0;

function setWaveCenter(ms: number): void {
  if (ms !== state.waveCenter) ++waveRequest;
  state.waveCenter = ms;
  const label = document.querySelector('#wave-center-label');
  if (label) label.textContent = shLocal(ms);
}

/**
 * 波形卡**按需加载**：卡片进视口（或用户点五联图）时才拉整条 ECGL0。
 *
 * 之前是 boot 里 `await loadWave()`，等于首屏关键路径上硬拉 5–14 MB —— 实测本地
 * 首屏 20 MB 里有 12.67 MB 就是这一个对象（见 HAR）。现在它彻底离开首屏。
 */
function bindWaveLazy(): void {
  const card = document.getElementById('wave-card');
  if (!card || !('IntersectionObserver' in window)) {
    void loadWave();
    return;
  }
  const io = new IntersectionObserver(
    (entries) => {
      for (const e of entries) {
        if (e.isIntersecting) {
          io.disconnect();
          void loadWave();
          return;
        }
      }
    },
    // 提前 200px 就开始拉，滚到卡片时基本已经好了
    { rootMargin: '200px' },
  );
  io.observe(card);
}

// ---------------------------------------------------------------- 夜间

/**
 * 这一夜的睡眠（按天缓存）。
 *
 * 为什么在这里再缓存一层（`api.ts` 已经按范围缓存了）：看板上**两个**渲染入口
 * 都要这一夜的数据（五联图要分期底色、夜间卡片要分期条），还有切 scale 来回切；
 * 这一层让"同一天 = 最多一次 await"，且拿到的 `null`（确定没有睡眠）也算结论。
 *
 * **永不抛错**：`loadSleepNights` 自己就把失败降级成 `[]`；这里再兜一层，
 * 保证任何情况下 `renderDay` / `renderNight` 的调用链里不会冒出睡眠相关的异常。
 */
const cachedNightSleep = boundedCache<SleepNight | null>(32);

async function nightSleepOf(day: string): Promise<SleepNight | null> {
  if (!day) return null;
  return cachedNightSleep(day, async () => {
    const list = await loadSleepNights(day, day);
    return list.find((n) => n.night === day) ?? null;
  }).catch((e: unknown) => {
    console.warn('[sleep] 睡眠数据不可用，按「无睡眠数据」降级：', e);
    return null;
  });
}

/**
 * 夜窗。**有睡眠** → 用真实睡眠区间：`min(inBedStart, sleepStart) - 10 min` 到
 * `max(inBedEnd, sleepEnd) + 10 min`（10 min 是留白，让带子两端不至于贴死轴边）。
 * **没有** → 回退「前夜 23:00 → 当日 07:00」的固定窗，与没有睡眠功能时**完全一致**。
 *
 * 为什么不按"睡着的时间"：以前没有睡眠标签，宁可给一个粗但诚实的固定窗；
 * 现在有了真标签，就该按真标签收紧 —— 但回退路径必须留着（计划 §7 降级铁律）。
 */
function nightWindow(day: string, sleep?: SleepNight | null): { t0: number; t1: number } {
  const dayStart = shDayStartOf(day);
  const span = sleepWindow(sleep);
  if (!span) return { t0: dayStart - 3600_000, t1: dayStart + 7 * 3600_000 };
  return { t0: span.t0 - 10 * 60_000, t1: span.t1 + 10 * 60_000 };
}

/**
 * 睡眠分期阶梯图（苹果健康那种「清醒 / REM / 浅睡 / 深睡」四层台阶）。
 * **只有真的有分段才显示** —— 没有睡眠时整块 `hidden`，夜间卡片的高度、间距、
 * 文字与旧版逐像素一致（计划 §7：唯一允许的差别是卡片头那一行小字）。
 *
 * 两个顺序问题（踩过）：
 *   1. 先 `hidden = false` 再 `mountChart`，否则 ECharts 在 0 高容器里 initial
 *      出来的是 0×0 画布，之后即使显示也是空白；
 *   2. `mountChart` 之后要 `.resize()`，容器从 hidden 变成可见时宽度/高度才被重新测量。
 */
function renderSleepStrip(t0: number, t1: number, sleep: SleepNight | null): void {
  const box = document.getElementById('sleep-strip');
  const chartEl = document.getElementById('chart-sleep');
  if (!box || !chartEl) return;

  const spans = sleepStageSpans(sleep?.segments, t0, t1);
  if (!spans.length) {
    box.hidden = true;
    return;
  }
  box.hidden = false;
  mountChart(chartEl, chartSleepHypnogram({ segments: sleep?.segments, t0, t1 })).resize();
}

/** 渲染入口都走这里：睡眠相关的一切失败都只让"睡眠"降级，不碰主图 */
function hideSleepStrip(): void {
  const box = document.getElementById('sleep-strip');
  if (box) box.hidden = true;
}

/** `window.__charts.sleep` 的值（只在 `night` 之外**新增一个字段**，不改已有形状） */
function sleepHook(sleep: SleepNight | null): Record<string, unknown> | null {
  if (!sleep) return null;
  return {
    night: sleep.night,
    staged: !!sleep.staged,
    tstMin: sleep.tstMin ?? null,
    deepMin: sleep.deepMin ?? null,
    remMin: sleep.remMin ?? null,
    segments: Array.isArray(sleep.segments) ? sleep.segments.length : 0,
    source: sleep.sourceName ?? sleep.source ?? null,
  };
}

async function renderNight(): Promise<void> {
  const seq = ++nightRequest;
  if (!state.day) {
    mountChart($('#chart-hrv'), emptyOption('先选一个日期'));
    hideSleepStrip();
    return;
  }
  const day = state.day;
  // 睡眠先拿到手：夜窗本身要靠它决定（拿不到就是 null，下面全部走回退分支）
  const sleep = await nightSleepOf(day);
  const { t0, t1 } = nightWindow(day, sleep);
  try {
    // 夜窗同样跨记录合并：23:00–07:00 常常横跨两条记录
    if (seq !== nightRequest || day !== state.day) return;
    const w = { startValue: t0, endValue: t1 };
    const [hrv, hourly, gate, hr] = await Promise.all([
      loadMetricWindow(w, loadHrv, 'hrv_5min', true),
      loadMetricWindow(w, loadHourly, 'hourly', true),
      gateFor(day),
      loadMetricWindow(w, loadHr, 'hr_1min', true),
    ]);
    if (seq !== nightRequest || day !== state.day) return;
    const bouts = highHrBouts(hr);
    const inWin = hrv.filter((r) => r.t >= t0 && r.t < t1);

    // 这一天（含前一晚 23:00 起）完全没有夜间窗数据时给明确空状态。
    // 不要画两张空图 —— 用户只看到空框，会以为是渲染坏了。
    if (!inWin.length) {
      // 没有睡眠时这句话必须和旧版**逐字一致**（含「前夜」）；有睡眠时窗口是真实区间，
      // 再写「前夜 23:00 → 07:00」就是假话。
      const why = sleep
        ? `${day} 的夜窗（${shHm(t0)} → ${shHm(t1)}）没有数据`
        : `${day} 的夜窗（前夜 ${NIGHT_LABEL}）没有数据`;
      mountChart($('#chart-hrv'), emptyOption(why));
      mountChart($('#chart-rsp'), emptyOption('无夜间数据'));
      // 有睡眠就照画分期条：那一夜确实有睡眠，只是没有可用的 HRV 窗，两件事都要说清
      renderSleepStrip(t0, t1, sleep);
      dayHero.sleep = sleep;
      renderDayHero();
      $('#night-cards').innerHTML = `<div class="hint">${escapeHtml(why)}</div>`;
      const hint0 = document.querySelector('#night-card .card-head .hint');
      if (hint0) hint0.textContent = sleep ? `${why} · ${sleepSummary(sleep)}` : `${why} · 无睡眠数据`;
      window.__charts = {
        ...(window.__charts ?? {}),
        night: { windows: 0, gated: 0, rspPoints: 0 },
        sleep: sleepHook(sleep),
      };
      return;
    }

    mountChart(
      $('#chart-hrv'),
      chartHrvTimeline({ t0, t1, hrv, gate, minNn: MIN_NN, metric: 'rmssd', height: 240, bouts }),
    );
    mountChart($('#chart-rsp'), chartRsp({ t0, t1, hourly, height: 130 }));
    renderSleepStrip(t0, t1, sleep);

    // ---- 夜间卡片：全部带 footer（窗数 / 门 / 区间），没有 footer 的数字不上屏
    const gated = inWin.filter(
      (r) => !!r.usable && (r.mean_hr ?? Infinity) <= gate && (r.n_nn ?? 0) >= MIN_NN,
    );
    const hv = (k: 'rmssd' | 'sdnn' | 'dfa_a1' | 'dc_ms' | 'ac_ms' | 'mean_hr'): number | null =>
      median(gated.map((r) => r[k]).filter((v): v is number => v != null && Number.isFinite(v)));
    const rsp = hourly.filter((r) => r.t >= t0 && r.t < t1 && r.rsp_bpm != null).map((r) => r.rsp_bpm!);
    const cards: { k: string; v: string; u: string; f: string; accent: string }[] = [
      {
        k: '夜间 HR 中位',
        v: fmtNum(hv('mean_hr') ?? median(inWin.map((r) => r.mean_hr).filter((v): v is number => v != null))),
        u: 'bpm',
        f: `窗 ${inWin.length} · 过门 ${gated.length}`,
        accent: 'var(--ec-hr)',
      },
      { k: 'RMSSD', v: fmtNum(hv('rmssd')), u: 'ms', f: `过门窗 ${gated.length}/${inWin.length}`, accent: 'var(--ec-rmssd)' },
      { k: 'SDNN', v: fmtNum(hv('sdnn')), u: 'ms', f: `过门窗 ${gated.length}/${inWin.length}`, accent: 'var(--ec-sdnn)' },
      { k: 'DFA α1', v: fmtNum(hv('dfa_a1'), 3), u: '', f: `过门窗 ${gated.length}/${inWin.length}`, accent: 'var(--ec-dfa)' },
      { k: 'DC / AC', v: `${fmtNum(hv('dc_ms'))} / ${fmtNum(hv('ac_ms'))}`, u: 'ms', f: '中位', accent: 'var(--ec-dc)' },
      {
        k: '呼吸率',
        v: fmtNum(rsp.length ? median(rsp) : null),
        u: 'bpm',
        f: `${rsp.length} 个小时点`,
        accent: 'var(--ec-rmssd)',
      },
    ];
    $('#night-cards').innerHTML = cards
      .map(
        (c) =>
          `<div class="metric-card" style="--mc-accent:${c.accent}"><div class="k">${c.k}</div>` +
          `<div class="v">${c.v}${c.u ? ` <small>${c.u}</small>` : ''}</div>` +
          `<div class="f">${c.f}</div></div>`,
      )
      .join('');
    dayHero.gate = gate;
    dayHero.nightHrMed = hv('mean_hr') ?? median(inWin.map((r) => r.mean_hr).filter((v): v is number => v != null));
    dayHero.nightRmssdMed = hv('rmssd');
    dayHero.nightSdnnMed = hv('sdnn');
    dayHero.nightGated = gated.length;
    dayHero.nightTotal = inWin.length;
    dayHero.rspMed = rsp.length ? median(rsp) : null;
    dayHero.rspCount = rsp.length;
    dayHero.sleep = sleep;
    renderDayHero();
    const el = document.querySelector('#night-card .card-head .hint');
    if (el) {
      // 标签写「实际覆盖」而不是理论夜窗：记录常从夜窗中间开始（如 23:06），
      // 只写 23:00→07:00 会让人以为缺了 6 分钟是 bug。
      const cov0 = inWin[0]!.t;
      const cov1 = inWin[inWin.length - 1]!.t + 5 * 60_000;
      // 末尾追加睡眠摘要；**没有睡眠时只追加「无睡眠数据」四个字**，其余逐字不变
      //（计划 §7：降级后看板必须与没有这个功能时一致）。
      const sleepTxt = sleep ? sleepSummary(sleep) : '无睡眠数据';
      el.textContent =
        `夜窗 ${shLocal(t0).slice(11, 16)} → ${shLocal(t1).slice(11, 16)} UTC+8` +
        ` · 实际覆盖 ${shLocal(cov0)} → ${shLocal(cov1).slice(11, 16)}` +
        ` · 静息门 ${gate.toFixed(1)} bpm · ${inWin.length} 个 5 min 窗` +
        (sleepTxt ? ` · ${sleepTxt}` : '');
    }
    window.__charts = {
      ...(window.__charts ?? {}),
      night: { windows: inWin.length, gated: gated.length, rspPoints: rsp.length },
      sleep: sleepHook(sleep),
    };
    // 有睡眠时多一个「总睡眠」chip（位置在最前：它是这一夜最好懂的那个数）。
    // 没有睡眠就**一个 chip 都不加** —— 降级后的指标行与旧版逐字一致。
    const nightStats: { k: string; v: string; u?: string }[] = [
      { k: '夜间 HR', v: fmtNum(hv('mean_hr')), u: 'bpm' },
      { k: 'RMSSD', v: fmtNum(hv('rmssd')), u: 'ms' },
      { k: 'SDNN', v: fmtNum(hv('sdnn')), u: 'ms' },
      { k: '呼吸率', v: fmtNum(rsp.length ? median(rsp) : null), u: 'bpm' },
    ];
    if (sleep && fmtSleepDur(sleep.tstMin) !== '—') {
      nightStats.unshift({ k: '总睡眠', v: fmtSleepDur(sleep.tstMin) });
    }
    setDayStats('night', nightStats);
  } catch (e) {
    console.error(e);
    if (seq !== nightRequest || day !== state.day) return;
    mountChart($('#chart-hrv'), errorOption(String((e as Error).message)));
    // 整张卡片进错误态：分期条留着上一天的色带会误导，直接收起来
    hideSleepStrip();
    $('#night-cards').innerHTML = `<div class="hint">${escapeHtml(String((e as Error).message))}</div>`;
  }
}

// ---------------------------------------------------------------- 趋势

/** 趋势/波形的分段按钮（替代原生 select；选项必须一直可见） */
function wireSegmentedControls(): void {
  mountSegmented<number>($('#trend-win'), {
    ariaLabel: '趋势窗口',
    value: trendWinDays,
    options: TREND_WINDOWS.map((d) => ({ value: d, label: `${d} 天`, title: `最近 ${d} 天` })),
    onChange: (v) => {
      trendWinDays = v;
      void renderTrend();
    },
  });
  mountSegmented<DailyMetric>($('#trend-metric'), {
    ariaLabel: '趋势指标',
    value: trendMetric,
    options: TREND_METRIC_OPTIONS,
    onChange: (v) => {
      trendMetric = v;
      void renderTrend();
    },
  });
  mountSegmented<number>($('#wave-sec'), {
    ariaLabel: '波形窗长',
    value: waveSec,
    options: [10, 30, 120].map((s) => ({ value: s, label: `${s} s`, title: `截取 ${s} 秒` })),
    onChange: (v) => {
      waveSec = v;
      void loadWave();
    },
  });
  mountSegmented<EctopyFilter>($('#ectopy-filter'), {
    ariaLabel: '早搏筛选',
    value: ectopyFilter,
    options: [
      { value: 'all', label: '全部' },
      { value: 'PVC_like', label: 'PVC 样' },
      { value: 'PAC_like', label: 'PAC 样' },
    ],
    onChange: (v) => {
      ectopyFilter = v;
      renderEctopyList();
    },
  });
}

type EctopyFilter = 'all' | 'PVC_like' | 'PAC_like';
let ectopyFilter: EctopyFilter = 'all';
let ectopyRequest = 0;
let ectopyEventsCache: EctopicEventRow[] = [];

function renderEctopyList(): void {
  const wrap = document.getElementById('ectopy-list-wrap');
  const listEl = document.getElementById('ectopy-list');
  if (!wrap || !listEl) return;

  const filtered = ectopyFilter === 'all'
    ? ectopyEventsCache
    : ectopyEventsCache.filter((e) => e.cls === ectopyFilter);

  if (!filtered.length) {
    wrap.hidden = true;
    listEl.innerHTML = '';
    return;
  }

  wrap.hidden = false;
  const shown = filtered.slice(0, 200);
  listEl.innerHTML = shown
    .map((ev, idx) => {
      const isPvc = ev.cls === 'PVC_like';
      const timeStr = new Date(ev.t + 8 * 3600_000).toISOString().slice(11, 19);
      const rrStr = ev.rr_ms != null ? `RR ${Math.round(ev.rr_ms)} ms` : 'RR —';
      const ratioStr = ev.rr_ratio_local != null ? `(${ev.rr_ratio_local.toFixed(2)}×)` : '';
      const corrStr = ev.morph_corr != null ? `corr ${ev.morph_corr.toFixed(2)}` : '';
      const qrsStr = ev.qrs_width_ms != null ? `QRS ${Math.round(ev.qrs_width_ms)} ms` : '';
      const meta = [rrStr, ratioStr, corrStr, qrsStr].filter(Boolean).join(' · ');
      return `<button type="button" class="ectopy-row" data-ect-idx="${idx}">` +
        `<span class="mono">${timeStr}</span>` +
        `<span class="ectopy-tag ${isPvc ? 'pvc' : 'pac'}">${isPvc ? 'PVC 样' : 'PAC 样'}</span>` +
        `<span class="ectopy-meta">${escapeHtml(meta)}</span>` +
        `</button>`;
    })
    .join('') + (filtered.length > shown.length
    ? `<div class="hint" style="padding:6px 10px">共 ${filtered.length} 条，当前展示前 ${shown.length} 条；可用上方筛选切换</div>`
    : '');

  for (const btn of listEl.querySelectorAll<HTMLButtonElement>('[data-ect-idx]')) {
    btn.addEventListener('click', () => {
      const idx = Number(btn.dataset['ectIdx']);
      const ev = shown[idx];
      if (!ev) return;
      setWaveCenter(ev.t);
      void loadWave(ev.t);
      document.getElementById('wave-card')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    });
  }
}

async function renderEctopy(day: string): Promise<void> {
  const seq = ++ectopyRequest;
  const kpisEl = document.getElementById('ectopy-kpis');
  const chartEl = document.getElementById('chart-ectopy');
  const hintEl = document.getElementById('ectopy-hint');
  if (!kpisEl || !chartEl || !hintEl) return;

  if (!day) {
    ectopyEventsCache = [];
    kpisEl.innerHTML = '';
    hintEl.textContent = '';
    renderEctopyList();
    mountChart(chartEl, emptyOption('先选一个日期'));
    return;
  }

  const dayA = shDayStartOf(day);
  const dayB = dayA + DAY_MS;
  const aIso = new Date(dayA).toISOString();
  const bIso = new Date(dayB).toISOString();

  try {
    const recs = recordsCoveringWindow({ startValue: dayA, endValue: dayB });
    const [hourlyRows, eventLists] = await Promise.all([
      loadMetricWindow({ startValue: dayA, endValue: dayB }, loadHourly, 'hourly', true),
      Promise.all(recs.map(async (rec) => {
        const files = filesOf(rec, 'events');
        if (!files.length) return [] as EctopicEventRow[];
        const scan = await parquetScan(refsOf(files), { hive: false });
        const rows = await query(
          `SELECT CAST(epoch_ms(r_peak_ts) AS DOUBLE) AS t,
                  ectopic_class,
                  ectopic_rule,
                  CAST(rr_ms AS DOUBLE) AS rr_ms,
                  CAST(rr_ratio_local AS DOUBLE) AS rr_ratio_local,
                  CAST(morph_corr AS DOUBLE) AS morph_corr,
                  CAST(qrs_width_ms AS DOUBLE) AS qrs_width_ms,
                  CAST(prominence_ratio AS DOUBLE) AS prominence_ratio
           FROM ${scan}
           WHERE r_peak_ts >= TIMESTAMPTZ '${aIso}' AND r_peak_ts < TIMESTAMPTZ '${bIso}'
             AND ectopic_class IN ('PVC_like', 'PAC_like')
           ORDER BY r_peak_ts`,
        );
        return rows.flatMap((r) => {
          const t = num(r['t']);
          const rawCls = r['ectopic_class'];
          const cls: 'PVC_like' | 'PAC_like' | null =
            rawCls === 'PVC_like' || rawCls === 'PAC_like' ? rawCls : null;
          if (t == null || cls == null) return [];
          return [{
            t,
            cls,
            rule: typeof r['ectopic_rule'] === 'string' ? r['ectopic_rule'] : null,
            rr_ms: num(r['rr_ms']),
            rr_ratio_local: num(r['rr_ratio_local']),
            morph_corr: num(r['morph_corr']),
            qrs_width_ms: num(r['qrs_width_ms']),
            prominence_ratio: num(r['prominence_ratio']),
          }];
        });
      })),
    ]);
    if (seq !== ectopyRequest || day !== state.day) return;

    const merged = eventLists.flat().sort((x, y) => x.t - y.t);
    const deduped: EctopicEventRow[] = [];
    for (const ev of merged) {
      const prev = deduped.at(-1);
      if (prev && Math.abs(prev.t - ev.t) < 1 && prev.cls === ev.cls) continue;
      deduped.push(ev);
    }
    ectopyEventsCache = deduped;

    const hasHourlyEct = hourlyRows.some((r) => r.pvc_like_count != null || r.pac_like_count != null);
    let pvcTotal = 0;
    let pacTotal = 0;
    let nBeats = 0;
    let couplets = 0;
    let triplets = 0;
    let bigeminy = 0;
    let nsvt = 0;

    const bucketMap = new Map<number, EctopyHourlyBucket>();
    for (let h = 0; h < 24; h++) bucketMap.set(h, { hour: h, pvc: 0, pac: 0 });

    for (const r of hourlyRows) {
      nBeats += r.n_beats ?? 0;
      if (hasHourlyEct) {
        const p = r.pvc_like_count ?? 0;
        const a = r.pac_like_count ?? 0;
        pvcTotal += p;
        pacTotal += a;
        couplets += r.couplets ?? 0;
        triplets += r.triplets ?? 0;
        bigeminy += r.bigeminy_runs ?? 0;
        nsvt += r.nsvt ?? 0;
        const h = Number(new Date(r.t + 8 * 3600_000).toISOString().slice(11, 13));
        const bk = bucketMap.get(h);
        if (bk) {
          bk.pvc += p;
          bk.pac += a;
        }
      }
    }

    if (!hasHourlyEct) {
      for (const ev of deduped) {
        if (ev.cls === 'PVC_like') pvcTotal += 1;
        else pacTotal += 1;
        const h = Number(new Date(ev.t + 8 * 3600_000).toISOString().slice(11, 13));
        const bk = bucketMap.get(h);
        if (bk) {
          if (ev.cls === 'PVC_like') bk.pvc += 1;
          else bk.pac += 1;
        }
      }
    }

    const totalEct = pvcTotal + pacTotal;
    const burdenStr = nBeats > 0 && (hasHourlyEct || deduped.length > 0)
      ? `${((totalEct / nBeats) * 100).toFixed(2)}%`
      : '—';
    const hasEctData = hasHourlyEct || deduped.length > 0;

    kpisEl.innerHTML = [
      {
        label: 'PVC 样（室性早搏样）',
        val: hasEctData ? String(pvcTotal) : '—',
        sub: hasEctData ? `${((pvcTotal / Math.max(nBeats, 1)) * 100).toFixed(2)}% 负荷` : '待 rus2.1 回算',
      },
      {
        label: 'PAC 样（房性早搏样）',
        val: hasEctData ? String(pacTotal) : '—',
        sub: hasEctData ? `${((pacTotal / Math.max(nBeats, 1)) * 100).toFixed(2)}% 负荷` : '待 rus2.1 回算',
      },
      {
        label: '总早搏负荷',
        val: burdenStr,
        sub: nBeats > 0 ? `总心搏 ${nBeats.toLocaleString()}` : '暂无小时统计',
      },
      {
        label: '连发 / 二联律',
        val: hasHourlyEct ? `${couplets} / ${triplets}` : '—',
        sub: hasHourlyEct ? `二联律 ${bigeminy} · NSVT ${nsvt}` : '成对 / 三联',
      },
    ]
      .map(
        (k) =>
          `<div class="ectopy-kpi"><div class="ek-label">${k.label}</div><div class="ek-val">${k.val}</div><div class="ek-sub">${k.sub}</div></div>`,
      )
      .join('');

    mountChart(chartEl, chartEctopyHourly([...bucketMap.values()])).resize();
    hintEl.textContent = !hasEctData
      ? '当日记录为早期版本（未含 rus2.1 早搏标注）'
      : deduped.length === 0
        ? '当日未检出明显 PVC_like / PAC_like 早搏事件'
        : `当日共定位 ${deduped.length} 次疑似早搏事件，点击下方行可跳转波形`;
    renderEctopyList();
  } catch (e) {
    if (seq !== ectopyRequest || day !== state.day) return;
    console.warn('[ectopy]', e);
    ectopyEventsCache = [];
    renderEctopyList();
    hintEl.textContent = `早搏数据读取失败：${String((e as Error).message)}`;
  }
}

async function renderTrend(): Promise<void> {
  const seq = ++trendRequest;
  const winDays = trendWinDays;
  const metric = trendMetric;
  const fullRange = scale === 'trend';
  const chart = $('#chart-trend');
  const coverage = $('#trend-coverage');
  const reading = $('#trend-reading');
  const note = $('#trend-note');
  try {
    const daily = await loadDaily();
    if (seq !== trendRequest) return;
    trendFirstDay = daily[0]?.day ?? '';
    trendLastDay = daily.at(-1)?.day ?? '';
    coverage.hidden = reading.hidden = true;
    note.textContent = '';
    if (!trendLastDay) {
      trendRange = '';
      syncTimelineHeader();
      mountChart(chart, emptyOption('暂无可用的日汇总数据'));
      return;
    }
    const endDay = state.day && state.day < trendLastDay ? state.day : trendLastDay;
    const startDay = shiftIsoDate(endDay, 1 - winDays);
    const t0 = shDayStartOf(startDay);
    const t1 = shDayStartOf(endDay) + DAY_MS - 1;
    const rows = daily.filter((d) => d.t >= t0 && d.t <= t1);
    const valid = rows.filter((d) => d.valid).length;
    const points = rows.filter((d) => d.valid && d[metric] != null && Number.isFinite(d[metric]));
    const first = points[0];
    const last = points.at(-1);
    trendRange = `${startDay} — ${endDay}`;
    syncTimelineHeader();
    if (last && first) {
      const hrMetrics = new Set<DailyMetric>(['mean_hr', 'night_hr_clock', 'rest_hr']);
      const unit = metric === 'dfa_a1' ? '' : hrMetrics.has(metric) ? ' bpm' : ' ms';
      $('#trend-reading-value').textContent = `${fmtNum(last[metric], metric === 'dfa_a1' ? 2 : 1)}${unit}`;
      const label = TREND_METRIC_OPTIONS.find((o) => o.value === metric)?.label ?? metric;
      $('#trend-reading-label').textContent = `最近有效日 · ${label} · ${last.day}`;
      reading.hidden = false;
      coverage.textContent = `实际覆盖 ${first.day} — ${last.day} · ${points.length} 天有该指标`;
      coverage.hidden = false;
    }
    const lag = state.day > trendLastDay ? ` · 日汇总截至 ${trendLastDay}` : '';
    note.textContent = `有效日 ${valid}/${rows.length}（每日覆盖 ≥ 12 h） · ${winDays >= 365 ? '线为周中位' : '线为滚动中位'}${lag}`;
    mountChart(chart, chartDailyTrend({ daily: rows, metric, t0, t1, weekly: winDays >= 365, fullRange }));
    window.__charts = {
      ...(window.__charts ?? {}),
      trend: { days: rows.length, valid, metric, winDays },
    };
  } catch (e) {
    if (seq !== trendRequest) return;
    coverage.hidden = reading.hidden = true;
    console.error(e);
    mountChart(chart, errorOption(String((e as Error).message)));
  }
}

// ---------------------------------------------------------------- 波形

async function loadWave(at?: number): Promise<void> {
  const status = $('#wave-status');
  const sec = waveSec;
  // 中心时刻不再手输：要么是五联图上点出来的位置（at），要么是当前记住的那个
  const centerMs = at ?? state.waveCenter ?? Number.NaN;
  if (!Number.isFinite(centerMs)) {
    status.textContent = '先在上面「单日五联图」上点一下，选一个时刻';
    return;
  }
  setWaveCenter(centerMs);
  const seq = ++waveRequest;
  // 波形不认"当前记录"：按中心时刻反查哪条记录覆盖它（记录之间可能有空档）
  const rec = recordAt(centerMs);
  if (!rec) {
    status.textContent = `${shLocal(centerMs)} 没有记录覆盖（记录之间有空档）`;
    return;
  }
  const t0 = centerMs - (sec * 1000) / 2;
  const t1 = centerMs + (sec * 1000) / 2;
  status.textContent = `读取 ${shLocal(t0)} → ${shLocal(t1)} 的 L0（ECGL0）…`;
  try {
    const mod = await l0Module();
    if (seq !== waveRequest) return;
    // 换了记录才丢缓存：一条 24 h 记录约 7 MB，全留着 100 MB；
    // 但同一条记录内切日期/切窗口要复用（否则每次切日期都重下 7 MB）。
    if (state.waveRid !== rec.record_id) {
      state.waveRid = rec.record_id;
      l0Cache.clear();
    }
    const l0 = await l0For(rec, mod);
    if (seq !== waveRequest) return;
    const { t, adc, valid, start } = l0Window(mod, l0, centerMs, sec);
    status.textContent = `解码窗口 #${start.toLocaleString()} · ${adc.length} 点…`;

    // R 峰与疑似早搏标记（events 层仍是 parquet，QueryDuckDB）
    let peaks: number[] = [];
    let ectopics: { t: number; cls: 'PVC_like' | 'PAC_like' }[] = [];
    const evFiles = filesOf(rec, 'events');
    if (evFiles.length) {
      const a = new Date(t[0] ?? t0).toISOString();
      const b = new Date((t[t.length - 1] ?? t1) + 1000 / l0.hdr.fsHz).toISOString();
      const escan = await parquetScan(refsOf(evFiles), { hive: false });
      const ev = await query(
        `SELECT CAST(epoch_ms(r_peak_ts) AS DOUBLE) AS t, ectopic_class FROM ${escan}
         WHERE r_peak_ts >= TIMESTAMPTZ '${a}' AND r_peak_ts < TIMESTAMPTZ '${b}' ORDER BY r_peak_ts`,
      );
      for (const r of ev) {
        const pt = num(r['t']) ?? 0;
        if (pt <= 0) continue;
        peaks.push(pt);
        const cls = r['ectopic_class'];
        if (cls === 'PVC_like' || cls === 'PAC_like') {
          ectopics.push({ t: pt, cls });
        }
      }
    }
    if (seq !== waveRequest) return;
    // 波形交给 ECharts（charts/wave.ts）：缩放/平移用它的 dataZoom，
    // 不再维护自研 Canvas 包络（那套在亚样本级缩放时会碎成一排孤立竖杠）。
    const waveChart = mountChart($('#chart-wave'), chartWave({ t, adc, valid, peaks, ectopics }));
    // 验证/调试用：能直接读 dataZoom 状态
    (window as unknown as Record<string, unknown>)['__waveChart'] = waveChart;
    const nInvalid = valid.filter((v) => !v).length;
    status.textContent =
      `${adc.length.toLocaleString()} 个样本（${sec} s @${l0.hdr.fsHz} Hz）· 无效 ${nInvalid} · ` +
      `R 峰 ${peaks.length} · ${l0.hdr.bytesPerSample.toFixed(3)} B/点 · ` +
      `滚轮/滑块缩放（放大后是真样本）`;
    window.__charts = {
      ...(window.__charts ?? {}),
      wave: { samples: adc.length, peaks: peaks.length, bytes: l0.bytes.length },
    };
  } catch (e) {
    if (seq !== waveRequest) return;
    status.textContent = String((e as Error).message);
    console.error(e);
  }
}

// ---------------------------------------------------------------- 日期索引

// ---------------------------------------------------------------- 日期索引

/**
 * 覆盖某一天的记录（记录 [t0,t_end] 与当天窗口相交即算）。
 *
 * 记录只是"这一天由谁提供数据"，界面上不出现。一条记录常跨两个自然日
 * （如 23:06 开始），相邻记录也可能重叠，所以按天反查记录是拼数据的前提。
 */
function recordsCoveringDay(day: string): RecordRow[] {
  const a = shDayStartOf(day);
  return recordsCoveringWindow({ startValue: a, endValue: a + DAY_MS });
}

function recordsCoveringWindow(w: TimeWindow): RecordRow[] {
  return (state.catalog?.records ?? []).filter((r) => {
    const t0 = Date.parse(r.t0);
    const t1 = Date.parse(r.t_end);
    return t0 < w.endValue && t1 >= w.startValue;
  });
}

/**
 * 全湖的「日期 → 覆盖情况」索引。
 *
 * 这是"哪一天有数据、哪一天没有"的唯一来源：直接从各记录的 [t0,t_end] 与
 * 每一天求交，不需要先查一遍所有 metrics（那样要下载几十 MB）。
 * 只在 catalog 载入后算一次。
 */
interface DayInfo {
  day: string;
  /** 当天被记录覆盖的毫秒数（去重后），用来标"该天有多少小时数据" */
  ms: number;
  /** 提供这一天的记录条数 */
  recs: number;
  /** 是否与某条记录重叠（false 的日子不会出现在下拉里） */
  has: boolean;
}

function buildDayIndex(): DayInfo[] {
  const recs = state.catalog?.records ?? [];
  if (!recs.length) return [];
  const spans = recs.map((r) => ({ t0: Date.parse(r.t0), t1: Date.parse(r.t_end) }));
  const minDay = shDayStr(Math.min(...spans.map((s) => s.t0)));
  const maxDay = shDayStr(Math.max(...spans.map((s) => s.t1)));
  const out: DayInfo[] = [];
  const dayMs = 86_400_000;
  for (let t = shDayStartOf(minDay); t <= shDayStartOf(maxDay); t += dayMs) {
    const day = shDayStr(t);
    // 合并当天所有覆盖区间，避免记录重叠时重复计数
    const iv = spans
      .map((s) => [Math.max(s.t0, t), Math.min(s.t1, t + dayMs)] as [number, number])
      .filter(([a, b]) => b > a)
      .sort((x, y) => x[0] - y[0]);
    let ms = 0;
    let curA = -1;
    let curB = -1;
    for (const [a, b] of iv) {
      if (a > curB) {
        if (curB > curA) ms += curB - curA;
        curA = a;
        curB = b;
      } else if (b > curB) {
        curB = b;
      }
    }
    if (curB > curA) ms += curB - curA;
    out.push({ day, ms, recs: iv.length, has: ms > 0 });
  }
  return out;
}

/** 当天覆盖时长的人类可读形式（"23.4 h" / "48 min"）。 */
function fmtCoverage(ms: number): string {
  const h = ms / 3600_000;
  if (h >= 1) return `${h.toFixed(1)} h`;
  return `${Math.round(ms / 60_000)} min`;
}

/** 当前日历显示的月份（YYYY-MM）。null = 跟着选中日期走。 */
let calMonth: string | null = null;

const DOW = ['一', '二', '三', '四', '五', '六', '日'];

/**
 * 渲染**常驻展开**的月历。
 *
 * 不用 `<input type=date>` / `<select>`：那样"哪天有数据"必须先点开才知道。
 * 这里把整月铺开，有数据的日子按覆盖比例染色并可点，没数据的灰掉不可点。
 */
function renderCalendar() {
  const cal = $('#cal');
  const label = $('#cal-label');
  const days = buildDayIndex();
  state.days = days;

  const withData = days.filter((d) => d.has);
  if (!withData.length) {
    cal.innerHTML = '';
    label.textContent = '';
    state.day = '';
    return;
  }
  if (!days.some((d) => d.day === state.day)) {
    state.day = withData[withData.length - 1]!.day; // 默认最新一天
  }
  const month = calMonth ?? state.day.slice(0, 7);
  const [y, m] = month.split('-').map(Number) as [number, number];
  label.textContent = `${y} 年 ${m} 月`;

  // 该月第一天是周几（ISO：周一=1）
  const first = new Date(Date.UTC(y, m - 1, 1));
  const dowMon = ((first.getUTCDay() + 6) % 7) + 1;
  const nDays = new Date(Date.UTC(y, m, 0)).getUTCDate();
  const byDay = new Map(days.map((d) => [d.day, d]));

  const cells: string[] = DOW.map((w) => `<div class="dow">${w}</div>`);
  for (let i = 1; i < dowMon; i++) cells.push('<div class="d pad"></div>');
  for (let dn = 1; dn <= nDays; dn++) {
    const day = `${y}-${String(m).padStart(2, '0')}-${String(dn).padStart(2, '0')}`;
    const info = byDay.get(day);
    if (info?.has) {
      const cov = Math.round((info.ms / 86_400_000) * 100);
      const sel = day === state.day ? ' sel' : '';
      const tip = `${day} · 覆盖 ${fmtCoverage(info.ms)} · ${info.recs} 条记录`;
      cells.push(
        `<div class="d has${sel}" data-day="${day}" style="--cov:${Math.min(100, cov)}" title="${tip}">${dn}</div>`,
      );
    } else {
      cells.push(`<div class="d none${day === state.day ? ' sel' : ''}" title="${day} 没有数据">${dn}</div>`);
    }
  }
  cal.innerHTML = cells.join('');

  cal.querySelectorAll<HTMLElement>('.d.has').forEach((el) => {
    el.addEventListener('click', () => {
      const day = el.dataset.day!;
      calMonth = day.slice(0, 7);
      void applyDay(day);
    });
  });
}

/** 切月（‹ › 按钮）。只换显示月份，不改选中日期。 */
function shiftMonth(delta: number) {
  const base = calMonth ?? state.day.slice(0, 7);
  if (!base) return;
  const [y, m] = base.split('-').map(Number) as [number, number];
  const d = new Date(Date.UTC(y, m - 1 + delta, 1));
  calMonth = `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
  renderCalendar();
}

const WEEKDAY = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];

/**
 * 某一天（`YYYY-MM-DD`，UTC+8 的日历日）对应的中文星期。
 *
 * 必须先用 `Date.UTC` 拼出**当天 UTC 零点**再取 `getUTCDay()`。
 * 曾经的写法 `new Date(\`${day}T00:00:00+08:00\`).getUTCDay()` 拿到的是 UTC
 * 前一天 16:00，`getUTCDay()` 直接退到前一天 —— 星期整体错一位（周五显示周四）。
 */
function weekdayCn(day: string): string {
  const [y, m, d] = day.split('-').map(Number) as [number, number, number];
  if (!y || !m || !d) return '';
  return WEEKDAY[new Date(Date.UTC(y, m - 1, d)).getUTCDay()] ?? '';
}

/**
 * 日期卡片右侧的指标小卡片。
 *
 * renderDay 与 renderNight 各自注册一组（'day' / 'night'），互不覆盖：
 * 谁渲染成功了谁更新自己那组，避免换个日期后残留上一次的旧数字。
 */
const dayStatsGroups = new Map<string, { k: string; v: string; u?: string }[]>();

function setDayStats(group: string, items: { k: string; v: string; u?: string }[]) {
  dayStatsGroups.set(group, items);
}

function flushDayStats() {
  const box = document.querySelector('#day-stats');
  if (!box) return;
  const all = [...dayStatsGroups.values()].flat();
  box.innerHTML = all
    .map(
      (s) =>
        `<div class="ds-chip"><div class="k">${escapeHtml(s.k)}</div>` +
        `<div class="v">${escapeHtml(s.v)}${s.u ? `<small>${escapeHtml(s.u)}</small>` : ''}</div></div>`,
    )
    .join('');
}

/** 当日 4 张快照卡的数据仓，由 renderDayMeta / renderDay / renderNight 增量回填。 */
const dayHero = {
  day: '',
  covMs: 0,
  covPct: 0,
  recs: 0,
  gate: HR_GATE,
  nightHrMed: null as number | null,
  nightRmssdMed: null as number | null,
  nightSdnnMed: null as number | null,
  nightGated: 0,
  nightTotal: 0,
  dayHrMed: null as number | null,
  dayHrMin: null as number | null,
  dayHrMax: null as number | null,
  dayRmssdMed: null as number | null,
  daySdnnMed: null as number | null,
  dayGated: 0,
  dayTotal: 0,
  rspMed: null as number | null,
  rspCount: 0,
  sleep: null as SleepNight | null,
  workouts: [] as Workout[],
};

function resetDayHero(day: string): void {
  const info = state.days.find((d) => d.day === day);
  dayHero.day = day;
  dayHero.covMs = info?.ms ?? 0;
  dayHero.covPct = info ? Math.round((info.ms / DAY_MS) * 100) : 0;
  dayHero.recs = info?.recs ?? 0;
  dayHero.gate = HR_GATE;
  dayHero.nightHrMed = null;
  dayHero.nightRmssdMed = null;
  dayHero.nightSdnnMed = null;
  dayHero.nightGated = 0;
  dayHero.nightTotal = 0;
  dayHero.dayHrMed = null;
  dayHero.dayHrMin = null;
  dayHero.dayHrMax = null;
  dayHero.dayRmssdMed = null;
  dayHero.daySdnnMed = null;
  dayHero.dayGated = 0;
  dayHero.dayTotal = 0;
  dayHero.rspMed = null;
  dayHero.rspCount = 0;
  dayHero.sleep = null;
  dayHero.workouts = [];
  renderDayHero();
}

function renderDayHero(): void {
  const host = document.getElementById('day-hero');
  if (!host) return;
  if (!dayHero.day) {
    host.innerHTML = '';
    return;
  }
  const hasNight = dayHero.nightTotal > 0 && (dayHero.nightHrMed != null || dayHero.nightRmssdMed != null);
  const hrVal = dayHero.nightHrMed ?? dayHero.dayHrMed;
  const hrPill = dayHero.nightHrMed != null ? '夜间静息中位' : dayHero.dayHrMed != null ? '全天中位' : '读取中';
  const hrSub = dayHero.dayHrMin != null && dayHero.dayHrMax != null
    ? `全日范围 ${Math.round(dayHero.dayHrMin)}–${Math.round(dayHero.dayHrMax)} bpm · 门 ${dayHero.gate.toFixed(1)}`
    : `自适应静息门 ${dayHero.gate.toFixed(1)} bpm`;

  const rmssdVal = dayHero.nightRmssdMed ?? dayHero.dayRmssdMed;
  const sdnnVal = dayHero.nightSdnnMed ?? dayHero.daySdnnMed;
  const gatedN = hasNight ? dayHero.nightGated : dayHero.dayGated;
  const totalN = hasNight ? dayHero.nightTotal : dayHero.dayTotal;
  const hrvPill = totalN > 0 ? `过门 ${gatedN}/${totalN} 窗` : '读取中';
  const hrvSub = `${hasNight ? '夜间' : '全日'}静息 SDNN ${fmtNum(sdnnVal)} ms`;

  const sleep = dayHero.sleep;
  const sleepDur = sleep ? fmtSleepDur(sleep.tstMin) : '—';
  const hasSleep = sleep != null && sleepDur !== '—';
  const sleepParts: string[] = [];
  if (sleep?.staged) {
    if (sleep.deepMin != null && sleep.deepMin > 0) sleepParts.push(`深 ${Math.round(sleep.deepMin)}m`);
    if (sleep.remMin != null && sleep.remMin > 0) sleepParts.push(`REM ${Math.round(sleep.remMin)}m`);
  }
  if (dayHero.rspMed != null) sleepParts.push(`呼吸 ${fmtNum(dayHero.rspMed)} bpm`);
  const c3Label = hasSleep ? '夜间睡眠' : '夜间呼吸';
  const c3Val = hasSleep ? sleepDur : fmtNum(dayHero.rspMed);
  const c3Unit = hasSleep ? '' : 'bpm';
  const c3Pill = hasSleep
    ? (sleep?.sourceName || (sleep?.staged ? '分期完整' : '未分期'))
    : '无睡眠数据';
  const c3Sub = hasSleep
    ? (sleepParts.length ? sleepParts.join(' · ') : (sleep?.sleepStart && sleep?.sleepEnd ? `${shHm(Date.parse(sleep.sleepStart))} → ${shHm(Date.parse(sleep.sleepEnd))}` : '已关联睡眠窗'))
    : (dayHero.rspCount > 0 ? `${dayHero.rspCount} 个夜间小时点` : '未同步 HealthKit 睡眠');

  const covLow = dayHero.covPct < 50;
  const covAccent = covLow ? 'var(--ec-act)' : 'var(--ec-sdnn)';
  const wNames = [...new Set(dayHero.workouts.map((w) => workoutLabel(w.activityType)))];
  const covSub = wNames.length
    ? `含 ${dayHero.workouts.length} 段锻炼（${wNames.slice(0, 2).join('、')}${wNames.length > 2 ? ' 等' : ''}）`
    : `${dayHero.recs} 条记录拼接 · ${covLow ? '不足 12h 有效门槛' : '达到有效日门槛'}`;

  const card = (
    label: string,
    accent: string,
    val: string,
    unit: string,
    pill: string,
    sub: string,
    warn = false,
    barPct?: number,
  ) =>
    `<article class="dh-card" style="--dh-accent:${accent}">` +
    `<div class="dh-head"><span class="dh-label"><i class="dh-dot"></i>${escapeHtml(label)}</span>` +
    `<span class="dh-pill${warn ? ' warn' : ''}">${escapeHtml(pill)}</span></div>` +
    `<div class="dh-value">${escapeHtml(val)}${unit && val !== '—' ? `<small>${escapeHtml(unit)}</small>` : ''}</div>` +
    (barPct != null ? `<div class="dh-bar"><i style="width:${Math.max(2, Math.min(100, barPct))}%"></i></div>` : '') +
    `<div class="dh-sub" title="${escapeHtml(sub)}">${escapeHtml(sub)}</div>` +
    `</article>`;

  host.innerHTML = [
    card('静息 / 夜间心率', 'var(--ec-hr)', fmtNum(hrVal), 'bpm', hrPill, hrSub),
    card('静息 RMSSD', 'var(--ec-rmssd)', fmtNum(rmssdVal), 'ms', hrvPill, hrvSub),
    card(c3Label, 'var(--ec-dc)', c3Val, c3Unit, c3Pill, c3Sub),
    card('当日佩戴覆盖', covAccent, dayHero.covMs ? fmtCoverage(dayHero.covMs) : '—', '', `${dayHero.covPct}%`, covSub, covLow, dayHero.covPct),
  ].join('');
}

/**
 * 日期卡片右侧的当天摘要：大号日期 + 星期，下面是覆盖情况。
 * 不报"是哪条记录"——记录不是用户的概念。
 */
function renderDayMeta(day: string) {
  const title = $('#day-title');
  const el = $('#day-meta');
  const wd = weekdayCn(day);
  title.textContent = `${day} ${wd}`;
  const info = state.days.find((d) => d.day === day);
  if (!info) {
    el.innerHTML = '<span class="ds-warn">这一天没有数据</span>';
    return;
  }
  const pct = Math.round((info.ms / 86_400_000) * 100);
  const partial = pct < 90 ? ` <span class="ds-warn">（不完整）</span>` : '';
  el.innerHTML =
    `覆盖 <b>${fmtCoverage(info.ms)}</b> · 占当天 <b>${pct}%</b>${partial}<br>` +
    `由 <b>${info.recs}</b> 条记录拼接 · 时区 UTC+8`;
}

/**
 * 切到某一天（唯一入口：日期下拉 change、以及启动时）。
 *
 * 不再"切记录"：这一天所有记录的数据在图里自动拼接。
 */
async function applyDay(day: string): Promise<void> {
  if (!day) return;
  const seq = ++dayApplySeq;
  ++nightRequest;
  state.day = day;
  renderDayMeta(day);
  resetDayHero(day);
  // 换日期：清掉上一组指标，避免渲染失败时残留旧数字
  dayStatsGroups.clear();
  flushDayStats();
  // 选中项换色（重渲染整张月历比逐个改 class 简单，成本可忽略）
  if (state.days.length) renderCalendar();
  if (scale === 'day') writeScaleUrl();

  // 波形中心时刻跟着日期走，但**不在这里加载**：整条 ECGL0 是 5–14 MB，
  // 放到波形卡进视口（或点五联图）时再拉，别 block 首屏 —— 见 bindWaveLazy()。
  const a = shDayStartOf(day);
  const b = a + 86_400_000;
  const cur = state.waveCenter;
  if (cur == null || cur < a || cur >= b) {
    const recs = recordsCoveringDay(day);
    if (recs.length) {
      const lo = Math.max(a, Math.min(...recs.map((r) => Date.parse(r.t0))));
      const hi = Math.min(b, Math.max(...recs.map((r) => Date.parse(r.t_end))));
      // 03:00 落在夜窗内、且绝大多数整夜记录都覆盖；夹进当天真实有数据的范围
      setWaveCenter(Math.min(Math.max(a + 3 * 3600_000, lo), Math.max(lo, hi - 15_000)));
    }
  }
  resetDayWindow(day);
  await Promise.all([renderDay(), renderNight(), renderTrend(), renderEctopy(day)]);
  if (seq === dayApplySeq) flushDayStats();
}

// ---------------------------------------------------------------- 启动

/**
 * 启动：只做**必须先做**的事 —— 初始化 DuckDB-WASM、拉 catalog、置 badge。
 *
 * 这里**不跑自检**：自检要额外读几张 parquet 去"证明链路通"，而那些对象紧跟着
 * 加载图表时本来就要读一遍 —— 纯重复（白跑一次 SQL、白读一次对象）。
 * 真怀疑链路有问题时，在控制台 `await __recheck()` 跑一次完整诊断。
 */
async function boot(): Promise<void> {
  bindAutoResize();
  setBadge('初始化…');
  // DuckDB 冷启动要下 ~5 MB wasm（最慢的一步），catalog 只有几十 KB，两者没有依赖。
  // 串行的话 catalog 白白排在 wasm 后面；并行还能让日历/时间轴先画出来，
  // 用户不用盯着"正在加载看板…"等 wasm 下载完。
  const duckPromise = initDuck();
  // 提前挂一个空 catch：万一 catalog 先失败我们先 return 了，这个 promise 的 reject
  // 会变成 unhandledrejection → 页面弹红色 fatal 框，而真正的错因已经被上面报过了。
  void duckPromise.catch(() => {});
  try {
    const cat = await loadCatalog({ refresh: true });
    state.catalog = cat;
    const mode = sourceMode();
    setBadge(
      mode === 'api' ? '线上 · D1 + R2(/f)' : '本地 devdata（无 Worker）',
      mode === 'api' ? 'ok' : 'warn',
    );
    // 日历只依赖 catalog（不碰 DuckDB）：先把"哪天有数据"铺出来，图表随后到。
    renderCalendar();
    const { version } = await duckPromise;
    console.log(
      `%c[启动] duckdb ${version} · 数据源 ${mode} · ${cat.records.length} 条记录`,
      'color:#17A2A2;font-weight:600',
    );
  } catch (e) {
    setBadge('初始化失败', 'err');
    mountChart($('#chart-day'), errorOption(`初始化失败：${(e as Error).message}（细节见控制台）`));
    console.error('[启动失败]', e);
    return;
  }
  await afterProbe();
}

async function afterProbe(): Promise<void> {
  const cat = state.catalog;
  if (!cat?.records.length) {
    setBadge('无数据', 'err');
    return;
  }
  // 深链：?date=YYYY-MM-DD（周/月视图点格子下钻用）。非法或该日无数据时 renderCalendar
  // 会回落到「最新一天」，不报错（与 I10 约定一致）。
  const fromUrl = new URL(location.href).searchParams.get('date');
  if (fromUrl && /^\d{4}-\d{2}-\d{2}$/.test(fromUrl)) {
    state.day = fromUrl;
    calMonth = fromUrl.slice(0, 7);
  }
  // 深链 `?metric=` / `?trend=`：恢复上次选的指标（openMultiday 内还会按合法清单校验一次）
  const q0 = new URL(location.href).searchParams;
  const mdMetric = q0.get('metric');
  if (mdMetric) {
    mdState.weekMetric = mdMetric;
    mdState.monthMetric = mdMetric;
  }
  const mdTrend = q0.get('trend');
  if (mdTrend) mdState.trendMetric = mdTrend;
  // 日期是唯一索引：常驻月历，有数据的日子可点、没数据的灰掉。
  renderCalendar();
  $('#cal-prev').addEventListener('click', () => shiftMonth(-1));
  $('#cal-next').addEventListener('click', () => shiftMonth(1));

  wireSegmentedControls();

  wireTimeline();

  // Skip the hidden day queries on a week/month/long-term deep link.
  const initScale = (q0.get('scale') ?? 'day') as Scale;
  if (initScale === 'week' || initScale === 'month' || initScale === 'trend') {
    await setScale(initScale);
  } else {
    await applyDay(state.day);
    syncTimelineHeader();
    void updateTimelineStatus();
  }
  bindWaveLazy();
  // 首屏渲染完成，去掉 index.html 里的"正在加载…"占位
  document.getElementById('boot-hint')?.remove();
}

function escapeHtml(s: string): string {
  return s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);
}

/**
 * 把致命错误**显示在页面上**，而不是留给用户一片白屏。
 *
 * 白屏是最糟的失败模式：用户看不到任何线索，只能截图控制台。任何未捕获异常 /
 * 未处理的 promise 都走这里，渲染成一个红色卡片（含 message 与 stack 首行）。
 */
function showFatal(e: unknown) {
  const msg = e instanceof Error ? `${e.name}: ${e.message}` : String(e);
  const stack = e instanceof Error && e.stack ? e.stack.split('\n').slice(1, 4).join('\n') : '';
  let box = document.getElementById('fatal-box');
  if (!box) {
    box = document.createElement('div');
    box.id = 'fatal-box';
    box.style.cssText =
      'margin:12px;padding:12px 14px;border:1px solid #e0a0a0;border-radius:8px;' +
      'background:#fff5f5;color:#8a1f1f;font:12px/1.6 ui-monospace,Consolas,monospace;' +
      'white-space:pre-wrap;word-break:break-word;max-width:1000px';
    document.body.prepend(box);
  }
  box.textContent = `页面出错（请把这段发给开发者）\n${msg}\n${stack}`;
  console.error('[fatal]', e);
}

window.addEventListener('error', (ev) => showFatal(ev.error ?? ev.message));
window.addEventListener('unhandledrejection', (ev) => showFatal(ev.reason));

void boot().catch((e) => {
  setBadge('启动失败', 'err');
  showFatal(e);
});
