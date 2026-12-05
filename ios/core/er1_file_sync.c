/* er1_file_sync.c —— ER1 记录文件回读引擎（实现见 er1_file_sync.h 的协议/语义说明） */

#include "er1_file_sync.h"

#include "er1_frame.h"

#include <stdarg.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

/* ------------------------------------------------------------------------- */
/* 常量                                                                       */
/* ------------------------------------------------------------------------- */

/* 错误码（pkgType 的非 1 值；来自官方 VTMBLEEnum.h，见 docs/ble-protocol.md） */
#define ER1_ERR_NOT_FOUND 0xE0u    /* 文件不存在 */
#define ER1_ERR_OPEN_FAILED 0xE1u  /* 打开失败 */
#define ER1_ERR_READ_FAILED 0xE2u  /* 读块失败 */
#define ER1_ERR_LIST_FAILED 0xF1u  /* 列表失败（与 cmd 0xF1 同值，看位置区分） */
#define ER1_ERR_OCCUPIED 0xFBu     /* DeviceOccupied：设备忙/录制中 */

/* 退避后要重试的目标 */
enum {
    ER1_BACKOFF_BATTERY = 0,
    ER1_BACKOFF_LIST = 1,
    ER1_BACKOFF_OPEN = 2
};

/* 0xF4 收尾类型 */
enum {
    ER1_END_NORMAL = 0, /* 正常读完 → VERIFY */
    ER1_END_BUDGET = 1, /* 会话预算到点 → 保存 offset 后 DONE */
    ER1_END_CANCEL = 2  /* 调用方取消 → 保存 offset 后 DONE */
};

/* ------------------------------------------------------------------------- */
/* 引擎结构                                                                   */
/* ------------------------------------------------------------------------- */
struct Er1SyncEngine {
    Er1SyncIO io;
    Er1SyncCfg cfg;
    Er1FrameParser *parser;

    Er1SyncState state;
    char reason[64];
    int charging_known; /* set_charging() 调用方给的提示 */
    int cancel_req;     /* 粘性取消：置位后任何失败路径都不得把会话重新拉起 */
    int had_verify_failure; /* 有文件因 VERIFY/CRC 失败被跳过 → 终态 reason 降级 */
    int list_only;          /* 1 = 只 LIST 就结束（UI 刷新），不 OPEN/READ */

    uint32_t now;
    uint32_t session_start;
    uint64_t session_bytes;
    uint32_t in_flight_at;
    int waiting; /* 1 = 已发请求，等响应 */
    uint8_t pkg_no;
    uint8_t expect_cmd;

    uint32_t backoff_until;
    uint32_t backoff_ms;
    uint8_t backoff_target;
    uint8_t same_retry;
    uint8_t restart_retry;
    uint8_t verify_fail_count; /* 本文件 VERIFY/CRC 已失败次数（B-2：按文件计，超限 skip） */
    uint8_t session_files_done;
    uint8_t end_kind;

    Er1FileListInfo list;
    uint8_t list_pos;

    char cur_name[ER1_SYNC_NAME_LEN + 1];
    uint32_t cur_size;
    uint32_t cur_offset;
    uint8_t have_file;
    uint8_t cur_size_known;

    /* 状态 JSON 里的 current（用于"文件大小变化才重下"的判定） */
    char resume_name[ER1_SYNC_NAME_LEN + 1];
    uint32_t resume_size;
    uint32_t resume_offset;

    char done[ER1_SYNC_DONE_MAX][ER1_SYNC_NAME_LEN + 1];
    uint8_t done_count;

    unsigned long chunks_written;
    /* v32：上一次写 state.json 时的 cur_offset。每个 4 KB 块都重写整份 JSON + fsync + rename
       代价太大（11 MB ≈ 2900 次），改成每 256 KB / 换文件 / 收尾时才落状态。 */
    uint32_t state_saved_offset;
};

/* ------------------------------------------------------------------------- */
/* 小工具                                                                     */
/* ------------------------------------------------------------------------- */
static uint16_t rd_u16le(const uint8_t *b)
{
    return (uint16_t)((uint16_t)b[0] | ((uint16_t)b[1] << 8));
}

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

static void engine_log(Er1SyncEngine *e, const char *fmt, ...)
{
    char msg[192];
    va_list ap;

    if (e == NULL || e->io.log == NULL) {
        return;
    }
    va_start(ap, fmt);
    (void)vsnprintf(msg, sizeof(msg), fmt, ap);
    va_end(ap);
    msg[sizeof(msg) - 1] = '\0';
    e->io.log(e->io.ud, msg);
}

/* 复制最多 ER1_SYNC_NAME_LEN 字节的 ASCII 名字（调用方保证 src 以 NUL 结尾）。 */
static void copy_name(char dst[ER1_SYNC_NAME_LEN + 1], const char *src)
{
    size_t i = 0;

    if (src == NULL) {
        dst[0] = '\0';
        return;
    }
    while (src[i] != '\0' && i < ER1_SYNC_NAME_LEN) {
        dst[i] = src[i];
        i++;
    }
    dst[i] = '\0';
}

/* ------------------------------------------------------------------------- */
/* 文件名判定                                                                 */
/* ------------------------------------------------------------------------- */
int er1_sync_name_is_record(const char *name)
{
    size_t i;

    if (name == NULL || name[0] != 'R') {
        return 0;
    }
    for (i = 1; i <= 14; i++) {
        if (name[i] < '0' || name[i] > '9') {
            return 0;
        }
    }
    return (name[15] == '\0') ? 1 : 0;
}

int er1_sync_name_is_event(const char *name)
{
    size_t i;

    if (name == NULL || name[0] != 'E') {
        return 0;
    }
    for (i = 1; i <= 14; i++) {
        if (name[i] < '0' || name[i] > '9') {
            return 0;
        }
    }
    return (name[15] == '\0') ? 1 : 0;
}

/* ------------------------------------------------------------------------- */
/* 帧构造（与 er1lib/protocol.py / frame.py 字节一致）                         */
/* ------------------------------------------------------------------------- */
static size_t build_frame(uint8_t *out, uint8_t cmd, uint8_t pkg_no,
                          const uint8_t *content, uint16_t len)
{
    size_t total = 8u + (size_t)len;

    out[0] = ER1_MAGIC;
    out[1] = cmd;
    out[2] = (uint8_t)(~cmd);
    out[3] = 0x00u; /* pkgType：请求 */
    out[4] = pkg_no;
    out[5] = (uint8_t)(len & 0xFFu);
    out[6] = (uint8_t)((len >> 8) & 0xFFu);
    if (len > 0u && content != NULL) {
        memcpy(out + 7, content, len);
    }
    out[7u + len] = er1_crc8(out, 7u + len);
    return total;
}

size_t er1_sync_build_battery(uint8_t out[8], uint8_t pkg_no)
{
    if (out == NULL) {
        return 0;
    }
    return build_frame(out, ER1_SYNC_CMD_BATTERY, pkg_no, NULL, 0u);
}

size_t er1_sync_build_file_list(uint8_t out[8], uint8_t pkg_no)
{
    if (out == NULL) {
        return 0;
    }
    return build_frame(out, ER1_SYNC_CMD_FILE_LIST, pkg_no, NULL, 0u);
}

size_t er1_sync_build_file_open(uint8_t out[28], uint8_t pkg_no, const char *name,
                                uint32_t offset)
{
    uint8_t content[20];

    if (out == NULL || name == NULL || name[0] == '\0') {
        return 0;
    }
    memset(content, 0, sizeof(content));
    {
        size_t n = strlen(name);
        if (n > ER1_SYNC_NAME_LEN) {
            n = ER1_SYNC_NAME_LEN;
        }
        memcpy(content, name, n);
    }
    wr_u32le(content + ER1_SYNC_NAME_LEN, offset);
    return build_frame(out, ER1_SYNC_CMD_READ_START, pkg_no, content,
                       (uint16_t)sizeof(content));
}

size_t er1_sync_build_file_read(uint8_t out[12], uint8_t pkg_no, uint32_t offset)
{
    uint8_t content[4];

    if (out == NULL) {
        return 0;
    }
    wr_u32le(content, offset);
    return build_frame(out, ER1_SYNC_CMD_READ_DATA, pkg_no, content, 4u);
}

size_t er1_sync_build_file_end(uint8_t out[8], uint8_t pkg_no)
{
    if (out == NULL) {
        return 0;
    }
    return build_frame(out, ER1_SYNC_CMD_READ_END, pkg_no, NULL, 0u);
}

/* ------------------------------------------------------------------------- */
/* 响应解析                                                                   */
/* ------------------------------------------------------------------------- */
int er1_sync_parse_battery(const uint8_t *content, uint16_t len, Er1Battery *out)
{
    if (out == NULL) {
        return -1;
    }
    memset(out, 0, sizeof(*out));
    if (content == NULL || len < 2u) {
        return -1;
    }
    out->charging = content[0];
    out->percent = content[1];
    out->voltage_mv = (len >= 4u) ? rd_u16le(content + 2) : 0u;
    return 0;
}

int er1_sync_parse_file_list(const uint8_t *content, uint16_t len,
                             Er1FileListInfo *out)
{
    uint8_t count;
    size_t i;

    if (out == NULL) {
        return -1;
    }
    memset(out, 0, sizeof(*out));
    if (content == NULL || len == 0u) {
        return 0; /* 空列表：官方用 content.len==0 表示 */
    }
    count = content[0];
    if ((size_t)count > ER1_SYNC_LIST_MAX) {
        count = ER1_SYNC_LIST_MAX; /* 截断，不视为非法 */
    }
    if (len < 1u + (size_t)count * ER1_SYNC_NAME_LEN) {
        return -1;
    }
    out->count = count;
    for (i = 0; i < (size_t)count; i++) {
        const uint8_t *src = content + 1u + i * ER1_SYNC_NAME_LEN;
        size_t j;

        for (j = 0; j < ER1_SYNC_NAME_LEN && src[j] != 0u; j++) {
            out->names[i][j] = (char)src[j];
        }
        out->names[i][j] = '\0';
    }
    return 0;
}

int er1_sync_parse_file_size(const uint8_t *content, uint16_t len, uint32_t *out)
{
    if (out == NULL || content == NULL || len < 4u) {
        return -1;
    }
    *out = rd_u32le(content);
    return 0;
}

int er1_sync_parse_chunk(const uint8_t *content, uint16_t len,
                         const uint8_t **data, uint16_t *n)
{
    if (data == NULL || n == NULL) {
        return -1;
    }
    if (len > 0u && content == NULL) {
        return -1;
    }
    *data = content;
    *n = len;
    return 0;
}

/* ------------------------------------------------------------------------- */
/* 状态 JSON —— 写                                                             */
/* ------------------------------------------------------------------------- */
static int json_app(char *out, size_t cap, size_t *pos, const char *fmt, ...)
{
    va_list ap;
    int n;

    if (*pos >= cap) {
        return -1;
    }
    va_start(ap, fmt);
    n = vsnprintf(out + *pos, cap - *pos, fmt, ap);
    va_end(ap);
    if (n < 0 || (size_t)n >= cap - *pos) {
        return -1;
    }
    *pos += (size_t)n;
    return 0;
}

static int format_state_json(const Er1SyncEngine *e, char *out, size_t cap)
{
    size_t pos = 0;
    uint8_t i;

    if (e == NULL || out == NULL || cap == 0u) {
        return -1;
    }
    if (json_app(out, cap, &pos, "{\"v\":1,\"current\":") != 0) {
        return -1;
    }
    if (e->have_file) {
        if (json_app(out, cap, &pos, "{\"name\":\"%s\",\"size\":%lu,\"offset\":%lu}",
                     e->cur_name, (unsigned long)e->cur_size,
                     (unsigned long)e->cur_offset) != 0) {
            return -1;
        }
    } else if (json_app(out, cap, &pos, "null") != 0) {
        return -1;
    }
    if (json_app(out, cap, &pos, ",\"done\":[") != 0) {
        return -1;
    }
    for (i = 0; i < e->done_count; i++) {
        if (json_app(out, cap, &pos, "%s\"%s\"", (i == 0u) ? "" : ",",
                     e->done[i]) != 0) {
            return -1;
        }
    }
    if (json_app(out, cap, &pos, "]}") != 0) {
        return -1;
    }
    return 0;
}

int er1_sync_list_count(const Er1SyncEngine *e)
{
    if (e == NULL) {
        return 0;
    }
    return (int)e->list.count;
}

const char *er1_sync_list_name(const Er1SyncEngine *e, int i)
{
    if (e == NULL || i < 0 || (uint8_t)i >= e->list.count) {
        return NULL;
    }
    return e->list.names[i];
}

int er1_sync_is_done(const Er1SyncEngine *e, const char *name)
{
    uint8_t i;

    if (e == NULL || name == NULL) {
        return 0;
    }
    for (i = 0; i < e->done_count; i++) {
        if (strcmp(e->done[i], name) == 0) {
            return 1;
        }
    }
    return 0;
}

int er1_sync_state_json(const Er1SyncEngine *e, char *out, size_t cap)
{
    return format_state_json(e, out, cap);
}

/* ------------------------------------------------------------------------- */
/* 状态 JSON —— 读（极简 JSON 子集：只认本引擎写出的结构）                       */
/* ------------------------------------------------------------------------- */
typedef struct {
    const char *p;
    const char *end;
} JsonCursor;

static void jc_ws(JsonCursor *c)
{
    while (c->p < c->end &&
           (*c->p == ' ' || *c->p == '\t' || *c->p == '\r' || *c->p == '\n')) {
        c->p++;
    }
}

static int jc_expect(JsonCursor *c, char ch)
{
    jc_ws(c);
    if (c->p >= c->end || *c->p != ch) {
        return -1;
    }
    c->p++;
    return 0;
}

static int jc_string(JsonCursor *c, char *out, size_t cap)
{
    size_t pos = 0;

    jc_ws(c);
    if (c->p >= c->end || *c->p != '"') {
        return -1;
    }
    c->p++;
    while (c->p < c->end && *c->p != '"') {
        char ch = *c->p++;

        if (ch == '\\') {
            if (c->p >= c->end) {
                return -1;
            }
            ch = *c->p++;
            switch (ch) {
            case '"':
            case '\\':
            case '/':
                break;
            case 'n':
                ch = '\n';
                break;
            case 't':
                ch = '\t';
                break;
            case 'r':
                ch = '\r';
                break;
            default:
                return -1; /* 本引擎不产生其它转义 */
            }
        }
        if (cap > 0u && pos + 1u < cap) {
            out[pos] = ch;
        }
        pos++;
    }
    if (c->p >= c->end) {
        return -1;
    }
    c->p++; /* 收尾引号 */
    if (cap > 0u) {
        out[(pos < cap - 1u) ? pos : (cap - 1u)] = '\0';
    }
    return 0;
}

static int jc_u32(JsonCursor *c, uint32_t *out)
{
    uint64_t v = 0;
    int any = 0;

    jc_ws(c);
    while (c->p < c->end && *c->p >= '0' && *c->p <= '9') {
        v = v * 10u + (uint64_t)(*c->p - '0');
        if (v > 0xFFFFFFFFull) {
            return -1;
        }
        c->p++;
        any = 1;
    }
    if (!any) {
        return -1;
    }
    *out = (uint32_t)v;
    return 0;
}

/* 状态 JSON 只认本引擎写出的浅结构；未知键用 skip 跳过时限制递归深度，
 * 防止恶意/损坏的 state.json（如 4090 层 '['）把栈打爆（revB B-6）。 */
#define ER1_JSON_MAX_DEPTH 8

static int jc_skip_value(JsonCursor *c, int depth);

static int jc_skip_array(JsonCursor *c, int depth)
{
    if (depth > ER1_JSON_MAX_DEPTH) {
        return -1;
    }
    if (jc_expect(c, '[') != 0) {
        return -1;
    }
    jc_ws(c);
    if (c->p < c->end && *c->p == ']') {
        c->p++;
        return 0;
    }
    for (;;) {
        if (jc_skip_value(c, depth + 1) != 0) {
            return -1;
        }
        jc_ws(c);
        if (c->p >= c->end) {
            return -1;
        }
        if (*c->p == ',') {
            c->p++;
            continue;
        }
        if (*c->p == ']') {
            c->p++;
            return 0;
        }
        return -1;
    }
}

static int jc_skip_object(JsonCursor *c, int depth)
{
    char key[32];

    if (depth > ER1_JSON_MAX_DEPTH) {
        return -1;
    }
    if (jc_expect(c, '{') != 0) {
        return -1;
    }
    jc_ws(c);
    if (c->p < c->end && *c->p == '}') {
        c->p++;
        return 0;
    }
    for (;;) {
        if (jc_string(c, key, sizeof(key)) != 0 || jc_expect(c, ':') != 0) {
            return -1;
        }
        if (jc_skip_value(c, depth + 1) != 0) {
            return -1;
        }
        jc_ws(c);
        if (c->p >= c->end) {
            return -1;
        }
        if (*c->p == ',') {
            c->p++;
            continue;
        }
        if (*c->p == '}') {
            c->p++;
            return 0;
        }
        return -1;
    }
}

static int jc_skip_value(JsonCursor *c, int depth)
{
    if (depth > ER1_JSON_MAX_DEPTH) {
        return -1;
    }
    jc_ws(c);
    if (c->p >= c->end) {
        return -1;
    }
    if (*c->p == '"') {
        char tmp[2];
        return jc_string(c, tmp, sizeof(tmp));
    }
    if (*c->p == '{') {
        return jc_skip_object(c, depth);
    }
    if (*c->p == '[') {
        return jc_skip_array(c, depth);
    }
    if (c->p + 4 <= c->end && strncmp(c->p, "null", 4) == 0) {
        c->p += 4;
        return 0;
    }
    if (c->p + 4 <= c->end && strncmp(c->p, "true", 4) == 0) {
        c->p += 4;
        return 0;
    }
    if (c->p + 5 <= c->end && strncmp(c->p, "false", 5) == 0) {
        c->p += 5;
        return 0;
    }
    {
        uint32_t dummy = 0;
        return jc_u32(c, &dummy);
    }
}

static int parse_current(JsonCursor *c, Er1SyncEngine *e)
{
    char name[ER1_SYNC_NAME_LEN + 1];
    uint32_t size = 0;
    uint32_t offset = 0;

    if (jc_expect(c, '{') != 0) {
        return -1;
    }
    name[0] = '\0';
    for (;;) {
        char key[24];

        jc_ws(c);
        if (c->p < c->end && *c->p == '}') {
            c->p++;
            break;
        }
        if (jc_string(c, key, sizeof(key)) != 0 || jc_expect(c, ':') != 0) {
            return -1;
        }
        if (strcmp(key, "name") == 0) {
            if (jc_string(c, name, sizeof(name)) != 0) {
                return -1;
            }
        } else if (strcmp(key, "size") == 0) {
            if (jc_u32(c, &size) != 0) {
                return -1;
            }
        } else if (strcmp(key, "offset") == 0) {
            if (jc_u32(c, &offset) != 0) {
                return -1;
            }
        } else if (jc_skip_value(c, 0) != 0) {
            return -1;
        }
        jc_ws(c);
        if (c->p < c->end && *c->p == ',') {
            c->p++;
            continue;
        }
    }
    if (er1_sync_name_is_record(name) && offset <= size) {
        copy_name(e->resume_name, name);
        e->resume_size = size;
        e->resume_offset = offset;
    }
    return 0;
}

static int parse_done(JsonCursor *c, Er1SyncEngine *e)
{
    if (jc_expect(c, '[') != 0) {
        return -1;
    }
    jc_ws(c);
    if (c->p < c->end && *c->p == ']') {
        c->p++;
        return 0;
    }
    for (;;) {
        char name[ER1_SYNC_NAME_LEN + 1];

        if (jc_string(c, name, sizeof(name)) != 0) {
            return -1;
        }
        if (er1_sync_name_is_record(name) && e->done_count < ER1_SYNC_DONE_MAX) {
            copy_name(e->done[e->done_count], name);
            e->done_count++;
        }
        jc_ws(c);
        if (c->p >= c->end) {
            return -1;
        }
        if (*c->p == ',') {
            c->p++;
            continue;
        }
        if (*c->p == ']') {
            c->p++;
            return 0;
        }
        return -1;
    }
}

static void parse_state_json(Er1SyncEngine *e, const char *json)
{
    JsonCursor c;

    if (json == NULL) {
        return;
    }
    c.p = json;
    c.end = json + strlen(json);
    if (jc_expect(&c, '{') != 0) {
        return;
    }
    for (;;) {
        char key[32];

        jc_ws(&c);
        if (c.p < c.end && *c.p == '}') {
            c.p++;
            break;
        }
        if (jc_string(&c, key, sizeof(key)) != 0 || jc_expect(&c, ':') != 0) {
            e->done_count = 0;
            e->resume_name[0] = '\0';
            return;
        }
        if (strcmp(key, "current") == 0) {
            jc_ws(&c);
            if (c.p < c.end && *c.p == 'n') {
                uint32_t dummy = 0;
                if (jc_skip_value(&c, 0) != 0) {
                    return;
                }
                (void)dummy;
            } else if (parse_current(&c, e) != 0) {
                return;
            }
        } else if (strcmp(key, "done") == 0) {
            if (parse_done(&c, e) != 0) {
                return;
            }
        } else if (jc_skip_value(&c, 0) != 0) {
            return;
        }
        jc_ws(&c);
        if (c.p < c.end && *c.p == ',') {
            c.p++;
            continue;
        }
    }
}

/* ------------------------------------------------------------------------- */
/* 引擎：done[] / 状态保存                                                    */
/* ------------------------------------------------------------------------- */
static int done_contains(const Er1SyncEngine *e, const char *name)
{
    uint8_t i;

    for (i = 0; i < e->done_count; i++) {
        if (strcmp(e->done[i], name) == 0) {
            return 1;
        }
    }
    return 0;
}

static void done_add(Er1SyncEngine *e, const char *name)
{
    if (done_contains(e, name)) {
        return;
    }
    if (e->done_count >= ER1_SYNC_DONE_MAX) {
        /* 满了丢最旧的一条，保留最近的，避免 JSON 无限增长 */
        memmove(e->done[0], e->done[1],
                sizeof(e->done[0]) * (ER1_SYNC_DONE_MAX - 1u));
        e->done_count = ER1_SYNC_DONE_MAX - 1u;
    }
    copy_name(e->done[e->done_count], name);
    e->done_count++;
}

static void save_state(Er1SyncEngine *e)
{
    char json[ER1_SYNC_STATE_JSON_CAP];

    if (e == NULL || e->io.state_save == NULL) {
        return;
    }
    if (format_state_json(e, json, sizeof(json)) != 0) {
        engine_log(e, "state json 缓冲不足 (%u)", (unsigned)sizeof(json));
        return;
    }
    if (e->io.state_save(e->io.ud, json) == 0) {
        e->state_saved_offset = e->cur_offset;
    }
}

static void load_state(Er1SyncEngine *e)
{
    char json[ER1_SYNC_STATE_JSON_CAP];
    int n;

    if (e->io.state_load == NULL) {
        return;
    }
    memset(json, 0, sizeof(json));
    n = e->io.state_load(e->io.ud, json, sizeof(json));
    if (n <= 0) {
        return;
    }
    if ((size_t)n >= sizeof(json)) {
        n = (int)sizeof(json) - 1;
    }
    json[n] = '\0';
    parse_state_json(e, json);
}

/* ------------------------------------------------------------------------- */
/* 引擎：状态 / 事件                                                          */
/* ------------------------------------------------------------------------- */
static void set_state(Er1SyncEngine *e, Er1SyncState st)
{
    e->state = st;
    if (e->io.on_event != NULL) {
        const char *nm =
            (e->have_file && (st == ER1_SYNC_OPEN || st == ER1_SYNC_READ ||
                              st == ER1_SYNC_END || st == ER1_SYNC_VERIFY))
                ? e->cur_name
                : "";
        e->io.on_event(e->io.ud, st, nm, e->cur_offset, e->cur_size);
    }
}

static void finish(Er1SyncEngine *e, const char *reason)
{
    const char *out = reason;

    /* 有文件因 VERIFY/CRC 失败被跳过时，"complete" 要降级成 "verify_failed"，
     * 让调用方知道本次会话不是全量成功（其余文件仍已继续下完）。 */
    if (e->had_verify_failure && strcmp(reason, "complete") == 0) {
        out = "verify_failed";
    }
    snprintf(e->reason, sizeof(e->reason), "%s", out);
    e->waiting = 0;
    save_state(e);
    set_state(e, ER1_SYNC_DONE);
    engine_log(e, "DONE: %s", out);
}

static void enter_error(Er1SyncEngine *e, const char *reason)
{
    snprintf(e->reason, sizeof(e->reason), "%s", reason);
    e->waiting = 0;
    save_state(e);
    set_state(e, ER1_SYNC_ERROR);
    engine_log(e, "ERROR: %s", reason);
}

/* 粘性取消守卫（revB P1-B1）：cancel 置位后，**任何**后续路径（响应超时重发 /
 * 退避到期 / 重新 OPEN / 0xFB / 0xF4 收尾超时 / 状态机前进…）都只允许收尾，
 * 不得把会话重新拉起再拉一遍文件。返回 1 = 已经 finish("cancelled")，调用方
 * 必须立刻 return。
 *
 * 注意：这里**不**给"正在等取消用的 0xF4 响应"开例外。取消后设备就算把 F4 的
 * 响应丢了，也直接收尾（offset/partial 已保存）；最多只发过那一条 0xF4，不再补发、
 * 更不会退避后重新 OPEN。 */
static int cancel_pending(Er1SyncEngine *e)
{
    if (!e->cancel_req) {
        return 0;
    }
    if (e->state == ER1_SYNC_IDLE || e->state == ER1_SYNC_DONE ||
        e->state == ER1_SYNC_ERROR) {
        return 0;
    }
    finish(e, "cancelled");
    return 1;
}

/* ------------------------------------------------------------------------- */
/* 引擎：发请求                                                               */
/* ------------------------------------------------------------------------- */
static int do_send(Er1SyncEngine *e, const uint8_t *frame, size_t n, uint8_t cmd,
                   uint32_t now)
{
    int rc;

    if (e->io.send == NULL) {
        enter_error(e, "send_callback_null");
        return -1;
    }
    rc = e->io.send(e->io.ud, frame, n);
    if (rc < 0) {
        enter_error(e, "send_failed");
        return -1;
    }
    e->pkg_no = (uint8_t)((e->pkg_no >= 254u) ? 0u : (uint8_t)(e->pkg_no + 1u));
    e->expect_cmd = cmd;
    e->waiting = 1;
    e->in_flight_at = now;
    e->now = now;
    return 0;
}

static int send_battery(Er1SyncEngine *e, uint32_t now)
{
    uint8_t frame[8];
    size_t n = er1_sync_build_battery(frame, e->pkg_no);
    return do_send(e, frame, n, ER1_SYNC_CMD_BATTERY, now);
}

static int send_list(Er1SyncEngine *e, uint32_t now)
{
    uint8_t frame[8];
    size_t n = er1_sync_build_file_list(frame, e->pkg_no);
    return do_send(e, frame, n, ER1_SYNC_CMD_FILE_LIST, now);
}

static int send_open(Er1SyncEngine *e, uint32_t now)
{
    uint8_t frame[28];
    size_t n = er1_sync_build_file_open(frame, e->pkg_no, e->cur_name, 0u);
    if (n == 0u) {
        enter_error(e, "open_bad_name");
        return -1;
    }
    return do_send(e, frame, n, ER1_SYNC_CMD_READ_START, now);
}

static int send_read(Er1SyncEngine *e, uint32_t now)
{
    uint8_t frame[12];
    size_t n = er1_sync_build_file_read(frame, e->pkg_no, e->cur_offset);
    return do_send(e, frame, n, ER1_SYNC_CMD_READ_DATA, now);
}

static int send_end(Er1SyncEngine *e, uint32_t now)
{
    uint8_t frame[8];
    size_t n = er1_sync_build_file_end(frame, e->pkg_no);
    return do_send(e, frame, n, ER1_SYNC_CMD_READ_END, now);
}

static void clear_file(Er1SyncEngine *e)
{
    e->have_file = 0;
    e->cur_size_known = 0;
    e->cur_name[0] = '\0';
    e->cur_size = 0;
    e->cur_offset = 0;
    e->verify_fail_count = 0; /* 换文件 = 重新计 VERIFY 失败次数 */
}

/* 会话预算是否已到 */
static int budget_exceeded(const Er1SyncEngine *e)
{
    uint64_t elapsed;

    if (e->cfg.session_max_ms > 0u) {
        elapsed = (uint64_t)(uint32_t)(e->now - e->session_start);
        if (elapsed >= (uint64_t)e->cfg.session_max_ms) {
            return 1;
        }
    }
    if (e->cfg.session_max_bytes > 0u &&
        e->session_bytes >= (uint64_t)e->cfg.session_max_bytes) {
        return 1;
    }
    return 0;
}

/* ------------------------------------------------------------------------- */
/* 引擎：状态迁移                                                             */
/* ------------------------------------------------------------------------- */
static void begin_open(Er1SyncEngine *e, uint32_t now);
static void begin_read(Er1SyncEngine *e, uint32_t now);
static void begin_end(Er1SyncEngine *e, uint32_t now, uint8_t kind);
static void advance_next(Er1SyncEngine *e, uint32_t now);
static void skip_file(Er1SyncEngine *e, uint32_t now);
static void enter_backoff(Er1SyncEngine *e, uint8_t target, uint32_t now);
static void on_command_failure(Er1SyncEngine *e, uint32_t now);

static void start_battery(Er1SyncEngine *e, uint32_t now)
{
    if (cancel_pending(e)) {
        return;
    }
    e->same_retry = 0;
    set_state(e, ER1_SYNC_BATTERY);
    if (send_battery(e, now) != 0) {
        return;
    }
}

static void start_list(Er1SyncEngine *e, uint32_t now)
{
    if (cancel_pending(e)) {
        return;
    }
    e->same_retry = 0;
    e->list.count = 0;
    e->list_pos = 0;
    set_state(e, ER1_SYNC_LIST);
    if (send_list(e, now) != 0) {
        return;
    }
}

static void begin_open(Er1SyncEngine *e, uint32_t now)
{
    if (cancel_pending(e)) {
        return;
    }
    e->cur_size = 0;
    e->cur_offset = 0;
    e->cur_size_known = 0;
    e->same_retry = 0;
    set_state(e, ER1_SYNC_OPEN);
    if (send_open(e, now) != 0) {
        return;
    }
}

static void begin_read(Er1SyncEngine *e, uint32_t now)
{
    e->same_retry = 0;
    set_state(e, ER1_SYNC_READ);
    if (send_read(e, now) != 0) {
        return;
    }
}

static void begin_end(Er1SyncEngine *e, uint32_t now, uint8_t kind)
{
    if (e->cancel_req && kind != ER1_END_CANCEL) {
        /* 取消后不允许再因为预算/正常收尾发第二条 0xF4 */
        finish(e, "cancelled");
        return;
    }
    e->end_kind = kind;
    e->same_retry = 0;
    save_state(e);
    set_state(e, ER1_SYNC_END);
    if (send_end(e, now) != 0) {
        if (e->state != ER1_SYNC_ERROR) {
            finish(e, (kind == ER1_END_CANCEL) ? "cancelled" : "budget");
        }
    }
}

/* 当前文件完成/放弃后，挑下一个候选；没有则 DONE。 */
static void advance_next(Er1SyncEngine *e, uint32_t now)
{
    set_state(e, ER1_SYNC_NEXT);
    e->restart_retry = 0;

    if (cancel_pending(e)) {
        return; /* 取消后不再挑下一个文件 */
    }
    if (budget_exceeded(e)) {
        finish(e, "budget");
        return;
    }
    if (e->cfg.max_files_per_session > 0u &&
        e->session_files_done >= e->cfg.max_files_per_session) {
        finish(e, "file_quota");
        return;
    }

    while (e->list_pos < e->list.count) {
        const char *name = e->list.names[e->list_pos];

        e->list_pos++;
        if (!er1_sync_name_is_record(name)) {
            continue;
        }
        if (done_contains(e, name)) {
            continue;
        }
        clear_file(e);
        copy_name(e->cur_name, name);
        e->have_file = 1;
        begin_open(e, now);
        return;
    }
    finish(e, "complete");
}

static void skip_file(Er1SyncEngine *e, uint32_t now)
{
    if (e->have_file) {
        engine_log(e, "跳过文件 %s", e->cur_name);
    }
    clear_file(e);
    save_state(e);
    advance_next(e, now);
}

/* 文件读失败：同 offset 重发 >N 次后，退避再 OPEN 重来；再失败则跳过该文件。 */
static void fail_restart(Er1SyncEngine *e, uint32_t now)
{
    if (cancel_pending(e)) {
        return;
    }
    if (e->restart_retry >= e->cfg.max_restart_retry) {
        e->restart_retry = 0;
        if (e->have_file) {
            skip_file(e, now);
        } else {
            enter_error(e, "retry_exhausted");
        }
        return;
    }
    enter_backoff(e, ER1_BACKOFF_OPEN, now);
}

static void enter_backoff(Er1SyncEngine *e, uint8_t target, uint32_t now)
{
    uint32_t shift;

    if (cancel_pending(e)) {
        return;
    }
    if (e->restart_retry >= e->cfg.max_restart_retry) {
        e->restart_retry = 0;
        if (target == ER1_BACKOFF_OPEN && e->have_file) {
            skip_file(e, now);
        } else {
            enter_error(e, "device_occupied");
        }
        return;
    }
    e->restart_retry++;
    shift = (uint32_t)(e->restart_retry - 1u);
    if (shift > 3u) {
        shift = 3u;
    }
    e->backoff_ms = 1000u << shift; /* 1s, 2s, 4s, 8s（封顶） */
    e->backoff_until = now + e->backoff_ms;
    e->backoff_target = target;
    e->waiting = 0;
    e->same_retry = 0;
    engine_log(e, "退避 %lu ms（target=%u, retry=%u）", (unsigned long)e->backoff_ms,
               (unsigned)target, (unsigned)e->restart_retry);
    set_state(e, ER1_SYNC_BACKOFF);
    save_state(e);
}

static void tick_backoff(Er1SyncEngine *e)
{
    if (e->now < e->backoff_until) {
        return;
    }
    if (cancel_pending(e)) {
        return; /* 退避期间被取消：绝不再 begin_open 把文件重新拉一遍 */
    }
    if (budget_exceeded(e)) {
        finish(e, "budget");
        return;
    }
    e->same_retry = 0;
    switch (e->backoff_target) {
    case ER1_BACKOFF_BATTERY:
        start_battery(e, e->now);
        break;
    case ER1_BACKOFF_LIST:
        start_list(e, e->now);
        break;
    case ER1_BACKOFF_OPEN:
    default:
        if (e->have_file) {
            begin_open(e, e->now);
        } else {
            advance_next(e, e->now);
        }
        break;
    }
}

/* 重发上一条命令（同 offset / 同命令）。 */
static void resend_current(Er1SyncEngine *e, uint32_t now)
{
    if (e->cancel_req) {
        finish(e, "cancelled");
        return;
    }
    e->waiting = 0;
    switch (e->expect_cmd) {
    case ER1_SYNC_CMD_BATTERY:
        (void)send_battery(e, now);
        break;
    case ER1_SYNC_CMD_FILE_LIST:
        (void)send_list(e, now);
        break;
    case ER1_SYNC_CMD_READ_START:
        (void)send_open(e, now);
        break;
    case ER1_SYNC_CMD_READ_DATA:
        (void)send_read(e, now);
        break;
    case ER1_SYNC_CMD_READ_END:
        (void)send_end(e, now);
        break;
    default:
        enter_error(e, "resend_unknown_cmd");
        break;
    }
}

/* 命令失败（错误码 / 超时 / len==0）的统一处置。 */
static void on_command_failure(Er1SyncEngine *e, uint32_t now)
{
    if (e->cancel_req) {
        /* 取消后连"取消用的 0xF4"也不再重发（最多补一次）；直接收尾。 */
        finish(e, "cancelled");
        return;
    }
    if (e->expect_cmd == ER1_SYNC_CMD_BATTERY) {
        if (e->same_retry < e->cfg.max_same_retry) {
            e->same_retry++;
            resend_current(e, now);
            return;
        }
        /* 0xE4 失败不阻塞回读（电量闸门 best-effort） */
        engine_log(e, "0xE4 失败，跳过电量闸门");
        e->same_retry = 0;
        start_list(e, now);
        return;
    }
    if (e->expect_cmd == ER1_SYNC_CMD_FILE_LIST) {
        if (e->same_retry < e->cfg.max_same_retry) {
            e->same_retry++;
            resend_current(e, now);
            return;
        }
        e->same_retry = 0;
        enter_backoff(e, ER1_BACKOFF_LIST, now);
        return;
    }
    /* 0xF2 / 0xF3 / 0xF4：同 offset 重发，仍失败 → 退避后 OPEN 重来 */
    if (e->same_retry < e->cfg.max_same_retry) {
        e->same_retry++;
        engine_log(e, "0x%02X 失败，同 offset 重发（%u/%u）", (unsigned)e->expect_cmd,
                   (unsigned)e->same_retry, (unsigned)e->cfg.max_same_retry);
        resend_current(e, now);
        return;
    }
    e->same_retry = 0;
    fail_restart(e, now);
}

/* ------------------------------------------------------------------------- */
/* 引擎：响应处理                                                             */
/* ------------------------------------------------------------------------- */
static void handle_battery_success(Er1SyncEngine *e, const uint8_t *content,
                                   uint16_t len, uint32_t now)
{
    Er1Battery bat;

    if (er1_sync_parse_battery(content, len, &bat) != 0) {
        engine_log(e, "0xE4 响应无法解析（len=%u），跳过电量闸门", (unsigned)len);
        start_list(e, now);
        return;
    }
    engine_log(e, "电量 %u%%，state=%u", (unsigned)bat.percent,
               (unsigned)bat.charging);
    e->same_retry = 0;
    if (bat.charging != 0u) {
        /* 官方语义：charging!=0（充电/充满）= 线缆占用，BLF 回读会被设备拒绝 */
        finish(e, "usb_occupied");
        return;
    }
    start_list(e, now);
}

static void handle_list_success(Er1SyncEngine *e, const uint8_t *content,
                                uint16_t len, uint32_t now)
{
    Er1FileListInfo parsed;

    if (er1_sync_parse_file_list(content, len, &parsed) != 0) {
        engine_log(e, "0xF1 响应结构非法（len=%u）", (unsigned)len);
        on_command_failure(e, now);
        return;
    }
    e->same_retry = 0;
    e->list = parsed;
    e->list_pos = 0;
    engine_log(e, "文件列表 %u 个", (unsigned)parsed.count);
    if (e->list_only) {
        finish(e, "listed");
        return;
    }
    if (parsed.count == 0u) {
        finish(e, "no_files");
        return;
    }
    advance_next(e, now);
}

static void handle_open_success(Er1SyncEngine *e, const uint8_t *content,
                                uint16_t len, uint32_t now)
{
    uint32_t size = 0;
    uint32_t disk = 0;
    int size_changed = 0;

    if (er1_sync_parse_file_size(content, len, &size) != 0) {
        engine_log(e, "0xF2 响应非法 size（len=%u）", (unsigned)len);
        on_command_failure(e, now);
        return;
    }
    e->cur_size = size;
    e->cur_size_known = 1;
    e->same_retry = 0;

    /* 落盘 offset 是续传的唯一真相；状态 JSON 的 size 用来判定"文件大小变化" */
    if (e->io.partial_size != NULL) {
        disk = e->io.partial_size(e->io.ud, e->cur_name);
    } else if (e->resume_name[0] != '\0' &&
               strcmp(e->resume_name, e->cur_name) == 0) {
        /* 调用方没有 partial_size 实现时，退化为只信状态 JSON 的 offset */
        disk = e->resume_offset;
    }
    if (e->resume_name[0] != '\0' && strcmp(e->resume_name, e->cur_name) == 0 &&
        e->resume_size != 0u && e->resume_size != size) {
        size_changed = 1;
    }
    /* v33：设备收尾还在写 flash 时，同一条记录的大小会变长。已下载的字节是同一文件的**前缀**，
       不能因为 size 变大就整份丢弃（这会让你看到 60% → 0% 的倒退）。只有文件变短/被重录才重下。 */
    if (size_changed && size > e->resume_size && disk <= size) {
        engine_log(e, "%s 文件变长(%u→%u B)，保留已下载前缀，从 %lu 续传", e->cur_name,
                   (unsigned)e->resume_size, (unsigned)size, (unsigned long)disk);
        e->resume_size = size;
        size_changed = 0;
    }
    if (size_changed || disk > size) {
        engine_log(e, "%s 大小/offset 不一致，丢弃半成品从 0 重下", e->cur_name);
        if (e->io.partial_discard != NULL) {
            (void)e->io.partial_discard(e->io.ud, e->cur_name);
        }
        disk = 0;
        e->resume_name[0] = '\0';
        e->resume_size = 0;
        e->resume_offset = 0;
    }
    /* 以磁盘实际长度为准（可能比 JSON 记的多/少），保证不会重复追加同一段字节 */
    e->cur_offset = disk;
    save_state(e);

    if (size == 0u) {
        engine_log(e, "%s 空文件", e->cur_name);
        begin_end(e, now, ER1_END_NORMAL);
        return;
    }
    if (e->cur_offset >= size) {
        engine_log(e, "%s 已收全（%lu/%lu），直接收尾", e->cur_name,
                   (unsigned long)e->cur_offset, (unsigned long)size);
        begin_end(e, now, ER1_END_NORMAL);
        return;
    }
    begin_read(e, now);
}

static void handle_read_success(Er1SyncEngine *e, const uint8_t *content,
                                uint16_t len, uint32_t now)
{
    uint32_t remaining;
    uint32_t write_n;

    if (len == 0u) {
        engine_log(e, "0xF3 空块（offset=%lu），按失败重发",
                   (unsigned long)e->cur_offset);
        on_command_failure(e, now);
        return;
    }
    if (!e->cur_size_known || e->cur_offset > e->cur_size) {
        enter_error(e, "chunk_without_size");
        return;
    }
    remaining = e->cur_size - e->cur_offset; /* offset<=size 不变式，无溢出 */
    write_n = (uint32_t)len;
    if (write_n > remaining) {
        engine_log(e, "0xF3 越界块：收 %u 字节，仅落盘 %lu（剩余）", (unsigned)len,
                   (unsigned long)remaining);
        write_n = remaining;
    }
    if (write_n > 0u) {
        if (e->io.partial_append == NULL) {
            enter_error(e, "partial_append_null");
            return;
        }
        if (e->io.partial_append(e->io.ud, e->cur_name, content, (size_t)write_n) <
            0) {
            enter_error(e, "partial_append_failed");
            return;
        }
    }
    e->cur_offset += write_n;
    e->session_bytes += (uint64_t)write_n;
    e->chunks_written++;
    e->same_retry = 0;
    /* 有进展就把“读块/收尾”的退避预算清零（链路抖动只损失 1 块，重新 OPEN 后从
     * 落盘 offset 继续）。注意：**VERIFY/CRC 失败不能用这个预算**——否则持久性
     * 坏文件会被无限重下（revB P1-B2）；它走 verify_fail_count 的按文件计数。 */
    e->restart_retry = 0;
    /* v32：不再每块都重写 state.json（11 MB ≈ 2900 次 fsync+rename）。
       每 256 KB / 文件收全时落一次；换文件、收尾、错误路径仍有各自的保存点。 */
    if (e->cur_offset - e->state_saved_offset >= 256u * 1024u ||
        e->cur_offset >= e->cur_size) {
        save_state(e);
    }

    if (budget_exceeded(e)) {
        engine_log(e, "会话预算到点（%lu/%lu ms），优雅收尾",
                   (unsigned long)(uint32_t)(e->now - e->session_start),
                   (unsigned long)e->cfg.session_max_ms);
        begin_end(e, now, ER1_END_BUDGET);
        return;
    }
    if (e->cur_offset >= e->cur_size) {
        begin_end(e, now, ER1_END_NORMAL);
        return;
    }
    begin_read(e, now);
}

/* VERIFY：先算 CRC（data_verify，针对 .partial），通过后才 finalize/rename。
 * 空文件（size==0）没有数据可校验，直接 finalize（调用方应产生一个空 .dat）。 */
static void verify_file(Er1SyncEngine *e, uint32_t now)
{
    char err[128];
    int ok = 1;

    set_state(e, ER1_SYNC_VERIFY);
    if (cancel_pending(e)) {
        return;
    }
    err[0] = '\0';
    if (e->cur_size > 0u && e->io.data_verify != NULL &&
        e->io.data_verify(e->io.ud, e->cur_name, err, sizeof(err)) < 0) {
        ok = 0;
    }
    if (ok && e->io.partial_finalize != NULL) {
        if (e->io.partial_finalize(e->io.ud, e->cur_name) < 0) {
            ok = 0;
            snprintf(err, sizeof(err), "finalize_failed");
        }
    }
    if (!ok) {
        engine_log(e, "%s 校验失败（%s），丢弃后重下", e->cur_name,
                   (err[0] != '\0') ? err : "?");
        if (e->io.partial_discard != NULL) {
            (void)e->io.partial_discard(e->io.ud, e->cur_name);
        }
        e->cur_offset = 0;
        e->cur_size = 0;
        e->cur_size_known = 0;
        e->resume_name[0] = '\0';
        e->resume_size = 0;
        e->resume_offset = 0;
        save_state(e);
        /* revB P1-B2：VERIFY/CRC 失败用**按文件**的 verify_fail_count 单独计数，
         * 不受"块有进展就重置 restart_retry"影响。旧实现两者共用 restart_retry，
         * 每成功落一块就归零，于是持久性 CRC 失败的文件会无限"重下→校验失败"。
         * 现在超过 max_restart_retry 次就丢弃半成品、跳过该文件并继续后面的文件；
         * 会话终态由 had_verify_failure 降级成 "verify_failed"。 */
        e->verify_fail_count++;
        if (e->verify_fail_count > e->cfg.max_restart_retry) {
            engine_log(e, "%s VERIFY 连续失败 %u 次，跳过该文件", e->cur_name,
                       (unsigned)e->verify_fail_count);
            e->verify_fail_count = 0;
            e->restart_retry = 0;
            e->had_verify_failure = 1;
            skip_file(e, now);
        } else {
            begin_open(e, now); /* 坏块：立即从 0 重下（次数有上限） */
        }
        return;
    }
    e->verify_fail_count = 0;
    engine_log(e, "%s 完成（%lu 字节）", e->cur_name,
               (unsigned long)e->cur_size);
    done_add(e, e->cur_name);
    e->session_files_done++;
    if (e->io.on_file_done != NULL) {
        e->io.on_file_done(e->io.ud, e->cur_name, NULL);
    }
    clear_file(e);
    save_state(e);
    advance_next(e, now);
}

static void handle_end_success(Er1SyncEngine *e, uint32_t now)
{
    if (e->end_kind == ER1_END_CANCEL) {
        finish(e, "cancelled");
        return;
    }
    if (e->end_kind == ER1_END_BUDGET) {
        finish(e, "budget");
        return;
    }
    if (!e->cur_size_known || e->cur_offset != e->cur_size) {
        engine_log(e, "0xF4 完成判据不满足（%lu/%lu），重下",
                   (unsigned long)e->cur_offset, (unsigned long)e->cur_size);
        if (e->io.partial_discard != NULL) {
            (void)e->io.partial_discard(e->io.ud, e->cur_name);
        }
        e->cur_offset = 0;
        e->cur_size = 0;
        e->cur_size_known = 0;
        if (e->restart_retry >= e->cfg.max_restart_retry) {
            e->restart_retry = 0;
            skip_file(e, now);
        } else {
            e->restart_retry++;
            begin_open(e, now);
        }
        return;
    }
    verify_file(e, now);
}

static void handle_success(Er1SyncEngine *e, uint8_t cmd, const uint8_t *content,
                           uint16_t len, uint32_t now)
{
    if (cancel_pending(e)) {
        return; /* 取消后到达的成功响应也一样：收尾，不再前进 */
    }
    switch (cmd) {
    case ER1_SYNC_CMD_BATTERY:
        handle_battery_success(e, content, len, now);
        break;
    case ER1_SYNC_CMD_FILE_LIST:
        handle_list_success(e, content, len, now);
        break;
    case ER1_SYNC_CMD_READ_START:
        handle_open_success(e, content, len, now);
        break;
    case ER1_SYNC_CMD_READ_DATA:
        handle_read_success(e, content, len, now);
        break;
    case ER1_SYNC_CMD_READ_END:
        handle_end_success(e, now);
        break;
    default:
        enter_error(e, "unexpected_success_cmd");
        break;
    }
}

static void handle_error(Er1SyncEngine *e, uint8_t cmd, uint8_t code,
                         uint32_t now)
{
    engine_log(e, "0x%02X 响应错误码 0x%02X", (unsigned)cmd, (unsigned)code);

    if (cancel_pending(e)) {
        return; /* 取消后 0xFB/0xE0 都不许再退避/重试 */
    }
    if (code == ER1_ERR_OCCUPIED) {
        /* 设备忙/录制中：退避，不要当协议错误死循环 */
        enter_backoff(e, e->have_file ? ER1_BACKOFF_OPEN : ER1_BACKOFF_LIST, now);
        return;
    }
    if (code == ER1_ERR_NOT_FOUND && (cmd == ER1_SYNC_CMD_READ_START ||
                                      cmd == ER1_SYNC_CMD_READ_DATA)) {
        /* 文件不见了：跳过，下一轮 LIST 刷新的列表也不会再有 */
        e->restart_retry = 0;
        skip_file(e, now);
        return;
    }
    if (cmd == ER1_SYNC_CMD_BATTERY) {
        on_command_failure(e, now); /* 失败最多重试 N 次后跳过闸门去 LIST */
        return;
    }
    if (cmd == ER1_SYNC_CMD_FILE_LIST &&
        (code == ER1_ERR_LIST_FAILED || code == ER1_ERR_OPEN_FAILED)) {
        on_command_failure(e, now);
        return;
    }
    if (code == ER1_ERR_OPEN_FAILED && cmd == ER1_SYNC_CMD_READ_START) {
        on_command_failure(e, now);
        return;
    }
    on_command_failure(e, now);
}

static void on_frame(void *ud, uint8_t cmd, uint8_t pkg_type, uint8_t pkg_no,
                     const uint8_t *content, uint16_t len)
{
    Er1SyncEngine *e = (Er1SyncEngine *)ud;

    (void)pkg_no; /* App/官方实现都不校验响应 pkgNo */
    if (e == NULL) {
        return;
    }
    if (!e->waiting || cmd != e->expect_cmd) {
        engine_log(e, "忽略非预期帧 cmd=0x%02X（expect=0x%02X, waiting=%d）",
                   (unsigned)cmd, (unsigned)e->expect_cmd, e->waiting);
        return;
    }
    e->waiting = 0;
    if (pkg_type != 1u) {
        handle_error(e, cmd, pkg_type, e->now);
    } else {
        handle_success(e, cmd, content, len, e->now);
    }
}

/* ------------------------------------------------------------------------- */
/* 公共 API                                                                   */
/* ------------------------------------------------------------------------- */
void er1_sync_cfg_default(Er1SyncCfg *cfg)
{
    if (cfg == NULL) {
        return;
    }
    memset(cfg, 0, sizeof(*cfg));
    cfg->session_max_ms = 600000u;       /* 10 min */
    cfg->session_max_bytes = 4u << 20;   /* 4 MiB */
    cfg->resp_timeout_ms = 2000u;
    cfg->max_same_retry = 3u;
    cfg->max_restart_retry = 2u;
    cfg->max_files_per_session = 8u;
}

Er1SyncEngine *er1_sync_new(const Er1SyncIO *io, const Er1SyncCfg *cfg)
{
    Er1SyncEngine *e;

    if (io == NULL) {
        return NULL;
    }
    e = (Er1SyncEngine *)calloc(1, sizeof(*e));
    if (e == NULL) {
        return NULL;
    }
    e->io = *io;
    er1_sync_cfg_default(&e->cfg);
    if (cfg != NULL) {
        e->cfg = *cfg;
        if (e->cfg.max_same_retry > 16u) {
            e->cfg.max_same_retry = 16u;
        }
        if (e->cfg.max_restart_retry > 16u) {
            e->cfg.max_restart_retry = 16u;
        }
        if (e->cfg.resp_timeout_ms == 0u) {
            e->cfg.resp_timeout_ms = 2000u;
        }
    }
    e->parser = er1_frame_new();
    if (e->parser == NULL) {
        free(e);
        return NULL;
    }
    e->state = ER1_SYNC_IDLE;
    e->charging_known = 0;
    e->backoff_target = ER1_BACKOFF_LIST;
    return e;
}

void er1_sync_free(Er1SyncEngine *e)
{
    if (e == NULL) {
        return;
    }
    er1_frame_free(e->parser);
    free(e);
}

Er1SyncState er1_sync_state(const Er1SyncEngine *e)
{
    return (e != NULL) ? e->state : ER1_SYNC_IDLE;
}

const char *er1_sync_reason(const Er1SyncEngine *e)
{
    return (e != NULL) ? e->reason : "";
}

uint32_t er1_sync_offset(const Er1SyncEngine *e)
{
    return (e != NULL) ? e->cur_offset : 0u;
}

uint32_t er1_sync_size(const Er1SyncEngine *e)
{
    return (e != NULL) ? e->cur_size : 0u;
}

const char *er1_sync_current_name(const Er1SyncEngine *e)
{
    return (e != NULL) ? e->cur_name : "";
}

unsigned long er1_sync_session_bytes(const Er1SyncEngine *e)
{
    return (e != NULL) ? (unsigned long)e->session_bytes : 0ul;
}

void er1_sync_set_charging(Er1SyncEngine *e, int charging)
{
    if (e != NULL) {
        e->charging_known = (charging > 0) ? 1 : 0;
    }
}

static void start_session(Er1SyncEngine *e, uint32_t now_ms, int list_only)
{
    if (e == NULL) {
        return;
    }
    e->now = now_ms;
    e->list_only = list_only;
    /* 新的 start() = 调用方明确要（重新）开始回读：清掉粘性取消标志，
     * 取消只对"当次会话"有效（revB P1-B1）。 */
    e->cancel_req = 0;
    if (e->state == ER1_SYNC_IDLE || e->state == ER1_SYNC_DONE ||
        e->state == ER1_SYNC_ERROR) {
        /* 新会话（会 load_state 续传） */
        er1_frame_reset(e->parser);
        e->session_start = now_ms;
        e->session_bytes = 0;
        e->session_files_done = 0;
        e->same_retry = 0;
        e->restart_retry = 0;
        e->verify_fail_count = 0;
        e->had_verify_failure = 0;
        e->waiting = 0;
        e->backoff_ms = 0;
        e->backoff_until = 0;
        e->end_kind = ER1_END_NORMAL;
        e->reason[0] = '\0';
        clear_file(e);
        e->list.count = 0;
        e->list_pos = 0;
        e->done_count = 0;
        e->resume_name[0] = '\0';
        e->resume_size = 0;
        e->resume_offset = 0;
        load_state(e);
        if (e->charging_known > 0) {
            finish(e, "charging_gate");
            return;
        }
        start_battery(e, now_ms);
        return;
    }
    /* 幂等去重：刚发出的 BATTERY/LIST 还没有响应时重复 start() 不应重发（也不该
     * 打断），否则每次 tick 都调 start 会打爆设备。断连场景下调用方隔了
     * resp_timeout 之后才重连，会走到下面的"先 LIST 续传"。 */
    if ((e->state == ER1_SYNC_BATTERY || e->state == ER1_SYNC_LIST) && e->waiting &&
        (now_ms - e->in_flight_at) < e->cfg.resp_timeout_ms) {
        return;
    }
    /* 断连后重入：先 LIST，按落盘 offset 续传 */
    save_state(e);
    er1_frame_reset(e->parser);
    e->session_start = now_ms;
    e->session_bytes = 0;
    e->waiting = 0;
    e->same_retry = 0;
    e->restart_retry = 0;
    e->verify_fail_count = 0;
    e->backoff_ms = 0;
    e->backoff_until = 0;
    e->list.count = 0;
    e->list_pos = 0;
    clear_file(e);
    engine_log(e, "断线重入：先 LIST 续传");
    start_list(e, now_ms);
}

void er1_sync_start(Er1SyncEngine *e, uint32_t now_ms)
{
    start_session(e, now_ms, 0);
}

void er1_sync_start_list_only(Er1SyncEngine *e, uint32_t now_ms)
{
    start_session(e, now_ms, 1);
}

void er1_sync_feed(Er1SyncEngine *e, const uint8_t *buf, size_t n,
                   uint32_t now_ms)
{
    if (e == NULL) {
        return;
    }
    e->now = now_ms;
    if (e->state == ER1_SYNC_IDLE || e->state == ER1_SYNC_DONE ||
        e->state == ER1_SYNC_ERROR) {
        return; /* 终态/未启动：丢弃输入 */
    }
    if (buf == NULL || n == 0u) {
        return;
    }
    (void)er1_frame_feed(e->parser, buf, n, on_frame, e);
}

void er1_sync_tick(Er1SyncEngine *e, uint32_t now_ms)
{
    if (e == NULL) {
        return;
    }
    e->now = now_ms;
    if (e->state == ER1_SYNC_IDLE || e->state == ER1_SYNC_DONE ||
        e->state == ER1_SYNC_ERROR) {
        return;
    }
    if (e->state == ER1_SYNC_BACKOFF) {
        tick_backoff(e);
        return;
    }
    if (e->cancel_req && !e->waiting) {
        /* 取消后不在等 F4 响应：立刻收尾，别让预算/空转路径把会话拖住 */
        finish(e, "cancelled");
        return;
    }
    /* 响应超时 → 同命令/同 offset 重发 */
    if (e->waiting) {
        uint32_t elapsed = now_ms - e->in_flight_at;
        if (elapsed >= e->cfg.resp_timeout_ms) {
            engine_log(e, "响应超时 %lu ms（cmd=0x%02X）",
                       (unsigned long)elapsed, (unsigned)e->expect_cmd);
            e->waiting = 0;
            on_command_failure(e, now_ms);
            return;
        }
        /* 预算到点：即使有请求在飞也优雅收尾（陈旧响应会被 cmd 过滤）。
         * 取消中不再补第二条 0xF4（取消只允许最多一条收尾帧）。 */
        if (budget_exceeded(e) && e->have_file && e->cur_offset < e->cur_size &&
            !e->cancel_req) {
            engine_log(e, "会话预算到点（请求在飞），优雅收尾");
            begin_end(e, now_ms, ER1_END_BUDGET);
            return;
        }
        return;
    }
    /* 无请求在飞：预算到点直接收尾；否则空转 */
    if (budget_exceeded(e)) {
        finish(e, "budget");
        return;
    }
}

/* ------------------------------------------------------------------------- */
/* 公共 API                                                                   */
/* ------------------------------------------------------------------------- */
void er1_sync_cancel(Er1SyncEngine *e)
{
    if (e == NULL) {
        return;
    }
    if (e->state == ER1_SYNC_IDLE || e->state == ER1_SYNC_DONE ||
        e->state == ER1_SYNC_ERROR) {
        return; /* 已终态：没有东西可取消，不置粘性标志（下次 start 照常） */
    }
    /* 粘性标志：从这一刻起所有失败/前进路径都只能 finish("cancelled")，
     * 谁也不许把文件重新拉一遍（revB P1-B1）。 */
    e->cancel_req = 1;
    if (e->state == ER1_SYNC_END && e->end_kind == ER1_END_CANCEL) {
        return; /* 已经在等取消用的 0xF4，不重复发帧 */
    }
    if (e->have_file && e->cur_size_known && e->cur_size > 0u) {
        engine_log(e, "取消：0xF4 优雅收尾（offset=%lu/%lu）",
                   (unsigned long)e->cur_offset, (unsigned long)e->cur_size);
        begin_end(e, e->now, ER1_END_CANCEL); /* 至多补这一条 F4 */
        return;
    }
    finish(e, "cancelled");
}
