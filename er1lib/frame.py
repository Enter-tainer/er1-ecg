"""ER1 裸帧协议：CRC8 + 0xA5 帧组包/拆包/粘包缓冲 + pkgNo 自增。

协议依据（jadx 反编译源码）::

    com/lepu/blepro/ble/cmd/BleCRC.java          # CRC8 查表 (poly 0x07, init 0)
    com/lepu/blepro/ble/cmd/Er1BleCmd.java:15-21 # pkgNo 自增/回绕
    com/lepu/blepro/ble/cmd/Er1BleCmd.java       # 组帧: 0xA5, cmd, ~cmd, pkgType,
                                                 #        pkgNo, len(u16 LE), content, crc8
    com/lepu/blepro/ble/cmd/Er1BleResponse$Er1Response.java:58-68
                                                 # 拆帧: cmd=bytes[1], pkgType=bytes[3],
                                                 #        pkgNo=bytes[4], len=u16 LE bytes[5:7],
                                                 #        content=bytes[7:7+len]
    com/lepu/blepro/ble/Er1BleInterface.java:166-194
                                                 # hasResponse(): 逐字节找 0xA5 && b[i+1]==~b[i+2]

帧布局（请求/响应同一套）::

    offset  size  meaning
    0       1     固定 0xA5 (-91)
    1       1     cmd 命令字
    2       1     (~cmd) & 0xFF 校验字节
    3       1     pkgType: 请求=0, 响应 1=成功, 其它=错误码
    4       1     pkgNo: 请求侧自增, >=255 回绕到 0
    5       2     content 长度 (u16 小端)
    7       n     content
    7+n     1     CRC8, 覆盖 [0, 7+n) 全部字节 (即整帧去掉 CRC 字节)

CRC8 参数: poly=0x07, init=0x00, refin=False, refout=False, xorout=0x00
(即 CRC-8/ATM)。校验向量: ``crc8(b"123456789") == 0xF4``。
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import Iterable, List, Optional, Sequence

__all__ = [
    "MAGIC",
    "MIN_FRAME_LEN",
    "CRC8_POLY",
    "crc8",
    "CRC8_TABLE",
    "Frame",
    "FrameError",
    "FrameParser",
    "CommandEncoder",
    "encode",
    "parse_frame",
    "iter_frames",
]

MAGIC = 0xA5
HEADER_LEN = 7          # 0..6 (不含 content)
MIN_FRAME_LEN = 8       # 7 字节头 + 1 字节 CRC
MAX_CONTENT_LEN = 0xFFFF
CRC8_POLY = 0x07


# ---------------------------------------------------------------------------
# CRC8 / ATM
# ---------------------------------------------------------------------------
def crc8(data: bytes, crc: int = 0) -> int:
    """CRC-8/ATM: poly=0x07, init=0, refin/refout=False, xorout=0。

    与 ``BleCRC.a(byte[])`` 等价（Java 侧对除末字节外的数组求 CRC，本函数对传入
    的整个 bytes 求 CRC，调用方传 ``frame[:-1]`` 即一致）。
    """
    if not data:
        return crc & 0xFF
    for byte in bytes(data):
        crc ^= byte
        for _ in range(8):
            if crc & 0x80:
                crc = ((crc << 1) ^ CRC8_POLY) & 0xFF
            else:
                crc = (crc << 1) & 0xFF
    return crc


def _build_crc8_table() -> tuple:
    """生成与 BleCRC.f26028a 相同的 256 项查表。"""
    table = []
    for i in range(256):
        c = i
        for _ in range(8):
            c = ((c << 1) ^ CRC8_POLY) & 0xFF if c & 0x80 else (c << 1) & 0xFF
        table.append(c)
    return tuple(table)


CRC8_TABLE = _build_crc8_table()


# ---------------------------------------------------------------------------
# Frame
# ---------------------------------------------------------------------------
class FrameError(ValueError):
    """非法/损坏的 ER1 帧。"""

    def __init__(self, message: str, raw: bytes = b"", offset: Optional[int] = None):
        super().__init__(message)
        self.raw = raw
        self.offset = offset

    def __str__(self) -> str:  # pragma: no cover - 仅便于调试输出
        extra = f" raw={self.raw.hex().upper()}" if self.raw else ""
        off = f" offset={self.offset}" if self.offset is not None else ""
        return super().__str__() + off + extra


@dataclass(frozen=True)
class Frame:
    """一条完整的 ER1 帧（已通过长度 / 校验字节 / CRC 检查）。"""

    cmd: int
    pkg_type: int
    pkg_no: int
    content: bytes
    raw: bytes

    # -- 便捷属性 ---------------------------------------------------------
    @property
    def cmd_check(self) -> int:
        return (~self.cmd) & 0xFF

    @property
    def len_field(self) -> int:
        return len(self.content)

    @property
    def is_response(self) -> bool:
        return self.pkg_type != 0

    @property
    def is_success(self) -> bool:
        """响应 pkgType==1 表示成功；非 1 为错误码。"""
        return self.pkg_type == 1

    @property
    def hex(self) -> str:
        return self.raw.hex().upper()

    def to_dict(self) -> dict:
        d = {
            "cmd": self.cmd,
            "cmd_hex": f"0x{self.cmd:02X}",
            "pkg_type": self.pkg_type,
            "pkg_no": self.pkg_no,
            "len": len(self.content),
            "content_hex": self.content.hex().upper(),
            "raw_hex": self.hex,
        }
        return d

    def __repr__(self) -> str:  # pragma: no cover - 调试用
        return (
            f"Frame(cmd=0x{self.cmd:02X}, pkg_type={self.pkg_type}, "
            f"pkg_no={self.pkg_no}, len={len(self.content)})"
        )


def encode(cmd: int, content: bytes = b"", pkg_type: int = 0, pkg_no: int = 0) -> bytes:
    """组一条 0xA5 帧。

    :param cmd: 命令字 0..255
    :param content: 内容字节（0..65535 字节）
    :param pkg_type: 请求填 0；响应 1=成功，其它=错误码
    :param pkg_no: 包序号 0..254（Java 侧 255 被跳过）
    :raises ValueError: 参数越界
    """
    if not 0 <= int(cmd) <= 0xFF:
        raise ValueError(f"cmd 必须是 0..255, 得到 {cmd!r}")
    if not 0 <= int(pkg_type) <= 0xFF:
        raise ValueError(f"pkg_type 必须是 0..255, 得到 {pkg_type!r}")
    if not 0 <= int(pkg_no) <= 0xFF:
        raise ValueError(f"pkg_no 必须是 0..255, 得到 {pkg_no!r}")
    body = bytes([MAGIC, int(cmd), (~int(cmd)) & 0xFF, int(pkg_type), int(pkg_no)])
    payload = bytes(content)
    if len(payload) > MAX_CONTENT_LEN:
        raise ValueError(f"content 过长: {len(payload)} > {MAX_CONTENT_LEN}")
    body += len(payload).to_bytes(2, "little") + payload
    return body + bytes([crc8(body)])


def parse_frame(raw: bytes) -> Frame:
    """解析一条完整帧（不允许前后有多余字节）。

    :raises FrameError: 长度 / 0xA5 / ~cmd / len 字段 / CRC 任一不符
    """
    raw = bytes(raw)
    if len(raw) < MIN_FRAME_LEN:
        raise FrameError(f"帧长不足 {MIN_FRAME_LEN} 字节", raw)
    if raw[0] != MAGIC:
        raise FrameError(f"帧头不是 0xA5，而是 0x{raw[0]:02X}", raw)
    if (raw[1] ^ raw[2]) != 0xFF:
        raise FrameError(
            f"cmd/校验字节不匹配: cmd=0x{raw[1]:02X}, chk=0x{raw[2]:02X}", raw
        )
    length = raw[5] | (raw[6] << 8)
    expected_total = HEADER_LEN + 1 + length
    if len(raw) != expected_total:
        raise FrameError(f"帧长 {len(raw)} 与 len 字段不符（期望 {expected_total}）", raw)
    crc = raw[-1]
    calc = crc8(raw[:-1])
    if crc != calc:
        raise FrameError(f"CRC 错误: 收到 0x{crc:02X}, 计算 0x{calc:02X}", raw)
    return Frame(
        cmd=raw[1],
        pkg_type=raw[3],
        pkg_no=raw[4],
        content=raw[7:-1],
        raw=raw,
    )


def iter_frames(data: bytes) -> List[Frame]:
    """把一段完整数据按帧切开（要求首尾对齐，无粘包缓冲）。"""
    frames: List[Frame] = []
    pos = 0
    data = bytes(data)
    while pos < len(data):
        if data[pos] != MAGIC:
            raise FrameError(f"offset {pos}: 期望 0xA5, 得到 0x{data[pos]:02X}", data, pos)
        if len(data) - pos < 7:
            raise FrameError(f"offset {pos}: 剩余字节不足帧头", data, pos)
        length = data[pos + 5] | (data[pos + 6] << 8)
        total = HEADER_LEN + 1 + length
        if len(data) - pos < total:
            raise FrameError(f"offset {pos}: 数据不足一帧", data, pos)
        frames.append(parse_frame(data[pos : pos + total]))
        pos += total
    return frames


# ---------------------------------------------------------------------------
# 流式拆包 / 粘包缓冲
# ---------------------------------------------------------------------------
class FrameParser:
    """流式拆帧缓冲。

    用法::

        p = FrameParser()
        for chunk in notifications:
            for frame in p.feed(chunk):
                handle(frame)

    行为（比 App 的 ``Er1BleInterface.hasResponse()`` 更稳健，语义兼容）：

    * 支持一次喂入多帧（粘包）与一帧跨多次 notify（半包）；
    * 自动丢弃帧与帧之间的垃圾字节；
    * CRC 错误不会抛异常：跳过该候选帧、记入 ``errors``，从下一个字节重新同步；
    * 末尾不完整的帧保留在 ``pending`` 里，等待后续字节。
    """

    def __init__(self) -> None:
        self._buf = b""
        self.errors: List[FrameError] = []

    @property
    def pending(self) -> bytes:
        """尚未组成完整帧、等待后续数据的字节。"""
        return self._buf

    def reset(self) -> None:
        self._buf = b""
        self.errors.clear()

    def feed(self, data: Iterable[int] | bytes) -> List[Frame]:
        if data:
            self._buf += bytes(data)
        buf = self._buf
        frames: List[Frame] = []
        pos = 0
        n = len(buf)
        while True:
            idx = buf.find(b"\xa5", pos)
            if idx < 0:
                pos = n
                break
            pos = idx
            if n - pos < 7:
                break  # 帧头都还没收全
            if (buf[pos + 1] ^ buf[pos + 2]) != 0xFF:
                pos += 1  # 假帧头，继续找
                continue
            length = buf[pos + 5] | (buf[pos + 6] << 8)
            total = HEADER_LEN + 1 + length
            if n - pos < total:
                break  # 半包，等下一段
            raw = buf[pos : pos + total]
            if raw[-1] != crc8(raw[:-1]):
                self.errors.append(
                    FrameError(
                        f"CRC 错误(cmd=0x{raw[1]:02X}): 收到 0x{raw[-1]:02X}, "
                        f"计算 0x{crc8(raw[:-1]):02X}",
                        raw,
                    )
                )
                pos += 1  # 从下一字节重新同步，避免整段丢弃后漏掉后续好帧
                continue
            try:
                frames.append(parse_frame(raw))
                pos += total
            except FrameError as exc:  # 理论上不会到这里，兜底保持流可用
                self.errors.append(exc)
                pos += 1
        self._buf = buf[pos:]
        return frames


# ---------------------------------------------------------------------------
# pkgNo 自增器
# ---------------------------------------------------------------------------
class CommandEncoder:
    """维护 pkgNo 自增的拆帧/组帧器。

    对应 ``Er1BleCmd.f26507a`` 与 ``Er1BleCmd.a()``: 先使用当前值，再自增；
    自增到 255 时回绕为 0（255 本身不会被使用）。
    """

    def __init__(self, start: int = 0) -> None:
        if not 0 <= int(start) <= 0xFF:
            raise ValueError("start 必须是 0..255")
        self.pkg_no = int(start)

    def advance(self) -> int:
        """自增并回绕，返回自增后的值。"""
        self.pkg_no += 1
        if self.pkg_no >= 255:
            self.pkg_no = 0
        return self.pkg_no

    def build(self, cmd: int, content: bytes = b"", pkg_type: int = 0) -> bytes:
        """用当前 pkgNo 组帧，随后自增。"""
        raw = encode(cmd, content, pkg_type=pkg_type, pkg_no=self.pkg_no)
        self.advance()
        return raw

    def reset(self, start: int = 0) -> None:
        self.pkg_no = int(start)


def hexdump(data: bytes, limit: int = 64) -> str:  # pragma: no cover - 调试助手
    """短 hexdump，便于 CLI/日志输出。"""
    data = bytes(data)
    text = data[:limit].hex(" ").upper()
    if len(data) > limit:
        text += f" ... (+{len(data) - limit}B)"
    return text
