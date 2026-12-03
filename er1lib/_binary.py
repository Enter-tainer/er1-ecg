"""小端/有符号整数与定长字符串的二进制读写助手（无第三方依赖）。

ER1 协议里所有多字节整数都是小端（见
``com/lepu/blepro/utils/ByteArrayKt.java:327-388`` 的 ``toUInt/toLong``：
``i |= (bytes[i] & 255) << (i * 8)``），Java 的 byte 是有符号的，这里把
"按 Java 语义取有符号字节 / 16 位值" 的辅助函数集中放一处。
"""

from __future__ import annotations

from typing import List, Optional

__all__ = [
    "u8",
    "s8",
    "s16",
    "u16le",
    "u32le",
    "pack_u16le",
    "pack_u32le",
    "read_u16le",
    "read_u32le",
    "read_i16le",
    "read_cstring",
    "java_char",
]


def u8(b: int) -> int:
    """无符号字节（Java ``b & 0xFF``）。"""
    return b & 0xFF


def s8(b: int) -> int:
    """有符号字节（Java ``(byte) b``）。"""
    b &= 0xFF
    return b - 0x100 if b & 0x80 else b


def s16(v: int) -> int:
    """有符号 16 位（Java ``(short) v``，即 -32768..32767）。"""
    v &= 0xFFFF
    return v - 0x10000 if v & 0x8000 else v


def u16le(b: bytes, offset: int = 0) -> int:
    return b[offset] | (b[offset + 1] << 8)


def u32le(b: bytes, offset: int = 0) -> int:
    return (
        b[offset]
        | (b[offset + 1] << 8)
        | (b[offset + 2] << 16)
        | (b[offset + 3] << 24)
    )


def pack_u16le(value: int) -> bytes:
    return (int(value) & 0xFFFF).to_bytes(2, "little")


def pack_u32le(value: int) -> bytes:
    return (int(value) & 0xFFFFFFFF).to_bytes(4, "little")


read_u16le = u16le
read_u32le = u32le


def read_i16le(b: bytes, offset: int = 0) -> int:
    """有符号 16 位小端（Java ``ByteUtils.k(b0,b1)`` 的语义）。"""
    return s16(b[offset] | (b[offset + 1] << 8))


def read_cstring(data: bytes, encoding: str = "utf-8", strip_nul: bool = True) -> str:
    """读定长字段里的字符串。

    Java 侧对 16 字节文件名用 ``new String(bytes, UTF_8)`` 然后 ``String.trim()``
    （``HexString.c()`` 实际就是 trim），``trim()`` 会去掉尾部 NUL/空白；
    这里默认做同样的尾部清理，另可通过 ``strip_nul=False`` 拿原始字符串。
    """
    text = bytes(data).decode(encoding, errors="replace")
    if strip_nul:
        # Java String.trim(): 去掉首尾所有 <= U+0020 的字符（含 NUL）
        text = text.strip("".join(chr(i) for i in range(0x21)))
    return text


def java_char(b: int) -> str:
    """Java ``(char) byte``：负字节按符号扩展到 16 位，例如 -1 -> '\uffff'。"""
    return chr(s8(b) & 0xFFFF)
