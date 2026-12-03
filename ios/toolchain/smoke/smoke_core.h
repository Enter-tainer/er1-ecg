/*
 * smoke_core.h — smoke 用的「C 核心」桩函数
 *
 * 目的：证明真实的构建形态能跑通 —— ios/app 是 ObjC，ios/core 是可移植 C，
 * 两者在同一份源码里混编（-I 头文件搜索路径 + C99）。
 * 这里只做一件小事：用 SPEC §2 的 CRC-8/ATM 组一帧 GET_RT_DATA，供 UI 显示。
 *
 * 注意（给维护者的提醒）：SPEC §2 把 GET_RT_DATA 请求帧写成「8 字节」，
 * 但同一节的字段表 `总长 = 8 + len`（len=1）和随后列出的字节串
 * `A5 03 FC 00 <pkgNo> 01 00 7D <crc>` 都是 9 字节。本桩按字段表实现 9 字节，
 * 与 er1lib 的行为需要 core-port 那边确认一次。
 */
#ifndef SMOKE_CORE_H
#define SMOKE_CORE_H

#include <stdint.h>
#include <stddef.h>

#ifdef __cplusplus
extern "C" {
#endif

#define SMOKE_GET_RT_DATA_LEN 1
#define SMOKE_FRAME_MAX       (8 + SMOKE_GET_RT_DATA_LEN)

/* CRC-8/ATM：poly 0x07, init 0x00, 无反射, xorout 0（与 er1lib/frame.py 一致） */
uint8_t smoke_crc8(const uint8_t *data, size_t n);

/* 组一帧 GET_RT_DATA 请求帧，返回帧长（= 8 + len = 9） */
size_t smoke_build_get_rt_data(uint8_t *out, uint8_t pkg_no);

/* 帧 → 可读十六进制（out 至少 2*len+1 字节） */
const char *smoke_frame_hex(const uint8_t *frame, size_t len, char *out);

#ifdef __cplusplus
}
#endif

#endif /* SMOKE_CORE_H */
