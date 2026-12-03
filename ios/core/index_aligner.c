/* index_aligner.c —— 按 firstIndex 对齐（逐行为对齐 bridge/er1_central.py IndexAligner） */

#include "index_aligner.h"

#include <stdlib.h>
#include <string.h>

struct IndexAligner {
    int trust;          /* 1 = index 模式；0 = count 模式（降级后不再恢复，直到 reset） */
    uint32_t next;      /* 下一个期望的绝对样本序号 */
    int has_last_fi;
    uint32_t last_fi;
    int same_fi_streak;
    int started;

    unsigned st_contiguous;
    unsigned st_overlap;
    unsigned st_duplicate;
    unsigned st_gap;
    unsigned st_count_mode;
};

IndexAligner *ia_new(void)
{
    IndexAligner *a = (IndexAligner *)calloc(1, sizeof(*a));
    if (a == NULL) {
        return NULL;
    }
    a->trust = 1;
    a->next = 0;
    a->has_last_fi = 0;
    a->started = 0;
    return a;
}

void ia_free(IndexAligner *a)
{
    free(a);
}

void ia_reset(IndexAligner *a)
{
    if (a == NULL) {
        return;
    }
    a->next = 0;
    a->has_last_fi = 0;
    a->last_fi = 0;
    a->same_fi_streak = 0;
    a->started = 0;
    /* 注意：不恢复 trust（与 Python 不同——Python 的 reset() 也不恢复 _trust，
     * 降级是粘性的，直到调用方重新 new 一个对齐器）。 */
}

void ia_reset_stats(IndexAligner *a)
{
    if (a == NULL) {
        return;
    }
    a->st_contiguous = 0;
    a->st_overlap = 0;
    a->st_duplicate = 0;
    a->st_gap = 0;
    a->st_count_mode = 0;
}

int ia_push(IndexAligner *a, uint32_t first_index, const float *mv, int n,
            const float **out_mv, int *gap)
{
    int started_local;

    if (gap != NULL) {
        *gap = 0;
    }
    if (a == NULL || mv == NULL || n <= 0) {
        if (out_mv != NULL) {
            *out_mv = mv;
        }
        return -2; /* 空块 */
    }
    if (out_mv != NULL) {
        *out_mv = mv;
    }

    /* -- count 模式（设备不维护序号，或已降级） -------------------------- */
    if (!a->trust) {
        started_local = a->started;
        a->started = 1;
        if (!started_local) {
            a->st_count_mode += 1;
        }
        if (gap != NULL) {
            *gap = started_local ? 0 : 1;
        }
        a->next += (uint32_t)n;
        return n;
    }

    /* -- 首块：从 firstIndex 起算，并让检测器重新起算 ------------------- */
    if (!a->started) {
        a->started = 1;
        a->next = first_index + (uint32_t)n;
        a->has_last_fi = 1;
        a->last_fi = first_index;
        if (gap != NULL) {
            *gap = 1;
        }
        return n;
    }

    /* -- 检测 firstIndex 是否真的在递增（连续 3 次同值 → 降级 count） ---- */
    if (a->has_last_fi && first_index == a->last_fi) {
        a->same_fi_streak += 1;
        if (a->same_fi_streak >= 3) {
            a->trust = 0;
            a->same_fi_streak = 0;
            a->started = 1;
            a->st_count_mode += 1;
            a->next += (uint32_t)n;
            if (gap != NULL) {
                *gap = 1;
            }
            if (out_mv != NULL) {
                *out_mv = mv;
            }
            return n;
        }
    } else {
        a->same_fi_streak = 0;
    }
    a->has_last_fi = 1;
    a->last_fi = first_index;

    /* -- 与期望序号比较 -------------------------------------------------- */
    {
        long delta = (long)first_index - (long)a->next;

        if (delta == 0) {
            /* 连续：直接拼接 */
            a->st_contiguous += 1;
            a->next += (uint32_t)n;
            return n;
        }
        if (delta > 0) {
            /* 跳号 = 缺口：整块透传，但标记不连续（不要跨缺口算 RR） */
            a->st_gap += 1;
            a->next = first_index + (uint32_t)n;
            if (gap != NULL) {
                *gap = 1;
            }
            return n;
        }
        /* delta < 0：与上一块重叠 / 完全重复 */
        {
            uint32_t overlap = (uint32_t)(-delta);
            if (overlap >= (uint32_t)n) {
                /* 整个块都是旧的：丢弃 */
                a->st_duplicate += 1;
                if (out_mv != NULL) {
                    *out_mv = NULL;
                }
                return -1;
            }
            a->st_overlap += 1;
            a->next = first_index + (uint32_t)n;
            if (out_mv != NULL) {
                *out_mv = mv + overlap;
            }
            return n - (int)overlap;
        }
    }
}

uint32_t ia_last_index(const IndexAligner *a)
{
    return a ? a->next : 0;
}

int ia_mode(const IndexAligner *a)
{
    return (a != NULL && a->trust) ? 0 : 1;
}

unsigned ia_stat_contiguous(const IndexAligner *a) { return a ? a->st_contiguous : 0; }
unsigned ia_stat_overlap(const IndexAligner *a) { return a ? a->st_overlap : 0; }
unsigned ia_stat_duplicate(const IndexAligner *a) { return a ? a->st_duplicate : 0; }
unsigned ia_stat_gap(const IndexAligner *a) { return a ? a->st_gap : 0; }
unsigned ia_stat_count_mode(const IndexAligner *a) { return a ? a->st_count_mode : 0; }
