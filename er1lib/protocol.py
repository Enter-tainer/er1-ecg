"""ER1 命令构造 + 响应解析。

命令表依据 ``com/lepu/blepro/ble/cmd/Er1BleCmd.java``（17 个构造方法，逐个复核）：

    ============  ======  ==========================================  ==========================
    方法(源码)    cmd     请求 content                                 含义
    ============  ======  ==========================================  ==========================
    i()           0x00    空                                          GET_CONFIG
    h()           0x03    1 字节 125 (0x7D)                            GET_RT_DATA
    n(byte[])     0x04    Er1Config 12 字节                            SET_CONFIG
    p(bool,i,i)   0x04    3 字节 (开关, 阈值1, 阈值2)                  SET_VIBRATE
    q()           0x05    空                                          STOP_ECG
    g()           0x09    空                                          GET_RT_AXIS
    f()           0xE1    空                                          GET_INFO
    m()           0xE2    空                                          RESET
    c()           0xE3    空                                          FACTORY_RESET
    b()           0xEB    空                                          BURN_LOCK_FLASH
    o()           0xEC    TimeData 7 字节                             SET_TIME
    d()           0xEE    空                                          FACTORY_RESET_ALL
    e()           0xF1    空                                          GET_FILE_LIST
    l(name,off)   0xF2    16B 文件名(UTF-8 补 0) + 4B offset(LE)       READ_FILE_START
    j(offset)     0xF3    4B offset(LE)                               READ_FILE_DATA
    k()           0xF4    空                                          READ_FILE_END
    ============  ======  ==========================================  ==========================

注意（与 ``设计记录（未公开）`` §3 有出入，以源码为准）：
* 源码 **没有** 0xE0 ECHO 的请求构造器（0xE0 只出现在响应分发里），本库提供
  :meth:`Er1Protocol.echo` 作为通用 ``raw`` 便利方法，未在 App 路径中验证。
* 源码 **没有** 0xEA BURN_FACTORY_INFO 的请求构造器（同样只在响应分发中出现）。
* 0x04 同时用于 SET_CONFIG 与 SET_VIBRATE，靠 content 长度（12 / 3）区分。

响应解析依据：

* ``Er1BleResponse$Er1Response``（帧头拆解）
* ``data/LepuDevice.java:87-120``（GET_INFO ≥38B）
* ``Er1BleResponse$RtParam``（20B 实时参数）
* ``Er1BleResponse$RtWave``  + ``data/Er1DataController.java:17-22``（int16 → mV）
* ``Er1BleResponse$RtData``（前 20B param + 其余 wave）
* ``Er1BleInterface.java:259-301``（RtAxis 内联类）
* ``Er1BleResponse$Er1FileList.java:51-61``（size + size×16B 文件名）
* ``data/Er1Config.java:73-96,152-167``（12B 配置位域）
* ``data/Er1EventFile.java``（事件文件）
* ``Er1BleResponse$Er1File``（下载累加器）
* ``data/TimeData.java:32-35``（同步时间 7 字节）
"""

from __future__ import annotations

from dataclasses import dataclass, field
from datetime import datetime
from typing import List, Optional, Sequence, Union

from ._binary import (
    java_char,
    pack_u16le,
    pack_u32le,
    read_cstring,
    read_i16le,
    s8,
    u8,
    u16le,
    u32le,
)
from .ecg import adc_to_mv
from .frame import CommandEncoder, Frame

__all__ = [
    "CMD_GET_CONFIG",
    "CMD_RT_WAVE",
    "CMD_RT_PARAM",
    "CMD_GET_RT_DATA",
    "CMD_SET_CONFIG",
    "CMD_STOP_ECG",
    "CMD_GET_RT_AXIS",
    "CMD_ECHO",
    "CMD_GET_INFO",
    "CMD_RESET",
    "CMD_FACTORY_RESET",
    "CMD_BURN_FACTORY_INFO",
    "CMD_BURN_LOCK_FLASH",
    "CMD_SYNC_TIME",
    "CMD_FACTORY_RESET_ALL",
    "CMD_GET_FILE_LIST",
    "CMD_READ_FILE_START",
    "CMD_READ_FILE_DATA",
    "CMD_READ_FILE_END",
    "CMD_NAMES",
    "ProtocolError",
    "Er1Protocol",
    "LepuDevice",
    "RtParam",
    "RtWave",
    "RtData",
    "RtAxis",
    "Er1Config",
    "Er1FileList",
    "Er1EventFile",
    "Er1Event",
    "Er1File",
    "Ack",
    "ErrorResponse",
    "RawResponse",
    "parse_response",
]

# ---------------------------------------------------------------------------
# 命令字（Er1BleCmd.java；响应侧 cmd 映射见 Er1BleInterface.java:196-476）
# ---------------------------------------------------------------------------
CMD_GET_CONFIG = 0x00
CMD_RT_WAVE = 0x01
CMD_RT_PARAM = 0x02
CMD_GET_RT_DATA = 0x03
CMD_SET_CONFIG = 0x04          # 也是 SET_VIBRATE
CMD_STOP_ECG = 0x05
CMD_GET_RT_AXIS = 0x09
CMD_ECHO = 0xE0
CMD_GET_INFO = 0xE1
CMD_RESET = 0xE2
CMD_FACTORY_RESET = 0xE3
CMD_BURN_FACTORY_INFO = 0xEA   # 仅响应侧出现
CMD_BURN_LOCK_FLASH = 0xEB
CMD_SYNC_TIME = 0xEC
CMD_FACTORY_RESET_ALL = 0xEE
CMD_GET_FILE_LIST = 0xF1
CMD_READ_FILE_START = 0xF2
CMD_READ_FILE_DATA = 0xF3
CMD_READ_FILE_END = 0xF4

CMD_NAMES = {
    CMD_GET_CONFIG: "GET_CONFIG",
    CMD_RT_WAVE: "RT_WAVE",
    CMD_RT_PARAM: "RT_PARAM",
    CMD_GET_RT_DATA: "RT_DATA",
    CMD_SET_CONFIG: "SET_CONFIG/SET_VIBRATE",
    CMD_STOP_ECG: "STOP_ECG",
    CMD_GET_RT_AXIS: "RT_AXIS",
    CMD_ECHO: "ECHO",
    CMD_GET_INFO: "GET_INFO",
    CMD_RESET: "RESET",
    CMD_FACTORY_RESET: "FACTORY_RESET",
    CMD_BURN_FACTORY_INFO: "BURN_FACTORY_INFO",
    CMD_BURN_LOCK_FLASH: "BURN_LOCK_FLASH",
    CMD_SYNC_TIME: "SET_TIME",
    CMD_FACTORY_RESET_ALL: "FACTORY_RESET_ALL",
    CMD_GET_FILE_LIST: "READ_FILE_LIST",
    CMD_READ_FILE_START: "READ_FILE_START",
    CMD_READ_FILE_DATA: "READ_FILE_DATA",
    CMD_READ_FILE_END: "READ_FILE_END",
}

#: 回调式命令（App 只看 pkgType 判断成败，不解析 content）
ACK_COMMANDS = frozenset(
    {CMD_SET_CONFIG, CMD_STOP_ECG, CMD_RESET, CMD_FACTORY_RESET, CMD_BURN_LOCK_FLASH,
     CMD_SYNC_TIME, CMD_FACTORY_RESET_ALL}
)


class ProtocolError(ValueError):
    """响应内容不足以按已知布局解析。"""


# ---------------------------------------------------------------------------
# 响应数据模型
# ---------------------------------------------------------------------------
@dataclass
class LepuDevice:
    """GET_INFO (0xE1) 响应，≥38 字节；字段顺序见 ``data/LepuDevice.java:87-120``。"""

    hw_v: str                    # b[0] 硬件版本, Java (char) byte
    fw_v: str                    # b[4].b[3].b[2].b[1]
    btl_v: str                   # b[8].b[7].b[6].b[5]
    branch_code: str             # b[9:17] UTF-8（本库去掉尾部 NUL/空白）
    file_v: int                  # b[17]
    project_uid: bytes           # b[18:20]
    device_type: int             # b[20:22] u16 LE
    protocol_v: str              # f"{b[22]}.{b[23]}"
    cur_time: str                # "yyyy/m/d h:m:s"（年份 u16 LE）
    protocol_max_len: int        # b[31:33] u16 LE
    sn_len: int                  # b[37]，>18 截到 18
    sn: str                      # b[38:38+sn_len] UTF-8 后 trim
    sn_hex: str                  # 同上原始字节大写 hex（便于核对）
    raw: bytes = b""

    def as_dict(self) -> dict:
        return {
            "hw_v": self.hw_v,
            "fw_v": self.fw_v,
            "btl_v": self.btl_v,
            "branch_code": self.branch_code,
            "file_v": self.file_v,
            "project_uid": self.project_uid.hex().upper(),
            "device_type": self.device_type,
            "protocol_v": self.protocol_v,
            "cur_time": self.cur_time,
            "protocol_max_len": self.protocol_max_len,
            "sn_len": self.sn_len,
            "sn": self.sn,
            "sn_hex": self.sn_hex,
        }


@dataclass
class RtParam:
    """RT_PARAM / RT_DATA 前 20 字节；``Er1BleResponse$RtParam``。"""

    hr: int
    sys_flag: int
    r_flag: bool
    bad_signal: bool
    poor_signal: bool
    battery_state: int
    battery: int
    record_time: int
    record_time_valid: bool
    run_status: int
    cur_status: int
    last_status: int
    first_index: int
    raw: bytes = b""

    def as_dict(self) -> dict:
        return {
            "hr": self.hr,
            "sys_flag": self.sys_flag,
            "r_flag": self.r_flag,
            "bad_signal": self.bad_signal,
            "poor_signal": self.poor_signal,
            "battery_state": self.battery_state,
            "battery": self.battery,
            "record_time": self.record_time,
            "record_time_valid": self.record_time_valid,
            "run_status": self.run_status,
            "cur_status": self.cur_status,
            "last_status": self.last_status,
            "first_index": self.first_index,
        }


@dataclass
class RtWave:
    """RT_WAVE (0x01) 或 RT_DATA 的波形段；``Er1BleResponse$RtWave``。"""

    len_field: int
    wave: bytes
    wave_short: List[int]
    w_fs: List[float]
    raw: bytes = b""

    def to_mv(self) -> List[float]:
        return list(self.w_fs)

    def as_dict(self, with_samples: bool = False) -> dict:
        d = {
            "len": self.len_field,
            "wave_bytes": len(self.wave),
            "samples": len(self.wave_short),
            "mv_range": (
                [min(self.w_fs), max(self.w_fs)] if self.w_fs else []
            ),
        }
        if with_samples:
            d["wave_short"] = list(self.wave_short)
            d["w_fs"] = list(self.w_fs)
        return d


@dataclass
class RtData:
    """RT_DATA (0x03)：前 20B RtParam + 其余 RtWave；``Er1BleResponse$RtData``。"""

    param: RtParam
    wave: RtWave
    raw: bytes = b""

    def as_dict(self, with_samples: bool = False) -> dict:
        return {
            "param": self.param.as_dict(),
            "wave": self.wave.as_dict(with_samples=with_samples),
        }


@dataclass
class RtAxis:
    """RT_AXIS (0x09)；``Er1BleInterface.java:259-301`` 内联类。"""

    sampling_rate: int
    sampling_num: int
    axis_datas: List[int]
    raw: bytes = b""

    def as_dict(self, with_samples: bool = False) -> dict:
        d = {
            "sampling_rate": self.sampling_rate,
            "sampling_num": self.sampling_num,
            "axis_datas": list(self.axis_datas),
        }
        return d


@dataclass
class Er1Config:
    """12 字节配置；``data/Er1Config.java``。

    content 布局::

        b[0] bitfield: bit0 hrHighSwitch, bit1 batSwitch, bit2 waveSwitch,
                       bit3 axisSwitch, bit4 eventSwitch, bit5 hrLowSwitch
        b[1] hrHigh1   b[2] hrHigh2   b[3] hrLow(默认 30)   b[4..11] = 0
    """

    hr_high_switch: bool = False
    bat_switch: bool = False
    wave_switch: bool = False
    axis_switch: bool = False
    event_switch: bool = False
    hr_low_switch: bool = False
    hr_high1: int = 0
    hr_high2: int = 0
    hr_low: int = 30
    raw: bytes = b""

    def to_bytes(self) -> bytes:
        bits = 0
        if self.hr_high_switch:
            bits |= 1
        if self.bat_switch:
            bits |= 2
        if self.wave_switch:
            bits |= 4
        if self.axis_switch:
            bits |= 8
        if self.event_switch:
            bits |= 16
        if self.hr_low_switch:
            bits |= 32
        return bytes(
            [
                bits & 0xFF,
                self.hr_high1 & 0xFF,
                self.hr_high2 & 0xFF,
                self.hr_low & 0xFF,
            ]
        ) + bytes(8)

    @classmethod
    def from_bytes(cls, content: bytes) -> "Er1Config":
        content = bytes(content)
        if len(content) < 1:
            raise ProtocolError("Er1Config 至少需要 1 字节")
        b0 = u8(content[0])
        cfg = cls(
            hr_high_switch=bool(b0 & 1),
            bat_switch=bool(b0 & 2),
            wave_switch=bool(b0 & 4),
            axis_switch=bool(b0 & 8),
            event_switch=bool(b0 & 16),
            hr_low_switch=bool(b0 & 32),
            hr_high1=u8(content[1]) if len(content) > 1 else 0,
            hr_high2=u8(content[2]) if len(content) > 2 else 0,
            hr_low=u8(content[3]) if len(content) > 3 else 30,
            raw=content,
        )
        return cfg

    def as_dict(self) -> dict:
        return {
            "hr_high_switch": self.hr_high_switch,
            "bat_switch": self.bat_switch,
            "wave_switch": self.wave_switch,
            "axis_switch": self.axis_switch,
            "event_switch": self.event_switch,
            "hr_low_switch": self.hr_low_switch,
            "hr_high1": self.hr_high1,
            "hr_high2": self.hr_high2,
            "hr_low": self.hr_low,
            "content_hex": self.to_bytes().hex().upper(),
        }


@dataclass
class Er1FileList:
    """READ_FILE_LIST (0xF1) 响应；``Er1BleResponse$Er1FileList.java:51-61``。"""

    size: int
    names: List[str]
    raw_names: List[bytes]
    raw: bytes = b""

    def as_dict(self) -> dict:
        return {"size": self.size, "names": list(self.names)}


@dataclass
class Er1Event:
    tag_index: int
    tag_type: int
    raw: bytes = b""


@dataclass
class Er1EventFile:
    """``E*.dat`` 事件文件；``data/Er1EventFile.java``。

    b[0]=fileVersion, b[1]=fileType, b[8:10]=deviceModel(u16 LE)，
    之后每 16 字节一个 Event：tagIndex=u32 LE[0:4], tagType=u16 LE[4:6]。
    """

    file_version: int
    file_type: int
    device_model: int
    events: List[Er1Event]
    raw: bytes = b""

    def as_dict(self) -> dict:
        return {
            "file_version": self.file_version,
            "file_type": self.file_type,
            "device_model": self.device_model,
            "events": [
                {"tag_index": e.tag_index, "tag_type": e.tag_type} for e in self.events
            ],
        }


@dataclass
class Er1File:
    """文件下载累加器；``Er1BleResponse$Er1File``。

    下载流程（``Er1BleInterface.java:378-470``）：
    READ_FILE_START(0xF2) 响应 content=u32 LE 文件总大小 → 循环
    READ_FILE_DATA(0xF3, offset) 响应 content=本包数据 → 追加 → offset 增加
    → READ_FILE_END(0xF4)，pkgType==1 且 index==fileSize 才算完成。
    """

    model: int
    name: str
    size: int
    user_id: str = ""
    index: int = 0
    content: bytearray = field(default_factory=bytearray)

    def append(self, chunk: bytes) -> bool:
        """追加一段数据；返回是否已收全。"""
        chunk = bytes(chunk)
        if self.index + len(chunk) > self.size:
            raise ProtocolError(
                f"文件 {self.name}: 收包溢出 index={self.index} + {len(chunk)} > {self.size}"
            )
        self.content += chunk
        self.index += len(chunk)
        return self.complete

    @property
    def complete(self) -> bool:
        return self.index == self.size

    def as_dict(self) -> dict:
        return {
            "model": self.model,
            "name": self.name,
            "size": self.size,
            "index": self.index,
            "complete": self.complete,
        }


@dataclass
class Ack:
    """无 content 语义的命令响应（App 只看 pkgType）。"""

    cmd: int
    pkg_type: int
    ok: bool
    content: bytes = b""

    def as_dict(self) -> dict:
        return {
            "cmd": self.cmd,
            "cmd_name": CMD_NAMES.get(self.cmd, f"0x{self.cmd:02X}"),
            "pkg_type": self.pkg_type,
            "ok": self.ok,
        }


@dataclass
class ErrorResponse:
    """pkgType != 1 的响应：pkgType 即错误码。"""

    cmd: int
    error_code: int
    content: bytes = b""

    def as_dict(self) -> dict:
        return {
            "cmd": self.cmd,
            "cmd_name": CMD_NAMES.get(self.cmd, f"0x{self.cmd:02X}"),
            "error_code": self.error_code,
        }


@dataclass
class RawResponse:
    """未知 cmd 或未适配的响应，原样保留。"""

    cmd: int
    pkg_type: int
    content: bytes = b""

    def as_dict(self) -> dict:
        return {
            "cmd": self.cmd,
            "cmd_hex": f"0x{self.cmd:02X}",
            "pkg_type": self.pkg_type,
            "content_hex": self.content.hex().upper(),
        }


# ---------------------------------------------------------------------------
# 响应解析
# ---------------------------------------------------------------------------
def parse_device_info(content: bytes) -> LepuDevice:
    """解析 GET_INFO content（≥38 字节）。"""
    b = bytes(content)
    if len(b) < 38:
        raise ProtocolError(f"GET_INFO content 至少 38 字节，实际 {len(b)}")
    sn_len = u8(b[37])
    if sn_len > 18:
        sn_len = 18
    sn_raw = b[38 : 38 + sn_len]
    return LepuDevice(
        hw_v=java_char(b[0]),
        fw_v=f"{u8(b[4])}.{u8(b[3])}.{u8(b[2])}.{u8(b[1])}",
        btl_v=f"{u8(b[8])}.{u8(b[7])}.{u8(b[6])}.{u8(b[5])}",
        branch_code=read_cstring(b[9:17]),
        file_v=u8(b[17]),
        project_uid=b[18:20],
        device_type=u16le(b, 20),
        protocol_v=f"{u8(b[22])}.{u8(b[23])}",
        cur_time=(
            f"{u16le(b, 24)}/{u8(b[26])}/{u8(b[27])} "
            f"{u8(b[28])}:{u8(b[29])}:{u8(b[30])}"
        ),
        protocol_max_len=u16le(b, 31),
        sn_len=sn_len,
        sn=read_cstring(sn_raw),
        sn_hex=sn_raw.hex().upper(),
        raw=b,
    )


def parse_rt_param(content: bytes) -> RtParam:
    """解析 RtParam（20 字节）；``Er1BleResponse$RtParam.java:81-100``。

    注意 ``recordTime`` 只有在 b[8] bit1 置位时有效（Java 侧否则保持 0）。
    """
    b = bytes(content)
    if len(b) < 20:
        raise ProtocolError(f"RtParam 至少 20 字节，实际 {len(b)}")
    sys_flag = u8(b[2])
    run_status = u8(b[8])
    record_time_valid = bool(run_status & 2)
    return RtParam(
        hr=u16le(b, 0),
        sys_flag=sys_flag,
        r_flag=bool(sys_flag & 1),
        bad_signal=bool(sys_flag & 2),
        poor_signal=bool(sys_flag & 4),
        battery_state=(sys_flag & 192) >> 6,
        battery=u8(b[3]),
        record_time=u32le(b, 4) if record_time_valid else 0,
        record_time_valid=record_time_valid,
        run_status=run_status,
        cur_status=run_status & 15,
        last_status=(run_status & 240) >> 4,
        first_index=u32le(b, 9),
        raw=b,
    )


def parse_rt_wave(content: bytes) -> RtWave:
    """解析 RtWave；content[0:2]=点数(u16 LE)，content[2:]=int16 LE 样本。"""
    b = bytes(content)
    if len(b) < 2:
        raise ProtocolError(f"RtWave 至少 2 字节，实际 {len(b)}")
    declared = u16le(b, 0)
    wave = b[2:]
    n = len(wave) // 2
    # Java: if (len != wave.length/2) len = wave.length/2
    len_field = declared if declared == n else n
    shorts = [read_i16le(wave, 2 * i) for i in range(n)]
    return RtWave(
        len_field=len_field,
        wave=wave,
        wave_short=shorts,
        w_fs=[adc_to_mv(v) for v in shorts],
        raw=b,
    )


def parse_rt_data(content: bytes) -> RtData:
    """解析 RT_DATA：前 20B param + 其余 wave。"""
    b = bytes(content)
    if len(b) < 20:
        raise ProtocolError(f"RtData 至少 20 字节，实际 {len(b)}")
    return RtData(param=parse_rt_param(b[:20]), wave=parse_rt_wave(b[20:]), raw=b)


def parse_rt_axis(content: bytes) -> RtAxis:
    """解析 RT_AXIS；content[0]=采样率, content[17]=点数, content[18:]=int16 LE。"""
    b = bytes(content)
    if len(b) < 18:
        raise ProtocolError(f"RtAxis 至少 18 字节，实际 {len(b)}")
    rate = u8(b[0])
    num = u8(b[17])
    need = 18 + 2 * num
    if len(b) < need:
        raise ProtocolError(f"RtAxis 声明 {num} 点需要 {need} 字节，实际 {len(b)}")
    datas = []
    for i in range(num):
        v = u8(b[18 + 2 * i]) | (u8(b[19 + 2 * i]) << 8)
        datas.append(v - 0x10000 if v & 0x8000 else v)
    return RtAxis(sampling_rate=rate, sampling_num=num, axis_datas=datas, raw=b)


def parse_file_list(content: bytes) -> Er1FileList:
    """解析文件列表；content[0]=个数，之后 个数×16B UTF-8 文件名（补 0）。"""
    b = bytes(content)
    if len(b) < 1:
        raise ProtocolError("Er1FileList 至少 1 字节")
    size = u8(b[0])
    need = 1 + 16 * size
    if len(b) < need:
        raise ProtocolError(f"Er1FileList 声明 {size} 个文件需要 {need} 字节，实际 {len(b)}")
    raw_names: List[bytes] = []
    names: List[str] = []
    for i in range(size):
        chunk = b[1 + 16 * i : 1 + 16 * (i + 1)]
        raw_names.append(chunk)
        names.append(read_cstring(chunk))
    return Er1FileList(size=size, names=names, raw_names=raw_names, raw=b)


def parse_event_file(content: bytes) -> Er1EventFile:
    """解析 ``E*.dat`` 事件文件内容（不校验 magic/尾部）。"""
    b = bytes(content)
    if len(b) < 10:
        raise ProtocolError(f"Er1EventFile 至少 10 字节，实际 {len(b)}")
    events = []
    count = (len(b) - 10) // 16
    for i in range(count):
        chunk = b[10 + 16 * i : 10 + 16 * (i + 1)]
        events.append(
            Er1Event(
                tag_index=u32le(chunk, 0),
                tag_type=u16le(chunk, 4),
                raw=chunk,
            )
        )
    return Er1EventFile(
        file_version=u8(b[0]),
        file_type=u8(b[1]),
        device_model=u16le(b, 8),
        events=events,
        raw=b,
    )


def parse_ack(frame: Frame) -> Ack:
    return Ack(
        cmd=frame.cmd,
        pkg_type=frame.pkg_type,
        ok=frame.pkg_type == 1,
        content=frame.content,
    )


def parse_response(frame: Frame) -> Union[
    LepuDevice, RtParam, RtWave, RtData, RtAxis, Er1Config, Er1FileList,
    Ack, ErrorResponse, RawResponse,
]:
    """按 cmd 分发解析一条响应帧。

    * pkgType != 1 且是数据类命令 → :class:`ErrorResponse`（pkgType 即错误码）
    * 回调类命令 → :class:`Ack`
    * 数据类命令 → 对应的数据对象
    * 未知命令 → :class:`RawResponse`
    """
    frame = frame if isinstance(frame, Frame) else Frame(*frame)  # pragma: no cover
    cmd = frame.cmd
    if cmd in ACK_COMMANDS:
        return parse_ack(frame)
    if frame.pkg_type != 1:
        return ErrorResponse(cmd=cmd, error_code=frame.pkg_type, content=frame.content)
    if cmd == CMD_GET_CONFIG:
        return Er1Config.from_bytes(frame.content)
    if cmd == CMD_RT_WAVE:
        return parse_rt_wave(frame.content)
    if cmd == CMD_RT_PARAM:
        return parse_rt_param(frame.content)
    if cmd == CMD_GET_RT_DATA:
        return parse_rt_data(frame.content)
    if cmd == CMD_GET_RT_AXIS:
        return parse_rt_axis(frame.content)
    if cmd == CMD_GET_INFO:
        return parse_device_info(frame.content)
    if cmd == CMD_GET_FILE_LIST:
        return parse_file_list(frame.content)
    if cmd == CMD_ECHO:
        return RawResponse(cmd=cmd, pkg_type=frame.pkg_type, content=frame.content)
    return RawResponse(cmd=cmd, pkg_type=frame.pkg_type, content=frame.content)


# ---------------------------------------------------------------------------
# 命令构造
# ---------------------------------------------------------------------------
class Er1Protocol:
    """ER1 命令构造器（自动维护 pkgNo）。

    每个方法返回一条可直接写往 Write UUID 的完整帧 bytes。
    """

    def __init__(self, start_pkg_no: int = 0) -> None:
        self._enc = CommandEncoder(start_pkg_no)

    # -- 内部 -------------------------------------------------------------
    @property
    def pkg_no(self) -> int:
        """下一条帧将使用的 pkgNo。"""
        return self._enc.pkg_no

    def _build(self, cmd: int, content: bytes = b"") -> bytes:
        return self._enc.build(cmd, content, pkg_type=0)

    def raw(self, cmd: int, content: bytes = b"") -> bytes:
        """任意命令（用于源码未提供构造器的 cmd，如 0xE0/0xEA）。"""
        return self._build(cmd, content)

    # -- 0x00 / 0x03 / 0x04 / 0x05 / 0x09 --------------------------------
    def get_config(self) -> bytes:
        """i(): GET_CONFIG, 0x00, content 空。"""
        return self._build(CMD_GET_CONFIG)

    def get_rt_data(self, limit: int = 125) -> bytes:
        """h(): GET_RT_DATA, 0x03, content = 1 字节 125（每包点数上限）。"""
        return self._build(CMD_GET_RT_DATA, bytes([limit & 0xFF]))

    def set_config(self, config: Er1Config) -> bytes:
        """n(cfg): SET_CONFIG, 0x04, content = 12 字节 Er1Config。"""
        return self._build(CMD_SET_CONFIG, config.to_bytes())

    def set_config_bytes(self, content: bytes) -> bytes:
        """SET_CONFIG 的原始 content 版本（必须 12 字节）。"""
        content = bytes(content)
        if len(content) != 12:
            raise ValueError(f"SET_CONFIG content 必须 12 字节，实际 {len(content)}")
        return self._build(CMD_SET_CONFIG, content)

    def set_vibrate(self, enabled: bool, hr_high1: int = 0, hr_high2: int = 0) -> bytes:
        """p(sw,hi,lo): SET_VIBRATE, 0x04, content = 3 字节。"""
        return self._build(
            CMD_SET_CONFIG,
            bytes([1 if enabled else 0, hr_high1 & 0xFF, hr_high2 & 0xFF]),
        )

    def stop_ecg(self) -> bytes:
        """q(): STOP_ECG, 0x05。"""
        return self._build(CMD_STOP_ECG)

    def get_rt_axis(self) -> bytes:
        """g(): GET_RT_AXIS, 0x09。"""
        return self._build(CMD_GET_RT_AXIS)

    # -- 设备信息 / 控制 --------------------------------------------------
    def get_info(self) -> bytes:
        """f(): GET_INFO, 0xE1。"""
        return self._build(CMD_GET_INFO)

    def reset(self) -> bytes:
        """m(): RESET, 0xE2（软复位）。"""
        return self._build(CMD_RESET)

    def factory_reset(self) -> bytes:
        """c(): FACTORY_RESET, 0xE3。"""
        return self._build(CMD_FACTORY_RESET)

    def factory_reset_all(self) -> bytes:
        """d(): FACTORY_RESET_ALL, 0xEE。"""
        return self._build(CMD_FACTORY_RESET_ALL)

    def burn_lock_flash(self) -> bytes:
        """b(): BURN_LOCK_FLASH, 0xEB。"""
        return self._build(CMD_BURN_LOCK_FLASH)

    def echo(self, payload: bytes = b"") -> bytes:
        """ECHO, 0xE0（响应侧有分发，源码无请求构造器；未真机验证）。"""
        return self._build(CMD_ECHO, payload)

    def sync_time(self, when: Optional[datetime] = None) -> bytes:
        """o(): SET_TIME, 0xEC, content = TimeData 7 字节。

        ``TimeData.a()``: year u16 LE, month, day, hour, minute, second。
        """
        when = when or datetime.now()
        content = (
            pack_u16le(when.year)
            + bytes([when.month & 0xFF, when.day & 0xFF, when.hour & 0xFF,
                     when.minute & 0xFF, when.second & 0xFF])
        )
        return self._build(CMD_SYNC_TIME, content)

    # -- 文件 ---------------------------------------------------------------
    def get_file_list(self) -> bytes:
        """e(): GET_FILE_LIST, 0xF1。"""
        return self._build(CMD_GET_FILE_LIST)

    def read_file_start(self, name: Union[str, bytes], offset: int = 0) -> bytes:
        """l(name, offset): READ_FILE_START, 0xF2。

        content = 16 字节文件名（UTF-8，补 0，超长截断）+ 4 字节 offset(u32 LE)。
        """
        name_bytes = name.encode("utf-8") if isinstance(name, str) else bytes(name)
        content = name_bytes[:16].ljust(16, b"\x00") + pack_u32le(offset)
        return self._build(CMD_READ_FILE_START, content)

    def read_file_data(self, offset: int) -> bytes:
        """j(offset): READ_FILE_DATA, 0xF3, content = 4 字节 offset(u32 LE)。"""
        return self._build(CMD_READ_FILE_DATA, pack_u32le(offset))

    def read_file_end(self) -> bytes:
        """k(): READ_FILE_END, 0xF4。"""
        return self._build(CMD_READ_FILE_END)
