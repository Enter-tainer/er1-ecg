#include "rpeak.h"

#include <math.h>
#include <stdlib.h>
#include <string.h>

#define RP_BP_RING 128   /* 带通信号历史（用于细化峰位），125 Hz 下约 1 s */
#define RP_ENV_RING 250  /* 包络历史（用于 p99/median 统计），约 2 s */
#define RP_INTEG_MAX 64  /* 积分窗上限（0.12 s × 500 Hz 也够了） */
#define RP_REFRACTORY_MS 240.0
#define RP_NOISE_GATE_RATIO 4.5
#define RP_INTEGRATION_MS 120.0

struct RPeakDetector {
    int fs;
    int inited;

    /* 二级级联 RBJ 带通（11.2 Hz, Q≈0.56 → 约 5–25 Hz） */
    double b0, b1, b2, a1, a2;
    double s1x1, s1x2, s1y1, s1y2;
    double s2x1, s2x2, s2y1, s2y2;

    /* 5 点微分历史 */
    double h1, h2, h3, h4;
    double prev_bp[5]; /* 最近 5 个带通输出（0=最新） */

    /* 平方 + 滑动积分 */
    int W;
    int integ_pos;
    double integ_buf[RP_INTEG_MAX];
    double integ_sum;

    /* 带通环形缓冲（绝对值索引 1 对 1 存） */
    double bp_ring[RP_BP_RING];
    long bp_idx[RP_BP_RING];
    int bp_pos;
    long bp_count;

    /* 包络环形缓冲（p99/median 用） */
    double env_ring[RP_ENV_RING];
    int env_pos;
    long env_count;

    /* 包络局部极大值检测 */
    int have_e1;
    double e2, e1;
    long i1;

    /* 统计/门控 */
    double thr;
    double median;
    double p99;
    int usable;
    long stats_at;

    /* 峰 */
    long samples;      /* 下一个样本的绝对索引 */
    double last_peak_t; /* 上一个峰的时间（样本为单位，含插值小数） */
    int last_peak_set;
    long peak_count;
    int rr_in_call;

    /* 统计（与真实 core 的 rpd_stat_* 对应） */
    unsigned st_resets;
    unsigned st_gaps;
    unsigned st_short;
    unsigned st_long;
};

static void design_bp(double fs, double f0, double q, double *b0, double *b1,
                      double *b2, double *a1, double *a2) {    double w0 = 2.0 * M_PI * f0 / fs;
    double cw = cos(w0);
    double alpha = sin(w0) / (2.0 * q);
    double a0 = 1.0 + alpha;
    *b0 = alpha / a0;
    *b1 = 0.0;
    *b2 = -alpha / a0;
    *a1 = -2.0 * cw / a0;
    *a2 = (1.0 - alpha) / a0;
}

static double biquad(double x, double b0, double b1, double b2, double a1,
                     double a2, double *x1, double *x2, double *y1,
                     double *y2) {
    double y = b0 * x + b1 * (*x1) + b2 * (*x2) - a1 * (*y1) - a2 * (*y2);
    *x2 = *x1;
    *x1 = x;
    *y2 = *y1;
    *y1 = y;
    return y;
}

static int cmp_double(const void *pa, const void *pb) {
    double a = *(const double *)pa;
    double b = *(const double *)pb;
    if (a < b) {
        return -1;
    }
    if (a > b) {
        return 1;
    }
    return 0;
}

static void rp__ensure_init(RPeakDetector *d, int fs) {
    if (d->inited && d->fs == fs) {
        return;
    }
    d->fs = (fs > 0) ? fs : 125;
    d->inited = 1;
    /* 两级带通级联，中心频率取 sqrt(5*25)≈11.2 Hz，Q=f0/BW≈0.56 */
    design_bp((double)d->fs, 11.2, 0.56, &d->b0, &d->b1, &d->b2, &d->a1,
              &d->a2);
    d->W = (int)lround(RP_INTEGRATION_MS * (double)d->fs / 1000.0);
    if (d->W < 3) {
        d->W = 3;
    }
    if (d->W > RP_INTEG_MAX) {
        d->W = RP_INTEG_MAX;
    }
    memset(d->integ_buf, 0, sizeof(d->integ_buf));
    d->integ_pos = 0;
    d->integ_sum = 0.0;
    d->usable = 0;
    d->thr = 0.0;
}

RPeakDetector *rpd_new(void) {
    RPeakDetector *d = (RPeakDetector *)calloc(1, sizeof(*d));
    if (d == NULL) {
        return NULL;
    }
    d->fs = 125;
    rp__ensure_init(d, 125);
    return d;
}

void rpd_free(RPeakDetector *d) { free(d); }

void rpd_mark_gap(RPeakDetector *d) {
    if (d == NULL) {
        return;
    }
    /* 缺口后不跨缺口算 RR：等下一个峰重新建基准 */
    d->last_peak_set = 0;
    d->st_gaps++;
}

void rpd_reset(RPeakDetector *d) {
    long samples;
    unsigned resets;
    unsigned gaps;
    unsigned shrt;
    unsigned lng;
    if (d == NULL) {
        return;
    }
    samples = d->samples;
    resets = d->st_resets;
    gaps = d->st_gaps;
    shrt = d->st_short;
    lng = d->st_long;
    memset(d, 0, sizeof(*d));
    d->fs = 125;
    rp__ensure_init(d, 125);
    /* 绝对样本序号连续（上层用 peak_index 对齐波形）；统计清零 */
    d->samples = samples;
    (void)resets;
    (void)gaps;
    (void)shrt;
    (void)lng;
}

long rpd_samples_in(const RPeakDetector *d) {
    return (d == NULL) ? 0 : d->samples;
}

unsigned rpd_stat_resets(const RPeakDetector *d) {
    return (d == NULL) ? 0u : d->st_resets;
}

unsigned rpd_stat_gaps(const RPeakDetector *d) {
    return (d == NULL) ? 0u : d->st_gaps;
}

unsigned rpd_stat_rejected_short(const RPeakDetector *d) {
    return (d == NULL) ? 0u : d->st_short;
}

unsigned rpd_stat_rejected_long(const RPeakDetector *d) {
    return (d == NULL) ? 0u : d->st_long;
}

int rpd_signal_usable(const RPeakDetector *d) {
    return (d == NULL) ? 0 : d->usable;
}

long rpd_peak_count(const RPeakDetector *d) {
    return (d == NULL) ? 0 : d->peak_count;
}

static void rp__update_stats(RPeakDetector *d) {
    double tmp[RP_ENV_RING];
    long cnt;
    long i;
    long start;
    double med;
    double p99;
    int usable;
    double thr;

    cnt = d->env_count;
    if (cnt > RP_ENV_RING) {
        cnt = RP_ENV_RING;
    }
    if (cnt < 32) {
        d->usable = 0;
        return;
    }
    start = (d->env_count - cnt) % RP_ENV_RING; /* 最旧的位置 */
    for (i = 0; i < cnt; i++) {
        tmp[i] = d->env_ring[(start + i) % RP_ENV_RING];
    }
    qsort(tmp, (size_t)cnt, sizeof(double), cmp_double);
    med = tmp[cnt / 2];
    p99 = tmp[(long)(0.99 * (double)(cnt - 1))];
    usable = (med > 1e-12) && (p99 > 0.0) && (p99 / med >= RP_NOISE_GATE_RATIO);
    thr = med + 0.45 * (p99 - med);
    if (!(thr > 0.0)) {
        usable = 0;
    }
    d->median = med;
    d->p99 = p99;
    d->usable = usable;
    d->thr = thr;
}

static double rp__refine_peak(RPeakDetector *d, long i1) {
    long lo = i1 - (long)d->W - 6;
    long hi = i1 + 6;
    long oldest = d->bp_count - RP_BP_RING;
    long best_idx = i1;
    double best = -1.0;
    long k;

    if (lo < oldest) {
        lo = oldest;
    }
    if (hi > d->samples) {
        hi = d->samples;
    }
    if (hi < lo) {
        return (double)i1;
    }
    for (k = lo; k <= hi; k++) {
        long slot = k % RP_BP_RING;
        double v;
        if (d->bp_idx[slot] != k) {
            continue;
        }
        v = fabs(d->bp_ring[slot]);
        if (v > best) {
            best = v;
            best_idx = k;
        }
    }
    /* 抛物线插值（在 |bp| 上） */
    {
        long s0 = (best_idx - 1) % RP_BP_RING;
        long s1 = best_idx % RP_BP_RING;
        long s2 = (best_idx + 1) % RP_BP_RING;
        if (d->bp_idx[s0] == best_idx - 1 && d->bp_idx[s1] == best_idx &&
            d->bp_idx[s2] == best_idx + 1) {
            double y0 = fabs(d->bp_ring[s0]);
            double y1 = fabs(d->bp_ring[s1]);
            double y2 = fabs(d->bp_ring[s2]);
            double denom = y0 - 2.0 * y1 + y2;
            if (fabs(denom) > 1e-15) {
                double delta = 0.5 * (y0 - y2) / denom;
                if (delta > -1.0 && delta < 1.0) {
                    return (double)best_idx + delta;
                }
            }
        }
    }
    return (double)best_idx;
}

int rpd_push(RPeakDetector *d, const float *mv, int n, int sample_rate,
             rpd_rr_cb cb, void *ud) {
    int i;
    if (d == NULL || mv == NULL || n <= 0) {
        return 0;
    }
    /* 与真实 core 一致：块内出现 NaN/Inf（0x7FFF 无效哨兵）⇒ 整块作废并重置 */
    for (i = 0; i < n; i++) {
        if (!isfinite(mv[i])) {
            rpd_reset(d);
            d->st_resets++;
            return 0;
        }
    }
    rp__ensure_init(d, sample_rate);
    d->rr_in_call = 0;

    for (i = 0; i < n; i++) {
        long idx = d->samples;
        double x = (double)mv[i]; /* 上面已确保有限 */
        double bp;
        double der;
        double sq;
        double env;

        /* 1) 二阶带通（两级级联） */
        bp = biquad(x, d->b0, d->b1, d->b2, d->a1, d->a2, &d->s1x1, &d->s1x2,
                    &d->s1y1, &d->s1y2);
        bp = biquad(bp, d->b0, d->b1, d->b2, d->a1, d->a2, &d->s2x1, &d->s2x2,
                    &d->s2y1, &d->s2y2);
        d->prev_bp[4] = d->prev_bp[3];
        d->prev_bp[3] = d->prev_bp[2];
        d->prev_bp[2] = d->prev_bp[1];
        d->prev_bp[1] = d->prev_bp[0];
        d->prev_bp[0] = bp;

        /* 2) 5 点微分 */
        der = (2.0 * bp + d->h1 - d->h3 - 2.0 * d->h4) / 8.0;
        d->h4 = d->h3;
        d->h3 = d->h2;
        d->h2 = d->h1;
        d->h1 = bp;

        /* 3) 平方 + 滑动积分 */
        sq = der * der;
        d->integ_sum += sq - d->integ_buf[d->integ_pos];
        d->integ_buf[d->integ_pos] = sq;
        d->integ_pos = (d->integ_pos + 1) % d->W;
        env = d->integ_sum / (double)d->W;

        /* 4) 带通环形缓冲（细化峰位用） */
        d->bp_ring[idx % RP_BP_RING] = bp;
        d->bp_idx[idx % RP_BP_RING] = idx;
        d->bp_count++;

        /* 5) 包络历史 + 统计/门控 */
        d->env_ring[idx % RP_ENV_RING] = env;
        d->env_pos = (int)(idx % RP_ENV_RING);
        d->env_count++;
        if (d->env_count >= 125 && idx - d->stats_at >= 62) {
            d->stats_at = idx;
            rp__update_stats(d);
        }

        /* 6) 包络局部极大值 → 候选 R 峰（延迟 2 个样本判定） */
        if (d->have_e1 && d->e1 > d->e2 && d->e1 >= env) {
            double refractory = RP_REFRACTORY_MS * (double)d->fs / 1000.0;
            int ok = (d->usable && d->e1 > d->thr) ? 1 : 0;
            if (ok && d->last_peak_set) {
                double dt = (double)d->i1 - d->last_peak_t;
                if (dt < refractory) {
                    ok = 0; /* 不应期内的抖动，忽略 */
                }
            }
            if (ok) {
                double peak_t = rp__refine_peak(d, d->i1);
                if (d->last_peak_set) {
                    double rr =
                        (peak_t - d->last_peak_t) * 1000.0 / (double)d->fs;
                    if (rr < RPD_DEFAULT_MIN_RR_MS) {
                        d->st_short++; /* 伪峰：丢弃，不推进基准 */
                    } else if (rr > RPD_DEFAULT_MAX_RR_MS) {
                        d->st_long++; /* 漏拍：本次不出 RR，但基准推进 */
                        d->last_peak_t = peak_t;
                    } else if (rr > 0.0) {
                        double hr = 60000.0 / rr;
                        d->rr_in_call++;
                        if (cb != NULL) {
                            cb(ud, rr, (long)lround(peak_t), hr);
                        }
                        d->last_peak_t = peak_t;
                    }
                } else {
                    d->last_peak_t = peak_t;
                }
                d->last_peak_set = 1;
                d->peak_count++;
            }
        }

        /* 7) 推进局部极大值状态 */
        d->e2 = d->e1;
        d->e1 = env;
        d->i1 = idx;
        d->have_e1 = 1;

        d->samples++;
    }

    return d->rr_in_call;
}
