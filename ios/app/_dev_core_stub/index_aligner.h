/* index_aligner.h —— 按 firstIndex 去重叠 / 补缺口 / 丢重复块（可移植 C99）
 *
 * 与 bridge/er1_central.py 的 IndexAligner 逐行为准。真机行为尚未完全确定，
 * 所以这里同时容忍三种下发方式：
 *
 *   1. firstIndex 递增且连续  → 直接拼接（contiguous）
 *   2. firstIndex 递增但跳号  → 数据缺口：裁掉块首 gap 个样本？不——不裁，
 *                              整块透传并置 *gap=1，让上层调用 rpd_mark_gap()
 *                              （跨缺口算 RR 会错，必须让检测器重新起算）
 *   3. firstIndex 不增（重复窗口/设备不维护序号）
 *        - 与上一块完全重叠 → 整块丢弃（返回 <0，duplicate）
 *        - 部分重叠        → 裁掉重叠前缀再透传（overlap）
 *        - 连续 3 次 firstIndex 同值 → 判定设备不维护序号，自动降级为
 *          "累计计数模式"（count），此后只按块拼接，并置一次 gap=1
 *
 * 线程模型：无锁、非线程安全，单线程调用。
 */

#ifndef INDEX_ALIGNER_H
#define INDEX_ALIGNER_H

#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

typedef struct IndexAligner IndexAligner;

/** 创建对齐器；失败返回 NULL。 */
IndexAligner *ia_new(void);
void ia_free(IndexAligner *a);

/** 喂入一块样本（mV）。
 *
 *  @param a          对齐器
 *  @param first_index RtParam.first_index（该块首样本的全局序号）
 *  @param mv         样本数组（float，长度 n）
 *  @param n          样本数
 *  @param out_mv     [out] 指向「需要真正喂给 R 峰检测器」的样本（可能指向 mv 内部，
 *                     也可能是 mv+cut；**仅在下一次 ia_push 前有效**）
 *  @param gap        [out] 1 = 本次出现数据不连续（缺口/首块/降级），上层应调用 rpd_mark_gap()
 *  @return           >=0：输出样本数（= *out_mv 有效长度）
 *                    <0 ：整块忽略（值 -1 = 完全重复块；-2 = 空块）
 */
int ia_push(IndexAligner *a, uint32_t first_index, const float *mv, int n,
            const float **out_mv, int *gap);

/** 下一个期望的绝对样本序号（= 已输出样本总数，index 模式下由 firstIndex 推进）。 */
uint32_t ia_last_index(const IndexAligner *a);

/** 当前模式：0 = index（信任 firstIndex），1 = count（累计计数降级） */
int ia_mode(const IndexAligner *a);

/** 清空状态（断线重连后调用）。统计保留到 ia_reset_stats()。 */
void ia_reset(IndexAligner *a);

/* -- 统计（日志/验收用） -------------------------------------------------- */
unsigned ia_stat_contiguous(const IndexAligner *a);
unsigned ia_stat_overlap(const IndexAligner *a);
unsigned ia_stat_duplicate(const IndexAligner *a);
unsigned ia_stat_gap(const IndexAligner *a);
unsigned ia_stat_count_mode(const IndexAligner *a);
void ia_reset_stats(IndexAligner *a);

#ifdef __cplusplus
}
#endif

#endif /* INDEX_ALIGNER_H */
