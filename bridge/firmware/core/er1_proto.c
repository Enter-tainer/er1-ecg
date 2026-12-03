/** ER1 帧协议 + RT_DATA + 0x2A37 编解码。见 er1_core.h 的说明。 */
#include "er1_core.h"

#include <string.h>

/* ------------------------------------------------------------------ CRC8 */

uint8_t er1_crc8(const uint8_t *data, size_t n)
{
    uint8_t crc = 0;
    size_t i;
    int k;
    if (data == NULL) {
        return 0;
    }
    for (i = 0; i < n; i++) {
        crc ^= data[i];
        for (k = 0; k < 8; k++) {
            crc = (crc & 0x80u) ? (uint8_t)((crc << 1) ^ 0x07u) : (uint8_t)(crc << 1);
        }
    }
    return crc;
}

/* ----------------------------------------------------------------- 组帧 */

size_t er1_encode(uint8_t *out, size_t cap, uint8_t cmd,
                  const uint8_t *content, size_t clen, uint8_t *pkg_no)
{
    size_t total;
    uint8_t no;

    if (out == NULL || pkg_no == NULL || clen > 0xFFFFu) {
        return 0;
    }
    total = ER1_HEADER_LEN + clen + 1u;
    if (total > cap) {
        return 0;
    }
    no = *pkg_no;
    out[0] = ER1_MAGIC;
    out[1] = cmd;
    out[2] = (uint8_t)(~cmd);
    out[3] = 0x00;                       /* 请求 pkgType 恒为 0 */
    out[4] = no;
    out[5] = (uint8_t)(clen & 0xFFu);
    out[6] = (uint8_t)((clen >> 8) & 0xFFu);
    if (clen > 0 && content != NULL) {
        memcpy(out + ER1_HEADER_LEN, content, clen);
    }
    out[ER1_HEADER_LEN + clen] = er1_crc8(out, ER1_HEADER_LEN + clen);

    no++;
    if (no >= 255u) {
        no = 0;
    }
    *pkg_no = no;
    return total;
}

/* --------------------------------------------------------------- 解帧器 */

void er1_parser_reset(er1_parser_t *p)
{
    if (p == NULL) {
        return;
    }
    p->len = 0;
    p->frames = 0;
    p->bad_crc = 0;
    p->dropped = 0;
}

static int er1_u16le(const uint8_t *b)
{
    return (int)b[0] | ((int)b[1] << 8);
}

int er1_parser_feed(er1_parser_t *p, const uint8_t *data, size_t n,
                    er1_frame_cb cb, void *user)
{
    int emitted = 0;
    size_t i = 0;

    if (p == NULL || data == NULL || n == 0) {
        return 0;
    }
    /* 追加到缓冲；不够就丢掉最旧的（正常不会发生，仅防御） */
    if (p->len + n > ER1_PARSER_BUF) {
        size_t keep = ER1_PARSER_BUF > n ? ER1_PARSER_BUF - n : 0;
        size_t drop = p->len > keep ? p->len - keep : 0;
        if (drop > 0) {
            memmove(p->buf, p->buf + drop, p->len - drop);
            p->len -= drop;
            p->dropped += (uint32_t)drop;
        }
        if (n > ER1_PARSER_BUF) {
            p->dropped += (uint32_t)(n - ER1_PARSER_BUF);
            data += (n - ER1_PARSER_BUF);
            n = ER1_PARSER_BUF;
        }
    }
    memcpy(p->buf + p->len, data, n);
    p->len += n;

    while (i + 3u <= p->len) {
        size_t total;
        int len;
        if (p->buf[i] != ER1_MAGIC ||
            (uint8_t)(p->buf[i + 1] ^ p->buf[i + 2]) != 0xFFu) {
            i++;
            continue;
        }
        if (i + ER1_HEADER_LEN > p->len) {
            break;                              /* 头还没收全 */
        }
        len = er1_u16le(p->buf + i + 5);
        if (len < 0 || (size_t)len > ER1_MAX_CONTENT) {
            i++;                                /* 长度非法，重新找同步 */
            continue;
        }
        total = ER1_HEADER_LEN + (size_t)len + 1u;
        if (i + total > p->len) {
            break;                              /* 帧还没收全 */
        }
        if (er1_crc8(p->buf + i, ER1_HEADER_LEN + (size_t)len) != p->buf[i + ER1_HEADER_LEN + (size_t)len]) {
            p->bad_crc++;
            i++;
            continue;
        }
        p->frames++;
        emitted++;
        if (cb != NULL) {
            cb(p->buf[i + 1], p->buf[i + 3], p->buf[i + 4],
               p->buf + i + ER1_HEADER_LEN, (uint16_t)len, user);
        }
        i += total;
    }

    if (i > 0) {
        if (i >= p->len) {
            p->len = 0;
        } else {
            memmove(p->buf, p->buf + i, p->len - i);
            p->len -= i;
        }
    }
    return emitted;
}

/* --------------------------------------------------------------- RT_DATA */

static uint32_t er1_u32le(const uint8_t *b)
{
    return (uint32_t)b[0] | ((uint32_t)b[1] << 8) | ((uint32_t)b[2] << 16) |
           ((uint32_t)b[3] << 24);
}

int er1_parse_rt_data(const uint8_t *content, size_t len, er1_rt_data_t *out)
{
    uint16_t declared;
    size_t payload;
    size_t n;

    if (content == NULL || out == NULL || len < 20u) {
        return 0;
    }
    memset(out, 0, sizeof(*out));
    out->hr = (uint16_t)er1_u16le(content + 0);
    out->sys_flag = content[2];
    out->battery = content[3];
    out->run_status = content[8];
    out->record_time_valid = (uint8_t)((content[8] & 0x02u) ? 1u : 0u);
    if (out->record_time_valid && len >= 13u) {
        out->record_time = er1_u32le(content + 4);
    }
    if (len >= 13u) {
        out->first_index = er1_u32le(content + ER1_RT_FIRST_INDEX_OFF);
    }
    if (len < 22u) {
        return 1;                               /* 只有参数，没有波形 */
    }
    declared = (uint16_t)er1_u16le(content + 20);
    payload = len - 22u;
    n = payload / 2u;
    if (n > 0xFFFFu) {
        n = 0xFFFFu;
    }
    out->n_samples = (declared == n) ? declared : (uint16_t)n;
    out->wave = content + 22;
    return 1;
}

float er1_sample_to_mv(int16_t raw)
{
    /* Er1DataController.a(byte,byte)：0x7FFF 特判为无效 */
    if (raw == 32767) {
        return __builtin_nanf("");
    }
    return (float)raw * (1806.3f / 732119.04f);
}

/* ---------------------------------------------------------------- 0x2A37 */

int hr_packet_build(uint8_t *out, size_t cap, int hr_bpm, int has_rr, float rr_ms)
{
    int hr;
    if (out == NULL) {
        return 0;
    }
    hr = hr_bpm;
    if (hr < 1) {
        hr = 1;
    }
    if (hr > 255) {
        hr = 255;
    }
    if (!has_rr || rr_ms <= 0.0f) {
        if (cap < 2u) {
            return 0;
        }
        out[0] = HR_FLAG_CONTACT;
        out[1] = (uint8_t)hr;
        return 2;
    }
    if (cap < 4u) {
        return 0;
    }
    {
        long units = (long)(rr_ms * HR_RR_UNITS_PER_MS + 0.5f);
        if (units < 1) {
            units = 1;
        }
        if (units > 0xFFFF) {
            units = 0xFFFF;
        }
        out[0] = (uint8_t)(HR_FLAG_CONTACT | HR_FLAG_RR);
        out[1] = (uint8_t)hr;
        out[2] = (uint8_t)(units & 0xFF);
        out[3] = (uint8_t)((units >> 8) & 0xFF);
        return 4;
    }
}

int hr_packet_parse(const uint8_t *data, size_t n, int *hr, int *has_rr,
                    float *rr_ms, int max_rr, int *n_rr)
{
    int flags;
    size_t off = 1;
    int h = 0;
    int count = 0;

    if (data == NULL || n < 2u) {
        return 0;
    }
    flags = data[0];
    if ((flags & 0x01) != 0) {
        if (n < 3u) {
            return 0;
        }
        h = (int)data[1] | ((int)data[2] << 8);
        off = 3;
    } else {
        h = data[1];
        off = 2;
    }
    if ((flags & 0x08) != 0) {
        off += 2;                               /* 能量消耗 */
    }
    if ((flags & HR_FLAG_RR) != 0) {
        while (off + 1u < n && count < max_rr) {
            int units = (int)data[off] | ((int)data[off + 1] << 8);
            if (rr_ms != NULL) {
                rr_ms[count] = (float)units / HR_RR_UNITS_PER_MS;
            }
            count++;
            off += 2;
        }
    }
    if (hr != NULL) {
        *hr = h;
    }
    if (has_rr != NULL) {
        *has_rr = (flags & HR_FLAG_RR) ? 1 : 0;
    }
    if (n_rr != NULL) {
        *n_rr = count;
    }
    return 1;
}
