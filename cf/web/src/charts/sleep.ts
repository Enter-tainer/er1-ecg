/**
 * 睡眠分期（HealthKit `sleepAnalysis`）的画法 —— 纯函数，无 DOM、无 IO。
 *
 * 契约见 `设计记录（未公开）`：§3 分段编码（`[[k,a,b],…]`，a/b 是 epoch **秒**）、
 * §7 看板接入点（分期阶梯图 + 五联图底色 + 夜间卡片摘要）。
 *
 * ## 这块数据是**旁路 sidecar**，不是看板的事实来源
 * 睡眠标签来自 Apple Health，和 ECG 是两条完全独立的链路。所以本模块的所有出口都
 * 必须能接受 `null`/`undefined`/空数组/坏分段，并且**永不抛错**：拿不到睡眠时看板
 * 要和没有这个功能时逐像素一致（计划 §7 降级铁律）。分区/裁剪都在这里做，
 * 上层（main.ts / dayPanels.ts）只负责"有就画、没有就回到老样子"。
 *
 * ## 分段语义（不要"修正"数据）
 * 只画 HealthKit 给的分期，**不做任何推断/补全**：没有 Core/Deep/REM 的夜就是
 * `staged = false`，那时只有「在床 / 睡眠 / 清醒」的阶梯（计划 §10-2：不补假分期）。
 */
import type { SleepNight, SleepSeg } from '../api';
import { shHm } from './theme';
import type { EcOption } from './theme';
import type { Span } from './types';
import { emptyOption } from './empty';

// ---------------------------------------------------------------- 常量

/**
 * 分期编码（与 Worker/DB 的 `segments[][0]` 逐字对应，见计划 §3）。
 * 用对象而不是 enum：这里要的是"数字是接口的一部分"，不是 TS 的封装。
 */
export const SLEEP_K = {
  inBed: 0,
  asleep: 1,
  awake: 2,
  core: 3,
  deep: 4,
  rem: 5,
} as const;

export type SleepK = 0 | 1 | 2 | 3 | 4 | 5;

/** 中文名（图例/阶梯图行名/tooltip 用，保持两三个字，别在图里写长句） */
export const SLEEP_STAGE_NAME: Readonly<Record<SleepK, string>> = {
  0: '在床',
  1: '睡眠',
  2: '清醒',
  3: '浅睡',
  4: '深睡',
  5: 'REM',
};

/**
 * 分期配色。**阶梯图、五联图底色、tooltip 共用这一张表**，只此一处十六进制。
 *
 * 口径（改配色前先看）：
 *   - 参照苹果健康的分期配色语义：**深睡最深**（藏蓝）→ 浅睡中蓝 → REM 浅青蓝
 *     （REM 不是"更深的睡"，它是接近清醒的另一种状态，所以用第三个色相，不跟着变深）；
 *   - **清醒用琥珀**：不能用 HR 红 `--ec-hr`，否则和心电图混淆；琥珀也和"高心率时段"
 *     的浅黄底色 `--ec-act` 区分得开（那个只在五联图里、透明度更低）；
 *   - **在床最浅的灰蓝**：它只是"床上的时间"，不是睡眠，不该和睡着的段抢眼球。
 */
export const SLEEP_STAGE_COLOR: Readonly<Record<SleepK, string>> = {
  0: '#CBD5E1',
  1: '#6F92B0',
  2: '#E0A03C',
  3: '#4A86C8',
  4: '#2B4A82',
  5: '#5FB6E0',
};

/**
 * 五联图里的 markArea 底色（色 + 透明度）。
 *
 * 五联图的底色是**背景**，不是主角：透明度都压在 0.25 以下（原来的固定夜窗是
 * `#64748B @ 0.1`）。同色系下"醒着"和"深睡"给得比"在床"重 —— 用户扫一眼要能
 * 看出这一段是睡还是醒。
 */
export const SLEEP_MARK_AREA: Readonly<Record<SleepK, { color: string; opacity: number }>> = {
  0: { color: '#94A3B8', opacity: 0.07 },
  1: { color: '#6F92B0', opacity: 0.17 },
  2: { color: '#E0A03C', opacity: 0.16 },
  3: { color: '#4A86C8', opacity: 0.16 },
  4: { color: '#2B4A82', opacity: 0.22 },
  5: { color: '#5FB6E0', opacity: 0.18 },
};

/** 阶梯图容器高度（px）。四行（清醒/REM/浅睡/深睡）+ 时间轴，苹果健康那个比例。 */
export const SLEEP_HYPNOGRAM_H = 140;

// ---------------------------------------------------------------- 裁剪 / 解析

/** 一段被裁到窗口内的睡眠（`t0`/`t1` 是 **epoch 毫秒**，和图表时间轴统一） */
export interface SleepSpan extends Span {
  k: SleepK;
}

/**
 * 把 `segments` 裁到 `[t0, t1)`（epoch **毫秒**），可按分期过滤。
 *
 * 三种情况必须安全跳过（Worker 强校验过，但看板不能假设接口永远干净）：
 * 不是三元数组 / k 不在 0..5 / b <= a / 整段落在窗口外。
 * 结果按起点升序；`k=0`（在床）与分期段的嵌套关系由调用方按需处理。
 */
export function sleepStageSpans(
  segments: SleepSeg[] | null | undefined,
  t0: number,
  t1: number,
  k?: SleepK,
): SleepSpan[] {
  if (!Array.isArray(segments) || !Number.isFinite(t0) || !Number.isFinite(t1) || t1 <= t0) return [];
  const out: SleepSpan[] = [];
  for (const seg of segments) {
    if (!Array.isArray(seg) || seg.length < 3) continue;
    const kk = Math.trunc(Number(seg[0]));
    // 契约是 epoch 秒 → 时间轴是毫秒
    const a = Number(seg[1]) * 1000;
    const b = Number(seg[2]) * 1000;
    if (!(kk >= 0 && kk <= 5)) continue;
    if (!Number.isFinite(a) || !Number.isFinite(b) || b <= a) continue;
    if (k != null && kk !== k) continue;
    const lo = Math.max(a, t0);
    const hi = Math.min(b, t1);
    if (hi <= lo) continue;
    out.push({ k: kk as SleepK, t0: lo, t1: hi });
  }
  return out.sort((x, y) => x.t0 - y.t0);
}

/**
 * 这一夜真正占用的时间跨度（epoch ms）：`min(inBedStart, sleepStart)` →
 * `max(inBedEnd, sleepEnd)`。解析不出任何一端就返回 `null`（调用方回退固定夜窗）。
 */
export function sleepWindow(night: SleepNight | null | undefined): Span | null {
  if (!night) return null;
  const starts = [isoMs(night.inBedStart), isoMs(night.sleepStart)].filter((v): v is number => v != null);
  const ends = [isoMs(night.inBedEnd), isoMs(night.sleepEnd)].filter((v): v is number => v != null);
  if (!starts.length || !ends.length) return null;
  const t0 = Math.min(...starts);
  const t1 = Math.max(...ends);
  return t1 > t0 ? { t0, t1 } : null;
}

/** 分钟 → `6h42m` / `42m`（`—` 表示没有） */
export function fmtSleepDur(min: number | null | undefined): string {
  if (min == null || !Number.isFinite(min) || min <= 0) return '—';
  const total = Math.round(min);
  const h = Math.floor(total / 60);
  const m = total - h * 60;
  return h ? `${h}h${String(m).padStart(2, '0')}m` : `${m}m`;
}

/**
 * 夜间卡片头的一行摘要（计划 §7 的形状）：
 *   `睡眠 23:31 → 06:58 · 6h42m · 深 62m · REM 82m · 来源 Apple Watch`
 *
 * 信息层级是刻意的：**先时间区间、再总时长、再关键分期、最后来源**。
 * 浅睡/清醒不进这一行（它们在阶梯图里看得见，塞进来只会变成一串数字），
 * 但 `staged = false` 的夜会明写「未分期」—— 那正是数据事实，不能省略成一片安静。
 */
export function sleepSummary(night: SleepNight | null | undefined): string {
  if (!night) return '';
  const parts: string[] = [];
  const a = isoMs(night.sleepStart) ?? isoMs(night.inBedStart);
  const b = isoMs(night.sleepEnd) ?? isoMs(night.inBedEnd);
  if (a != null && b != null) parts.push(`睡眠 ${shHm(a)} → ${shHm(b)}`);
  const dur = fmtSleepDur(night.tstMin);
  if (dur !== '—') parts.push(dur);
  if (night.staged) {
    const deep = posMin(night.deepMin);
    const rem = posMin(night.remMin);
    if (deep != null) parts.push(`深 ${deep}m`);
    if (rem != null) parts.push(`REM ${rem}m`);
  } else {
    parts.push('未分期');
  }
  const src = (night.sourceName ?? '').trim() || (night.source ?? '').trim();
  if (src) parts.push(`来源 ${src}`);
  return parts.join(' · ');
}

// ---------------------------------------------------------------- 分期阶梯图

export interface SleepStagesInput {
  segments: SleepSeg[] | null | undefined;
  /** 夜窗（epoch ms），与 HRV 时间线用的是同一个窗口 */
  t0: number;
  t1: number;
  height?: number;
}

/** `renderItem` 需要的 ECharts 坐标换算（只用到 coord，收窄成结构类型好写） */
type CoordApi = { coord: (v: [number, number]) => number[] };

/**
 * 决定纵轴有哪几行，以及每个 k 落到哪一行（0 是最底）。
 *
 * 为什么行数不总是 4：没分期的夜（只有 inBed/asleepUnspecified/awake）如果硬画
 * 四行，会有三行永远空着 —— 那不是"数据少"，是**画法在撒谎**。所以：
 *   staged   → 深睡 / 浅睡 / REM / 清醒（苹果健康那四层）
 *   unstaged → 睡眠 / 清醒
 *   只有 inBed（连 asleep 段都没有，别的客户端可能这么发）→ 在床 / 清醒
 */
function hypnoRows(spans: SleepSpan[]): { rows: string[]; levelOf: (k: SleepK) => number | null } {
  const has = (ks: SleepK[]): boolean => spans.some((s) => ks.includes(s.k));
  const staged = has([3, 4, 5]);
  const asleep = has([1, 3, 4, 5]);

  if (staged) {
    // 深睡最底、清醒最顶（ECharts 类目轴 0 在底部，所以数组顺序就是"从下往上"）
    return {
      rows: ['深睡', '浅睡', 'REM', '清醒'],
      levelOf: (k) => (k === 4 ? 0 : k === 3 || k === 1 ? 1 : k === 5 ? 2 : k === 2 ? 3 : null),
    };
  }
  if (asleep) {
    return {
      rows: ['睡眠', '清醒'],
      levelOf: (k) => (k === 1 || k === 3 || k === 4 || k === 5 ? 0 : k === 2 ? 1 : null),
    };
  }
  return {
    rows: ['在床', '清醒'],
    levelOf: (k) => (k === 0 ? 0 : k === 2 ? 1 : null),
  };
}

/** 阶梯图里的一根杆（一段分期）或一条竖向连线（换段时的跳变） */
type HypnoItem =
  | { kind: 'bar'; a: number; b: number; k: SleepK; row: number }
  | { kind: 'link'; x: number; from: number; to: number };

/**
 * 分期阶梯图（苹果健康那种「清醒/REM/浅睡/深睡」四层阶梯）。
 *
 * 为什么用阶梯而不是并排色带：色带只能回答"这一夜睡了多少"，回答不了
 * **"什么时候睡到多深"** —— 而看板要做的正是把睡眠和 ECG 对齐。阶梯图的
 * 纵轴是有序的（清醒→深睡），一眼能看出夜里醒了几次、深睡集中在哪个时段。
 *
 * 实现：一条 `custom` 系列画所有色块（按 k 上色），另一条 `silent` 的 custom 系列
 * 画换段处的竖线 —— 竖线必须 `silent`，否则鼠标移到连线上会弹出空 tooltip。
 *
 * 时间轴与 HRV 图共用 `[t0, t1)` 和同样的左右内边（66/18），所以两块图的
 * **同一像素列 = 同一时刻**，这是这张图存在的唯一理由。
 */
export function chartSleepHypnogram(input: SleepStagesInput): EcOption {
  const { t0, t1 } = input;
  const spans = sleepStageSpans(input.segments, t0, t1);
  if (!spans.length) return emptyOption('这一夜没有睡眠分期');

  const { rows, levelOf } = hypnoRows(spans);
  const height = input.height ?? SLEEP_HYPNOGRAM_H;

  const items: HypnoItem[] = [];
  let prevRow: number | null = null;
  for (const s of spans) {
    const row = levelOf(s.k);
    if (row == null) continue;
    if (prevRow != null && prevRow !== row) {
      // 换段：在边界处画一条竖线，把上下两行连起来（苹果健康同款）
      items.push({ kind: 'link', x: s.t0, from: prevRow, to: row });
    }
    items.push({ kind: 'bar', a: s.t0, b: s.t1, k: s.k, row });
    prevRow = row;
  }
  const bars = items.filter((it): it is Extract<HypnoItem, { kind: 'bar' }> => it.kind === 'bar');
  const links = items.filter((it): it is Extract<HypnoItem, { kind: 'link' }> => it.kind === 'link');
  if (!bars.length) return emptyOption('这一夜没有睡眠分期');

  /** 行高（px）：类目轴上相邻两行中心的距离 */
  const rowHeight = (api: CoordApi): number => {
    if (rows.length < 2) return Math.max(10, height * 0.3);
    return Math.abs(api.coord([t0, 0])[1] - api.coord([t0, 1])[1]) || 16;
  };

  /** 一根杆占行高的 56%（留白给竖线），两端圆角，苹果健康那个观感 */
  const barItem = (params: { dataIndex: number }, api: CoordApi): unknown => {
    const it = bars[params.dataIndex];
    if (!it) return null;
    const x0 = api.coord([it.a, it.row])[0] ?? 0;
    const x1 = api.coord([it.b, it.row])[0] ?? 0;
    const cy = api.coord([it.a, it.row])[1] ?? 0;
    // 行高 56%，但**封顶 34px**：未分期的夜只有两行，行高会翻倍，不封顶就变成
    // 两条粗肥的色块，和苹果健康那种细台阶完全不是一回事。
    const h = Math.min(34, Math.max(6, rowHeight(api) * 0.56));
    return {
      type: 'rect',
      // 段与段之间不留缝（同一分期的连续段本来就该连成一根）
      shape: { x: x0, y: cy - h / 2, width: Math.max(1, x1 - x0), height: h, r: h / 3 },
      style: { fill: SLEEP_STAGE_COLOR[it.k] },
    };
  };

  /** 竖线用 1.5px 细线，颜色取"目标行"的色相再淡化，避免像数据 */
  const linkItem = (params: { dataIndex: number }, api: CoordApi): unknown => {
    const it = links[params.dataIndex];
    if (!it) return null;
    const x = api.coord([it.x, 0])[0] ?? 0;
    const y0 = api.coord([it.x, it.from])[1] ?? 0;
    const y1 = api.coord([it.x, it.to])[1] ?? 0;
    return {
      type: 'line',
      shape: { x1: x, y1: y0, x2: x, y2: y1 },
      style: { stroke: '#A7B3C2', lineWidth: 2 },
    };
  };

  return {
    animation: false,
    grid: [{ left: 66, right: 18, top: 8, bottom: 8, height: Math.max(56, height - 16) }],
    xAxis: [
      {
        type: 'time',
        gridIndex: 0,
        min: t0,
        max: t1,
        boundaryGap: false,
        axisLine: { lineStyle: { color: '#E2E8F0' } },
        axisTick: { show: false },
        // 时间标签不画：下面紧贴的 HRV 图有同一条时间轴，重复两遍只是噪音
        axisLabel: { show: false },
        splitLine: { show: false },
      },
    ],
    yAxis: [
      {
        gridIndex: 0,
        type: 'category',
        data: rows,
        axisLine: { show: false },
        axisTick: { show: false },
        axisLabel: { fontSize: 10, color: '#64748B', margin: 8 },
        splitLine: { show: false },
        // 左侧竖排标签占住 66 px 那条"纵轴沟"，和下面 HRV 的 `ms` 在同一条线上
        name: '分期',
        nameLocation: 'middle',
        nameRotate: 90,
        nameGap: 48,
        nameTextStyle: { fontSize: 10, color: '#94A3B8' },
      },
    ],
    tooltip: {
      trigger: 'item',
      confine: true,
      backgroundColor: 'rgba(255,255,255,0.98)',
      borderColor: '#E2E8F0',
      borderWidth: 1,
      padding: [8, 12],
      textStyle: { color: '#0F172A', fontSize: 12 },
      extraCssText: 'box-shadow:0 10px 28px rgba(15,23,42,.10);border-radius:10px;',
      formatter: (p: unknown): string => sleepTooltip(p, bars),
    },
    series: [
      {
        name: '_sleep_link',
        type: 'custom',
        xAxisIndex: 0,
        yAxisIndex: 0,
        renderItem: linkItem,
        data: links.map((it) => ({ value: [it.x, it.from, it.to] })),
        silent: true,
        z: 1,
        animation: false,
      },
      {
        name: '睡眠分期',
        type: 'custom',
        xAxisIndex: 0,
        yAxisIndex: 0,
        renderItem: barItem,
        data: bars.map((it) => ({ value: [it.a, it.b, it.k] })),
        z: 2,
        animation: false,
      },
    ],
  };
}

/** 阶梯图 tooltip：`03:12 → 03:26 · 深睡 · 14m`（时间范围 + 分期名 + 时长） */
function sleepTooltip(raw: unknown, bars: Extract<HypnoItem, { kind: 'bar' }>[]): string {
  const p = (Array.isArray(raw) ? raw[0] : raw) as { dataIndex?: number; value?: unknown } | undefined;
  // 用 dataIndex 取闭包里的段（value 里的 k 在两条系列上语义不同，容易取错）
  if (typeof p?.dataIndex === 'number') {
    const it = bars[p.dataIndex];
    if (!it) return '';
    return `${shHm(it.a)} → ${shHm(it.b)} · ${SLEEP_STAGE_NAME[it.k]} · ${fmtSleepDur((it.b - it.a) / 60_000)}`;
  }
  const v = p?.value;
  if (!Array.isArray(v) || v.length < 3) return '';
  const a = Number(v[0]);
  const b = Number(v[1]);
  const k = Math.trunc(Number(v[2]));
  if (!Number.isFinite(a) || !Number.isFinite(b) || !(k >= 0 && k <= 5)) return '';
  return `${shHm(a)} → ${shHm(b)} · ${SLEEP_STAGE_NAME[k as SleepK]} · ${fmtSleepDur((b - a) / 60_000)}`;
}

// ---------------------------------------------------------------- 内部工具

function isoMs(v: string | null | undefined): number | null {
  if (!v) return null;
  const t = Date.parse(v);
  return Number.isFinite(t) ? t : null;
}

function posMin(v: number | null | undefined): number | null {
  if (v == null || !Number.isFinite(v) || v <= 0) return null;
  return Math.round(v);
}
