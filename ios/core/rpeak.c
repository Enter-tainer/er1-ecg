/* rpeak.c —— 流式 R 峰检测器：严格对齐 bridge/rpeak.py 的 RPeakDetector
 *
 * 数值与结构说明（为什么这么写）：
 *   Python 版的滤波是 scipy.signal.sosfiltfilt(butter(3,[5,25],'bandpass',output='sos'), x)：
 *   零相位（前向+反向各滤一遍）、奇对称边缘延拓、稳态初值 zi。这里用 double 复刻同一套数学：
 *
 *     模拟低通原型极点 → lp2bp（带宽/中心频率变换）→ 双线性变换 → 二阶节(SOS)
 *     再以 DF2T（直接 II 转置）形式做前向 + 反向滤波，两端各裁 edge 个样本。
 *
 *   已验证（见 tests/tools/ref_dsp.py 与 README「一致性」）：
 *     - Python 参考实现（同一算法的 numpy 手写版）与 scipy 1.18.1 的
 *       SOS 系数 / sosfilt_zi / sosfilt / sosfiltfilt **逐位相同**（max|diff| = 0.0）；
 *     - 本文件是那份参考实现的 C 移植，仅"二阶节配对顺序"可能与 scipy 的 zpk2sos(nearest)
 *       不同（数学上乘积传输函数相同），滤波输出的差异在 1e-15 相对量级。
 *
 * 与 scipy 的已知差异（详见 README「已知偏差」）：
 *   1. 二阶节的极点-零点配对/顺序不必与 scipy 逐节相同（乘积相同）；
 *   2. 包络滑动平均的求和顺序与 np.convolve 可能差 1-2 ulp（对 RR 无影响）；
 *   3. find_peaks 的 distance 选择在"包络值完全相等"（并列）时次序可能与 scipy 的
 *      不稳定 argsort 不同——真实连续信号几乎不出现完全相等的包络值；
 *   4. 缓冲区硬上限 RPD_BUF_CAP（1024 样本 ≈ 8.2 s）：Python 在长时间无峰时缓冲会无限增长，
 *      这里截断最旧样本；正常心电（持续有峰）时两者等价。
 *
 * 内存：每个检测器实例约 36 KB（4 个 1024 点 double 工作区 + 若干小数组）。
 */

#include "rpeak.h"

#include <math.h>
#include <stdlib.h>
#include <string.h>

/* ------------------------------------------------------------------ */
/* 编译期常量                                                          */
/* ------------------------------------------------------------------ */
#define RPD_BUF_CAP   1024      /* 原始样本缓冲 & 单窗口上限（样本） */
#define RPD_EDGE_MAX  32        /* filtfilt 边缘延拓上限（order=3 时 21） */
#define RPD_NSEC_MAX  6         /* 二阶节上限（order=3 bandpass → 3 节） */
#define RPD_CAND_MAX  600       /* 单窗口局部极大上限 */
#define RPD_RAW_MAX   96        /* 单窗口候选 R 峰上限（受 min_dist 限制，实际 ≤ 30） */

#ifndef M_PI
#define M_PI 3.14159265358979323846
#endif

/* ------------------------------------------------------------------ */
/* 复数（不依赖 <complex.h>，保证任何 C99 编译器都能编）                */
/* ------------------------------------------------------------------ */
typedef struct {
    double re;
    double im;
} rpd_cplx;

static rpd_cplx cplx_add(rpd_cplx a, rpd_cplx b)
{
    rpd_cplx r;
    r.re = a.re + b.re;
    r.im = a.im + b.im;
    return r;
}

static rpd_cplx cplx_mul(rpd_cplx a, rpd_cplx b)
{
    rpd_cplx r;
    r.re = a.re * b.re - a.im * b.im;
    r.im = a.re * b.im + a.im * b.re;
    return r;
}

static rpd_cplx cplx_div(rpd_cplx a, rpd_cplx b)
{
    rpd_cplx r;
    double den = b.re * b.re + b.im * b.im;
    r.re = (a.re * b.re + a.im * b.im) / den;
    r.im = (a.im * b.re - a.re * b.im) / den;
    return r;
}

/* 主值平方根（与 C99 csqrt 同定义） */
static rpd_cplx cplx_sqrt(rpd_cplx z)
{
    rpd_cplx r;
    double mag;
    if (z.im == 0.0) {
        if (z.re >= 0.0) {
            r.re = sqrt(z.re);
            r.im = 0.0;
        } else {
            r.re = 0.0;
            r.im = sqrt(-z.re);
        }
        return r;
    }
    mag = hypot(z.re, z.im);
    r.re = sqrt(0.5 * (mag + z.re));
    r.im = sqrt(0.5 * (mag - z.re));
    if (z.im < 0.0) {
        r.im = -r.im;
    }
    return r;
}

/* ------------------------------------------------------------------ */
/* 检测器                                                              */
/* ------------------------------------------------------------------ */
struct RPeakDetector {
    /* --- 参数（可调） --- */
    double fs;
    double band_lo, band_hi;
    int order;
    double integration_ms;
    double min_rr_ms, max_rr_ms;
    double post_ctx_ms, pre_ctx_ms, buffer_ms, min_window_ms;
    double noise_gate_ratio;

    /* --- 派生常量 --- */
    int n_sections;
    double sos[RPD_NSEC_MAX][6];   /* b0 b1 b2 1 a1 a2 */
    double zi[RPD_NSEC_MAX][2];    /* sosfilt_zi */
    int edge;                      /* filtfilt 边缘延拓长度 */
    int integ_w;                   /* 包络滑动平均窗宽 */
    int min_dist;                  /* find_peaks 最小间距（样本） */
    int post_ctx, pre_ctx, min_window, buffer_samples, half_search;
    int fp_min_len;                /* bandpass 的最小可滤长度 = 3*(2*nsec+1) */
    int derived_ok;

    /* --- 流式状态 --- */
    double buf[RPD_BUF_CAP];
    int buf_len;
    long buf_start;                /* buf[0] 的绝对样本序号 */
    long samples_in;               /* 累计喂入样本数 */
    int has_last_emit;
    double last_emit;              /* 上一个已输出峰的绝对亚采样序号 */
    int spki_valid;
    double spki;
    int last_usable;               /* 最近一次窗口的门控结论 */

    /* --- 统计（跨 reset 累计） --- */
    long peak_count;
    unsigned stat_resets, stat_gaps, stat_rej_short, stat_rej_long;

    /* --- 工作区 --- */
    double ext[RPD_BUF_CAP + 2 * RPD_EDGE_MAX + 8];
    double bp[RPD_BUF_CAP];
    double env[RPD_BUF_CAP];
    int cand[RPD_CAND_MAX];
    int order_idx[RPD_CAND_MAX];
    unsigned char keep[RPD_CAND_MAX];
    int dedup_idx[RPD_CAND_MAX];
    double dedup_h[RPD_CAND_MAX];
};

/* Python int(round(x))：银行家舍入（精确的 x.5 → 最近偶数），= rint 默认模式。
 * 这条很关键：search_ms=100 @125Hz → 12.5，Python 得 12，C 的 round() 会得 13。 */
static int py_round_int(double x)
{
    return (int)rint(x);
}

/* ------------------------------------------------------------------ */
/* 滤波器设计：butter(order, [lo,hi], 'bandpass', output='sos')        */
/* ------------------------------------------------------------------ */
static void design_filter(RPeakDetector *d)
{
    const double f_s = 2.0; /* scipy 归一化采样率：Nyquist = 1 */
    double nyq = d->fs * 0.5;
    double wn[2];
    double warped[2];
    double bw, wo;
    int N = d->order;
    int np = 0;
    int i, k;
    rpd_cplx p[2 * RPD_NSEC_MAX];
    rpd_cplx prod;
    rpd_cplx pairs[RPD_NSEC_MAX];
    int n_pairs;
    int n_real;
    double real_p[RPD_NSEC_MAX];

    if (nyq <= 0.0) {
        nyq = 62.5;
    }
    wn[0] = d->band_lo / nyq;
    wn[1] = d->band_hi / nyq;
    if (wn[0] < 1e-4) {
        wn[0] = 1e-4;
    }
    if (wn[0] > 0.999) {
        wn[0] = 0.999;
    }
    if (wn[1] > 0.999) {
        wn[1] = 0.999;
    }
    if (wn[1] < wn[0] + 1e-4) {
        wn[1] = wn[0] + 1e-4;
    }

    /* 预畸变：warped = 2*fs*tan(pi*w/fs)，fs=2 ⇒ 4*tan(pi*w/2) */
    warped[0] = 2.0 * f_s * tan(M_PI * wn[0] / f_s);
    warped[1] = 2.0 * f_s * tan(M_PI * wn[1] / f_s);
    bw = warped[1] - warped[0];
    wo = sqrt(warped[0] * warped[1]);

    if (N < 1) {
        N = 1;
    }
    if (N > RPD_NSEC_MAX) {
        N = RPD_NSEC_MAX;
    }

    /* 1) 模拟低通原型极点：p = -exp(i*pi*m/(2N)), m = -N+1, -N+3, ..., N-1 */
    for (k = 0; k < N; k++) {
        double m = (double)(-N + 1 + 2 * k);
        double th = M_PI * m / (2.0 * (double)N);
        rpd_cplx pl;
        rpd_cplx q, q2, disc, sd;
        pl.re = -cos(th);
        pl.im = -sin(th);
        /* 2) lp2bp：q = p*bw/2；p_bp = q ± sqrt(q² - wo²) */
        q.re = pl.re * bw / 2.0;
        q.im = pl.im * bw / 2.0;
        q2 = cplx_mul(q, q);
        disc.re = q2.re - wo * wo;
        disc.im = q2.im;
        sd = cplx_sqrt(disc);
        p[np++] = cplx_add(q, sd);
        {
            rpd_cplx neg = {-sd.re, -sd.im};
            p[np++] = cplx_add(q, neg);
        }
    }

    /* 3) 双线性变换：p_z = (4 + p)/(4 - p)，同时累计 prod(4 - p) 求增益 */
    prod.re = 1.0;
    prod.im = 0.0;
    {
        const double fs2 = 2.0 * f_s; /* = 4.0 */
        for (i = 0; i < np; i++) {
            rpd_cplx four_minus_p;
            rpd_cplx num, den;
            four_minus_p.re = fs2 - p[i].re;
            four_minus_p.im = -p[i].im;
            prod = cplx_mul(prod, four_minus_p);
            num.re = fs2 + p[i].re;
            num.im = p[i].im;
            den.re = fs2 - p[i].re;
            den.im = -p[i].im;
            p[i] = cplx_div(num, den);
        }
    }

    /* k = bw^N * Re(4^N / prod) = bw^N * 4^N * Re(prod) / |prod|² */
    {
        double gain_bw = pow(bw, (double)N);
        double gain_4 = pow(4.0, (double)N);
        double mag2 = prod.re * prod.re + prod.im * prod.im;
        double gain = (mag2 > 0.0) ? (gain_bw * gain_4 * prod.re / mag2) : (gain_bw * gain_4);

        /* 4) 极点分组：共轭对（im>0）与实极点 */
        n_pairs = 0;
        n_real = 0;
        for (i = 0; i < np; i++) {
            if (p[i].im > 1e-12) {
                if (n_pairs < RPD_NSEC_MAX) {
                    pairs[n_pairs++] = p[i];
                }
            } else if (fabs(p[i].im) <= 1e-12) {
                if (n_real < RPD_NSEC_MAX) {
                    real_p[n_real++] = p[i].re;
                }
            }
        }
        /* 按角度升序（离 z=+1 越近越靠前）排极点对 */
        for (i = 1; i < n_pairs; i++) {
            rpd_cplx key = pairs[i];
            double ka = atan2(key.im, key.re);
            int j = i - 1;
            while (j >= 0 && atan2(pairs[j].im, pairs[j].re) > ka) {
                pairs[j + 1] = pairs[j];
                j--;
            }
            pairs[j + 1] = key;
        }
        d->n_sections = 0;
        for (i = 0; i < n_pairs && d->n_sections < RPD_NSEC_MAX; i++) {
            int si = d->n_sections++;
            double re = pairs[i].re;
            double im = pairs[i].im;
            double b0, b1, b2;
            /* 零点分配（阶梯式）：总数保证 N 个 +1、N 个 -1；
             * 各节乘积 = k*(z-1)^N*(z+1)^N，与 scipy 的配对等价（只是因子顺序不同） */
            if (n_pairs == 1) {
                b0 = 1.0;
                b1 = 0.0;
                b2 = -1.0;
            } else if (i == 0) {
                b0 = 1.0;
                b1 = -2.0;
                b2 = 1.0;
            } else if (i == n_pairs - 1) {
                b0 = 1.0;
                b1 = 2.0;
                b2 = 1.0;
            } else {
                b0 = 1.0;
                b1 = 0.0;
                b2 = -1.0;
            }
            d->sos[si][0] = b0;
            d->sos[si][1] = b1;
            d->sos[si][2] = b2;
            d->sos[si][3] = 1.0;
            d->sos[si][4] = -2.0 * re;
            d->sos[si][5] = re * re + im * im;
        }
        /* 实极点两两配对（order 为偶数时出现） */
        for (i = 0; i + 1 < n_real && d->n_sections < RPD_NSEC_MAX; i += 2) {
            int si = d->n_sections++;
            double p1 = real_p[i];
            double p2 = real_p[i + 1];
            d->sos[si][0] = 1.0;
            d->sos[si][1] = 0.0;
            d->sos[si][2] = -1.0;
            d->sos[si][3] = 1.0;
            d->sos[si][4] = -(p1 + p2);
            d->sos[si][5] = p1 * p2;
        }
        if (d->n_sections == 0) {
            /* 兜底：单位增益直通（不应该发生） */
            memset(d->sos[0], 0, sizeof(d->sos[0]));
            d->sos[0][0] = 1.0;
            d->sos[0][3] = 1.0;
            d->n_sections = 1;
        }
        /* 总增益放进第一节（与 scipy "put gain in first sos" 一致） */
        d->sos[0][0] *= gain;
        d->sos[0][1] *= gain;
        d->sos[0][2] *= gain;
    }

    /* 5) sosfilt_zi：阶跃响应的稳态初值 */
    {
        double scale = 1.0;
        for (i = 0; i < d->n_sections; i++) {
            const double *b = d->sos[i];
            double sb = b[0] + b[1] + b[2];
            double sa = 1.0 + b[4] + b[5];
            double y_inf = (sa != 0.0) ? sb / sa : 0.0;
            double d1 = b[1] - y_inf * b[4];
            double d2 = b[2] - y_inf * b[5];
            d->zi[i][0] = scale * (d1 + d2);
            d->zi[i][1] = scale * d2;
            scale *= y_inf;
        }
    }

    /* 6) 派生常量（全部用 Python 的银行家舍入） */
    {
        int nz_b2 = 0, nz_a2 = 0;
        int ntaps;
        for (i = 0; i < d->n_sections; i++) {
            if (d->sos[i][2] == 0.0) {
                nz_b2++;
            }
            if (d->sos[i][5] == 0.0) {
                nz_a2++;
            }
        }
        ntaps = 2 * d->n_sections + 1 - (nz_b2 < nz_a2 ? nz_b2 : nz_a2);
        d->edge = ntaps * 3;
        if (d->edge < 0) {
            d->edge = 0;
        }
        d->fp_min_len = 3 * (2 * d->n_sections + 1);
    }

    d->integ_w = py_round_int(d->integration_ms * d->fs / 1000.0);
    if (d->integ_w < 1) {
        d->integ_w = 1;
    }
    d->min_dist = py_round_int(d->min_rr_ms * d->fs / 1000.0);
    if (d->min_dist < 1) {
        d->min_dist = 1;
    }
    d->post_ctx = py_round_int(d->post_ctx_ms * d->fs / 1000.0);
    d->pre_ctx = py_round_int(d->pre_ctx_ms * d->fs / 1000.0);
    d->buffer_samples = py_round_int(d->buffer_ms * d->fs / 1000.0);
    if (d->buffer_samples < d->pre_ctx + d->post_ctx) {
        d->buffer_samples = d->pre_ctx + d->post_ctx;
    }
    if (d->buffer_samples > RPD_BUF_CAP) {
        d->buffer_samples = RPD_BUF_CAP;
    }
    d->min_window = py_round_int(d->min_window_ms * d->fs / 1000.0);
    if (d->min_window < 8) {
        d->min_window = 8;
    }
    d->half_search = py_round_int(100.0 * d->fs / 1000.0);
    if (d->half_search < 1) {
        d->half_search = 1;
    }
    d->derived_ok = 1;
}

/* ------------------------------------------------------------------ */
/* sosfilt（DF2T，就地）；zi 会被更新                                   */
/* ------------------------------------------------------------------ */
static void sosfilt_inplace(const RPeakDetector *d, double *x, int n, double zi[][2])
{
    int i, s;
    for (i = 0; i < n; i++) {
        double v = x[i];
        for (s = 0; s < d->n_sections; s++) {
            const double *b = d->sos[s];
            double z0 = zi[s][0];
            double z1 = zi[s][1];
            double y = b[0] * v + z0;
            zi[s][0] = b[1] * v - b[4] * y + z1;
            zi[s][1] = b[2] * v - b[5] * y;
            v = y;
        }
        x[i] = v;
    }
}

static void reverse_inplace(double *x, int n)
{
    int i;
    for (i = 0; i < n / 2; i++) {
        double t = x[i];
        x[i] = x[n - 1 - i];
        x[n - 1 - i] = t;
    }
}

/* 零相位带通：等价 scipy.signal.sosfiltfilt(sos, x)（padtype='odd', padlen=None） */
static void bandpass_filtfilt(const RPeakDetector *d, const double *x, int n, double *out)
{
    int edge = d->edge;
    int i;
    int ext_len = n + 2 * edge;
    double *ext = (double *)d->ext; /* 工作区（const 方法里作为 scratch 使用） */
    double zi[RPD_NSEC_MAX][2];
    const int ext_cap = (int)(sizeof(d->ext) / sizeof(d->ext[0]));

    if (n <= 0) {
        return;
    }
    /* Python bandpass(): 序列太短就原样返回（不做滤波） */
    if (n < d->fp_min_len || n <= edge || ext_len > ext_cap) {
        memcpy(out, x, (size_t)n * sizeof(double));
        return;
    }

    /* odd 延拓：左 2*x[0]-x[edge..1]；右 2*x[n-1]-x[n-2..n-edge-1] */
    for (i = 0; i < edge; i++) {
        ext[i] = 2.0 * x[0] - x[edge - i];
    }
    memcpy(ext + edge, x, (size_t)n * sizeof(double));
    for (i = 0; i < edge; i++) {
        ext[edge + n + i] = 2.0 * x[n - 1] - x[n - 2 - i];
    }

    /* 前向：zi = sosfilt_zi * ext[0] */
    for (i = 0; i < d->n_sections; i++) {
        zi[i][0] = d->zi[i][0] * ext[0];
        zi[i][1] = d->zi[i][1] * ext[0];
    }
    sosfilt_inplace(d, ext, ext_len, zi);

    /* 反向：先整体反转，zi = sosfilt_zi * y[末尾] */
    reverse_inplace(ext, ext_len);
    for (i = 0; i < d->n_sections; i++) {
        zi[i][0] = d->zi[i][0] * ext[0];
        zi[i][1] = d->zi[i][1] * ext[0];
    }
    sosfilt_inplace(d, ext, ext_len, zi);
    reverse_inplace(ext, ext_len);

    /* 裁两端 */
    memcpy(out, ext + edge, (size_t)n * sizeof(double));
}

/* ------------------------------------------------------------------ */
/* 小工具：排序 + 分位数（numpy 语义）                                  */
/* ------------------------------------------------------------------ */
static int cmp_double(const void *pa, const void *pb)
{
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

/* numpy _lerp：t>=0.5 时用 b-(b-a)*(1-t)，否则 a+(b-a)*t（减少舍入误差） */
static double numpy_lerp(double a, double b, double t)
{
    double diff = b - a;
    if (t >= 0.5) {
        return b - diff * (1.0 - t);
    }
    return a + diff * t;
}

/* 已排序数组的线性插值分位数（np.percentile(..., method='linear')） */
static double percentile_sorted(const double *sorted, int n, double q)
{
    double idx, frac;
    int lo, hi;

    if (n <= 0) {
        return NAN;
    }
    if (n == 1) {
        return sorted[0];
    }
    idx = q / 100.0 * (double)(n - 1);
    lo = (int)floor(idx);
    if (lo < 0) {
        lo = 0;
    }
    if (lo > n - 1) {
        lo = n - 1;
    }
    hi = lo + 1;
    if (hi > n - 1) {
        hi = n - 1;
    }
    frac = idx - (double)lo;
    if (lo == hi) {
        return sorted[lo];
    }
    return numpy_lerp(sorted[lo], sorted[hi], frac);
}

static double median_sorted(const double *sorted, int n)
{
    if (n <= 0) {
        return NAN;
    }
    if (n % 2 == 1) {
        return sorted[(n - 1) / 2];
    }
    return (sorted[n / 2 - 1] + sorted[n / 2]) / 2.0;
}

/* ------------------------------------------------------------------ */
/* 局部极大（scipy _local_maxima_1d：严格极大，平台取中点）
 *
 * 这里的 i 推进语义必须逐字对齐 scipy（_peak_finding_utils.pyx）：
 *   - 确认是极大值时：i = i_ahead，随后循环尾统一 +1（跳过整个平台）；
 *   - 只是"在上升沿、还没到顶"时：i 只 +1。
 * 若在后者也跳到 i_ahead+1，会按奇偶跳过紧随其后的真峰——实测会均匀漏检
 * 约 20% 的 R 峰（这正是本文件历史 bug 的根因）。
 */
static int local_maxima_1d(const double *x, int n, int *out, int out_cap)
{
    int m = 0;
    int i = 1;
    int i_max = n - 1;

    if (n < 3) {
        return 0;
    }
    while (i < i_max) {
        if (x[i - 1] < x[i]) {
            int i_ahead = i + 1;
            while (i_ahead < i_max && x[i_ahead] == x[i]) {
                i_ahead++;
            }
            if (x[i_ahead] < x[i]) {
                if (m >= out_cap) {
                    return m;
                }
                out[m++] = (i + i_ahead - 1) / 2; /* (left+right)//2 */
                i = i_ahead;
            }
        }
        i++; /* 与 scipy 循环尾的 i += 1 一致 */
    }
    return m;
}

/* 稳定 argsort（按优先级升序，同值保持原下标升序）；n 很小，插入排序够用 */
static void stable_argsort_asc(const double *prio, int n, int *order)
{
    int i, j;
    for (i = 0; i < n; i++) {
        order[i] = i;
    }
    for (i = 1; i < n; i++) {
        int key = order[i];
        double kv = prio[key];
        j = i - 1;
        while (j >= 0 && prio[order[j]] > kv) {
            order[j + 1] = order[j];
            j--;
        }
        order[j + 1] = key;
    }
}

/* scipy _select_by_peak_distance：按优先级从高到低保留，去掉距离内的其它峰 */
static void select_by_peak_distance(const int *peaks, const double *prio, int n, int mindist,
                                    unsigned char *keep, int *order)
{
    int i;
    for (i = 0; i < n; i++) {
        keep[i] = 1;
    }
    stable_argsort_asc(prio, n, order);
    for (i = n - 1; i >= 0; i--) {
        int k = order[i];
        int j;
        if (!keep[k]) {
            continue;
        }
        for (j = k - 1; j >= 0 && (peaks[k] - peaks[j]) < mindist; j--) {
            keep[j] = 0;
        }
        for (j = k + 1; j < n && (peaks[j] - peaks[k]) < mindist; j++) {
            keep[j] = 0;
        }
    }
}

/* 三点抛物线顶点偏移（clamp ±0.5） */
static double parabolic_offset(double y0, double y1, double y2)
{
    double den = y0 - 2.0 * y1 + y2;
    double off;
    if (fabs(den) < 1e-9) {
        return 0.0;
    }
    off = 0.5 * (y0 - y2) / den;
    if (!isfinite(off)) {
        return 0.0;
    }
    if (off < -0.5) {
        off = -0.5;
    }
    if (off > 0.5) {
        off = 0.5;
    }
    return off;
}

/* ------------------------------------------------------------------ */
/* 状态清理（不碰统计）                                                */
/* ------------------------------------------------------------------ */
static void clear_state(RPeakDetector *d)
{
    d->buf_len = 0;
    d->buf_start = 0;
    d->has_last_emit = 0;
    d->last_emit = 0.0;
    d->spki_valid = 0;
    d->spki = 0.0;
    d->last_usable = 0;
}

/* ------------------------------------------------------------------ */
/* 生命周期                                                            */
/* ------------------------------------------------------------------ */
RPeakDetector *rpd_new(void)
{
    RPeakDetector *d = (RPeakDetector *)calloc(1, sizeof(*d));
    if (d == NULL) {
        return NULL;
    }
    d->fs = RPD_DEFAULT_FS;
    d->band_lo = RPD_DEFAULT_BAND_LO;
    d->band_hi = RPD_DEFAULT_BAND_HI;
    d->order = RPD_DEFAULT_ORDER;
    d->integration_ms = RPD_DEFAULT_INTEGRATION_MS;
    d->min_rr_ms = RPD_DEFAULT_MIN_RR_MS;
    d->max_rr_ms = RPD_DEFAULT_MAX_RR_MS;
    d->post_ctx_ms = RPD_DEFAULT_POST_CTX_MS;
    d->pre_ctx_ms = RPD_DEFAULT_PRE_CTX_MS;
    d->buffer_ms = RPD_DEFAULT_BUFFER_MS;
    d->min_window_ms = RPD_DEFAULT_MIN_WINDOW_MS;
    d->noise_gate_ratio = RPD_DEFAULT_NOISE_GATE;
    d->derived_ok = 0;
    design_filter(d);
    clear_state(d);
    d->peak_count = 0;
    d->samples_in = 0;
    d->stat_resets = 0;
    d->stat_gaps = 0;
    d->stat_rej_short = 0;
    d->stat_rej_long = 0;
    return d;
}

void rpd_free(RPeakDetector *d)
{
    free(d);
}

void rpd_reset(RPeakDetector *d)
{
    if (d == NULL) {
        return;
    }
    clear_state(d);
    d->peak_count = 0;
    d->samples_in = 0;
    d->stat_resets = 0;
    d->stat_gaps = 0;
    d->stat_rej_short = 0;
    d->stat_rej_long = 0;
}

void rpd_mark_gap(RPeakDetector *d)
{
    if (d == NULL) {
        return;
    }
    clear_state(d);
    d->stat_gaps += 1;
    d->stat_resets += 1;
}

/* 裁剪缓冲（对齐 Python _trim，另加 RPD_BUF_CAP 硬上限） */
static void rpd_trim(RPeakDetector *d)
{
    long abs_end = d->buf_start + d->buf_len;
    long keep_from = abs_end - d->buffer_samples;
    long cut;

    if (keep_from < d->buf_start) {
        keep_from = d->buf_start;
    }
    if (d->has_last_emit) {
        long ctx_from = (long)floor(d->last_emit) - d->pre_ctx;
        if (ctx_from < keep_from) {
            keep_from = ctx_from;
        }
        if (keep_from < d->buf_start) {
            keep_from = d->buf_start;
        }
    }
    if (keep_from > d->buf_start) {
        cut = keep_from - d->buf_start;
        if (cut >= d->buf_len) {
            d->buf_start = abs_end;
            d->buf_len = 0;
            return;
        }
        memmove(d->buf, d->buf + cut, (size_t)(d->buf_len - cut) * sizeof(double));
        d->buf_start = keep_from;
        d->buf_len -= (int)cut;
    }
    /* 硬上限：长时间无峰时 Python 缓冲会无限增长，这里截断最旧样本 */
    if (d->buf_len > RPD_BUF_CAP) {
        cut = d->buf_len - RPD_BUF_CAP;
        memmove(d->buf, d->buf + cut, (size_t)(d->buf_len - cut) * sizeof(double));
        d->buf_start += cut;
        d->buf_len -= (int)cut;
    }
}

/* ------------------------------------------------------------------ */
/* 窗口内的峰值检测（等价 bridge/rpeak.py _find_peaks_core）            */
/* ------------------------------------------------------------------ */
typedef struct {
    double idx;    /* 亚采样窗口内位置 */
    double amp;    /* 带通幅度（信噪参考） */
    double height; /* 包络峰高 */
} rpd_raw_peak;

static int find_peaks_core(RPeakDetector *d, const double *bp, const double *env, int n,
                           rpd_raw_peak *out, int out_cap)
{
    double *sorted = d->ext; /* 借用 ext 作为排序 scratch（filtfilt 已用完） */
    double med, p92, p99, thr, floor_v;
    int n_cand, n_dedup = 0, n_out = 0;
    int i;

    if (n < 8) {
        return 0;
    }

    /* 排序一次，供 median/p92/p99 共用 */
    memcpy(sorted, env, (size_t)n * sizeof(double));
    qsort(sorted, (size_t)n, sizeof(double), cmp_double);
    med = median_sorted(sorted, n);
    p92 = percentile_sorted(sorted, n, 92.0);
    p99 = percentile_sorted(sorted, n, 99.0);

    /* ---- signal_usable：p99/median >= 4.5（与 Python 一致，在窗口层用） ---- */
    if (n >= 16) {
        if (med <= 0.0) {
            d->last_usable = (p99 > 0.0) ? 1 : 0;
        } else {
            d->last_usable = ((p99 / med) >= d->noise_gate_ratio) ? 1 : 0;
        }
    }
    if (!d->last_usable) {
        return 0;
    }

    /* ---- adaptive_threshold = median + 0.25*(p92-median)，地板 p99*0.02 ---- */
    thr = med + 0.25 * (p92 - med);
    floor_v = p99 * 0.02;
    if (floor_v < 1e-12) {
        floor_v = 1e-12;
    }
    if (thr < floor_v) {
        thr = floor_v;
    }

    /* ---- find_peaks(env, distance=min_dist) ---- */
    n_cand = local_maxima_1d(env, n, d->cand, RPD_CAND_MAX);
    if (n_cand == 0) {
        return 0;
    }
    {
        double prio[RPD_CAND_MAX];
        for (i = 0; i < n_cand; i++) {
            prio[i] = env[d->cand[i]];
        }
        select_by_peak_distance(d->cand, prio, n_cand, d->min_dist, d->keep, d->order_idx);
    }
    /* 阈值筛选 */
    for (i = 0; i < n_cand; i++) {
        if (d->keep[i]) {
            double h = env[d->cand[i]];
            if (h > thr) {
                d->dedup_idx[n_dedup] = d->cand[i];
                d->dedup_h[n_dedup] = h;
                n_dedup++;
            }
        }
    }
    if (n_dedup == 0) {
        return 0;
    }
    /* 兜底去重：间距 < min_dist 时留包络高的 */
    {
        int w = 0;
        for (i = 0; i < n_dedup; i++) {
            if (w > 0 && (d->dedup_idx[i] - d->dedup_idx[w - 1]) < d->min_dist) {
                if (d->dedup_h[i] > d->dedup_h[w - 1]) {
                    d->dedup_idx[w - 1] = d->dedup_idx[i];
                    d->dedup_h[w - 1] = d->dedup_h[i];
                }
            } else {
                d->dedup_idx[w] = d->dedup_idx[i];
                d->dedup_h[w] = d->dedup_h[i];
                w++;
            }
        }
        n_dedup = w;
    }
    /* 回查带通局部极大 + 抛物线插值 */
    for (i = 0; i < n_dedup && n_out < out_cap; i++) {
        int c = d->dedup_idx[i];
        int lo = c - d->half_search;
        int hi = c + d->half_search + 1;
        int j, best;
        double bestv, off = 0.0;
        if (lo < 0) {
            lo = 0;
        }
        if (hi > n) {
            hi = n;
        }
        if (hi <= lo) {
            continue;
        }
        best = lo;
        bestv = bp[lo];
        for (j = lo + 1; j < hi; j++) {
            if (bp[j] > bestv) { /* 严格大于 → 等价 np.argmax 的"第一个最大值" */
                bestv = bp[j];
                best = j;
            }
        }
        if (best > 0 && best < n - 1) {
            off = parabolic_offset(bp[best - 1], bp[best], bp[best + 1]);
        }
        out[n_out].idx = (double)best + off;
        out[n_out].amp = bp[best];
        out[n_out].height = d->dedup_h[i];
        n_out++;
    }
    return n_out;
}

/* ------------------------------------------------------------------ */
/* 主入口                                                              */
/* ------------------------------------------------------------------ */
int rpd_push(RPeakDetector *d, const float *mv, int n, int sample_rate,
             rpd_rr_cb cb, void *ud)
{
    int i;
    int new_rr = 0;
    long now_abs;
    long w0_abs;
    int wn;

    if (d == NULL || mv == NULL || n <= 0) {
        return 0;
    }
    /* 采样率变化：重算系数并重置状态（Python 的 fs 固定；这里支持运行时改） */
    if (sample_rate > 0 && (double)sample_rate != d->fs) {
        d->fs = (double)sample_rate;
        d->derived_ok = 0;
        design_filter(d);
        clear_state(d);
    } else if (!d->derived_ok) {
        design_filter(d);
    }

    /* 追加到缓冲（超过硬上限时丢最旧的） */
    if (d->buf_len + n > RPD_BUF_CAP) {
        int need = d->buf_len + n - RPD_BUF_CAP;
        if (need > d->buf_len) {
            need = d->buf_len;
        }
        memmove(d->buf, d->buf + need, (size_t)(d->buf_len - need) * sizeof(double));
        d->buf_start += need;
        d->buf_len -= need;
    }
    for (i = 0; i < n; i++) {
        d->buf[d->buf_len + i] = (double)mv[i];
    }
    d->buf_len += n;
    d->samples_in += n;

    /* 无效样本（0x7FFF → NaN）：整块作废并重置（与 Python 一致） */
    for (i = 0; i < n; i++) {
        if (!isfinite((double)mv[i])) {
            clear_state(d);
            d->stat_resets += 1;
            return 0;
        }
    }

    now_abs = d->buf_start + d->buf_len - 1;
    if (!d->has_last_emit) {
        w0_abs = d->buf_start;
    } else {
        long ctx_from = (long)floor(d->last_emit) - d->pre_ctx;
        w0_abs = (ctx_from > d->buf_start) ? ctx_from : d->buf_start;
    }
    wn = (int)(d->buf_start + d->buf_len - w0_abs);
    if (wn < d->min_window) {
        rpd_trim(d);
        return 0;
    }
    if (wn > RPD_BUF_CAP) {
        wn = RPD_BUF_CAP;
    }

    /* 带通 → 包络 */
    bandpass_filtfilt(d, d->buf + (int)(w0_abs - d->buf_start), wn, d->bp);
    {
        double *sq = d->ext; /* filtfilt 已用完 ext，借用 */
        int w = d->integ_w;
        int s = (w - 1) / 2; /* numpy convolve 'same'：out[i] = sum_{j=i+s-w+1}^{i+s} */
        for (i = 0; i < wn; i++) {
            double dv = (i == 0) ? 0.0 : (d->bp[i] - d->bp[i - 1]);
            sq[i] = dv * dv;
        }
        if (w <= 1 || wn < w) {
            memcpy(d->env, sq, (size_t)wn * sizeof(double));
        } else {
            for (i = 0; i < wn; i++) {
                double acc = 0.0;
                int lo = i + s - (w - 1);
                int hi = i + s;
                int j;
                if (lo < 0) {
                    lo = 0;
                }
                if (hi > wn - 1) {
                    hi = wn - 1;
                }
                for (j = lo; j <= hi; j++) {
                    acc += sq[j];
                }
                d->env[i] = acc / (double)w;
            }
        }
    }

    {
        rpd_raw_peak raw[RPD_RAW_MAX];
        int n_raw = find_peaks_core(d, d->bp, d->env, wn, raw, RPD_RAW_MAX);

        if (n_raw > 0 && !d->spki_valid) {
            /* 与 Python 一致：只在第一次有候选峰时固定 spki（仅供 quality 参考） */
            double *sorted = d->ext;
            memcpy(sorted, d->env, (size_t)wn * sizeof(double));
            qsort(sorted, (size_t)wn, sizeof(double), cmp_double);
            d->spki = percentile_sorted(sorted, wn, 92.0);
            d->spki_valid = (d->spki != 0.0) ? 1 : 0;
        }

        for (i = 0; i < n_raw; i++) {
            double abs_idx = (double)w0_abs + raw[i].idx;
            double rr = NAN;
            double hr = NAN;

            /* 1) 必须晚于上一个已输出峰至少 min_dist（生理下限，同时天然去重） */
            if (d->has_last_emit && abs_idx < d->last_emit + (double)d->min_dist) {
                continue;
            }
            /* 2) 必须已经有 post_ctx 的后续样本（否则等下一块再判） */
            if (abs_idx > (double)now_abs - (double)d->post_ctx) {
                continue;
            }
            if (d->has_last_emit) {
                rr = (abs_idx - d->last_emit) / d->fs * 1000.0;
                if (rr < d->min_rr_ms) {
                    d->stat_rej_short += 1;
                    continue;
                }
                if (rr > d->max_rr_ms) {
                    /* 漏拍：不产生 RR（与 Python 一致），但推进基准，避免连锁拒绝。
                     * 上层可用 rpd_stat_rejected_long() 观察"检出峰但 RR 超上限"的计数，
                     * 与 rpd_signal_usable() 一起判断信号是否可信。 */
                    d->stat_rej_long += 1;
                    rr = NAN;
                    hr = NAN;
                } else {
                    hr = 60000.0 / rr;
                }
            }
            /* 每检出一个峰都推进基准并计数（含第一拍与漏拍），与 Python 一致 */
            d->peak_count += 1;
            d->last_emit = abs_idx;
            d->has_last_emit = 1;
            if (isfinite(rr)) {
                new_rr += 1;
                if (cb != NULL) {
                    cb(ud, rr, (long)llround(abs_idx), hr);
                }
            }
        }
    }

    rpd_trim(d);
    return new_rr;
}

/* ------------------------------------------------------------------ */
/* 查询                                                                */
/* ------------------------------------------------------------------ */
int rpd_signal_usable(const RPeakDetector *d)
{
    return d ? d->last_usable : 0;
}

long rpd_peak_count(const RPeakDetector *d)
{
    return d ? d->peak_count : 0;
}

long rpd_samples_in(const RPeakDetector *d)
{
    return d ? d->samples_in : 0;
}

unsigned rpd_stat_resets(const RPeakDetector *d) { return d ? d->stat_resets : 0; }
unsigned rpd_stat_gaps(const RPeakDetector *d) { return d ? d->stat_gaps : 0; }
unsigned rpd_stat_rejected_short(const RPeakDetector *d) { return d ? d->stat_rej_short : 0; }
unsigned rpd_stat_rejected_long(const RPeakDetector *d) { return d ? d->stat_rej_long : 0; }
