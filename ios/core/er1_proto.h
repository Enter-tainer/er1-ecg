/* er1_proto.h —— ER1 命令构造 + 响应解析（可移植 C99，无第三方依赖）
 *
 * 只覆盖桥真正用到的路径：GET_RT_DATA(0x03) 请求帧 + RT_DATA 响应解析。
 * 依据（与 Python 版逐行为准）：
 *   er1lib/protocol.py  parse_rt_param / parse_rt_wave / parse_rt_data
 *   er1lib/ecg.py       adc_to_mv（int16 → mV）
 *   ios/SPEC.md §2      RtParam / RtWave 字段布局
 *
 * RT_DATA content 布局：
 *   [0,20)   RtParam
 *   [20,22)  波形点数（u16 LE，声明值；与 (len-22)/2 不符时以实际为准）
 *   [22,..)  int16 LE 波形样本（125 Hz）
 *
 * RtParam（20 字节）：
 *   off  len  field
 *   0    2    hr              u16 LE，device bpm
 *   2    1    sysFlag         bit0 rFlag｜bit1 badSignal｜bit2 poorSignal｜bit6-7 batteryState
 *   3    1    battery         电量 %
 *   4    4    recordTime      u32 LE，**仅当 b[8] & 0x02 时有效**
 *   8    1    runStatus       低 4 位 curStatus，高 4 位 lastStatus
 *   9    4    firstIndex      u32 LE，本块首样本的全局样本序号
 *   13   7    保留
 *
 * 波形换算与无效哨兵：
 *   mV = raw × 1806.3 / 732119.04      （≈ 0.0024672 mV/LSB）
 *   raw == 0x7FFF (32767) → 无效样本，本库输出 NaN（调用方可用 isfinite 判）
 */

#ifndef ER1_PROTO_H
#define ER1_PROTO_H

#include <stddef.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

/** GET_RT_DATA 命令字 */
#define ER1_CMD_GET_RT_DATA 0x03
/** 请求里 content 的字节：125（每个响应最多 125 个样本） */
#define ER1_RT_DATA_SAMPLES 125
/** 设备用该 int16 值表示"无效/间隙"样本 */
#define ER1_INVALID_SAMPLE 0x7FFF
/** RT_PARAM 定长 */
#define ER1_RT_PARAM_LEN 20
/** GET_RT_DATA 请求帧总长（7 头 + 1 content + 1 CRC = 9） */
#define ER1_GET_RT_DATA_FRAME_LEN 9

/** RT_DATA 响应里的实时参数（20 字节 + 解析好的便捷位域）。 */
typedef struct {
    uint16_t hr;                /* 设备自算心率 bpm（u16 LE） */
    uint8_t sys_flag;           /* b[2] 原样 */
    uint8_t battery;            /* b[3] 电量 % */
    uint32_t record_time;       /* b[4..8) u32 LE；record_time_valid=0 时恒为 0 */
    uint8_t run_status;         /* b[8] 原样 */
    uint32_t first_index;       /* b[9..13) u32 LE：本块首样本的全局序号 */

    /* 以下为便捷位域，由 er1_parse_rt_param() 填好 */
    uint8_t r_flag;             /* sys_flag bit0：本块有 R 波（秒级，只用于质量门控） */
    uint8_t bad_signal;         /* sys_flag bit1 */
    uint8_t poor_signal;        /* sys_flag bit2 */
    uint8_t cur_status;         /* run_status 低 4 位（7 = 导联脱落 lead-off） */
    uint8_t last_status;        /* run_status 高 4 位 */
    uint8_t record_time_valid;  /* b[8] bit1 */
    uint8_t battery_state;      /* sys_flag bit6-7 */
    /* 波形质量门控（信号差/导联脱落时报 0）。**注意：这不是"贴没贴上"的判据** ——
       设备空闲待机时 cur_status=0（官方定义里含导联脱落）而 bad/poor_signal 都是 0，
       这里仍会是 1。要判断导联状态请用 cur_status（见 ios/app/BridgeController.h 的
       BridgeLeadState 说明，依据是官方 VTMBLEStruct.h:248 的枚举）。 */
    uint8_t contact_ok;         /* !bad_signal && !poor_signal && cur_status != 7 */
} Er1RtParam;

/** 构造 GET_RT_DATA 请求帧（content = 0x7D = 125）。
 *
 *  out 至少要 16 字节（不要假设 8）。
 *  帧结构：A5 03 FC 00 <pkg_no> 01 00 7D <crc8>
 *  pkgNo=1 时整帧为：A5 03 FC 00 01 01 00 7D 35
 *
 *  @return 写入的帧长 = 9
 */
size_t er1_build_get_rt_data(uint8_t out[16], uint8_t pkg_no);

/** 单个 int16 ADC 值 → mV。0x7FFF → 返回 NaN（调用方可用 isnan 判）。 */
float er1_adc_to_mv(int16_t raw);

/** 解析 RtParam（content 的前 20 字节，或任意 >=20 字节缓冲）。返回 0 成功，<0 失败。 */
int er1_parse_rt_param(const uint8_t *content, uint16_t len, Er1RtParam *out);

/** 解析整条 RT_DATA content：param + 波形（mV，无效样本=NaN）。
 *
 *  @param content   帧 content
 *  @param len       content 长度
 *  @param out_param [out] 参数（可为 NULL）
 *  @param wave_mv   [out] 波形输出缓冲（float，调用方分配）
 *  @param wave_cap  wave_mv 容量（样本数）
 *  @param n_invalid [out] 其中无效样本（NaN）个数（可为 NULL）
 *  @return 写入 wave_mv 的样本数（>=0）；<0 = content 结构非法（太短/参数缺失）
 *
 *  注意：样本数超过 wave_cap 时只写前 wave_cap 个，返回值即实际写入数
 *  （调用方用它判断是否截断）。
 */
int er1_parse_rt_data(const uint8_t *content, uint16_t len, Er1RtParam *out_param,
                      float *wave_mv, int wave_cap, int *n_invalid);

/** 波形段样本总数（不做 mV 换算，便于预分配缓冲）；<0 = content 非法。 */
int er1_rt_wave_count(const uint8_t *content, uint16_t len);

#ifdef __cplusplus
}
#endif

#endif /* ER1_PROTO_H */
