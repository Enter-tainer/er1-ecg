package com.er1.hrbridge

import kotlin.math.abs
import kotlin.math.max
import kotlin.math.min
import kotlin.math.roundToInt

/**
 * 信号处理基础，与 Python 版 `bridge/rpeak.py` 等价。
 *
 * 链路：5–25 Hz 零相位带通 → 微分平方 → 120 ms 滑动积分（QRS 能量包络）
 *       → 自适应阈值 → 局部极大 → 抛物线插值（亚采样峰位）。
 *
 * 之所以能在手机上跑：每块只处理一个 6 s 滑动窗（250–750 点），125 Hz 下
 * 单块耗时在毫秒级，远低于 200 ms 的数据到达周期。
 */
internal object Dsp {

    /** 二阶节（Direct Form I）。系数已按 scipy 的 butter(3, [5,25]/nyq) 预算好。 */
    internal class Biquad(
        private val b0: Double, private val b1: Double, private val b2: Double,
        private val a1: Double, private val a2: Double,
    ) {
        private var x1 = 0.0
        private var x2 = 0.0
        private var y1 = 0.0
        private var y2 = 0.0

        fun reset() {
            x1 = 0.0; x2 = 0.0; y1 = 0.0; y2 = 0.0
        }

        fun process(x: Double): Double {
            val y = b0 * x + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2
            x2 = x1; x1 = x
            y2 = y1; y1 = y
            return y
        }
    }

    internal class Sos(
        val b0: Double, val b1: Double, val b2: Double,
        val a1: Double, val a2: Double,
    ) {
        fun newBiquad() = Biquad(b0, b1, b2, a1, a2)
    }

    /** fs=125 Hz：scipy.signal.butter(3, [5, 25]/(fs/2), 'bandpass', output='sos')。 */
    private val SOS_125 = arrayOf(
        Sos(0.0578903754, 0.115780751, 0.0578903754, -1.07354379, 0.290526857),
        Sos(1.0, 0.0, -1.0, -0.527582093, 0.491708522),
        Sos(1.0, -2.0, 1.0, -1.76298849, 0.82631801),
    )

    /** fs=128 Hz：同一设计的另一套系数（采样率待定，见报告 §6.2）。 */
    private val SOS_128 = arrayOf(
        Sos(0.0546736348, 0.10934727, 0.0546736348, -1.09501407, 0.303346684),
        Sos(1.0, 0.0, -1.0, -0.569935675, 0.497020347),
        Sos(1.0, -2.0, 1.0, -1.76977236, 0.830336133),
    )

    private fun sosFor(fs: Double): Array<Sos> = if (abs(fs - 128.0) < 1e-6) SOS_128 else SOS_125

    /**
     * 零相位带通（前向 + 反向各滤一遍，等价 sosfiltfilt 的思路）。
     *
     * 与 scipy 的差别：不补边、不设初始条件，因此窗口两端各有约 3 阶的暂态。
     * 检测器每块都从 `lastEmit - 600 ms` 起重算窗口，两端暂态落在上下文余量里。
     */
    fun bandpassZeroPhase(x: DoubleArray, fs: Double): DoubleArray {
        val sos = sosFor(fs)
        val y = x.copyOf()
        val n = y.size
        if (n == 0) return y
        // 前向
        for (s in sos) {
            val bq = s.newBiquad()
            for (i in 0 until n) y[i] = bq.process(y[i])
        }
        // 反向（节的顺序也要反过来）
        for (si in sos.indices.reversed()) {
            val bq = sos[si].newBiquad()
            for (i in n - 1 downTo 0) y[i] = bq.process(y[i])
        }
        return y
    }

    /** QRS 能量包络：微分 → 平方 → 积分窗滑动平均（窗宽 = integrationMs，居中，长度不变）。 */
    fun energyEnvelope(bp: DoubleArray, fs: Double, integrationMs: Double): DoubleArray {
        val n = bp.size
        if (n == 0) return DoubleArray(0)
        val sq = DoubleArray(n)
        var prev = bp[0]
        for (i in 0 until n) {
            val d = bp[i] - prev
            prev = bp[i]
            sq[i] = d * d
        }
        val w = max(1, (integrationMs * fs / 1000.0).roundToInt())
        if (w <= 1 || n < w) return sq
        val half = (w - 1) / 2
        val out = DoubleArray(n)
        // 前缀和，O(n)
        val pre = DoubleArray(n + 1)
        for (i in 0 until n) pre[i + 1] = pre[i] + sq[i]
        for (i in 0 until n) {
            val lo = max(0, i - half)
            val hi = min(n, i + half + 1)
            out[i] = (pre[hi] - pre[lo]) / (hi - lo).toDouble()
        }
        return out
    }

    /** 升序数组的线性插值百分位（与 numpy.percentile 默认一致）。 */
    fun percentile(sorted: DoubleArray, p: Double): Double {
        val n = sorted.size
        if (n == 0) return 0.0
        if (n == 1) return sorted[0]
        val pos = (p / 100.0) * (n - 1)
        val lo = pos.toInt()
        if (lo >= n - 1) return sorted[n - 1]
        val frac = pos - lo
        return sorted[lo] * (1.0 - frac) + sorted[lo + 1] * frac
    }

    private fun median(v: DoubleArray): Double = percentile(v.sortedArray(), 50.0)

    /** Pan–Tompkins 阈值的统计化实现（无状态、可复现）。 */
    fun adaptiveThreshold(env: DoubleArray): Double {
        if (env.isEmpty()) return 0.0
        val sorted = env.sortedArray()
        val med = percentile(sorted, 50.0)
        val spki = percentile(sorted, 92.0)
        val thr = med + 0.25 * (spki - med)
        val floor = max(percentile(sorted, 99.0) * 0.02, 1e-12)
        return max(thr, floor)
    }

    /**
     * 峰/噪分离度是否够——不够就当作"没有可用周期性 QRS"，避免广播伪 RR。
     * 只看分布形状，与幅度尺度无关，所以 mV 和 ADC 原始值都适用。
     */
    fun signalUsable(env: DoubleArray, noiseGateRatio: Double = 4.5): Boolean {
        if (env.size < 16) return false
        val sorted = env.sortedArray()
        val med = percentile(sorted, 50.0)
        val p99 = percentile(sorted, 99.0)
        if (med <= 0.0) return p99 > 0.0
        return (p99 / med) >= noiseGateRatio
    }

    private fun parabolicOffset(y0: Double, y1: Double, y2: Double): Double {
        val den = y0 - 2.0 * y1 + y2
        if (abs(den) < 1e-12) return 0.0
        val off = 0.5 * (y0 - y2) / den
        if (!off.isFinite()) return 0.0
        return max(-0.5, min(0.5, off))
    }

    /**
     * 包络局部极大 + 最小间距去重（等价 scipy.find_peaks(env, distance=minDist)，重复时留高的）。
     */
    fun findPeaksEnvelope(env: DoubleArray, minDist: Int): IntArray {
        val n = env.size
        if (n < 3) return IntArray(0)
        val cand = ArrayList<Int>()
        for (i in 1 until n - 1) {
            if (env[i] > env[i - 1] && env[i] >= env[i + 1]) cand.add(i)
        }
        if (cand.isEmpty()) return IntArray(0)
        // 按高度降序贪心接受，保证任意两个接受点间距 >= minDist
        cand.sortByDescending { env[it] }
        val accepted = ArrayList<Int>()
        for (c in cand) {
            var ok = true
            for (a in accepted) {
                if (abs(a - c) < minDist) { ok = false; break }
            }
            if (ok) accepted.add(c)
        }
        accepted.sort()
        return accepted.toIntArray()
    }

    /**
     * 在一个窗口里找 R 峰，返回 (亚采样位置, 带通幅度, 包络峰高) 按位置升序。
     */
    fun findPeaksCore(
        bp: DoubleArray,
        env: DoubleArray,
        fs: Double,
        minRrMs: Double,
        searchMs: Double = 100.0,
        noiseGateRatio: Double = 4.5,
    ): List<DoubleArray> {
        if (bp.size < 8 || env.size < 8) return emptyList()
        if (!signalUsable(env, noiseGateRatio)) return emptyList()
        val minDist = max(1, (minRrMs * fs / 1000.0).roundToInt())
        val thr = adaptiveThreshold(env)
        val cand = findPeaksEnvelope(env, minDist)
        if (cand.isEmpty()) return emptyList()
        val half = max(1, (searchMs * fs / 1000.0).roundToInt())
        val out = ArrayList<DoubleArray>(cand.size)
        for (c in cand) {
            if (env[c] <= thr) continue
            val lo = max(0, c - half)
            val hi = min(bp.size, c + half + 1)
            if (hi <= lo) continue
            var bestI = lo
            for (i in lo until hi) if (bp[i] > bp[bestI]) bestI = i
            var off = 0.0
            if (bestI in 1 until bp.size - 1) {
                off = parabolicOffset(bp[bestI - 1], bp[bestI], bp[bestI + 1])
            }
            out.add(doubleArrayOf(bestI + off, bp[bestI], env[c]))
        }
        out.sortBy { it[0] }
        return out
    }

    fun rrToHr(rrMs: Double): Double = if (rrMs <= 0.0) 0.0 else 60000.0 / rrMs
}
