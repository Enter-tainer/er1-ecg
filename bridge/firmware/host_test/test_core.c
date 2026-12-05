/** 主机单元测试：不需要任何硬件/蓝牙，验证协议、DSP、桥接逻辑。
 *  构建：clang -std=c11 -O2 -I core core/*.c host_test/test_core.c -o build/test_core
 */
#include "er1_core.h"

#include <math.h>
#include <stdio.h>
#include <string.h>

static int g_fail;
static int g_checks;

#define CHECK(cond, ...)                       \
    do {                                       \
        g_checks++;                            \
        if (!(cond)) {                         \
            g_fail++;                          \
            printf("  [FAIL] " __VA_ARGS__);   \
            printf("\n");                      \
        }                                      \
    } while (0)

#define CHECK_NEAR(a, b, tol, ...)                                          \
    do {                                                                    \
        g_checks++;                                                         \
        double _a = (double)(a), _b = (double)(b);                          \
        if (fabs(_a - _b) > (double)(tol)) {                                \
            g_fail++;                                                       \
            printf("  [FAIL] " __VA_ARGS__);                                \
            printf("  (got %.4f want %.4f)\n", _a, _b);                     \
        }                                                                   \
    } while (0)

/* 大对象只能放静态区（rpeak_t 约 20 KB） */
static rpeak_t g_det;
static er1_bridge_t g_bridge;

/* ------------------------------------------------------------------ 协议 */

static void test_crc8(void)
{
    const uint8_t v[] = {'1', '2', '3', '4', '5', '6', '7', '8', '9'};
    printf("[CRC8]\n");
    CHECK(er1_crc8(v, sizeof(v)) == 0xF4u, "crc8(\"123456789\") 应为 0xF4");
    CHECK(er1_crc8(NULL, 0) == 0u, "空输入应为 0");
}

static void test_frame_roundtrip(void)
{
    uint8_t buf[64];
    uint8_t no = 254;
    uint8_t content[2] = {0x7D, 0x00};
    size_t n;
    er1_parser_t parser;
    int got = 0;
    uint8_t got_cmd = 0, got_no = 0;
    size_t got_len = 0;

    printf("[帧编解码]\n");
    n = er1_encode(buf, sizeof(buf), 0x03, content, sizeof(content), &no);
    CHECK(n == 7 + 2 + 1, "请求帧长度应为 10，实得 %zu", n);
    CHECK(buf[0] == 0xA5 && buf[1] == 0x03 && buf[2] == 0xFC, "帧头应为 A5 03 FC");
    CHECK(no == 0, "pkgNo 254 之后应回绕为 0，实得 %u", no);

    er1_parser_reset(&parser);
    er1_parser_feed(&parser, buf, n, NULL, NULL);
    CHECK(parser.frames == 1u, "一次喂整帧应解出 1 帧，实得 %u", parser.frames);

    /* CRC 错必须丢弃 */
    er1_parser_reset(&parser);
    buf[n - 1] ^= 0xFFu;
    er1_parser_feed(&parser, buf, n, NULL, NULL);
    CHECK(parser.frames == 0u && parser.bad_crc >= 1u, "坏 CRC 应被丢弃");
}

/** 用静态全局接收回调结果 */
static uint8_t cb_cmd, cb_no;
static uint16_t cb_len;
static uint8_t cb_first;
static int cb_count;

static void frame_cb(uint8_t cmd, uint8_t pkg_type, uint8_t pkg_no,
                     const uint8_t *content, uint16_t len, void *user)
{
    (void)pkg_type;
    (void)user;
    cb_cmd = cmd;
    cb_no = pkg_no;
    cb_len = len;
    cb_first = (len > 0) ? content[0] : 0;
    cb_count++;
}

static void test_parser_callback_and_split(void)
{
    uint8_t buf[64];
    uint8_t no = 0;
    uint8_t content[3] = {0x11, 0x22, 0x33};
    size_t n;
    er1_parser_t parser;

    printf("[解帧：逐字节与粘包]\n");
    n = er1_encode(buf, sizeof(buf), 0x03, content, sizeof(content), &no);

    cb_count = 0;
    er1_parser_reset(&parser);
    {
        size_t i;
        for (i = 0; i < n; i++) {
            er1_parser_feed(&parser, buf + i, 1, frame_cb, NULL);
        }
    }
    CHECK(cb_count == 1, "逐字节喂应解出 1 帧，实得 %d", cb_count);
    CHECK(cb_cmd == 0x03 && cb_len == 3 && cb_first == 0x11, "回调内容不对");

    /* 两帧粘在一起 */
    cb_count = 0;
    er1_parser_reset(&parser);
    {
        uint8_t two[128];
        uint8_t n2 = 0;
        memcpy(two, buf, n);
        er1_encode(two + n, sizeof(two) - n, 0x03, content, sizeof(content), &n2);
        er1_parser_feed(&parser, two, n * 2, frame_cb, NULL);
    }
    CHECK(cb_count == 2, "粘包应解出 2 帧，实得 %d", cb_count);
}

static void test_rt_data(void)
{
    uint8_t content[22 + 6];
    er1_rt_data_t d;

    printf("[RT_DATA 解析]\n");
    memset(content, 0, sizeof(content));
    content[0] = 55;                       /* hr = 55 */
    content[1] = 0;
    content[2] = 0x03;                     /* sysFlag：接触+有效 */
    content[3] = 54;                       /* battery */
    content[8] = 0x12;                     /* runStatus + recordTime 有效位 */
    content[4] = 0x10; content[5] = 0; content[6] = 0; content[7] = 0;   /* recordTime=16 */
    content[9] = 0x40; content[10] = 0x01; content[11] = 0; content[12] = 0; /* firstIndex=320 */
    content[20] = 3; content[21] = 0;      /* 3 个样本 */
    content[22] = 0x00; content[23] = 0x04;  /* 1024 */
    content[24] = 0x7F; content[25] = 0x7F;  /* 32767 → 无效 */
    content[26] = 0xCE; content[27] = 0xFF;  /* -50 */

    CHECK(er1_parse_rt_data(content, sizeof(content), &d) == 1, "应解析成功");
    CHECK(d.hr == 55, "hr 应为 55，实得 %u", d.hr);
    CHECK(d.battery == 54, "battery 应为 54");
    CHECK(d.first_index == 320u, "firstIndex 应为 320，实得 %u", d.first_index);
    CHECK(d.n_samples == 3, "样本数应为 3，实得 %u", d.n_samples);
    CHECK(d.record_time_valid == 1u && d.record_time == 16u, "recordTime 应为 16");

    CHECK_NEAR(er1_sample_to_mv(1024), 1024.0 * 1806.3 / 732119.04, 1e-4, "ADC→mV 换算");
    CHECK(isnan(er1_sample_to_mv(32767)), "0x7FFF 应转成 NAN");
    CHECK_NEAR(er1_sample_to_mv(-50), -50.0 * 1806.3 / 732119.04, 1e-4, "负值换算");

    /* 只有参数没有波形时也要能解析出心率 */
    CHECK(er1_parse_rt_data(content, 20, &d) == 1 && d.n_samples == 0, "20 字节应只有参数");
}

static void test_hr_packet(void)
{
    uint8_t pkt[8];
    int n, hr = 0, has_rr = 0, n_rr = 0;
    float rr[4];

    printf("[0x2A37 组包]\n");
    n = hr_packet_build(pkt, sizeof(pkt), 60, 1, 1000.0f);
    CHECK(n == 4, "带 RR 应为 4 字节，实得 %d", n);
    CHECK(pkt[0] == 0x16 && pkt[1] == 60 && pkt[2] == 0x00 && pkt[3] == 0x04,
          "1000 ms 应编码为 16 3C 00 04，实得 %02X %02X %02X %02X",
          pkt[0], pkt[1], pkt[2], pkt[3]);

    n = hr_packet_build(pkt, sizeof(pkt), 60, 0, 0.0f);
    CHECK(n == 2 && pkt[0] == 0x06 && pkt[1] == 60, "仅心率应为 06 3C");

    n = hr_packet_build(pkt, sizeof(pkt), 72, 1, 833.0f);
    CHECK(hr_packet_parse(pkt, (size_t)n, &hr, &has_rr, rr, 4, &n_rr) == 1, "解析应成功");
    CHECK(hr == 72 && has_rr == 1 && n_rr == 1, "解析结果不对");
    CHECK_NEAR(rr[0], 833.0f, 1.0f, "RR 往返误差应 < 1 ms");
}

/* --------------------------------------------------------------- DSP/检测 */

typedef struct {
    double mae, max_err, mean_rr, sdnn, rmssd;
    int n_rr, peaks;
    int ok;
} case_result_t;

static case_result_t run_case(float hr_bpm, float noise_mv, float variability,
                              int seconds, uint32_t seed)
{
    mock_ecg_t m;
    float block[128];
    rpeak_event_t ev[16];
    static double rr[4096];
    int n_rr = 0, blk, k, blocks;
    case_result_t r;
    double nominal = 60000.0 / (double)hr_bpm;

    memset(&r, 0, sizeof(r));
    rpeak_init(&g_det, 125.0f);
    mock_ecg_init(&m, 125.0f, hr_bpm, variability, noise_mv, seed);

    blocks = (seconds * 125) / 128;
    for (blk = 0; blk < blocks; blk++) {
        int cnt;
        mock_ecg_next(&m, block, 128);
        cnt = rpeak_push(&g_det, block, 128, ev, 16);
        for (k = 0; k < cnt; k++) {
            if (ev[k].has_rr && n_rr < 4096) {
                rr[n_rr++] = (double)ev[k].rr_ms;
            }
        }
    }
    r.n_rr = n_rr;
    r.peaks = g_det.peaks;
    if (n_rr < 5) {
        return r;
    }
    {
        int i;
        double sum = 0.0, sum_sq = 0.0, sum_d = 0.0, sum_d2 = 0.0;
        double prev = rr[0];
        for (i = 0; i < n_rr; i++) {
            double e = fabs(rr[i] - nominal);
            if (e > r.max_err) {
                r.max_err = e;
            }
            sum += e;
            sum += 0.0;
            sum_sq += rr[i];
        }
        r.mae = sum / n_rr;
        r.mean_rr = sum_sq / n_rr;
        for (i = 0; i < n_rr; i++) {
            double d = rr[i] - r.mean_rr;
            sum_d += d * d;
        }
        r.sdnn = sqrt(sum_d / n_rr);
        for (i = 1; i < n_rr; i++) {
            double d = rr[i] - prev;
            sum_d2 += d * d;
            prev = rr[i];
        }
        r.rmssd = sqrt(sum_d2 / (n_rr - 1));
    }
    r.ok = 1;
    return r;
}

static void test_rr_accuracy(void)
{
    struct {
        float hr;
        float noise;
    } cases[] = {
        {60.0f, 0.0f}, {90.0f, 0.0f}, {120.0f, 0.0f}, {45.0f, 0.0f},
    };
    size_t i;

    printf("\n[RR 精度（125 Hz 合成心电，30 s）]\n");
    printf("  目标HR |  拍数 | 平均RR(ms) |   MAE(ms) | 最大偏差(ms)\n");
    for (i = 0; i < sizeof(cases) / sizeof(cases[0]); i++) {
        case_result_t c = run_case(cases[i].hr, cases[i].noise, 0.0f, 30, 42u);
        printf("  %5.0f  | %5d | %10.1f | %9.2f | %12.2f\n",
               cases[i].hr, c.n_rr, c.mean_rr, c.mae, c.max_err);
        CHECK(c.n_rr >= (int)(30 * cases[i].hr / 60.0) - 6, "%.0f bpm 拍数太少", cases[i].hr);
        CHECK(c.mae < 3.0, "%.0f bpm MAE 应 < 3 ms，实得 %.2f", cases[i].hr, c.mae);
    }
}

static void test_noise(void)
{
    float sigmas[] = {0.05f, 0.10f, 0.20f};
    size_t i;

    printf("\n[噪声鲁棒性（60 bpm）]\n");
    printf("  噪声σ(mV) | 拍数 |   MAE(ms) | 最大偏差(ms)\n");
    for (i = 0; i < sizeof(sigmas) / sizeof(sigmas[0]); i++) {
        case_result_t c = run_case(60.0f, sigmas[i], 0.0f, 30, 42u);
        printf("  %9.2f | %4d | %9.2f | %12.2f\n", sigmas[i], c.n_rr, c.mae, c.max_err);
        if (sigmas[i] <= 0.10f) {
            CHECK(c.mae < 5.0, "σ=%.2f 时 MAE 应 < 5 ms，实得 %.2f", sigmas[i], c.mae);
        }
    }
}

static void test_pure_noise(void)
{
    float block[128];
    rpeak_event_t ev[16];
    int blk, total = 0;
    int blocks = (60 * 125) / 128;
    uint32_t rng = 0x1234567u;

    printf("\n[纯噪声 60 s（应 0 误检）]\n");
    rpeak_init(&g_det, 125.0f);
    for (blk = 0; blk < blocks; blk++) {
        int i, cnt;
        for (i = 0; i < 128; i++) {
            /* 真·纯噪声：只放底噪，没有任何心电结构 */
            rng ^= rng << 13;
            rng ^= rng >> 17;
            rng ^= rng << 5;
            block[i] = ((float)(rng & 0xFFFFu) / 32768.0f - 1.0f) * 0.02f;
        }
        cnt = rpeak_push(&g_det, block, 128, ev, 16);
        total += cnt;
    }
    printf("  误检峰数 = %d（gaps=%d resets=%d）\n", total, g_det.gaps, g_det.resets);
    CHECK(total == 0, "纯噪声不应检出错峰，实得 %d", total);
}

static void test_hrv(void)
{
    case_result_t c = run_case(60.0f, 0.0f, 0.08f, 60, 42u);
    printf("\n[HRV 还原（RSA 0.08）]\n");
    printf("  SDNN=%.1f ms  RMSSD=%.1f ms  拍数=%d\n", c.sdnn, c.rmssd, c.n_rr);
    CHECK(c.sdnn > 10.0, "SDNN 应体现 RSA 变化，实得 %.1f", c.sdnn);
    CHECK(c.rmssd > 10.0, "RMSSD 应体现 RSA 变化，实得 %.1f", c.rmssd);
}

static void test_nan_reset(void)
{
    float block[128];
    rpeak_event_t ev[16];
    int i;

    printf("\n[无效样本处理]\n");
    rpeak_init(&g_det, 125.0f);
    for (i = 0; i < 128; i++) {
        block[i] = 0.0f;
    }
    rpeak_push(&g_det, block, 128, ev, 16);
    block[10] = NAN;
    rpeak_push(&g_det, block, 128, ev, 16);
    printf("  gaps=%d resets=%d\n", g_det.gaps, g_det.resets);
    CHECK(g_det.gaps >= 1, "遇到无效样本应记录 gap");
}

/* ------------------------------------------------------------ 桥接逻辑 */

static size_t build_rt_frame(uint8_t *out, size_t cap, uint16_t hr, uint32_t first_index,
                             const int16_t *wave, uint16_t count, uint8_t *pkg_no)
{
    uint8_t content[22 + 256 * 2];
    size_t len = 22 + (size_t)count * 2;
    uint16_t i;

    memset(content, 0, sizeof(content));
    content[0] = (uint8_t)(hr & 0xFF);
    content[1] = (uint8_t)(hr >> 8);
    content[2] = 0x03;
    content[3] = 54;
    content[8] = 0x02;
    content[9] = (uint8_t)(first_index & 0xFF);
    content[10] = (uint8_t)((first_index >> 8) & 0xFF);
    content[11] = (uint8_t)((first_index >> 16) & 0xFF);
    content[12] = (uint8_t)((first_index >> 24) & 0xFF);
    content[20] = (uint8_t)(count & 0xFF);
    content[21] = (uint8_t)(count >> 8);
    for (i = 0; i < count; i++) {
        content[22 + i * 2] = (uint8_t)((uint16_t)wave[i] & 0xFF);
        content[23 + i * 2] = (uint8_t)(((uint16_t)wave[i] >> 8) & 0xFF);
    }
    return er1_encode(out, cap, 0x03, content, len, pkg_no);
}

static void test_bridge(void)
{
    mock_ecg_t m;
    static uint8_t frame[512];
    static int16_t wave[128];
    uint8_t pkg_no = 0;
    uint32_t fi = 1000, now = 0;
    int blk, blocks = 20;
    hr_event_t ev[8];
    int total_rr = 0, total_hr = 0;

    printf("\n[桥接：RT_DATA → 事件]\n");
    er1_bridge_init(&g_bridge, 125.0f);
    mock_ecg_init(&m, 125.0f, 60.0f, 0.0f, 0.0f, 42u);

    for (blk = 0; blk < blocks; blk++) {
        float f[128];
        size_t n;
        int cnt, k;
        int16_t hr_dev = 60;

        mock_ecg_next(&m, f, 128);
        for (k = 0; k < 128; k++) {
            /* mV → ADC 原始值 */
            wave[k] = (int16_t)lroundf(f[k] / (1806.3f / 732119.04f));
        }
        n = build_rt_frame(frame, sizeof(frame), (uint16_t)hr_dev, fi, wave, 128, &pkg_no);
        now += 1000;
        cnt = er1_bridge_feed_rt(&g_bridge, frame + 7, n - 8, now, ev, 8);
        for (k = 0; k < cnt; k++) {
            if (ev[k].has_rr) {
                total_rr++;
            } else {
                total_hr++;
            }
        }
        fi += 128;
    }
    printf("  带 RR 事件=%d，仅心率事件=%d，peaks=%d\n", total_rr, total_hr, g_bridge.det.peaks);
    CHECK(total_rr >= 15, "20 s 60 bpm 应产出 >=15 个 RR，实得 %d", total_rr);

    /* 同一块重发应被忽略 */
    {
        int before = g_bridge.det.peaks;
        size_t n = build_rt_frame(frame, sizeof(frame), 60, fi - 128, wave, 128, &pkg_no);
        er1_bridge_feed_rt(&g_bridge, frame + 7, n - 8, now, ev, 8);
        CHECK(g_bridge.det.peaks == before, "重复块不应产生新峰");
    }

    /* 兜底：3 s 没峰就该发设备心率 */
    {
        int cnt = er1_bridge_tick(&g_bridge, now + 4000, ev, 8);
        CHECK(cnt == 1 && ev[0].hr == 60 && ev[0].has_rr == 0, "超时应退回仅发心率");
        cnt = er1_bridge_tick(&g_bridge, now + 4500, ev, 8);
        CHECK(cnt == 0, "兜底不应连发");
    }
}

int main(void)
{
    printf("=== ER1 固件核心 单元测试 ===\n\n");
    test_crc8();
    test_frame_roundtrip();
    test_parser_callback_and_split();
    test_rt_data();
    test_hr_packet();
    test_rr_accuracy();
    test_noise();
    test_pure_noise();
    test_hrv();
    test_nan_reset();
    test_bridge();

    printf("\n=== %d 项检查，%d 项失败 ===\n", g_checks, g_fail);
    return g_fail == 0 ? 0 : 1;
}
