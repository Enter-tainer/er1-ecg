/* er1_file_sync_test.c —— ER1 回读引擎测试（自带设备模拟器，无第三方框架）
 *
 * 覆盖（对应 #40 契约 §4 的 8 条语义）：
 *   1  帧向量（与 er1lib/protocol.py 逐字节对照，R20261018103000 的 F2/F3/F4）
 *   2  happy path（小样本 1 KB / 中样本 300 KB，chunk=244 / 2048）
 *   3  逐字节喂入 + 帧间垃圾字节（拆包器韧性）
 *   4  丢响应 → 同 offset 超时重发；连续丢 → 退避后 OPEN 重来
 *   5  断连 30% 处续传（不从头重下）
 *   6  空块（len==0）同 offset 重发
 *   7  CRC 坏块 → 丢弃重下；重复块 → 校验失败后重下；overshoot 尾块容忍
 *   8  空列表 / 充电闸（0xE4 + 调用方标志）/ 0xFB 设备占用退避
 *   9  会话预算（字节/时间）优雅 0xF4 + 续传；max_files 配额
 *   10 重启续传（跨引擎实例）、文件大小变化才重下、状态 JSON 往返/损坏容忍
 *   11 多文件串行、E* 事件文件与非 R* 名字跳过
 *   12 u32 溢出边界（F2 报 0xFFFFFFFF 时偏移推进不溢出）
 *   13 门禁 R1 回归：粘性取消（B-1，含 0xF4 丢失 / 退避中取消）、VERIFY 失败有界
 *      重下并 skip（B-2）、单块 4089 B（B-3）、state JSON 深嵌套（B-6）
 */

#include "../er1_file_sync.h"

#include "er1_sim.h"

#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#define RID "R20261018103000"
#define RID2 "R20261017103000"
#define RID3 "R20261016103000"
#define EID "E20261018103000"

#define FX_MAX_FILES 8
#define FX_STATE_CAP 4096
#define FX_NOTIFY_MAX 2048
#define FX_MAX_STEPS 400000

static int g_fail = 0;
static int g_checks = 0;
static int g_verbose = 0;

#define CHECK(cond)                                                            \
    do {                                                                       \
        g_checks++;                                                            \
        if (!(cond)) {                                                         \
            g_fail++;                                                          \
            printf("  FAIL %s:%d: %s\n", __FILE__, __LINE__, #cond);           \
        }                                                                      \
    } while (0)

#define CHECK_EQ_U32(got, want)                                                \
    do {                                                                       \
        unsigned long g_ = (unsigned long)(got);                               \
        unsigned long w_ = (unsigned long)(want);                              \
        g_checks++;                                                            \
        if (g_ != w_) {                                                        \
            g_fail++;                                                          \
            printf("  FAIL %s:%d: %s == %lu, want %lu\n", __FILE__, __LINE__,  \
                   #got, g_, w_);                                              \
        }                                                                      \
    } while (0)

#define CHECK_STR(got, want)                                                   \
    do {                                                                       \
        const char *g_ = (got);                                                \
        const char *w_ = (want);                                               \
        g_checks++;                                                            \
        if (g_ == NULL || strcmp(g_, w_) != 0) {                               \
            g_fail++;                                                          \
            printf("  FAIL %s:%d: %s == \"%s\", want \"%s\"\n", __FILE__,      \
                   __LINE__, #got, g_ ? g_ : "(null)", w_);                    \
        }                                                                      \
    } while (0)

/* ------------------------------------------------------------------------- */
/* 测试桩：内存文件存储 + 状态 JSON + 引擎回调                                 */
/* ------------------------------------------------------------------------- */
typedef struct {
    char name[17];
    uint8_t *buf;
    uint32_t len;
    uint32_t cap;
    int finalized;
} FxFile;

typedef struct {
    FxFile files[FX_MAX_FILES];
    int nfiles;

    char state[FX_STATE_CAP];
    int state_valid;

    Er1Sim *sim;
    uint32_t now;
    int garbage_prefix;

    int event_count;
    Er1SyncState last_state;
    int saw_backoff;

    int done_count;
    char done_names[FX_MAX_FILES][17];
    int done_path_nonnull;

    int verify_calls;
    int verify_fail_next;
    /* 非空：对该文件名**每一次** VERIFY 都返回失败（测 B-2 的有界重试 + skip） */
    char verify_fail_name[17];
    int finalize_calls;
    int discard_calls;
    int send_calls;
    int log_lines;

    Er1SyncEngine *engine;
} Fixture;

static int sim_find_index(const Er1Sim *s, const char *name)
{
    int i;
    for (i = 0; i < s->nfiles; i++) {
        if (strcmp(s->files[i].name, name) == 0) {
            return i;
        }
    }
    return -1;
}

static FxFile *fx_find(Fixture *fx, const char *name)
{
    int i;
    for (i = 0; i < fx->nfiles; i++) {
        if (strcmp(fx->files[i].name, name) == 0) {
            return &fx->files[i];
        }
    }
    return NULL;
}

static FxFile *fx_create(Fixture *fx, const char *name)
{
    FxFile *f = fx_find(fx, name);
    if (f != NULL) {
        return f;
    }
    if (fx->nfiles >= FX_MAX_FILES) {
        return NULL;
    }
    f = &fx->files[fx->nfiles];
    memset(f, 0, sizeof(*f));
    snprintf(f->name, sizeof(f->name), "%s", name);
    fx->nfiles++;
    return f;
}

static int fx_reserve(FxFile *f, uint32_t need)
{
    uint32_t cap;
    uint8_t *nb;

    if (need <= f->cap) {
        return 0;
    }
    cap = (f->cap > 0u) ? f->cap : 256u;
    while (cap < need) {
        cap *= 2u;
    }
    nb = (uint8_t *)realloc(f->buf, cap);
    if (nb == NULL) {
        return -1;
    }
    f->buf = nb;
    f->cap = cap;
    return 0;
}

/* ---- 引擎回调 ----------------------------------------------------------- */
static int cb_send(void *ud, const uint8_t *frame, size_t n)
{
    Fixture *fx = (Fixture *)ud;
    fx->send_calls++;
    return er1_sim_send(fx->sim, frame, n);
}

static int cb_append(void *ud, const char *name, const uint8_t *d, size_t n)
{
    Fixture *fx = (Fixture *)ud;
    FxFile *f = fx_create(fx, name);
    if (f == NULL) {
        return -1;
    }
    if (n > 0u) {
        if (fx_reserve(f, f->len + (uint32_t)n) != 0) {
            return -1;
        }
        memcpy(f->buf + f->len, d, n);
        f->len += (uint32_t)n;
    }
    return 0;
}

static uint32_t cb_size(void *ud, const char *name)
{
    Fixture *fx = (Fixture *)ud;
    FxFile *f = fx_find(fx, name);
    return (f != NULL) ? f->len : 0u;
}

static int cb_finalize(void *ud, const char *name)
{
    Fixture *fx = (Fixture *)ud;
    FxFile *f = fx_create(fx, name); /* rename/落库：允许先建空文件（空记录） */
    if (f == NULL) {
        return -1;
    }
    fx->finalize_calls++;
    f->finalized = 1;
    return 0;
}

static int cb_discard(void *ud, const char *name)
{
    Fixture *fx = (Fixture *)ud;
    FxFile *f = fx_find(fx, name);
    fx->discard_calls++;
    if (f != NULL) {
        f->len = 0;
        f->finalized = 0;
    }
    return 0;
}

static int cb_verify(void *ud, const char *name, char *err, size_t cap)
{
    Fixture *fx = (Fixture *)ud;
    FxFile *f = fx_find(fx, name);
    int si = sim_find_index(fx->sim, name);

    fx->verify_calls++;
    if (fx->verify_fail_name[0] != '\0' &&
        strcmp(fx->verify_fail_name, name) == 0) {
        if (err != NULL && cap > 0u) {
            snprintf(err, cap, "forced-crc-fail");
        }
        return -1;
    }
    if (fx->verify_fail_next > 0) {
        fx->verify_fail_next--;
        if (err != NULL && cap > 0u) {
            snprintf(err, cap, "injected");
        }
        return -1;
    }
    if (f == NULL || si < 0) {
        if (err != NULL && cap > 0u) {
            snprintf(err, cap, "missing");
        }
        return -1;
    }
    if (f->len != (uint32_t)fx->sim->files[si].len ||
        (f->len > 0u &&
         memcmp(f->buf, fx->sim->files[si].data, f->len) != 0)) {
        if (err != NULL && cap > 0u) {
            snprintf(err, cap, "crc_mismatch len=%lu want=%lu",
                     (unsigned long)f->len,
                     (unsigned long)fx->sim->files[si].len);
        }
        return -1;
    }
    return 0;
}

static int cb_state_save(void *ud, const char *json)
{
    Fixture *fx = (Fixture *)ud;
    size_t n;

    if (json == NULL) {
        return -1;
    }
    n = strlen(json);
    if (n + 1u > sizeof(fx->state)) {
        return -1;
    }
    memcpy(fx->state, json, n + 1u);
    fx->state_valid = 1;
    return 0;
}

static int cb_state_load(void *ud, char *json, size_t cap)
{
    Fixture *fx = (Fixture *)ud;
    size_t n;

    if (!fx->state_valid || fx->state[0] == '\0') {
        return 0;
    }
    n = strlen(fx->state) + 1u;
    if (n > cap) {
        return -1;
    }
    memcpy(json, fx->state, n);
    return (int)n;
}

static uint64_t cb_now(void *ud)
{
    Fixture *fx = (Fixture *)ud;
    return (uint64_t)fx->now;
}

static void cb_event(void *ud, Er1SyncState st, const char *name, uint32_t offset,
                     uint32_t size)
{
    Fixture *fx = (Fixture *)ud;
    (void)name;
    (void)offset;
    (void)size;
    fx->event_count++;
    fx->last_state = st;
    if (st == ER1_SYNC_BACKOFF) {
        fx->saw_backoff = 1;
    }
}

static void cb_file_done(void *ud, const char *name, const char *dat_path)
{
    Fixture *fx = (Fixture *)ud;
    if (fx->done_count < FX_MAX_FILES) {
        snprintf(fx->done_names[fx->done_count], sizeof(fx->done_names[0]), "%s",
                 name);
        fx->done_count++;
    }
    if (dat_path != NULL) {
        fx->done_path_nonnull++;
    }
}

static void cb_log(void *ud, const char *msg)
{
    Fixture *fx = (Fixture *)ud;
    fx->log_lines++;
    if (g_verbose) {
        printf("    [engine] %s\n", msg);
    }
}

/* ------------------------------------------------------------------------- */
/* Fixture 生命周期 / 驱动                                                     */
/* ------------------------------------------------------------------------- */
static Fixture *fx_new(uint32_t chunk)
{
    Fixture *fx = (Fixture *)calloc(1, sizeof(*fx));
    Er1SimCfg sc;

    if (fx == NULL) {
        return NULL;
    }
    er1_sim_cfg_default(&sc);
    sc.chunk = chunk;
    fx->sim = er1_sim_new(&sc);
    if (fx->sim == NULL) {
        free(fx);
        return NULL;
    }
    fx->now = 1000u;
    return fx;
}

static Er1SyncEngine *fx_engine(Fixture *fx, const Er1SyncCfg *cfg)
{
    Er1SyncIO io;

    memset(&io, 0, sizeof(io));
    io.ud = fx;
    io.send = cb_send;
    io.partial_append = cb_append;
    io.partial_size = cb_size;
    io.partial_finalize = cb_finalize;
    io.partial_discard = cb_discard;
    io.data_verify = cb_verify;
    io.state_save = cb_state_save;
    io.state_load = cb_state_load;
    io.now_ms = cb_now;
    io.on_event = cb_event;
    io.on_file_done = cb_file_done;
    io.log = cb_log;
    fx->engine = er1_sync_new(&io, cfg);
    return fx->engine;
}

static void fx_reengine(Fixture *fx, const Er1SyncCfg *cfg)
{
    er1_sync_free(fx->engine);
    fx->engine = NULL;
    (void)fx_engine(fx, cfg);
}

static void fx_free(Fixture *fx)
{
    int i;
    if (fx == NULL) {
        return;
    }
    er1_sync_free(fx->engine);
    er1_sim_free(fx->sim);
    for (i = 0; i < fx->nfiles; i++) {
        free(fx->files[i].buf);
    }
    free(fx);
}

/* 确定性伪随机样本（同一 seed 生成同一份字节） */
static void fx_add_file(Fixture *fx, const char *name, uint32_t len, uint32_t seed)
{
    uint8_t *tmp;
    uint32_t i;

    tmp = (uint8_t *)malloc(len > 0u ? len : 1u);
    if (tmp == NULL) {
        return;
    }
    for (i = 0; i < len; i++) {
        tmp[i] = (uint8_t)((seed * 131u + i * 31u + (i >> 3) * 17u + (i >> 11)) &
                           0xFFu);
    }
    if (er1_sim_add_file(fx->sim, name, tmp, len) != 0) {
        printf("  FAIL: er1_sim_add_file(%s, %lu)\n", name, (unsigned long)len);
        g_fail++;
    }
    free(tmp);
}

static int fx_terminal(const Fixture *fx)
{
    Er1SyncState st = er1_sync_state(fx->engine);
    return (st == ER1_SYNC_DONE || st == ER1_SYNC_ERROR);
}

/* 喂一段响应（可带帧间垃圾前缀） */
static int fx_pump_once(Fixture *fx, size_t notify)
{
    uint8_t buf[FX_NOTIFY_MAX + 3];
    size_t n;

    if (notify > FX_NOTIFY_MAX) {
        notify = FX_NOTIFY_MAX;
    }
    if (er1_sim_pending(fx->sim) == 0u) {
        return 0;
    }
    n = er1_sim_read(fx->sim, buf + 3, notify);
    if (g_verbose) {
        printf("    [fx] pump n=%lu notify=%lu\n", (unsigned long)n,
               (unsigned long)notify);
    }
    if (n == 0u) {
        return 0;
    }
    if (fx->garbage_prefix && buf[3] == 0xA5u) {
        /* 只在帧边界前塞垃圾（真实链路里垃圾只出现在帧与帧之间） */
        buf[0] = 0x00u;
        buf[1] = 0x11u;
        buf[2] = 0x22u;
        er1_sync_feed(fx->engine, buf, n + 3u, fx->now);
    } else {
        er1_sync_feed(fx->engine, buf + 3, n, fx->now);
    }
    return 1;
}

/* 跑到终态（DONE/ERROR）或步数上限。成功返回 0。 */
static int fx_run(Fixture *fx, size_t notify, long max_steps)
{
    long i;

    for (i = 0; i < max_steps; i++) {
        if (fx_terminal(fx)) {
            return 0;
        }
        if (er1_sim_pending(fx->sim) > 0u) {
            (void)fx_pump_once(fx, notify);
            continue;
        }
        fx->now += 10u;
        er1_sync_tick(fx->engine, fx->now);
    }
    return -1;
}

/* 泵/走时钟直到引擎进入 target 状态（不越过 target 去排空响应）。 */
static int fx_pump_until_state(Fixture *fx, Er1SyncState target, size_t notify,
                               long max_steps)
{
    long i;

    for (i = 0; i < max_steps; i++) {
        if (er1_sync_state(fx->engine) == target) {
            return 0;
        }
        if (fx_terminal(fx)) {
            return -1;
        }
        if (er1_sim_pending(fx->sim) > 0u) {
            (void)fx_pump_once(fx, notify);
            continue;
        }
        fx->now += 10u;
        er1_sync_tick(fx->engine, fx->now);
    }
    return -1;
}

static void fx_check_file(Fixture *fx, const char *name)
{
    FxFile *f = fx_find(fx, name);
    int si = sim_find_index(fx->sim, name);

    CHECK(f != NULL);
    if (f == NULL || si < 0) {
        return;
    }
    CHECK_EQ_U32(f->finalized, 1);
    CHECK_EQ_U32(f->len, fx->sim->files[si].len);
    if (f->len == (uint32_t)fx->sim->files[si].len && f->len > 0u) {
        CHECK(memcmp(f->buf, fx->sim->files[si].data, f->len) == 0);
    }
}

static void check_hex(const uint8_t *buf, size_t n, const char *expect)
{
    static const char hex[] = "0123456789ABCDEF";
    char got[256];
    size_t i;

    if (n * 2u + 1u > sizeof(got)) {
        CHECK(0);
        return;
    }
    for (i = 0; i < n; i++) {
        got[2u * i] = hex[(buf[i] >> 4) & 0x0Fu];
        got[2u * i + 1u] = hex[buf[i] & 0x0Fu];
    }
    got[2u * n] = '\0';
    g_checks++;
    if (strcmp(got, expect) != 0) {
        g_fail++;
        printf("  FAIL %s:%d: frame hex\n    got=%s\n    want=%s\n", __FILE__,
               __LINE__, got, expect);
    }
}

/* 拷贝另一个 fixture 的某个半成品 + 状态 JSON（模拟进程重启：磁盘 + state.json 还在） */
static void fx_clone_partial(Fixture *dst, Fixture *src, const char *name)
{
    FxFile *sf = fx_find(src, name);
    FxFile *df;

    if (sf == NULL) {
        return;
    }
    df = fx_create(dst, name);
    if (df == NULL) {
        return;
    }
    if (sf->len > 0u && fx_reserve(df, sf->len) == 0) {
        memcpy(df->buf, sf->buf, sf->len);
        df->len = sf->len;
    }
    memcpy(dst->state, src->state, sizeof(dst->state));
    dst->state_valid = src->state_valid;
}

/* ========================================================================= */
/* 1. 帧构造 / 解析 / 状态 JSON                                               */
/* ========================================================================= */
static void test_builders_parsers(void)
{
    uint8_t f[32];
    Er1Battery bat;
    Er1FileListInfo list;
    uint32_t size = 0;
    const uint8_t *data = NULL;
    uint16_t n = 0;
    Er1SyncIO io;
    Er1SyncEngine *e;
    char json[512];

    /* --- 与 Python 生成向量逐字节对照（pkgNo 由调用方指定） --- */
    memset(f, 0, sizeof(f));
    CHECK_EQ_U32(er1_sync_build_battery(f, 0), 8);
    check_hex(f, 8, "A5E41B0000000009");

    memset(f, 0, sizeof(f));
    CHECK_EQ_U32(er1_sync_build_file_list(f, 3), 8);
    check_hex(f, 8, "A5F10E0003000078");

    /* docs/ble-protocol.md §4.2 的真实向量：F2/F3/F4（R20261018103000） */
    memset(f, 0, sizeof(f));
    CHECK_EQ_U32(er1_sync_build_file_open(f, 4, RID, 0), 28);
    check_hex(f, 28,
              "A5F20D00041400523230323631303138313033303030000000000050");

    memset(f, 0, sizeof(f));
    CHECK_EQ_U32(er1_sync_build_file_read(f, 5, 0), 12);
    check_hex(f, 12, "A5F30C0005040000000000C8");

    memset(f, 0, sizeof(f));
    CHECK_EQ_U32(er1_sync_build_file_end(f, 6), 8);
    check_hex(f, 8, "A5F40B00060000D8");

    /* offset 非 0 / u32 上限 / E* 名字 */
    memset(f, 0, sizeof(f));
    CHECK_EQ_U32(er1_sync_build_file_read(f, 7, 4096), 12);
    check_hex(f, 12, "A5F30C0007040000100000D3");

    memset(f, 0, sizeof(f));
    CHECK_EQ_U32(er1_sync_build_file_open(f, 8, EID, 1234), 28);
    check_hex(f, 28,
              "A5F20D0008140045323032363130313831303330303000D204000029");

    memset(f, 0, sizeof(f));
    CHECK_EQ_U32(er1_sync_build_file_read(f, 254, 0xFFFFFFFFu), 12);
    check_hex(f, 12, "A5F30C00FE0400FFFFFFFF27");

    /* --- 构建参数边界 --- */
    CHECK_EQ_U32(er1_sync_build_file_open(f, 0, NULL, 0), 0);
    CHECK_EQ_U32(er1_sync_build_file_open(f, 0, "", 0), 0);
    /* 超长名字截断到 16 字节后仍能构帧（不会越界） */
    CHECK_EQ_U32(er1_sync_build_file_open(f, 0, "R12345678901234567890", 7), 28);
    CHECK(f[7 + 15] == '5');

    /* --- 解析器 --- */
    {
        const uint8_t b[4] = {1u, 55u, 0x04u, 0x10u};
        CHECK(er1_sync_parse_battery(b, 4, &bat) == 0);
        CHECK_EQ_U32(bat.charging, 1);
        CHECK_EQ_U32(bat.percent, 55);
        CHECK_EQ_U32(bat.voltage_mv, 0x1004);
        CHECK(er1_sync_parse_battery(b, 1, &bat) != 0);
        CHECK(er1_sync_parse_battery(NULL, 4, &bat) != 0);
    }
    {
        uint8_t content[1 + 2 * 16];
        memset(content, 0, sizeof(content));
        content[0] = 2u;
        memcpy(content + 1, RID, 15);
        memcpy(content + 1 + 16, EID, 15);
        CHECK(er1_sync_parse_file_list(content, (uint16_t)sizeof(content), &list) ==
              0);
        CHECK_EQ_U32(list.count, 2);
        CHECK_STR(list.names[0], RID);
        CHECK_STR(list.names[1], EID);
        CHECK(er1_sync_parse_file_list(content, 20, &list) != 0);
        CHECK(er1_sync_parse_file_list(NULL, 0, &list) == 0);
        CHECK_EQ_U32(list.count, 0);
    }
    {
        const uint8_t b[4] = {0xF0u, 0xFFu, 0xFFu, 0xFFu};
        CHECK(er1_sync_parse_file_size(b, 4, &size) == 0);
        CHECK_EQ_U32(size, 0xFFFFFFF0u);
        CHECK(er1_sync_parse_file_size(b, 3, &size) != 0);
    }
    {
        const uint8_t b[3] = {1u, 2u, 3u};
        CHECK(er1_sync_parse_chunk(b, 3, &data, &n) == 0);
        CHECK_EQ_U32(n, 3);
        CHECK(data == b);
        CHECK(er1_sync_parse_chunk(b, 0, &data, &n) == 0);
        CHECK_EQ_U32(n, 0);
        CHECK(er1_sync_parse_chunk(NULL, 0, &data, &n) == 0);
        CHECK(er1_sync_parse_chunk(NULL, 2, &data, &n) != 0);
    }
    {
        CHECK(er1_sync_name_is_record(RID) == 1);
        CHECK(er1_sync_name_is_record(EID) == 0);
        CHECK(er1_sync_name_is_record("R2026101810300") == 0);
        CHECK(er1_sync_name_is_record("R2026101810300X") == 0);
        CHECK(er1_sync_name_is_record("R2026101810300a") == 0);
        CHECK(er1_sync_name_is_event(EID) == 1);
        CHECK(er1_sync_name_is_event(RID) == 0);
        CHECK(er1_sync_name_is_record(NULL) == 0);
    }

    /* --- 配置默认值 --- */
    {
        Er1SyncCfg cfg;
        er1_sync_cfg_default(&cfg);
        CHECK_EQ_U32(cfg.session_max_ms, 600000);
        CHECK_EQ_U32(cfg.session_max_bytes, 4u * 1024u * 1024u);
        CHECK_EQ_U32(cfg.resp_timeout_ms, 2000);
        CHECK_EQ_U32(cfg.max_same_retry, 3);
        CHECK_EQ_U32(cfg.max_restart_retry, 2);
        CHECK_EQ_U32(cfg.max_files_per_session, 8);
        er1_sync_cfg_default(NULL); /* 不得崩 */
    }

    /* --- 初始状态 JSON --- */
    memset(&io, 0, sizeof(io));
    e = er1_sync_new(&io, NULL);
    CHECK(e != NULL);
    CHECK(er1_sync_state_json(e, json, sizeof(json)) == 0);
    CHECK_STR(json, "{\"v\":1,\"current\":null,\"done\":[]}");
    CHECK(er1_sync_state_json(e, json, 8) != 0);
    er1_sync_free(e);
    CHECK(er1_sync_new(NULL, NULL) == NULL);
}

/* ========================================================================= */
/* 2. happy path                                                              */
/* ========================================================================= */
static void test_happy_small(void)
{
    Fixture *fx = fx_new(244);
    Er1SyncEngine *e;

    fx_add_file(fx, RID, 1000, 7);
    e = fx_engine(fx, NULL);
    er1_sync_start(e, fx->now);
    CHECK_EQ_U32(fx_run(fx, 64, FX_MAX_STEPS), 0);
    CHECK_EQ_U32(er1_sync_state(e), ER1_SYNC_DONE);
    CHECK_STR(er1_sync_reason(e), "complete");
    fx_check_file(fx, RID);
    CHECK_EQ_U32(fx->done_count, 1);
    CHECK_STR(fx->done_names[0], RID);
    CHECK_EQ_U32(fx->done_path_nonnull, 0); /* 契约：dat_path 传 NULL */
    CHECK_EQ_U32(er1_sync_session_bytes(e), 1000);
    CHECK_EQ_U32(fx->sim->e4_count, 1);
    CHECK_EQ_U32(fx->sim->f1_count, 1);
    CHECK_EQ_U32(fx->sim->f2_count, 1);
    CHECK_EQ_U32(fx->sim->f3_count, 5); /* ceil(1000/244) */
    CHECK_EQ_U32(fx->sim->f4_count, 1);
    CHECK(fx->event_count > 0);
    fx_free(fx);
}

static void test_happy_medium(void)
{
    Fixture *fx = fx_new(2048);
    Er1SyncEngine *e;

    fx_add_file(fx, RID, 300000, 11);
    e = fx_engine(fx, NULL);
    er1_sync_start(e, fx->now);
    CHECK_EQ_U32(fx_run(fx, 244, FX_MAX_STEPS), 0);
    CHECK_STR(er1_sync_reason(e), "complete");
    fx_check_file(fx, RID);
    CHECK_EQ_U32(er1_sync_session_bytes(e), 300000);
    CHECK_EQ_U32(fx->sim->f3_count, 147); /* ceil(300000/2048) */
    fx_free(fx);
}

static void test_partial_feed_and_garbage(void)
{
    Fixture *fx = fx_new(244);
    Er1SyncEngine *e;

    fx->garbage_prefix = 1; /* 每段 notify 前塞 3 字节垃圾，拆包器必须跳过 */
    fx_add_file(fx, RID, 200, 3);
    e = fx_engine(fx, NULL);
    er1_sync_start(e, fx->now);
    CHECK_EQ_U32(fx_run(fx, 1, FX_MAX_STEPS), 0); /* 逐字节喂 */
    CHECK_STR(er1_sync_reason(e), "complete");
    fx_check_file(fx, RID);
    fx_free(fx);
}

/* ========================================================================= */
/* 3. 故障注入：丢响应 / 空块 / 坏块 / 重复块 / overshoot / 退避              */
/* ========================================================================= */
static void test_drop_one_chunk(void)
{
    Fixture *fx = fx_new(244);
    Er1SyncEngine *e;

    fx_add_file(fx, RID, 1000, 7);
    e = fx_engine(fx, NULL);
    er1_sync_start(e, fx->now);
    CHECK_EQ_U32(fx_pump_until_state(fx, ER1_SYNC_OPEN, 64, 5000), 0);
    er1_sim_drop_next(fx->sim, 1); /* 让首个 0xF3 的响应丢失 */
    CHECK_EQ_U32(fx_run(fx, 64, FX_MAX_STEPS), 0);
    CHECK_STR(er1_sync_reason(e), "complete");
    fx_check_file(fx, RID);
    CHECK_EQ_U32(fx->sim->f3_count, 6); /* 5 块 + 同 offset 重发 1 次 */
    fx_free(fx);
}

static void test_empty_chunk_retry(void)
{
    Fixture *fx = fx_new(244);
    Er1SyncEngine *e;

    fx_add_file(fx, RID, 1000, 7);
    e = fx_engine(fx, NULL);
    er1_sync_start(e, fx->now);
    CHECK_EQ_U32(fx_pump_until_state(fx, ER1_SYNC_OPEN, 64, 5000), 0);
    er1_sim_empty_next_chunks(fx->sim, 2); /* len==0 两次 */
    CHECK_EQ_U32(fx_run(fx, 64, FX_MAX_STEPS), 0);
    CHECK_STR(er1_sync_reason(e), "complete");
    fx_check_file(fx, RID);
    CHECK_EQ_U32(fx->sim->f3_count, 7); /* 5 + 2 次空块重发 */
    fx_free(fx);
}

static void test_restart_after_4_drops(void)
{
    Fixture *fx = fx_new(244);
    Er1SyncEngine *e;

    fx_add_file(fx, RID, 1000, 7);
    e = fx_engine(fx, NULL);
    er1_sync_start(e, fx->now);
    CHECK_EQ_U32(fx_pump_until_state(fx, ER1_SYNC_OPEN, 64, 5000), 0);
    er1_sim_drop_next(fx->sim, 4); /* 首发 + 3 次同 offset 重发全丢 */
    CHECK_EQ_U32(fx_run(fx, 64, FX_MAX_STEPS), 0);
    CHECK_STR(er1_sync_reason(e), "complete");
    fx_check_file(fx, RID);
    CHECK_EQ_U32(fx->sim->f2_count, 2); /* 退避后重新 OPEN */
    CHECK_EQ_U32(fx->saw_backoff, 1);
    fx_free(fx);
}

static void test_corrupt_chunk_reverify(void)
{
    Fixture *fx = fx_new(100);
    Er1SyncEngine *e;

    fx_add_file(fx, RID, 500, 5);
    e = fx_engine(fx, NULL);
    er1_sync_start(e, fx->now);
    CHECK_EQ_U32(fx_pump_until_state(fx, ER1_SYNC_OPEN, 64, 5000), 0);
    er1_sim_corrupt_next_chunk(fx->sim); /* 数据块翻字节，帧 CRC 仍然正确 */
    CHECK_EQ_U32(fx_run(fx, 64, FX_MAX_STEPS), 0);
    CHECK_STR(er1_sync_reason(e), "complete");
    fx_check_file(fx, RID);
    CHECK_EQ_U32(fx->sim->f2_count, 2); /* 校验失败 → 丢弃重下 */
    CHECK(fx->discard_calls >= 1);
    CHECK(fx->verify_calls >= 2);
    fx_free(fx);
}

static void test_duplicate_chunk_reverify(void)
{
    Fixture *fx = fx_new(100);
    Er1SyncEngine *e;

    fx_add_file(fx, RID, 500, 5);
    e = fx_engine(fx, NULL);
    er1_sync_start(e, fx->now);
    CHECK_EQ_U32(fx_pump_until_state(fx, ER1_SYNC_OPEN, 64, 5000), 0);
    er1_sim_duplicate_next_chunk(fx->sim); /* 同一块到两次 → 错位 */
    CHECK_EQ_U32(fx_run(fx, 64, FX_MAX_STEPS), 0);
    CHECK_STR(er1_sync_reason(e), "complete");
    fx_check_file(fx, RID);
    CHECK_EQ_U32(fx->sim->f2_count, 2);
    CHECK(fx->discard_calls >= 1);
    fx_free(fx);
}

static void test_overshoot_last_chunk(void)
{
    Fixture *fx = fx_new(100);
    Er1SyncEngine *e;

    fx_add_file(fx, RID, 250, 9); /* 100+100+100，末块越界 50 */
    er1_sim_set_overshoot(fx->sim, 1);
    e = fx_engine(fx, NULL);
    er1_sync_start(e, fx->now);
    CHECK_EQ_U32(fx_run(fx, 64, FX_MAX_STEPS), 0);
    CHECK_STR(er1_sync_reason(e), "complete");
    fx_check_file(fx, RID); /* 只落盘 min(len, size-offset)，多出的丢弃 */
    CHECK_EQ_U32(fx->sim->f3_count, 3);
    fx_free(fx);
}

/* ========================================================================= */
/* 4. 断连 / 续传                                                             */
/* ========================================================================= */
static void test_disconnect_resume_at_30pct(void)
{
    Fixture *fx = fx_new(244);
    Er1SyncEngine *e;
    FxFile *f;
    long steps;
    uint32_t first_served;

    fx_add_file(fx, RID, 1000, 7);
    er1_sim_set_stop_after_bytes(fx->sim, 300); /* 30% 处断连 */
    e = fx_engine(fx, NULL);
    er1_sync_start(e, fx->now);

    for (steps = 0; steps < FX_MAX_STEPS; steps++) {
        if (fx->sim->stopped && er1_sim_pending(fx->sim) == 0u) {
            break;
        }
        if (er1_sim_pending(fx->sim) > 0u) {
            (void)fx_pump_once(fx, 64);
            continue;
        }
        fx->now += 10u;
        er1_sync_tick(e, fx->now);
        if (fx_terminal(fx)) {
            break;
        }
    }
    CHECK(fx->sim->stopped == 1);
    f = fx_find(fx, RID);
    CHECK(f != NULL && f->len == 300u);
    CHECK_EQ_U32(f->finalized, 0);
    first_served = (uint32_t)fx->sim->bytes_served;

    /* 重连：清链路状态 → 对同一引擎再 start（必须先 LIST 再续 offset） */
    er1_sim_reset_conn(fx->sim);
    er1_sync_start(e, fx->now + 5000u);
    fx->now += 5000u;
    CHECK_EQ_U32(fx_run(fx, 64, FX_MAX_STEPS), 0);
    CHECK_STR(er1_sync_reason(e), "complete");
    fx_check_file(fx, RID);
    CHECK_EQ_U32(fx->sim->f1_count, 2); /* 首次 + 重连各一次 LIST */
    CHECK_EQ_U32(fx->sim->f2_count, 2); /* 首次 + 续传各一次 OPEN */
    CHECK_EQ_U32(fx->sim->bytes_served, 1000); /* 300 + 700，未从头重下 */
    CHECK_EQ_U32(first_served, 300);
    fx_free(fx);
}

static void test_restart_resume_new_engine(void)
{
    Fixture *fx = fx_new(244);
    Fixture *fx2;
    Er1SyncCfg cfg;
    Er1SyncEngine *e;
    FxFile *f;

    er1_sync_cfg_default(&cfg);
    cfg.session_max_bytes = 600; /* 第一段只允许 ~600B */
    fx_add_file(fx, RID, 2000, 13);
    e = fx_engine(fx, &cfg);
    er1_sync_start(e, fx->now);
    CHECK_EQ_U32(fx_run(fx, 64, FX_MAX_STEPS), 0);
    CHECK_STR(er1_sync_reason(e), "budget");
    f = fx_find(fx, RID);
    CHECK(f != NULL && f->len > 0u && f->len < 2000u && f->finalized == 0);
    CHECK(strstr(fx->state, "\"current\":{\"name\":\"" RID "\"") != NULL);
    if (g_verbose) {
        printf("    state.json sample: %s\n", fx->state);
    }

    /* 模拟进程重启：新引擎 + 新模拟器，但磁盘半成品与 state.json 还在 */
    fx2 = fx_new(244);
    fx_add_file(fx2, RID, 2000, 13);
    fx_clone_partial(fx2, fx, RID);
    (void)e;
    e = fx_engine(fx2, NULL);
    fx2->now = 20000u;
    er1_sync_start(e, fx2->now);
    CHECK_EQ_U32(fx_run(fx2, 64, FX_MAX_STEPS), 0);
    CHECK_STR(er1_sync_reason(e), "complete");
    fx_check_file(fx2, RID);
    CHECK_EQ_U32(fx2->sim->f3_zero_offset_count, 0); /* 续传：首个 0xF3 offset>0 */
    CHECK_EQ_U32(fx2->sim->bytes_served, 2000u - f->len);
    fx_free(fx2);
    fx_free(fx);
}

static void test_size_change_redownload(void)
{
    Fixture *fx = fx_new(244);
    Fixture *fx2;
    Er1SyncCfg cfg;
    Er1SyncEngine *e;
    FxFile *f;

    er1_sync_cfg_default(&cfg);
    cfg.session_max_bytes = 600;
    fx_add_file(fx, RID, 2000, 21);
    e = fx_engine(fx, &cfg);
    er1_sync_start(e, fx->now);
    CHECK_EQ_U32(fx_run(fx, 64, FX_MAX_STEPS), 0);
    CHECK_STR(er1_sync_reason(e), "budget");
    f = fx_find(fx, RID);
    CHECK(f != NULL && f->len > 0u && f->len < 2000u);

    /* 设备侧同名文件被重新录制（大小变化）→ 必须丢弃半成品从 0 重下 */
    fx2 = fx_new(244);
    fx_add_file(fx2, RID, 3000, 33);
    fx_clone_partial(fx2, fx, RID);
    CHECK_EQ_U32(fx2->verify_fail_next, 0);
    e = fx_engine(fx2, NULL);
    fx2->now = 30000u;
    er1_sync_start(e, fx2->now);
    CHECK_EQ_U32(fx_run(fx2, 64, FX_MAX_STEPS), 0);
    CHECK_STR(er1_sync_reason(e), "complete");
    fx_check_file(fx2, RID); /* 最终内容 = 设备新文件 */
    CHECK(fx2->discard_calls >= 1);
    CHECK(fx2->sim->f3_zero_offset_count >= 1); /* 大小变化 → 从 0 重下 */
    fx_free(fx2);
    fx_free(fx);
}

static void test_state_json_corrupt_tolerated(void)
{
    Fixture *fx = fx_new(244);
    Er1SyncEngine *e;

    fx_add_file(fx, RID, 400, 4);
    snprintf(fx->state, sizeof(fx->state), "{this is not json");
    fx->state_valid = 1;
    e = fx_engine(fx, NULL);
    er1_sync_start(e, fx->now);
    CHECK_EQ_U32(fx_run(fx, 64, FX_MAX_STEPS), 0);
    CHECK_STR(er1_sync_reason(e), "complete");
    fx_check_file(fx, RID);
    fx_free(fx);
}

/* ========================================================================= */
/* 5. 充电闸 / 0xFB / 空列表 / 配额 / 预算                                    */
/* ========================================================================= */
static void test_charging_gate_from_battery(void)
{
    Fixture *fx = fx_new(244);
    Er1SyncEngine *e;

    fx_add_file(fx, RID, 500, 1);
    er1_sim_set_charging(fx->sim, 1);
    e = fx_engine(fx, NULL);
    er1_sync_start(e, fx->now);
    CHECK_EQ_U32(fx_run(fx, 64, FX_MAX_STEPS), 0);
    CHECK_EQ_U32(er1_sync_state(e), ER1_SYNC_DONE);
    CHECK_STR(er1_sync_reason(e), "usb_occupied");
    CHECK_EQ_U32(fx->sim->e4_count, 1);
    CHECK_EQ_U32(fx->sim->f1_count, 0); /* 充电时不 LIST */
    CHECK_EQ_U32(fx->sim->f2_count, 0);
    fx_free(fx);
}

static void test_charging_gate_from_caller(void)
{
    Fixture *fx = fx_new(244);
    Er1SyncEngine *e;

    fx_add_file(fx, RID, 500, 1);
    e = fx_engine(fx, NULL);
    er1_sync_set_charging(e, 1); /* RtParam.sysFlag bit6-7 兜底 */
    er1_sync_start(e, fx->now);
    CHECK_EQ_U32(er1_sync_state(e), ER1_SYNC_DONE);
    CHECK_STR(er1_sync_reason(e), "charging_gate");
    CHECK_EQ_U32(fx->sim->req_frames, 0); /* 一帧都不发 */
    fx_free(fx);
}

static void test_device_occupied_backoff(void)
{
    Fixture *fx = fx_new(244);
    Er1SyncEngine *e;

    fx_add_file(fx, RID, 500, 1);
    CHECK_EQ_U32(er1_sim_set_error(fx->sim, 0xF1, 0xFB, 1), 0); /* 一次 0xFB */
    e = fx_engine(fx, NULL);
    er1_sync_start(e, fx->now);
    CHECK_EQ_U32(fx_run(fx, 64, FX_MAX_STEPS), 0);
    CHECK_STR(er1_sync_reason(e), "complete");
    fx_check_file(fx, RID);
    CHECK_EQ_U32(fx->sim->f1_count, 2);
    CHECK_EQ_U32(fx->saw_backoff, 1);
    fx_free(fx);
}

static void test_empty_list(void)
{
    Fixture *fx = fx_new(244);
    Er1SyncEngine *e;

    e = fx_engine(fx, NULL);
    er1_sync_start(e, fx->now);
    CHECK_EQ_U32(fx_run(fx, 64, FX_MAX_STEPS), 0);
    CHECK_EQ_U32(er1_sync_state(e), ER1_SYNC_DONE);
    CHECK_STR(er1_sync_reason(e), "no_files");
    CHECK_EQ_U32(fx->sim->f1_count, 1);
    CHECK_EQ_U32(fx->sim->f2_count, 0);
    fx_free(fx);
}

static void test_empty_file(void)
{
    Fixture *fx = fx_new(244);
    Er1SyncEngine *e;

    fx_add_file(fx, RID, 0, 0); /* 设备报 size==0 */
    e = fx_engine(fx, NULL);
    er1_sync_start(e, fx->now);
    CHECK_EQ_U32(fx_run(fx, 64, FX_MAX_STEPS), 0);
    CHECK_STR(er1_sync_reason(e), "complete");
    CHECK_EQ_U32(fx->done_count, 1);
    CHECK_EQ_U32(fx->sim->f2_count, 1);
    CHECK_EQ_U32(fx->sim->f3_count, 0); /* 空文件不发 0xF3 */
    CHECK_EQ_U32(fx->sim->f4_count, 1); /* 官方行为：空文件也发 0xF4 收尾 */
    fx_check_file(fx, RID);
    fx_free(fx);
}

static void test_max_files_per_session(void)
{
    Fixture *fx = fx_new(244);
    Er1SyncCfg cfg;
    Er1SyncEngine *e;

    fx_add_file(fx, RID, 300, 1);
    fx_add_file(fx, RID2, 300, 2);
    fx_add_file(fx, RID3, 300, 3);
    er1_sync_cfg_default(&cfg);
    cfg.max_files_per_session = 2;
    e = fx_engine(fx, &cfg);
    er1_sync_start(e, fx->now);
    CHECK_EQ_U32(fx_run(fx, 64, FX_MAX_STEPS), 0);
    CHECK_STR(er1_sync_reason(e), "file_quota");
    CHECK_EQ_U32(fx->done_count, 2);
    CHECK(strstr(fx->state, RID) != NULL);
    CHECK(strstr(fx->state, RID2) != NULL);
    CHECK(strstr(fx->state, RID3) == NULL);

    /* 下次会话把剩下的文件下完（done[] 去重） */
    er1_sync_start(e, fx->now + 1000u);
    fx->now += 1000u;
    CHECK_EQ_U32(fx_run(fx, 64, FX_MAX_STEPS), 0);
    CHECK_STR(er1_sync_reason(e), "complete");
    CHECK_EQ_U32(fx->done_count, 3);
    CHECK_STR(fx->done_names[2], RID3);
    fx_check_file(fx, RID3);
    CHECK_EQ_U32(fx->sim->f2_count, 3);
    fx_free(fx);
}

static void test_budget_bytes_then_resume(void)
{
    Fixture *fx = fx_new(244);
    Er1SyncCfg cfg;
    Er1SyncEngine *e;
    uint32_t first_offset;

    er1_sync_cfg_default(&cfg);
    cfg.session_max_bytes = 600;
    fx_add_file(fx, RID, 2000, 19);
    e = fx_engine(fx, &cfg);
    er1_sync_start(e, fx->now);
    CHECK_EQ_U32(fx_run(fx, 64, FX_MAX_STEPS), 0);
    CHECK_EQ_U32(er1_sync_state(e), ER1_SYNC_DONE);
    CHECK_STR(er1_sync_reason(e), "budget");
    first_offset = er1_sync_offset(e);
    CHECK(first_offset >= 488u && first_offset < 2000u);
    CHECK_EQ_U32(fx->sim->f4_count, 1); /* 优雅 0xF4 */
    CHECK(strstr(fx->state, "\"current\":{\"name\":\"" RID "\"") != NULL);
    if (g_verbose) {
        printf("    budget state.json: %s\n", fx->state);
    }

    /* 新会话（默认预算）从 offset 续 */
    fx_reengine(fx, NULL);
    er1_sync_start(fx->engine, fx->now + 1000u);
    fx->now += 1000u;
    CHECK_EQ_U32(fx_run(fx, 64, FX_MAX_STEPS), 0);
    CHECK_STR(er1_sync_reason(fx->engine), "complete");
    fx_check_file(fx, RID);
    CHECK_EQ_U32(fx->sim->f2_count, 2);
    CHECK_EQ_U32(fx->sim->bytes_served, 2000); /* 第一段 + 剩余 = 全文一次 */
    fx_free(fx);
}

static void test_budget_time_and_resume(void)
{
    Fixture *fx = fx_new(100);
    Er1SyncCfg cfg;
    Er1SyncEngine *e;

    er1_sync_cfg_default(&cfg);
    cfg.session_max_ms = 300;
    cfg.resp_timeout_ms = 5000; /* 不要因时钟跳变误判超时 */
    fx_add_file(fx, RID, 1000, 23);
    e = fx_engine(fx, &cfg);
    er1_sync_start(e, fx->now);
    {
        long steps;
        for (steps = 0; steps < FX_MAX_STEPS; steps++) {
            if (er1_sync_session_bytes(e) >= 200u || fx_terminal(fx)) {
                break;
            }
            if (er1_sim_pending(fx->sim) > 0u) {
                (void)fx_pump_once(fx, 64);
                continue;
            }
            fx->now += 10u;
            er1_sync_tick(e, fx->now);
        }
    }
    CHECK_EQ_U32(er1_sync_state(e), ER1_SYNC_READ);
    fx->now += 400u; /* 越过 300ms 预算 */
    er1_sync_tick(e, fx->now);
    CHECK_EQ_U32(fx_run(fx, 64, FX_MAX_STEPS), 0);
    CHECK_STR(er1_sync_reason(e), "budget");
    CHECK_EQ_U32(fx->sim->f4_count, 1);
    CHECK(er1_sync_offset(e) > 0u);

    /* 恢复：新会话续传完成 */
    fx_reengine(fx, NULL);
    er1_sync_start(fx->engine, fx->now + 2000u);
    fx->now += 2000u;
    CHECK_EQ_U32(fx_run(fx, 64, FX_MAX_STEPS), 0);
    CHECK_STR(er1_sync_reason(fx->engine), "complete");
    fx_check_file(fx, RID);
    fx_free(fx);
}

static void test_cancel_then_resume(void)
{
    Fixture *fx = fx_new(244);
    Er1SyncEngine *e;
    long steps;
    FxFile *f;

    fx_add_file(fx, RID, 2000, 29);
    e = fx_engine(fx, NULL);
    er1_sync_start(e, fx->now);
    for (steps = 0; steps < FX_MAX_STEPS; steps++) {
        if (er1_sync_session_bytes(e) >= 500u || fx_terminal(fx)) {
            break;
        }
        if (er1_sim_pending(fx->sim) > 0u) {
            (void)fx_pump_once(fx, 64);
            continue;
        }
        fx->now += 10u;
        er1_sync_tick(e, fx->now);
    }
    CHECK(er1_sync_session_bytes(e) >= 500u);
    er1_sync_cancel(e);
    CHECK_EQ_U32(fx_run(fx, 64, FX_MAX_STEPS), 0);
    CHECK_STR(er1_sync_reason(e), "cancelled");
    CHECK_EQ_U32(fx->sim->f4_count, 1);
    f = fx_find(fx, RID);
    CHECK(f != NULL && f->len >= 500u && f->len < 2000u && f->finalized == 0);
    CHECK(strstr(fx->state, "\"current\":{\"name\":\"" RID "\"") != NULL);

    fx_reengine(fx, NULL);
    er1_sync_start(fx->engine, fx->now + 1000u);
    fx->now += 1000u;
    CHECK_EQ_U32(fx_run(fx, 64, FX_MAX_STEPS), 0);
    CHECK_STR(er1_sync_reason(fx->engine), "complete");
    fx_check_file(fx, RID);
    fx_free(fx);
}

/* ========================================================================= */
/* 6. 文件筛选 / 多文件 / u32 边界 / 幂等                                     */
/* ========================================================================= */
static void test_skip_events_and_invalid_names(void)
{
    Fixture *fx = fx_new(244);
    Er1SyncEngine *e;

    fx_add_file(fx, EID, 800, 1);           /* 事件文件，跳过 */
    fx_add_file(fx, "X20260101120000", 400, 2); /* 非法名字，跳过 */
    fx_add_file(fx, "R123", 300, 3);        /* 非法名字，跳过 */
    fx_add_file(fx, RID, 600, 4);           /* 唯一合法 R* */
    e = fx_engine(fx, NULL);
    er1_sync_start(e, fx->now);
    CHECK_EQ_U32(fx_run(fx, 64, FX_MAX_STEPS), 0);
    CHECK_STR(er1_sync_reason(e), "complete");
    CHECK_EQ_U32(fx->done_count, 1);
    CHECK_STR(fx->done_names[0], RID);
    CHECK_EQ_U32(fx->sim->f2_count, 1);
    CHECK_EQ_U32(fx->sim->bytes_served, 600);
    fx_check_file(fx, RID);
    fx_free(fx);
}

static void test_multi_file_serial(void)
{
    Fixture *fx = fx_new(244);
    Er1SyncEngine *e;

    fx_add_file(fx, RID, 700, 5);
    fx_add_file(fx, RID2, 1300, 6);
    fx_add_file(fx, RID3, 500, 7);
    e = fx_engine(fx, NULL);
    er1_sync_start(e, fx->now);
    CHECK_EQ_U32(fx_run(fx, 64, FX_MAX_STEPS), 0);
    CHECK_STR(er1_sync_reason(e), "complete");
    CHECK_EQ_U32(fx->done_count, 3);
    CHECK_STR(fx->done_names[0], RID);
    CHECK_STR(fx->done_names[1], RID2);
    CHECK_STR(fx->done_names[2], RID3);
    fx_check_file(fx, RID);
    fx_check_file(fx, RID2);
    fx_check_file(fx, RID3);
    CHECK_EQ_U32(fx->sim->f2_count, 3);
    CHECK_EQ_U32(fx->sim->f4_count, 3);
    CHECK_EQ_U32(fx->sim->bytes_served, 2500);
    if (g_verbose) {
        printf("    final state.json: %s\n", fx->state);
    }
    fx_free(fx);
}

static void test_u32_size_no_overflow(void)
{
    Fixture *fx = fx_new(244);
    Er1SyncCfg cfg;
    Er1SyncEngine *e;

    er1_sync_cfg_default(&cfg);
    cfg.session_max_bytes = 300; /* 只读一块就停，避免 4GB 循环 */
    fx_add_file(fx, RID, 500, 41);
    er1_sim_set_force_f2_size(fx->sim, 0xFFFFFFFFu); /* 设备报 u32 上限 */
    e = fx_engine(fx, &cfg);
    er1_sync_start(e, fx->now);
    CHECK_EQ_U32(fx_run(fx, 64, FX_MAX_STEPS), 0);
    CHECK_STR(er1_sync_reason(e), "budget");
    CHECK_EQ_U32(er1_sync_offset(e), 488u); /* 244*2，未回绕/溢出 */
    CHECK(strstr(fx->state, "\"offset\":488") != NULL);
    fx_free(fx);
}

static void test_idempotent_start(void)
{
    Fixture *fx = fx_new(244);
    Er1SyncEngine *e;

    fx_add_file(fx, RID, 300, 43);
    e = fx_engine(fx, NULL);
    er1_sync_start(e, fx->now);
    er1_sync_start(e, fx->now); /* BATTERY 等响应中：幂等 no-op */
    CHECK_EQ_U32(fx->sim->e4_count, 1);
    CHECK_EQ_U32(fx_run(fx, 64, FX_MAX_STEPS), 0);
    CHECK_STR(er1_sync_reason(e), "complete");
    CHECK_EQ_U32(fx->sim->f1_count, 1);
    fx_check_file(fx, RID);
    fx_free(fx);
}

/* ========================================================================= */
/* 7. revB 门禁 R1 回归（B-1 / B-2 / B-3 / B-6）                              */
/* ========================================================================= */

/* B-1：cancel 必须粘性 —— 取消用的 0xF4 响应丢失后，引擎只能收尾，
 * 不许退避 / 重新 OPEN / 把文件重新拉完再报 complete。 */
static void test_cancel_sticky_lost_f4(void)
{
    Fixture *fx = fx_new(244);
    Er1SyncEngine *e;
    long steps;
    uint32_t off_before;
    FxFile *f;

    fx_add_file(fx, RID, 3000, 61);
    e = fx_engine(fx, NULL);
    er1_sync_start(e, fx->now);
    for (steps = 0; steps < FX_MAX_STEPS; steps++) {
        if (er1_sync_session_bytes(e) >= 500u || fx_terminal(fx)) {
            break;
        }
        if (er1_sim_pending(fx->sim) > 0u) {
            (void)fx_pump_once(fx, 64);
            continue;
        }
        fx->now += 10u;
        er1_sync_tick(e, fx->now);
    }
    off_before = er1_sync_offset(e);
    CHECK(off_before >= 500u);

    /* 取消用的 0xF4 响应丢失（BLE write-without-response 的常见故障） */
    er1_sim_drop_next(fx->sim, 1);
    er1_sync_cancel(e);
    CHECK_EQ_U32(fx_run(fx, 64, FX_MAX_STEPS), 0);

    CHECK_EQ_U32(er1_sync_state(e), ER1_SYNC_DONE);
    CHECK_STR(er1_sync_reason(e), "cancelled");
    CHECK_EQ_U32(fx->sim->f2_count, 1); /* 绝不重新 OPEN */
    CHECK_EQ_U32(fx->sim->f4_count, 1); /* 最多补这一条收尾 F4 */
    CHECK_EQ_U32(er1_sync_offset(e), off_before);       /* offset 不再涨 */
    CHECK_EQ_U32(er1_sync_session_bytes(e), off_before); /* 一个字节也没多拉 */
    f = fx_find(fx, RID);
    CHECK(f != NULL && f->len == off_before && f->finalized == 0);

    /* 终态之后继续推时钟：粘性取消不许被任何路径复活 */
    fx->now += 120000u;
    er1_sync_tick(e, fx->now);
    CHECK_EQ_U32(fx->sim->f2_count, 1);
    CHECK_EQ_U32(fx->sim->f4_count, 1);
    CHECK_STR(er1_sync_reason(e), "cancelled");
    fx_free(fx);
}

/* B-1：0xFB 退避期间取消 —— 退避到期也不许重新 LIST/OPEN。 */
static void test_cancel_during_backoff(void)
{
    Fixture *fx = fx_new(244);
    Er1SyncEngine *e;

    fx_add_file(fx, RID, 1000, 62);
    CHECK_EQ_U32(er1_sim_set_error(fx->sim, 0xF1, 0xFB, 1), 0);
    e = fx_engine(fx, NULL);
    er1_sync_start(e, fx->now);
    CHECK_EQ_U32(fx_pump_until_state(fx, ER1_SYNC_BACKOFF, 64, FX_MAX_STEPS), 0);
    CHECK_EQ_U32(fx->saw_backoff, 1);

    er1_sync_cancel(e);
    CHECK_EQ_U32(fx_run(fx, 64, FX_MAX_STEPS), 0);
    CHECK_STR(er1_sync_reason(e), "cancelled");

    /* 越过退避到期（现在 + 120s）+ 继续 tick：再也不发 0xF1/0xF2 */
    fx->now += 120000u;
    er1_sync_tick(e, fx->now);
    CHECK_EQ_U32(fx->sim->f1_count, 1);
    CHECK_EQ_U32(fx->sim->f2_count, 0);
    CHECK_STR(er1_sync_reason(e), "cancelled");
    fx_free(fx);
}

/* B-7：把 verify_fail_next（一次性注入）接上 —— 首次 VERIFY 失败 → 丢弃重下 →
 * 第二次成功；同时确认"重下有上限、不会无限"。 */
static void test_verify_fail_transient(void)
{
    Fixture *fx = fx_new(244);
    Er1SyncEngine *e;

    fx_add_file(fx, RID, 700, 63);
    fx->verify_fail_next = 1;
    e = fx_engine(fx, NULL);
    er1_sync_start(e, fx->now);
    CHECK_EQ_U32(fx_run(fx, 64, FX_MAX_STEPS), 0);
    CHECK_STR(er1_sync_reason(e), "complete");
    CHECK_EQ_U32(fx->verify_calls, 2);
    CHECK_EQ_U32(fx->sim->f2_count, 2);   /* 重下一次 */
    CHECK_EQ_U32(fx->sim->bytes_served, 1400); /* 2 × 700 */
    CHECK_EQ_U32(fx->finalize_calls, 1);
    fx_check_file(fx, RID);
    fx_free(fx);
}

/* B-2：文件持久性 VERIFY 失败必须**有界** —— 重下 max_restart_retry 次后 skip
 * 该文件（reason 降级 verify_failed），并且继续把后面的文件下完，不烧穿预算。 */
static void test_verify_fail_persistent_skips(void)
{
    Fixture *fx = fx_new(244);
    Er1SyncEngine *e;
    FxFile *bad;

    fx_add_file(fx, RID, 500, 64);  /* 这个文件的 VERIFY 永远失败 */
    fx_add_file(fx, RID2, 600, 65); /* 后面这个必须照常完成 */
    snprintf(fx->verify_fail_name, sizeof(fx->verify_fail_name), "%s", RID);
    e = fx_engine(fx, NULL);
    er1_sync_start(e, fx->now);
    CHECK_EQ_U32(fx_run(fx, 64, FX_MAX_STEPS), 0);

    CHECK_EQ_U32(er1_sync_state(e), ER1_SYNC_DONE);
    CHECK_STR(er1_sync_reason(e), "verify_failed");
    /* 1 次首发 + max_restart_retry(2) 次重下 = 3 次 OPEN；随后 RID2 1 次 */
    CHECK_EQ_U32(fx->sim->f2_count, 4);
    CHECK_EQ_U32(fx->sim->bytes_served, 3u * 500u + 600u);
    CHECK(er1_sync_session_bytes(e) < 4096u); /* 预算远远没被烧光 */
    bad = fx_find(fx, RID);
    CHECK(bad != NULL && bad->finalized == 0 && bad->len == 0); /* 半成品已丢弃 */
    fx_check_file(fx, RID2);
    CHECK_EQ_U32(fx->done_count, 1);
    CHECK_STR(fx->done_names[0], RID2);
    CHECK_EQ_U32(fx->finalize_calls, 1);
    fx_free(fx);
}

/* B-3：单块 ≥4096 B 的 0xF3 不得被拆包器当垃圾丢掉（旧 ER1_FRAME_BUF_MAX=4096）。 */
static void test_chunk_4089_bytes(void)
{
    Fixture *fx = fx_new(4089);
    Er1SyncEngine *e;

    fx_add_file(fx, RID, 9000, 66);
    e = fx_engine(fx, NULL);
    er1_sync_start(e, fx->now);
    CHECK_EQ_U32(fx_run(fx, 128, FX_MAX_STEPS), 0);
    CHECK_STR(er1_sync_reason(e), "complete");
    CHECK_EQ_U32(fx->sim->f2_count, 1);
    CHECK_EQ_U32(fx->sim->f3_count, 3); /* 4089 + 4089 + 822 */
    CHECK_EQ_U32(fx->sim->f4_count, 1);
    fx_check_file(fx, RID);
    CHECK_EQ_U32(er1_sync_session_bytes(e), 9000);
    fx_free(fx);
}

/* B-6：状态 JSON 深嵌套（4090 层 '['）不得栈溢出，按"非法状态"处理 →
 * 当无状态从头开始，正常完成。 */
static void test_state_json_deep_nesting(void)
{
    Fixture *fx = fx_new(244);
    Er1SyncEngine *e;
    size_t i;
    size_t n = 0;

    fx_add_file(fx, RID, 400, 67);
    n += (size_t)snprintf(fx->state + n, sizeof(fx->state) - n, "{\"x\":");
    for (i = 0; i < 4000u && n + 2u < sizeof(fx->state); i++) {
        fx->state[n++] = '[';
    }
    n += (size_t)snprintf(fx->state + n, sizeof(fx->state) - n, "}");
    fx->state_valid = 1;

    e = fx_engine(fx, NULL);
    er1_sync_start(e, fx->now); /* load_state → parse_state_json（有深度上限） */
    CHECK_EQ_U32(fx_run(fx, 64, FX_MAX_STEPS), 0);
    CHECK_STR(er1_sync_reason(e), "complete");
    fx_check_file(fx, RID);
    /* 深嵌套被整份拒绝 → 没有从中间续传，从 0 开始 */
    CHECK_EQ_U32(fx->sim->f3_zero_offset_count, 1);
    fx_free(fx);
}

/* ========================================================================= */
/* main                                                                       */
/* ========================================================================= */
typedef struct {
    const char *name;
    void (*fn)(void);
} TestCase;

static const TestCase g_tests[] = {
    {"builders_parsers", test_builders_parsers},
    {"happy_small", test_happy_small},
    {"happy_medium", test_happy_medium},
    {"partial_feed_and_garbage", test_partial_feed_and_garbage},
    {"drop_one_chunk", test_drop_one_chunk},
    {"empty_chunk_retry", test_empty_chunk_retry},
    {"restart_after_4_drops", test_restart_after_4_drops},
    {"corrupt_chunk_reverify", test_corrupt_chunk_reverify},
    {"duplicate_chunk_reverify", test_duplicate_chunk_reverify},
    {"overshoot_last_chunk", test_overshoot_last_chunk},
    {"disconnect_resume_at_30pct", test_disconnect_resume_at_30pct},
    {"restart_resume_new_engine", test_restart_resume_new_engine},
    {"size_change_redownload", test_size_change_redownload},
    {"state_json_corrupt_tolerated", test_state_json_corrupt_tolerated},
    {"charging_gate_from_battery", test_charging_gate_from_battery},
    {"charging_gate_from_caller", test_charging_gate_from_caller},
    {"device_occupied_backoff", test_device_occupied_backoff},
    {"empty_list", test_empty_list},
    {"empty_file", test_empty_file},
    {"max_files_per_session", test_max_files_per_session},
    {"budget_bytes_then_resume", test_budget_bytes_then_resume},
    {"budget_time_and_resume", test_budget_time_and_resume},
    {"cancel_then_resume", test_cancel_then_resume},
    {"skip_events_and_invalid_names", test_skip_events_and_invalid_names},
    {"multi_file_serial", test_multi_file_serial},
    {"u32_size_no_overflow", test_u32_size_no_overflow},
    {"idempotent_start", test_idempotent_start},
    /* revB 门禁 R1 回归 */
    {"cancel_sticky_lost_f4", test_cancel_sticky_lost_f4},
    {"cancel_during_backoff", test_cancel_during_backoff},
    {"verify_fail_transient", test_verify_fail_transient},
    {"verify_fail_persistent_skips", test_verify_fail_persistent_skips},
    {"chunk_4089_bytes", test_chunk_4089_bytes},
    {"state_json_deep_nesting", test_state_json_deep_nesting},
};

int main(int argc, char **argv)
{
    size_t i;
    size_t ntests = sizeof(g_tests) / sizeof(g_tests[0]);
    int failed = 0;
    int total_checks = 0;

    if (argc > 1 && strcmp(argv[1], "--verbose") == 0) {
        g_verbose = 1;
    }
    for (i = 0; i < ntests; i++) {
        int before_fail = g_fail;
        int before_checks = g_checks;

        printf("[ RUN  ] %s\n", g_tests[i].name);
        fflush(stdout);
        g_tests[i].fn();
        total_checks += g_checks - before_checks;
        if (g_fail == before_fail) {
            printf("[ PASS ] %s\n", g_tests[i].name);
        } else {
            printf("[ FAIL ] %s (%d checks)\n", g_tests[i].name,
                   g_checks - before_checks);
            failed++;
        }
    }
    printf("\n%lu tests, %d failed, %d checks total\n", (unsigned long)ntests,
           failed, total_checks);
    return (failed == 0 && g_fail == 0) ? 0 : 1;
}
