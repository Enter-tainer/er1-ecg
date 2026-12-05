/**
 * dsp.js — ER1 心电波形信号处理（纯 ESM、零依赖、浏览器 / Node 双用）
 *
 * 对外契约（webble/CONTRACT.md §3）：
 *   filterSignal(samples, fs = 125, { smooth, notch50, baseline }) -> Float32Array
 *   detectRPeaks(samples, fs = 125) -> { peaks: Int32Array, hr: number, rrMs: number[] }
 *   envelopeDecimate(samples, buckets = 2000) -> { min: Float32Array, max: Float32Array }
 *
 * 设计要点：
 *   - 全部 O(n)、原地处理，除输出外只分配 **常数级** 小缓冲（滑动窗的环形队列），
 *     所以 10,800,000 点（24h / 125Hz）也不会 OOM 或卡死。
 *   - 滤波链：0.5Hz 二阶高通（去基线漂移）→ 50Hz 陷波（二阶 IIR biquad）→ 30ms 移动平均（平滑）。
 *   - 每个 IIR 段都做「预热」（把首样本先灌进状态 2s），避免记录开头出现直流阶跃暂态。
 *   - 所有输入先做清洗：NaN / ±Infinity 用前一个有效值替换；空数组、单点、全 0、±32768 全部安全。
 *   - 阈值全部是**相对幅度**，所以输入是 raw ADC 还是 mV 都能用。
 */

/** 与 er1core.js 的 MV_PER_LSB 完全一致（这里独立声明，避免 dsp 依赖协议层） */
export const MV_PER_LSB = 1806.3 / 732119.04; // ≈ 0.00246717 mV / LSB

/** 记录模式滤波的上限：超过这么多可见样本就跳过滤波（保证单帧 < 50ms） */
export const FILTER_MAX_SAMPLES = 250000;

/** 二阶 IIR 需要的最小预热样本数（按 2 秒算） */
function warmCount(fs, n) {
  return Math.min(n, Math.max(8, Math.round(fs * 2)));
}

/* ------------------------------------------------------------------ 基础工具 */

/** ER1 无效点哨兵（App: NULL_VALUE = Short.MAX_VALUE = 0x7FFF） */
export const INT16_NULL = 32767;

/**
 * 把一段里的无效点（NaN/±Infinity/±32768 哨兵）用**线性插值**填平：
 * 段首尾用最近有效值外推，整段无效则填 0。原地操作，O(n)。
 */
function fillInvalid(buf) {
  const n = buf.length;
  if (!n) return;
  let first = -1;
  for (let i = 0; i < n; i++) {
    if (buf[i] === buf[i]) {
      first = i;
      break;
    }
  }
  if (first < 0) {
    buf.fill(0);
    return;
  }
  for (let i = 0; i < first; i++) buf[i] = buf[first];
  let prev = first;
  let i = first + 1;
  while (i < n) {
    if (buf[i] === buf[i]) {
      prev = i;
      i++;
      continue;
    }
    let j = i;
    while (j < n && !(buf[j] === buf[j])) j++;
    const v0 = buf[prev];
    const v1 = j < n ? buf[j] : v0;
    const span = j - prev;
    for (let k = 1; k < span; k++) buf[prev + k] = v0 + ((v1 - v0) * k) / span;
    prev = j < n ? j : prev;
    i = j + 1;
  }
}

/**
 * 安全拷贝成 Float32Array：
 *  - NaN / ±Infinity / **±32768（0x7FFF 无效哨兵）** → 先标记为 NaN，再按前后有效值**线性插值**；
 *  - 全部无效时填 0。
 * @param {ArrayLike<number>} samples
 * @returns {Float32Array}
 */
export function toFloat32(samples) {
  const n = samples && Number.isFinite(samples.length) ? samples.length | 0 : 0;
  const out = new Float32Array(n > 0 ? n : 0);
  for (let i = 0; i < out.length; i++) {
    const v = samples[i];
    if (v === v && v !== Infinity && v !== -Infinity && v !== INT16_NULL && v !== -32768) out[i] = v;
    else out[i] = NaN; // 无效点占位，稍后插值
  }
  fillInvalid(out);
  return out;
}

/** RBJ Audio-EQ-Cookbook biquad 系数（已按 a0 归一化） */
function biquadCoefs(type, fs, f0, q) {
  const fc = Math.min(Math.max(f0, 1e-6), fs * 0.49);
  const w0 = (2 * Math.PI * fc) / fs;
  const cw = Math.cos(w0);
  const sw = Math.sin(w0);
  const qq = q > 0 ? q : Math.SQRT1_2;
  const alpha = sw / (2 * qq);
  const a0 = 1 + alpha;
  let b0, b1, b2;
  if (type === 'lp') {
    b0 = (1 - cw) / 2;
    b1 = 1 - cw;
    b2 = b0;
  } else if (type === 'hp') {
    b0 = (1 + cw) / 2;
    b1 = -(1 + cw);
    b2 = b0;
  } else {
    // notch（带阻）
    b0 = 1;
    b1 = -2 * cw;
    b2 = 1;
  }
  return {
    b0: b0 / a0,
    b1: b1 / a0,
    b2: b2 / a0,
    a1: (-2 * cw) / a0,
    a2: (1 - alpha) / a0,
  };
}

/** 直接 II 型转置 biquad，原地处理；warm 个首样本先灌进状态做预热 */
function applyBiquad(buf, co, warm) {
  const { b0, b1, b2, a1, a2 } = co;
  let z1 = 0;
  let z2 = 0;
  const n = buf.length;
  if (!n) return;
  const wv = buf[0];
  for (let i = 0; i < warm; i++) {
    const y = b0 * wv + z1;
    z1 = b1 * wv - a1 * y + z2;
    z2 = b2 * wv - a2 * y;
  }
  for (let i = 0; i < n; i++) {
    const x = buf[i];
    const y = b0 * x + z1;
    z1 = b1 * x - a1 * y + z2;
    z2 = b2 * x - a2 * y;
    buf[i] = y;
  }
}

/** 原地移动平均（环形队列，窗口边界用 i+1 归一化，开头不会出现假斜坡） */
function movingAverageInPlace(buf, win) {
  const n = buf.length;
  if (!(win > 1) || n < 2) return;
  const ring = new Float32Array(win);
  let sum = 0;
  let idx = 0;
  for (let i = 0; i < n; i++) {
    const v = buf[i];
    sum += v - ring[idx];
    ring[idx] = v;
    idx++;
    if (idx === win) idx = 0;
    buf[i] = sum / (i < win ? i + 1 : win);
  }
}

/** 滤波链是否启用（内核公共逻辑，filterSignal / 渲染层都用它判断） */
function normalizeFilterOpts(o) {
  const src = o || {};
  return {
    smooth: src.smooth !== false,
    notch50: src.notch50 !== false,
    baseline: src.baseline !== false,
  };
}

/* ------------------------------------------------------------------ filterSignal */

/**
 * 显示用滤波：去基线漂移 + 50Hz 陷波 + 轻度平滑。
 * @param {ArrayLike<number>} samples
 * @param {number} [fs=125] 采样率（Hz）
 * @param {{smooth?:boolean, notch50?:boolean, baseline?:boolean}} [options]
 * @returns {Float32Array} 新数组，长度与输入相同
 */
export function filterSignal(samples, fs = 125, options) {
  const o = normalizeFilterOpts(options);
  const out = toFloat32(samples);
  const n = out.length;
  if (!n) return out;
  const fsv = Number.isFinite(fs) && fs > 0 ? fs : 0;
  if (!fsv) return out; // 没有采样率 → 原样返回（仍然完成清洗）

  const warm = warmCount(fsv, n);

  // 1) 基线：0.5Hz 二阶高通（基线漂移一般 < 1Hz）
  if (o.baseline && fsv > 1.5) {
    applyBiquad(out, biquadCoefs('hp', fsv, 0.5, Math.SQRT1_2), warm);
  }
  // 2) 50Hz 工频陷波（Q=12，约 4Hz 阻带；fs 太低时自动降频到 fs*0.45）
  if (o.notch50 && fsv > 8) {
    const f0 = Math.min(50, fsv * 0.45);
    applyBiquad(out, biquadCoefs('notch', fsv, f0, 12), warm);
  }
  // 3) 平滑：30ms 移动平均（125Hz → 4 点）
  if (o.smooth) {
    const w = Math.max(1, Math.round(fsv * 0.03));
    movingAverageInPlace(out, w);
  }
  return out;
}

/* ------------------------------------------------------------------ detectRPeaks */

/**
 * R 波检测（Pan-Tompkins 思路：带通 5–15Hz → 5 点微分 → 平方 → 150ms 滑动积分 →
 * 自适应阈值 + 200ms 不应期 → 局部极大细化）。
 *
 * @param {ArrayLike<number>} samples
 * @param {number} [fs=125]
 * @returns {{peaks: Int32Array, hr: number, rrMs: number[]}}
 *          peaks = 输入数组的**样本下标**（升序）；hr = 由 RR 中位数换算（bpm，保留 1 位）；
 *          rrMs = RR 间期（ms，只保留 200~4000ms 的合理值）。峰不足 2 个时 hr=0。
 */
export function detectRPeaks(samples, fs = 125) {
  const n = samples && Number.isFinite(samples.length) ? samples.length | 0 : 0;
  const fsv = Number.isFinite(fs) && fs > 0 ? fs : 0;
  const empty = { peaks: new Int32Array(0), hr: 0, rrMs: [] };
  if (n < 5 || !fsv) return empty;

  // 1) 清洗 + 去基线（0.5Hz 高通），再带通 5–15Hz 强调 QRS
  const x = toFloat32(samples);
  // 输入幅度（用于判断“滤波后是否还有信号”，纯直流/常量输入必须返回空）
  let inMax = x[0];
  let inMin = x[0];
  for (let i = 1; i < n; i++) {
    const v = x[i];
    if (v > inMax) inMax = v;
    if (v < inMin) inMin = v;
  }
  const inRange = inMax - inMin;
  if (!(inRange > 0)) return empty; // 全 0 / 全 NaN / 直流常量：没有可检测的搏动
  const warm = warmCount(fsv, n);
  applyBiquad(x, biquadCoefs('hp', fsv, 0.5, Math.SQRT1_2), warm);
  const hiF = Math.min(15, fsv * 0.4);
  const loF = Math.min(5, hiF * 0.5);
  applyBiquad(x, biquadCoefs('hp', fsv, loF, Math.SQRT1_2), warm);
  applyBiquad(x, biquadCoefs('lp', fsv, hiF, Math.SQRT1_2), warm);

  // 带通后若只剩数值噪声（相对输入动态范围 < 1e-6），说明没有可检测信号
  let amax = 0;
  for (let i = 0; i < n; i++) {
    const a = x[i] < 0 ? -x[i] : x[i];
    if (a > amax) amax = a;
  }
  if (!(amax > inRange * 1e-6)) return empty;

  // 2) 5 点微分 → 平方（原地放进 e）
  const e = new Float32Array(n);
  for (let i = 2; i < n - 2; i++) {
    const d = (2 * x[i + 2] + x[i + 1] - x[i - 1] - 2 * x[i - 2]) * 0.125;
    e[i] = d * d;
  }
  // 3) 150ms 滑动窗积分
  movingAverageInPlace(e, Math.max(1, Math.round(0.15 * fsv)));

  // 4) 候选峰：每 80ms 取块内最大值（O(n)，得到等间隔候选，再用局部极大细化）
  const half = Math.max(1, Math.round(0.08 * fsv));
  const candIdx = [];
  const candVal = [];
  let blockStart = 0;
  let bestV = -1;
  let bestI = 0;
  for (let i = 0; i < n; i++) {
    const v = e[i];
    if (v > bestV) {
      bestV = v;
      bestI = i;
    }
    if (i - blockStart + 1 >= half) {
      if (bestV > 0) {
        candIdx.push(bestI);
        candVal.push(bestV);
      }
      blockStart = i + 1;
      bestV = -1;
    }
  }
  if (bestV > 0) {
    candIdx.push(bestI);
    candVal.push(bestV);
  }
  if (!candIdx.length) return empty;

  // 5) 参考幅度 = 候选幅度的 85 分位（QRS 通常只占候选的 5~20%），阈值为其 30%
  const sorted = Float64Array.from(candVal).sort();
  const refAmp = sorted[Math.min(sorted.length - 1, Math.floor((sorted.length - 1) * 0.85))];
  if (!(refAmp > 0)) return empty;
  const thr = refAmp * 0.3;

  // 6) 200ms 不应期筛选（不应期内出现更大峰则替换）
  const refr = Math.max(1, Math.round(0.2 * fsv));
  const keepIdx = [];
  const keepVal = [];
  for (let k = 0; k < candIdx.length; k++) {
    const v = candVal[k];
    if (v < thr) continue;
    const p = candIdx[k];
    const last = keepIdx.length - 1;
    if (last >= 0 && p - keepIdx[last] < refr) {
      if (v > keepVal[last]) {
        keepIdx[last] = p;
        keepVal[last] = v;
      }
      continue;
    }
    keepIdx.push(p);
    keepVal.push(v);
  }
  if (!keepIdx.length) return empty;

  // 7) 位置细化：积分信号比 QRS 晚约「半窗」（~75ms），且其峰顶是平台（argmax 会抖 ±5 样本），
  //    所以在 ±120ms 内改用带通信号的 |x| 极大值定位，位置稳定（RR 抖动 < 1 样本）。
  const refWin = Math.min(half + Math.round(0.06 * fsv), Math.max(half, Math.round(refr * 0.6)));
  const refined = [];
  for (let k = 0; k < keepIdx.length; k++) {
    const p = keepIdx[k];
    const lo = Math.max(0, p - refWin);
    const hi = Math.min(n - 1, p + refWin);
    let bi = p;
    let bv = -1;
    for (let i = lo; i <= hi; i++) {
      const a = x[i] < 0 ? -x[i] : x[i];
      if (a > bv) {
        bv = a;
        bi = i;
      }
    }
    const last = refined.length - 1;
    if (last >= 0 && bi - refined[last] < refr) {
      const aNew = x[bi] < 0 ? -x[bi] : x[bi];
      const aOld = x[refined[last]] < 0 ? -x[refined[last]] : x[refined[last]];
      if (aNew > aOld) refined[last] = bi;
      continue;
    }
    refined.push(bi);
  }
  if (!refined.length) return empty;

  const peaks = Int32Array.from(refined);

  // 8) RR / 心率（中位数抗漏检与伪峰）
  const rrMs = [];
  for (let i = 1; i < peaks.length; i++) {
    const d = ((peaks[i] - peaks[i - 1]) / fsv) * 1000;
    if (d >= 200 && d <= 4000) rrMs.push(Math.round(d * 10) / 10);
  }
  let hr = 0;
  if (rrMs.length) {
    const s = rrMs.slice().sort((a, b) => a - b);
    const med = s[s.length >> 1];
    if (med > 0) hr = Math.round((60000 / med) * 10) / 10;
  }
  return { peaks, hr, rrMs };
}

/* ------------------------------------------------------------------ envelopeDecimate */

/**
 * 分桶 min/max 降采样（渲染每像素列取极值用）。O(n)，只输出 2×buckets。
 * 桶内没有有限值时沿用上一个有效桶的值（全 NaN 数据也不会产生 NaN 输出）。
 * @param {ArrayLike<number>} samples
 * @param {number} [buckets=2000]
 * @returns {{min: Float32Array, max: Float32Array}}
 */
export function envelopeDecimate(samples, buckets = 2000) {
  const n = samples && Number.isFinite(samples.length) ? samples.length | 0 : 0;
  const b = Number.isFinite(buckets) ? Math.floor(buckets) : 0;
  if (n <= 0 || b <= 0) return { min: new Float32Array(0), max: new Float32Array(0) };
  const mn = new Float32Array(b);
  const mx = new Float32Array(b);
  let lastMin = 0;
  let lastMax = 0;
  let hasLast = false;
  for (let k = 0; k < b; k++) {
    const s0 = Math.floor((k * n) / b);
    let s1 = Math.floor(((k + 1) * n) / b);
    if (s1 <= s0) s1 = Math.min(n, s0 + 1); // buckets > n 时保证每桶至少 1 点
    let lo = Infinity;
    let hi = -Infinity;
    for (let i = s0; i < s1; i++) {
      const v = samples[i];
      if (v === v && v !== Infinity && v !== -Infinity) {
        if (v < lo) lo = v;
        if (v > hi) hi = v;
      }
    }
    if (lo === Infinity) {
      lo = hasLast ? lastMin : 0;
      hi = hasLast ? lastMax : 0;
    } else {
      lastMin = lo;
      lastMax = hi;
      hasLast = true;
    }
    mn[k] = lo;
    mx[k] = hi;
  }
  return { min: mn, max: mx };
}
