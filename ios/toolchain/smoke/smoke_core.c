/*
 * smoke_core.c — 可移植 C 部分（模拟 ios/core 的角色）
 *
 * 【已核实】这段代码与 main.m 一起被同一条 clang 命令编进 iOS arm64 Mach-O，
 * 说明「ObjC + C99 混编」在 CLT + theos SDK 下没有任何问题。
 */
#include "smoke_core.h"

uint8_t smoke_crc8(const uint8_t *data, size_t n)
{
    uint8_t crc = 0x00;
    for (size_t i = 0; i < n; i++) {
        crc ^= data[i];
        for (int b = 0; b < 8; b++) {
            crc = (uint8_t)((crc & 0x80) ? ((crc << 1) ^ 0x07) : (crc << 1));
        }
    }
    return crc;
}

size_t smoke_build_get_rt_data(uint8_t *out, uint8_t pkg_no)
{
    const uint16_t len = SMOKE_GET_RT_DATA_LEN;
    out[0] = 0xA5;                          /* head */
    out[1] = 0x03;                          /* cmd = GET_RT_DATA */
    out[2] = (uint8_t)(0x03 ^ 0xFF);        /* cmd_chk */
    out[3] = 0x00;                          /* pkgType = 请求 */
    out[4] = pkg_no;                        /* pkgNo */
    out[5] = (uint8_t)(len & 0xFF);         /* len 低字节（小端） */
    out[6] = (uint8_t)(len >> 8);           /* len 高字节 */
    out[7] = 0x7D;                          /* content = 125 (125 Hz) */
    out[8] = smoke_crc8(out, 8);            /* crc8 覆盖 bytes[0 : 8+len-1] */
    return (size_t)(8 + len);
}

const char *smoke_frame_hex(const uint8_t *frame, size_t len, char *out)
{
    static const char hex[] = "0123456789ABCDEF";
    for (size_t i = 0; i < len; i++) {
        out[i * 2]     = hex[(frame[i] >> 4) & 0x0F];
        out[i * 2 + 1] = hex[frame[i] & 0x0F];
    }
    out[len * 2] = '\0';
    return out;
}
