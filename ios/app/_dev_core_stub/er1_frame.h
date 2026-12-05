/* er1_frame.h —— ER1 私有 GATT 帧的流式拆包器（可移植 C99，无第三方依赖）
 *
 * 帧格式（见 ios/SPEC.md §2、er1lib/frame.py）：
 *
 *   off  len  field
 *   0    1    head     固定 0xA5
 *   1    1    cmd      命令字
 *   2    1    cmd_chk  (~cmd) & 0xFF
 *   3    1    pkgType  请求=0；响应 1=成功，其余=错误码
 *   4    1    pkgNo    序号 0..254
 *   5    2    len      content 长度（小端）
 *   7    len  content
 *   7+len 1   crc8     CRC-8/ATM(poly=0x07, init=0, 无反射, xorout=0)，覆盖 [0, 7+len)
 *
 * 总长 = 8 + len。
 *
 * 为什么必须"按字节流增量喂"（重要，别假设一次 callback = 一帧）：
 *   一个 RT_DATA 响应帧约 280 字节 > ATT MTU 244 字节，设备会把它拆成 2 条
 *   notification 送达，还可能和下一帧粘在一起。er1_frame_feed() 内部维护粘包缓冲，
 *   调用方每次 didUpdateValue 就喂一次即可；半包会留在缓冲区等后续字节。
 *
 * 行为（对齐 er1lib.frame.FrameParser）：
 *   - 支持粘包 / 半包；
 *   - 自动丢弃帧与帧之间的垃圾字节（计入 dropped_bytes）；
 *   - CRC 错误不中断流：记 crc_errors，从下一个字节重新同步（不会因一个坏帧丢掉后面的好帧）；
 *   - 帧头假 0xA5（cmd^chk != 0xFF）也会跳过 1 字节继续找。
 *
 * 线程模型：无锁、非线程安全。BLE 回调都在同一个串行队列里，单线程调用即可。
 */

#ifndef ER1_FRAME_H
#define ER1_FRAME_H

#include <stddef.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

/** 帧头魔数 */
#define ER1_MAGIC 0xA5
/** 帧头长度（不含 content） */
#define ER1_HEADER_LEN 7
/** 最小完整帧长（7 字节头 + 1 字节 CRC） */
#define ER1_MIN_FRAME_LEN 8

typedef struct Er1FrameParser Er1FrameParser;

/** 每拆出一条通过 CRC 校验的完整帧回调一次。
 *
 *  @param ud        调用方上下文
 *  @param cmd       命令字
 *  @param pkg_type  包类型（响应 1=成功，其余=错误码）
 *  @param pkg_no    包序号
 *  @param content   负载指针（指向解析器内部缓冲，**仅在本回调内有效**）
 *  @param len       负载长度
 */
typedef void (*er1_frame_cb)(void *ud, uint8_t cmd, uint8_t pkg_type,
                             uint8_t pkg_no, const uint8_t *content, uint16_t len);

/** 创建解析器；失败返回 NULL。用完必须 er1_frame_free()。 */
Er1FrameParser *er1_frame_new(void);
void er1_frame_free(Er1FrameParser *p);

/** 喂入一段字节流，拆出的完整帧逐条回调。
 *
 * 可在任意位置切分 buf 喂入（半包会留在内部缓冲）。
 * @return 本次拆出的帧数（同时也通过回调通知）
 */
int er1_frame_feed(Er1FrameParser *p, const uint8_t *buf, size_t n,
                   er1_frame_cb cb, void *ud);

/** CRC 校验失败的候选帧次数（调试用：>0 说明链路有误码或协议理解有偏差） */
unsigned er1_frame_crc_errors(const Er1FrameParser *p);
/** 被丢弃的垃圾字节数（帧间噪声 / 假帧头跳过的字节） */
unsigned er1_frame_dropped_bytes(const Er1FrameParser *p);
/** 已成功解析的帧总数 */
unsigned er1_frame_ok_frames(const Er1FrameParser *p);

/** 当前缓冲区里尚未组成完整帧的字节数。
 *  诊断用：持续增长说明分包没接住（例如 notification 丢了一条）。 */
size_t er1_frame_pending_bytes(const Er1FrameParser *p);

/** 清空缓冲与统计（断线重连后调用；统计也归零） */
void er1_frame_reset(Er1FrameParser *p);

/** CRC-8/ATM：poly=0x07, init=0, refin/refout=false, xorout=0。
 *  校验向量：er1_crc8("123456789", 9) == 0xF4 */
uint8_t er1_crc8(const uint8_t *data, size_t n);

#ifdef __cplusplus
}
#endif

#endif /* ER1_FRAME_H */
