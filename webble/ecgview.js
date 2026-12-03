/**
 * ecgview.js — ER1 心电波形 Canvas 渲染（浏览器 / Node 双用，零依赖、纯 ESM）
 *
 * 契约：webble/CONTRACT.md §3
 *   new EcgView(canvas, opts) / setOptions / push / setRecord / setView / setMeta /
 *   render / clear / toPngDataUrl / getStats / resize
 *   额外：attachOverview(canvas)、dispose()，模块级 renderOverview(canvas, dec, opts)
 *
 * 关键设计：
 *  - live：线性缓冲（满时 copyWithin 丢最老样本），最新点固定右边缘 → 从右向左 sweep；
 *    push() 只入缓冲 + 标脏 + 调度 rAF，绝不同步重画，一帧最多画一次。
 *    Node 没有 requestAnimationFrame 时 render() 同步绘制（便于测试）。
 *  - record：setRecord 只保存 dec 引用（dec.mv / dec.nullMask）；render() 只扫当前视窗，
 *    按「每像素列一桶」取 min/max，绝不逐点遍历整份记录 → 1080 万点 24h 记录也只处理窗口内样本。
 *  - 无效点哨兵 0x7FFF：record 用 dec.nullMask（整列无有效样本 → 断线），
 *    push() 收到 32767 / -32768 → 记 NaN，同样断线。
 *  - 心电纸网格（1mm/5mm，1mV = 10 小格）、右侧 1mV 标尺、秒/mV 轴标注、
 *    DPR 缩放、ResizeObserver、imageSmoothingEnabled=false、坐标 Math.round 对齐。
 */

import { MV_PER_LSB, INT16_NULL, filterSignal, envelopeDecimate } from './dsp.js';

const nowMs = () =>
  typeof performance !== 'undefined' && performance && typeof performance.now === 'function'
    ? performance.now()
    : Date.now();

const DEFAULT_OPTS = {
  mode: 'live', // 'live' | 'record'
  windowSec: 6, // 视窗时长（秒）
  gain: 1, // 幅度增益
  autoScale: true, // 纵向自动定标
  showGrid: true, // 心电纸网格
  filter: 'none', // 'none' | 'smooth' | 'notch'
  bg: '#0b1220',
  fg: '#22d3ee',
  unit: 'mv', // push() 的单位：'mv' | 'raw'(int16 ADC)
  fs: 125, // live 采样率
  rangeMv: 1.5, // autoScale=false 时的纵向半幅（mV）
};

const MODES = ['live', 'record'];
const FILTERS = ['none', 'smooth', 'notch'];
const FILTER_MAX_SAMPLES = 250000; // record 超长视窗不滤波（保证单帧 < 50ms）

/** 轴刻度用的「好看步长」 */
const NICE_STEPS = [
  0.01, 0.02, 0.05, 0.1, 0.2, 0.25, 0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 900, 1800, 3600, 7200, 21600, 43200, 86400,
];

const clamp = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v);
const numOr = (v, d) => (Number.isFinite(v) ? v : d);

function niceStep(raw) {
  if (!(raw > 0)) return NICE_STEPS[0];
  for (let i = 0; i < NICE_STEPS.length; i++) if (NICE_STEPS[i] >= raw) return NICE_STEPS[i];
  return NICE_STEPS[NICE_STEPS.length - 1];
}

/** 秒 → 轴标签；负值表示「距现在」 */
function fmtSec(t, span) {
  const neg = t < 0;
  const v = Math.abs(t);
  let s;
  if (span < 3) s = v.toFixed(2) + 's';
  else if (span < 60) s = v.toFixed(1) + 's';
  else if (v < 60) s = Math.round(v) + 's';
  else {
    const tot = Math.round(v);
    const h = Math.floor(tot / 3600);
    const m = Math.floor((tot % 3600) / 60);
    const ss = tot % 60;
    s = h > 0 ? `${h}:${String(m).padStart(2, '0')}:${String(ss).padStart(2, '0')}` : `${m}:${String(ss).padStart(2, '0')}`;
  }
  return neg ? '-' + s : s;
}

/** 颜色 + alpha（支持 #rgb / #rrggbb / rgb() / rgba()；解析失败用默认青色） */
function rgbaOf(color, a) {
  const fallback = `rgba(34,211,238,${a})`;
  if (typeof color !== 'string') return fallback;
  let s = color.trim();
  if (s[0] === '#') {
    if (s.length === 4) s = '#' + s[1] + s[1] + s[2] + s[2] + s[3] + s[3];
    if (s.length === 7) {
      const r = parseInt(s.slice(1, 3), 16);
      const g = parseInt(s.slice(3, 5), 16);
      const b = parseInt(s.slice(5, 7), 16);
      if (Number.isFinite(r) && Number.isFinite(g) && Number.isFinite(b)) return `rgba(${r},${g},${b},${a})`;
    }
    return fallback;
  }
  const m = /^rgba?\(([^)]+)\)$/i.exec(s);
  if (m) {
    const p = m[1].split(',').map((x) => parseFloat(x));
    if (p.length >= 3 && p.slice(0, 3).every(Number.isFinite)) return `rgba(${p[0] | 0},${p[1] | 0},${p[2] | 0},${a})`;
  }
  return s;
}

/** 让 canvas 像素尺寸 = CSS 尺寸 × DPR（返回设备像素尺寸） */
function fitCanvas(canvas) {
  const c = canvas;
  if (!c) return { w: 1, h: 1, dpr: 1 };
  let dpr =
    typeof devicePixelRatio === 'number' && devicePixelRatio > 0 ? Math.min(3, Math.max(1, devicePixelRatio)) : 1;
  let cssW = Number(c.clientWidth) || 0;
  let cssH = Number(c.clientHeight) || 0;
  if (!(cssW > 0) || !(cssH > 0)) {
    let r = null;
    if (typeof c.getBoundingClientRect === 'function') {
      try {
        r = c.getBoundingClientRect();
      } catch {
        r = null;
      }
    }
    if (r && r.width > 0 && r.height > 0) {
      cssW = r.width;
      cssH = r.height;
    }
  }
  let w;
  let h;
  if (cssW > 0 && cssH > 0) {
    w = Math.max(1, Math.round(cssW * dpr));
    h = Math.max(1, Math.round(cssH * dpr));
  } else {
    // 没有布局信息（Node / display:none）：按已有像素尺寸，不再乘 DPR，避免反复放大
    dpr = 1;
    w = Math.max(1, (Number(c.width) | 0) || 600);
    h = Math.max(1, (Number(c.height) | 0) || 260);
  }
  if (Number(c.width) !== w) c.width = w;
  if (Number(c.height) !== h) c.height = h;
  return { w, h, dpr };
}

/**
 * 带掩码的等价分桶 min/max：跳过 mask=1 的无效点；整桶无有效点 → NaN（渲染时断线）。
 * @param {ArrayLike<number>} data 长度 count 的数据
 * @param {number} count
 * @param {Uint8Array} mask
 * @param {number} maskOff data[0] 对应的 mask 下标
 * @param {number} buckets
 */
function envelopeMasked(data, count, mask, maskOff, buckets) {
  const mn = new Float32Array(buckets);
  const mx = new Float32Array(buckets);
  for (let k = 0; k < buckets; k++) {
    const s0 = Math.floor((k * count) / buckets);
    let s1 = Math.floor(((k + 1) * count) / buckets);
    if (s1 <= s0) s1 = Math.min(count, s0 + 1);
    let lo = Infinity;
    let hi = -Infinity;
    for (let i = s0; i < s1; i++) {
      if (mask[maskOff + i] === 1) continue;
      const v = data[i];
      if (v === v) {
        if (v < lo) lo = v;
        if (v > hi) hi = v;
      }
    }
    if (lo === Infinity) {
      mn[k] = NaN;
      mx[k] = NaN;
    } else {
      mn[k] = lo;
      mx[k] = hi;
    }
  }
  return { min: mn, max: mx };
}

/* ================================================================== 全览缩略图 */

/** dec → 包络缓存（WeakMap，避免反复重算 1080 万点） */
const overviewCache = new WeakMap();

/**
 * 全览缩略图：整段记录的 min/max 包络 + 当前视窗高亮。
 * @param {HTMLCanvasElement} canvas 目标画布（页面里的 #record-overview）
 * @param {object} dec core.decodeDat() 的返回
 * @param {{windowStart?:number, windowSec?:number, bg?:string, fg?:string, color?:string}} [opts]
 * @returns {{buckets:number, durationSec:number}|null}
 */
export function renderOverview(canvas, dec, opts = {}) {
  if (!canvas || typeof canvas.getContext !== 'function') return null;
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;
  const { w, h, dpr } = fitCanvas(canvas);
  const bg = typeof opts.bg === 'string' ? opts.bg : '#0b1220';
  const fg = typeof opts.fg === 'string' ? opts.fg : typeof opts.color === 'string' ? opts.color : '#22d3ee';
  if (ctx.imageSmoothingEnabled !== undefined) ctx.imageSmoothingEnabled = false;
  ctx.fillStyle = bg;
  ctx.fillRect(0, 0, w, h);
  if (!dec) return { buckets: 0, durationSec: 0 };
  const data = dec.mv && dec.mv.length ? dec.mv : dec.samples;
  if (!data || !data.length) return { buckets: 0, durationSec: 0 };
  const buckets = Math.max(1, Math.min(w, 4000));
  const useMv = dec.mv && dec.mv.length ? 1 : 0;
  let cache = overviewCache.get(dec);
  if (!cache || cache.buckets !== buckets || cache.len !== data.length || cache.mv !== useMv) {
    const mask = dec.nullMask && dec.nullMask.length === data.length ? dec.nullMask : null;
    const env = mask ? envelopeMasked(data, data.length, mask, 0, buckets) : envelopeDecimate(data, buckets);
    cache = { buckets, len: data.length, mv: useMv, env };
    overviewCache.set(dec, cache);
  }
  const env = cache.env;
  // 纵向幅度：用 98 分位（避免单点伪迹把整条包络压成一条粗线）
  let amp = 0;
  {
    const amps = new Float32Array(buckets);
    for (let c = 0; c < buckets; c++) {
      const a = Math.abs(env.min[c]);
      const b = Math.abs(env.max[c]);
      amps[c] = a === a && b === b ? Math.max(a, b) : 0;
    }
    const sorted = amps.slice().sort();
    const p98 = sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.98))] || 0;
    const full = sorted[sorted.length - 1] || 0;
    amp = Math.max(p98 * 1.3, Math.min(full, p98 * 3), 1e-6);
  }
  const midY = h / 2;
  const scale = (h * 0.46) / amp;
  ctx.strokeStyle = rgbaOf(fg, 0.85);
  ctx.lineWidth = Math.max(1, Math.round(dpr));
  ctx.beginPath();
  let started = false;
  for (let c = 0; c < buckets; c++) {
    const x = Math.round(((c + 0.5) * w) / buckets) + 0.5;
    const yTop = clamp(Math.round(midY - env.max[c] * scale), -2, h + 2);
    const yBot = clamp(Math.round(midY - env.min[c] * scale), -2, h + 2);
    if (!Number.isFinite(yTop) || !Number.isFinite(yBot)) {
      started = false;
      continue;
    }
    if (!started) {
      ctx.moveTo(x, yTop);
      started = true;
    } else ctx.lineTo(x, yTop);
    if (yBot !== yTop) ctx.lineTo(x, yBot);
  }
  if (typeof ctx.stroke === 'function') ctx.stroke();
  // 视窗高亮
  const dur = data.length / (numOr(dec.samplingRate, 125) || 125) || 0;
  const ws = clamp(numOr(opts.windowStart, 0), 0, dur);
  const wl = clamp(numOr(opts.windowSec, 0), 0, Math.max(0, dur - ws));
  if (dur > 0 && wl > 0) {
    const x0 = (ws / dur) * w;
    const x1 = ((ws + wl) / dur) * w;
    const bw = Math.max(2, Math.round(x1 - x0));
    ctx.fillStyle = rgbaOf(fg, 0.16);
    ctx.fillRect(Math.round(x0), 0, bw, h);
    ctx.strokeStyle = rgbaOf(fg, 0.55);
    ctx.lineWidth = Math.max(1, Math.round(dpr));
    ctx.strokeRect(Math.round(x0) + 0.5, 0.5, Math.max(1, bw), Math.max(1, h - 1));
  }
  return { buckets, durationSec: dur };
}

/* ================================================================== EcgView */

export class EcgView {
  /**
   * @param {HTMLCanvasElement|null} canvas
   * @param {object} [opts] 见 DEFAULT_OPTS
   */
  constructor(canvas, opts = {}) {
    this.canvas = canvas || null;
    this._ctx2d = null;
    this._w = 1;
    this._h = 1;
    this._dpr = 1;

    this.opts = Object.assign({}, DEFAULT_OPTS);
    this._view = { startSec: 0, windowSec: DEFAULT_OPTS.windowSec };
    /** live 缓冲：mV，NaN = 无效点 */
    this._live = { buf: new Float32Array(1024), len: 0, total: 0, keep: 512 };
    this._rec = null;
    this._meta = { hr: null, leadOff: false, battery: null, statusText: '', unit: DEFAULT_OPTS.unit };

    this._yRange = 1.5; // 当前纵向半幅（mV）
    this._rafPending = false;
    this._rafId = 0;
    this._tmp = null; // 滤波临时缓冲
    this._maskBuf = null; // 绘制用 NaN 掩码
    this._overview = null;
    this._ro = null;
    this._lastDrawAt = 0;
    this._stats = {
      mode: 'live',
      points: 0,
      samplesDrawn: 0,
      fps: 0,
      viewStart: 0,
      viewEnd: 0,
      yMin: 0,
      yMax: 0,
      lastRenderMs: 0,
    };

    this.setOptions(opts);
    this.resize();
    this._observeResize();
  }

  /* ---------------------------------------------------------------- 选项 */

  /** 局部更新选项（非法值收敛到合法范围）并调度一次重绘 */
  setOptions(patch) {
    const p = patch || {};
    const o = this.opts;
    if (p.mode !== undefined) o.mode = MODES.includes(p.mode) ? p.mode : o.mode;
    if (p.windowSec !== undefined) {
      o.windowSec = clamp(numOr(Number(p.windowSec), o.windowSec), 0.2, 86400);
      this._view.windowSec = o.windowSec;
    }
    if (p.gain !== undefined) o.gain = clamp(numOr(Number(p.gain), o.gain), 0.05, 50);
    if (p.autoScale !== undefined) o.autoScale = !!p.autoScale;
    if (p.showGrid !== undefined) o.showGrid = !!p.showGrid;
    if (p.filter !== undefined) o.filter = FILTERS.includes(p.filter) ? p.filter : o.filter;
    if (typeof p.bg === 'string' && p.bg) o.bg = p.bg;
    if (typeof p.fg === 'string' && p.fg) o.fg = p.fg;
    if (p.unit !== undefined) o.unit = p.unit === 'raw' ? 'raw' : 'mv';
    if (p.fs !== undefined) o.fs = clamp(numOr(Number(p.fs), o.fs), 1, 1000);
    if (p.rangeMv !== undefined) o.rangeMv = clamp(numOr(Number(p.rangeMv), o.rangeMv), 0.05, 50);
    if (o.mode === 'record' && this._rec) {
      this._view.startSec = clamp(this._view.startSec, 0, Math.max(0, this._rec.durationSec - this._view.windowSec));
    }
    this._ensureLiveCap();
    this._scheduleFrame();
    return this;
  }

  /* ---------------------------------------------------------------- 实时数据 */

  /**
   * 追加实时样本（live 模式）。只入缓冲 + 调度重绘，不同步画。
   * @param {Int16Array|Float32Array|number[]} samples
   * @param {object} [meta] 同 setMeta
   */
  push(samples, meta) {
    if (meta) this._applyMeta(meta);
    if (!samples) {
      this._scheduleFrame();
      return;
    }
    const n = Number.isFinite(samples.length) ? samples.length | 0 : 0;
    if (n <= 0) {
      this._scheduleFrame();
      return;
    }
    const live = this._live;
    this._ensureLiveCap();
    const cap = live.buf.length;
    const from = n > cap ? n - cap : 0; // 一次 push 超过容量时只留最后 cap 点
    const incoming = n - from;

    // 腾空间：超容量丢掉最老样本（保留 keep 个供滤波预热）
    if (live.len + incoming > cap) {
      const keep = Math.min(live.len, Math.max(1, live.keep));
      live.buf.copyWithin(0, live.len - keep, live.len);
      live.len = keep;
      const over = live.len + incoming - cap;
      if (over > 0) {
        live.buf.copyWithin(0, over, live.len);
        live.len -= over;
      }
    }

    const isRaw = this.opts.unit === 'raw';
    const k = isRaw ? MV_PER_LSB : 1;
    const buf = live.buf;
    let len = live.len;
    for (let i = from; i < n; i++) {
      const v = samples[i];
      let val;
      // 0x7FFF 无效点哨兵：任何单位都按无效处理（断线）
      if (v === INT16_NULL || v === -32768) val = NaN;
      else if (v === v && v !== Infinity && v !== -Infinity) val = isRaw ? v * k : v;
      else val = NaN;
      buf[len++] = val;
    }
    live.len = len;
    live.total += n;
    this._scheduleFrame();
  }

  /* ---------------------------------------------------------------- 记录数据 */

  /**
   * 记录模式：只保存 dec 引用（不拷贝、不预处理）。
   * @param {object|null} dec core.decodeDat() 返回（用 dec.mv + dec.nullMask）
   * @param {{startSec?:number, windowSec?:number}} [opts]
   */
  setRecord(dec, opts) {
    const o = opts || {};
    let rec = null;
    if (dec) {
      const fs = numOr(Number(dec.samplingRate), numOr(Number(dec.sampleRate), 125)) || 125;
      let data = null;
      let scale = 1;
      if (dec.mv && dec.mv.length) {
        data = dec.mv;
        scale = 1;
      } else if (dec.samples && dec.samples.length) {
        data = dec.samples;
        scale = MV_PER_LSB;
      }
      const len = data ? data.length : 0;
      const mask = dec.nullMask && dec.nullMask.length === len ? dec.nullMask : null;
      rec = {
        dec,
        fs,
        data,
        scale,
        mask,
        len,
        durationSec: len / fs,
        isRawInt16: !(dec.mv && dec.mv.length) && data instanceof Int16Array,
        gaps: undefined, // 懒扫描的无效点连续段 [start,end)
        gapsBuilt: false,
      };
    }
    this._rec = rec;
    if (o.windowSec !== undefined) {
      this._view.windowSec = clamp(numOr(Number(o.windowSec), this._view.windowSec), 0.2, 86400);
      this.opts.windowSec = this._view.windowSec;
    }
    const dur = rec ? rec.durationSec : 0;
    this._view.startSec = clamp(numOr(Number(o.startSec), this._view.startSec), 0, Math.max(0, dur - this._view.windowSec));
    this._yRange = NaN; // 下一帧按新记录重新定标
    this._scheduleFrame();
    return this;
  }

  /** 记录模式：设置静态视窗（秒） */
  setView(v) {
    const o = v || {};
    if (o.windowSec !== undefined) {
      this._view.windowSec = clamp(numOr(Number(o.windowSec), this._view.windowSec), 0.2, 86400);
      this.opts.windowSec = this._view.windowSec;
    }
    const dur = this._rec ? this._rec.durationSec : 0;
    const start = o.startSec !== undefined ? Number(o.startSec) : this._view.startSec;
    this._view.startSec = clamp(numOr(start, this._view.startSec), 0, Math.max(0, dur - this._view.windowSec));
    this._scheduleFrame();
    return this;
  }

  /* ---------------------------------------------------------------- 元信息 */

  /** 更新附加信息（心率 / 导联脱落 / 电量 / 状态文案 / 单位） */
  setMeta(patch) {
    this._applyMeta(patch);
    this._scheduleFrame();
    return this;
  }

  _applyMeta(patch) {
    if (!patch) return;
    const m = this._meta;
    if (patch.hr !== undefined) m.hr = Number.isFinite(Number(patch.hr)) ? Number(patch.hr) : null;
    if (patch.leadOff !== undefined) m.leadOff = !!patch.leadOff;
    if (patch.battery !== undefined) m.battery = Number.isFinite(Number(patch.battery)) ? Number(patch.battery) : null;
    if (patch.statusText !== undefined) m.statusText = String(patch.statusText == null ? '' : patch.statusText);
    if (patch.unit !== undefined) {
      // setMeta({unit}) 与 setOptions({unit}) 等价：push() 的单位随之改变
      m.unit = patch.unit === 'raw' ? 'raw' : 'mv';
      this.opts.unit = m.unit;
    }
  }

  /* ---------------------------------------------------------------- 渲染调度 */

  /**
   * 请求重绘：浏览器有 rAF → 每帧最多画一次（幂等）；Node 无 rAF → 同步绘制一次。
   * push() 不走这里同步画。
   */
  render() {
    if (this._rafFn()) {
      this._scheduleFrame();
      return this;
    }
    this._drawNow();
    return this;
  }

  _rafFn() {
    return typeof requestAnimationFrame === 'function' ? requestAnimationFrame : null;
  }

  _scheduleFrame() {
    const raf = this._rafFn();
    if (!raf || this._rafPending) return;
    this._rafPending = true;
    try {
      this._rafId = raf(() => {
        this._rafPending = false;
        this._rafId = 0;
        this._drawNow();
      });
    } catch {
      this._rafPending = false;
    }
  }

  /** 清空所有数据 */
  clear() {
    this._live.len = 0;
    this._live.total = 0;
    this._rec = null;
    this._meta = { hr: null, leadOff: false, battery: null, statusText: '', unit: this.opts.unit };
    this._view.startSec = 0;
    this._yRange = 1.5;
    this._scheduleFrame();
    return this;
  }

  /** 导出当前画面 PNG（Node 无 canvas 时抛错，app.js 会 try/catch） */
  toPngDataUrl() {
    const c = this.canvas;
    if (!c || typeof c.toDataURL !== 'function') throw new Error('当前环境没有 canvas.toDataURL（Node 无法导出 PNG）');
    this._drawNow(); // 保证导出最新画面
    return c.toDataURL('image/png');
  }

  /** 统计信息（含 lastRenderMs，供性能自检） */
  getStats() {
    const s = this._stats;
    const view = this._currentView();
    return {
      mode: this.opts.mode,
      points: this.opts.mode === 'record' ? (this._rec ? this._rec.len : 0) : this._live.total,
      samplesDrawn: s.samplesDrawn,
      fps: Math.round(s.fps * 10) / 10,
      viewStart: view.startSec,
      viewEnd: view.startSec + view.windowSec,
      yMin: s.yMin,
      yMax: s.yMax,
      lastRenderMs: Math.round(s.lastRenderMs * 100) / 100,
      // 附加信息
      buckets: s.buckets || 0,
      filtered: !!s.filtered,
      gapColumns: s.gapColumns || 0,
      width: this._w,
      height: this._h,
      dpr: this._dpr,
      error: s.error || '',
    };
  }

  /* ---------------------------------------------------------------- 尺寸 */

  /** 重新测量 CSS 尺寸 + DPR（ResizeObserver 会自动调用） */
  resize() {
    const c = this.canvas;
    if (!c) return this;
    const r = fitCanvas(c);
    const changed = r.w !== this._w || r.h !== this._h || r.dpr !== this._dpr;
    this._w = r.w;
    this._h = r.h;
    this._dpr = r.dpr;
    if (changed) this._scheduleFrame();
    return this;
  }

  _observeResize() {
    if (!this.canvas || typeof ResizeObserver === 'undefined') return;
    try {
      this._ro = new ResizeObserver(() => this.resize());
      this._ro.observe(this.canvas);
    } catch {
      this._ro = null;
    }
  }

  /** 挂上全览缩略图画布（record 模式每次 render 自动同步视窗） */
  attachOverview(canvas) {
    this._overview = canvas || null;
    this._scheduleFrame();
    return this;
  }

  dispose() {
    if (this._ro) {
      try {
        this._ro.disconnect();
      } catch {
        /* ignore */
      }
      this._ro = null;
    }
    if (this._rafId && typeof cancelAnimationFrame === 'function') {
      try {
        cancelAnimationFrame(this._rafId);
      } catch {
        /* ignore */
      }
    }
    this._rafId = 0;
    this._rafPending = false;
  }

  /* ---------------------------------------------------------------- 内部：缓冲 / 窗口 */

  _liveKeep() {
    const fs = this.opts.fs;
    return Math.max(2, Math.ceil(this.opts.windowSec * fs) + Math.ceil(2.5 * fs) + 2);
  }

  _ensureLiveCap() {
    const fs = this.opts.fs;
    const keep = this._liveKeep();
    const cap = keep + Math.ceil(2 * fs) + 16;
    this._live.keep = keep;
    if (this._live.buf.length === cap) return;
    const old = this._live.buf;
    const oldLen = this._live.len;
    const keepN = Math.min(oldLen, keep);
    const nb = new Float32Array(cap);
    if (keepN > 0) nb.set(old.subarray(oldLen - keepN, oldLen), 0);
    this._live.buf = nb;
    this._live.len = keepN;
  }

  /** 当前视窗（秒） */
  _currentView() {
    const o = this.opts;
    if (o.mode === 'record') return { startSec: this._view.startSec, windowSec: this._view.windowSec };
    const end = this._live.total / o.fs;
    return { startSec: Math.max(0, end - o.windowSec), windowSec: o.windowSec, endSec: end };
  }

  /** 当前视窗的样本区间（record 用 dec 引用 + 索引，不拷贝） */
  _collect() {
    const o = this.opts;
    if (o.mode === 'record') {
      const rec = this._rec;
      if (!rec || !rec.len) return { data: null, i0: 0, i1: 0, count: 0, scale: 1, fs: o.fs, mode: 'record' };
      const fs = rec.fs;
      const v = this._currentView();
      let i0 = Math.floor(v.startSec * fs);
      let i1 = Math.ceil((v.startSec + v.windowSec) * fs);
      i0 = clamp(i0, 0, rec.len);
      i1 = clamp(i1, i0, rec.len);
      return { data: rec.data, i0, i1, count: i1 - i0, scale: rec.scale, fs, mode: 'record' };
    }
    const live = this._live;
    const fs = o.fs;
    const want = Math.max(1, Math.floor(o.windowSec * fs));
    const count = Math.min(live.len, want);
    return { data: live.buf, i0: live.len - count, i1: live.len, count, scale: 1, fs, mode: 'live' };
  }

  /** 记录里的无效点连续段（懒扫描一次并缓存） */
  _ensureGaps(rec) {
    if (rec.gapsBuilt) return rec.gaps;
    rec.gapsBuilt = true;
    const n = rec.len;
    const out = [];
    let run = -1;
    if (rec.mask) {
      const m = rec.mask;
      for (let i = 0; i < n; i++) {
        if (m[i] === 1) {
          if (run < 0) run = i;
        } else if (run >= 0) {
          out.push(run, i);
          run = -1;
        }
      }
    } else {
      const d = rec.data;
      for (let i = 0; i < n; i++) {
        const v = d[i];
        const bad = rec.isRawInt16 ? v === INT16_NULL : v !== v;
        if (bad) {
          if (run < 0) run = i;
        } else if (run >= 0) {
          out.push(run, i);
          run = -1;
        }
      }
    }
    if (run >= 0) out.push(run, n);
    rec.gaps = out.length ? Int32Array.from(out) : null;
    return rec.gaps;
  }

  /**
   * 视窗无效点掩码：返回 {mask, off} 或 null（全有效 → 走 envelopeDecimate 快路径）。
   * mask[off + j] === 1 表示视窗第 j 个样本无效。
   */
  _viewMask(view) {
    if (view.mode === 'live') {
      const buf = view.data;
      const i0 = view.i0;
      let has = false;
      for (let i = 0; i < view.count; i++) {
        const v = buf[i0 + i];
        if (v !== v) {
          has = true;
          break;
        }
      }
      if (!has) return null;
      if (!this._maskBuf || this._maskBuf.length < view.count) this._maskBuf = new Uint8Array(view.count + 8);
      const m = this._maskBuf;
      for (let i = 0; i < view.count; i++) m[i] = buf[i0 + i] !== buf[i0 + i] ? 1 : 0;
      return { mask: m, off: 0 };
    }
    const rec = this._rec;
    if (!rec) return null;
    if (rec.mask) return { mask: rec.mask, off: view.i0 };
    if (!this._ensureGaps(rec)) return null;
    if (!this._maskBuf || this._maskBuf.length < view.count) this._maskBuf = new Uint8Array(view.count + 8);
    const m = this._maskBuf;
    const d = view.data;
    for (let i = 0; i < view.count; i++) {
      const v = d[view.i0 + i];
      m[i] = rec.isRawInt16 ? (v === INT16_NULL ? 1 : 0) : v !== v ? 1 : 0;
    }
    return { mask: m, off: 0 };
  }

  _filterOpts() {
    const f = this.opts.filter;
    if (f === 'notch') return { smooth: true, notch50: true, baseline: true };
    if (f === 'smooth') return { smooth: true, notch50: false, baseline: true };
    return null;
  }

  _dataLen() {
    if (this.opts.mode === 'record') return this._rec ? this._rec.len : 0;
    return this._live.len;
  }

  /**
   * 对可见窗口滤波（前后各带余量，避免边缘暂态）。
   * 返回 {data, offset, count}：data[offset + j] 对应视窗第 j 个样本。
   */
  _filterWindow(view) {
    const fo = this._filterOpts();
    if (!fo) return null;
    const fs = view.fs;
    const dataLen = this._dataLen();
    const margin = Math.min(Math.round(fs * 2.5), view.i0);
    const tail = Math.min(Math.round(fs * 0.3), Math.max(0, dataLen - view.i1));
    const total = margin + view.count + tail;
    if (total <= 0) return null;
    let tmp = this._tmp;
    if (!tmp || tmp.length < total) {
      tmp = new Float32Array(Math.max(total, 1024));
      this._tmp = tmp;
    }
    const raw = view.data;
    const k = view.scale;
    const base = view.i0 - margin;
    for (let i = 0; i < total; i++) {
      const idx = base + i;
      const v = idx >= 0 && idx < dataLen ? raw[idx] : NaN;
      tmp[i] = v === v ? v * k : NaN; // NaN 由 filterSignal 线性插值
    }
    const out = filterSignal(tmp.subarray(0, total), fs, fo);
    return { data: out, offset: margin, count: view.count };
  }

  /* ---------------------------------------------------------------- 内部：绘制 */

  _ctx() {
    if (this._ctx2d) return this._ctx2d;
    const c = this.canvas;
    if (!c || typeof c.getContext !== 'function') return null;
    try {
      this._ctx2d = c.getContext('2d');
    } catch {
      this._ctx2d = null;
    }
    return this._ctx2d;
  }

  _drawNow() {
    if (!this._ctx()) return;
    const t0 = nowMs();
    try {
      this._draw();
    } catch (e) {
      // 绘制异常不能把页面带崩：记下来，下一帧继续
      this._stats.error = String((e && e.message) || e);
    }
    const t1 = nowMs();
    this._stats.lastRenderMs = t1 - t0;
    if (this._lastDrawAt > 0) {
      const gap = t1 - this._lastDrawAt;
      if (gap > 0 && gap < 2000) {
        const inst = 1000 / gap;
        this._stats.fps = this._stats.fps > 0 ? this._stats.fps * 0.85 + inst * 0.15 : inst;
      }
    }
    this._lastDrawAt = t1;
  }

  _draw() {
    const ctx = this._ctx();
    if (!ctx) return;
    const o = this.opts;
    const W = this._w;
    const H = this._h;
    const dpr = this._dpr;
    const fg = o.fg || '#22d3ee';

    if (ctx.imageSmoothingEnabled !== undefined) ctx.imageSmoothingEnabled = false;
    ctx.fillStyle = o.bg || '#0b1220';
    ctx.fillRect(0, 0, W, H);

    // ---- 布局
    const padL = Math.round(34 * dpr);
    const padR = Math.round(50 * dpr);
    const padT = Math.round(16 * dpr);
    const padB = Math.round(22 * dpr);
    const px = padL;
    const py = padT;
    const pw = Math.max(1, W - padL - padR);
    const ph = Math.max(1, H - padT - padB);
    if (pw < 12 || ph < 12) return;
    const cy = py + ph / 2;

    // ---- 取数据 + 分桶包络（只扫视窗）
    const view = this._collect();
    const buckets = Math.max(1, Math.min(Math.floor(pw), Math.max(1, view.count)));
    let env = null;
    let vScale = view.scale;
    let filtered = false;
    if (view.count > 0) {
      const mk = this._viewMask(view);
      let vis = view.data.subarray(view.i0, view.i1);
      if (o.filter !== 'none' && view.count <= FILTER_MAX_SAMPLES) {
        const fw = this._filterWindow(view);
        if (fw) {
          filtered = true;
          vScale = 1;
          vis = fw.data.subarray(fw.offset, fw.offset + fw.count);
        }
      }
      env = mk ? envelopeMasked(vis, vis.length, mk.mask, mk.off, buckets) : envelopeDecimate(vis, buckets);
    }

    // ---- 纵向量程
    let dataMin = Infinity;
    let dataMax = -Infinity;
    if (env) {
      for (let c = 0; c < buckets; c++) {
        const a = env.min[c] * vScale;
        const b = env.max[c] * vScale;
        if (a === a && a < dataMin) dataMin = a;
        if (b === b && b > dataMax) dataMax = b;
      }
    }
    const hasData = Number.isFinite(dataMin) && Number.isFinite(dataMax);
    let yHalf;
    if (!o.autoScale) {
      yHalf = clamp(numOr(o.rangeMv, 1.5), 0.05, 50);
      this._yRange = yHalf;
    } else {
      const amp = hasData ? Math.max(Math.abs(dataMin), Math.abs(dataMax)) : 0;
      const target = clamp(Math.max(0.35, amp * 1.12), 0.35, 40);
      if (!(this._yRange > 0) || !Number.isFinite(this._yRange)) this._yRange = target;
      else if (o.mode === 'live') {
        const k = target > this._yRange ? 0.45 : 0.12; // 涨快落慢，避免抽动
        this._yRange += (target - this._yRange) * k;
        if (Math.abs(target - this._yRange) < 0.002) this._yRange = target;
      } else this._yRange = target; // 记录模式静态
      yHalf = this._yRange;
    }
    const pxPerMv = ph / 2 / yHalf;
    const gain = clamp(numOr(o.gain, 1), 0.05, 50);
    const lw = Math.max(1, Math.round(dpr));
    const hOff = lw % 2 === 1 ? 0.5 : 0;
    const yOf = (mv) => {
      const y = cy - mv * gain * pxPerMv;
      if (!(y > -1e6) || !(y < 1e6)) return Math.round(cy) + hOff; // NaN / 溢出兜底
      return Math.round(y) + hOff;
    };

    // ---- 网格
    if (o.showGrid) this._drawGrid(ctx, px, py, pw, ph, cy, pxPerMv, dpr, fg);

    // ---- 波形
    let drawn = 0;
    if (typeof ctx.save === 'function') ctx.save();
    if (typeof ctx.beginPath === 'function') {
      ctx.beginPath();
      if (typeof ctx.rect === 'function') ctx.rect(px, py, pw, ph);
      if (typeof ctx.clip === 'function') ctx.clip();
    }
    ctx.strokeStyle = fg;
    ctx.lineWidth = lw;
    ctx.lineJoin = 'round';
    ctx.lineCap = 'butt';
    if (env && hasData) {
      // live：左侧（较旧数据）淡出
      if (view.mode === 'live' && typeof ctx.createLinearGradient === 'function') {
        try {
          const g = ctx.createLinearGradient(px, 0, px + pw, 0);
          g.addColorStop(0, rgbaOf(fg, 0.3));
          g.addColorStop(0.45, rgbaOf(fg, 0.85));
          g.addColorStop(1, rgbaOf(fg, 1));
          ctx.strokeStyle = g;
        } catch {
          ctx.strokeStyle = fg;
        }
      }
      ctx.beginPath();
      let started = false;
      const stepX = pw / buckets;
      for (let c = 0; c < buckets; c++) {
        const top = env.max[c];
        const bot = env.min[c];
        if (!(top === top) || !(bot === bot)) {
          started = false; // 整列无效 → 断线（下一列 moveTo）
          continue;
        }
        const x = Math.round(px + (c + 0.5) * stepX) + hOff;
        const yTop = yOf(top * vScale);
        const yBot = yOf(bot * vScale);
        if (!started) {
          ctx.moveTo(x, yTop);
          started = true;
        } else ctx.lineTo(x, yTop);
        if (yBot !== yTop) ctx.lineTo(x, yBot);
        drawn++;
      }
      if (drawn > 0 && typeof ctx.stroke === 'function') ctx.stroke();
    }
    if (typeof ctx.restore === 'function') ctx.restore();

    // ---- 轴 / 标尺 / 文案
    this._drawAxis(ctx, px, py, pw, ph, cy, pxPerMv, yHalf, dpr, fg);
    this._drawRuler(ctx, px + pw, py, ph, cy, pxPerMv, dpr, fg);
    this._drawTexts(ctx, px, py, pw, dpr, fg);

    // ---- 空数据提示
    if (drawn === 0) {
      ctx.fillStyle = rgbaOf(fg, 0.6);
      ctx.font = `${Math.round(12 * dpr)}px "Segoe UI", system-ui, sans-serif`;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      const msg = o.mode === 'record' ? (this._rec ? '当前视窗无有效数据' : '未加载记录') : '等待数据…';
      if (typeof ctx.fillText === 'function') ctx.fillText(msg, px + pw / 2, cy);
      ctx.textAlign = 'left';
      ctx.textBaseline = 'alphabetic';
    }

    // ---- 统计
    let gapCols = 0;
    if (env) for (let c = 0; c < buckets; c++) if (!(env.min[c] === env.min[c])) gapCols++;
    const cv = this._currentView();
    const s = this._stats;
    s.mode = o.mode;
    s.samplesDrawn = view.count;
    s.buckets = buckets;
    s.filtered = filtered;
    s.yMin = hasData ? dataMin : 0;
    s.yMax = hasData ? dataMax : 0;
    s.gapColumns = gapCols;
    s.viewStart = cv.startSec;
    s.viewEnd = cv.startSec + cv.windowSec;
    s.error = '';

    // ---- 全览缩略图（record 模式自动跟随视窗）
    if (this._overview && o.mode === 'record' && this._rec && this._rec.dec) {
      try {
        renderOverview(this._overview, this._rec.dec, {
          windowStart: cv.startSec,
          windowSec: cv.windowSec,
          bg: o.bg,
          fg: o.fg,
        });
      } catch {
        /* 概览失败不影响主图 */
      }
    }
  }

  /** 心电纸网格：1mm 小格 / 5mm 大格，1mV = 10 小格；横线以 0mV 基线为锚 */
  _drawGrid(ctx, px, py, pw, ph, cy, pxPerMv, dpr, fg) {
    let mm = pxPerMv / 10; // 1mm 的设备像素数
    if (!(mm > 0)) mm = 10;
    let mult = 1;
    while (mm * mult < 3 * dpr && mult < 625) mult *= 5; // 太密就放大到 5mm / 25mm
    let step = mm * mult;
    while (pw / step > 320 && mult < 625) {
      mult *= 5;
      step = mm * mult;
    }
    const big = step * 5;
    const cv = this._currentView();

    // 竖线相位：记录模式锚定绝对时间（滚动时网格稳定），live 锚定右边缘
    let x0;
    if (this.opts.mode === 'record' && cv.windowSec > 0) {
      const dt = (step / pw) * cv.windowSec;
      const firstT = Math.ceil(cv.startSec / dt) * dt;
      x0 = px + ((firstT - cv.startSec) / cv.windowSec) * pw;
    } else {
      x0 = px + pw - Math.round((pw - 1) / step) * step;
    }

    const lineSet = (gapPx, color) => {
      ctx.strokeStyle = color;
      ctx.lineWidth = 1;
      ctx.beginPath();
      for (let x = x0; x <= px + pw + 0.5; x += gapPx) {
        const xx = Math.round(x) + 0.5;
        if (xx < px || xx > px + pw) continue;
        ctx.moveTo(xx, py);
        ctx.lineTo(xx, py + ph);
      }
      // 横线以 0mV 基线 (cy) 为锚，向上下对称铺
      for (let y = cy; y <= py + ph + 0.5; y += gapPx) {
        const yy = Math.round(y) + 0.5;
        if (yy > py && yy <= py + ph) {
          ctx.moveTo(px, yy);
          ctx.lineTo(px + pw, yy);
        }
      }
      for (let y = cy - gapPx; y >= py - 0.5; y -= gapPx) {
        const yy = Math.round(y) + 0.5;
        if (yy >= py && yy < py + ph) {
          ctx.moveTo(px, yy);
          ctx.lineTo(px + pw, yy);
        }
      }
      ctx.stroke();
    };

    if (step >= 4 * dpr) lineSet(step, rgbaOf(fg, 0.09));
    lineSet(big, rgbaOf(fg, 0.22));

    // 0mV 基线
    ctx.strokeStyle = rgbaOf(fg, 0.35);
    ctx.lineWidth = 1;
    ctx.beginPath();
    const y0 = Math.round(cy) + 0.5;
    ctx.moveTo(px, y0);
    ctx.lineTo(px + pw, y0);
    ctx.stroke();
  }

  /** 秒 / 毫伏轴标注 */
  _drawAxis(ctx, px, py, pw, ph, cy, pxPerMv, yHalf, dpr, fg) {
    const cv = this._currentView();
    const isRec = this.opts.mode === 'record';
    ctx.font = `${Math.round(10 * dpr)}px "Consolas", "SF Mono", monospace`;
    ctx.fillStyle = rgbaOf(fg, 0.66);
    ctx.textAlign = 'right';
    ctx.textBaseline = 'middle';

    // 毫伏刻度（0 在中间，± 对称）
    const mvStep = niceStep(yHalf / 2.5);
    const nSteps = Math.min(20, Math.ceil(yHalf / mvStep));
    for (let i = -nSteps; i <= nSteps; i++) {
      const val = i * mvStep;
      const y = cy - val * pxPerMv;
      if (y < py + 2 || y > py + ph - 2) continue;
      const yy = Math.round(y) + 0.5;
      ctx.strokeStyle = rgbaOf(fg, 0.3);
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(px - 4 * dpr, yy);
      ctx.lineTo(px, yy);
      ctx.stroke();
      const txt = val === 0 ? '0' : (val > 0 ? '+' : '') + val.toFixed(mvStep < 0.1 ? 2 : 1);
      if (typeof ctx.fillText === 'function') ctx.fillText(txt, px - 6 * dpr, yy);
    }

    // 时间刻度
    const span = cv.windowSec;
    if (!(span > 0)) return;
    const want = Math.max(2, Math.floor(pw / (72 * dpr)));
    const dt = niceStep(span / want);
    ctx.textAlign = 'center';
    ctx.textBaseline = 'top';
    const tick = (rel) => {
      const x = px + (rel / span) * pw;
      if (x < px - 1 || x > px + pw + 1) return;
      const xx = Math.round(x) + 0.5;
      ctx.strokeStyle = rgbaOf(fg, 0.3);
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(xx, py + ph);
      ctx.lineTo(xx, py + ph + 4 * dpr);
      ctx.stroke();
      const label = isRec ? fmtSec(cv.startSec + rel, span) : fmtSec(rel - span, span);
      if (typeof ctx.fillText === 'function') ctx.fillText(label, xx, py + ph + 6 * dpr);
    };
    if (isRec) {
      let t = Math.ceil(cv.startSec / dt) * dt;
      for (let g = 0; t <= cv.startSec + span + 1e-9 && g < 4000; g++, t += dt) tick(t - cv.startSec);
    } else {
      for (let rel = dt; rel <= span + 1e-9; rel += dt) tick(rel);
      tick(0);
    }
    ctx.textAlign = 'left';
    ctx.textBaseline = 'alphabetic';
  }

  /** 右侧 1mV 标尺（高 = 10 个小格，与网格同比例） */
  _drawRuler(ctx, xRight, py, ph, cy, pxPerMv, dpr, fg) {
    const bx = xRight + Math.round(12 * dpr);
    const halfH = Math.min(ph / 2 - 2, pxPerMv / 2);
    if (!(halfH > 4)) return;
    const y1 = Math.round(cy - halfH) + 0.5;
    const y2 = Math.round(cy + halfH) + 0.5;
    ctx.strokeStyle = rgbaOf(fg, 0.8);
    ctx.lineWidth = Math.max(1, Math.round(dpr));
    ctx.beginPath();
    ctx.moveTo(bx, y1);
    ctx.lineTo(bx, y2);
    ctx.moveTo(bx - 4 * dpr, y1);
    ctx.lineTo(bx + 4 * dpr, y1);
    ctx.moveTo(bx - 4 * dpr, y2);
    ctx.lineTo(bx + 4 * dpr, y2);
    const ym = Math.round(cy) + 0.5;
    ctx.moveTo(bx, ym);
    ctx.lineTo(bx + 3 * dpr, ym);
    ctx.stroke();
    ctx.fillStyle = rgbaOf(fg, 0.75);
    ctx.font = `${Math.round(9.5 * dpr)}px "Consolas", monospace`;
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';
    if (typeof ctx.fillText === 'function') ctx.fillText('1mV', bx + 5 * dpr, cy);
    ctx.textBaseline = 'alphabetic';
  }

  /** 左上：心率/导联/电量/状态；右上：视窗范围 */
  _drawTexts(ctx, px, py, pw, dpr, fg) {
    const m = this._meta;
    const cv = this._currentView();
    ctx.font = `${Math.round(11 * dpr)}px "Segoe UI", system-ui, sans-serif`;
    ctx.textBaseline = 'top';
    ctx.textAlign = 'left';
    const y = Math.max(2, py - 14 * dpr);
    let x = px;
    if (m.hr !== null && m.hr > 0) {
      ctx.fillStyle = rgbaOf(fg, 0.95);
      if (typeof ctx.fillText === 'function') ctx.fillText(`HR ${Math.round(m.hr)} bpm`, x, y);
      x += 76 * dpr;
    }
    if (m.leadOff) {
      ctx.fillStyle = '#f59e0b';
      if (typeof ctx.fillText === 'function') ctx.fillText('导联脱落', x, y);
      x += 62 * dpr;
    }
    if (m.battery !== null && m.battery >= 0) {
      ctx.fillStyle = rgbaOf(fg, 0.7);
      if (typeof ctx.fillText === 'function') ctx.fillText(`电量 ${Math.round(m.battery)}%`, x, y);
      x += 62 * dpr;
    }
    if (m.statusText) {
      ctx.fillStyle = rgbaOf(fg, 0.7);
      if (typeof ctx.fillText === 'function') ctx.fillText(m.statusText, x, y);
    }
    // 右上：视窗时间范围
    ctx.textAlign = 'right';
    let info;
    if (this.opts.mode === 'record') {
      const dur = this._rec ? this._rec.durationSec : 0;
      info = `视窗 ${fmtSec(cv.startSec, cv.windowSec)} ~ ${fmtSec(cv.startSec + cv.windowSec, cv.windowSec)} / 共 ${fmtSec(dur, dur)}`;
    } else {
      info = `视窗 ${fmtSec(-cv.windowSec, cv.windowSec)} ~ 0s`;
    }
    ctx.fillStyle = rgbaOf(fg, 0.75);
    if (typeof ctx.fillText === 'function') ctx.fillText(info, px + pw, y);
    ctx.textAlign = 'left';
    ctx.textBaseline = 'alphabetic';
  }
}
