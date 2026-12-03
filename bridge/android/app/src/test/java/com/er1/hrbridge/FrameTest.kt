package com.er1.hrbridge

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * 帧协议单测：CRC8 校验向量、组帧/拆帧回环、粘包/断包、坏 CRC 丢弃。
 * 期望值来自 `er1lib/frame.py`（Python 参考实现，已在真机上验证过）。
 */
class FrameTest {

    @Test
    fun crc8CheckVector() {
        // CRC-8/ATM 标准校验向量：crc8("123456789") == 0xF4
        assertEquals(0xF4, Crc8.compute("123456789".toByteArray()))
    }

    @Test
    fun encodeMatchesReferenceLayout() {
        val enc = FrameEncoder()
        val frame = enc.encode(0x03, byteArrayOf(0x7D))
        // A5 03 FC 00 00 01 00 7D CRC
        assertEquals(9, frame.size)
        assertEquals(0xA5, frame[0].toInt() and 0xFF)
        assertEquals(0x03, frame[1].toInt() and 0xFF)
        assertEquals(0xFC, frame[2].toInt() and 0xFF) // ~0x03
        assertEquals(0x00, frame[3].toInt() and 0xFF) // 请求 pkgType
        assertEquals(0x00, frame[4].toInt() and 0xFF) // pkgNo 从 0 开始
        assertEquals(0x01, frame[5].toInt() and 0xFF)
        assertEquals(0x00, frame[6].toInt() and 0xFF)
        assertEquals(0x7D, frame[7].toInt() and 0xFF)
        assertEquals(
            Crc8.compute(frame, 0, 8),
            frame[8].toInt() and 0xFF,
        )
    }

    @Test
    fun pkgNoWrapsAt255() {
        val enc = FrameEncoder(254)
        enc.encode(0x03, byteArrayOf(0x7D))
        val f = enc.encode(0x03, byteArrayOf(0x7D))
        assertEquals(0, f[4].toInt() and 0xFF) // 255 → 0
    }

    @Test
    fun parseSingleFrame() {
        val enc = FrameEncoder()
        val raw = enc.encode(0x03, ByteArray(20) { it.toByte() })
        val parser = FrameParser()
        val frames = parser.feed(raw)
        assertEquals(1, frames.size)
        assertEquals(0x03, frames[0].cmd)
        assertEquals(20, frames[0].content.size)
        assertEquals(0, frames[0].pkgType)
    }

    @Test
    fun parseByteByByteReassembly() {
        // 模拟 MTU 247 下一个 RT_DATA 被拆成多条通知：逐字节喂也能拼出完整帧
        val enc = FrameEncoder()
        val content = ByteArray(278) { (it % 251).toByte() }
        val raw = enc.encode(0x03, content)
        val parser = FrameParser()
        var got = 0
        for (b in raw) {
            got += parser.feed(byteArrayOf(b)).size
        }
        assertEquals(1, got)
        assertEquals(1, parser.frames)
    }

    @Test
    fun parseTwoFramesInOneChunk() {
        val enc = FrameEncoder()
        val raw = enc.encode(0x03, byteArrayOf(1, 2)) + enc.encode(0xE1, ByteArray(0))
        val frames = FrameParser().feed(raw)
        assertEquals(2, frames.size)
        assertEquals(0x03, frames[0].cmd)
        assertEquals(0xE1, frames[1].cmd)
    }

    @Test
    fun corruptedCrcIsDropped() {
        val enc = FrameEncoder()
        val raw = enc.encode(0x03, byteArrayOf(0x7D))
        raw[raw.size - 1] = (raw[raw.size - 1].toInt() xor 0xFF).toByte()
        val parser = FrameParser()
        val frames = parser.feed(raw)
        assertTrue(frames.isEmpty())
        assertTrue(parser.badCrc >= 1)
    }

    @Test
    fun garbageBeforeFrameIsSkipped() {
        val enc = FrameEncoder()
        val raw = byteArrayOf(0x00, 0x11, 0x22) + enc.encode(0x03, byteArrayOf(0x7D))
        val frames = FrameParser().feed(raw)
        assertEquals(1, frames.size)
        assertEquals(0x03, frames[0].cmd)
    }
}
