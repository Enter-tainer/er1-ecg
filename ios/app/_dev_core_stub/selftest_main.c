/* core_stub 自检（在 Mac 上直接 clang 编译运行，不需要 iPhone）
 *
 *   clang -O2 -std=c99 -Wall -Wextra -o /tmp/coredbg selftest_main.c \
 *         er1_frame.c er1_proto.c index_aligner.c rpeak.c hrv.c -lm && /tmp/coredbg
 *
 * 覆盖：CRC 向量 / 帧组包-拆包（垃圾字节+半帧+拼包）/ RtData 解析与无效哨兵 /
 *       IndexAligner 连续-重叠-重复-缺口 / 合成 60 bpm ECG 的 R 峰与 RR /
 *       纯噪声门控 / HRV。
 */
#include <math.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "er1_frame.h"
#include "er1_proto.h"
#include "hrv.h"
#include "index_aligner.h"
#include "rpeak.h"

static int g_fail = 0;
static int g_pass = 0;

#define CHECK(cond, msg)                                              \
    do {                                                              \
        if (cond) {                                                   \
            g_pass++;                                                 \
        } else {                                                      \
            g_fail++;                                                 \
            printf("FAIL: %s  (%s:%d)\n", msg, __FILE__, __LINE__);   \
        }                                                             \
    } while (0)

/* ---------------- 确定性伪随机 ---------------- */
static unsigned long g_seed = 12345;
static double frand(void) {
    g_seed = g_seed * 1103515245UL + 12345UL;
    return ((double)((g_seed >> 16) & 0x7FFF) / 32767.0) * 2.0 - 1.0;
}

/* ---------------- 合成 125 Hz ECG（60 bpm，P-QRS-T + 基线漂移 + 噪声） ---- */
static double ecg_at(double t) {
    double ph = fmod(t, 1.0); /* 60 bpm */
    double v = 0.0;
    v += 0.12 * exp(-0.5 * pow((ph - 0.15) / 0.020, 2.0)); /* P */
    v += -0.10 * exp(-0.5 * pow((ph - 0.32) / 0.010, 2.0)); /* Q */
    v += 1.00 * exp(-0.5 * pow((ph - 0.36) / 0.009, 2.0));  /* R */
    v += -0.20 * exp(-0.5 * pow((ph - 0.40) / 0.013, 2.0)); /* S */
    v += 0.25 * exp(-0.5 * pow((ph - 0.55) / 0.040, 2.0));  /* T */
    v += 0.02 * sin(2.0 * M_PI * 0.3 * t);                  /* 基线漂移 */
    v += 0.008 * frand();                                   /* 噪声 */
    return v;
}

/* ---------------- RR 收集 ---------------- */
#define MAX_RR 512
typedef struct {
    double rr[MAX_RR];
    int n;
} RrSink;

static void on_rr(void *ud, double rr_ms, long peak_idx, double hr_bpm) {
    RrSink *s = (RrSink *)ud;
    if (s->n < MAX_RR) {
        s->rr[s->n++] = rr_ms;
    }
    (void)peak_idx;
    (void)hr_bpm;
}

/* ---------------- 帧回调 ---------------- */
typedef struct {
    int called;
    uint8_t cmd, pkg_type, pkg_no;
    uint8_t content[128];
    uint16_t len;
} FrameCapture;

static void frame_cb(void *ud, uint8_t cmd, uint8_t pkg_type, uint8_t pkg_no,
                     const uint8_t *c, uint16_t len) {
    FrameCapture *cap = (FrameCapture *)ud;
    cap->called++;
    cap->cmd = cmd;
    cap->pkg_type = pkg_type;
    cap->pkg_no = pkg_no;
    cap->len = len;
    if (len > (uint16_t)sizeof(cap->content)) {
        len = (uint16_t)sizeof(cap->content);
    }
    memcpy(cap->content, c, len);
}

/* ---------------- 测试 ---------------- */
static void test_crc(void) {
    const uint8_t vec[] = {'1', '2', '3', '4', '5', '6', '7', '8', '9'};
    CHECK(er1_crc8(vec, 9) == 0xF4, "CRC8/ATM 向量 crc8(\"123456789\")==0xF4");
}

static void test_build_request(void) {
    uint8_t req[16];
    size_t n = er1_build_get_rt_data(req, 7);
    CHECK(n == 9, "GET_RT_DATA 帧长 == 9（SPEC §2 的 '8 字节' 是笔误）");
    CHECK(req[0] == 0xA5 && req[1] == 0x03 && req[2] == 0xFC && req[3] == 0x00 &&
              req[4] == 0x07 && req[5] == 0x01 && req[6] == 0x00 &&
              req[7] == 0x7D,
          "GET_RT_DATA 帧字节正确");
    CHECK(req[8] == er1_crc8(req, 8), "GET_RT_DATA CRC 覆盖前 8 字节");
}

/* 造一条 RT_DATA 响应 content：20B param + u16 点数 + int16 样本 */
static void make_rt_data(uint8_t *content, size_t *len_out, int n_samples,
                         uint16_t hr, uint32_t first_index) {
    size_t i;
    memset(content, 0, 20 + 2 + 2 * (size_t)n_samples);
    content[0] = (uint8_t)(hr & 0xFF);
    content[1] = (uint8_t)((hr >> 8) & 0xFF);
    content[2] = 0x00; /* sysFlag 正常 */
    content[3] = 88;   /* battery */
    content[8] = 0x00; /* runStatus */
    content[9] = (uint8_t)(first_index & 0xFF);
    content[10] = (uint8_t)((first_index >> 8) & 0xFF);
    content[11] = 0;
    content[12] = 0;
    content[20] = (uint8_t)(n_samples & 0xFF);
    content[21] = (uint8_t)((n_samples >> 8) & 0xFF);
    for (i = 0; i < (size_t)n_samples; i++) {
        int16_t v = (int16_t)(100 * (int)(i + 1));
        content[22 + 2 * i] = (uint8_t)(v & 0xFF);
        content[23 + 2 * i] = (uint8_t)((v >> 8) & 0xFF);
    }
    *len_out = 22 + 2 * (size_t)n_samples;
}

/* 把 content 包成一条响应帧（cmd=0x03, pkgType=1） */
static size_t wrap_frame(uint8_t *frame, const uint8_t *content, size_t len) {
    frame[0] = 0xA5;
    frame[1] = 0x03;
    frame[2] = (uint8_t)(~0x03 & 0xFF);
    frame[3] = 0x01;
    frame[4] = 0x00;
    frame[5] = (uint8_t)(len & 0xFF);
    frame[6] = (uint8_t)((len >> 8) & 0xFF);
    memcpy(frame + 7, content, len);
    frame[7 + len] = er1_crc8(frame, 7 + len);
    return 7 + len + 1;
}

static void test_frame_parse(void) {
    uint8_t content[20 + 2 + 2 * 5];
    uint8_t frame[7 + sizeof(content) + 1];
    uint8_t garbage[3] = {0x11, 0x22, 0x33};
    size_t clen = 0;
    size_t flen;
    Er1FrameParser *p;
    FrameCapture cap;

    make_rt_data(content, &clen, 5, 64, 16);
    /* 第 3 个样本设为无效哨兵 */
    content[22 + 2 * 2] = 0xFF;
    content[23 + 2 * 2] = 0x7F;
    flen = wrap_frame(frame, content, clen);

    memset(&cap, 0, sizeof(cap));
    p = er1_frame_new();
    er1_frame_feed(p, garbage, sizeof(garbage), frame_cb, &cap); /* 垃圾字节 */
    er1_frame_feed(p, frame, flen / 2, frame_cb, &cap);          /* 半帧 */
    CHECK(cap.called == 0, "半帧不触发回调（等待后续字节）");
    er1_frame_feed(p, frame + flen / 2, flen - flen / 2, frame_cb, &cap);
    CHECK(cap.called == 1, "跨两次 feed 拼出 1 帧");
    CHECK(cap.cmd == 0x03 && cap.pkg_type == 0x01 && cap.len == clen,
          "帧头字段正确");
    CHECK(er1_frame_crc_errors(p) == 0, "无 CRC 错误");
    CHECK(er1_frame_ok_frames(p) == 1, "er1_frame_ok_frames == 1");
    CHECK(er1_frame_pending_bytes(p) == 0, "成帧后 pending_bytes == 0");
    er1_frame_free(p);

    /* 坏 CRC：应从下一字节重新同步，且不误报好帧 */
    memset(&cap, 0, sizeof(cap));
    p = er1_frame_new();
    frame[flen - 1] ^= 0xFF;
    er1_frame_feed(p, frame, flen, frame_cb, &cap);
    CHECK(cap.called == 0, "CRC 错误帧不回调");
    CHECK(er1_frame_crc_errors(p) >= 1, "CRC 错误被计数");
    er1_frame_free(p);

    /* 两条帧粘包 */
    frame[flen - 1] ^= 0xFF; /* 修回 */
    memset(&cap, 0, sizeof(cap));
    p = er1_frame_new();
    er1_frame_feed(p, frame, flen, frame_cb, &cap);
    er1_frame_feed(p, frame, flen, frame_cb, &cap);
    CHECK(cap.called == 2, "两条帧粘包分别回调");
    er1_frame_free(p);
}

static void test_rtdata_parse(void) {
    uint8_t content[20 + 2 + 2 * 5];
    size_t clen = 0;
    float wave[8];
    int ninv = -1;
    Er1RtParam param;
    int nsamp;

    make_rt_data(content, &clen, 5, 64, 16);
    content[22 + 2 * 2] = 0xFF;
    content[23 + 2 * 2] = 0x7F;

    nsamp = er1_parse_rt_data(content, (uint16_t)clen, &param, wave,
                              (int)(sizeof(wave) / sizeof(wave[0])), &ninv);
    CHECK(nsamp == 5, "RtData 样本数 == 5");
    CHECK(param.hr == 64 && param.battery == 88 && param.first_index == 16,
          "RtParam 字段正确");
    CHECK(param.contact_ok == 1, "contact_ok == 1（信号正常）");
    CHECK(ninv == 1 && isnan(wave[2]), "0x7FFF → NaN 且计入无效数");
    CHECK(fabsf(wave[0] - er1_adc_to_mv(100)) < 1e-6f, "mV 换算一致");

    /* 信号差 → contact_ok=0 */
    content[2] = 0x02; /* badSignal */
    er1_parse_rt_data(content, (uint16_t)clen, &param, wave, 8, &ninv);
    CHECK(param.bad_signal == 1 && param.contact_ok == 0,
          "badSignal → contact_ok=0");

    /* 导联脱落 curStatus=7 */
    content[2] = 0x00;
    content[8] = 0x07;
    er1_parse_rt_data(content, (uint16_t)clen, &param, wave, 8, &ninv);
    CHECK(param.cur_status == 7 && param.contact_ok == 0,
          "curStatus=7 → contact_ok=0");

    /* 只有参数、没有波形（波形开关未开） */
    CHECK(er1_parse_rt_data(content, 20, &param, wave, 8, &ninv) == 0,
          "无波形段返回 0 而不是失败");
    /* 太短 → 失败 */
    CHECK(er1_parse_rt_data(content, 10, &param, wave, 8, &ninv) < 0,
          "content < 20B 返回 <0");
}

static void test_aligner(void) {
    IndexAligner *a = ia_new();
    const float *out = NULL;
    int gap = 0;
    float blk[10];
    int i;
    for (i = 0; i < 10; i++) {
        blk[i] = (float)i;
    }

    CHECK(ia_push(a, 100, blk, 10, &out, &gap) == 10 && gap == 1,
          "首块 gap=1");
    CHECK(ia_last_index(a) == 110, "ia_last_index == 110");
    gap = 0;
    CHECK(ia_push(a, 110, blk, 10, &out, &gap) == 10 && gap == 0,
          "连续块无缺口");
    gap = 0;
    /* next=120，新块 first_index=113 ⇒ 重叠 7 个，只输出尾部 3 个 */
    CHECK(ia_push(a, 113, blk, 10, &out, &gap) == 3 && out == blk + 7,
          "重叠块裁掉前缀 7 个、输出 3 个");
    gap = 0;
    CHECK(ia_push(a, 105, blk, 3, &out, &gap) < 0 &&
              ia_last_index(a) == 123,
          "完全重复块返回 <0 且不改 next");
    gap = 0;
    CHECK(ia_push(a, 200, blk, 10, &out, &gap) == 10 && gap == 1,
          "跳号 → gap=1");
    CHECK(ia_last_index(a) == 210, "跳号后 last_index == 210");
    ia_free(a);

    /* firstIndex 连续 3 次不变 → 自动降级为累计计数模式（与 Python 一致：
       前两次落在"整块重复"分支返回 <0，第 4 次同值触发 count 模式） */
    a = ia_new();
    gap = 0;
    CHECK(ia_push(a, 0, blk, 10, &out, &gap) == 10 && gap == 1,
          "same-fi 首块");
    CHECK(ia_push(a, 0, blk, 10, &out, &gap) < 0, "same-fi 1 次：整块重复");
    CHECK(ia_push(a, 0, blk, 10, &out, &gap) < 0, "same-fi 2 次：整块重复");
    CHECK(ia_push(a, 0, blk, 10, &out, &gap) == 10, "same-fi 3 次：转 count 模式");
    CHECK(ia_last_index(a) == 20, "count 模式按累计样本推进 next");
    ia_free(a);
}

static void test_rpeak_on_synthetic(void) {
    RPeakDetector *d = rpd_new();
    RrSink sink;
    const int fs = 125;
    const int total = 20 * fs; /* 20 s */
    int idx = 0;
    int i;

    memset(&sink, 0, sizeof(sink));
    while (idx < total) {
        float buf[64];
        int n = 25; /* 200 ms 一块，与 App 轮询节奏一致 */
        int k;
        if (idx + n > total) {
            n = total - idx;
        }
        for (k = 0; k < n; k++) {
            buf[k] = (float)ecg_at((double)(idx + k) / (double)fs);
        }
        rpd_push(d, buf, n, fs, on_rr, &sink);
        idx += n;
    }
    printf("  合成 ECG: R峰 %ld, RR %d 个, 首个 %.1f ms, usable=%d\n",
           rpd_peak_count(d), sink.n, sink.n ? sink.rr[0] : 0.0,
           rpd_signal_usable(d));
    CHECK(sink.n >= 15, "20 s / 60 bpm 至少检出 15 个 RR");
    if (sink.n > 0) {
        double sum = 0.0;
        double mean;
        for (i = 0; i < sink.n; i++) {
            sum += sink.rr[i];
        }
        mean = sum / (double)sink.n;
        printf("  RR 均值 %.2f ms\n", mean);
        CHECK(mean > 970.0 && mean < 1030.0, "RR 均值 ≈ 1000 ms（±30）");
        CHECK(sink.rr[0] > 900.0 && sink.rr[0] < 1100.0, "首个 RR 合理");
    }
    CHECK(rpd_signal_usable(d) == 1, "合成 ECG 判为可用信号");

    /* 缺口后不跨缺口出 RR */
    rpd_mark_gap(d);
    {
        int before = sink.n;
        float buf[125];
        int k;
        for (k = 0; k < 125; k++) {
            buf[k] = (float)ecg_at((double)(idx + k) / (double)fs);
        }
        rpd_push(d, buf, 125, 125, on_rr, &sink);
        printf("  缺口后补 1 s：新增 RR %d\n", sink.n - before);
        CHECK(sink.n - before <= 1, "mark_gap 后最多 1 个 RR 建基准");
    }
    rpd_free(d);
}

static void test_rpeak_on_noise(void) {
    RPeakDetector *d = rpd_new();
    RrSink sink;
    int i;
    memset(&sink, 0, sizeof(sink));
    g_seed = 999;
    for (i = 0; i < 10; i++) {
        float buf[125];
        int k;
        for (k = 0; k < 125; k++) {
            buf[k] = (float)(0.3 * frand());
        }
        rpd_push(d, buf, 125, 125, on_rr, &sink);
    }
    printf("  纯噪声: RR %d 个, usable=%d\n", sink.n, rpd_signal_usable(d));
    CHECK(sink.n <= 2, "纯噪声几乎不出 RR");
    CHECK(rpd_signal_usable(d) == 0, "纯噪声被判为不可用");
    rpd_free(d);
}

static void test_hrv(void) {
    int i;
    hrv_reset();
    CHECK(hrv_count() == 0 && isnan(hrv_rmssd()), "空 HRV 返回 NaN");
    for (i = 0; i < 10; i++) {
        hrv_add((i % 2) ? 1000.0 : 900.0);
    }
    CHECK(hrv_count() == 10, "hrv_count == 10");
    printf("  HRV: RMSSD=%.1f SDNN=%.1f pNN50=%.3f\n", hrv_rmssd(),
           hrv_sdnn(), hrv_pnn50());
    CHECK(fabs(hrv_rmssd() - 100.0) < 0.001, "交替 900/1000 → RMSSD=100");
    CHECK(fabs(hrv_pnn50() - 1.0) < 0.001, "交替 900/1000 → pNN50=1.0（0..1）");
    CHECK(fabs(hrv_mean_rr() - 950.0) < 0.001, "mean_rr == 950");
    CHECK(fabs(hrv_last_rr() - 900.0) < 0.001, "last_rr == 900");
}

int main(void) {
    printf("core_stub 自检\n");
    test_crc();
    test_build_request();
    test_frame_parse();
    test_rtdata_parse();
    test_aligner();
    test_rpeak_on_synthetic();
    test_rpeak_on_noise();
    test_hrv();
    printf("结果: %d 通过, %d 失败\n", g_pass, g_fail);
    return g_fail == 0 ? 0 : 1;
}
