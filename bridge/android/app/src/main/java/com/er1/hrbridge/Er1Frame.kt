package com.er1.hrbridge

/**
 * ER1 私有裸帧：`A5 | cmd | ~cmd | pkgType | pkgNo | len(u16 LE) | content | CRC8`。
 *
 * 依据（jadx 反编译源码，与 `er1lib/frame.py` 一致）：
 * * `com/lepu/blepro/ble/cmd/BleCRC.java` —— CRC-8/ATM（poly 0x07, init 0）
 * * `Er1BleCmd.java` —— 组帧 + pkgNo 自增（>=255 回绕 0）
 * * `Er1BleResponse$Er1Response.java:58-68` —— 拆帧
 *
 * 校验向量：`crc8("123456789") == 0xF4`。
 */
internal object Crc8 {
    private const val POLY = 0x07

    private val TABLE = IntArray(256) { i ->
        var c = i
        repeat(8) {
            c = if (c and 0x80 != 0) ((c shl 1) xor POLY) and 0xFF else (c shl 1) and 0xFF
        }
        c
    }

    fun compute(data: ByteArray, from: Int = 0, to: Int = data.size): Int {
        var crc = 0
        for (i in from until to) {
            crc = TABLE[(crc xor (data[i].toInt() and 0xFF)) and 0xFF]
        }
        return crc
    }
}

internal class Er1Frame(
    val cmd: Int,
    val pkgType: Int,
    val pkgNo: Int,
    val content: ByteArray,
)

/** 请求侧组帧，pkgNo 自增（255 回绕 0，与 App 的 `Er1BleCmd.a()` 一致）。 */
internal class FrameEncoder(private var pkgNo: Int = 0) {
    fun encode(cmd: Int, content: ByteArray = ByteArray(0)): ByteArray {
        val len = content.size
        val out = ByteArray(7 + len + 1)
        out[0] = 0xA5.toByte()
        out[1] = cmd.toByte()
        out[2] = (cmd.inv() and 0xFF).toByte()
        out[3] = 0 // 请求 pkgType 恒为 0
        out[4] = pkgNo.toByte()
        out[5] = (len and 0xFF).toByte()
        out[6] = ((len shr 8) and 0xFF).toByte()
        if (len > 0) System.arraycopy(content, 0, out, 7, len)
        out[7 + len] = Crc8.compute(out, 0, 7 + len).toByte()
        pkgNo++
        if (pkgNo >= 255) pkgNo = 0
        return out
    }
}

/**
 * 流式拆帧器：BLE 通知是分片的（MTU 247 时一个 128 样本的 RT_DATA 会被拆成多条通知），
 * 这里做粘包/断包缓冲，只有 CRC 校验通过才吐帧。
 */
internal class FrameParser(private val maxBuffer: Int = 64 * 1024) {
    private var buf = ByteArray(0)

    var badCrc = 0
        private set
    var frames = 0
        private set

    fun reset() {
        buf = ByteArray(0)
    }

    fun feed(chunk: ByteArray): List<Er1Frame> {
        buf = if (buf.isEmpty()) chunk.copyOf() else buf + chunk
        if (buf.size > maxBuffer) {
            // 异常膨胀：只保留尾部，重新找同步
            buf = buf.copyOfRange(buf.size - 4096, buf.size)
        }
        val out = ArrayList<Er1Frame>(4)
        var i = 0
        while (i + 3 <= buf.size) {
            // 同步：0xA5 且 cmd ^ ~cmd == 0xFF
            if ((buf[i].toInt() and 0xFF) != 0xA5 ||
                (((buf[i + 1].toInt() and 0xFF) xor (buf[i + 2].toInt() and 0xFF)) != 0xFF)
            ) {
                i++
                continue
            }
            if (i + 7 > buf.size) break
            val len = (buf[i + 5].toInt() and 0xFF) or ((buf[i + 6].toInt() and 0xFF) shl 8)
            val total = 7 + len + 1
            if (i + total > buf.size) break
            if (Crc8.compute(buf, i, i + 7 + len) != (buf[i + 7 + len].toInt() and 0xFF)) {
                badCrc++
                i++
                continue
            }
            out.add(
                Er1Frame(
                    cmd = buf[i + 1].toInt() and 0xFF,
                    pkgType = buf[i + 3].toInt() and 0xFF,
                    pkgNo = buf[i + 4].toInt() and 0xFF,
                    content = buf.copyOfRange(i + 7, i + 7 + len),
                )
            )
            frames++
            i += total
        }
        buf = if (i >= buf.size) ByteArray(0) else buf.copyOfRange(i, buf.size)
        return out
    }
}
