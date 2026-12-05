/**
 * ER1 心率桥 · 平台无关核心（C11）
 *
 * 三端共用：ESP32 固件、nRF52 固件、主机单元测试。
 * 算法与 Python 版 `bridge/rpeak.py`、Kotlin 版 `bridge/android/.../Dsp.kt` 逐句同构，
 * 保证同一段信号在三个实现上算出同样的 RR（host_test 里有对拍）。
 *
 * 设计约束（嵌入式友好）：
 *  - 无动态内存（不用 malloc），全部数组由调用方静态分配；
 *  - 无浮点除法以外的库依赖，仅需 math.h；
 *  - 解析器/检测器状态可 memcpy 快照，便于调试与回放。
 */
#ifndef ER1_CORE_H
#define ER1_CORE_H

#include <stddef.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

/* ------------------------------------------------------------------ 帧协议 */

#define ER1_MAGIC        0xA5
#define ER1_MAX_CONTENT  1280
#define ER1_HEADER_LEN   7
#define ER1_PARSER_BUF   2048

/** CRC-8/ATM：poly 0x07, init 0, refin/refout=false, xorout 0。
 *  校验向量：er1_crc8("123456789") == 0xF4 */
uint8_t er1_crc8(const uint8_t *data, size_t n);

typedef struct {
    uint8_t  buf[ER1_PARSER_BUF];
    size_t   len;
    uint32_t frames;    /**< 成功解出的帧数 */
    uint32_t bad_crc;   /**< CRC 错 */
    uint32_t dropped;   /**< 因缓冲溢出被丢弃的字节 */
} er1_parser_t;

void er1_parser_reset(er1_parser_t *p);

/** 解出一帧时回调；content 指向解析器内部缓冲，仅在回调期间有效。 */
typedef void (*er1_frame_cb)(uint8_t cmd, uint8_t pkg_type, uint8_t pkg_no,
                             const uint8_t *content, uint16_t len, void *user);

/** 喂任意长度的字节流；返回本次解出的帧数。 */
int er1_parser_feed(er1_parser_t *p, const uint8_t *data, size_t n,
                    er1_frame_cb cb, void *user);

/** 组请求帧；pkg_no 会被原地自增（255 回绕 0）。返回写入字节数，0 表示失败。 */
size_t er1_encode(uint8_t *out, size_t cap, uint8_t cmd,
                  const uint8_t *content, size_t clen, uint8_t *pkg_no);

/* --------------------------------------------------------------- RT_DATA */

/** RT_DATA(0x03) 的 content：20B RtParam + u16 点数 + int16 波形。
 *  `wave` 指向 content 内部，不做拷贝。 */
typedef struct {
    uint16_t hr;
    uint8_t  sys_flag;
    uint8_t  battery;
    uint8_t  run_status;
    uint8_t  record_time_valid;
    uint32_t record_time;
    uint32_t first_index;
    uint16_t n_samples;   /**< 实际样本数（声明值与实际不符时取实际） */
    const uint8_t *wave;  /**< int16 LE，长度 n_samples*2 */
} er1_rt_data_t;

int   er1_parse_rt_data(const uint8_t *content, size_t len, er1_rt_data_t *out);
/** ADC 原始值 → mV；0x7FFF（=32767）表示无效点，返回 NAN。 */
float er1_sample_to_mv(int16_t raw);

#define ER1_RT_FIRST_INDEX_OFF 9u   /**< RtParam 里 firstIndex 的偏移 */

/* ---------------------------------------------------------------- 0x2A37 */

#define HR_FLAG_CONTACT      0x06   /**< bit1-2=0b11：支持并已检测到接触 */
#define HR_FLAG_RR           0x10   /**< bit4：后面跟 2 字节×n 的 RR（1/1024 s） */
#define HR_RR_UNITS_PER_MS   (1024.0f / 1000.0f)

/** 组一条 0x2A37。has_rr=0 时输出 2 字节（flags=0x06）。返回字节数。 */
int hr_packet_build(uint8_t *out, size_t cap, int hr_bpm, int has_rr, float rr_ms);

/** 解析一条 0x2A37（验收用）。rr_ms/n_rr 可为 NULL。 */
int hr_packet_parse(const uint8_t *data, size_t n, int *hr, int *has_rr,
                    float *rr_ms, int max_rr, int *n_rr);

/* ------------------------------------------------------------------- DSP */

#define RPEAK_MAX_SAMPLES 1024   /**< 8 s @128 Hz 的滑窗上限 */

typedef struct {
    float index;     /**< 绝对亚采样样本序号 */
    float amp;       /**< 带通幅度 */
    float rr_ms;     /**< 与上一个峰的间隔；has_rr=0 时为 0 */
    float hr_bpm;    /**< 瞬时心率；has_rr=0 时为 0 */
    float quality;   /**< 0..1，峰高 / p92 */
    int   has_rr;
} rpeak_event_t;

/** 窗口内候选峰（供检测器内部排序用，不需要外部访问）。 */
typedef struct {
    int32_t idx;
    float   height;
} rpeak_cand_t;

typedef struct {
    /* 参数 */
    float fs;
    float min_rr_ms, max_rr_ms, integration_ms, search_ms, noise_gate_ratio;
    int   post_ctx, pre_ctx, buffer_samples, min_window, min_dist;

    /* 流式缓冲 */
    float   buf[RPEAK_MAX_SAMPLES];
    int     len;
    int32_t buf_start;
    int     has_last_emit;
    double  last_emit;
    int     has_spki;
    float   spki;

    /* 内部工作区（避免在栈上开大数组） */
    float   work[RPEAK_MAX_SAMPLES];        /* 带通后的窗口 */
    float   env[RPEAK_MAX_SAMPLES];         /* 能量包络 */
    float   pre[RPEAK_MAX_SAMPLES + 1];     /* 前缀和 */
    float   sorted[RPEAK_MAX_SAMPLES];      /* 百分位排序副本 */
    rpeak_cand_t cand[RPEAK_MAX_SAMPLES];   /* 候选峰 */

    /* 统计 */
    int   resets, gaps, peaks, rejected_short, rejected_long;
    float last_quality;
} rpeak_t;

void rpeak_init(rpeak_t *r, float fs);
void rpeak_reset(rpeak_t *r);
/** 数据不连续（丢包/序号跳变/无效样本）时调用。 */
void rpeak_mark_gap(rpeak_t *r);

/** 喂一块 mV 样本（NAN 视为间隙，整块作废并重置）；返回新检出的峰数。 */
int rpeak_push(rpeak_t *r, const float *samples, int n,
               rpeak_event_t *out, int max_out);

/* ------------------------------------------------------------- 合成心电 */

typedef struct {
    float    fs, hr_bpm, variability, noise_mv;
    uint32_t rng;
    double   t_sec, phase_sec;
} mock_ecg_t;

void mock_ecg_init(mock_ecg_t *m, float fs, float hr_bpm, float variability,
                   float noise_mv, uint32_t seed);
int  mock_ecg_next(mock_ecg_t *m, float *out, int n);

/* -------------------------------------------------------------- 桥接逻辑 */

/** 桥输出的一次心率事件（平台层收到后组 0x2A37 并 notify）。 */
typedef struct {
    int   hr;
    int   has_rr;
    float rr_ms;
} hr_event_t;

typedef struct {
    rpeak_t  det;
    int      has_first;
    uint32_t last_first_index;
    uint16_t last_count;
    uint16_t fallback_hr;
    uint32_t last_peak_ms;
    uint32_t now_ms;
} er1_bridge_t;

void er1_bridge_init(er1_bridge_t *b, float fs);

/** 喂一帧 RT_DATA 的 content。返回产出事件数。
 *  @param now_ms 平台单调时钟（毫秒），用于兜底超时 */
int er1_bridge_feed_rt(er1_bridge_t *b, const uint8_t *content, size_t len,
                       uint32_t now_ms, hr_event_t *out, int max_out);

/** 周期调用（建议 1 s）：连续 3 s 检不到 R 峰时退化为"只发心率"。 */
int er1_bridge_tick(er1_bridge_t *b, uint32_t now_ms, hr_event_t *out, int max_out);

/** 直接喂样本（演示模式用）。 */
int er1_bridge_feed_samples(er1_bridge_t *b, const float *samples, int n,
                            uint32_t now_ms, hr_event_t *out, int max_out);

#ifdef __cplusplus
}
#endif
#endif /* ER1_CORE_H */
