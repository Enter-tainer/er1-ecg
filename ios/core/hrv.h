/* hrv.h —— RR 序列的滚动 HRV 时域指标（RMSSD / SDNN / pNN50）
 *
 * 与 bridge/rpeak.py 的 hrv_metrics() 语义一致（只做时域指标：对 125 Hz 量化最不敏感，
 * 频域 LF/HF 需要 ≥2 min 且 RR 间隔均匀，桥刚跑起来时无意义，这里不做）。
 *
 * 实现方式：固定窗口的滚动 RR 环形缓冲（默认最近 300 拍 ≈ 5 min @60bpm）。
 * 每次 hrv_add() 后，统计函数按当前窗口内的 RR 重新计算（O(n)，n ≤ 300，代价可忽略），
 * 避免增量公式在"窗口滑出"时的累积误差。
 *
 * 线程：使用模块内静态状态（无锁、非线程安全），全局只有一路 RR 流，够用。
 * 做法对齐 SPEC §3（hrv_reset / hrv_add / hrv_rmssd / hrv_sdnn / hrv_pnn50 / hrv_count）。
 */

#ifndef HRV_H
#define HRV_H

#ifdef __cplusplus
extern "C" {
#endif

/** 滚动窗口容量（拍）。默认 300。 */
#define HRV_WINDOW_MAX 300

/** 清空窗口（重新开始统计时调用）。 */
void hrv_reset(void);

/** 加入一个 RR 间期（毫秒）。非有限值（NaN/Inf）或 <=0 的值会被忽略。 */
void hrv_add(double rr_ms);

/** RMSSD（ms）= sqrt(mean(diff(RR)^2))；样本 <2 时返回 NaN。 */
double hrv_rmssd(void);

/** SDNN（ms）= 样本标准差（ddof=1）；样本 <2 时返回 NaN。 */
double hrv_sdnn(void);

/** pNN50 = |diff(RR)| > 50 ms 的比例（0..1）；样本 <2 时返回 NaN。 */
double hrv_pnn50(void);

/** 当前窗口内有效 RR 个数。 */
int hrv_count(void);

/** 窗口内 RR 均值（ms）；无样本返回 NaN。 */
double hrv_mean_rr(void);

/** 窗口内平均心率（bpm）= 60000/mean_rr；无样本返回 NaN。 */
double hrv_mean_hr(void);

/** 最近一个 RR（ms）；无样本返回 NaN。 */
double hrv_last_rr(void);

#ifdef __cplusplus
}
#endif

#endif /* HRV_H */
