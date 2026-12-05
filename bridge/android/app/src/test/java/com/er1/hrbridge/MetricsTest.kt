package com.er1.hrbridge

import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File
import kotlin.math.abs
import kotlin.math.sqrt

/**
 * 不是断言型测试，而是**指标采集**：把 RR 精度 / 误检 / CPU 开销写到文件，
 * 供文档引用。断言只做"别退化到离谱"的下限检查。
 */
class MetricsTest {

    private data class Stats(
        val beats: Int,
        val meanRr: Double,
        val mae: Double,
        val worst: Double,
        val sdnn: Double,
        val rmssd: Double,
        val peaks: Int,
    )

    private fun measure(
        hrBpm: Double,
        seconds: Int,
        variability: Double = 0.0,
        noiseMv: Double = 0.01,
        chunk: Int = 25,
    ): Pair<Stats, Long> {
        val fs = 125
        val ecg = MockEcg(fs = fs, hrBpm = hrBpm, hrVariability = variability, noiseMv = noiseMv)
        val det = RPeakDetector(fs = fs.toDouble())
        val rrs = ArrayList<Double>()
        var nanos = 0L
        var produced = 0
        val total = fs * seconds
        while (produced < total) {
            val n = minOf(chunk, total - produced)
            val block = ecg.next(n)
            val t0 = System.nanoTime()
            val peaks = det.push(block)
            nanos += System.nanoTime() - t0
            for (p in peaks) p.rrMs?.let { rrs.add(it) }
            produced += n
        }
        val expectedRr = 60000.0 / hrBpm
        val mean = if (rrs.isEmpty()) 0.0 else rrs.average()
        val mae = if (rrs.isEmpty()) 0.0 else rrs.sumOf { abs(it - expectedRr) } / rrs.size
        val worst = if (rrs.isEmpty()) 0.0 else rrs.maxOf { abs(it - expectedRr) }
        val sdnn = if (rrs.size < 2) 0.0 else sqrt(rrs.sumOf { (it - mean) * (it - mean) } / (rrs.size - 1))
        var rmssd = 0.0
        if (rrs.size >= 2) {
            var acc = 0.0
            for (i in 1 until rrs.size) {
                val d = rrs[i] - rrs[i - 1]
                acc += d * d
            }
            rmssd = sqrt(acc / (rrs.size - 1))
        }
        return Stats(
            beats = rrs.size,
            meanRr = mean,
            mae = mae,
            worst = worst,
            sdnn = sdnn,
            rmssd = rmssd,
            peaks = det.peakCount,
        ) to (nanos / 1000) // µs
    }

    @Test
    fun collectMetrics() {
        val sb = StringBuilder()
        sb.appendLine("# Android 桥 · DSP 指标（JVM 单测实测，125 Hz 合成心电）")
        sb.appendLine()

        val cases = listOf(
            Triple("60 bpm 干净", 60.0, 0.0),
            Triple("60 bpm RSA 0.08", 60.0, 0.08),
            Triple("90 bpm 干净", 90.0, 0.0),
            Triple("120 bpm 干净", 120.0, 0.0),
            Triple("45 bpm 干净", 45.0, 0.0),
        )
        sb.appendLine("| 场景 | 拍数 | 平均 RR | MAE | 最大偏差 | SDNN | RMSSD |")
        sb.appendLine("|---|---|---|---|---|---|---|")
        for ((label, hr, vari) in cases) {
            val (s, _) = measure(hr, 30, vari)
            sb.appendLine(
                "| %-14s | %d | %.1f ms | %.2f ms | %.2f ms | %.1f ms | %.1f ms |".format(
                    label, s.beats, s.meanRr, s.mae, s.worst, s.sdnn, s.rmssd,
                )
            )
        }

        sb.appendLine()
        sb.appendLine("## 噪声鲁棒性（60 bpm，30 s）")
        sb.appendLine("| 噪声 σ (mV) | 拍数 | MAE | 最大偏差 |")
        sb.appendLine("|---|---|---|---|")
        for (noise in listOf(0.01, 0.05, 0.10, 0.20)) {
            val (s, _) = measure(60.0, 30, 0.0, noise)
            sb.appendLine("| %.2f | %d | %.2f ms | %.2f ms |".format(noise, s.beats, s.mae, s.worst))
        }

        sb.appendLine()
        sb.appendLine("## 纯噪声误检（60 s，σ=0.02 mV，无真实心搏）")
        val rnd = kotlin.random.Random(11)
        val det = RPeakDetector(fs = 125.0)
        repeat(300) {
            det.push(DoubleArray(25) { (rnd.nextDouble() - 0.5) * 0.04 })
        }
        sb.appendLine("- 误检峰数：${det.peakCount}（60 s 内）")
        sb.appendLine("- 检测器重置次数：${det.resets}")

        sb.appendLine()
        sb.appendLine("## CPU 开销（单块处理耗时）")
        val (_, us25) = measure(60.0, 60, 0.0, 0.01, chunk = 25)   // 200 ms 一块
        val (_, us128) = measure(60.0, 60, 0.0, 0.01, chunk = 128) // 1 s 一块（128 点）
        sb.appendLine("- 25 样本/块（200 ms 节奏，真实模式）：平均 %.2f ms/块".format(us25 / (60 * 125 / 25) / 1000.0))
        sb.appendLine("- 128 样本/块（1 s 节奏）：平均 %.2f ms/块".format(us128 / (60 * 125 / 128) / 1000.0))
        sb.appendLine("- 参考：Python 版实测 0.38 ms/秒块（见 rr-bridge.md）")

        sb.appendLine()
        sb.appendLine("## 0x2A37 报文示例")
        sb.appendLine("- 有 RR（1000 ms）：" + HrPacket.build(60, 1000.0).joinToString(" ") { "%02X".format(it) })
        sb.appendLine("- 无 RR 兜底：　　" + HrPacket.build(60, null).joinToString(" ") { "%02X".format(it) })

        val out = File("build/android-bridge-metrics.txt")
        out.parentFile?.mkdirs()
        out.writeText(sb.toString())
        println("metrics written to ${out.absolutePath}")

        // 下限保护：至少能测到 45–120 bpm 且误差可控
        assertTrue("MAE 不应超过 10 ms", measure(60.0, 20).first.mae < 10.0)
        assertTrue("低心率也应检出", measure(45.0, 30).first.beats >= 15)
        assertTrue("高心率也应检出", measure(120.0, 30).first.beats >= 40)
    }
}
