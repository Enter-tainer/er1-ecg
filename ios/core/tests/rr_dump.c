/* rr_dump.c —— 用 C 核心跑一段样本并打印逐拍 RR（测试/交叉验证/演示用）
 *
 * 用法：
 *   rr_dump <samples.txt> [--chunk N] [--fs N] [--ecgtext] [--csv]
 *
 * 输入格式：
 *   默认：每行一个样本值（调用方自己转 mV；算法对幅度尺度不敏感）
 *   --ecgtext：官方 AI 心电文本（"F-0-01,125,II,405,<记录值>,..."），取第 5 个字段起的整数
 *
 * 输出：
 *   stdout 每行 "rr_ms peak_index hr_bpm"；stderr 打印汇总（行数/均值/统计）
 */

#include "../rpeak.h"
#include "../hrv.h"

#include <math.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#define MAX_SAMPLES (2000000)

typedef struct {
    double last_rr;
} dump_ctx;

static void on_rr(void *ud, double rr_ms, long peak_index, double hr_bpm)
{
    (void)ud;
    printf("%.9f %ld %.6f\n", rr_ms, peak_index, hr_bpm);
}

static double *g_samples;
static int g_n;

static int load_lines(const char *path)
{
    FILE *f = fopen(path, "rb");
    char line[256];
    g_n = 0;
    g_samples = (double *)malloc(sizeof(double) * MAX_SAMPLES);
    if (g_samples == NULL || f == NULL) {
        return -1;
    }
    while (fgets(line, sizeof(line), f) != NULL) {
        char *end = NULL;
        double v;
        /* 允许逗号分隔 */
        char *tok = strtok(line, ", \t\r\n");
        while (tok != NULL) {
            v = strtod(tok, &end);
            if (end != tok && g_n < MAX_SAMPLES) {
                g_samples[g_n++] = v;
            }
            tok = strtok(NULL, ", \t\r\n");
        }
    }
    fclose(f);
    return 0;
}

static int load_ecgtext(const char *path)
{
    FILE *f = fopen(path, "rb");
    char *buf;
    long len;
    int idx = 0;
    char *tok;
    g_n = 0;
    g_samples = (double *)malloc(sizeof(double) * MAX_SAMPLES);
    if (g_samples == NULL || f == NULL) {
        return -1;
    }
    fseek(f, 0, SEEK_END);
    len = ftell(f);
    fseek(f, 0, SEEK_SET);
    buf = (char *)malloc((size_t)len + 1);
    if (buf == NULL) {
        fclose(f);
        return -1;
    }
    if (fread(buf, 1, (size_t)len, f) != (size_t)len) {
        /* 读不满也继续 */
    }
    buf[len] = '\0';
    fclose(f);
    tok = strtok(buf, ",");
    while (tok != NULL) {
        idx++;
        if (idx > 4) { /* 前 4 个字段是元数据 */
            char *end = NULL;
            double v = strtod(tok, &end);
            if (end != tok && g_n < MAX_SAMPLES) {
                g_samples[g_n++] = v;
            }
        }
        tok = strtok(NULL, ",");
    }
    free(buf);
    return 0;
}

int main(int argc, char **argv)
{
    const char *path = NULL;
    int chunk = 125;
    int fs = 125;
    int ecgtext = 0;
    int i;
    int rr_count = 0;
    double rr_sum = 0.0;
    RPeakDetector *d;
    double t0;

    for (i = 1; i < argc; i++) {
        if (strcmp(argv[i], "--chunk") == 0 && i + 1 < argc) {
            chunk = atoi(argv[++i]);
        } else if (strcmp(argv[i], "--fs") == 0 && i + 1 < argc) {
            fs = atoi(argv[++i]);
        } else if (strcmp(argv[i], "--ecgtext") == 0) {
            ecgtext = 1;
        } else if (path == NULL) {
            path = argv[i];
        }
    }
    if (path == NULL) {
        fprintf(stderr, "usage: %s <samples.txt> [--chunk N] [--fs N] [--ecgtext]\n", argv[0]);
        return 2;
    }
    if ((ecgtext ? load_ecgtext(path) : load_lines(path)) != 0) {
        fprintf(stderr, "无法读取 %s\n", path);
        return 2;
    }
    if (chunk < 1) {
        chunk = 125;
    }

    d = rpd_new();
    if (d == NULL) {
        fprintf(stderr, "rpd_new 失败\n");
        return 2;
    }
    {
        float *buf = (float *)malloc(sizeof(float) * (size_t)chunk);
        int pos = 0;
        while (pos < g_n) {
            int n = (g_n - pos < chunk) ? (g_n - pos) : chunk;
            int j;
            for (j = 0; j < n; j++) {
                buf[j] = (float)g_samples[pos + j];
            }
            rpd_push(d, buf, n, fs, on_rr, NULL);
            pos += n;
        }
        free(buf);
    }

    /* 汇总（stderr，避免污染 stdout 的逐拍数据） */
    t0 = 0.0;
    fprintf(stderr, "samples=%d chunk=%d fs=%d\n", g_n, chunk, fs);
    fprintf(stderr, "peak_count=%ld samples_in=%ld\n", rpd_peak_count(d), rpd_samples_in(d));
    fprintf(stderr, "stats: resets=%u gaps=%u rej_short=%u rej_long=%u usable=%d\n",
            rpd_stat_resets(d), rpd_stat_gaps(d), rpd_stat_rejected_short(d),
            rpd_stat_rejected_long(d), rpd_signal_usable(d));
    fprintf(stderr, "hrv: n=%d rmssd=%.3f sdnn=%.3f pnn50=%.3f mean_hr=%.3f (window=%d)\n",
            hrv_count(), hrv_rmssd(), hrv_sdnn(), hrv_pnn50(), hrv_mean_hr(), HRV_WINDOW_MAX);
    (void)rr_sum;
    (void)rr_count;
    (void)t0;
    rpd_free(d);
    free(g_samples);
    return 0;
}
