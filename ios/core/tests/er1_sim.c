/* er1_sim.c —— ER1 设备侧协议模拟器（见 er1_sim.h） */

#include "er1_sim.h"

#include "../er1_file_sync.h"
#include "../er1_frame.h"

#include <stdlib.h>
#include <string.h>

#define SIM_OUT_INIT 4096u
#define SIM_REQ_FRAME_MAX 64u

/* ------------------------------------------------------------------------- */
/* 小工具                                                                     */
/* ------------------------------------------------------------------------- */
static uint32_t rd_u32le(const uint8_t *b)
{
    return (uint32_t)b[0] | ((uint32_t)b[1] << 8) | ((uint32_t)b[2] << 16) |
           ((uint32_t)b[3] << 24);
}

static void wr_u32le(uint8_t *b, uint32_t v)
{
    b[0] = (uint8_t)(v & 0xFFu);
    b[1] = (uint8_t)((v >> 8) & 0xFFu);
    b[2] = (uint8_t)((v >> 16) & 0xFFu);
    b[3] = (uint8_t)((v >> 24) & 0xFFu);
}

static int sim_ensure(Er1Sim *s, size_t extra)
{
    size_t need;
    size_t cap;
    uint8_t *nb;

    need = s->out_len + extra;
    if (need <= s->out_cap) {
        return 0;
    }
    cap = s->out_cap;
    while (cap < need) {
        cap *= 2u;
    }
    nb = (uint8_t *)realloc(s->out, cap);
    if (nb == NULL) {
        return -1;
    }
    s->out = nb;
    s->out_cap = cap;
    return 0;
}

static void sim_emit(Er1Sim *s, uint8_t cmd, uint8_t pkg_type, uint8_t pkg_no,
                     const uint8_t *content, uint16_t len)
{
    uint8_t hdr[7];
    uint8_t crc;
    size_t total = 8u + (size_t)len;

    if (sim_ensure(s, total) != 0) {
        return;
    }
    hdr[0] = ER1_MAGIC;
    hdr[1] = cmd;
    hdr[2] = (uint8_t)(~cmd);
    hdr[3] = pkg_type;
    hdr[4] = pkg_no;
    hdr[5] = (uint8_t)(len & 0xFFu);
    hdr[6] = (uint8_t)((len >> 8) & 0xFFu);
    memcpy(s->out + s->out_len, hdr, sizeof(hdr));
    if (len > 0 && content != NULL) {
        memcpy(s->out + s->out_len + sizeof(hdr), content, len);
    }
    crc = er1_crc8(s->out + s->out_len, (size_t)len + 7u);
    s->out[s->out_len + 7u + len] = crc;
    s->out_len += total;
    s->resp_frames++;
}

static int sim_find_file(const Er1Sim *s, const char *name)
{
    int i;
    for (i = 0; i < s->nfiles; i++) {
        if (strncmp(s->files[i].name, name, ER1_SIM_NAME_LEN) == 0) {
            return i;
        }
    }
    return -1;
}

/* 取下一次错误码规则；命中返回 1 并写 *code。 */
static int sim_take_error(Er1Sim *s, uint8_t cmd, uint8_t *code)
{
    int i;
    for (i = 0; i < s->nerrs; i++) {
        if (s->errs[i].cmd == cmd && s->errs[i].remaining > 0) {
            s->errs[i].remaining--;
            *code = s->errs[i].code;
            return 1;
        }
    }
    return 0;
}

static uint32_t sim_rng(Er1Sim *s)
{
    s->rng = s->rng * 1103515245u + 12345u;
    return (s->rng >> 16) & 0x7FFFu;
}

/* 判断本次响应是否该丢（故障丢弃 / 随机丢包 / 已断连）。返回 1=丢弃。 */
static int sim_should_drop(Er1Sim *s)
{
    if (s->stopped) {
        return 1;
    }
    if (s->drop_next > 0) {
        s->drop_next--;
        return 1;
    }
    if (s->cfg.drop_percent > 0u) {
        if (sim_rng(s) % 100u < s->cfg.drop_percent) {
            return 1;
        }
    }
    return 0;
}

/* ------------------------------------------------------------------------- */
/* 生命周期                                                                   */
/* ------------------------------------------------------------------------- */
void er1_sim_cfg_default(Er1SimCfg *cfg)
{
    if (cfg == NULL) {
        return;
    }
    memset(cfg, 0, sizeof(*cfg));
    cfg->chunk = 244u;
    cfg->battery_state = 0u;
    cfg->battery_percent = 88u;
    cfg->battery_voltage_mv = 4100u;
    cfg->drop_percent = 0u;
    cfg->seed = 1u;
    cfg->on_request = NULL;
    cfg->on_request_ud = NULL;
}

Er1Sim *er1_sim_new(const Er1SimCfg *cfg)
{
    Er1Sim *s = (Er1Sim *)calloc(1, sizeof(*s));
    if (s == NULL) {
        return NULL;
    }
    er1_sim_cfg_default(&s->cfg);
    if (cfg != NULL) {
        s->cfg = *cfg;
    }
    s->out = (uint8_t *)malloc(SIM_OUT_INIT);
    if (s->out == NULL) {
        free(s);
        return NULL;
    }
    s->out_cap = SIM_OUT_INIT;
    s->open_idx = -1;
    s->rng = (s->cfg.seed != 0u) ? s->cfg.seed : 1u;
    return s;
}

void er1_sim_free(Er1Sim *s)
{
    int i;
    if (s == NULL) {
        return;
    }
    for (i = 0; i < s->nfiles; i++) {
        free(s->files[i].data);
    }
    free(s->out);
    free(s);
}

int er1_sim_add_file(Er1Sim *s, const char *name, const uint8_t *data, size_t len)
{
    Er1SimFile *f;
    uint8_t *copy;

    if (s == NULL || name == NULL || (len > 0 && data == NULL)) {
        return -1;
    }
    if (s->nfiles >= ER1_SIM_MAX_FILES || strlen(name) > ER1_SIM_NAME_LEN) {
        return -1;
    }
    if (sim_find_file(s, name) >= 0) {
        return -1;
    }
    copy = (uint8_t *)malloc(len > 0 ? len : 1u);
    if (copy == NULL) {
        return -1;
    }
    if (len > 0) {
        memcpy(copy, data, len);
    }
    f = &s->files[s->nfiles];
    memset(f, 0, sizeof(*f));
    memcpy(f->name, name, strlen(name));
    f->data = copy;
    f->len = len;
    s->nfiles++;
    return 0;
}

int er1_sim_remove_file(Er1Sim *s, const char *name)
{
    int idx;
    if (s == NULL || name == NULL) {
        return 0;
    }
    idx = sim_find_file(s, name);
    if (idx < 0) {
        return 0;
    }
    free(s->files[idx].data);
    if (idx != s->nfiles - 1) {
        s->files[idx] = s->files[s->nfiles - 1];
    }
    s->nfiles--;
    if (s->open_idx == idx) {
        s->open_idx = -1;
    }
    return 1;
}

void er1_sim_reset_conn(Er1Sim *s)
{
    if (s == NULL) {
        return;
    }
    s->out_len = 0;
    s->open_idx = -1;
    s->drop_next = 0;
    s->dup_next_chunk = 0;
    s->corrupt_next_chunk = 0;
    s->empty_next_chunks = 0;
    s->nerrs = 0;
    s->stopped = 0;
    s->stop_after_bytes = 0;
}

void er1_sim_reset_stats(Er1Sim *s)
{
    if (s == NULL) {
        return;
    }
    s->req_frames = 0;
    s->resp_frames = 0;
    s->e4_count = 0;
    s->f1_count = 0;
    s->f2_count = 0;
    s->f3_count = 0;
    s->f4_count = 0;
    s->f3_retry_same_offset = 0;
    s->bytes_served = 0;
    s->last_f2_size = 0;
    s->last_f2_offset = 0;
    s->last_f3_offset = 0;
    s->f3_zero_offset_count = 0;
}

size_t er1_sim_pending(const Er1Sim *s)
{
    return (s != NULL) ? s->out_len : 0u;
}

size_t er1_sim_read(Er1Sim *s, uint8_t *out, size_t cap)
{
    size_t n;
    if (s == NULL || out == NULL || cap == 0u) {
        return 0u;
    }
    n = (s->out_len < cap) ? s->out_len : cap;
    if (n > 0u) {
        memcpy(out, s->out, n);
        memmove(s->out, s->out + n, s->out_len - n);
        s->out_len -= n;
    }
    return n;
}

void er1_sim_set_chunk(Er1Sim *s, uint32_t chunk)
{
    if (s != NULL && chunk > 0u) {
        s->cfg.chunk = chunk;
    }
}

void er1_sim_set_battery_state(Er1Sim *s, uint8_t state)
{
    if (s != NULL) {
        s->cfg.battery_state = state;
    }
}

void er1_sim_set_charging(Er1Sim *s, int on)
{
    if (s != NULL) {
        s->cfg.battery_state = (on != 0) ? 1u : 0u;
    }
}

void er1_sim_set_stopped(Er1Sim *s, int on)
{
    if (s != NULL) {
        s->stopped = (on != 0) ? 1 : 0;
    }
}

void er1_sim_set_stop_after_bytes(Er1Sim *s, uint32_t bytes)
{
    if (s != NULL) {
        s->stop_after_bytes = bytes;
    }
}

void er1_sim_drop_next(Er1Sim *s, int count)
{
    if (s != NULL) {
        s->drop_next = (count > 0) ? count : 0;
    }
}

void er1_sim_duplicate_next_chunk(Er1Sim *s)
{
    if (s != NULL) {
        s->dup_next_chunk = 1;
    }
}

void er1_sim_corrupt_next_chunk(Er1Sim *s)
{
    if (s != NULL) {
        s->corrupt_next_chunk = 1;
    }
}

void er1_sim_empty_next_chunks(Er1Sim *s, int n)
{
    if (s != NULL) {
        s->empty_next_chunks = (n > 0) ? n : 0;
    }
}

void er1_sim_set_force_f2_size(Er1Sim *s, uint32_t size)
{
    if (s != NULL) {
        s->force_f2_size = size;
    }
}

void er1_sim_set_overshoot(Er1Sim *s, int on)
{
    if (s != NULL) {
        s->overshoot = (on != 0) ? 1 : 0;
    }
}

int er1_sim_set_error(Er1Sim *s, uint8_t cmd, uint8_t code, int times)
{
    if (s == NULL || times <= 0 || s->nerrs >= ER1_SIM_MAX_ERR_RULES) {
        return -1;
    }
    s->errs[s->nerrs].cmd = cmd;
    s->errs[s->nerrs].code = code;
    s->errs[s->nerrs].remaining = times;
    s->nerrs++;
    return 0;
}

/* ------------------------------------------------------------------------- */
/* 请求处理                                                                   */
/* ------------------------------------------------------------------------- */
static void sim_resp_e4(Er1Sim *s, uint8_t pkg_no)
{
    uint8_t content[4];
    content[0] = s->cfg.battery_state;
    content[1] = s->cfg.battery_percent;
    content[2] = (uint8_t)(s->cfg.battery_voltage_mv & 0xFFu);
    content[3] = (uint8_t)((s->cfg.battery_voltage_mv >> 8) & 0xFFu);
    sim_emit(s, ER1_SYNC_CMD_BATTERY, 1u, pkg_no, content, 4u);
}

static void sim_resp_f1(Er1Sim *s, uint8_t pkg_no)
{
    uint8_t buf[1 + ER1_SIM_MAX_FILES * ER1_SIM_NAME_LEN];
    size_t n = 0;
    int i;

    if (s->nfiles == 0) {
        sim_emit(s, ER1_SYNC_CMD_FILE_LIST, 1u, pkg_no, NULL, 0u);
        return;
    }
    buf[0] = (uint8_t)s->nfiles;
    n = 1u;
    for (i = 0; i < s->nfiles; i++) {
        memset(buf + n, 0, ER1_SIM_NAME_LEN);
        memcpy(buf + n, s->files[i].name, strlen(s->files[i].name));
        n += ER1_SIM_NAME_LEN;
    }
    sim_emit(s, ER1_SYNC_CMD_FILE_LIST, 1u, pkg_no, buf, (uint16_t)n);
}

static void sim_resp_f2(Er1Sim *s, uint8_t pkg_no, const uint8_t *content,
                        uint16_t len)
{
    char name[ER1_SIM_NAME_LEN + 1];
    uint8_t out[4];
    int idx;

    if (len < 20u) {
        sim_emit(s, ER1_SYNC_CMD_READ_START, 0xFCu, pkg_no, NULL, 0u);
        return;
    }
    memset(name, 0, sizeof(name));
    memcpy(name, content, ER1_SIM_NAME_LEN);
    s->last_f2_offset = rd_u32le(content + ER1_SIM_NAME_LEN);
    idx = sim_find_file(s, name);
    if (idx < 0) {
        s->open_idx = -1;
        sim_emit(s, ER1_SYNC_CMD_READ_START, 0xE0u, pkg_no, NULL, 0u);
        return;
    }
    s->open_idx = idx;
    s->last_f2_size = (s->force_f2_size > 0u) ? s->force_f2_size
                                              : (uint32_t)s->files[idx].len;
    wr_u32le(out, s->last_f2_size);
    sim_emit(s, ER1_SYNC_CMD_READ_START, 1u, pkg_no, out, 4u);
}

static void sim_resp_f3(Er1Sim *s, uint8_t pkg_no, const uint8_t *content,
                        uint16_t len)
{
    uint8_t *chunk;
    uint32_t offset;
    uint32_t remaining;
    uint32_t serve;

    if (len < 4u) {
        sim_emit(s, ER1_SYNC_CMD_READ_DATA, 0xFCu, pkg_no, NULL, 0u);
        return;
    }
    offset = rd_u32le(content);
    s->last_f3_offset = offset;
    if (offset == 0u) {
        s->f3_zero_offset_count++;
    }
    if (s->empty_next_chunks > 0) {
        s->empty_next_chunks--;
        sim_emit(s, ER1_SYNC_CMD_READ_DATA, 1u, pkg_no, NULL, 0u);
        return;
    }
    if (s->open_idx < 0) {
        sim_emit(s, ER1_SYNC_CMD_READ_DATA, 0xE1u, pkg_no, NULL, 0u);
        return;
    }
    {
        const Er1SimFile *f = &s->files[s->open_idx];
        if ((uint64_t)offset > (uint64_t)f->len) {
            sim_emit(s, ER1_SYNC_CMD_READ_DATA, 0xE2u, pkg_no, NULL, 0u);
            return;
        }
        remaining = (uint32_t)(f->len - (size_t)offset);
        serve = s->cfg.chunk;
        if (s->overshoot == 0 && serve > remaining) {
            serve = remaining;
        }
        /* stop_after_bytes：只服务到指定累计字节数，然后断连 */
        if (s->stop_after_bytes > 0u) {
            uint32_t left = s->stop_after_bytes;
            if (s->bytes_served >= (unsigned long)left) {
                s->stopped = 1;
                return;
            }
            left = (uint32_t)((unsigned long)left - s->bytes_served);
            if (serve > left) {
                serve = left;
                s->stopped = 1;
            }
        }
        if (serve == 0u) {
            s->stopped = 1;
            return;
        }
        chunk = (uint8_t *)malloc((size_t)serve);
        if (chunk == NULL) {
            return;
        }
        if (serve <= remaining) {
            memcpy(chunk, f->data + offset, (size_t)serve);
        } else {
            /* overshoot：越过 EOF 的部分填 0x55（真实固件会返回缓冲区残留） */
            memcpy(chunk, f->data + offset, (size_t)remaining);
            memset(chunk + remaining, 0x55, (size_t)(serve - remaining));
        }
        if (s->corrupt_next_chunk) {
            s->corrupt_next_chunk = 0;
            if (serve > 0u) {
                chunk[serve / 2u] ^= 0x5Au;
            }
        }
        sim_emit(s, ER1_SYNC_CMD_READ_DATA, 1u, pkg_no, chunk,
                 (uint16_t)serve);
        if (s->dup_next_chunk) {
            s->dup_next_chunk = 0;
            sim_emit(s, ER1_SYNC_CMD_READ_DATA, 1u, pkg_no, chunk,
                     (uint16_t)serve);
        }
        free(chunk);
        s->bytes_served += (unsigned long)serve;
    }
}

static void sim_count_cmd(Er1Sim *s, uint8_t cmd)
{
    switch (cmd) {
    case ER1_SYNC_CMD_BATTERY:
        s->e4_count++;
        break;
    case ER1_SYNC_CMD_FILE_LIST:
        s->f1_count++;
        break;
    case ER1_SYNC_CMD_READ_START:
        s->f2_count++;
        break;
    case ER1_SYNC_CMD_READ_DATA:
        s->f3_count++;
        break;
    case ER1_SYNC_CMD_READ_END:
        s->f4_count++;
        break;
    default:
        break;
    }
}

static void sim_handle_frame(void *ud, uint8_t cmd, uint8_t pkg_type,
                             uint8_t pkg_no, const uint8_t *content, uint16_t len)
{
    Er1Sim *s = (Er1Sim *)ud;
    uint8_t code = 0u;

    (void)pkg_type; /* 请求侧恒为 0，不校验 */
    s->req_frames++;
    sim_count_cmd(s, cmd);
    if (s->cfg.on_request != NULL) {
        s->cfg.on_request(s->cfg.on_request_ud, cmd, pkg_no, content, len);
    }
    if (sim_should_drop(s)) {
        return;
    }
    switch (cmd) {
    case ER1_SYNC_CMD_BATTERY:
        if (sim_take_error(s, cmd, &code)) {
            sim_emit(s, cmd, code, pkg_no, NULL, 0u);
        } else {
            sim_resp_e4(s, pkg_no);
        }
        break;
    case ER1_SYNC_CMD_FILE_LIST:
        if (sim_take_error(s, cmd, &code)) {
            sim_emit(s, cmd, code, pkg_no, NULL, 0u);
        } else {
            sim_resp_f1(s, pkg_no);
        }
        break;
    case ER1_SYNC_CMD_READ_START:
        if (sim_take_error(s, cmd, &code)) {
            sim_emit(s, cmd, code, pkg_no, NULL, 0u);
        } else {
            sim_resp_f2(s, pkg_no, content, len);
        }
        break;
    case ER1_SYNC_CMD_READ_DATA:
        if (sim_take_error(s, cmd, &code)) {
            sim_emit(s, cmd, code, pkg_no, NULL, 0u);
        } else {
            sim_resp_f3(s, pkg_no, content, len);
        }
        break;
    case ER1_SYNC_CMD_READ_END:
        if (sim_take_error(s, cmd, &code)) {
            sim_emit(s, cmd, code, pkg_no, NULL, 0u);
        } else {
            s->open_idx = -1;
            sim_emit(s, cmd, 1u, pkg_no, NULL, 0u);
        }
        break;
    default:
        /* 未知命令：回 0xFD FormatUnsupport，便于发现引擎 bug */
        sim_emit(s, cmd, 0xFDu, pkg_no, NULL, 0u);
        break;
    }
}

int er1_sim_send(void *ud, const uint8_t *frame, size_t n)
{
    Er1Sim *s = (Er1Sim *)ud;
    Er1FrameParser *p;
    uint8_t sink[SIM_REQ_FRAME_MAX];

    if (s == NULL || frame == NULL) {
        return -1;
    }
    /* 每条 send 都是一条完整请求帧（引擎不会把一条帧拆两次 send）；
     * 仍按"可能粘包"处理，超出 64B 的请求直接丢弃。 */
    if (n > sizeof(sink)) {
        return -1;
    }
    memcpy(sink, frame, n);
    p = er1_frame_new();
    if (p == NULL) {
        return -1;
    }
    er1_frame_feed(p, sink, n, sim_handle_frame, s);
    er1_frame_free(p);
    return 0;
}

size_t er1_sim_pump(Er1Sim *s, er1_sim_feed_fn feed, void *ud)
{
    uint8_t buf[512];
    size_t total = 0u;
    size_t n;

    if (s == NULL || feed == NULL) {
        return 0u;
    }
    while ((n = er1_sim_read(s, buf, sizeof(buf))) > 0u) {
        feed(ud, buf, n);
        total += n;
    }
    return total;
}

void er1_sim_dump(const Er1Sim *s, char *out, size_t cap)
{
    size_t i;
    size_t pos = 0;
    static const char hex[] = "0123456789ABCDEF";

    if (out == NULL || cap == 0u) {
        return;
    }
    for (i = 0; i < s->out_len && pos + 3u < cap; i++) {
        out[pos++] = hex[(s->out[i] >> 4) & 0x0Fu];
        out[pos++] = hex[s->out[i] & 0x0Fu];
        if (pos + 1u < cap) {
            out[pos++] = ' ';
        }
    }
    out[pos] = '\0';
}
