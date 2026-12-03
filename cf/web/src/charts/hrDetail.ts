/**
 * HR 面板的细粒度数据：**10 s 聚合** 与 **逐拍瞬时 HR**，全部从 `events`（RR）现算。
 *
 * ## 为什么只有 HR 能无限细分
 * RR 是**每一拍的真实测量**（`r_peak_ts` 还带 `r_peak_frac` 亚样本位置），所以
 * `60 / RR` 是测出来的瞬时心率，放大到单拍仍然有意义。
 *
 * HRV（RMSSD / SDNN / DFA α1）不一样：它们是**窗口统计量**，窗长就是它的分辨率。
 * 缩到比窗长更细只是把同一个数画宽（伪精度），所以那 4 个面板固定用 5 min 窗，
 * 不跟着缩放换档 —— 见 `dayPanels.ts`。
 *
 * ## 口径
 * 10 s 桶的 HR 用 `60 × (n−1) / (窗内末拍 − 首拍)`，和 1 min 表同一套算法
 * （都是"用首末拍的时间差反推平均心率"）。**不是**把各拍瞬时 HR 求平均 ——
 * 后者会被短 RR 低估，和 1 min/5 min 表口径不一致。
 * 桶内各拍瞬时 HR 的 min/max 另外作为波动带返回。
 */
import type { Pair } from './derive';

/** 一拍：时刻（epoch ms）+ 该拍之前那段 RR（ms，可能缺失） */
export interface BeatRow {
  t: number;
  rr: number | null;
}

/** 单拍瞬时 HR 的合理范围；落在这个外面基本是检峰伪差，直接丢掉（断线而不是画错） */
const HR_MIN = 20;
const HR_MAX = 300;

const BUCKET_MS = 10_000;
/** 连续多少个桶没有数据就算"缺口"，插 null 让折线断开（同 derive.pairs 的思路） */
const GAP_BUCKETS = 3;

function round1(v: number): number {
  return Math.round(v * 10) / 10;
}

function beatHr(b: BeatRow): number | null {
  const rr = b.rr;
  if (rr == null || !Number.isFinite(rr) || rr <= 0) return null;
  const hr = 60_000 / rr;
  return hr >= HR_MIN && hr <= HR_MAX ? hr : null;
}

/** 逐拍瞬时 HR：每拍一个点（`60 / RR`）。单日 24 h 约 9–11 万点，靠 lttb/Canvas 才画得动 */
export function beatHrSeries(beats: BeatRow[]): Pair[] {
  const out: Pair[] = [];
  let prevT: number | null = null;
  for (const b of beats) {
    const hr = beatHr(b);
    if (hr == null) continue;
    // 拍与拍之间超过 10 s 说明中间缺拍（掉连接），断开而不是连一条假线
    if (prevT != null && b.t - prevT > 10_000) out.push([prevT + 1, null]);
    out.push([b.t, round1(hr)]);
    prevT = b.t;
  }
  return out;
}

/**
 * 10 s 桶聚合。
 * @returns `line` 为桶的平均 HR（桶时间戳 = 桶左边界，与 1 min/5 min 表一致），
 *          `lo`/`hi` 为桶内单拍瞬时 HR 的最小/最大，画成波动带。
 */
export function bucket10s(beats: BeatRow[], bucketMs = BUCKET_MS): {
  line: Pair[];
  lo: Pair[];
  hi: Pair[];
} {
  const line: Pair[] = [];
  const lo: Pair[] = [];
  const hi: Pair[] = [];

  let key = Number.NaN;
  let prevKey: number | null = null;
  let firstT = 0;
  let lastT = 0;
  let n = 0;
  let loV = Number.POSITIVE_INFINITY;
  let hiV = Number.NEGATIVE_INFINITY;

  const flush = () => {
    if (!n) return;
    const t = key;
    if (n >= 2 && lastT > firstT) line.push([t, round1((60_000 * (n - 1)) / (lastT - firstT))]);
    // 只有一拍：算不出平均心率 —— 给 null 断线，不拿瞬时 HR 冒充
    else line.push([t, null]);
    if (loV < Number.POSITIVE_INFINITY) {
      lo.push([t, round1(loV)]);
      hi.push([t, round1(hiV)]);
    }
  };

  for (const b of beats) {
    const k = Math.floor(b.t / bucketMs) * bucketMs;
    if (k !== key) {
      flush();
      // 跨过好几个空桶 → 折线断开
      if (prevKey != null && k - prevKey > bucketMs * GAP_BUCKETS) {
        line.push([prevKey + 1, null]);
        lo.push([prevKey + 1, null]);
        hi.push([prevKey + 1, null]);
      }
      prevKey = key = k;
      n = 0;
      loV = Number.POSITIVE_INFINITY;
      hiV = Number.NEGATIVE_INFINITY;
    }
    if (!n) firstT = b.t;
    lastT = b.t;
    n++;
    const hr = beatHr(b);
    if (hr != null) {
      if (hr < loV) loV = hr;
      if (hr > hiV) hiV = hr;
    }
  }
  flush();

  // 带宽序列要和 base 等长：lo/hi 只在有效桶里 push，二者天然等长
  return { line, lo, hi };
}

/**
 * 当前缩放跨度该用哪一档 HR：
 *   ≥ 60 min → 1 min 聚合（库里的 `hr_1min`）
 *   ≥ 5 min  → 10 s 聚合（现算）
 *   < 5 min  → 逐拍（现算）
 */
export type HrMode = 'min1' | 'sec10' | 'beat';

export const MODE_1H_MS = 3_600_000;
export const MODE_5M_MS = 300_000;

export function pickHrMode(spanMs: number): HrMode {
  if (!Number.isFinite(spanMs)) return 'min1';
  if (spanMs >= MODE_1H_MS) return 'min1';
  if (spanMs >= MODE_5M_MS) return 'sec10';
  return 'beat';
}

export function hrModeLabel(mode: HrMode): string {
  return mode === 'min1' ? '1 min' : mode === 'sec10' ? '10 s' : '逐拍';
}
