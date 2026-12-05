package com.er1.hrbridge

/**
 * RT_DATA (0x03) 的 content 解析，与 `er1lib/protocol.py::parse_rt_data` 一致：
 *
 * ```
 * offset 0..19   RtParam（20 字节）
 * offset 20..21  波形点数 (u16 LE)
 * offset 22..    int16 LE 样本（0x7FFF = 无效/间隙）
 * ```
 *
 * RtParam 布局（`Er1BleResponse$RtParam.java:81-100`）：
 * ```
 * b[0..1] hr (u16 LE)   b[2] sysFlag   b[3] battery   b[4..7] recordTime (u32 LE，仅 b[8]bit1 时有效)
 * b[8] runStatus(低4位 curStatus，高4位 lastStatus)   b[9..12] firstIndex (u32 LE)
 * sysFlag: bit0 rFlag, bit1 badSignal, bit2 poorSignal, bit6-7 batteryState
 * ```
 */
internal class RtParam(
    val hr: Int,
    val sysFlag: Int,
    val battery: Int,
    val recordTimeSec: Long,
    val recordTimeValid: Boolean,
    val runStatus: Int,
    val firstIndex: Long,
) {
    val rFlag: Boolean get() = (sysFlag and 1) != 0
    val badSignal: Boolean get() = (sysFlag and 2) != 0
    val poorSignal: Boolean get() = (sysFlag and 4) != 0
    val batteryState: Int get() = (sysFlag shr 6) and 3
    val curStatus: Int get() = runStatus and 0x0F
    val lastStatus: Int get() = (runStatus ushr 4) and 0x0F
}

internal class RtData(
    val param: RtParam,
    val samplesMv: DoubleArray,
    val declaredCount: Int,
    val contentBytes: Int,
)

internal object Er1Protocol {
    const val CMD_GET_RT_DATA = 0x03

    /** ADC → mV：`Er1DataController.a(byte,byte)`；0x7FFF 特判为 NaN（无效样本）。 */
    private const val ADC_SCALE_MV = 1806.3 / 732119.04
    private const val INT16_MAX = 32767

    /** GET_RT_DATA 请求体：1 字节 125（0x7D），表示"最多要 125 点"。 */
    fun getRtDataRequest(): ByteArray = byteArrayOf(0x7D)

    private fun u8(b: ByteArray, i: Int) = b[i].toInt() and 0xFF

    private fun u16le(b: ByteArray, i: Int) = u8(b, i) or (u8(b, i + 1) shl 8)

    private fun u32le(b: ByteArray, i: Int): Long =
        (u8(b, i).toLong()) or
            (u8(b, i + 1).toLong() shl 8) or
            (u8(b, i + 2).toLong() shl 16) or
            (u8(b, i + 3).toLong() shl 24)

    fun parseRtData(content: ByteArray): RtData? {
        if (content.size < 20) return null
        val sysFlag = u8(content, 2)
        val runStatus = u8(content, 8)
        val recordValid = (runStatus and 2) != 0
        val param = RtParam(
            hr = u16le(content, 0),
            sysFlag = sysFlag,
            battery = u8(content, 3),
            recordTimeSec = if (recordValid) u32le(content, 4) else 0L,
            recordTimeValid = recordValid,
            runStatus = runStatus,
            firstIndex = u32le(content, 9),
        )
        if (content.size < 22) {
            return RtData(param, DoubleArray(0), 0, content.size)
        }
        val declared = u16le(content, 20)
        val payload = content.size - 22
        val n = payload / 2
        val samples = DoubleArray(n)
        for (k in 0 until n) {
            val raw = u16le(content, 22 + 2 * k)
            val signed = if (raw and 0x8000 != 0) raw - 0x10000 else raw
            samples[k] = if (signed == INT16_MAX) Double.NaN else signed * ADC_SCALE_MV
        }
        // Java 侧：声明点数与实际不符时以实际为准
        return RtData(param, samples, if (declared == n) declared else n, content.size)
    }
}
