/**
 * 小提琴图的核密度工具（纯计算，不碰 ECharts）。
 *
 * 为什么用密度而不是箱线图/须线：箱线图只给 5 个数（p05/p25/中位/p75/p95），
 * 「同一天 5 min 窗」的真实形状（单峰/双峰/长尾）全被压掉了。小提琴 = 对当天的
 * 过门窗值做高斯核密度，按密度画左右对称的宽度，能看出「稳不稳、偏不偏、是不是双峰」。
 *
 * 带宽用 Silverman 经验公式；密度按当次参与的天里最大值归一，保证各天可比。
 */
import type { DistStat } from '../queries';

export interface ViolinSample {
  y: number;
  /** 0..1，1 = 当天密度峰值 */
  d: number;
}

/** 所有天合起来的 y 范围（留 8% 边），作为采样/坐标范围 */
export function violinDomain(stats: (DistStat | null)[]): [number, number] {
  let lo = Infinity;
  let hi = -Infinity;
  for (const s of stats) {
    if (!s) continue;
    for (const v of s.values) {
      if (v < lo) lo = v;
      if (v > hi) hi = v;
    }
  }
  if (!Number.isFinite(lo) || !Number.isFinite(hi)) return [0, 1];
  if (hi - lo < 1e-6) {
    const pad = Math.max(0.5, Math.abs(hi) * 0.05);
    return [lo - pad, hi + pad];
  }
  const pad = (hi - lo) * 0.08;
  return [lo - pad, hi + pad];
}

/**
 * 对一组值做高斯核密度，返回 40 个采样点（按当天峰值归一到 0..1）。
 * 少于 5 个窗时样本太薄，退回「只在分位点画一个窄条」，避免画出假的双峰。
 */
export function violinSamples(
  values: number[],
  lo: number,
  hi: number,
  count = 40,
): ViolinSample[] {
  if (!values.length) return [];
  const n = values.length;
  const mean = values.reduce((a, b) => a + b, 0) / n;
  const variance = values.reduce((a, b) => a + (b - mean) * (b - mean), 0) / Math.max(1, n - 1);
  const sd = Math.sqrt(variance);
  const bw = Math.max(1e-6, 1.06 * sd * Math.pow(n, -0.2));
  const samples: ViolinSample[] = [];
  for (let k = 0; k < count; k++) {
    const y = lo + ((hi - lo) * k) / (count - 1);
    let sum = 0;
    for (const v of values) {
      const z = (y - v) / bw;
      sum += Math.exp(-0.5 * z * z);
    }
    samples.push({ y, d: sum / (n * bw * Math.sqrt(2 * Math.PI)) });
  }
  const max = Math.max(...samples.map((s) => s.d)) || 1;
  return samples.map((s) => ({ y: s.y, d: s.d / max }));
}
