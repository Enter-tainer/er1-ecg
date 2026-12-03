/* rpeak.h —— 流式 R 峰检测器（可移植 C99 + <math.h>，无第三方依赖）
 *
 * 严格对齐 bridge/rpeak.py 的 RPeakDetector（Pan–Tompkins 变体）：
 *
 *   1. 5–25 Hz 零相位 Butterworth 带通（3 阶，等价 scipy sosfiltfilt(sos)）
 *   2. 微分 → 平方 → 120 ms 滑动平均（QRS 能量包络）
 *   3. 包络上的局部极大，最小间距 = min_rr_ms（默认 300 ms）
 *   4. 自适应阈值 thr = median + 0.25*(p92 - median)，并抬到 p99*0.02 的地板
 *   5. 噪声门控：包络 p99/median < 4.5 视为"没有周期性 QRS"（纯噪声/导联悬空）→ 不出峰
 *   6. 回查带通信号的局部极大（±100 ms）并做抛物线插值，得到亚采样 R 峰位置
 *   7. RR 生理范围过滤：rr < 300 ms 判为伪峰丢弃；rr > 2000 ms 判为漏拍（该拍不产生 RR，
 *      但基准峰推进，避免误差累积）
 *   8. 每拍必须等 post_context（200 ms）的后续样本到齐才输出 ⇒ 固定 +200 ms 延迟，
 *      换来"流式结果与离线整段检测一致"
 *
 * 输出：逐拍 (rr_ms, peak_sample_index, hr_bpm)，peak_sample_index 是**绝对样本序号**
 * （从检测器创建/上一次 mark_gap 起算，带亚采样小数）。
 *
 * 内存：内部环形/线性缓冲 + 临时数组，总计约 24 KB（见 rpeak.c 顶部注释）。
 * 线程：无锁、非线程安全（BLE 回调串行调用即可）。
 */

#ifndef RPEAK_H
#define RPEAK_H

#ifdef __cplusplus
extern "C" {
#endif

/* -- 默认参数（与 bridge/rpeak.py 的 DEFAULT_* 一致；改这里即可调参） --------- */
#define RPD_DEFAULT_FS            125.0   /* ER1 实时波形采样率 Hz */
#define RPD_DEFAULT_BAND_LO       5.0     /* 带通下限 Hz */
#define RPD_DEFAULT_BAND_HI       25.0    /* 带通上限 Hz */
#define RPD_DEFAULT_ORDER         3       /* 带通阶数（→ 3 个二阶节） */
#define RPD_DEFAULT_INTEGRATION_MS 120.0  /* 微分平方后的滑动平均窗口 */
#define RPD_DEFAULT_MIN_RR_MS     300.0   /* 生理最短 RR（200 bpm） */
#define RPD_DEFAULT_MAX_RR_MS     2000.0  /* 生理最长 RR（30 bpm） */
#define RPD_DEFAULT_POST_CTX_MS   200.0   /* 每拍固定后置上下文（输出延迟） */
#define RPD_DEFAULT_PRE_CTX_MS    600.0   /* 搜索窗口前置上下文 */
#define RPD_DEFAULT_BUFFER_MS     6000.0  /* 内部保留的原始样本时长 */
#define RPD_DEFAULT_MIN_WINDOW_MS 400.0   /* 少于这么长不做检测 */
#define RPD_DEFAULT_NOISE_GATE    4.5     /* p99/median 噪声门限 */

typedef struct RPeakDetector RPeakDetector;

/** RR 回调：每产生一个 RR 调用一次。
 *
 *  @param ud                调用方上下文
 *  @param rr_ms             与上一拍的 RR（毫秒）
 *  @param peak_sample_index 本拍的绝对样本序号（四舍五入后的整数，便于和波形对齐）
 *  @param hr_bpm            瞬时心率 = 60000/rr_ms
 */
typedef void (*rpd_rr_cb)(void *ud, double rr_ms, long peak_sample_index, double hr_bpm);

/** 创建检测器（默认 125 Hz 参数）。失败返回 NULL。 */
RPeakDetector *rpd_new(void);
void rpd_free(RPeakDetector *d);

/** 喂一块样本，返回本次**新增**的 RR 条数；每条通过 cb 回调一次。
 *
 *  @param d          检测器
 *  @param mv         波形样本（mV 或 ADC 原始值均可：算法对幅度尺度不敏感）
 *  @param n          样本数
 *  @param sample_rate 采样率 Hz（传 0 表示沿用上次/默认 125）
 *  @param cb         RR 回调（可为 NULL，此时只累计 rpd_peak_count）
 *  @param ud         回调上下文
 *  @return 本次新增 RR 数（>=0）
 *
 *  注意：
 *   - 块内出现 NaN/Inf（设备 0x7FFF → NaN）会**整块作废并重置**检测器（与 Python 一致）；
 *   - 只有拿到"有 RR 语义的新峰"才回调；第一拍、漏拍（rr>max）不产生回调。
 */
int rpd_push(RPeakDetector *d, const float *mv, int n, int sample_rate,
             rpd_rr_cb cb, void *ud);

/** 标记数据不连续（断线重连 / aligner 报 gap）：清空状态，之后第一拍不再跨缺口算 RR。 */
void rpd_mark_gap(RPeakDetector *d);

/** 上一次检测窗口的噪声门控结论：1 = 有可用周期性 QRS，0 = 纯噪声/无信号。
 *  上层可用它决定是否降级为 HR-only（bridge/main.py 的 no_peak_timeout 策略）。 */
int rpd_signal_usable(const RPeakDetector *d);

/** 累计检出的 R 峰个数（含未产生 RR 的第一拍/漏拍）。 */
long rpd_peak_count(const RPeakDetector *d);

/** 累计喂入的样本数（绝对序号的下一个值）。 */
long rpd_samples_in(const RPeakDetector *d);

/** 统计：累计重置次数 / 缺口次数 / RR 过短被丢弃次数 / RR 过长（漏拍）次数。 */
unsigned rpd_stat_resets(const RPeakDetector *d);
unsigned rpd_stat_gaps(const RPeakDetector *d);
unsigned rpd_stat_rejected_short(const RPeakDetector *d);
unsigned rpd_stat_rejected_long(const RPeakDetector *d);

/** 清空状态与统计（等价于新建一个检测器，但保留内存）。 */
void rpd_reset(RPeakDetector *d);

#ifdef __cplusplus
}
#endif

#endif /* RPEAK_H */
