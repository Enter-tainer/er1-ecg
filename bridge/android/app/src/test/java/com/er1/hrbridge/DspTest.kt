package com.er1.hrbridge

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Test
import kotlin.math.abs
import kotlin.random.Random

/**
 * DSP / R 峰检测单测：用合成心电验证"RR 精度"这条最关键的指标。
 *
 * 参考基线：Python 版在干净合成信号上 RR MAE ≈ 0.2 ms、0.1 mV 噪声下 ≈ 1 ms
 * （见 `设计记录（未公开）`）。这里放宽到 ±15 ms，只要求"移植没走偏"。
 */
class DspTest {

    /** 把合成心电按 200 ms 一块喂进检测器，返回所有 RR（ms）。 */
    private fun runDetector(
        hrBpm: Double,
        seconds: Int,
        variability: Double = 0.0,
        noiseMv: Double = 0.01,
    ): List<Double> {
        val fs = 125
        val ecg = MockEcg(fs = fs, hrBpm = hrBpm, hrVariability = variability, noiseMv = noiseMv)
        val det = RPeakDetector(fs = fs.toDouble())
        val rrs = ArrayList<Double>()
        val total = fs * seconds
        var produced = 0
        while (produced < total) {
            val n = minOf(25, total - produced) // 25 样本 = 200 ms
            for (p in det.push(ecg.next(n))) {
                if (p.rrMs != null) rrs.add(p.rrMs!!)
            }
            produced += n
        }
        return rrs
    }

    @Test
    fun detectsSixtyBpmToOneSecondRr() {
        val rrs = runDetector(hrBpm = 60.0, seconds = 12)
        assertTrue("应检出至少 8 拍，实际 ${rrs.size}", rrs.size >= 8)
        val mean = rrs.average()
        assertTrue("平均 RR 应 ≈1000 ms，实际 $mean", abs(mean - 1000.0) < 15.0)
        val worst = rrs.maxOf { abs(it - 1000.0) }
        assertTrue("单拍最大偏差应 <15 ms，实际 $worst", worst < 15.0)
    }

    @Test
    fun detectsNinetyBpmTo667Ms() {
        val rrs = runDetector(hrBpm = 90.0, seconds = 12)
        assertTrue("应检出至少 12 拍，实际 ${rrs.size}", rrs.size >= 12)
        val mean = rrs.average()
        assertTrue("平均 RR 应 ≈667 ms，实际 $mean", abs(mean - 666.7) < 12.0)
    }

    @Test
    fun hrvVariabilityIsVisible() {
        // 有 RSA 时 RR 应有可见的起伏（标准差 > 10 ms）
        val rrs = runDetector(hrBpm = 60.0, seconds = 20, variability = 0.08)
        assertTrue(rrs.size >= 12)
        val mean = rrs.average()
        val sd = kotlin.math.sqrt(rrs.sumOf { (it - mean) * (it - mean) } / (rrs.size - 1))
        assertTrue("RR 标准差应 >10 ms（体现 HRV），实际 $sd", sd > 10.0)
    }

    @Test
    fun pureNoiseProducesNoPeaks() {
        val rnd = Random(7)
        val det = RPeakDetector(fs = 125.0)
        var peaks = 0
        repeat(60) {
            val chunk = DoubleArray(25) { (rnd.nextDouble() - 0.5) * 0.02 }
            peaks += det.push(chunk).size
        }
        // 噪声里可能偶尔出现极少数"峰"，但不应该形成接近 1 Hz 的心率序列
        assertTrue("纯噪声不应稳定出峰，实际 $peaks", peaks < 5)
    }

    @Test
    fun nanSampleResetsDetector() {
        val det = RPeakDetector(fs = 125.0)
        val ecg = MockEcg(fs = 125, hrBpm = 60.0, hrVariability = 0.0)
        // 先喂 3 s 正常信号
        repeat(15) { det.push(ecg.next(25)) }
        assertTrue(det.peakCount > 0)
        val before = det.resets
        det.push(doubleArrayOf(1.0, Double.NaN, 2.0))
        assertEquals(before + 1, det.resets)
    }

    @Test
    fun bandpassRejectsBaselineDriftAndKeepsQrs() {
        val fs = 125.0
        val n = 1000
        // 0.2 Hz 基线漂移 + 15 Hz 分量
        val x = DoubleArray(n) { i ->
            val t = i / fs
            2.0 * kotlin.math.sin(2 * Math.PI * 0.2 * t) +
                1.0 * kotlin.math.sin(2 * Math.PI * 15.0 * t)
        }
        val y = Dsp.bandpassZeroPhase(x, fs)
        // 缓变分量应被压掉：取中间段均值接近 0
        val mid = y.copyOfRange(200, 800)
        val mean = mid.average()
        assertTrue("带通后基线漂移应被压制，均值 $mean", abs(mean) < 0.05)
    }

    @Test
    fun envelopeIsNonNegativeAndSized() {
        val env = Dsp.energyEnvelope(DoubleArray(100) { it.toDouble() }, 125.0, 120.0)
        assertEquals(100, env.size)
        assertTrue(env.all { it >= 0.0 })
    }

    @Test
    fun percentileMatchesLinearInterpolation() {
        val v = doubleArrayOf(1.0, 2.0, 3.0, 4.0)
        assertEquals(2.5, Dsp.percentile(v, 50.0), 1e-9)
        assertEquals(1.0, Dsp.percentile(v, 0.0), 1e-9)
        assertEquals(4.0, Dsp.percentile(v, 100.0), 1e-9)
    }

    // ------------------------------------------------------- 0x2A37 组包

    @Test
    fun hrPacketWithoutRrUsesFlags06() {
        val pkt = HrPacket.build(60, null)
        assertEquals(2, pkt.size)
        assertEquals(0x06, pkt[0].toInt() and 0xFF) // 接触已检测、无 RR
        assertEquals(60, pkt[1].toInt() and 0xFF)
    }

    @Test
    fun hrPacketWithRrUsesFlags16And1024Units() {
        val pkt = HrPacket.build(60, 1000.0)
        assertEquals(4, pkt.size)
        assertEquals(0x16, pkt[0].toInt() and 0xFF) // 0x06 | 0x10
        assertEquals(60, pkt[1].toInt() and 0xFF)
        val units = (pkt[2].toInt() and 0xFF) or ((pkt[3].toInt() and 0xFF) shl 8)
        assertEquals(1024, units) // 1000 ms × 1024/1000
        assertEquals(1000.0, HrPacket.rrUnitsToMs(units), 1e-6)
    }

    @Test
    fun hrPacketRoundTripParse() {
        val pkt = HrPacket.build(72, 833.0)
        val parsed = HrPacket.parse(pkt)
        assertEquals(0x16, parsed["flags"])
        assertEquals(72, parsed["hr"])
        assertEquals(3, parsed["contact"]) // bits1-2 = 0b11
        assertEquals(true, parsed["hasRR"])
        @Suppress("UNCHECKED_CAST")
        val rr = parsed["rr"] as List<Double>
        assertEquals(1, rr.size)
        assertEquals(833.0, rr[0], 1.0)
    }

    @Test
    fun hrIsClampedToByteRange() {
        val pkt = HrPacket.build(300, 500.0)
        assertEquals(255, pkt[1].toInt() and 0xFF)
        assertNotNull(pkt)
    }

    @Test
    fun rrUnitsClampedToUint16() {
        // 极长 RR 不应溢出成 0
        val units = HrPacket.rrMsToUnits(120_000.0)
        assertTrue(units in 1..0xFFFF)
        // 极短 RR 也不该是 0
        assertTrue(HrPacket.rrMsToUnits(0.001) >= 1)
    }

    @Test
    fun detectorStatsTrackPeaks() {
        val det = RPeakDetector(fs = 125.0)
        val ecg = MockEcg(fs = 125, hrBpm = 60.0, hrVariability = 0.0)
        repeat(50) { det.push(ecg.next(25)) } // 10 s
        assertTrue(det.peakCount >= 8)
        assertEquals(det.nextAbsoluteIndex, 50L * 25L)
        assertFalse(det.lastQuality.isNaN())
    }
}
