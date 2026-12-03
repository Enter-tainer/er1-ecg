package com.er1.hrbridge

import kotlin.math.PI
import kotlin.math.exp
import kotlin.math.sin
import kotlin.random.Random

/**
 * 合成心电（演示模式 / 单测用）：不接 ER1 也能验证"广播 → 客户端收 RR"整条链路。
 *
 * 波形 = P + QRS + T 三个高斯分量之和，R 峰约 1 mV；可加呼吸性窦性心律不齐（RSA），
 * 让 RR 不是恒定的 1000 ms，便于观察 HRV 指标是否随信号变化。
 */
internal class MockEcg(
    private val fs: Int = 125,
    private val hrBpm: Double = 60.0,
    /** RSA 幅度（0.05 ≈ HR 在 ±5% 内缓慢起伏）。 */
    private val hrVariability: Double = 0.05,
    /** 噪声标准差（mV）。 */
    private val noiseMv: Double = 0.01,
    seed: Int = 42,
) {
    private val rnd = Random(seed)
    private var tSec = 0.0
    private var phaseSec = 0.0 // 当前心动周期内已过时间

    private fun currentHr(): Double =
        hrBpm * (1.0 + hrVariability * sin(2.0 * PI * 0.25 * tSec))

    private fun gauss(x: Double, mu: Double, sigma: Double): Double {
        val d = x - mu
        return exp(-(d * d) / (2.0 * sigma * sigma))
    }

    private fun shape(p: Double): Double {
        var v = 0.0
        v += 0.12 * gauss(p, 0.060, 0.020)   // P
        v += -0.15 * gauss(p, 0.180, 0.008)  // Q
        v += 1.00 * gauss(p, 0.200, 0.010)   // R
        v += -0.25 * gauss(p, 0.225, 0.010)  // S
        v += 0.25 * gauss(p, 0.420, 0.050)   // T
        return v
    }

    /** 生成接下来 `count` 个样本（mV）。 */
    fun next(count: Int): DoubleArray {
        val out = DoubleArray(count)
        val dt = 1.0 / fs
        for (i in 0 until count) {
            out[i] = shape(phaseSec) + (rnd.nextDouble() - 0.5) * 2.0 * noiseMv
            phaseSec += dt
            tSec += dt
            val period = 60.0 / currentHr()
            if (phaseSec >= period) phaseSec -= period
        }
        return out
    }
}
