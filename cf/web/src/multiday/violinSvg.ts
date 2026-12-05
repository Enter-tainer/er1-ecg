/**
 * 迷你小提琴（SVG 字符串）：KPI 卡 7 日小提琴行、周对照图的 7 列小多图都用它。
 *
 * 为什么不用 ECharts：卡片里只有 ~40px 高、周对照要 7 个等宽列（避免 5 个箱体铺满
 * 1300px 的空白），DOM/SVG 更好控制尺寸与布局；ECharts 仍用于月趋势（时间轴）。
 *
 * SVG 用 viewBox="0 0 100 100" + preserveAspectRatio="none" 横向拉伸，
 * 线宽用 vector-effect="non-scaling-stroke" 保持 1px。
 */
import type { DistStat } from './queries';
import { violinSamples } from './charts/violin';

export interface MiniViolinOpts {
  /** 同一张图里所有小提琴共用值域，保证可比 */
  domain: [number, number];
  color: string;
  /** 填充透明度（默认 0.30） */
  fillOpacity?: number;
  /** 是否画 IQR 白条 + 中位白线（默认画） */
  inner?: boolean;
  /** 参考虚线（如 60d 基线）；null 不画 */
  ref?: number | null;
  /** 缺数据时占位（true = 输出空态条） */
  showEmpty?: boolean;
}

function yOf(v: number, lo: number, hi: number, pad = 6): number {
  const h = 100 - pad * 2;
  const t = hi > lo ? (v - lo) / (hi - lo) : 0.5;
  return pad + (1 - Math.max(0, Math.min(1, t))) * h;
}

/**
 * 一条小提琴：density 宽度按当天峰值归一，形状能看出单峰/双峰/长尾。
 * 返回 `<svg>`；没有分布或窗口 <5 时返回淡色占位（不画假形状）。
 */
export function miniViolin(stats: DistStat | null | undefined, opts: MiniViolinOpts): string {
  const [lo, hi] = opts.domain;
  if (!stats || stats.n < 5) {
    return (
      `<svg class="md-vsvg empty" viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true">` +
      `<line x1="50" y1="20" x2="50" y2="80" stroke="#e3e7ec" stroke-width="1" stroke-dasharray="3 3" vector-effect="non-scaling-stroke"></line>` +
      `</svg>`
    );
  }
  const samples = violinSamples(stats.values, lo, hi, 28);
  const right: string[] = [];
  const left: string[] = [];
  for (const s of samples) {
    const y = yOf(s.y, lo, hi).toFixed(1);
    right.push(`${(50 + s.d * 46).toFixed(1)},${y}`);
    left.unshift(`${(50 - s.d * 46).toFixed(1)},${y}`);
  }
  const path = `M ${right.join(' L ')} L ${left.join(' L ')} Z`;
  const inner: string[] = [];
  if (opts.inner !== false && stats.q1 != null && stats.q3 != null && stats.median != null) {
    const y1 = yOf(stats.q1, lo, hi).toFixed(1);
    const y3 = yOf(stats.q3, lo, hi).toFixed(1);
    const ym = yOf(stats.median, lo, hi).toFixed(1);
    inner.push(
      `<line x1="50" y1="${y1}" x2="50" y2="${y3}" stroke="#fff" stroke-width="2.4" stroke-opacity=".85" vector-effect="non-scaling-stroke"></line>`,
      `<line x1="42" y1="${ym}" x2="58" y2="${ym}" stroke="#fff" stroke-width="1.6" stroke-opacity=".95" vector-effect="non-scaling-stroke"></line>`,
    );
  }
  let ref = '';
  if (opts.ref != null && Number.isFinite(opts.ref)) {
    const yr = yOf(opts.ref, lo, hi).toFixed(1);
    ref = `<line x1="4" y1="${yr}" x2="96" y2="${yr}" stroke="${opts.color}" stroke-width="1" stroke-dasharray="3 3" stroke-opacity=".5" vector-effect="non-scaling-stroke"></line>`;
  }
  return (
    `<svg class="md-vsvg" viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true">` +
    `<path d="${path}" fill="${opts.color}" fill-opacity="${opts.fillOpacity ?? 0.3}" stroke="${opts.color}" stroke-opacity=".65" stroke-width="1" vector-effect="non-scaling-stroke"></path>` +
    ref +
    inner.join('') +
    `</svg>`
  );
}

/** 7 日小提琴行（KPI 卡用）；φ = 每格一个，缺日占位，锚点格描边 */
export function violinWeekRow(
  statsByDay: (DistStat | null | undefined)[],
  opts: {
    domain: [number, number];
    color: string;
    focusIndex?: number;
    titles?: string[];
    labels?: string[];
    ref?: number | null;
  },
): string {
  const cells = Array.from({ length: 7 }, (_, i) => {
    const s = statsByDay[i] ?? null;
    const focus = opts.focusIndex === i ? ' focus' : '';
    const label = opts.labels?.[i] ?? '';
    const tip =
      s && s.n > 0
        ? `${opts.titles?.[i] ?? ''} · 中位 ${fmt1(s.median)} · IQR ${fmt1(s.q1)}–${fmt1(s.q3)}（n=${s.n} 窗）`
        : `${opts.titles?.[i] ?? ''} · 无有效窗`;
    return (
      `<span class="md-vcell${focus}" title="${tip}">` +
      miniViolin(s, { domain: opts.domain, color: opts.color, ref: opts.ref, fillOpacity: 0.26 }) +
      `<em>${label}</em></span>`
    );
  }).join('');
  return `<span class="md-vrow">${cells}</span>`;
}

/**
 * 左右对半的小提琴（周对照图）：左半 = 上周（灰），右半 = 本周（彩色）。
 * 同一天左右并排，中心线就是共同的中位轴；哪边没数据就只画另一边，
 * 并在 HTML 的列头/图例里写「无」——不画假形状。
 */
export function splitViolin(
  cur: DistStat | null | undefined,
  prev: DistStat | null | undefined,
  opts: {
    domain: [number, number];
    color: string;
    prevColor?: string;
  },
): string {
  const [lo, hi] = opts.domain;
  const prevColor = opts.prevColor ?? '#9AA5B1';
  const hasCur = !!cur && cur.n >= 5;
  const hasPrev = !!prev && prev.n >= 5;
  const halfW = 34;

  const fullPath = (stats: DistStat, color: string, opacity: number): string => {
    const samples = violinSamples(stats.values, lo, hi, 28);
    const right = samples.map(
      (s) => `${(50 + s.d * halfW).toFixed(1)},${yOf(s.y, lo, hi).toFixed(1)}`,
    );
    const left = samples
      .slice()
      .reverse()
      .map((s) => `${(50 - s.d * halfW).toFixed(1)},${yOf(s.y, lo, hi).toFixed(1)}`);
    return `<path d="M ${[...right, ...left].join(' L ')} Z" fill="${color}" fill-opacity="${opacity}" stroke="${color}" stroke-opacity=".6" stroke-width="1" vector-effect="non-scaling-stroke"></path>`;
  };

  const halfPath = (
    stats: DistStat,
    dir: -1 | 1,
    color: string,
    opacity: number,
  ): string => {
    const samples = violinSamples(stats.values, lo, hi, 28);
    const pts = samples.map(
      (s) => `${(50 + dir * s.d * halfW).toFixed(1)},${yOf(s.y, lo, hi).toFixed(1)}`,
    );
    return `<path d="M 50,4 L ${pts.join(' L ')} L 50,96 Z" fill="${color}" fill-opacity="${opacity}" stroke="${color}" stroke-opacity=".6" stroke-width="1" vector-effect="non-scaling-stroke"></path>`;
  };

  const inner = (stats: DistStat | null | undefined, x0: number, x1: number): string => {
    if (!stats || stats.n < 5 || stats.q1 == null || stats.q3 == null || stats.median == null)
      return '';
    const y1 = yOf(stats.q1, lo, hi).toFixed(1);
    const y3 = yOf(stats.q3, lo, hi).toFixed(1);
    const ym = yOf(stats.median, lo, hi).toFixed(1);
    return (
      `<line x1="${x0}" y1="${y1}" x2="${x1}" y2="${y1}" stroke="#fff" stroke-width="2" stroke-opacity=".75" vector-effect="non-scaling-stroke"></line>` +
      `<line x1="${x0}" y1="${y3}" x2="${x1}" y2="${y3}" stroke="#fff" stroke-width="2" stroke-opacity=".75" vector-effect="non-scaling-stroke"></line>` +
      `<line x1="${x0}" y1="${ym}" x2="${x1}" y2="${ym}" stroke="#fff" stroke-width="2.4" stroke-opacity=".95" vector-effect="non-scaling-stroke"></line>`
    );
  };

  let body: string;
  if (hasCur && hasPrev) {
    // 两边都有：左半上周、右半本周（split violin）
    body =
      halfPath(prev, -1, prevColor, 0.26) +
      halfPath(cur, 1, opts.color, 0.3) +
      `<line x1="50" y1="4" x2="50" y2="96" stroke="#c7d0da" stroke-width="1" vector-effect="non-scaling-stroke"></line>` +
      inner(prev, 30, 50) +
      inner(cur, 50, 70);
  } else if (hasCur) {
    // 只有本周：画完整小提琴（不画半条，避免看起来像被切掉）
    body = fullPath(cur, opts.color, 0.3) + inner(cur, 50 - halfW / 2, 50 + halfW / 2);
  } else if (hasPrev) {
    body = fullPath(prev, prevColor, 0.26) + inner(prev, 50 - halfW / 2, 50 + halfW / 2);
  } else {
    body = '';
  }

  return (
    `<svg class="md-vsvg split" viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true">` +
    body +
    `</svg>`
  );
}

function fmt1(v: number | null | undefined): string {
  return v == null || !Number.isFinite(v) ? '—' : v.toFixed(1);
}
