"""ER1 离线心电：``.dat`` 记录解析 / 逆差分压缩编码 / CSV / SVG / 官方 AI 文本导出。

依据（jadx 反编译源码，classes5.dex；并已用官方真实文件端到端验证）::

    com/viatom/lib/duoek/model/Record.java:644-665      parse(): magic / dataCrc / recordingTime
    com/viatom/lib/duoek/model/Record.java:1184-1207    setFilterWaveData(): 差分解码 + 去尾部 padding
    com/viatom/lib/duoek/model/Record.java:235-241      setRealRecordingTime(): 按 padding 修正时长
    com/viatom/lib/duoek/model/Record.java:580-586      getWaveData(): [10, L-20)  ← 真实样本区
    com/viatom/lib/duoek/utils/DataConvert.java:108-144 h(byte): 差分状态机（1 字节/点）
    com/lepu/blepro/ble/data/Er1DataController.java:17-22  int16 -> mV 实时换算

官方结构体（``extract/sdk/VTProductLib/.../VTMBLEStruct.h``）::

    VTMFileHead      { u_char file_version; u_char reserved[9]; }              // 10 字节
    VTMER1FileTail   { u_int recoring_time; u_char reserved[12]; u_int magic; } // 20 字节
                       // 实测 reserved 前 2 字节是 dataCrc（u16 LE, = L-16）
                       // magic 固定 0xA55A0438

``.dat`` 文件布局（L = 文件总长 **已被 3 个真实文件证实**）::

    [0, 10)      10 字节头: [0]=fileVersion(V1=1), [1]=fileType(实测 0xE4/0xE5),
                 [2:8]=6 字节未知（实测与录音时间相关但与文件名秒数不完全一致）,
                 [8:10]=deviceModel(u16 LE, 真机样本为 0)
    [10, L-20)   样本区: 每字节 1 个差分编码点（DataConvert.h 状态机）
    [L-20, L)    20 字节尾: recTime(u32 LE) + dataCrc(u16 LE) + reserved[10] + magic(u32 LE)

真实样本验证（``extract/sdk/Lepu-AI/ecg_demo_file/*.dat``）::

    R20210525181552.dat  L=11078764 rt=86400  解码 10,800,000 = rt*125 ✓  crc=0xD85A
    R20210930114104.dat  L=421090   rt=2820   解码   352,500 = rt*125 ✓  crc=0xD2C8
    R20211015090642.dat  L=11510916 rt=86400  解码 10,800,000 = rt*125 ✓  crc=0xAF54

**与 App 行为的差异（重要）**：App 的 ``Record.setFilterWaveData()`` 循环上界是
``length - 60``，即只解码 ``[10, L-50)``，会**少解最后 30 个样本**；而
``getWaveData()`` 用的是 ``[10, L-20)``。真实文件按 ``[10, L-20)`` 解码正好等于
``recordingTime*125``，证明真实样本区是 ``[10, L-20)``，App 的 L-60 循环是少 30 点的
行为差异（对本库默认行为：用完整的 ``[10, L-20)``；传 ``app_compat=True`` 可复刻
App 的 ``[10, L-50)`` 结果，用于与 App 导出的数据逐点对齐）。

差分状态机在遇到控制字节（0x7F/0x80/0x81）时输出的 ``Short.MIN_VALUE`` 是"占位"，
被 ``setFilterWaveData()`` 跳过（``if (sH != Short.MIN_VALUE)``），所以**不是**采样点。
尾部连续 ``Short.MAX_VALUE(0x7FFF)`` 是 padding，解码后剥掉，并按
``recordingTime -= endNull/125; if (endNull%125) recordingTime--`` 修正时长。

本模块的逆运算 :func:`encode_delta` 是自测可信的关键：把任意 int16 序列编码成
DataConvert 可解码的字节流（差分/跳变/绝对重同步逐点选择），再解码回来逐点比对；
:func:`build_dat` 用它构造结构合法的 ``.dat``。
"""

from __future__ import annotations

import math
import re
from dataclasses import dataclass, field
from pathlib import Path
from typing import Iterable, List, Optional, Sequence, Tuple, Union

from ._binary import pack_u16le, pack_u32le, s8, s16, u8, u16le, u32le

__all__ = [
    "SAMPLE_RATE_HZ",
    "SAMPLES_PER_SECOND",
    "DAT_MAGIC",
    "DAT_MAGIC_BYTES",
    "DAT_HEADER_LEN",
    "DAT_TAIL_LEN",
    "DAT_MIN_LEN",
    "ECG_ADC_SCALE_MV",
    "OFFICIAL_MV_PER_LSB",
    "AI_AMPLIFY_FACTOR",
    "AI_TEXT_PREFIX",
    "APP_AI_TEXT_PREFIX",
    "INT16_MIN",
    "INT16_MAX",
    "DatError",
    "DatHeader",
    "DatFile",
    "EcgText",
    "adc_to_mv",
    "iter_delta",
    "decode_delta",
    "encode_delta",
    "parse_dat_header",
    "parse_dat",
    "build_dat",
    "parse_ecg_text",
    "to_ai_text",
    "to_app_text",
    "to_ecg_text",
    "slice_seconds",
    "write_txt",
    "write_csv",
    "write_svg",
    "render_svg",
    "parse_aecg_lead",
]

SAMPLE_RATE_HZ = 125
SAMPLES_PER_SECOND = SAMPLE_RATE_HZ  # 与 App 的 "/125" 换算一致

# ``Record.parse`` 里的 magic 是 int 常量 -1520827336 == 0xA55A0438（u32 小端）
DAT_MAGIC = 0xA55A0438
DAT_MAGIC_BYTES = bytes([0x38, 0x04, 0x5A, 0xA5])  # 文件最末 4 字节

DAT_HEADER_LEN = 10
DAT_TAIL_LEN = 20          # recTime(4) + dataCrc(2) + reserved(10) + magic(4)
DAT_MIN_LEN = 30           # Record.parse 的最小长度检查

INT16_MIN = -32768
INT16_MAX = 32767

#: 实时 RtWave 电压换算（``Er1DataController.a``）: int16 * 1806.3 / 732119.04 mV
ECG_ADC_SCALE_MV = 1806.3 / 732119.04

#: 官方 SDK README 给出的换算: mV = n * 0.002467（与上式仅差 ~7e-8，可忽略）
OFFICIAL_MV_PER_LSB = 0.002467

#: 官方 AI 平台放大系数: 记录值 = mV * 405（405 ≈ 1 / 0.002467）
AI_AMPLIFY_FACTOR = 405

#: 官方 AI 平台单导 ECG 文本格式前缀
AI_TEXT_PREFIX = "F-0-01,125,II,405,"
#: App 内部上传文本格式前缀（``RealmHelper.k0()``，无滤波配置字段）
APP_AI_TEXT_PREFIX = "125,II,405,"


class DatError(ValueError):
    """非法/损坏的 ER1 ``.dat`` 记录。"""


# ---------------------------------------------------------------------------
# int16 -> mV
# ---------------------------------------------------------------------------
def adc_to_mv(value: int) -> float:
    """单个 int16 ADC 值 → mV（``Er1DataController.a(byte b1, byte b2)``）。

    ``0x7FFF``（32767，即字节 -1,127）特判为 0.0。
    """
    value = int(value)
    if value == INT16_MAX:
        return 0.0
    return value * ECG_ADC_SCALE_MV


# ---------------------------------------------------------------------------
# DataConvert.h 差分状态机
# ---------------------------------------------------------------------------
def iter_delta(data: bytes) -> Iterable[int]:
    """逐字节生成 DataConvert 差分状态机的输出（含控制字节产生的 ``-32768`` 占位）。

    这是 :func:`decode_delta` 的流式版本；解析 24h 大文件时用它可避免一次性
    构造上千万个 Python int 的中间列表。
    """
    state = 0
    value = 0
    low = 0
    for raw_byte in bytes(data):
        b = raw_byte & 0xFF
        if state == 0:
            if b == 0x80:
                state = 1
                yield INT16_MIN
            elif b == 0x7F:
                state = 3
                yield INT16_MIN
            elif b == 0x81:
                state = 4
                yield INT16_MIN
            else:
                value = s16(value + s8(b))
                yield value
        elif state == 1:
            low = b
            state = 2
            yield INT16_MIN
        elif state == 2:
            value = s16((s8(b) << 8) + low)
            state = 0
            yield value
        elif state == 3:
            value = s16(value + b + 127)
            state = 0
            yield value
        else:  # state == 4
            value = s16(value - b - 127)
            state = 0
            yield value


def decode_delta(data: bytes, *, keep_invalid: bool = False) -> List[int]:
    """解码 DataConvert 差分字节流（逐字节，忠实复刻 ``DataConvert.h(byte)``）。

    :param data: 压缩字节流
    :param keep_invalid: True 时把控制字节产生的 ``-32768`` 占位也返回
        （用于逐字节核对状态机）；False（默认，等价 ``setFilterWaveData``）会丢掉占位。

    状态机（``DataConvert.java:108-144``）::

        state0: 0x80 -> state1        （绝对重同步, 本字节输出 MIN 占位）
                0x7F -> state3        （正值大跳变, 本字节输出 MIN 占位）
                0x81 -> state4        （负值大跳变, 本字节输出 MIN 占位）
                其它  -> value += signed(byte); 输出 value
        state1: low = byte & 0xFF; state = 2      （输出 MIN 占位）
        state2: value = signed16((signed(byte) << 8) + low); state = 0; 输出 value
        state3: value = value + (byte & 0xFF) + 127; state = 0; 输出 value
        state4: value = value - (byte & 0xFF) - 127; state = 0; 输出 value
    """
    if keep_invalid:
        return list(iter_delta(data))
    return [v for v in iter_delta(data) if v != INT16_MIN]


def encode_delta(samples: Iterable[int]) -> bytes:
    """:func:`decode_delta` 的逆运算：把 int16 样本序列编码成 DataConvert 字节流。

    对每个目标样本 ``t``（内部保持 ``value`` 等于上一个样本，因此解码器内部状态
    始终是规范化的 int16）：

    ==================  =========================================================
    相对差 d = t-value  编码
    ==================  =========================================================
    -126 <= d <= 126    1 字节 ``d & 0xFF``（差分）
    127 <= d <= 382     2 字节 ``0x7F, d-127``（正跳变）
    -382 <= d <= -127   2 字节 ``0x81, -d-127``（负跳变）
    其它                3 字节 ``0x80, t&0xFF, (t>>8)&0xFF``（绝对重同步）
    ==================  =========================================================

    :raises ValueError: 样本超出 int16 范围
    """
    out = bytearray()
    value = 0
    for target in samples:
        target = int(target)
        if not INT16_MIN <= target <= INT16_MAX:
            raise ValueError(f"样本超出 int16 范围: {target}")
        delta = target - value
        if -126 <= delta <= 126:
            out.append(delta & 0xFF)
        elif 127 <= delta <= 382:
            out.append(0x7F)
            out.append(delta - 127)
        elif -382 <= delta <= -127:
            out.append(0x81)
            out.append((-delta) - 127)
        else:
            out.append(0x80)
            out.append(target & 0xFF)
            out.append((target >> 8) & 0xFF)
        value = target
    return bytes(out)


# ---------------------------------------------------------------------------
# .dat 记录
# ---------------------------------------------------------------------------
@dataclass
class DatHeader:
    """``.dat`` 文件头/尾的轻量元数据（不解码波形，24h 大文件也能秒读）。"""

    raw: bytes
    header: bytes
    tail: bytes
    size: int
    file_version_byte: int
    file_type: int
    device_model: int
    data_crc: int
    recording_time_raw: int
    magic: int
    payload_len: int

    @property
    def file_version(self) -> str:
        return f"V{s8(self.file_version_byte)}"

    @property
    def header_extra(self) -> bytes:
        return self.header[2:8]

    @property
    def tail_reserved(self) -> bytes:
        return self.tail[6:16]

    def as_dict(self) -> dict:
        return {
            "size": self.size,
            "file_version": self.file_version,
            "file_version_byte": self.file_version_byte,
            "file_type": self.file_type,
            "device_model": self.device_model,
            "data_crc": f"0x{self.data_crc:04X}",
            "recording_time_raw": self.recording_time_raw,
            "magic": f"0x{self.magic:08X}",
            "payload_bytes": self.payload_len,
        }


def parse_dat_header(data: bytes, *, strict: bool = True) -> DatHeader:
    """只解析 ``.dat`` 头/尾（校验 magic、读 recordingTime/dataCrc），不解码波形。"""
    data = bytes(data)
    length = len(data)
    if length < DAT_MIN_LEN:
        raise DatError(f".dat 长度 {length} < {DAT_MIN_LEN}，文件大小错误")
    magic = u32le(data, length - 4)
    if strict and magic != DAT_MAGIC:
        raise DatError(
            f".dat 文件标志错误: magic=0x{magic:08X}（期望 0x{DAT_MAGIC:08X}，"
            f"文件末尾 4 字节应为 {DAT_MAGIC_BYTES.hex(' ').upper()}）"
        )
    return DatHeader(
        raw=data,
        header=data[:DAT_HEADER_LEN],
        tail=data[length - DAT_TAIL_LEN :],
        size=length,
        file_version_byte=u8(data[0]),
        file_type=u8(data[1]),
        device_model=u16le(data, 8),
        data_crc=u16le(data, length - 16),
        recording_time_raw=u32le(data, length - 20),
        magic=magic,
        payload_len=length - DAT_HEADER_LEN - DAT_TAIL_LEN,
    )


@dataclass
class DatFile:
    """一条 ER1 ECG 记录（``R*.dat``）。"""

    raw: bytes
    header: bytes
    payload: bytes
    tail: bytes
    file_version_byte: int
    file_type: int
    device_model: int
    data_crc: int
    recording_time_raw: int
    recording_time: int
    end_null_count: int
    invalid_count: int
    samples: List[int]
    app_compat: bool = False

    # -- 派生属性 ---------------------------------------------------------
    @property
    def file_version(self) -> str:
        """``"V" + (int) b[0]``（Java 侧 b[0] 是有符号 byte）。"""
        return f"V{s8(self.file_version_byte)}"

    @property
    def header_extra(self) -> bytes:
        """头里 [2:8] 的 6 字节（官方结构体标 reserved，实测与录音时间相关）。"""
        return self.header[2:8]

    @property
    def tail_reserved(self) -> bytes:
        """尾里 reserved[10] = ``tail[6:16]``（真机样本为空）。"""
        return self.tail[6:16]

    @property
    def samples_mv(self) -> List[float]:
        """样本转 mV（见 :func:`adc_to_mv`；= 原始值 × 0.002467）。"""
        return [adc_to_mv(v) for v in self.samples]

    @property
    def duration_points(self) -> int:
        return len(self.samples)

    @property
    def duration_seconds_float(self) -> float:
        return len(self.samples) / SAMPLES_PER_SECOND

    def slice_seconds(self, start_s: float, seconds: float) -> List[int]:
        """按秒截取一段样本（画图/抽样用）。"""
        return slice_seconds(self.samples, start_s, seconds)

    def as_dict(self, with_samples: bool = False) -> dict:
        d = {
            "size": len(self.raw),
            "file_version": self.file_version,
            "file_version_byte": self.file_version_byte,
            "file_type": self.file_type,
            "device_model": self.device_model,
            "data_crc": f"0x{self.data_crc:04X}",
            "recording_time": self.recording_time,
            "recording_time_raw": self.recording_time_raw,
            "end_null_count": self.end_null_count,
            "invalid_placeholders": self.invalid_count,
            "samples": len(self.samples),
            "duration_s": round(self.duration_seconds_float, 6),
            "payload_bytes": len(self.payload),
            "app_compat": self.app_compat,
            "header_hex": self.header.hex().upper(),
            "tail_hex": self.tail.hex().upper(),
        }
        if with_samples:
            d["samples_raw"] = list(self.samples)
            d["samples_mv"] = list(self.samples_mv)
        return d

    # -- 导出 -------------------------------------------------------------
    def to_ai_text(self) -> str:
        """官方 AI 平台单导 ECG 文本（``F-0-01,125,II,405,<int...>``）。"""
        return to_ai_text(self.samples)

    def to_app_text(self) -> str:
        """App 内部上传文本（``125,II,405,<int...>``，``RealmHelper.k0()``）。"""
        return to_app_text(self.samples)

    def write_txt(self, path: Union[str, Path]) -> Path:
        """写官方 AI 平台格式 ``.txt``。"""
        return write_txt(path, self.samples)

    def write_csv(
        self,
        path: Union[str, Path],
        *,
        mv: bool = False,
        ai_format: bool = False,
        include_header: bool = True,
    ) -> Path:
        return write_csv(
            path,
            self.samples,
            mv=mv,
            ai_format=ai_format,
            include_header=include_header,
        )

    def write_svg(self, path: Union[str, Path], **kwargs) -> Path:
        return write_svg(path, self.samples, **kwargs)


def parse_dat(
    data: bytes,
    *,
    strict: bool = True,
    app_compat: bool = False,
) -> DatFile:
    """解析一段 ER1 ``.dat`` 记录。

    :param strict: True（默认）时 magic 必须等于 0xA55A0438，否则抛 :class:`DatError`
    :param app_compat: True 时复刻 App ``setFilterWaveData()`` 的 ``[10, L-50)`` 区间
        （会少最后 30 个样本）；默认 False，用真实样本区 ``[10, L-20)``
    :raises DatError: 长度不足 / magic 错误
    """
    data = bytes(data)
    length = len(data)
    hdr = parse_dat_header(data, strict=strict)
    sample_end = length - DAT_TAIL_LEN
    if app_compat:
        sample_end -= 30  # App 的 L-60 循环：少解最后 30 个样本
    payload = data[DAT_HEADER_LEN : max(DAT_HEADER_LEN, sample_end)]
    tail = hdr.tail
    recording_time_raw = hdr.recording_time_raw
    data_crc = hdr.data_crc

    invalid_count = 0
    samples: List[int] = []
    for piece in iter_delta(payload):
        if piece == INT16_MIN:
            invalid_count += 1
        else:
            samples.append(piece)
    end_null = 0
    for v in reversed(samples):
        if v != INT16_MAX:
            break
        end_null += 1
    if end_null:
        del samples[len(samples) - end_null :]
    recording_time = recording_time_raw
    if end_null:
        recording_time -= end_null // SAMPLES_PER_SECOND
        if end_null % SAMPLES_PER_SECOND != 0:
            recording_time -= 1

    return DatFile(
        raw=data,
        header=hdr.header,
        payload=payload,
        tail=tail,
        file_version_byte=hdr.file_version_byte,
        file_type=hdr.file_type,
        device_model=hdr.device_model,
        data_crc=data_crc,
        recording_time_raw=recording_time_raw,
        recording_time=recording_time,
        end_null_count=end_null,
        invalid_count=invalid_count,
        samples=samples,
        app_compat=app_compat,
    )


def build_dat(
    samples: Iterable[int],
    *,
    file_version: int = 1,
    file_type: int = 0,
    device_model: int = 0,
    header_extra: bytes = b"",
    recording_time: Optional[int] = None,
    data_crc: int = 0,
    tail_reserved: bytes = b"",
    pad_to_second: bool = True,
) -> bytes:
    """构造一条结构合法、可被 :func:`parse_dat` 解回的 ``.dat``（逆运算编码器）。

    默认按设备习惯把样本补齐到整秒边界（尾部补 ``0x7FFF``），并把
    ``recordingTime`` 写成"补 padding 前的秒数"（= ceil(总点数/125)），
    这样 :func:`parse_dat` 的 padding 修正会还原出真实时长（= floor(点数/125)）。

    :param samples: int16 样本序列；不允许出现 -32768（会被差分状态机当占位丢掉）
    :param recording_time: 显式指定记录里的原始 recordingTime（秒）；默认自动算
    :param header_extra: 头 10 字节里 [2:8] 的 6 字节（官方结构体标 reserved）
    :param tail_reserved: 尾里 reserved[10]（默认全 0；真机样本为空）
    :param pad_to_second: 是否补 0x7FFF 到整秒
    :raises DatError: 样本不合法
    :return: 完整 ``.dat`` 字节
    """
    points = [int(v) for v in samples]
    for v in points:
        if not INT16_MIN <= v <= INT16_MAX:
            raise DatError(f"样本超出 int16 范围: {v}")
        if v == INT16_MIN:
            raise DatError(
                "样本 -32768 (0x8000) 无法用本编码器表示：差分状态机把它当作"
                "控制占位的 MIN_VALUE，parse 时会被丢弃"
            )
    pad = (-len(points)) % SAMPLES_PER_SECOND if pad_to_second else 0
    payload = encode_delta(points + [INT16_MAX] * pad)
    total_points = len(points) + pad
    if recording_time is None:
        recording_time = (total_points + SAMPLES_PER_SECOND - 1) // SAMPLES_PER_SECOND

    extra = bytes(header_extra)
    if len(extra) > 6:
        raise DatError("header_extra 最多 6 字节")
    header = (
        bytes([file_version & 0xFF, file_type & 0xFF])
        + extra.ljust(6, b"\x00")
        + pack_u16le(device_model)
    )
    if len(header) != DAT_HEADER_LEN:  # pragma: no cover - 防御
        raise DatError("内部错误: header 长度不是 10")

    reserved = bytes(tail_reserved)
    if len(reserved) > 10:
        raise DatError("tail_reserved 最多 10 字节")
    tail = (
        pack_u32le(recording_time)
        + pack_u16le(data_crc)
        + reserved.ljust(10, b"\x00")
        + DAT_MAGIC_BYTES
    )
    if len(tail) != DAT_TAIL_LEN:  # pragma: no cover - 防御
        raise DatError("内部错误: tail 长度不是 20")
    return header + payload + tail


# ---------------------------------------------------------------------------
# 官方 AI 平台文本格式（F-0-01,125,II,405,...）
# ---------------------------------------------------------------------------
@dataclass
class EcgText:
    """官方 AI 平台单导 ECG ``.txt``（``extract/sdk/Lepu-AI/AI分析接口ECG文件协议.md``）。

    格式: ``滤波配置,采样率,导联,放大系数,记录值,记录值,...``，例如::

        F-0-01,125,II,405,32,45,54,57,63,66,69,85,102,...

    记录值 = 心电 mV × 放大系数（405）。
    """

    filter_config: str
    sample_rate: int
    lead: str
    amplify: float
    samples: List[int]
    raw: str = ""

    @property
    def samples_mv(self) -> List[float]:
        amp = self.amplify or float(AI_AMPLIFY_FACTOR)
        return [v / amp for v in self.samples]

    def as_dict(self, with_samples: bool = False) -> dict:
        d = {
            "filter_config": self.filter_config,
            "sample_rate": self.sample_rate,
            "lead": self.lead,
            "amplify": self.amplify,
            "samples": len(self.samples),
            "duration_s": round(len(self.samples) / self.sample_rate, 6)
            if self.sample_rate
            else 0.0,
        }
        if with_samples:
            d["samples_raw"] = list(self.samples)
            d["samples_mv"] = list(self.samples_mv)
        return d


def parse_ecg_text(text: str) -> EcgText:
    """解析官方 AI 平台单导 ECG 文本（逗号分隔）。"""
    fields = [f.strip() for f in text.strip().split(",")]
    if len(fields) < 5:
        raise DatError(f"ECG 文本字段过少: {len(fields)}")
    try:
        sample_rate = int(fields[1])
        amplify = float(fields[3])
        samples = [int(f) for f in fields[4:] if f]
    except ValueError as exc:
        raise DatError(f"ECG 文本数值解析失败: {exc}") from exc
    return EcgText(
        filter_config=fields[0],
        sample_rate=sample_rate,
        lead=fields[2],
        amplify=amplify,
        samples=samples,
        raw=text,
    )


# ---------------------------------------------------------------------------
# 导出：官方/App 文本 / CSV / SVG
# ---------------------------------------------------------------------------
def to_ai_text(
    samples: Iterable[int], *, prefix: str = AI_TEXT_PREFIX
) -> str:
    """官方 AI 平台文本：``F-0-01,125,II,405,<s0>,<s1>,...``（默认）。"""
    return prefix + ",".join(str(int(v)) for v in samples)


def to_app_text(samples: Iterable[int]) -> str:
    """App 内部上传文本：``125,II,405,<s0>,...``（``RealmHelper.k0()``）。"""
    return to_ai_text(samples, prefix=APP_AI_TEXT_PREFIX)


def to_ecg_text(
    samples: Iterable[int],
    *,
    lead: str = "II",
    sample_rate: int = SAMPLES_PER_SECOND,
    amplify: Union[int, float] = AI_AMPLIFY_FACTOR,
    filter_config: str = "F-0-01",
) -> str:
    """按官方协议拼任意导联/采样率/放大系数的 ECG 文本。"""
    prefix = f"{filter_config},{sample_rate},{lead},{amplify},"
    return to_ai_text(samples, prefix=prefix)


def write_txt(
    path: Union[str, Path],
    samples: Iterable[int],
    *,
    lead: str = "II",
    sample_rate: int = SAMPLES_PER_SECOND,
    amplify: Union[int, float] = AI_AMPLIFY_FACTOR,
    filter_config: str = "F-0-01",
) -> Path:
    """写官方 AI 平台 ``.txt``（无换行，与官方 demo 文件一致）。"""
    path = Path(path)
    path.write_text(
        to_ecg_text(
            samples,
            lead=lead,
            sample_rate=sample_rate,
            amplify=amplify,
            filter_config=filter_config,
        ),
        encoding="utf-8",
    )
    return path


def write_csv(
    path: Union[str, Path],
    samples: Iterable[int],
    *,
    sample_rate: int = SAMPLES_PER_SECOND,
    mv: bool = False,
    ai_format: bool = False,
    include_header: bool = True,
) -> Path:
    """导出 CSV。

    * ``ai_format=True``: 写官方 ``F-0-01,125,II,405,<int...>`` 单行文本
      （等价 :func:`write_txt`）
    * 否则写 ``index,time_s,value`` 表（``value`` 为 ADC 原始值；``mv=True`` 写 mV）
    """
    path = Path(path)
    values = [int(v) for v in samples]
    if ai_format:
        path.write_text(to_ai_text(values), encoding="utf-8")
        return path
    unit = "mv" if mv else "adc"
    lines: List[str] = []
    if include_header:
        lines.append(f"index,time_s,{unit}")
    scale = 1.0 / sample_rate
    for i, v in enumerate(values):
        value = adc_to_mv(v) if mv else v
        if mv:
            lines.append(f"{i},{i * scale:.6f},{value:.6f}")
        else:
            lines.append(f"{i},{i * scale:.6f},{value}")
    path.write_text("\n".join(lines) + "\n", encoding="utf-8")
    return path


def slice_seconds(
    samples: Sequence[int], start_s: float = 0.0, seconds: Optional[float] = None
) -> List[int]:
    """按秒截取样本（画图用）。"""
    start = max(0, int(start_s * SAMPLES_PER_SECOND))
    if seconds is None:
        end = len(samples)
    else:
        end = min(len(samples), start + int(seconds * SAMPLES_PER_SECOND))
    return [int(v) for v in samples[start:end]]


def render_svg(
    samples: Sequence[int],
    *,
    width: int = 1000,
    height: int = 320,
    title: str = "ER1 ECG (.dat)",
    sample_rate: int = SAMPLES_PER_SECOND,
    mv: bool = True,
    padding: int = 10,
) -> str:
    """纯标准库画 SVG 折线（用于离线快速看波形，不求美观）。"""
    values = [adc_to_mv(int(v)) if mv else int(v) for v in samples]
    if not values:
        values = [0.0, 0.0]
    ymin, ymax = min(values), max(values)
    if math.isclose(ymin, ymax):
        ymin -= 1.0
        ymax += 1.0
    span = ymax - ymin
    plot_w = max(1, width - 2 * padding)
    plot_h = max(1, height - 2 * padding - 20)
    n = len(values)
    step = plot_w / max(1, n - 1)
    pts = []
    for i, v in enumerate(values):
        x = padding + i * step
        y = padding + 20 + plot_h * (1.0 - (v - ymin) / span)
        pts.append(f"{x:.2f},{y:.2f}")
    unit = "mV" if mv else "ADC"
    return (
        f'<?xml version="1.0" encoding="UTF-8"?>\n'
        f'<svg xmlns="http://www.w3.org/2000/svg" width="{width}" height="{height}" '
        f'viewBox="0 0 {width} {height}">\n'
        f"  <rect width=\"100%\" height=\"100%\" fill=\"#ffffff\"/>\n"
        f'  <text x="{padding}" y="16" font-family="monospace" font-size="12">'
        f"{title} | {n} pts @ {sample_rate} Hz | {unit} {ymin:.3f} .. {ymax:.3f}</text>\n"
        f'  <polyline fill="none" stroke="#1a6ee0" stroke-width="1" points="'
        + " ".join(pts)
        + '"/>\n'
        f"</svg>\n"
    )


def write_svg(path: Union[str, Path], samples: Sequence[int], **kwargs) -> Path:
    path = Path(path)
    path.write_text(render_svg(samples, **kwargs), encoding="utf-8")
    return path


# ---------------------------------------------------------------------------
# 附：APK assets/demo_test_ecg_data.xml（HL7 aECG）解析
# ---------------------------------------------------------------------------
_LEAD_CODE_RE = re.compile(r"MDC_ECG_LEAD_([A-Z0-9]+)")
_ORIGIN_RE = re.compile(r"<origin value=\"(-?[0-9.]+)\" unit=\"([^\"]*)\"")
_SCALE_RE = re.compile(r"<scale value=\"(-?[0-9.]+)\" unit=\"([^\"]*)\"")
_DIGITS_RE = re.compile(r"<digits[^>]*>([^<]*)</digits>", re.DOTALL)
_INCREMENT_RE = re.compile(r"<increment value=\"([0-9.]+)\" unit=\"([^\"]*)\"")


def parse_aecg_lead(
    xml_text: str, lead: str = "II"
) -> Tuple[List[float], float, float, float]:
    """从 HL7 aECG XML（App 的 ``assets/demo_test_ecg_data.xml``）取某导联波形。

    该文件与 ER1 实时流/.dat 无直接格式关系，只用来独立验证"ADC/mV/CSV/SVG"这条
    离线数据管线（App 内置的演示心电数据）。

    :return: ``(samples_mv, increment_s, scale_uv, origin_uv)``
    """
    lead = lead.upper()
    matches = list(_LEAD_CODE_RE.finditer(xml_text))
    segment: Optional[str] = None
    for i, m in enumerate(matches):
        if m.group(1) != lead:
            continue
        start = m.start()
        end = matches[i + 1].start() if i + 1 < len(matches) else len(xml_text)
        segment = xml_text[start:end]
        break
    if segment is None:
        raise ValueError(f"aECG XML 里找不到导联 {lead}")
    origin_m = _ORIGIN_RE.search(segment)
    scale_m = _SCALE_RE.search(segment)
    digits_m = _DIGITS_RE.search(segment)
    if not (origin_m and scale_m and digits_m):
        raise ValueError(f"导联 {lead} 缺少 origin/scale/digits 字段")
    origin = float(origin_m.group(1))
    scale = float(scale_m.group(1))
    inc_m = _INCREMENT_RE.search(xml_text)
    increment = float(inc_m.group(1)) if inc_m else 0.001
    digits = [float(x) for x in digits_m.group(1).split()]
    mv = [(origin + scale * d) / 1000.0 for d in digits]  # uV -> mV
    return mv, increment, scale, origin
