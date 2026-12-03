/**
 * mockdevice.js — 乐普 ER1 心电贴「模拟设备」（浏览器 / Node 双用，零依赖）
 *
 * 职责（严格按 webble/CONTRACT.md §2）：
 *   1. 收下传输层喂进来的**请求帧原始字节**（内部自带 FrameParser，能承受任意切分）；
 *   2. 生成**字节级真实**的响应帧 —— 一律走 core.encodeFrame（正确 CRC8、回显请求的 pkgNo）；
 *   3. 把响应字节**随机切包**（每段 1..chunkSize 字节）异步投递回传输层，另有 ~15% 概率把
 *      「完整的一帧 + 下一帧的前缀」塞进同一个回调（粘包）。默认 pace='fast'：段到期即投
 *      （queueMicrotask 排干，同一轮里并发到达的多个响应会攒在一起，粘包机会与慢速模式一样）；
 *      pace='realistic' 给每段 2..8ms 的虚拟到期时刻（Windows 上 setTimeout 粒度≈15.6ms，
 *      慢速模式仅供压测/演示）。两种节奏都不改随机切包与粘包概率 —— FrameParser 该遇到的
 *      半包/多帧一包一个都不少。
 *
 * 为什么这么麻烦：真实 BLE notify 的边界与协议帧边界完全无关，只有真的拆开/粘上，
 * 才能压测 FrameParser 的半包缓冲与多帧一包路径，而不是让模拟设备礼貌地一帧一帧喂。
 *
 * 波形连续性：master 波形由 core.synthEcg 分段生成，每段都**正好切在整数个心动周期**上
 * （切点相位≈0，此处 QRS/T/P/基线漂移分量都≈0），因此拼接处没有台阶；样本按环形缓冲喂出，
 * 跨响应边界天然连续。上报的 hr 与波形同一位置的心率曲线（68~86，周期 180s 缓慢漂移）一致。
 */

import {
  CMD,
  SAMPLE_RATE,
  encodeFrame,
  FrameParser,
  encodeConfig,
  parseConfig,
  encodeDat,
  synthEcg,
  mulberry32,
  toU8,
  u32le,
} from './er1core.js';

/** 官方真实样本（47min，421090 B，解码 345921 点）——浏览器从 samples/ 取，Node 由调用方注入 */
export const OFFICIAL_SAMPLE = 'R20210930114104.dat';
/** 现造的 30s 合成记录 */
export const SYNTH_SAMPLE = 'R20261018103000.dat';
/** 事件 / 打标文件 */
export const EVENT_SAMPLE = 'E20210930114104.dat';

/** E*.dat 里每条 event 记录的字节数（docs/ble-protocol.md §10.4） */
const EVENT_RECORD = 16;
/** 单包数据上限（模拟设备侧约束，CONTRACT §2） */
export const MOCK_MAX_FILE_CHUNK = 200;

/** 心率漂移：周期 180s，68~86 bpm（波形与上报 hr 同一条曲线） */
const HR_PERIOD_S = 180;
const HR_MID = 77;
const HR_SWING = 9;
/** 导联状态：每 40s 翻 OFF 约 1.5s */
const LEAD_PERIOD_S = 40;
const LEAD_OFF_SEC = 1.5;

/** 一次 tick 里最多排干多少段（防呆上限；正常远小于它） */
const MAX_SEGMENTS_PER_TICK = 128;
/** _pumpTimer 的哨兵值：已用 queueMicrotask 排干，尚未执行 */
const MICRO_SENTINEL = 'microtask';
/**
 * 投递节奏：
 *  - 'fast'（默认）：段之间不加人工延时，到期即投，一个响应帧的几段在同一轮里排干。
 *    否则 Windows 上 setTimeout 实际粒度 ≈15.6ms，一个 208B 文件包要等 2~4 个 tick ≈60ms，
 *    421090B 的官方样本（2105 个响应）要 2 分钟 —— 浏览器里完全没法看。
 *  - 'realistic'：每段 2..8ms 虚拟到期，模拟真实 BLE notify 的节奏（会慢，仅供压测/演示慢速网络）。
 * 显式传 opts.chunkDelayMs 时以上面两者为准。
 */
const PACE_DELAYS = { fast: [0, 0], realistic: [2, 8] };

// ---------------------------------------------------------------- 小工具

function randInt(rnd, lo, hi) {
  return lo + Math.floor(rnd() * (hi - lo + 1));
}

function concatBytes(list) {
  let n = 0;
  for (const b of list) n += b.length;
  const out = new Uint8Array(n);
  let off = 0;
  for (const b of list) {
    out.set(b, off);
    off += b.length;
  }
  return out;
}

function putU32(u8, off, v) {
  const x = v >>> 0;
  u8[off] = x & 0xff;
  u8[off + 1] = (x >>> 8) & 0xff;
  u8[off + 2] = (x >>> 16) & 0xff;
  u8[off + 3] = (x >>> 24) & 0xff;
}

/**
 * 真机 READ_FILE_LIST 每条名字只有 16 B，装不下 ".dat" 后缀（真机返回的是
 * `R20261018103000` 这样的 15 字符名，见 notes §9.1）。这里统一用「去掉扩展名、截 16 字节」
 * 的口径做匹配，于是 `downloadFile('R20210930114104.dat')` 与 `downloadFile('R20210930114104')`
 * 都能命中同一个文件。
 */
export function wireName(name) {
  return String(name == null ? '' : name)
    .replace(/\0+$/g, '')
    .trim()
    .replace(/\.[A-Za-z0-9]{1,6}$/, '')
    .slice(0, 16);
}

function nameField(name) {
  const out = new Uint8Array(16);
  const b = new TextEncoder().encode(wireName(name));
  out.set(b.subarray(0, 16), 0);
  return out;
}

/** 8 字节窥探 pkgNo（回显请求用）；请求帧一定完整（传输层按帧写） */
function peekPkgNo(frame) {
  return frame ? frame.pkgNo & 0xff : 0;
}

// ---------------------------------------------------------------- 默认文件集

/**
 * 默认 3 个模拟文件。
 * @param {{samplesBase?:string, fetchImpl?:Function, readSampleFile?:Function}} opts
 * @returns {{name:string, loader:() => Promise<Uint8Array>}[]}
 */
export function defaultMockFiles(opts = {}) {
  const samplesBase = opts.samplesBase ?? 'samples/';
  const readSampleFile = typeof opts.readSampleFile === 'function' ? opts.readSampleFile : null;
  const fetchImpl =
    typeof opts.fetchImpl === 'function'
      ? opts.fetchImpl
      : typeof globalThis.fetch === 'function'
        ? globalThis.fetch.bind(globalThis)
        : null;

  return [
    {
      name: OFFICIAL_SAMPLE,
      // 官方真实样本：Node 下由调用方注入读取函数，浏览器里从 samples/ fetch
      loader: async () => {
        if (readSampleFile) {
          const b = await readSampleFile(OFFICIAL_SAMPLE);
          if (!b) throw new Error(`readSampleFile('${OFFICIAL_SAMPLE}') 返回空`);
          return toU8(b);
        }
        if (!fetchImpl) {
          throw new Error(
            `无法加载官方样本 ${OFFICIAL_SAMPLE}：当前环境没有 fetch。` +
              `Node 下请传 opts.readSampleFile(name) 注入字节，浏览器下需能 fetch ${samplesBase}${OFFICIAL_SAMPLE}`,
          );
        }
        const url = samplesBase + OFFICIAL_SAMPLE;
        let res;
        try {
          res = await fetchImpl(url);
        } catch (e) {
          throw new Error(
            `加载官方样本失败：fetch('${url}') 出错（${e && e.message}）。` +
              `浏览器里请确认 samples/ 目录可访问；Node 下请改用 opts.readSampleFile(name) 注入字节`,
          );
        }
        if (!res || res.ok === false) {
          throw new Error(
            `加载官方样本失败（HTTP ${res && res.status}）：${url}。` +
              `请确认 samples/ 里有该文件，或把 opts.samplesBase 指向正确目录`,
          );
        }
        const ab = typeof res.arrayBuffer === 'function' ? await res.arrayBuffer() : res;
        return toU8(ab);
      },
    },
    {
      name: SYNTH_SAMPLE,
      // 现造 30s 合成记录（encodeDat 是 decodeDat 的严格逆运算）
      loader: async () => encodeDat(synthEcg(30, 74, 7)),
    },
    {
      name: EVENT_SAMPLE,
      loader: async () => buildEventFile(),
    },
  ];
}

/**
 * 造一个 E*.dat 事件文件（docs/ble-protocol.md §10.4）：
 *   [0]=fileVersion, [1]=fileType, [8:10]=deviceModel(u16 LE)，
 *   之后每 16 B 一条 Event：tagIndex = u32 LE[0:4]，tagType = u16 LE[4:6]，其余 0。
 * 只要求字节合理、可下载保存（fileType 的具体取值官方未展开，这里取 2 并在注释里标注）。
 */
export function buildEventFile(opts = {}) {
  const seconds = opts.seconds ?? [12, 300, 620, 905, 1340, 1780, 2210, 2700];
  const types = opts.types ?? [1, 2, 1, 3, 1, 2, 1, 3];
  const out = new Uint8Array(10 + seconds.length * EVENT_RECORD);
  out[0] = 1; // fileVersion
  out[1] = 2; // fileType：〔未核实〕取 2
  out[8] = 0x00; // deviceModel u16 LE = 0x0300
  out[9] = 0x03;
  for (let i = 0; i < seconds.length; i++) {
    const off = 10 + i * EVENT_RECORD;
    putU32(out, off, Math.round(seconds[i] * SAMPLE_RATE));
    const t = (types[i] ?? 1) & 0xffff;
    out[off + 4] = t & 0xff;
    out[off + 5] = (t >>> 8) & 0xff;
    // off+6 .. off+15 全 0（保留位）
  }
  return out;
}

// ---------------------------------------------------------------- master 波形

/**
 * 用 core.synthEcg 拼出一段「无限可循环」的长信号：
 * 每段 10s，段内 bpm 恒定 = 77 + 9*sin(2πt/180)；每段都切在整数个心动周期上，
 * 使切点相位≈0（该相位处 ECG 各分量都≈0），因此拼接处只有 ≤3 LSB 的随机噪声差，没有台阶。
 * 总长约 180s（一个完整漂移周期），首尾心率也接得上，可以环形复用。
 */
function buildMasterWave(seed) {
  const parts = [];
  let tSec = 0;
  let guard = 0;
  while (tSec < HR_PERIOD_S && guard++ < 64) {
    const bpm = HR_MID + HR_SWING * Math.sin((2 * Math.PI * tSec) / HR_PERIOD_S);
    const period = (60 / bpm) * SAMPLE_RATE; // 每搏采样数（非整数）
    const raw = synthEcg(10, bpm, seed + Math.round(tSec));
    // 只取整数个周期 → 段尾相位≈0，与下一段段首（相位 0）对齐
    const beats = Math.max(1, Math.floor(raw.length / period));
    const cut = Math.min(raw.length, Math.round(beats * period));
    parts.push(raw.subarray(0, cut));
    tSec += cut / SAMPLE_RATE;
  }
  return concatBytes(parts);
}

// ---------------------------------------------------------------- MockDevice

export class MockDevice {
  /**
   * @param {object} [opts]
   * @param {string} [opts.name]
   * @param {number} [opts.rtPoints=25]   每次 GET_RT_DATA 返回的样本数上限
   * @param {number} [opts.chunkSize=137] 单次投递的最大字节数
   * @param {'fast'|'realistic'} [opts.pace='fast'] 投递节奏（见 PACE_DELAYS 注释）
   * @param {[number,number]} [opts.chunkDelayMs] 显式指定段间虚拟延时（覆盖 pace），realistic 默认为 [2,8]
   * @param {number} [opts.glueProbability=0.15] 粘包概率
   * @param {number} [opts.timeScale=1] 设备时间加速倍率（仅测试用：让 recordTime/电量/导联翻转快点走）
   * @param {{name:string, bytes?:Uint8Array, loader?:Function}[]} [opts.files]
   */
  constructor(opts = {}) {
    this._name = opts.name ?? 'ER1 0300（模拟）';
    this._rtPoints = Math.max(1, Math.min(255, opts.rtPoints ?? 25));
    this._chunkSize = Math.max(1, opts.chunkSize ?? 137);
    const pace = opts.pace ?? 'fast';
    if (!PACE_DELAYS[pace]) throw new Error(`mockdevice: pace 只能是 'fast' 或 'realistic'，收到 ${pace}`);
    this._pace = pace;
    const cd = Array.isArray(opts.chunkDelayMs) ? opts.chunkDelayMs : PACE_DELAYS[pace];
    this._delayLo = Math.max(0, Number(cd[0]) || 0);
    this._delayHi = Math.max(this._delayLo, Number(cd[1]) || this._delayLo);
    this._glueProbability = opts.glueProbability ?? 0.15;
    this._timeScale = opts.timeScale ?? 1;
    this._seed = opts.seed ?? 20261018;
    this._rnd = mulberry32((this._seed ^ 0x9e3779b9) >>> 0);

    const files = opts.files ?? defaultMockFiles(opts);
    this._files = files.map((f) => {
      if (!f || !f.name) throw new Error('mockdevice: files 每一项都需要 name');
      const loader =
        typeof f.loader === 'function'
          ? f.loader
          : typeof f.bytes !== 'undefined'
            ? async () => toU8(f.bytes)
            : null;
      if (!loader) throw new Error(`mockdevice: 文件 ${f.name} 需要 bytes 或 loader`);
      return { name: String(f.name), loader };
    });

    /** 模拟设备自己的「寄存器」 */
    this._config = {
      hrHighSwitch: true,
      batSwitch: true,
      waveSwitch: true,
      axisSwitch: false,
      eventSwitch: true,
      hrLowSwitch: false,
      hrHigh1: 120,
      hrHigh2: 140,
      hrLow: 30,
    };
    this._vibrate = [0, 120, 140];
    this._wave = buildMasterWave(this._seed);
    this._rtIndex = 0;
    this._axis = { t: 0 };

    // 投递 / 状态
    this._connected = false;
    this._t0 = 0;
    this._sink = null;
    this._reqParser = new FrameParser();
    this._out = new Uint8Array(0);
    this._frameEnds = [];
    this._pumpTimer = null;
    this._nextDueAt = 0; // 下一段的“到期时刻”（见 _pumpOnce 注释）
    this._openFile = null;
    this._fileLoads = new Map();
    this._sinkCbs = new Set();
    this._logCbs = new Set();

    this._stats = {
      requests: 0,
      responses: 0,
      chunks: 0,
      glued: 0,
      bytesOut: 0,
      pkgTypeErrors: 0,
    };
  }

  get name() {
    return this._name;
  }
  get connected() {
    return this._connected;
  }
  get rtPoints() {
    return this._rtPoints;
  }
  get chunkSize() {
    return this._chunkSize;
  }
  /** master 波形（Int16Array）——测试用它做逐点比对 */
  get waveBuffer() {
    return this._wave;
  }
  /** 已经喂出去的样本总数（绝对计数，不取模） */
  get rtIndex() {
    return this._rtIndex;
  }
  get stats() {
    return this._stats;
  }
  /** 文件清单（只读视图） */
  get fileNames() {
    return this._files.map((f) => f.name);
  }

  /** 传输层注册接收回调；返回解除函数 */
  setSink(fn) {
    if (typeof fn !== 'function') throw new Error('MockDevice.setSink 需要函数');
    this._sinkCbs.add(fn);
    this._sink = (chunk) => {
      for (const cb of [...this._sinkCbs]) {
        try {
          cb(chunk);
        } catch (e) {
          this._log('error', `模拟设备投递回调异常：${e && e.message}`);
        }
      }
    };
    return () => {
      this._sinkCbs.delete(fn);
      if (!this._sinkCbs.size) this._sink = null;
    };
  }

  /** 收到设备的 info/error 日志（传输层转发到 Transport.onLog） */
  onLog(cb) {
    this._logCbs.add(cb);
    return () => this._logCbs.delete(cb);
  }

  /** 连接即可用，不需要任何权限 */
  async connect() {
    if (this._pumpTimer) {
      clearTimeout(this._pumpTimer); // 可能是 microtask 哨兵，clearTimeout 对它无副作用
      this._pumpTimer = null;
    }
    this._connected = true;
    this._t0 = Date.now();
    this._reqParser = new FrameParser();
    this._rtIndex = 0;
    this._openFile = null;
    this._out = new Uint8Array(0);
    this._frameEnds = [];
    this._nextDueAt = 0;
    return this;
  }

  /** 断开；停掉所有投递定时器 */
  async disconnect() {
    this._connected = false;
    if (this._pumpTimer) {
      clearTimeout(this._pumpTimer);
      this._pumpTimer = null;
    }
    this._out = new Uint8Array(0);
    this._frameEnds = [];
    this._nextDueAt = 0;
    this._openFile = null;
  }

  /** 传输层把 write() 的原始字节喂进来 */
  pushRequest(bytes) {
    const u = toU8(bytes);
    if (!this._connected) return;
    for (const frame of this._reqParser.feed(u)) {
      this._stats.requests++;
      // 故意不 await：多条请求可以并发在途（真实 BLE 也允许）
      this._handle(frame);
    }
  }

  // ------------------------------------------------------------ 内部

  _log(dir, text) {
    for (const cb of [...this._logCbs]) {
      try {
        cb({ dir, text });
      } catch {
        /* 日志回调异常忽略 */
      }
    }
  }

  async _handle(frame) {
    let res;
    try {
      res = await this._respond(frame);
    } catch (e) {
      this._log('error', `模拟设备处理 cmd=0x${frame.cmd.toString(16)} 失败：${e && e.message}`);
      res = { pkgType: 0xff, content: new Uint8Array(0) };
    }
    if (!this._connected) return;
    if (res.pkgType !== 1) this._stats.pkgTypeErrors++;
    const bytes = encodeFrame(frame.cmd, res.content ?? new Uint8Array(0), {
      pkgType: res.pkgType ?? 1,
      pkgNo: peekPkgNo(frame),
    });
    this._enqueue(bytes);
  }

  async _respond(frame) {
    const cmd = frame.cmd;
    switch (cmd) {
      case CMD.GET_INFO:
        return { pkgType: 1, content: this._infoContent() };
      case CMD.GET_CONFIG:
        return { pkgType: 1, content: encodeConfig(this._config) };
      case CMD.SET_CONFIG: // 0x04：12B = 配置；3B = 振动（两个命令字相同）
        if (frame.content.length >= 12) {
          const cfg = parseConfig(frame.content);
          this._config = {
            hrHighSwitch: cfg.hrHighSwitch,
            batSwitch: cfg.batSwitch,
            waveSwitch: cfg.waveSwitch,
            axisSwitch: cfg.axisSwitch,
            eventSwitch: cfg.eventSwitch,
            hrLowSwitch: cfg.hrLowSwitch,
            hrHigh1: cfg.hrHigh1,
            hrHigh2: cfg.hrHigh2,
            hrLow: cfg.hrLow,
          };
        } else {
          this._vibrate = [frame.content[0] ?? 0, frame.content[1] ?? 0, frame.content[2] ?? 0];
        }
        return { pkgType: 1, content: new Uint8Array(0) };
      case CMD.GET_RT_DATA:
        return { pkgType: 1, content: this._rtContent(frame) };
      case CMD.GET_RT_AXIS:
        return { pkgType: 1, content: this._axisContent() };
      case CMD.STOP_ECG:
      case CMD.SET_TIME:
      case CMD.RESET:
      case CMD.FACTORY_RESET:
      case CMD.FACTORY_RESET_ALL:
        return { pkgType: 1, content: new Uint8Array(0) };
      case CMD.ECHO:
        return { pkgType: 1, content: frame.content.slice() };
      case CMD.GET_FILE_LIST:
        return { pkgType: 1, content: this._fileListContent() };
      case CMD.READ_FILE_START:
        return await this._readFileStart(frame);
      case CMD.READ_FILE_DATA:
        return this._readFileData(frame);
      case CMD.READ_FILE_END:
        this._openFile = null;
        return { pkgType: 1, content: new Uint8Array(0) };
      default:
        return { pkgType: 0xfd, content: new Uint8Array(0) }; // 不支持
    }
  }

  /** GET_INFO：content ≥ 48 B，parseInfo 能解出 hw 'A' / fw 2.0.0 / branch '0300' / SN ER1MOCK0001 */
  _infoContent() {
    const c = new Uint8Array(56);
    c[0] = 0x41; // 'A'
    // fwVersion = [c4,c3,c2,c1].join('.') → 2.0.0
    c[1] = 0;
    c[2] = 0;
    c[3] = 0;
    c[4] = 2;
    // btlVersion = [c8,c7,c6,c5].join('.') → 1.0.0
    c[5] = 0;
    c[6] = 0;
    c[7] = 0;
    c[8] = 1;
    // branchCode：UTF-8，NUL 补齐
    c.set(new TextEncoder().encode('0300'), 9);
    c[17] = 1; // fileVersion
    c[18] = 0x01; // projectUid
    c[19] = 0x02;
    c[20] = 0x2c; // deviceType u16 LE = 300
    c[21] = 0x01;
    c[22] = 1; // protocolVersion 1.0
    c[23] = 0;
    const d = new Date();
    c[24] = d.getFullYear() & 0xff; // 设备时间 = 当前时间
    c[25] = (d.getFullYear() >> 8) & 0xff;
    c[26] = d.getMonth() + 1;
    c[27] = d.getDate();
    c[28] = d.getHours();
    c[29] = d.getMinutes();
    c[30] = d.getSeconds();
    c[31] = 500 & 0xff; // protocolMaxLen u16 LE = 500
    c[32] = (500 >> 8) & 0xff;
    const sn = new TextEncoder().encode('ER1MOCK0001');
    c[37] = sn.length; // 11
    c.set(sn, 38);
    return c;
  }

  _elapsedSec() {
    if (!this._connected) return 0;
    return ((Date.now() - this._t0) / 1000) * this._timeScale;
  }

  /** 与波形同源的瞬时心率：68~86，周期 180s */
  _hrAt(pos) {
    const tSec = pos / SAMPLE_RATE;
    return Math.round(HR_MID + HR_SWING * Math.sin((2 * Math.PI * tSec) / HR_PERIOD_S));
  }

  /** sysFlag：bit3 = 导联 ON（每 ~40s 翻 OFF 约 1.5s），bit6-7 = 电池状态 0（使用中） */
  _sysFlag(elapsed) {
    const cyc = elapsed % LEAD_PERIOD_S;
    const leadOn = !(cyc >= LEAD_PERIOD_S - LEAD_OFF_SEC);
    return leadOn ? 0x08 : 0x00;
  }

  /** 电量 94% 起缓慢下降（每 30 设备秒 1%），最低 20% */
  _battery(elapsed) {
    return Math.max(20, Math.min(100, 94 - Math.floor(elapsed / 30)));
  }

  /** RT_DATA：20B RtParam + [u16 点数][int16 × N] */
  _rtContent(frame) {
    const req = frame.content.length ? frame.content[0] : this._rtPoints;
    const n = Math.max(1, Math.min(this._rtPoints, req || this._rtPoints));
    const len = this._wave.length;
    const pos = ((this._rtIndex % len) + len) % len;
    const elapsed = this._elapsedSec();

    const out = new Uint8Array(22 + n * 2);
    const hr = this._hrAt(pos);
    out[0] = hr & 0xff;
    out[1] = (hr >> 8) & 0xff;
    out[2] = this._sysFlag(elapsed);
    out[3] = this._battery(elapsed);
    putU32(out, 4, Math.round(elapsed)); // recordTime：随连接时长增长
    out[8] = 0x02; // runStatus：bit1 recordTime 有效 + 低 4 位 2 = 记录中
    putU32(out, 9, pos); // firstIndex = 本次首样本在记录里的下标
    out[20] = n & 0xff;
    out[21] = (n >> 8) & 0xff;
    for (let i = 0; i < n; i++) {
      const v = this._wave[(pos + i) % len] & 0xffff;
      out[22 + i * 2] = v & 0xff;
      out[23 + i * 2] = (v >> 8) & 0xff;
    }
    this._rtIndex += n;
    return out;
  }

  /** RT_AXIS：6 B = 3 × int16 LE（App 只展示 hex，CONTRACT §2 定为 6 B） */
  _axisContent() {
    const t = (this._axis.t += 0.05);
    const vals = [
      Math.round(120 * Math.sin(t)),
      Math.round(90 * Math.cos(t * 0.7)),
      Math.round(980 + 40 * Math.sin(t * 1.3)),
    ];
    const out = new Uint8Array(6);
    for (let i = 0; i < 3; i++) {
      const v = vals[i] & 0xffff;
      out[i * 2] = v & 0xff;
      out[i * 2 + 1] = (v >> 8) & 0xff;
    }
    return out;
  }

  /** 文件列表：[count][count × 16B 名字] */
  _fileListContent() {
    const out = new Uint8Array(1 + this._files.length * 16);
    out[0] = this._files.length;
    this._files.forEach((f, i) => out.set(nameField(f.name), 1 + i * 16));
    return out;
  }

  async _readFileStart(frame) {
    const c = frame.content;
    const name = wireName(new TextDecoder('utf-8', { fatal: false }).decode(toU8(c).subarray(0, 16)));
    const entry = this._files.find((f) => wireName(f.name) === name);
    if (!entry) {
      this._log('info', `READ_FILE_START：没有文件 ${name}`);
      return { pkgType: 0xe0, content: new Uint8Array(0) }; // NotFound
    }
    let bytes;
    try {
      bytes = await this._loadFile(entry);
    } catch (e) {
      return { pkgType: 0xe1, content: new Uint8Array(0) }; // OpenFailed
    }
    this._openFile = { name: entry.name, bytes, size: bytes.length };
    const out = new Uint8Array(4);
    putU32(out, 0, bytes.length); // u32 LE 文件总大小
    return { pkgType: 1, content: out };
  }

  _readFileData(frame) {
    const offset = frame.content.length >= 4 ? u32le(frame.content, 0) : 0;
    const f = this._openFile;
    if (!f) return { pkgType: 0xe0, content: new Uint8Array(0) }; // 没先 START
    if (offset >= f.size) return { pkgType: 0xe2, content: new Uint8Array(0) }; // 越界 → ReadFailed
    const end = Math.min(f.size, offset + MOCK_MAX_FILE_CHUNK);
    return { pkgType: 1, content: f.bytes.slice(offset, end) };
  }

  _loadFile(entry) {
    if (!this._fileLoads.has(entry.name)) {
      const p = Promise.resolve()
        .then(() => entry.loader())
        .then((b) => toU8(b))
        .catch((e) => {
          this._log('error', `加载模拟文件 ${entry.name} 失败：${e && e.message}`);
          throw e;
        });
      this._fileLoads.set(entry.name, p);
    }
    return this._fileLoads.get(entry.name);
  }

  // ------------------------------------------------------------ 异步投递（切包 / 粘包）

  _enqueue(bytes) {
    if (!bytes.length) return;
    this._out = this._out.length ? concatBytes([this._out, bytes]) : bytes;
    this._frameEnds.push(this._out.length); // 这一帧在 _out 里的结束偏移
    this._stats.responses++;
    if (!this._nextDueAt) this._nextDueAt = Date.now() + randInt(this._rnd, this._delayLo, this._delayHi);
    this._schedulePump();
  }

  /**
   * 排下一次投递：
   *   - 已到期（fast 默认）→ 用 queueMicrotask 排干。**不能同步排干**：并发在途的几个请求
   *     会在同一轮 microtask 里陆续入队，攒在一起才有机会触发粘包；同步排干会让每个响应
   *     刚入队就被单独投出去，粘包路径永远走不到。
   *   - 未到期（realistic）→ setTimeout(max(1, 剩余))，到点后把已到期的段一次排干。
   */
  _schedulePump() {
    if (this._pumpTimer) return;
    if (this._nextDueAt - Date.now() <= 0) {
      this._pumpTimer = MICRO_SENTINEL;
      queueMicrotask(() => {
        if (this._pumpTimer !== MICRO_SENTINEL) return; // 已被 disconnect 取消
        this._pumpTimer = null;
        this._pumpOnce();
      });
      return;
    }
    this._pumpTimer = setTimeout(() => {
      this._pumpTimer = null;
      this._pumpOnce();
    }, Math.max(1, this._nextDueAt - Date.now()));
  }

  /**
   * 投递循环：
   *   - 每段的**到期时刻**按 chunkDelayMs 往前推（fast 默认 0ms，realistic 为 2..8ms）；
   *   - 一个 tick 内把「所有已到期的段」全部排干（上限 MAX_SEGMENTS_PER_TICK），
   *     而不是一 tick 一段 —— 定时器粒度（Windows≈15.6ms）不再被乘到每一段上；
   *   - 随机切包与 ~15% 粘包完全保留：段的长度随机、粘包会把「完整一帧 + 下一帧前缀」
   *     塞进同一个回调，FrameParser 该遇到的半包/多帧一包一个都不少。
   */
  _pumpOnce() {
    if (!this._connected || !this._sink) {
      this._out = new Uint8Array(0);
      this._frameEnds = [];
      this._nextDueAt = 0;
      return;
    }
    const now = Date.now();
    let drained = 0;
    while (this._out.length && this._nextDueAt <= now && drained < MAX_SEGMENTS_PER_TICK) {
      // 随机切包：1..chunkSize 字节
      let n = randInt(this._rnd, 1, this._chunkSize);
      // ~15% 概率粘包：让这一段跨过帧边界，一个回调里带上「完整的一帧 + 下一帧的前缀」。
      // 顺序请求（发一帧等一帧）时队列里只有一帧，粘包只会在并发请求时出现 —— 与真实 BLE 一致。
      if (this._frameEnds.length >= 2 && this._rnd() < this._glueProbability) {
        n = this._frameEnds[0] + randInt(this._rnd, 1, this._chunkSize);
        this._stats.glued++;
      }
      n = Math.min(n, this._out.length);
      const packet = this._out.subarray(0, n);
      this._out = this._out.subarray(n);
      this._frameEnds = this._frameEnds.map((e) => e - n).filter((e) => e > 0);
      this._stats.chunks++;
      this._stats.bytesOut += packet.length;
      this._sink(packet);
      this._nextDueAt += randInt(this._rnd, this._delayLo, this._delayHi);
      drained++;
    }
    if (this._out.length) this._schedulePump();
    else this._nextDueAt = 0;
  }
}

export function createMockDevice(opts = {}) {
  return new MockDevice(opts);
}
