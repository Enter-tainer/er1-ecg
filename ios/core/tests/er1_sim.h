/* er1_sim.h —— ER1 设备侧协议模拟器（纯 C99 测试桩，可被单元测试 / macOS mule 复用）
 *
 * 用途：把引擎 send() 出来的请求帧交给模拟器，模拟器按内存里的 .dat 文件生成
 * 0xE4/0xF1–0xF4 响应帧字节；调用方再把响应字节（可能多帧/可任意切分）喂回
 * er1_sync_feed()。于是"断连续传 / 丢响应 / 重复块 / 坏块 / 越界块 / 充电闸 /
 * 0xFB 占用"都能在桌面上确定性复现，不需要真机。
 *
 * 行为严格对齐 docs/ble-protocol.md §4/§9 与 tech40-impl-contract.md §4：
 *   - 0xF1 响应 content = 1B count + count×16B 名字；空列表给 len==0。
 *   - 0xF2 响应 content = 4B u32 LE size；名字不存在 → pkgType=0xE0。
 *   - 0xF3 响应 content = 纯数据块（不校验也不回显 offset，按请求 offset 取）。
 *     尾块短包；overshoot 模式故意返回满 chunk（越过 EOF 补 0x55）。
 *   - 0xF4 响应 pkgType=1、content 空。
 *   - 0xE4 响应 content = 4B [state, percent, voltage u16 LE]。
 *
 * 线程模型：无锁、非线程安全；测试单线程使用。
 */

#ifndef ER1_SIM_H
#define ER1_SIM_H

#include <stddef.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

#define ER1_SIM_NAME_LEN 16
#define ER1_SIM_MAX_FILES 32
#define ER1_SIM_MAX_ERR_RULES 8

typedef void (*er1_sim_req_cb)(void *ud, uint8_t cmd, uint8_t pkg_no,
                               const uint8_t *content, uint16_t len);

typedef struct {
    uint32_t chunk;            /* 每个 0xF3 响应数据块字节数（默认 244） */
    uint8_t battery_state;     /* 0 正常 / 1 充电 / 2 充满 */
    uint8_t battery_percent;   /* 电量 % */
    uint16_t battery_voltage_mv; /* 电压 mV */
    unsigned drop_percent;     /* 随机丢响应百分比 0..100（确定性 LCG） */
    uint32_t seed;             /* LCG 种子（默认 1） */
    er1_sim_req_cb on_request; /* 请求观察钩子（可为 NULL） */
    void *on_request_ud;
} Er1SimCfg;

typedef struct {
    uint8_t cmd;      /* 匹配的请求命令字 */
    uint8_t code;     /* 要回的错误码（pkgType） */
    int remaining;    /* 还要回几次；<=0 表示规则失效 */
} Er1SimErrRule;

typedef struct {
    char name[ER1_SIM_NAME_LEN + 1];
    uint8_t *data;
    size_t len;
} Er1SimFile;

typedef struct Er1Sim {
    Er1SimCfg cfg;

    /* 响应输出队列（可装多帧） */
    uint8_t *out;
    size_t out_len;
    size_t out_cap;

    Er1SimFile files[ER1_SIM_MAX_FILES];
    int nfiles;

    /* 连接/文件会话状态 */
    int stopped;          /* 1 = 模拟断连：吞掉所有请求不回应 */
    int open_idx;         /* 最近一次成功 0xF2 打开的文件；-1 = 无 */
    uint32_t stop_after_bytes; /* >0：累计服务到该字节数后自动 stopped */

    /* 故障注入（一次性开关） */
    int drop_next;        /* 接下来 N 个响应直接丢弃 */
    int dup_next_chunk;   /* 下一个 0xF3 响应发两遍（重复块） */
    int corrupt_next_chunk; /* 下一个 0xF3 数据块翻一个字节（CRC 仍正确） */
    int empty_next_chunks;  /* 接下来 N 个 0xF3 响应给空 content（len==0） */
    int overshoot;        /* 1 = 0xF3 永远返回满 chunk（尾块越界） */
    uint32_t force_f2_size; /* >0：0xF2 统一返回该 size（测 u32 溢出/大文件） */
    Er1SimErrRule errs[ER1_SIM_MAX_ERR_RULES];
    int nerrs;

    /* 统计/观察 */
    unsigned long req_frames;   /* 收到的请求帧总数 */
    unsigned long resp_frames;  /* 发出的响应帧总数 */
    unsigned long e4_count;
    unsigned long f1_count;
    unsigned long f2_count;
    unsigned long f3_count;
    unsigned long f4_count;
    unsigned long f3_retry_same_offset; /* 测试侧可自行统计，这里只记最后 offset */
    unsigned long bytes_served;         /* 0xF3 累计发出的数据字节 */
    uint32_t last_f2_size;              /* 最近 0xF2 返回的 size */
    uint32_t last_f2_offset;            /* 最近 0xF2 请求里的 offset（引擎应恒为 0） */
    uint32_t last_f3_offset;            /* 最近 0xF3 请求的 offset */
    uint32_t f3_zero_offset_count;      /* offset==0 的 0xF3 次数（重下会重新计数） */
    unsigned long rng;
} Er1Sim;

/** 填默认配置：chunk=244、battery 正常/88%、seed=1。 */
void er1_sim_cfg_default(Er1SimCfg *cfg);

/** 创建模拟器（拷贝 cfg）；失败返回 NULL。 */
Er1Sim *er1_sim_new(const Er1SimCfg *cfg);
void er1_sim_free(Er1Sim *s);

/** 添加一个可被 0xF1 列出、0xF2/0xF3 读取的文件（内部拷贝 data）。 */
int er1_sim_add_file(Er1Sim *s, const char *name, const uint8_t *data, size_t len);

/** 删除文件；>0 已删除，0 不存在。 */
int er1_sim_remove_file(Er1Sim *s, const char *name);

/** 重置连接状态（断线重连）：清响应队列/当前打开文件/一次性故障，保留文件与统计。 */
void er1_sim_reset_conn(Er1Sim *s);

/** 引擎 send 回调桥：解析请求帧并生成响应字节。返回 0/正数成功。 */
int er1_sim_send(void *ud, const uint8_t *frame, size_t n);

/** 响应队列：待取字节数。 */
size_t er1_sim_pending(const Er1Sim *s);
/** 取走最多 cap 字节响应，返回实际取走字节数。 */
size_t er1_sim_read(Er1Sim *s, uint8_t *out, size_t cap);

/* --- 故障 / 配置注入 ----------------------------------------------------- */
void er1_sim_set_chunk(Er1Sim *s, uint32_t chunk);
void er1_sim_set_battery_state(Er1Sim *s, uint8_t state);
void er1_sim_set_charging(Er1Sim *s, int on); /* on!=0 → state=1 */
void er1_sim_set_stopped(Er1Sim *s, int on);
/** 累计服务 bytes 字节后自动断连（0 = 关闭该功能）。 */
void er1_sim_set_stop_after_bytes(Er1Sim *s, uint32_t bytes);
void er1_sim_drop_next(Er1Sim *s, int count);
void er1_sim_duplicate_next_chunk(Er1Sim *s);
void er1_sim_corrupt_next_chunk(Er1Sim *s);
/** 接下来 n 个 0xF3 响应返回空 content（len==0），测"空块同 offset 重发"。 */
void er1_sim_empty_next_chunks(Er1Sim *s, int n);
void er1_sim_set_overshoot(Er1Sim *s, int on);
/** >0：0xF2 响应统一报这个 size（真实数据仍按文件长度服务；测 u32 边界）。 */
void er1_sim_set_force_f2_size(Er1Sim *s, uint32_t size);
/** 让 cmd 接下来 times 次响应错误码 code（content 空）。 */
int er1_sim_set_error(Er1Sim *s, uint8_t cmd, uint8_t code, int times);

/** 统计清零（保留配置/文件）。 */
void er1_sim_reset_stats(Er1Sim *s);

/** 便捷：把响应队列一次性喂给引擎（测试/mule 主循环用）。
 *  need_engine_feed 由调用方提供，避免 er1_sim 依赖 er1_file_sync.h。 */
typedef void (*er1_sim_feed_fn)(void *ud, const uint8_t *buf, size_t n);
size_t er1_sim_pump(Er1Sim *s, er1_sim_feed_fn feed, void *ud);

/** 便捷：把整个响应队列打印成 hex（测试失败时打印）。 */
void er1_sim_dump(const Er1Sim *s, char *out, size_t cap);

#ifdef __cplusplus
}
#endif

#endif /* ER1_SIM_H */
