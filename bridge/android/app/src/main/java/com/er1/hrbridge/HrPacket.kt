package com.er1.hrbridge

import kotlin.math.abs
import kotlin.math.roundToInt

/**
 * 标准心率测量 `0x2A37` 的组包（Bluetooth SIG GATT Specification Supplement）。
 *
 * ```
 * flags bit0    : HR 宽度（0=uint8, 1=uint16）
 * flags bit1-2  : 传感器接触状态（0b11 = 支持且已接触）
 * flags bit3    : 是否带能量消耗（本实现不带）
 * flags bit4    : 是否带 RR 间期（1 → 之后是 2 字节×n，单位 1/1024 秒）
 * flags bit5    : 预留
 * ```
 *
 * ER1 原生只发 `flags=0x06`（bit4=0，无 RR）。桥接的价值就是补上 bit4：
 * `0x16 = 0b0001_0110` = 接触已检测 + 带 RR + 8 位 HR。
 */
internal object HrPacket {
    const val FLAG_CONTACT_DETECTED = 0x06
    const val FLAG_CONTACT_SUPPORTED = 0x04
    const val FLAG_RR = 0x10
    private const val RR_UNITS_PER_MS = 1024.0 / 1000.0

    /** RR(ms) → 1/1024 s 单位，clamp 到 uint16 可表示范围。 */
    fun rrMsToUnits(rrMs: Double): Int {
        val v = (rrMs * RR_UNITS_PER_MS).roundToInt()
        return v.coerceIn(1, 0xFFFF)
    }

    fun rrUnitsToMs(units: Int): Double = units / RR_UNITS_PER_MS

    /**
     * @param hrBpm 心率（会 clamp 到 1..255）
     * @param rrMs 有 RR 就发带 RR 的包；null 则只发心率（flags=0x06）
     */
    fun build(hrBpm: Int, rrMs: Double?): ByteArray {
        val hr = hrBpm.coerceIn(1, 255)
        return if (rrMs == null || rrMs <= 0.0) {
            byteArrayOf(
                FLAG_CONTACT_DETECTED.toByte(),
                hr.toByte(),
            )
        } else {
            val units = rrMsToUnits(rrMs)
            byteArrayOf(
                (FLAG_CONTACT_DETECTED or FLAG_RR).toByte(),
                hr.toByte(),
                (units and 0xFF).toByte(),
                ((units shr 8) and 0xFF).toByte(),
            )
        }
    }

    /** 解析一条 0x2A37（验收/自测用）。 */
    fun parse(data: ByteArray): Map<String, Any> {
        require(data.size >= 2) { "0x2A37 至少 2 字节" }
        val flags = data[0].toInt() and 0xFF
        var off = 1
        val hr: Int
        if (flags and 0x01 != 0) {
            hr = (data[off].toInt() and 0xFF) or ((data[off + 1].toInt() and 0xFF) shl 8)
            off += 2
        } else {
            hr = data[off].toInt() and 0xFF
            off += 1
        }
        if (flags and 0x08 != 0) off += 2 // 能量消耗
        val rr = ArrayList<Double>()
        if (flags and 0x10 != 0) {
            while (off + 1 < data.size) {
                val u = (data[off].toInt() and 0xFF) or ((data[off + 1].toInt() and 0xFF) shl 8)
                rr.add(rrUnitsToMs(u))
                off += 2
            }
        }
        return mapOf(
            "flags" to flags,
            "hr" to hr,
            "contact" to ((flags shr 1) and 0x03),
            "hasRR" to (flags and 0x10 != 0),
            "rr" to rr,
        )
    }

    /** 该包是否与上一条等价（用于去重/统计）。 */
    fun sameAs(a: ByteArray, b: ByteArray): Boolean =
        a.size == b.size && a.indices.all { abs(a[it].toInt() - b[it].toInt()) == 0 }
}
