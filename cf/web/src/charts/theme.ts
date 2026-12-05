/**
 * 配色与口径常量。
 * 全部照抄 `nk2/pipeline/dashboard_st.py` 顶部与 `EC_COL`（第 414 行），
 * 改这里等于改口径 —— 和 Python 版必须逐字一致，否则两边图对不上。
 *
 * 图表 option 的形状直接照搬 Python 的 dict，不再用 ECharts 泛型复述一遍
 * （复述只会让「和 Python 对上没有」更难核对）；形状由浏览器实测保证。
 */
export type EcOption = Record<string, unknown>;

/** dashboard_st.py: EC_COL */
export const EC_COL = {
  hr: '#DC4C46',
  rmssd: '#0D9488',
  sdnn: '#7C5CFA',
  dfa: '#526D82',
  act: '#F59E0B',
  mute: '#94A3B8',
  dc: '#2563EB',
  ac: '#EA6A47',
} as const;

/** 1 min 数据：相邻点超过 2 min 就是缺口（dashboard_st.py: GAP_MIN） */
export const GAP_MIN = 2.0;
/** HRV 窗口 5 min 一个：>12 min 才断开（约 2 个窗） */
export const HRV_GAP_MIN = 12.0;

/** 静息门：mean_hr <= 100（自适应门来自 L2 daily.rest_hr_gate） */
export const HR_GATE = 100.0;
/** 静息门：n_nn >= 100 */
export const MIN_NN = 100;

/** 中性「高心率时段」阈值与最短长度 */
export const HIGH_HR = 100.0;
export const HIGH_HR_MIN = 20;

/** 呼吸率图纵轴固定 8–24 bpm（不随数据缩放） */
export const RSI_MIN = 8.0;
export const RSI_MAX = 24.0;

/** 7 d 基线：滚动窗长与最少有效日 */
export const BASE_SHORT = 7;
export const BASE_SHORT_NEED = 5;
/** 60 d 基线 */
export const BASE_LONG = 60;
export const BASE_LONG_NEED = 30;

/** 有效日：当日覆盖 >= 12 h */
export const COVER_HOURS_MIN = 12.0;

/** 夜窗固定 23:00 → 次日 07:00 */
export const NIGHT_START = 23;
export const NIGHT_END = 7;

/** Asia/Shanghai 无夏令时，固定 +8 h；比 Intl 快，且时间轴运算不需要时区库。 */
export const SH_OFFSET_MS = 8 * 3600_000;
export const DAY_MS = 86_400_000;

/** 本地日历日的 0 点（epoch ms） */
export function shDayStart(ms: number): number {
  return Math.floor((ms + SH_OFFSET_MS) / DAY_MS) * DAY_MS - SH_OFFSET_MS;
}

/** 本地日期字符串 YYYY-MM-DD */
export function shDayStr(ms: number): string {
  return new Date(ms + SH_OFFSET_MS).toISOString().slice(0, 10);
}

/** 某个本地日 00:00 的 epoch ms */
export function shDayStartOf(day: string): number {
  return Date.parse(day + 'T00:00:00+08:00');
}

/** 本地 hh:mm 字符串 */
export function shHm(ms: number): string {
  return new Date(ms + SH_OFFSET_MS).toISOString().slice(11, 16);
}

/** 本地 YYYY-MM-DD hh:mm */
export function shLocal(ms: number): string {
  return new Date(ms + SH_OFFSET_MS).toISOString().slice(0, 16).replace('T', ' ');
}
