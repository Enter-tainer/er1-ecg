/* er1_file_sync.h —— ER1 记录文件回读引擎（可移植 C99，无 Foundation / 文件系统依赖）
 *
 * 职责（#40 实现契约 §4）：
 *   0xE4/0xF1–0xF4 帧构造 + 响应解析 + 回读状态机（BATTERY→LIST→OPEN→READ→END→
 *   VERIFY→NEXT）+ 落盘 offset 续传 + 超时重发/退避/会话预算/充电闸 + 状态 JSON。
 *   全部 I/O 走调用方回调（CoreBluetooth、文件系统、时钟都由调用方实现）。
 *
 * 协议依据（与 er1lib/protocol.py 逐字节一致）：
 *   - 帧格式见 er1_frame.h；CRC-8/ATM 直接复用 er1_crc8()。
 *   - 0xE4 GET_BATTERY：响应 content 4 字节 `[state, percent, voltage(u16 LE)]`
 *     （官方 VTMBatteryInfo{state,percent,voltage}；旧 Viatom 栈 BatteryInfo 4 B）。
 *     state：0=正常，1=充电，2=充满。**state != 0 视为"插线/USB 占用"**，官方 iOS 的
 *     下载闸门就是它（charging==1 直接拒绝 BLE 下载）。此布局据结构体推断，真机待核；
 *     解析器同时接受 len>=2 的短包（只取 state/percent），引擎只依赖 content[0]。
 *   - 0xF1 GET_FILE_LIST：响应 content = 1B 个数 n + n×16B UTF-8 文件名（NUL 补齐）；
 *     空列表：len==0（官方行为）或 n==0 都接受。引擎自己只回读 `^R\d{14}$`，
 *     `E*`（事件文件）与其它名字跳过。
 *   - 0xF2 READ_FILE_START：请求 content = 16B 文件名 + u32 LE offset（**引擎恒发 0**）；
 *     响应 content = 4B u32 LE 文件总大小（无 name/offset 回显）。
 *   - 0xF3 READ_FILE_DATA：请求 content = 4B u32 LE offset；响应 content = 纯数据块
 *     （无 offset 回显、无前缀）。单块长度由设备决定：引擎用 `len` 推进，不假设值；
 *     尾块可短；若设备越界返回超长，引擎只落盘 `min(len, size-offset)` 字节
 *     （overshoot 容忍，官方 App 因此误判失败，我们不对齐该缺陷）。
 *     **注意（重要限制）**：因为响应不回显 offset，重复块（同一块到两次）或丢块
 *     在协议层**无法字节级去重**——引擎只能按"收到就追加"推进 offset，错位由
 *     VERIFY 阶段的 CRC/长度校验兜底：校验失败 → 丢弃半成品从 0 重下（有界，见
 *     配置 max_restart_retry），不会把错位数据当成功落库。
 *     单帧上限：content 长度字段 u16 + 64KiB 粘包余量（见 er1_frame.c），
 *     设备一次回 ≥4096 B 的大块也能正常拆出。
 *   - 0xF4 READ_FILE_END：请求 content 空；响应 pkgType=1、content 空。
 *     **完成判据 = 已落盘 offset == 0xF2 返回的 size，不是 pkgType。**
 *   - pkgType != 1 即错误码：0xFB DeviceOccupied（设备忙/录制中）→ 退避后重试；
 *     0xE0 NotFound（0xF2/0xF3）→ 跳过该文件；其余 → 同 offset/同命令重发 ≤N 次。
 *
 * 状态机语义（契约 §4 的 8 条，测试逐条覆盖）：
 *   1. 新会话：BATTERY → LIST → 对每个未完成 R* 文件：OPEN(0xF2,offset=0)
 *      → 首个 0xF3(已落盘 offset) → 循环 → offset>=size 发 END(0xF4) → VERIFY → NEXT。
 *   2. offset 只由"成功且连续"的响应推进；断连续传用 partial_size()/状态 JSON 校正，
 *      不会把同一段字节追加两次；len==0 / pkgType!=1 同 offset 重发 ≤max_same_retry；
 *      仍失败 → 退避后重新 OPEN（F2 后从已落盘 offset 续）。
 *   3. 断连后调用方对同一引擎再次 er1_sync_start()：重置拆包器、**先 LIST**、
 *      按 LIST+F2 的 size 与落盘 offset 续；文件大小变化（与状态 JSON 的 current.size
 *      不一致）才丢弃半成品从 0 重下。
 *   4. 充电（set_charging>0 或 0xE4 state!=0）→ 不进行 LIST，直接 DONE 记原因
 *      （"charging_gate" / "usb_occupied"）；0xFB → BACKOFF。
 *   5. 会话预算（session_max_ms / session_max_bytes）到点 → 优雅 0xF4 + 保存 offset
 *      + DONE（保留 current，下次 start 续传）；max_files_per_session 到点同理。
 *   6. 文件名非 ^R\d{14}$ → 跳过（E* 可选、默认不做）。
 *   7. 状态 JSON 由引擎生成、调用方原样持久化；重启后 er1_sync_start() 读回续传。
 *   8. 所有长度/偏移按 u32 检查：剩余量先算 `size-offset`（offset<=size 不变式），
 *      写盘长度取 min(chunk, remaining)，会话字节数用 u64 累加，不会溢出。
 *
 * 回调约定：
 *   send / partial_append / partial_finalize / partial_discard / state_save /
 *   data_verify 返回 **0（或正数）成功，<0 失败**。
 *   state_load 返回 **>0 = 写入 buf 的字节数（不含 NUL），<=0 = 无状态**。
 *   state_save 收到 UTF-8、NUL 结尾的 JSON 文本，调用方原样存盘即可。
 *   on_file_done(name, dat_path)：dat_path 传 NULL —— 最终路径由调用方在
 *   partial_finalize 时决定，引擎不拼路径（避免两处路径规则分叉）。
 *
 * 线程模型：无锁、非线程安全；BLE 回调都在同一串行队列里单线程调用。
 */

#ifndef ER1_FILE_SYNC_H
#define ER1_FILE_SYNC_H

#include <stddef.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

/* ------------------------------------------------------------------------- */
/* 命令字 / 尺寸常量                                                          */
/* ------------------------------------------------------------------------- */
#define ER1_SYNC_CMD_BATTERY 0xE4u    /* GET_BATTERY */
#define ER1_SYNC_CMD_FILE_LIST 0xF1u  /* GET_FILE_LIST */
#define ER1_SYNC_CMD_READ_START 0xF2u /* READ_FILE_START */
#define ER1_SYNC_CMD_READ_DATA 0xF3u  /* READ_FILE_DATA */
#define ER1_SYNC_CMD_READ_END 0xF4u   /* READ_FILE_END */

/** 文件名区固定 16 字节（UTF-8，NUL 补齐；R+14 位时间戳 = 15 字节） */
#define ER1_SYNC_NAME_LEN 16
/** 单次文件列表最多保存的条目数（超出截断，引擎只用前 N 个 R*） */
#define ER1_SYNC_LIST_MAX 64
/** 已完成文件名字最多保存的条目数（状态 JSON 里的 done[] 上限） */
#define ER1_SYNC_DONE_MAX 64
/** 状态 JSON 建议缓冲（引擎内部格式化/解析都用这个容量） */
#define ER1_SYNC_STATE_JSON_CAP 4096
/** 最大请求帧长：0xF2 = 7+20+1 = 28 字节 */
#define ER1_SYNC_REQ_FRAME_MAX 32

/* ------------------------------------------------------------------------- */
/* 状态机                                                                     */
/* ------------------------------------------------------------------------- */
typedef enum {
    ER1_SYNC_IDLE = 0,
    ER1_SYNC_BATTERY,
    ER1_SYNC_LIST,
    ER1_SYNC_OPEN,
    ER1_SYNC_READ,
    ER1_SYNC_END,
    ER1_SYNC_VERIFY,
    ER1_SYNC_NEXT,
    ER1_SYNC_BACKOFF,
    ER1_SYNC_DONE,
    ER1_SYNC_ERROR
} Er1SyncState;

/* ------------------------------------------------------------------------- */
/* 回调表（调用方实现；所有回调均可为 NULL，除 send 外）                       */
/* ------------------------------------------------------------------------- */
typedef struct {
    void *ud;

    /* 写 write 特征。返回 0/正数成功，<0 失败。 */
    int (*send)(void *ud, const uint8_t *frame, size_t n);

    /* 追加数据到 <name> 的 .partial。返回 0/正数成功，<0 失败。 */
    int (*partial_append)(void *ud, const char *name, const uint8_t *d, size_t n);
    /* 当前 .partial 已落盘字节数（续传的唯一真相；无文件返回 0）。
     * 若为 NULL，引擎退化为只信状态 JSON 里的 current.offset。 */
    uint32_t (*partial_size)(void *ud, const char *name);
    /* 收全后 rename/落库。返回 0/正数成功。
     * 顺序：先 data_verify(.partial)，通过后才调用本回调（空文件直接 finalize）。 */
    int (*partial_finalize)(void *ud, const char *name);
    /* 丢弃半成品（坏块重下 / 续传 offset 非法时）。 */
    int (*partial_discard)(void *ud, const char *name);
    /* magic + CRC16 + rt 合理性校验。返回 0 成功；<0 失败并可写 err（NUL 结尾）。 */
    int (*data_verify)(void *ud, const char *name, char *err, size_t cap);

    /* 状态 JSON：save 原样持久化；load 返回写入字节数（不含 NUL），<=0 表示无。 */
    int (*state_save)(void *ud, const char *json);
    int (*state_load)(void *ud, char *json, size_t cap);

    /* 单调毫秒时钟（调用方保证单调；回绕请自行归一）。 */
    uint64_t (*now_ms)(void *ud);

    /* 状态迁移/进度事件（name 为空串表示当前没有文件；offset/size 为当前文件）。 */
    void (*on_event)(void *ud, Er1SyncState st, const char *name, uint32_t offset,
                     uint32_t size);
    /* 单个文件 VERIFY 通过。dat_path 恒为 NULL（路径由调用方在 finalize 决定）。 */
    void (*on_file_done)(void *ud, const char *name, const char *dat_path);
    /* 调试日志（可为 NULL）。 */
    void (*log)(void *ud, const char *msg);
} Er1SyncIO;

/* ------------------------------------------------------------------------- */
/* 配置                                                                       */
/* ------------------------------------------------------------------------- */
typedef struct {
    uint32_t session_max_ms;    /* 默认 600000（10 min） */
    uint32_t session_max_bytes; /* 默认 4 MiB */
    uint32_t resp_timeout_ms;   /* 默认 2000 */
    uint8_t max_same_retry;     /* 默认 3（同 offset/同命令重发次数） */
    uint8_t max_restart_retry;  /* 默认 2（退避后重新 OPEN 的次数） */
    uint8_t max_files_per_session; /* 默认 8 */
} Er1SyncCfg;

/** 填默认配置（cfg 可为 NULL 则忽略）。 */
void er1_sync_cfg_default(Er1SyncCfg *cfg);

/* ------------------------------------------------------------------------- */
/* 0xE4 / 0xF1–0xF4 构造 + 解析（与 er1lib/protocol.py 字节一致）              */
/* ------------------------------------------------------------------------- */
/** 0xE4 GET_BATTERY 请求（空 content）。out ≥ 8。返回帧长（8）。 */
size_t er1_sync_build_battery(uint8_t out[8], uint8_t pkg_no);
/** 0xF1 GET_FILE_LIST 请求（空 content）。out ≥ 8。返回帧长（8）。 */
size_t er1_sync_build_file_list(uint8_t out[8], uint8_t pkg_no);
/** 0xF2 READ_FILE_START：16B 名字（UTF-8，截断/补 0）+ u32 LE offset。out ≥ 28。
 *  返回帧长（恒 28）；name==NULL 或空串返回 0。 */
size_t er1_sync_build_file_open(uint8_t out[28], uint8_t pkg_no, const char *name,
                                uint32_t offset);
/** 0xF3 READ_FILE_DATA：4B u32 LE offset。out ≥ 12。返回帧长（12）。 */
size_t er1_sync_build_file_read(uint8_t out[12], uint8_t pkg_no, uint32_t offset);
/** 0xF4 READ_FILE_END 请求（空 content）。out ≥ 8。返回帧长（8）。 */
size_t er1_sync_build_file_end(uint8_t out[8], uint8_t pkg_no);

/** 解析 0xE4 响应 content → 电量/充电状态。返回 0 成功，<0 结构非法。
 *  charging 取 content[0]；percent 取 content[1]；voltage（len>=4 时）取 u16 LE。 */
typedef struct {
    uint8_t charging;   /* 0=正常 1=充电 2=充满（原样 content[0]） */
    uint8_t percent;    /* 电量 % */
    uint16_t voltage_mv;/* 电压 mV（content 不足 4B 时为 0） */
} Er1Battery;

int er1_sync_parse_battery(const uint8_t *content, uint16_t len, Er1Battery *out);

/** 解析 0xF1 响应 content → 文件名列表（最多 ER1_SYNC_LIST_MAX 个）。
 *  返回 0 成功；<0 = 结构非法（声明个数与长度不符 / 空指针）。 */
typedef struct {
    uint8_t count;
    char names[ER1_SYNC_LIST_MAX][ER1_SYNC_NAME_LEN + 1];
} Er1FileListInfo;

int er1_sync_parse_file_list(const uint8_t *content, uint16_t len,
                             Er1FileListInfo *out);

/** 解析 0xF2 响应 content → 文件总大小（u32 LE，必须 4B）。返回 0/<0。 */
int er1_sync_parse_file_size(const uint8_t *content, uint16_t len, uint32_t *out);

/** 解析 0xF3 响应 content → 数据块（零拷贝，指针指向 content）。返回 0/<0。
 *  n==0 是合法解析结果（引擎会把它当失败重发）。 */
int er1_sync_parse_chunk(const uint8_t *content, uint16_t len,
                         const uint8_t **data, uint16_t *n);

/** 文件名判定：^R\d{14}$（15 字符，允许后面跟 NUL/多余字节由调用方剥离）。 */
int er1_sync_name_is_record(const char *name);
/** 文件名判定：^E\d{14}$。 */
int er1_sync_name_is_event(const char *name);

/* ------------------------------------------------------------------------- */
/* 引擎                                                                       */
/* ------------------------------------------------------------------------- */
typedef struct Er1SyncEngine Er1SyncEngine;

/** 创建引擎（内部拷贝 io/cfg；cfg==NULL 用默认值）。失败返回 NULL。 */
Er1SyncEngine *er1_sync_new(const Er1SyncIO *io, const Er1SyncCfg *cfg);
void er1_sync_free(Er1SyncEngine *e);

/** 启动/恢复会话。幂等。
 *  - IDLE/DONE/ERROR：开新会话（load_state 续传 → BATTERY → LIST）；
 *    若 set_charging()>0，直接 DONE 且原因 "charging_gate"（不发任何帧）。
 *  - 其它状态（断连后重入）：重置拆包器、**直接 LIST** 并按落盘 offset 续传；
 *    若已在等 LIST 响应则本次为 no-op（幂等去重）。 */
void er1_sync_start(Er1SyncEngine *e, uint32_t now_ms);

/** 喂 BLE notify 字节流（任意切分/粘包），内部用 er1_frame 拆帧后分发。 */
void er1_sync_feed(Er1SyncEngine *e, const uint8_t *buf, size_t n, uint32_t now_ms);

/** 看门狗 / HR notify 驱动的时钟推进：处理响应超时重发、退避到期、会话预算。 */
void er1_sync_tick(Er1SyncEngine *e, uint32_t now_ms);

/** 调用方已知的"线缆占用"状态（RtParam.sysFlag bit6-7 兜底）。>0 = 充电/插线。
 *  只在进入 BATTERY / 新会话时作为闸门；不改变进行中的会话。 */
void er1_sync_set_charging(Er1SyncEngine *e, int charging);

/** 取消：若正读到一半，先发 0xF4 优雅收尾（保留 partial+offset），再 DONE。
 *  **粘性**：置位后本次会话内所有失败路径（响应超时重发 / 退避到期 / 重新 OPEN /
 *  0xFB / 0xF4 收尾超时 / 状态机前进）都只会 finish("cancelled")，不会再把文件
 *  重新拉一遍；取消期间最多发一条收尾 0xF4，响应丢了也不补发。
 *  下一次 er1_sync_start() 会清掉该标志（取消只对当次会话有效）。 */
void er1_sync_cancel(Er1SyncEngine *e);

Er1SyncState er1_sync_state(const Er1SyncEngine *e);

/* --- 只读诊断（测试/适配器用） ------------------------------------------- */
/** 只跑一次 LIST（0xF1）然后 DONE(reason="listed")，不 OPEN/READ；用于 UI 下拉刷新。
 *  下一次 er1_sync_start() 恢复普通回读（本标志只对紧接的这一次会话有效）。 */
void er1_sync_start_list_only(Er1SyncEngine *e, uint32_t now_ms);

/** 最近一次 0xF1 列表里的记录文件名个数（未 LIST 过为 0）。UI 用。 */
int er1_sync_list_count(const Er1SyncEngine *e);
/** 第 i 个文件名（i < 0 或越界返回 NULL）；指针在引擎生命周期内有效。UI 用。 */
const char *er1_sync_list_name(const Er1SyncEngine *e, int i);
/** 当前文件是否已完成（在 done[] 里）。UI 用来给记录列表打勾。 */
int er1_sync_is_done(const Er1SyncEngine *e, const char *name);

/** 终态原因（"no_files"/"charging_gate"/"usb_occupied"/"budget"/"file_quota"/
 *  "cancelled"/"device_occupied"/"verify_failed"/"complete"/错误描述）；运行中为空串。
 *  "verify_failed" = 本次会话有文件因 VERIFY/CRC 失败达上限被 skip（其余文件已下完）。 */
const char *er1_sync_reason(const Er1SyncEngine *e);
/** 当前文件已落盘字节数；无文件返回 0。 */
uint32_t er1_sync_offset(const Er1SyncEngine *e);
/** 当前文件总大小；无文件/未知返回 0。 */
uint32_t er1_sync_size(const Er1SyncEngine *e);
/** 当前文件名；无文件返回空串。 */
const char *er1_sync_current_name(const Er1SyncEngine *e);
/** 本会话已写入字节数。 */
unsigned long er1_sync_session_bytes(const Er1SyncEngine *e);

/** 把当前状态格式化成契约 §4 的 JSON：
 *    {"v":1,"current":null|{"name":"R...","size":N,"offset":M},"done":["R..."]}
 *  返回 0 成功；-1 = 参数非法/缓冲不足（out 需要 ER1_SYNC_STATE_JSON_CAP）。 */
int er1_sync_state_json(const Er1SyncEngine *e, char *out, size_t cap);

#ifdef __cplusplus
}
#endif

#endif /* ER1_FILE_SYNC_H */
