/* er1_frame.c —— 流式拆帧（实现见 er1_frame.h 的协议说明） */

#include "er1_frame.h"

#include <stdlib.h>
#include <string.h>

/* 粘包缓冲上限（revB B-3 修复）：
 *   content 长度字段是 u16，合法帧最大 7 头 + 65535 content + 1 CRC = 65543 字节。
 *   旧上限 4096 会把设备一次回的 ≥4089B 0xF3 数据块当"假帧头"静默丢掉（文件收不全
 *   却报 complete）。现在按协议最大帧 + 单次 feed 余量取 64KiB+，正常大块不再丢。
 *   若某个候选帧头声明的总长超过该上限，才按垃圾字节跳过。 */
#define ER1_FRAME_MAX_CONTENT 0xFFFFu
#define ER1_FRAME_MAX_TOTAL \
    (ER1_HEADER_LEN + 1u + (size_t)ER1_FRAME_MAX_CONTENT) /* 65543 */
/* 额外 64KiB 余量：保证"已缓冲的最大半包 + 一次任意大 feed"不会触发丢旧字节 */
#define ER1_FRAME_BUF_MAX (ER1_FRAME_MAX_TOTAL + 65536u) /* 131079 */

struct Er1FrameParser {
    uint8_t *buf;       /* 未消费字节 */
    size_t len;         /* 有效字节数 */
    size_t cap;         /* 已分配容量 */

    unsigned crc_errors;
    unsigned dropped;
    unsigned ok_frames;
};

/* ------------------------------------------------------------------------- */
/* CRC-8/ATM：poly=0x07, init=0, refin/refout=false, xorout=0                 */
/* ------------------------------------------------------------------------- */
uint8_t er1_crc8(const uint8_t *data, size_t n)
{
    uint8_t crc = 0;
    size_t i;
    int b;

    if (data == NULL) {
        return 0;
    }
    for (i = 0; i < n; i++) {
        crc ^= data[i];
        for (b = 0; b < 8; b++) {
            if (crc & 0x80u) {
                crc = (uint8_t)((crc << 1) ^ 0x07u);
            } else {
                crc = (uint8_t)(crc << 1);
            }
        }
    }
    return crc;
}

/* ------------------------------------------------------------------------- */
/* 生命周期                                                                   */
/* ------------------------------------------------------------------------- */
Er1FrameParser *er1_frame_new(void)
{
    Er1FrameParser *p = (Er1FrameParser *)calloc(1, sizeof(*p));
    if (p == NULL) {
        return NULL;
    }
    p->cap = 512;
    p->buf = (uint8_t *)malloc(p->cap);
    if (p->buf == NULL) {
        free(p);
        return NULL;
    }
    p->len = 0;
    return p;
}

void er1_frame_free(Er1FrameParser *p)
{
    if (p == NULL) {
        return;
    }
    free(p->buf);
    free(p);
}

void er1_frame_reset(Er1FrameParser *p)
{
    if (p == NULL) {
        return;
    }
    p->len = 0;
    p->crc_errors = 0;
    p->dropped = 0;
    p->ok_frames = 0;
}

unsigned er1_frame_crc_errors(const Er1FrameParser *p)
{
    return p ? p->crc_errors : 0;
}

unsigned er1_frame_dropped_bytes(const Er1FrameParser *p)
{
    return p ? p->dropped : 0;
}

unsigned er1_frame_ok_frames(const Er1FrameParser *p)
{
    return p ? p->ok_frames : 0;
}

size_t er1_frame_pending_bytes(const Er1FrameParser *p)
{
    return p ? p->len : 0;
}

/* ------------------------------------------------------------------------- */
/* 内部：确保剩余空间                                                         */
/* ------------------------------------------------------------------------- */
static int frame_reserve(Er1FrameParser *p, size_t need)
{
    size_t cap;
    uint8_t *nb;

    if (p->cap >= need) {
        return 0;
    }
    cap = p->cap;
    while (cap < need) {
        cap *= 2;
    }
    nb = (uint8_t *)realloc(p->buf, cap);
    if (nb == NULL) {
        return -1; /* 内存不足：丢弃本批数据，保持流可用 */
    }
    p->buf = nb;
    p->cap = cap;
    return 0;
}

/* 丢弃前 n 字节（n <= p->len），把剩余字节搬到头部 */
static void frame_consume(Er1FrameParser *p, size_t n)
{
    if (n == 0) {
        return;
    }
    if (n >= p->len) {
        p->len = 0;
        return;
    }
    memmove(p->buf, p->buf + n, p->len - n);
    p->len -= n;
}

/* 在缓冲区 [start, p->len) 内找一条**完整且 CRC 正确**的候选帧。
 *
 * 用途：当前候选帧头声明的 len 很大、字节还没到齐时（例如垃圾数据里恰好出现
 * 一个 0xA5 + cmd/~cmd 的假帧头），如果后面已经躺着一条完整好帧，说明当前候选
 * 是假帧头：立即跳过去，避免为了等这条"假大帧"把后面的真帧一起吞掉。
 * 正常 BLE 半包（后续没有完整帧）时扫描一遍剩余字节就返回，代价很小。
 *
 * 返回帧起点偏移；找不到返回 (size_t)-1。 */
static size_t frame_find_valid_ahead(const Er1FrameParser *p, size_t start)
{
    size_t pos = start;

    while (p->len - pos >= ER1_MIN_FRAME_LEN) {
        size_t length, total;

        if (p->buf[pos] != ER1_MAGIC) {
            pos++;
            continue;
        }
        if (p->len - pos < ER1_HEADER_LEN) {
            break;
        }
        if ((uint8_t)(p->buf[pos + 1] ^ p->buf[pos + 2]) != 0xFFu) {
            pos++;
            continue;
        }
        length = (size_t)p->buf[pos + 5] | ((size_t)p->buf[pos + 6] << 8);
        total = ER1_HEADER_LEN + 1u + length;
        if (total > ER1_FRAME_BUF_MAX || p->len - pos < total) {
            pos++;
            continue;
        }
        if (er1_crc8(p->buf + pos, total - 1) == p->buf[pos + total - 1]) {
            return pos;
        }
        pos++;
    }
    return (size_t)-1;
}

/* ------------------------------------------------------------------------- */
/* 主入口：喂字节流，逐条回调完整帧                                           */
/* ------------------------------------------------------------------------- */
int er1_frame_feed(Er1FrameParser *p, const uint8_t *buf, size_t n,
                   er1_frame_cb cb, void *ud)
{
    size_t pos = 0;      /* 相对本次缓冲的扫描位置 */
    size_t consumed = 0; /* 已确认属于"帧"的字节（用于统计 dropped） */
    int emitted = 0;

    if (p == NULL) {
        return 0;
    }
    if (buf != NULL && n > 0) {
        size_t keep = p->len;
        /* 缓冲上限保护：剩余 + 新增 超过上限时，丢掉最旧的一半，
         * 避免上游一直喂垃圾把内存吃光（真机路径不会触发）。 */
        if (keep + n > ER1_FRAME_BUF_MAX) {
            size_t drop = keep + n - ER1_FRAME_BUF_MAX;
            if (drop > keep) {
                drop = keep;
            }
            frame_consume(p, drop);
        }
        if (frame_reserve(p, p->len + n) != 0) {
            return 0;
        }
        memcpy(p->buf + p->len, buf, n);
        p->len += n;
    }

    for (;;) {
        size_t idx;
        size_t length, total;

        /* 1) 找下一个 0xA5 帧头 */
        idx = pos;
        while (idx < p->len && p->buf[idx] != ER1_MAGIC) {
            idx++;
        }
        if (idx >= p->len) {
            /* 全是垃圾：整段丢弃 */
            p->dropped += (unsigned)(p->len - pos);
            pos = p->len;
            break;
        }
        if (idx > pos) {
            /* 帧与帧之间的垃圾字节 */
            p->dropped += (unsigned)(idx - pos);
            consumed += (idx - pos); /* 垃圾也算已消费，避免重复计数 */
            pos = idx;
        }

        /* 2) 帧头是否收全 */
        if (p->len - pos < ER1_HEADER_LEN) {
            break; /* 等后续字节 */
        }
        /* 3) cmd / ~cmd 自校验（假帧头） */
        if ((uint8_t)(p->buf[pos + 1] ^ p->buf[pos + 2]) != 0xFFu) {
            p->dropped += 1;
            consumed += 1;
            pos += 1;
            continue;
        }

        /* 4) 长度字段 */
        length = (size_t)p->buf[pos + 5] | ((size_t)p->buf[pos + 6] << 8);
        total = ER1_HEADER_LEN + 1u + length;
        if (total > ER1_FRAME_BUF_MAX) {
            /* 明显是假帧头：跳过 1 字节重新同步 */
            p->dropped += 1;
            consumed += 1;
            pos += 1;
            continue;
        }
        if (p->len - pos < total) {
            size_t alt = frame_find_valid_ahead(p, pos + 1);

            if (alt != (size_t)-1) {
                /* 后面已有完整好帧 → 当前是假帧头，跳过它重同步 */
                p->dropped += (unsigned)(alt - pos);
                consumed += alt - pos;
                pos = alt;
                continue;
            }
            break; /* 半包：等后续字节 */
        }

        /* 5) CRC 校验（覆盖 [pos, pos+total-1)） */
        {
            uint8_t crc_recv = p->buf[pos + total - 1];
            uint8_t crc_calc = er1_crc8(p->buf + pos, total - 1);
            if (crc_recv != crc_calc) {
                p->crc_errors += 1;
                p->dropped += 1;
                consumed += 1;
                pos += 1; /* 从下一个字节重新同步，别丢掉后面的好帧 */
                continue;
            }
        }

        /* 6) 回调一条完整帧 */
        p->ok_frames += 1;
        emitted += 1;
        if (cb != NULL) {
            cb(ud, p->buf[pos + 1], p->buf[pos + 3], p->buf[pos + 4],
               p->buf + pos + ER1_HEADER_LEN, (uint16_t)length);
        }
        pos += total;
        consumed += total;
    }

    /* 未消费的字节移到缓冲头部，等下次 feed */
    frame_consume(p, pos);
    (void)consumed;
    return emitted;
}
