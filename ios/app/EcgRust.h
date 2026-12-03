/* EcgRust.h —— Rust 心电核（ecg-ffi）的 C 声明
 *
 * 对应 rust/ecg-ffi/src/lib.rs，静态库 libecg_ffi.a（aarch64-apple-ios）。
 *
 * 为什么要它：算法（R 峰检测 / RR / HRV）现在只有 Rust 一份实现，
 * ios/core/rpeak.c 与 hrv.c 不再参与运行。这样 iOS 的实时桥接
 * 与 `cargo test` 的 golden 对账共用同一套代码，不会两套实现慢慢漂移。
 *
 * 语义对齐旧的 C 接口：
 *   rpd_new / rpd_free            → ecg_stream_new / ecg_stream_free
 *   rpd_push + rpd_rr_cb 回调      → ecg_stream_push + ecg_stream_take_beats
 *   rpd_mark_gap                  → ecg_stream_mark_gap
 *   rpd_signal_usable             → ecg_stream_signal_usable
 *   rpd_peak_count                → ecg_stream_peak_count
 *   hrv_rmssd / hrv_sdnn / hrv_pnn50 → ecg_time_domain
 */

#ifndef ECG_RUST_H
#define ECG_RUST_H

#include <stdint.h>
#include <stddef.h>

#ifdef __cplusplus
extern "C" {
#endif

/** 逐拍结果；字段顺序/大小必须与 rust `EcgBeat` 完全一致。 */
typedef struct EcgBeat {
    double rr_ms;              /**< 与上一拍的 RR 间期（毫秒） */
    int64_t peak_sample_index; /**< 本拍绝对样本序号（四舍五入） */
    double hr_bpm;             /**< 瞬时心率 = 60000 / rr_ms */
    float peak_frac;           /**< 亚采样小数部分 */
    uint32_t _reserved;        /**< 对齐填充，忽略 */
} EcgBeat;

/** HRV 时域指标；不可用字段为 NaN。 */
typedef struct EcgTimeDomain {
    double mean_rr_ms;
    double sdnn_ms;
    double rmssd_ms;
    double pnn50;      /**< 百分比 0–100（注意：旧 hrv.c 是 0–1，需要自行相除） */
    double mean_hr_bpm;
    double min_hr_bpm;
    double max_hr_bpm;
    uint32_t n_nn;
    uint32_t _reserved;
} EcgTimeDomain;

/** 版本串（静态，无需释放）。 */
const char *ecg_version(void);

/** 创建流式检测器；sample_rate 传 0 用默认 125 Hz。失败返回 NULL。 */
void *ecg_stream_new(uint32_t sample_rate);

/** 释放检测器（NULL 安全）。 */
void ecg_stream_free(void *stream);

/** 喂一块样本。返回 0 成功；<0 出错（-1 句柄空 / -2 指针非法 / -3 panic）。 */
int32_t ecg_stream_push(void *stream, const float *mv, size_t n);

/** 取走新产生的 RR，最多 cap 条，返回写入条数（<0 出错）。 */
int32_t ecg_stream_take_beats(void *stream, EcgBeat *out, size_t cap);

/** 噪声门控：1 = 有可用周期性 QRS，0 = 纯噪声/无信号，-1 = 句柄空。 */
int32_t ecg_stream_signal_usable(void *stream);

/** 累计峰数（含第一拍与漏拍）；-1 = 句柄空。 */
int64_t ecg_stream_peak_count(void *stream);

/** 标记数据不连续（断线重连）：清空波形状态，之后第一拍不跨缺口算 RR。 */
void ecg_stream_mark_gap(void *stream);

/** HRV 时域指标（nn 已按 NN 过滤，单位 ms）。返回 0 成功；<0 出错。 */
int32_t ecg_time_domain(const double *nn, size_t n, EcgTimeDomain *out);

/** **带 NN 门控**的时域指标：直接喂检测器原样输出的 RR，筛选由 Rust 负责。
 *
 *  返回 1 = 窗口可用（out 已填）；0 = 被门控拒绝（out 全写 0）；<0 出错。
 *
 *  门控规则见 ecg-core::nn：范围 300–2000 ms → 中位数 ±20%（Malik）→
 *  保留率/范围保留率/半窗趋势 → 至少 45 拍。实时路径用它，避免各宿主
 *  各自实现一份过滤、各自漏一处。
 */
int32_t ecg_time_domain_gated(const double *rr_ms, size_t n, EcgTimeDomain *out);

#ifdef __cplusplus
}
#endif

#endif /* ECG_RUST_H */
