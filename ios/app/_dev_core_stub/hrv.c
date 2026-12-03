#include "hrv.h"

#include <math.h>

/* 滚动窗口（拍） */
#define HRV_MAX HRV_WINDOW_MAX

static double s_rr[HRV_MAX];
static int s_n;
static int s_pos; /* 下一个写入位置 */

void hrv_reset(void) {
    s_n = 0;
    s_pos = 0;
}

void hrv_add(double rr_ms) {
    if (!isfinite(rr_ms) || rr_ms <= 0.0) {
        return;
    }
    s_rr[s_pos] = rr_ms;
    s_pos = (s_pos + 1) % HRV_MAX;
    if (s_n < HRV_MAX) {
        s_n++;
    }
}

int hrv_count(void) { return s_n; }

/* 把环形缓冲按时间顺序展开到 out，返回个数。 */
static int hrv__ordered(double *out) {
    int i;
    int start = (s_pos - s_n + HRV_MAX) % HRV_MAX;
    for (i = 0; i < s_n; i++) {
        out[i] = s_rr[(start + i) % HRV_MAX];
    }
    return s_n;
}

double hrv_rmssd(void) {
    double v[HRV_MAX];
    int n = hrv__ordered(v);
    double sum = 0.0;
    int i;
    if (n < 2) {
        return NAN;
    }
    for (i = 1; i < n; i++) {
        double d = v[i] - v[i - 1];
        sum += d * d;
    }
    return sqrt(sum / (double)(n - 1));
}

double hrv_sdnn(void) {
    double v[HRV_MAX];
    int n = hrv__ordered(v);
    double mean = 0.0;
    double sum = 0.0;
    int i;
    if (n < 2) {
        return NAN;
    }
    for (i = 0; i < n; i++) {
        mean += v[i];
    }
    mean /= (double)n;
    for (i = 0; i < n; i++) {
        double d = v[i] - mean;
        sum += d * d;
    }
    return sqrt(sum / (double)(n - 1));
}

double hrv_pnn50(void) {
    double v[HRV_MAX];
    int n = hrv__ordered(v);
    int cnt = 0;
    int i;
    if (n < 2) {
        return NAN;
    }
    for (i = 1; i < n; i++) {
        if (fabs(v[i] - v[i - 1]) > 50.0) {
            cnt++;
        }
    }
    return (double)cnt / (double)(n - 1);
}

double hrv_mean_rr(void) {
    double v[HRV_MAX];
    int n = hrv__ordered(v);
    double sum = 0.0;
    int i;
    if (n < 1) {
        return NAN;
    }
    for (i = 0; i < n; i++) {
        sum += v[i];
    }
    return sum / (double)n;
}

double hrv_mean_hr(void) {
    double mean = hrv_mean_rr();
    if (!isfinite(mean) || mean <= 0.0) {
        return NAN;
    }
    return 60000.0 / mean;
}

double hrv_last_rr(void) {
    if (s_n < 1) {
        return NAN;
    }
    return s_rr[(s_pos - 1 + HRV_MAX) % HRV_MAX];
}
