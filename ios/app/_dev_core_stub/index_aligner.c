#include "index_aligner.h"

#include <stdlib.h>

struct IndexAligner {
    int trust;   /* 1 = 按 firstIndex 对齐；0 = 累计计数模式 */
    uint32_t next; /* 下一个期望的绝对样本序号 */
    int64_t last_fi;
    int same_fi_streak;
    int started;
    /* 统计 */
    unsigned st_contiguous;
    unsigned st_overlap;
    unsigned st_duplicate;
    unsigned st_gap;
    unsigned st_count_mode;
};

IndexAligner *ia_new(void) {
    IndexAligner *a = (IndexAligner *)calloc(1, sizeof(*a));
    if (a == NULL) {
        return NULL;
    }
    a->trust = 1;
    a->last_fi = -1;
    return a;
}

void ia_free(IndexAligner *a) { free(a); }

uint32_t ia_last_index(const IndexAligner *a) { return a ? a->next : 0u; }

int ia_mode(const IndexAligner *a) { return (a && !a->trust) ? 1 : 0; }

void ia_reset(IndexAligner *a) {
    if (a == NULL) {
        return;
    }
    a->trust = 1;
    a->next = 0;
    a->last_fi = -1;
    a->same_fi_streak = 0;
    a->started = 0;
}

unsigned ia_stat_contiguous(const IndexAligner *a) { return a ? a->st_contiguous : 0u; }
unsigned ia_stat_overlap(const IndexAligner *a) { return a ? a->st_overlap : 0u; }
unsigned ia_stat_duplicate(const IndexAligner *a) { return a ? a->st_duplicate : 0u; }
unsigned ia_stat_gap(const IndexAligner *a) { return a ? a->st_gap : 0u; }
unsigned ia_stat_count_mode(const IndexAligner *a) { return a ? a->st_count_mode : 0u; }

void ia_reset_stats(IndexAligner *a) {
    if (a == NULL) {
        return;
    }
    a->st_contiguous = 0;
    a->st_overlap = 0;
    a->st_duplicate = 0;
    a->st_gap = 0;
    a->st_count_mode = 0;
}

static int ia__count_mode(IndexAligner *a, const float *mv, int n,
                          const float **out_mv, int *gap, int disc) {
    if (out_mv != NULL) {
        *out_mv = mv;
    }
    if (gap != NULL && disc) {
        *gap = 1;
    }
    a->started = 1;
    a->next += (uint32_t)n;
    return n;
}

int ia_push(IndexAligner *a, uint32_t first_index, const float *mv, int n,
            const float **out_mv, int *gap) {
    int64_t fi;
    int64_t delta;
    int64_t overlap;

    if (a == NULL) {
        return -2;
    }
    if (mv == NULL || n <= 0) {
        return -2;
    }
    if (a->trust == 0) {
        a->st_count_mode++;
        return ia__count_mode(a, mv, n, out_mv, gap, !a->started);
    }

    fi = (int64_t)first_index;

    /* 首块：以第一块的 firstIndex 起算，并让检测器重新起算 */
    if (!a->started) {
        a->started = 1;
        a->next = (uint32_t)(fi + n);
        a->last_fi = fi;
        if (out_mv != NULL) {
            *out_mv = mv;
        }
        if (gap != NULL) {
            *gap = 1;
        }
        a->st_contiguous++;
        return n;
    }

    /* firstIndex 连续 3 次不变 ⇒ 设备不维护全局序号，降级为累计计数 */
    if (a->last_fi == fi) {
        a->same_fi_streak++;
        if (a->same_fi_streak >= 3) {
            a->trust = 0;
            a->same_fi_streak = 0;
            a->st_count_mode++;
            return ia__count_mode(a, mv, n, out_mv, gap, 1);
        }
    } else {
        a->same_fi_streak = 0;
    }
    a->last_fi = fi;

    delta = fi - (int64_t)a->next;

    if (delta == 0) { /* 连续 */
        a->next += (uint32_t)n;
        if (out_mv != NULL) {
            *out_mv = mv;
        }
        a->st_contiguous++;
        return n;
    }

    if (delta > 0) { /* 跳号 = 缺口 */
        if (out_mv != NULL) {
            *out_mv = mv;
        }
        if (gap != NULL) {
            *gap = 1;
        }
        a->next = (uint32_t)(fi + n);
        a->st_gap++;
        return n;
    }

    /* delta < 0：重叠 / 重复 */
    overlap = -delta;
    if (overlap >= (int64_t)n) { /* 整块都是旧数据 */
        a->st_duplicate++;
        return -1;
    }
    a->next = (uint32_t)(fi + n);
    if (out_mv != NULL) {
        *out_mv = mv + (size_t)overlap;
    }
    a->st_overlap++;
    return (int)((int64_t)n - overlap);
}
