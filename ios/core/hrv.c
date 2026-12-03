/* hrv.c —— 滚动 HRV 时域指标 */

#include "hrv.h"

#include <math.h>

static double g_rr[HRV_WINDOW_MAX];
static int g_count;   /* 有效样本数 */
static int g_head;    /* 下一个写入位置（环形） */

void hrv_reset(void)
{
    g_count = 0;
    g_head = 0;
}

void hrv_add(double rr_ms)
{
    if (!isfinite(rr_ms) || rr_ms <= 0.0) {
        return;
    }
    g_rr[g_head] = rr_ms;
    g_head = (g_head + 1) % HRV_WINDOW_MAX;
    if (g_count < HRV_WINDOW_MAX) {
        g_count++;
    }
}

int hrv_count(void)
{
    return g_count;
}

/* 取窗口内第 i 个（0 起，按时间顺序：0 = 最旧的样本） */
static double rr_at(int i)
{
    int start = (g_head - g_count + HRV_WINDOW_MAX) % HRV_WINDOW_MAX;
    return g_rr[(start + i) % HRV_WINDOW_MAX];
}

double hrv_last_rr(void)
{
    if (g_count <= 0) {
        return NAN;
    }
    return rr_at(g_count - 1);
}

double hrv_mean_rr(void)
{
    double sum = 0.0;
    int i;

    if (g_count <= 0) {
        return NAN;
    }
    for (i = 0; i < g_count; i++) {
        sum += rr_at(i);
    }
    return sum / (double)g_count;
}

double hrv_mean_hr(void)
{
    double mean = hrv_mean_rr();
    if (!isfinite(mean) || mean <= 0.0) {
        return NAN;
    }
    return 60000.0 / mean;
}

double hrv_rmssd(void)
{
    double acc = 0.0;
    int i;
    int n;

    if (g_count < 2) {
        return NAN;
    }
    n = g_count - 1;
    for (i = 1; i < g_count; i++) {
        double d = rr_at(i) - rr_at(i - 1);
        acc += d * d;
    }
    return sqrt(acc / (double)n);
}

double hrv_sdnn(void)
{
    double mean, acc = 0.0;
    int i;

    if (g_count < 2) {
        return NAN;
    }
    mean = hrv_mean_rr();
    for (i = 0; i < g_count; i++) {
        double d = rr_at(i) - mean;
        acc += d * d;
    }
    /* ddof=1（样本标准差），与 bridge/rpeak.py 的 np.std(rr, ddof=1) 一致 */
    return sqrt(acc / (double)(g_count - 1));
}

double hrv_pnn50(void)
{
    int hits = 0;
    int i;

    if (g_count < 2) {
        return NAN;
    }
    for (i = 1; i < g_count; i++) {
        if (fabs(rr_at(i) - rr_at(i - 1)) > 50.0) {
            hits++;
        }
    }
    return (double)hits / (double)(g_count - 1);
}
