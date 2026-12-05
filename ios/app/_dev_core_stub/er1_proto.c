#include "er1_proto.h"

#include <math.h>
#include <string.h>

#include "er1_frame.h"

/* mV 换算：raw * 1806.3 / 732119.04 */
#define ER1_MV_SCALE (1806.3f / 732119.04f)

static uint16_t rd_u16le(const uint8_t *b) {
    return (uint16_t)((uint16_t)b[0] | (uint16_t)((uint16_t)b[1] << 8));
}

static uint32_t rd_u32le(const uint8_t *b) {
    return (uint32_t)b[0] | ((uint32_t)b[1] << 8) | ((uint32_t)b[2] << 16) |
           ((uint32_t)b[3] << 24);
}

static void wr_u16le(uint8_t *b, uint16_t v) {
    b[0] = (uint8_t)(v & 0xFF);
    b[1] = (uint8_t)((v >> 8) & 0xFF);
}

size_t er1_build_get_rt_data(uint8_t out[16], uint8_t pkg_no) {
    uint8_t *p = out;
    if (p == NULL) {
        return 0;
    }
    p[0] = (uint8_t)ER1_MAGIC;
    p[1] = (uint8_t)ER1_CMD_GET_RT_DATA;
    p[2] = (uint8_t)(~ER1_CMD_GET_RT_DATA & 0xFF);
    p[3] = 0x00; /* 请求 pkgType=0 */
    p[4] = pkg_no;
    wr_u16le(p + 5, 1);                  /* content 长度 = 1 */
    p[7] = (uint8_t)ER1_RT_DATA_SAMPLES; /* 0x7D = 125 */
    p[8] = er1_crc8(p, 8);               /* CRC 覆盖前 8 字节 */
    return ER1_GET_RT_DATA_FRAME_LEN;    /* 9 */
}

float er1_adc_to_mv(int16_t raw) {
    if ((uint16_t)raw == (uint16_t)ER1_INVALID_SAMPLE) {
        return NAN;
    }
    return (float)raw * ER1_MV_SCALE;
}

int er1_parse_rt_param(const uint8_t *content, uint16_t len, Er1RtParam *out) {
    uint8_t sys_flag;
    uint8_t run_status;
    uint8_t valid;

    if (content == NULL || len < (uint16_t)ER1_RT_PARAM_LEN || out == NULL) {
        return -1;
    }
    sys_flag = content[2];
    run_status = content[8];
    valid = (uint8_t)((run_status & 0x02u) ? 1u : 0u);

    memset(out, 0, sizeof(*out));
    out->hr = rd_u16le(content + 0);
    out->sys_flag = sys_flag;
    out->battery = content[3];
    out->record_time = valid ? rd_u32le(content + 4) : 0u;
    out->run_status = run_status;
    out->first_index = rd_u32le(content + 9);

    out->r_flag = (uint8_t)(sys_flag & 0x01u);
    out->bad_signal = (uint8_t)((sys_flag & 0x02u) ? 1u : 0u);
    out->poor_signal = (uint8_t)((sys_flag & 0x04u) ? 1u : 0u);
    out->battery_state = (uint8_t)((sys_flag & 0xC0u) >> 6);
    out->record_time_valid = valid;
    out->cur_status = (uint8_t)(run_status & 0x0Fu);
    out->last_status = (uint8_t)((run_status & 0xF0u) >> 4);
    out->contact_ok =
        (uint8_t)((out->bad_signal == 0 && out->poor_signal == 0 && out->cur_status != 7)
                      ? 1u
                      : 0u);
    return 0;
}

int er1_rt_wave_count(const uint8_t *content, uint16_t len) {
    int avail;
    if (content == NULL || len < (uint16_t)(ER1_RT_PARAM_LEN + 2)) {
        return -1;
    }
    avail = ((int)len - ER1_RT_PARAM_LEN - 2) / 2;
    return avail < 0 ? 0 : avail;
}

int er1_parse_rt_data(const uint8_t *content, uint16_t len, Er1RtParam *out_param,
                      float *wave_mv, int wave_cap, int *n_invalid) {
    int avail;
    int n;
    int i;
    int invalid = 0;

    if (n_invalid != NULL) {
        *n_invalid = 0;
    }
    if (content == NULL || len < (uint16_t)ER1_RT_PARAM_LEN) {
        return -1;
    }
    if (out_param != NULL && er1_parse_rt_param(content, len, out_param) < 0) {
        return -1;
    }

    avail = er1_rt_wave_count(content, len);
    if (avail <= 0) {
        return 0; /* 只有参数、没有波形（波形开关未开时就是这样，合法） */
    }
    if (wave_mv == NULL || wave_cap <= 0) {
        return 0;
    }
    n = avail < wave_cap ? avail : wave_cap;
    for (i = 0; i < n; i++) {
        const uint8_t *sp = content + ER1_RT_PARAM_LEN + 2 + (size_t)i * 2u;
        int16_t raw = (int16_t)rd_u16le(sp);
        if ((uint16_t)raw == (uint16_t)ER1_INVALID_SAMPLE) {
            wave_mv[i] = NAN;
            invalid++;
        } else {
            wave_mv[i] = er1_adc_to_mv(raw);
        }
    }
    if (n_invalid != NULL) {
        *n_invalid = invalid;
    }
    return n;
}
