/* er1_proto.c —— ER1 命令构造 + RT_DATA 解析 */

#include "er1_proto.h"

#include "er1_frame.h" /* 复用 er1_crc8 / ER1_MAGIC */

#include <math.h>
#include <string.h>

/* int16 → mV 的比例（= 1806.3 / 732119.04 ≈ 0.0024672 mV/LSB）
 * 用 double 计算，避免编译器把 1806.3/732119.04 折成 float 丢精度。 */
static double er1_mv_scale(void)
{
    return 1806.3 / 732119.04;
}

static uint16_t rd_u16le(const uint8_t *b)
{
    return (uint16_t)((uint16_t)b[0] | ((uint16_t)b[1] << 8));
}

static uint32_t rd_u32le(const uint8_t *b)
{
    return (uint32_t)b[0] | ((uint32_t)b[1] << 8) | ((uint32_t)b[2] << 16) |
           ((uint32_t)b[3] << 24);
}

/* ------------------------------------------------------------------------- */
/* 请求帧构造                                                                 */
/* ------------------------------------------------------------------------- */
size_t er1_build_get_rt_data(uint8_t out[16], uint8_t pkg_no)
{
    if (out == NULL) {
        return 0;
    }
    out[0] = ER1_MAGIC; /* 0xA5 */
    out[1] = ER1_CMD_GET_RT_DATA;
    out[2] = (uint8_t)(~ER1_CMD_GET_RT_DATA); /* 0xFC */
    out[3] = 0x00;                            /* pkgType: 请求 */
    out[4] = pkg_no;
    out[5] = 0x01; /* len = 1 */
    out[6] = 0x00;
    out[7] = (uint8_t)ER1_RT_DATA_SAMPLES; /* 0x7D = 125 */
    out[8] = er1_crc8(out, 8);
    return ER1_GET_RT_DATA_FRAME_LEN; /* 9 */
}

/* ------------------------------------------------------------------------- */
/* 波形换算                                                                   */
/* ------------------------------------------------------------------------- */
float er1_adc_to_mv(int16_t raw)
{
    if (raw == ER1_INVALID_SAMPLE) {
        return NAN; /* 0x7FFF = 无效哨兵 */
    }
    return (float)((double)raw * er1_mv_scale());
}

/* ------------------------------------------------------------------------- */
/* RtParam 解析                                                               */
/* ------------------------------------------------------------------------- */
int er1_parse_rt_param(const uint8_t *content, uint16_t len, Er1RtParam *out)
{
    uint8_t sys_flag;

    if (out == NULL) {
        return -1;
    }
    memset(out, 0, sizeof(*out));
    if (content == NULL || len < ER1_RT_PARAM_LEN) {
        return -1;
    }

    sys_flag = content[2];
    out->hr = rd_u16le(content + 0);
    out->sys_flag = sys_flag;
    out->battery = content[3];
    out->run_status = content[8];
    out->first_index = rd_u32le(content + 9);

    out->r_flag = (uint8_t)(sys_flag & 0x01u);
    out->bad_signal = (uint8_t)((sys_flag & 0x02u) ? 1u : 0u);
    out->poor_signal = (uint8_t)((sys_flag & 0x04u) ? 1u : 0u);
    out->battery_state = (uint8_t)((sys_flag & 0xC0u) >> 6);
    out->cur_status = (uint8_t)(out->run_status & 0x0Fu);
    out->last_status = (uint8_t)((out->run_status & 0xF0u) >> 4);
    out->record_time_valid = (uint8_t)((out->run_status & 0x02u) ? 1u : 0u);
    out->record_time = out->record_time_valid ? rd_u32le(content + 4) : 0u;
    out->contact_ok =
        (uint8_t)((out->bad_signal == 0 && out->poor_signal == 0 && out->cur_status != 7)
                      ? 1u
                      : 0u);
    return 0;
}

/* ------------------------------------------------------------------------- */
/* 波形段                                                                     */
/* ------------------------------------------------------------------------- */
int er1_rt_wave_count(const uint8_t *content, uint16_t len)
{
    int n;

    if (content == NULL || len < ER1_RT_PARAM_LEN + 2u) {
        return -1;
    }
    n = (int)(len - ER1_RT_PARAM_LEN - 2u) / 2;
    return n;
}

int er1_parse_rt_data(const uint8_t *content, uint16_t len, Er1RtParam *out_param,
                      float *wave_mv, int wave_cap, int *n_invalid)
{
    int n_total;
    int n_write;
    int i;
    int invalid = 0;
    const uint8_t *wave;

    if (n_invalid != NULL) {
        *n_invalid = 0;
    }
    if (out_param != NULL) {
        if (er1_parse_rt_param(content, len, out_param) != 0) {
            return -1;
        }
    }
    /* 至少要有 20B param + 2B 点数 */
    if (content == NULL || len < ER1_RT_PARAM_LEN + 2u) {
        return -1;
    }

    wave = content + ER1_RT_PARAM_LEN + 2u; /* 跳过 [20,22) 的声明点数 */
    n_total = er1_rt_wave_count(content, len);
    if (n_total < 0) {
        return -1;
    }
    n_write = (wave_cap > 0 && n_total > wave_cap) ? wave_cap : n_total;
    if (n_write > 0 && wave_mv == NULL) {
        return -1;
    }

    for (i = 0; i < n_write; i++) {
        int16_t raw = (int16_t)((uint16_t)wave[2 * i] | ((uint16_t)wave[2 * i + 1] << 8));
        if (raw == ER1_INVALID_SAMPLE) {
            wave_mv[i] = NAN;
            invalid++;
        } else {
            wave_mv[i] = (float)((double)raw * er1_mv_scale());
        }
    }
    /* 若发生截断，无效样本计数只统计已写入的部分 */
    if (n_invalid != NULL) {
        *n_invalid = invalid;
    }
    return n_write;
}
