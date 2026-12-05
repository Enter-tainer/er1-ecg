package com.er1.hrbridge

import kotlin.math.floor
import kotlin.math.max
import kotlin.math.min
import kotlin.math.roundToInt

/** 一次检测到的 R 峰（`index` 为绝对亚采样样本序号）。 */
internal class RPeak(
    val index: Double,
    val rrMs: Double?,
    val hrBpm: Double?,
    val amp: Double,
    val quality: Double,
)

/**
 * 流式 R 峰检测器，与 Python 版 `bridge/rpeak.py::RPeakDetector` 同构。
 *
 * 设计要点：
 * * 内部保留最近 `bufferMs`（默认 6 s）原始样本，每来一块就在窗口上**重算**一遍；
 *   ER1 每 200 ms 给 25 个点（或每 1 s 给 128 点），重算代价可忽略，
 *   换来"零相位滤波无边缘伪影、流式与离线结果一致"。
 * * 只输出绝对位置 > 上一个已输出峰 + minRR 的峰 ⇒ 不会重复输出。
 * * 只输出末尾已有 `postContextMs` 上下文的峰 ⇒ 避免 QRS 还没结束就下结论，
 *   代价是每拍固定 +200 ms 延迟。
 * * [markGap]：断流/样本序号跳变时调用，清空状态，避免用错基准算 RR。
 */
internal class RPeakDetector(
    private val fs: Double = 125.0,
    private val minRrMs: Double = 300.0,
    private val maxRrMs: Double = 2000.0,
    private val integrationMs: Double = 120.0,
    private val postContextMs: Double = 200.0,
    private val preContextMs: Double = 600.0,
    private val bufferMs: Double = 6000.0,
    private val minWindowMs: Double = 400.0,
    private val noiseGateRatio: Double = 4.5,
) {
    private val postCtx = (postContextMs * fs / 1000.0).roundToInt()
    private val preCtx = (preContextMs * fs / 1000.0).roundToInt()
    private val bufferSamples = max(preCtx + postCtx, (bufferMs * fs / 1000.0).roundToInt())
    private val minWindow = max(8, (minWindowMs * fs / 1000.0).roundToInt())
    private val minDist = max(1, (minRrMs * fs / 1000.0).roundToInt())

    private var buf = DoubleArray(0)
    private var bufStart = 0L          // buf[0] 的绝对样本序号
    private var lastEmit: Double? = null
    private var spki: Double? = null

    /** 统计量（用于日志/UI 展示）。 */
    var resets = 0
        private set
    var gaps = 0
        private set
    var peakCount = 0
        private set
    var rejectedShort = 0
        private set
    var rejectedLong = 0
        private set
    var lastQuality = 0.0
        private set

    val nextAbsoluteIndex: Long get() = bufStart + buf.size

    fun reset() {
        buf = DoubleArray(0)
        bufStart = 0
        lastEmit = null
        spki = null
        resets++
    }

    fun markGap() {
        gaps++
        reset()
    }

    /** 喂一块样本（mV）；返回这一块新检测到的 R 峰。含 NaN 视为设备间隙，整块作废并重置。 */
    fun push(samples: DoubleArray): List<RPeak> {
        if (samples.isEmpty()) return emptyList()
        for (v in samples) {
            if (v.isNaN()) {
                reset()
                return emptyList()
            }
        }

        buf = buf + samples
        val absEnd = bufStart + buf.size
        val nowAbs = absEnd - 1

        val w0Abs = if (lastEmit == null) {
            bufStart
        } else {
            max(bufStart, floor(lastEmit!!).toLong() - preCtx)
        }
        val from = (w0Abs - bufStart).toInt().coerceIn(0, buf.size)
        val window = buf.copyOfRange(from, buf.size)
        if (window.size < minWindow) {
            trim()
            return emptyList()
        }

        val bp = Dsp.bandpassZeroPhase(window, fs)
        val env = Dsp.energyEnvelope(bp, fs, integrationMs)
        val raw = Dsp.findPeaksCore(bp, env, fs, minRrMs, noiseGateRatio = noiseGateRatio)
        if (raw.isNotEmpty() && spki == null) {
            val s = env.sortedArray()
            spki = Dsp.percentile(s, 92.0).takeIf { it > 0.0 }
        }

        val peaks = ArrayList<RPeak>(raw.size)
        for (p in raw) {
            val winIdx = p[0]
            val height = p[2]
            val absIdx = w0Abs.toDouble() + winIdx

            // 1) 必须晚于上一个已输出峰至少 minRR（生理下限，同时天然去重）
            val prev = lastEmit
            if (prev != null && absIdx < prev + minDist) continue
            // 2) 必须已有 postContext 的后续样本，否则等下一块再判
            if (absIdx > nowAbs - postCtx) continue

            var rr: Double? = null
            var hr: Double? = null
            if (prev != null) {
                rr = (absIdx - prev) / fs * 1000.0
                if (rr < minRrMs) {
                    rejectedShort++
                    continue
                }
                if (rr > maxRrMs) {
                    rejectedLong++
                    rr = null
                } else {
                    hr = Dsp.rrToHr(rr)
                }
            }

            val sp = spki
            val quality = if (sp != null && sp > 0.0) (height / sp).coerceIn(0.0, 1.0) else 0.0
            lastQuality = quality
            peaks.add(RPeak(absIdx, rr, hr, p[1], quality))
            lastEmit = absIdx
            peakCount++
        }

        trim()
        return peaks
    }

    private fun trim() {
        val absEnd = bufStart + buf.size
        var keepFrom = max(bufStart, absEnd - bufferSamples)
        val prev = lastEmit
        if (prev != null) {
            val ctxFrom = floor(prev).toLong() - preCtx
            keepFrom = max(bufStart, min(keepFrom, ctxFrom))
        }
        if (keepFrom <= bufStart) return
        val cut = (keepFrom - bufStart).toInt().coerceIn(0, buf.size)
        if (cut == 0) return
        buf = buf.copyOfRange(cut, buf.size)
        bufStart = keepFrom
    }
}
