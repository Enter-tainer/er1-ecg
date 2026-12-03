/** DSP + 流式 R 峰检测 + 合成心电。与 bridge/rpeak.py 同参数、同结构、同顺序。 */
#include "er1_core.h"

#include <math.h>
#include <string.h>

#define ER1_PI 3.14159265358979f

/* ------------------------------------------------------- 滤波器系数（SOS） */

/** scipy.signal.butter(3, [5, 25], btype='bandpass', fs=125, output='sos') */
static const float SOS_125[3][6] = {
    {5.7890375409e-02f, 1.1578075082e-01f, 5.7890375409e-02f, 1.0f, -1.0735437865e+00f, 2.9052685673e-01f},
    {1.0f, 0.0f, -1.0f, 1.0f, -5.2758209312e-01f, 4.9170852207e-01f},
    {1.0f, -2.0f, 1.0f, 1.0f, -1.7629884919e+00f, 8.2631801018e-01f},
};
/** 同上，fs=128 */
static const float SOS_128[3][6] = {
    {5.4673634802e-02f, 1.0934726960e-01f, 5.4673634802e-02f, 1.0f, -1.0950140687e+00f, 3.0334668361e-01f},
    {1.0f, 0.0f, -1.0f, 1.0f, -5.6993567470e-01f, 4.9702034722e-01f},
    {1.0f, -2.0f, 1.0f, 1.0f, -1.7697723582e+00f, 8.3033613316e-01f},
};

#define SOS_SECTIONS 3
#define RPEAK_PADLEN 24

static const float *sos_for(float fs)
{
    return (fabsf(fs - 125.0f) < 0.5f) ? &SOS_125[0][0] : &SOS_128[0][0];
}

/** 级联双二阶（转置直接 II 型，a0 归一为 1），原地处理。 */
static void sos_pass(const float *sos, int n, float *y)
{
    int s, i;
    for (s = 0; s < SOS_SECTIONS; s++) {
        const float *c = sos + s * 6;
        float z1 = 0.0f, z2 = 0.0f;
        for (i = 0; i < n; i++) {
            float in = y[i];
            float out = c[0] * in + z1;
            z1 = c[1] * in - c[4] * out + z2;
            z2 = c[2] * in - c[5] * out;
            y[i] = out;
        }
    }
}

/** 零相位带通（等价 scipy.sosfiltfilt，odd 延拓）。原地处理 x[0..n)。
 *  scratch 容量需 >= n + 2*pad；不够则自动缩小 pad，仍不够就跳过滤波。 */
static void bandpass_zero_phase(float *x, int n, float *scratch, int cap, float fs)
{
    const float *sos = sos_for(fs);
    int pad = RPEAK_PADLEN;
    int total, i;

    if (n < 3 * (2 * SOS_SECTIONS + 1)) {
        return;
    }
    if (cap - n < 2 * pad) {
        pad = (cap - n) / 2;
    }
    if (pad < 3 || pad >= n) {
        return;
    }
    total = n + 2 * pad;

    for (i = 0; i < pad; i++) {
        scratch[pad - 1 - i] = 2.0f * x[0] - x[i + 1];
        scratch[total - pad + i] = 2.0f * x[n - 1] - x[n - 2 - i];
    }
    memcpy(scratch + pad, x, (size_t)n * sizeof(float));

    sos_pass(sos, total, scratch);
    for (i = 0; i < total / 2; i++) {
        float t = scratch[i];
        scratch[i] = scratch[total - 1 - i];
        scratch[total - 1 - i] = t;
    }
    sos_pass(sos, total, scratch);
    for (i = 0; i < total / 2; i++) {
        float t = scratch[i];
        scratch[i] = scratch[total - 1 - i];
        scratch[total - 1 - i] = t;
    }

    memcpy(x, scratch + pad, (size_t)n * sizeof(float));
}

/* --------------------------------------------------------------- 基础统计 */

/** 堆排序，升序，无递归无额外内存。 */
static void sort_floats(float *a, int n)
{
    int i, end;

    if (n < 2) {
        return;
    }
    for (i = n / 2 - 1; i >= 0; i--) {
        int root = i;
        for (;;) {
            int child = 2 * root + 1;
            float tmp;
            if (child >= n) {
                break;
            }
            if (child + 1 < n && a[child + 1] > a[child]) {
                child++;
            }
            if (a[root] >= a[child]) {
                break;
            }
            tmp = a[root];
            a[root] = a[child];
            a[child] = tmp;
            root = child;
        }
    }
    for (end = n - 1; end > 0; end--) {
        float tmp = a[0];
        int root = 0;
        a[0] = a[end];
        a[end] = tmp;
        for (;;) {
            int child = 2 * root + 1;
            if (child >= end) {
                break;
            }
            if (child + 1 < end && a[child + 1] > a[child]) {
                child++;
            }
            if (a[root] >= a[child]) {
                break;
            }
            tmp = a[root];
            a[root] = a[child];
            a[child] = tmp;
            root = child;
        }
    }
}

/** 线性插值百分位，输入须已升序。等价 np.percentile(..., method="linear")。 */
static float percentile_sorted(const float *s, int n, float p)
{
    float pos, frac;
    int lo;

    if (n <= 0) {
        return 0.0f;
    }
    if (n == 1) {
        return s[0];
    }
    pos = (p / 100.0f) * (float)(n - 1);
    lo = (int)floorf(pos);
    if (lo < 0) {
        lo = 0;
    }
    if (lo > n - 2) {
        lo = n - 2;
    }
    frac = pos - (float)lo;
    return s[lo] + (s[lo + 1] - s[lo]) * frac;
}

/** 微分平方 + 居中滑动平均，得到能量包络。prefix 需 n+1。 */
static void energy_envelope(const float *bp, int n, float fs, float integration_ms,
                            float *env, float *prefix)
{
    int w = (int)lroundf(integration_ms * fs / 1000.0f);
    int i;
    float prev;

    if (w < 1) {
        w = 1;
    }
    prefix[0] = 0.0f;
    prev = bp[0];
    for (i = 0; i < n; i++) {
        float d = bp[i] - prev;
        prev = bp[i];
        prefix[i + 1] = prefix[i] + d * d;
    }
    for (i = 0; i < n; i++) {
        int lo = i - w / 2;
        int hi = lo + w;
        if (lo < 0) {
            lo = 0;
        }
        if (hi > n) {
            hi = n;
        }
        env[i] = (hi > lo) ? (prefix[hi] - prefix[lo]) / (float)(hi - lo) : 0.0f;
    }
}

/** 一次性算出：信号是否可用 + 自适应阈值 + p92（排序只做一次）。 */
static int analyze_env(const float *env, int n, float gate_ratio, float *sorted,
                       float *thr_out, float *p92_out)
{
    float med, p92, p99, thr, floor_;

    if (n < 16) {
        return 0;
    }
    memcpy(sorted, env, (size_t)n * sizeof(float));
    sort_floats(sorted, n);
    med = percentile_sorted(sorted, n, 50.0f);
    p92 = percentile_sorted(sorted, n, 92.0f);
    p99 = percentile_sorted(sorted, n, 99.0f);

    if (med <= 0.0f) {
        if (!(p99 > 0.0f)) {
            return 0;
        }
    } else if ((p99 / med) < gate_ratio) {
        return 0;
    }

    thr = med + 0.25f * (p92 - med);
    floor_ = p99 * 0.02f;
    if (floor_ < 1e-12f) {
        floor_ = 1e-12f;
    }
    if (thr < floor_) {
        thr = floor_;
    }
    *thr_out = thr;
    *p92_out = (p92 > 0.0f) ? p92 : 1.0f;
    return 1;
}

static float parabolic_offset(float y0, float y1, float y2)
{
    float denom = y0 - 2.0f * y1 + y2;
    float off;

    if (fabsf(denom) < 1e-20f) {
        return 0.0f;
    }
    off = 0.5f * (y0 - y2) / denom;
    if (off > 0.5f) {
        off = 0.5f;
    }
    if (off < -0.5f) {
        off = -0.5f;
    }
    return off;
}

/* ---------------------------------------------------------- 窗口内找峰 */

#define RPEAK_MAX_PICKED 64

/** 包络局部极大 → 按高度贪心去重 → 用带通幅值精定位（含抛物线插值）。
 *  结果按位置升序写入 out，返回峰数。 */
static int find_peaks_window(rpeak_t *r, int n, rpeak_event_t *out, int max_out)
{
    float thr, p92;
    int ncand = 0;
    int i, j, accepted = 0;
    int picked[RPEAK_MAX_PICKED];
    int npicked = 0;
    const int min_dist = r->min_dist;

    if (max_out <= 0 || n < 8) {
        return 0;
    }
    if (!analyze_env(r->env, n, r->noise_gate_ratio, r->sorted, &thr, &p92)) {
        return 0;
    }

    for (i = 1; i + 1 < n; i++) {
        if (r->env[i] > thr && r->env[i] >= r->env[i - 1] && r->env[i] > r->env[i + 1] &&
            ncand < RPEAK_MAX_SAMPLES) {
            r->cand[ncand].idx = (int32_t)i;
            r->cand[ncand].height = r->env[i];
            ncand++;
        }
    }
    if (ncand == 0) {
        return 0;
    }

    /* 按高度降序（插入排序；候选通常几十个） */
    for (i = 1; i < ncand; i++) {
        rpeak_cand_t key = r->cand[i];
        j = i - 1;
        while (j >= 0 && r->cand[j].height < key.height) {
            r->cand[j + 1] = r->cand[j];
            j--;
        }
        r->cand[j + 1] = key;
    }

    /* 贪心接受：彼此间距 >= min_dist */
    for (i = 0; i < ncand && npicked < RPEAK_MAX_PICKED; i++) {
        int ok = 1;
        for (j = 0; j < npicked; j++) {
            int d = r->cand[i].idx - picked[j];
            if (d < 0) {
                d = -d;
            }
            if (d < min_dist) {
                ok = 0;
                break;
            }
        }
        if (ok) {
            picked[npicked++] = r->cand[i].idx;
        }
    }

    /* 位置升序 */
    for (i = 1; i < npicked; i++) {
        int key = picked[i];
        j = i - 1;
        while (j >= 0 && picked[j] > key) {
            picked[j + 1] = picked[j];
            j--;
        }
        picked[j + 1] = key;
    }

    for (i = 0; i < npicked && accepted < max_out; i++) {
        int c = picked[i];
        int half = min_dist / 2;
        int lo = c - half;
        int hi = c + half;
        int best;
        float best_amp, amp, off;
        int k;

        if (lo < 0) {
            lo = 0;
        }
        if (hi > n - 1) {
            hi = n - 1;
        }
        /* 精定位范围不越过相邻已接受峰，避免抢到邻居的 R 波 */
        if (i > 0 && lo <= picked[i - 1]) {
            lo = picked[i - 1] + 1;
        }
        if (i + 1 < npicked && hi >= picked[i + 1]) {
            hi = picked[i + 1] - 1;
        }
        if (lo > hi) {
            lo = hi = c;
        }

        best = lo;
        best_amp = fabsf(r->work[lo]);
        for (k = lo; k <= hi; k++) {
            float a = fabsf(r->work[k]);
            if (a > best_amp) {
                best_amp = a;
                best = k;
            }
        }
        off = 0.0f;
        if (best > 0 && best + 1 < n) {
            off = parabolic_offset(r->work[best - 1], r->work[best], r->work[best + 1]);
        }
        amp = r->work[best];
        out[accepted].index = (float)best + off;
        out[accepted].amp = amp;
        out[accepted].rr_ms = 0.0f;
        out[accepted].hr_bpm = 0.0f;
        out[accepted].quality = r->env[c] / p92;
        out[accepted].has_rr = 0;
        accepted++;
    }
    return accepted;
}

/* -------------------------------------------------------------- 检测器 */

void rpeak_init(rpeak_t *r, float fs)
{
    memset(r, 0, sizeof(*r));
    r->fs = fs;
    r->min_rr_ms = 300.0f;
    r->max_rr_ms = 2000.0f;
    r->integration_ms = 120.0f;
    r->noise_gate_ratio = 4.5f;
    r->post_ctx = (int)lroundf(200.0f * fs / 1000.0f);
    r->pre_ctx = (int)lroundf(600.0f * fs / 1000.0f);
    r->buffer_samples = (int)lroundf(6000.0f * fs / 1000.0f);
    if (r->buffer_samples > RPEAK_MAX_SAMPLES) {
        r->buffer_samples = RPEAK_MAX_SAMPLES;
    }
    r->min_window = (int)lroundf(400.0f * fs / 1000.0f);
    if (r->min_window < 8) {
        r->min_window = 8;
    }
    r->min_dist = (int)lroundf(r->min_rr_ms * fs / 1000.0f);
    if (r->min_dist < 1) {
        r->min_dist = 1;
    }
    if (r->pre_ctx + r->post_ctx > r->buffer_samples) {
        r->buffer_samples = r->pre_ctx + r->post_ctx;
        if (r->buffer_samples > RPEAK_MAX_SAMPLES) {
            r->buffer_samples = RPEAK_MAX_SAMPLES;
            r->pre_ctx = RPEAK_MAX_SAMPLES - r->post_ctx;
        }
    }
    r->resets = 0;
}

void rpeak_reset(rpeak_t *r)
{
    if (r == NULL) {
        return;
    }
    r->len = 0;
    r->buf_start = 0;
    r->has_last_emit = 0;
    r->last_emit = 0.0;
    r->has_spki = 0;
    r->spki = 0.0f;
    r->resets++;
}

void rpeak_mark_gap(rpeak_t *r)
{
    if (r == NULL) {
        return;
    }
    r->gaps++;
    r->len = 0;
    r->has_last_emit = 0;
}

static void rpeak_trim(rpeak_t *r)
{
    int drop;

    if (r->len <= r->buffer_samples) {
        return;
    }
    drop = r->len - r->buffer_samples;
    memmove(r->buf, r->buf + drop, (size_t)(r->len - drop) * sizeof(float));
    r->len -= drop;
    r->buf_start += drop;
}

int rpeak_push(rpeak_t *r, const float *samples, int n,
               rpeak_event_t *out, int max_out)
{
    int i, w0_abs, wlen, npeaks, emitted = 0;
    double now_abs;

    if (r == NULL || samples == NULL || n <= 0 || out == NULL || max_out <= 0) {
        return 0;
    }
    /* 含无效样本（0x7FFF→NAN）⇒ 整块作废并重置，绝不用错的基准算 RR */
    for (i = 0; i < n; i++) {
        if (isnan(samples[i])) {
            rpeak_mark_gap(r);
            return 0;
        }
    }
    if (n > RPEAK_MAX_SAMPLES) {
        samples += (n - RPEAK_MAX_SAMPLES);
        n = RPEAK_MAX_SAMPLES;
        rpeak_mark_gap(r);
    }
    if (r->len + n > RPEAK_MAX_SAMPLES) {
        int need = r->len + n - RPEAK_MAX_SAMPLES;
        if (need >= r->len) {
            r->buf_start += r->len;
            r->len = 0;
        } else {
            memmove(r->buf, r->buf + need, (size_t)(r->len - need) * sizeof(float));
            r->len -= need;
            r->buf_start += need;
        }
    }
    memcpy(r->buf + r->len, samples, (size_t)n * sizeof(float));
    r->len += n;
    now_abs = (double)r->buf_start + (double)r->len;

    if (r->has_last_emit) {
        int from = (int)floor(r->last_emit) - r->pre_ctx;
        w0_abs = (from > r->buf_start) ? from : r->buf_start;
    } else {
        w0_abs = r->buf_start;
    }
    wlen = r->buf_start + r->len - w0_abs;
    if (wlen < r->min_window) {
        rpeak_trim(r);
        return 0;
    }

    memcpy(r->work, r->buf + (w0_abs - r->buf_start), (size_t)wlen * sizeof(float));
    bandpass_zero_phase(r->work, wlen, r->env, RPEAK_MAX_SAMPLES, r->fs);
    energy_envelope(r->work, wlen, r->fs, r->integration_ms, r->env, r->pre);
    npeaks = find_peaks_window(r, wlen, out, max_out);

    for (i = 0; i < npeaks && emitted < max_out; i++) {
        double abs_idx = (double)w0_abs + (double)out[i].index;
        float quality = out[i].quality;

        /* 1) 必须比上一个已输出峰晚至少 min_rr（生理下限，同时天然去重） */
        if (r->has_last_emit && (abs_idx - r->last_emit) < (double)r->min_dist) {
            continue;
        }
        /* 2) 必须已积累 post_ctx 的后续样本，否则等下一块再判 */
        if (abs_idx > now_abs - (double)r->post_ctx) {
            continue;
        }

        out[emitted].index = out[i].index;
        out[emitted].amp = out[i].amp;
        out[emitted].quality = quality;
        out[emitted].has_rr = 0;
        out[emitted].rr_ms = 0.0f;
        out[emitted].hr_bpm = 0.0f;

        if (r->has_last_emit) {
            double rr = (abs_idx - r->last_emit) / (double)r->fs * 1000.0;
            r->last_quality = quality;
            if (rr < (double)r->min_rr_ms) {
                r->rejected_short++;
                continue;
            }
            if (rr > (double)r->max_rr_ms) {
                r->rejected_long++;              /* 漏拍：保留峰但不给 RR */
            } else {
                out[emitted].has_rr = 1;
                out[emitted].rr_ms = (float)rr;
                out[emitted].hr_bpm = (float)(60000.0 / rr);
            }
        }
        r->last_emit = abs_idx;
        r->has_last_emit = 1;
        r->peaks++;
        emitted++;
    }

    rpeak_trim(r);
    return emitted;
}

/* ------------------------------------------------------------- 合成心电 */

static uint32_t xorshift32(uint32_t *s)
{
    uint32_t x = *s;
    x ^= x << 13;
    x ^= x >> 17;
    x ^= x << 5;
    *s = x;
    return x;
}

static float gauss(float x, float mu, float sigma, float amp)
{
    float d = (x - mu) / sigma;
    return amp * expf(-0.5f * d * d);
}

void mock_ecg_init(mock_ecg_t *m, float fs, float hr_bpm, float variability,
                   float noise_mv, uint32_t seed)
{
    memset(m, 0, sizeof(*m));
    m->fs = fs;
    m->hr_bpm = hr_bpm;
    m->variability = variability;
    m->noise_mv = noise_mv;
    m->rng = seed ? seed : 0x12345678u;
}

int mock_ecg_next(mock_ecg_t *m, float *out, int n)
{
    int i;
    const float dt = 1.0f / m->fs;
    double phase = m->phase_sec;   /* 搏动内归一化相位 [0,1)，必须单调累加 */

    if (m == NULL || out == NULL || n <= 0 || m->fs <= 0.0f) {
        return 0;
    }
    for (i = 0; i < n; i++) {
        /* 呼吸性窦性心律不齐：0.25 Hz 调制心周期（与 Android 版一致） */
        float period = (60.0f / m->hr_bpm) *
                       (1.0f + m->variability * sinf(2.0f * ER1_PI * 0.25f * (float)m->t_sec));
        float ph = (float)phase;
        float v = 0.0f;

        v += gauss(ph, 0.15f, 0.030f, 0.12f);    /* P */
        v += gauss(ph, 0.28f, 0.012f, -0.12f);   /* Q */
        v += gauss(ph, 0.30f, 0.010f, 1.20f);    /* R */
        v += gauss(ph, 0.32f, 0.012f, -0.25f);   /* S */
        v += gauss(ph, 0.55f, 0.060f, 0.30f);    /* T */
        if (m->noise_mv > 0.0f) {
            uint32_t rnd = xorshift32(&m->rng);
            v += ((float)(rnd & 0xFFFFu) / 32768.0f - 1.0f) * m->noise_mv;
        }
        out[i] = v;

        /* 单调相位累加：周期变化时不会倒退，因此不会凭空多出一拍 */
        phase += (double)dt / (double)period;
        if (phase >= 1.0) {
            phase -= 1.0;
        }
        m->t_sec += (double)dt;
    }
    m->phase_sec = phase;
    return n;
}
