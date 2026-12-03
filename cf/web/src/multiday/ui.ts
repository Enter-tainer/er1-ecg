/**
 * multiday 的 DOM 小工具与「数字自证」片段（纯字符串 / SVG 构造，无 ECharts）。
 *
 * 所有数值统一走 `fmt()`：null/NaN 一律 `—`（绝不显示 0 冒充已计算，设计 §6.3）。
 */
import type { MetricFamily } from './queries';

export function must<T extends HTMLElement>(sel: string): T {
  const el = document.querySelector(sel);
  if (!el) throw new Error(`缺少 DOM 节点 ${sel}`);
  return el as T;
}

export function esc(s: unknown): string {
  return String(s).replace(
    /[&<>"]/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!,
  );
}

export function fmt(v: number | null | undefined, digits = 1): string {
  if (v == null || !Number.isFinite(v)) return '—';
  return v.toFixed(digits);
}

export function fmtSigned(v: number | null | undefined, digits = 1): string {
  if (v == null || !Number.isFinite(v)) return '—';
  const s = v.toFixed(digits);
  return v > 0 ? `+${s}` : s;
}

export function hexToRgb(hex: string): [number, number, number] {
  const h = hex.replace('#', '');
  return [
    parseInt(h.slice(0, 2), 16),
    parseInt(h.slice(2, 4), 16),
    parseInt(h.slice(4, 6), 16),
  ];
}

export function rgba(hex: string, alpha: number): string {
  const [r, g, b] = hexToRgb(hex);
  return `rgba(${r}, ${g}, ${b}, ${Math.max(0, Math.min(1, alpha)).toFixed(3)})`;
}

export const FAMILY_HEX: Record<MetricFamily, string> = {
  hr: '#DC4C46',
  hrv: '#0D9488',
  sdnn: '#7C5CFA',
  dc: '#2563EB',
  ac: '#EA6A47',
  amber: '#D97706',
  slate: '#526D82',
};

let sparkSeq = 0;

/**
 * 7 日 sparkline —— **平滑面积折线**（不是扁扁的柱条）。
 *
 * 为什么换掉柱状：卡片只有 ~30px 高时，柱条会被压成一排几乎等高的方块，
 * 看不出趋势；换成「渐变面积 + 细线 + 数据点」后，7 天走势一眼可读，
 * 也与本周/月趋势图的视觉语言一致（Apple Health 的指标卡就是这种）。
 *
 * 实现要点：
 *   - SVG 只画 path（线 + 面积），`vector-effect:non-scaling-stroke` 保证横向拉伸时线宽不变；
 *   - 数据点用**绝对定位的 DOM 圆点**（按百分比定位），避免非等比缩放把圆压成椭圆；
 *   - 缺日把路径断开（不跨缺口连线），缺日位置只留 tooltip，不画点；
 *   - 有参照值时画一条虚线（60d 基线 / 固定阈值），一眼看出「在线上还是线下」。
 */
export function sparklineArea(
  values: (number | null)[],
  opts: {
    color: string;
    titles?: string[];
    /** 固定值域（如覆盖 0–24 h）；不给就用数据 min/max */
    domain?: [number, number];
    digits?: number;
    unit?: string;
    /** 高亮哪一天（当前锚点日） */
    focusIndex?: number;
    /** 参照值：画一条虚线 */
    ref?: number | null;
    /** 每日分布带（q25–q75）：有就画成一条半透明缎带，线 = 中位 */
    bands?: ({ q1: number | null; q3: number | null } | null)[];
  },
): string {
  const digits = opts.digits ?? 1;
  const unit = opts.unit ?? '';
  const present = values.filter((v): v is number => v != null && Number.isFinite(v));
  let lo: number;
  let hi: number;
  if (opts.domain) {
    [lo, hi] = opts.domain;
  } else if (present.length) {
    lo = Math.min(...present);
    hi = Math.max(...present);
    const pad = (hi - lo) * 0.12 || Math.max(1, Math.abs(hi) * 0.05);
    lo -= pad;
    hi += pad;
  } else {
    lo = 0;
    hi = 1;
  }
  if (!(hi > lo)) hi = lo + 1;

  const W = 140;
  const H = 38;
  const PT = 4; // 顶部留白（点不被裁）
  const PB = 4;
  const n = 7;
  const xOf = (i: number) => (i + 0.5) * (W / n);
  const yOf = (v: number) =>
    PT + (1 - (v - lo) / (hi - lo)) * (H - PT - PB);

  // 连续段（null 断开，不跨缺口连线）
  const segs: { i: number; v: number }[][] = [];
  let cur: { i: number; v: number }[] = [];
  values.forEach((v, i) => {
    if (v != null && Number.isFinite(v)) cur.push({ i, v });
    else if (cur.length) {
      segs.push(cur);
      cur = [];
    }
  });
  if (cur.length) segs.push(cur);

  const smooth = (pts: { i: number; v: number }[]): string => {
    if (!pts.length) return '';
    const P = pts.map((p) => ({ x: xOf(p.i), y: yOf(p.v) }));
    let d = `M ${P[0]!.x.toFixed(1)} ${P[0]!.y.toFixed(1)}`;
    for (let k = 0; k < P.length - 1; k++) {
      const p0 = P[Math.max(0, k - 1)]!;
      const p1 = P[k]!;
      const p2 = P[k + 1]!;
      const p3 = P[Math.min(P.length - 1, k + 2)]!;
      const t = 0.85;
      const c1x = p1.x + ((p2.x - p0.x) / 6) * t;
      const c1y = p1.y + ((p2.y - p0.y) / 6) * t;
      const c2x = p2.x - ((p3.x - p1.x) / 6) * t;
      const c2y = p2.y - ((p3.y - p1.y) / 6) * t;
      d += ` C ${c1x.toFixed(1)} ${c1y.toFixed(1)}, ${c2x.toFixed(1)} ${c2y.toFixed(1)}, ${p2.x.toFixed(1)} ${p2.y.toFixed(1)}`;
    }
    return d;
  };

  // 分布带（q25–q75）：连续段画成多边形，缺日同样断开
  const bandPaths: string[] = [];
  if (opts.bands) {
    let seg: { i: number; q1: number; q3: number }[] = [];
    const flush = () => {
      if (seg.length >= 2) {
        const up = seg.map((p) => `${xOf(p.i).toFixed(1)},${yOf(p.q3).toFixed(1)}`);
        const down = seg
          .slice()
          .reverse()
          .map((p) => `${xOf(p.i).toFixed(1)},${yOf(p.q1).toFixed(1)}`);
        bandPaths.push(
          `<path d="M ${up.join(' L ')} L ${down.join(' L ')} Z" fill="${opts.color}" fill-opacity="0.14" stroke="none"></path>`,
        );
      }
      seg = [];
    };
    values.forEach((v, i) => {
      const b = opts.bands?.[i];
      if (v != null && Number.isFinite(v) && b?.q1 != null && b.q3 != null) {
        seg.push({ i, q1: b.q1, q3: b.q3 });
      } else {
        flush();
      }
    });
    flush();
  }

  const gid = `sg${++sparkSeq}`;
  const paths: string[] = [];
  for (const seg of segs) {
    const line = smooth(seg);
    const last = seg[seg.length - 1]!;
    const first = seg[0]!;
    const area =
      `${line} L ${xOf(last.i).toFixed(1)} ${H - PB} L ${xOf(first.i).toFixed(1)} ${H - PB} Z`;
    paths.push(
      `<path d="${area}" fill="url(#${gid})" stroke="none"></path>` +
        `<path d="${line}" fill="none" stroke="${opts.color}" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" vector-effect="non-scaling-stroke"></path>`,
    );
  }

  // 数据点：DOM 圆点（百分比定位，避免 SVG 非等比缩放变椭圆）
  const dots = values
    .map((v, i) => {
      const label = opts.titles?.[i] ?? '';
      if (v == null || !Number.isFinite(v)) return '';
      const left = (((i + 0.5) / n) * 100).toFixed(2);
      const top = ((yOf(v) / H) * 100).toFixed(2);
      const isFocus = opts.focusIndex === i;
      const isLast = i === values.map((x) => x != null).lastIndexOf(true);
      const cls = `md-sp-dot${isFocus ? ' focus' : ''}${isLast ? ' last' : ''}`;
      return (
        `<i class="${cls}" style="left:${left}%;top:${top}%;--dot:${opts.color}" ` +
        `title="${esc(label)} · ${fmt(v, digits)}${unit}"></i>`
      );
    })
    .join('');

  const refLine =
    opts.ref != null && Number.isFinite(opts.ref)
      ? `<b class="md-spark-ref" style="bottom:${(
          ((H - yOf(opts.ref)) / H) *
          100
        ).toFixed(1)}%" title="参照 ${fmt(opts.ref, digits)}${unit}"></b>`
      : '';

  return (
    `<span class="md-spark svg" role="img" aria-label="7 日趋势 sparkline" style="--accent:${opts.color}">` +
    refLine +
    `<svg viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" aria-hidden="true">` +
    `<defs><linearGradient id="${gid}" x1="0" y1="0" x2="0" y2="1">` +
    `<stop offset="0" stop-color="${opts.color}" stop-opacity="0.30"></stop>` +
    `<stop offset="1" stop-color="${opts.color}" stop-opacity="0.02"></stop>` +
    `</linearGradient></defs>` +
    bandPaths.join('') +
    paths.join('') +
    `</svg>${dots}</span>`
  );
}

/** 顺序色（值越高越深）：周节律热力图用 */
export function sequentialBg(v: number | null, lo: number, hi: number, hex: string): string {
  if (v == null || !Number.isFinite(v)) return '';
  const t = hi > lo ? Math.max(0, Math.min(1, (v - lo) / (hi - lo))) : 0.5;
  return rgba(hex, 0.08 + 0.66 * t);
}

/**
 * 相对参照的**三档**顺序色（view-design §5.2：低 / 典型 / 高，不做连续渐变以免过度解读）。
 * 返回底色与一个方向小箭头（只在超出典型范围时出现）；「高」不是「坏」，因此不用红绿。
 */
export function tierBg(
  v: number | null,
  q1: number | null,
  q3: number | null,
  hex: string,
): { bg: string; mark: '' | '↑' | '↓' } {
  if (v == null || q1 == null || q3 == null || !Number.isFinite(v)) return { bg: '', mark: '' };
  if (v > q3) return { bg: rgba(hex, 0.52), mark: '↑' };
  if (v < q1) return { bg: rgba(hex, 0.14), mark: '↓' };
  return { bg: rgba(hex, 0.3), mark: '' };
}

/** 发散色（相对参考值高低）：月历用；返回 { bg, ink } */
export function divergingBg(
  v: number | null,
  ref: number | null,
  span: number,
  below: string,
  above: string,
): { bg: string; ink: string; dir: -1 | 0 | 1 } {
  if (v == null || ref == null || !Number.isFinite(v)) return { bg: '', ink: '#9AA5B1', dir: 0 };
  const z = (v - ref) / (span > 0 ? span : 1);
  const a = 0.1 + Math.min(0.62, Math.abs(z) * 0.2);
  return z >= 0
    ? { bg: rgba(above, a), ink: '#3f3b52', dir: 1 }
    : { bg: rgba(below, a), ink: '#33496b', dir: -1 };
}

/** 「Δ vs 上周」文本 + 噪声带（非医学判断，只描述差异是否超过自身噪声） */
export function deltaText(
  delta: number | null,
  verdict: 'up' | 'down' | 'flat' | 'no-prev' | 'no-data' | 'thin',
  noise: number | null,
  unit: string,
  digits = 1,
  ns?: { cur: number; prev: number; need: number },
): { main: string; sub: string; cls: string } {
  if (verdict === 'no-data') return { main: '—', sub: '本周无可用值', cls: 'na' };
  if (verdict === 'no-prev') return { main: '—', sub: '上周无有效值，无法环比', cls: 'na' };
  if (verdict === 'thin') {
    const cur = ns ? `${ns.cur}/${ns.need}` : '—';
    const prev = ns ? `${ns.prev}/${ns.need}` : '—';
    return { main: '—', sub: `样本不足（本周 ${cur} · 上周 ${prev} 有效日），不比较`, cls: 'na' };
  }
  if (delta == null) return { main: '—', sub: '无对比', cls: 'na' };
  const arrow = delta > 0 ? '▲' : delta < 0 ? '▼' : '＝';
  const band = noise == null ? '' : `噪声带 ±${noise.toFixed(digits)} ${unit}`;
  if (verdict === 'flat') {
    return { main: `${arrow} ${fmtSigned(delta, digits)}`, sub: `在自身噪声带内（${band}）`, cls: 'flat' };
  }
  return { main: `${arrow} ${fmtSigned(delta, digits)}`, sub: `超噪声带（${band}）`, cls: 'move' };
}

/** 「每个数字都要能自证」的 footer 行 */
export function footLine(parts: string[]): string {
  return `<div class="md-foot">${parts.map((p) => `<span>${p}</span>`).join('<i>·</i>')}</div>`;
}
