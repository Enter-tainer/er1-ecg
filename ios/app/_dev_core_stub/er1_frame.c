#include "er1_frame.h"

#include <stdlib.h>
#include <string.h>

/* 缓冲上限：超过就丢掉旧数据重新同步（RT_DATA 一帧约 300 B，这里留足余量） */
#define ER1_BUF_MAX (256u * 1024u)

struct Er1FrameParser {
    uint8_t *buf;
    size_t cap;
    size_t len;
    unsigned long ok;      /* 成功帧数 */
    unsigned long crc_err; /* CRC 错误次数 */
    unsigned long dropped; /* 重同步/垃圾字节丢弃数 */
};

uint8_t er1_crc8(const uint8_t *data, size_t n) {
    uint8_t crc = 0x00u;
    size_t i;
    int b;
    if (data == NULL) {
        return 0;
    }
    for (i = 0; i < n; i++) {
        crc ^= data[i];
        for (b = 0; b < 8; b++) {
            if (crc & 0x80u) {
                crc = (uint8_t)((uint8_t)(crc << 1) ^ 0x07u);
            } else {
                crc = (uint8_t)(crc << 1);
            }
        }
    }
    return crc;
}

Er1FrameParser *er1_frame_new(void) {
    Er1FrameParser *p = (Er1FrameParser *)calloc(1, sizeof(*p));
    if (p == NULL) {
        return NULL;
    }
    p->cap = 4096;
    p->buf = (uint8_t *)malloc(p->cap);
    if (p->buf == NULL) {
        free(p);
        return NULL;
    }
    return p;
}

void er1_frame_free(Er1FrameParser *p) {
    if (p == NULL) {
        return;
    }
    free(p->buf);
    free(p);
}

unsigned er1_frame_crc_errors(const Er1FrameParser *p) {
    return p ? (unsigned)p->crc_err : 0u;
}

unsigned er1_frame_dropped_bytes(const Er1FrameParser *p) {
    return p ? (unsigned)p->dropped : 0u;
}

unsigned er1_frame_ok_frames(const Er1FrameParser *p) {
    return p ? (unsigned)p->ok : 0u;
}

size_t er1_frame_pending_bytes(const Er1FrameParser *p) {
    return p ? p->len : 0u;
}

void er1_frame_reset(Er1FrameParser *p) {
    if (p == NULL) {
        return;
    }
    p->len = 0;
    p->ok = 0;
    p->crc_err = 0;
    p->dropped = 0;
}

static int er1__append(Er1FrameParser *p, const uint8_t *buf, size_t n) {
    if (n == 0) {
        return 0;
    }
    if (p->len + n > ER1_BUF_MAX) {
        p->dropped += (unsigned long)p->len;
        p->len = 0;
    }
    if (p->len + n > p->cap) {
        size_t ncap = p->cap;
        uint8_t *nb;
        while (ncap < p->len + n) {
            ncap *= 2;
        }
        if (ncap > ER1_BUF_MAX) {
            ncap = ER1_BUF_MAX;
        }
        nb = (uint8_t *)realloc(p->buf, ncap);
        if (nb == NULL) {
            return -1;
        }
        p->buf = nb;
        p->cap = ncap;
    }
    memcpy(p->buf + p->len, buf, n);
    p->len += n;
    return 0;
}

int er1_frame_feed(Er1FrameParser *p, const uint8_t *buf, size_t n,
                   er1_frame_cb cb, void *ud) {
    size_t pos = 0;
    int produced = 0;
    if (p == NULL) {
        return 0;
    }
    if (er1__append(p, buf, n) < 0) {
        return 0;
    }

    while (pos < p->len) {
        size_t avail = p->len - pos;
        uint16_t content_len;
        size_t total;

        /* 1) 找帧头 0xA5 */
        if (p->buf[pos] != (uint8_t)ER1_MAGIC) {
            size_t k = pos;
            while (k < p->len && p->buf[k] != (uint8_t)ER1_MAGIC) {
                k++;
            }
            p->dropped += (unsigned long)(k - pos);
            pos = k;
            if (pos >= p->len) {
                break;
            }
            avail = p->len - pos;
        }

        /* 2) 至少要有完整帧头 */
        if (avail < (size_t)ER1_HEADER_LEN) {
            break;
        }

        /* 3) cmd/~cmd 校验；不符则从下一个字节重新同步 */
        if ((uint8_t)(p->buf[pos + 1] ^ p->buf[pos + 2]) != 0xFFu) {
            p->dropped++;
            pos += 1;
            continue;
        }

        /* 4) 长度字段 */
        content_len = (uint16_t)((uint16_t)p->buf[pos + 5] |
                                 (uint16_t)((uint16_t)p->buf[pos + 6] << 8));
        total = (size_t)ER1_HEADER_LEN + 1u + (size_t)content_len;
        if (total < (size_t)ER1_MIN_FRAME_LEN) {
            p->dropped++;
            pos += 1;
            continue;
        }
        if (avail < total) {
            break; /* 等后续字节（半包） */
        }

        /* 5) CRC 校验（帧尾 1 字节） */
        if (p->buf[pos + total - 1] != er1_crc8(p->buf + pos, total - 1)) {
            p->crc_err++;
            p->dropped++;
            pos += 1; /* 从下一字节重同步，避免整段丢弃后漏掉好帧 */
            continue;
        }

        /* 6) 回调（content 指向内部缓冲，仅回调期间有效） */
        p->ok++;
        produced++;
        if (cb != NULL) {
            cb(ud, p->buf[pos + 1], p->buf[pos + 3], p->buf[pos + 4],
               p->buf + pos + ER1_HEADER_LEN, content_len);
        }
        pos += total;
    }

    /* 7) 未消费的尾巴移到开头 */
    if (pos > 0) {
        size_t remain = p->len - pos;
        if (remain > 0) {
            memmove(p->buf, p->buf + pos, remain);
        }
        p->len = remain;
    }
    return produced;
}
