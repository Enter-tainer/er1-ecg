/**
 * 图表入参的行类型 —— 每一列都对应 `data/metrics/*` 与 `data/events/*` 的真实列名
 * （schema 见 `docs/cloud-native-plan.md` §3 / `nk2/SPEC.md` §1.2–1.3）。
 *
 * 约定：`t` 一律是 **epoch 毫秒**（SQL 里用 `CAST(epoch_ms(ts) AS DOUBLE) AS t` 转好），
 * 不是 Date、不是微秒。ECharts 的 time 轴正好吃毫秒。
 */

/** `data/metrics/hr_1min` */
export interface HrRow {
  t: number;
  mean_hr: number | null;
  min_hr: number | null;
  max_hr: number | null;
  /**
   * 分钟内 HR 的 5% / 95% 分位（9 成区间）—— 波动带用这两列画，
   * 比 min_hr/max_hr 抗单拍伪差（极值会被一个错拍拉到 20 bpm）。
   *
   * 数据源列名是 `hr_p05` / `hr_p95`（SQL 里 `AS p05` / `AS p95` 映射到这两字段）。
   * **可选**：新列还没回填的历史数据没有它们（null），`dayPanels.ts` 会回退
   * min_hr/max_hr 画带、并且不在 tooltip 里冒充 p05/p95。
   */
  p05?: number | null;
  p95?: number | null;
  record_id?: string | null;
}

/** `data/metrics/hrv_5min`（只取看板要用的列） */
export interface HrvRow {
  t: number;
  n_nn: number | null;
  mean_hr: number | null;
  sdnn: number | null;
  rmssd: number | null;
  dfa_a1: number | null;
  dc_ms: number | null;
  ac_ms: number | null;
  usable: boolean | null;
  record_id?: string | null;
}

/** `data/metrics/hourly` */
export interface HourlyRow {
  t: number;
  mean_hr: number | null;
  min_hr: number | null;
  max_hr: number | null;
  rsp_bpm: number | null;
  n_beats?: number | null;
  pvc_like_count?: number | null;
  pac_like_count?: number | null;
  couplets?: number | null;
  triplets?: number | null;
  bigeminy_runs?: number | null;
  nsvt?: number | null;
  ectopic_count?: number | null;
  pause_count_gt2s?: number | null;
  record_id?: string | null;
}

/** `data/metrics/daily`（跨记录日表；列名见 nk2/SPEC.md §1.3） */
export interface DailyRow {
  t: number;
  /** YYYY-MM-DD（本地） */
  day: string;
  coverage_h: number | null;
  coverage_pct: number | null;
  /** 有效日：覆盖 >= 12 h（COVER_HOURS_MIN） */
  valid: boolean;
  mean_hr: number | null;
  night_hr_clock: number | null;
  rest_hr: number | null;
  rest_hr_gate: number | null;
  rmssd: number | null;
  sdnn: number | null;
  dfa_a1: number | null;
  rest_rmssd: number | null;
  rest_sdnn: number | null;
  rest_win_n?: number | null;
  rest_frac?: number | null;
  rsp_bpm_median: number | null;
  [k: string]: unknown;
}

/** `data/events`（只取画图要用的列） */
export interface EventRow {
  t: number;
  r_peak_index: number | null;
  rr_ms: number | null;
  is_nn: boolean | null;
  quality: number | null;
  rr_ratio_local: number | null;
  ectopic_class: string | null;
  missed_beat_suspect: boolean | null;
}

/** `data/signal`（L0） */
export interface SignalRow {
  t: number;
  adc: number;
  valid: boolean | null;
}

/** 一段时间区间（毫秒） */
export interface Span {
  t0: number;
  t1: number;
}

/** 高心率时段（由 hr_1min 派生，不是运动检测器） */
export interface Bout extends Span {
  minutes: number;
  hr_med: number;
  hr_max: number;
  record_id: string;
}

/** 数据缺口 */
export interface Gap extends Span {
  minutes: number;
}
