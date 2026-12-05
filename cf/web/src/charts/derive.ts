/**
 * 图表数据准备（纯函数，无 DOM、无 IO）。
 * 每个函数都能在 `nk2/pipeline/dashboard_st.py` 找到对应的 Python 实现，注释里标了行号。
 */
import { DAY_MS, EC_COL, GAP_MIN, HIGH_HR, HIGH_HR_MIN, NIGHT_END, NIGHT_START, SH_OFFSET_MS } from './theme';
import type { Bout, Gap, HrRow, HrvRow, Span } from './types';

/** ECharts 的折线数据点：`[毫秒, 值]`；值为 null 时折线断开 */
export type Pair = [number, number | null];

function round(v: number, nd: number): number {
  const k = 10 ** nd;
  return Math.round(v * k) / k;
}

/**
 * dashboard_st.py `_pairs`（第 427 行）：遇到时间缺口插一个 null，让折线自然断开，
 * **绝不跨缺口连假线** —— 这是这个看板可信度的一部分（间隔 4.5 min 的两段不是一条曲线）。
 *
 * @param gapMin 超过多少分钟算缺口（1 min 数据用 GAP_MIN=2，5 min 窗口用 12）
 */
export function pairs<T>(
  rows: T[],
  tOf: (r: T) => number,
  vOf: (r: T) => number | null | undefined,
  gapMin: number = GAP_MIN,
  nd = 2,
): Pair[] {
  const out: Pair[] = [];
  let prev: number | null = null;
  for (const r of rows) {
    const t = tOf(r);
    if (!Number.isFinite(t)) continue;
    if (prev !== null && (t - prev) / 60_000 > gapMin) out.push([prev + 1, null]);
    const v = vOf(r);
    out.push([t, v == null || !Number.isFinite(v) ? null : round(v, nd)]);
    prev = t;
  }
  return out;
}

/** 数据里是否含 null（含 null 的序列不能开 lttb 采样，否则会跨缺口连线） */
export function hasNull(data: Pair[]): boolean {
  for (const d of data) if (d[1] === null) return true;
  return false;
}

/**
 * 长序列折线的性能选项：> 1200 点且不含 null 才开 lttb 采样。
 *
 * 为什么有条件：lttb 会丢点，如果序列里带 null（缺口标记），采样后可能把缺口抹掉、
 * 让两段不相邻的数据连成一条线 —— 那是在数据上撒谎。1 min × 24 h 只有 1440 点，
 * 本身不卡；真正长的序列（波形）走 Canvas（src/ecg.ts），不用 ECharts。
 */
export function perfOpts(data: Pair[]): Record<string, unknown> {
  if (data.length > 1200 && !hasNull(data)) return { sampling: 'lttb', showSymbol: false };
  return { showSymbol: false };
}

/**
 * dashboard_st.py `chart_day_echarts` 里的夜窗底纹（第 471–479 行）：
 * 逐日铺 23:00 → 次日 07:00，并裁到 [t0, t1)。
 */
export function nightSpans(t0: number, t1: number): Span[] {
  const out: Span[] = [];
  const day0 = Math.floor((t0 + SH_OFFSET_MS) / DAY_MS) * DAY_MS - SH_OFFSET_MS;
  for (let d = day0 - DAY_MS; d < t1 + DAY_MS; d += DAY_MS) {
    const n0 = d + NIGHT_START * 3600_000;
    const n1 = d + (24 + NIGHT_END) * 3600_000;
    const a = Math.max(n0, t0);
    const b = Math.min(n1, t1);
    if (a < b) out.push({ t0: a, t1: b });
  }
  return out;
}

/** dashboard_st.py `_mark_areas`（第 438 行） */
export function markAreas(spans: Span[], color: string, opacity: number): Record<string, unknown> {
  return {
    silent: true,
    itemStyle: { color, opacity },
    data: spans.map((s) => [{ xAxis: s.t0 }, { xAxis: s.t1 }]),
  };
}

/**
 * dashboard_st.py `high_hr_bouts`（第 178 行）：连续 >= minLen 个 1 min 点 HR > thr。
 * 这是对「心率持续偏高」这个测量事实的描述，**不是运动检测器**（没有加速度计）。
 */
export function highHrBouts(
  hr: HrRow[],
  thr: number = HIGH_HR,
  minLen: number = HIGH_HR_MIN,
): Bout[] {
  const out: Bout[] = [];
  const byRec = new Map<string, HrRow[]>();
  for (const r of hr) {
    const k = r.record_id ?? '';
    const arr = byRec.get(k);
    if (arr) arr.push(r);
    else byRec.set(k, [r]);
  }
  for (const [rid, rows] of byRec) {
    const g = rows.slice().sort((a, b) => a.t - b.t);
    const above = g.map((r) => (r.mean_hr ?? -Infinity) > thr);
    let i = 0;
    while (i < g.length) {
      if (!above[i]) {
        i++;
        continue;
      }
      let j = i;
      while (j + 1 < g.length && above[j + 1]) j++;
      if (j - i + 1 >= minLen) {
        const seg = g.slice(i, j + 1);
        out.push({
          t0: seg[0]!.t,
          t1: seg[seg.length - 1]!.t,
          minutes: j - i + 1,
          hr_med: median(seg.map((r) => r.mean_hr).filter((v): v is number => v != null)) ?? Number.NaN,
          hr_max: Math.max(...seg.map((r) => r.max_hr ?? Number.NEGATIVE_INFINITY)),
          record_id: rid,
        });
      }
      i = j + 1;
    }
  }
  return out;
}

/** dashboard_st.py `gaps`（第 207 行）：相邻 1 min 点间隔 > thrMin */
export function gaps(hr: HrRow[], thrMin: number = GAP_MIN): Gap[] {
  const s = hr.slice().sort((a, b) => a.t - b.t);
  const out: Gap[] = [];
  for (let i = 1; i < s.length; i++) {
    const d = (s[i]!.t - s[i - 1]!.t) / 60_000;
    if (d > thrMin) out.push({ t0: s[i - 1]!.t, t1: s[i]!.t, minutes: d });
  }
  return out;
}

/** 中位数（偶数个取中间两个的均值，和 pandas 一致） */
export function median(values: number[]): number | null {
  if (!values.length) return null;
  const s = values.slice().sort((a, b) => a - b);
  const mid = s.length >> 1;
  return s.length % 2 ? s[mid]! : (s[mid - 1]! + s[mid]!) / 2;
}

/**
 * dashboard_st.py 里 `rolling(win, min_periods).median()` 的等价实现。
 * 返回与输入等长的数组，前 win-1 个位置为 null（除非已满足 minPeriods）。
 */
export function rollingMedian(values: number[], win: number, minP = 3): (number | null)[] {
  const out: (number | null)[] = [];
  for (let i = 0; i < values.length; i++) {
    const from = Math.max(0, i - win + 1);
    const winVals = values.slice(from, i + 1);
    out.push(winVals.length >= Math.min(minP, win) ? median(winVals) : null);
  }
  return out;
}

/**
 * 静息门（dashboard_st.py:113）：`usable ∧ mean_hr <= gate ∧ n_nn >= MIN_NN`。
 * 三个条件都成立，这个 5 min 窗才「能拿来解释 HRV」。
 * gate 取 L2 daily 的 `rest_hr_gate`（个人自适应门），没有时退回 theme.HR_GATE。
 */
export function withGate(
  hrv: HrvRow[],
  gate: number,
  minNn: number,
): (HrvRow & { gate: boolean })[] {
  return hrv.map((r) => ({
    ...r,
    gate: !!r.usable && (r.mean_hr ?? Number.POSITIVE_INFINITY) <= gate && (r.n_nn ?? 0) >= minNn,
  }));
}

/** 一段区间里各类标记的摘要，给「今天发生了什么」侧栏用 */
export function summarizeDay(hr: HrRow[], bouts: Bout[], gps: Gap[], t0: number, t1: number) {
  const rows = hr.filter((r) => r.t >= t0 && r.t < t1);
  const gapsIn = gps.filter((g) => g.t1 > t0 && g.t0 < t1);
  return {
    nMin: rows.length,
    coveragePct: rows.length ? (100 * rows.length) / Math.max(1, (t1 - t0) / 60_000) : 0,
    longestGapMin: gapsIn.reduce((a, g) => Math.max(a, g.minutes), 0),
    bouts: bouts.filter((b) => b.t1 > t0 && b.t0 < t1),
    gaps: gapsIn,
  };
}

/** 供图表用的配色出口（避免各模块各写一份十六进制） */
export { EC_COL };
