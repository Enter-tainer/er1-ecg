/**
 * er1core.js — 乐普 ER1 心电贴协议核心（浏览器/Node 双用，无依赖）
 *
 * 覆盖：
 *  - 0xA5 帧 组包/拆包/CRC8
 *  - 命令构造（GET_INFO / RT / 文件 / 配置 / 对时 / 复位 ...）
 *  - 响应解析（设备信息 / 实时参数+波形 / 文件列表）
 *  - .dat 文件解码（差分状态机 + CRC-16/CCITT-FALSE + 尾部）
 *  - .dat 编码（自测/造样例用，是解码的严格逆运算）
 *
 * 来源：com.lepu.lepucare v2.8.0 反编译 + 官方 lepu-blepro-1.4.3.aar +
 *       官方 3 份真实 ER1 .dat 样本验证（解码样本数 = recordingTime×125）。
 */

export const UUID = {
  service: '14839ac4-7d7e-415c-9a42-167340cf2339',
  write: '8b00ace7-eb0b-49b0-bbe9-9aee0a26e1a3',
  notify: '0734594a-a8e7-4b1a-a6b1-cd5243059a57',
};

export const MV_PER_LSB = 1806.3 / 732119.04; // ≈ 0.00246717 mV
export const SAMPLE_RATE = 125;
export const DAT_MAGIC = 0xa55a0438;

/**
 * 无效点哨兵 = 0x7FFF（32767）。
 * 依据：① App 反编译 `Er3PageFilterEcgViewBg.NULL_VALUE = 32767`，所有 FilterEcgView
 * 绘制时 `if (sample != Short.MAX_VALUE)` 直接跳过；② Python 参考实现
 * `er1lib.ecg.adc_to_mv` 把 0x7FFF 特判为 0.0 mV；③ 尾部 padding 就是连续 0x7FFF。
 * 真实 24h 样本里 mid-file 也存在（1549 / 3545 个），若按 ×0.0024672 折算会得到
 * 80.84 mV 的满量程假尖峰，所以 mv 侧必须特判（raw samples 保持原值不动）。
 */
export const INT16_NULL = 32767;

/** 命令字 */
export const CMD = {
  GET_CONFIG: 0x00,
  GET_RT_DATA: 0x03,
  SET_CONFIG: 0x04,
  SET_VIBRATE: 0x04,
  STOP_ECG: 0x05,
  GET_RT_AXIS: 0x09,
  ECHO: 0xe0,
  GET_INFO: 0xe1,
  RESET: 0xe2,
  FACTORY_RESET: 0xe3,
  BURN_FACTORY_INFO: 0xea,
  BURN_LOCK_FLASH: 0xeb,
  SET_TIME: 0xec,
  FACTORY_RESET_ALL: 0xee,
  GET_FILE_LIST: 0xf1,
  READ_FILE_START: 0xf2,
  READ_FILE_DATA: 0xf3,
  READ_FILE_END: 0xf4,
};

/** pkgType（响应第 4 字节）1=成功，其余是错误码 */
export const PKG_TYPE = {
  1: '成功',
  0xe0: '未找到（NotFound）',
  0xe1: '打开失败（OpenFailed）',
  0xe2: '读取失败（ReadFailed）',
  0xe3: '写入失败（WriteFailed）',
  0xf1: '读文件列表失败',
  0xfb: '设备被占用',
  0xfc: '格式错误',
  0xfd: '不支持',
  0xff: '通用错误',
  0xcc: '帧头错误',
  0xcd: 'CRC 错误',
};

/** 运行状态（RtParam.runStatus 低 4 位） */
export const CUR_STATUS = [
  '空闲待机（导联脱落）',
  '测量准备',
  '记录中',
  '分析存储中',
  '已存储成功',
  '少于 30s 未保存',
  '复测中',
  '导联脱落（lead off）',
];

// ---------------------------------------------------------------- 基础工具

export function toU8(x) {
  if (x instanceof Uint8Array) return x;
  if (x instanceof ArrayBuffer) return new Uint8Array(x);
  if (ArrayBuffer.isView(x)) return new Uint8Array(x.buffer, x.byteOffset, x.byteLength);
  return new Uint8Array(x);
}

export function hex(u8, sep = ' ') {
  return Array.from(toU8(u8), (b) => b.toString(16).padStart(2, '0').toUpperCase()).join(sep);
}

export function u16le(u8, off = 0) {
  return u8[off] | (u8[off + 1] << 8);
}
export function u32le(u8, off = 0) {
  return (u8[off] | (u8[off + 1] << 8) | (u8[off + 2] << 16) | (u8[off + 3] << 24)) >>> 0;
}
export function i16le(u8, off = 0) {
  const v = u16le(u8, off);
  return v & 0x8000 ? v - 0x10000 : v;
}

/** CRC-8/ATM：poly=0x07, init=0, 无反射。覆盖「整帧去掉最后 1 字节」 */
export function crc8(u8) {
  let c = 0;
  for (const b of toU8(u8)) {
    c ^= b;
    for (let i = 0; i < 8; i++) c = c & 0x80 ? ((c << 1) ^ 0x07) & 0xff : (c << 1) & 0xff;
  }
  return c;
}

/** CRC-16/CCITT-FALSE：poly=0x1021, init=0xFFFF。用于 .dat 的 dataCrc */
export function crc16ccitt(u8) {
  let c = 0xffff;
  for (const b of toU8(u8)) {
    c ^= b << 8;
    for (let i = 0; i < 8; i++) c = c & 0x8000 ? ((c << 1) ^ 0x1021) & 0xffff : (c << 1) & 0xffff;
  }
  return c;
}

// ---------------------------------------------------------------- 帧

let pkgNoCounter = 0;
export function nextPkgNo() {
  pkgNoCounter = (pkgNoCounter + 1) & 0xff;
  return pkgNoCounter;
}
export function resetPkgNo(v = 0) {
  pkgNoCounter = v & 0xff;
}

/**
 * 组一帧：A5 | cmd | ~cmd | pkgType | pkgNo | len(LE16) | content | CRC8
 */
export function encodeFrame(cmd, content = [], opts = {}) {
  const c = toU8(content);
  const pkgType = opts.pkgType ?? 0;
  const pkgNo = opts.pkgNo ?? nextPkgNo();
  const frame = new Uint8Array(8 + c.length);
  frame[0] = 0xa5;
  frame[1] = cmd & 0xff;
  frame[2] = ~cmd & 0xff;
  frame[3] = pkgType & 0xff;
  frame[4] = pkgNo & 0xff;
  frame[5] = c.length & 0xff;
  frame[6] = (c.length >> 8) & 0xff;
  frame.set(c, 7);
  frame[7 + c.length] = crc8(frame.subarray(0, 7 + c.length));
  return frame;
}

/**
 * 流式拆帧（处理 BLE notify 的任意切分/合并）。
 * 用法：const p = new FrameParser(); for (const f of p.feed(bytes)) ...
 */
export class FrameParser {
  constructor() {
    this.buf = new Uint8Array(0);
    this.crcError = 0;
    this.dropped = 0;
  }
  feed(chunk) {
    const c = toU8(chunk);
    const merged = new Uint8Array(this.buf.length + c.length);
    merged.set(this.buf, 0);
    merged.set(c, this.buf.length);
    this.buf = merged;
    const out = [];
    let i = 0;
    while (i + 8 <= this.buf.length) {
      if (this.buf[i] !== 0xa5 || this.buf[i + 1] !== (~this.buf[i + 2] & 0xff)) {
        i++;
        this.dropped++;
        continue;
      }
      const len = u16le(this.buf, i + 5);
      const total = 8 + len;
      if (i + total > this.buf.length) break; // 等下一包
      const raw = this.buf.subarray(i, i + total);
      const crc = crc8(raw.subarray(0, 7 + len));
      if (crc === raw[7 + len]) {
        out.push(decodeFrame(raw));
      } else {
        this.crcError++;
      }
      i += total;
    }
    this.buf = this.buf.subarray(i);
    return out;
  }
  reset() {
    this.buf = new Uint8Array(0);
  }
}

export function decodeFrame(raw) {
  const u = toU8(raw);
  const len = u16le(u, 5);
  const content = u.subarray(7, 7 + len);
  return {
    raw: u,
    cmd: u[1],
    pkgType: u[3],
    pkgNo: u[4],
    len,
    content,
    ok: u[3] === 1,
    hex: hex(u),
  };
}

// ---------------------------------------------------------------- 命令构造

export const build = {
  getInfo: () => encodeFrame(CMD.GET_INFO),
  getConfig: () => encodeFrame(CMD.GET_CONFIG),
  // 3 字节：官方 SDK 的「心率提醒」写法（vibration + threshold1 + threshold2）
  setVibrate: (enabled, t1, t2) =>
    encodeFrame(CMD.SET_VIBRATE, [enabled ? 1 : 0, t1 & 0xff, t2 & 0xff]),
  // 12 字节：LepuCare 2.8.0 的测量配置（bit0..5 开关 + 3 个阈值 + 8B 0）
  setConfig: (cfg) => encodeFrame(CMD.SET_CONFIG, encodeConfig(cfg)),
  getRtData: (n = 125) => encodeFrame(CMD.GET_RT_DATA, [n & 0xff]),
  getRtAxis: () => encodeFrame(CMD.GET_RT_AXIS),
  stopEcg: () => encodeFrame(CMD.STOP_ECG),
  echo: (data = []) => encodeFrame(CMD.ECHO, data),
  reset: () => encodeFrame(CMD.RESET),
  factoryReset: () => encodeFrame(CMD.FACTORY_RESET),
  factoryResetAll: () => encodeFrame(CMD.FACTORY_RESET_ALL),
  syncTime: (d = new Date()) => encodeFrame(CMD.SET_TIME, encodeTime(d)),
  getFileList: () => encodeFrame(CMD.GET_FILE_LIST),
  readFileStart: (name, offset = 0) => {
    const nb = new TextEncoder().encode(String(name).slice(0, 16));
    const c = new Uint8Array(20);
    c.set(nb.subarray(0, 16), 0);
    c[16] = offset & 0xff;
    c[17] = (offset >> 8) & 0xff;
    c[18] = (offset >> 16) & 0xff;
    c[19] = (offset >> 24) & 0xff;
    return encodeFrame(CMD.READ_FILE_START, c);
  },
  readFileData: (offset = 0) =>
    encodeFrame(CMD.READ_FILE_DATA, [
      offset & 0xff,
      (offset >> 8) & 0xff,
      (offset >> 16) & 0xff,
      (offset >> 24) & 0xff,
    ]),
  readFileEnd: () => encodeFrame(CMD.READ_FILE_END),
};

/** TimeData: year(LE16), month, day, hour, minute, second */
export function encodeTime(d = new Date()) {
  const y = d.getFullYear();
  return new Uint8Array([
    y & 0xff,
    (y >> 8) & 0xff,
    d.getMonth() + 1,
    d.getDate(),
    d.getHours(),
    d.getMinutes(),
    d.getSeconds(),
  ]);
}

export function encodeConfig(cfg) {
  const b0 =
    (cfg.hrHighSwitch ? 1 : 0) |
    (cfg.batSwitch ? 2 : 0) |
    (cfg.waveSwitch ? 4 : 0) |
    (cfg.axisSwitch ? 8 : 0) |
    (cfg.eventSwitch ? 16 : 0) |
    (cfg.hrLowSwitch ? 32 : 0);
  const out = new Uint8Array(12);
  out[0] = b0;
  out[1] = cfg.hrHigh1 & 0xff;
  out[2] = cfg.hrHigh2 & 0xff;
  out[3] = cfg.hrLow & 0xff;
  return out;
}

// ---------------------------------------------------------------- 响应解析

/** GET_INFO（0xE1）content → 设备信息 */
export function parseInfo(content) {
  const c = toU8(content);
  if (c.length < 38) return { error: `设备信息长度不足（${c.length} < 38）`, raw: hex(c) };
  const fw = [c[4], c[3], c[2], c[1]].join('.');
  const btl = [c[8], c[7], c[6], c[5]].join('.');
  const branch = decodeText(c.subarray(9, 17));
  let snLen = c[37];
  if (snLen > 18) snLen = 18;
  const snBytes = c.subarray(38, Math.min(c.length, 38 + snLen));
  return {
    hwVersion: String.fromCharCode(c[0]),
    fwVersion: fw,
    btlVersion: btl,
    branchCode: branch,
    fileVersion: c[17],
    projectUid: hex(c.subarray(18, 20), ''),
    deviceType: u16le(c, 20),
    protocolVersion: `${c[22]}.${c[23]}`,
    deviceTime: `${u16le(c, 24)}-${pad2(c[26])}-${pad2(c[27])} ${pad2(c[28])}:${pad2(c[29])}:${pad2(c[30])}`,
    protocolMaxLen: u16le(c, 31),
    snLen,
    sn: decodeText(snBytes),
    snHex: hex(snBytes, ''),
    raw: hex(c),
  };
}

/**
 * 实时参数 RtParam（20 字节）= 官方 `VTMRunParams`（VTMBLEStruct.h:224-233，注释写明
 * "EqulTo DeviceRunParameters"）：hr(2) + sys_flag(1) + percent(1) + record_time(4)
 * + run_status(1) + reserved[11] = 20。
 *
 * ⚠️ 导联状态有两个来源，官方文档本身不一致，**不要只信 bit3**：
 *  - `sys_flag` bit3：官方注释写 `导联状态(0:OFF 1:ON)`（VTMBLEStruct.h:227），
 *    但 2026-10-18 真机实测：ER1 贴着并且实时波形正常时 bit3 = 0 → 该位在本固件下
 *    与注释相反或不可靠（app.js 因此改为以 curStatus 为准，并把原始 sysFlag 显示出来）。
 *  - `run_status` 低 4 位 == 7：官方明确 `7 (lead off)`（VTMBLEStruct.h:248 / LepuDemo README:1104）。
 */
export function parseRtParam(u8, off = 0) {
  const c = toU8(u8).subarray(off, off + 20);
  const sysFlag = c[2];
  const runStatus = c[8];
  const curStatus = runStatus & 0x0f;
  return {
    hr: u16le(c, 0),
    sysFlag,
    sysFlagHex: '0x' + sysFlag.toString(16).padStart(2, '0'),
    rFlag: (sysFlag & 1) === 1,
    badSignal: (sysFlag & 2) === 2,
    poorSignal: (sysFlag & 4) === 4,
    leadOn: (sysFlag & 8) === 8, // bit3，官方注释 0=OFF/1=ON（真机实测存疑，见上）
    batteryState: (sysFlag >> 6) & 3,
    battery: c[3],
    // 官方 `Er1BleResponse$RtParam.java:92-94`：只有 bytes[8] bit1 置位时 recordTime 才有效，
    // 否则该字段保持默认 0（Python er1lib 同样门控）。原始值另存 recordTimeRaw 便于排错。
    recordTime: (runStatus & 2) === 2 ? u32le(c, 4) : 0,
    recordTimeRaw: u32le(c, 4),
    runStatus,
    curStatus,
    lastStatus: (runStatus >> 4) & 0x0f,
    leadOffByStatus: curStatus === 7, // 官方明确定义：curStatus 7 = 导联脱落
    firstIndex: u32le(c, 9),
  };
}

export const BATTERY_STATE = ['使用中', '充电中', '已充满', '低电量'];

/** 实时波形 RtWave：[u16 点数][int16 × N] */
export function parseRtWave(content) {
  const c = toU8(content);
  let n = u16le(c, 0);
  const avail = Math.floor((c.length - 2) / 2);
  if (n > avail) n = avail;
  const raw = new Int16Array(n);
  const mv = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const v = i16le(c, 2 + i * 2);
    raw[i] = v;
    mv[i] = v * MV_PER_LSB;
  }
  return { count: n, raw, mv };
}

/** RT_DATA（0x03）content = [20B RtParam][RtWave] */
export function parseRtData(content) {
  const c = toU8(content);
  if (c.length < 20) return { error: `RT_DATA 长度不足（${c.length}）`, raw: hex(c) };
  const param = parseRtParam(c, 0);
  const wave = parseRtWave(c.subarray(20));
  return { param, wave };
}

/** 文件列表：content[0]=个数，之后 count × 16B 文件名（UTF-8，\0 补齐） */
export function parseFileList(content) {
  const c = toU8(content);
  if (!c.length) return { count: 0, files: [] };
  const n = c[0];
  const files = [];
  for (let i = 0; i < n && 1 + (i + 1) * 16 <= c.length; i++) {
    files.push(decodeText(c.subarray(1 + i * 16, 1 + (i + 1) * 16)));
  }
  return { count: n, files };
}

/** 配置 12 字节 */
export function parseConfig(content) {
  const c = toU8(content);
  if (!c.length) return { error: '空配置' };
  const b = c[0];
  return {
    hrHighSwitch: (b & 1) === 1,
    batSwitch: (b & 2) === 2,
    waveSwitch: (b & 4) === 4,
    axisSwitch: (b & 8) === 8,
    eventSwitch: (b & 16) === 16,
    hrLowSwitch: (b & 32) === 32,
    hrHigh1: c.length > 1 ? c[1] : 0,
    hrHigh2: c.length > 2 ? c[2] : 0,
    hrLow: c.length > 3 ? c[3] : 0,
    raw: hex(c),
  };
}

function decodeText(bytes) {
  let end = bytes.length;
  while (end > 0 && bytes[end - 1] === 0) end--;
  return new TextDecoder('utf-8', { fatal: false }).decode(bytes.subarray(0, end)).trim();
}
function pad2(n) {
  return String(n).padStart(2, '0');
}

// ---------------------------------------------------------------- .dat 解码

/** 差分压缩解码状态机（com.viatom.lib.duoek.utils.DataConvert.h 的等价实现） */
export class DataConvert {
  constructor() {
    this.state = 0;
    this.acc = 0;
  }
  /** @param {number} byte 0..255 的原始字节 */
  h(byte) {
    const b = byte > 127 ? byte - 256 : byte; // 有符号 byte
    const s = this.state;
    if (s === 1) {
      this.acc = byte & 0xff;
      this.state = 2;
      return -32768;
    }
    if (s === 2) {
      const v = (b << 8) + this.acc;
      this.acc = v;
      this.state = 0;
      return toI16(v);
    }
    if (s === 3) {
      const v = this.acc + (byte & 0xff) + 127;
      this.acc = v;
      this.state = 0;
      return toI16(v);
    }
    if (s === 4) {
      const v = this.acc - (byte & 0xff) - 127;
      this.acc = v;
      this.state = 0;
      return toI16(v);
    }
    if (b === -128) {
      this.state = 1; // 0x80：绝对重同步
      return -32768;
    }
    if (b === 127) {
      this.state = 3; // 0x7F：+127..382
      return -32768;
    }
    if (b === -127) {
      this.state = 4; // 0x81：-382..-127
      return -32768;
    }
    const v = this.acc + b;
    this.acc = v;
    return toI16(v);
  }
}

function toI16(v) {
  const x = v & 0xffff;
  return x & 0x8000 ? x - 0x10000 : x;
}

/**
 * 解码 ER1 的 .dat。
 * @param {ArrayBuffer|Uint8Array} buf
 * @param {{appCompat?: boolean}} [opts] appCompat=true 复刻 App 的少解 30 点行为
 */
export function decodeDat(buf, opts = {}) {
  const d = toU8(buf);
  const L = d.length;
  if (L < 30) throw new Error(`文件太小（${L} 字节）`);
  const magic = u32le(d, L - 4);
  const recordingTime = u32le(d, L - 20);
  const dataCrc = u16le(d, L - 16);
  const dataCrcCalc = crc16ccitt(d.subarray(0, L - 20));
  const end = opts.appCompat ? Math.max(10, L - 50) : L - 20; // 样本区 [10, end)
  const dc = new DataConvert();
  let samples = new Int16Array(Math.max(0, end - 10));
  let count = 0;
  for (let i = 10; i < end; i++) {
    const v = dc.h(d[i]);
    if (v !== -32768) samples[count++] = v;
  }
  const decodedPoints = count;
  // 去掉尾部连续 0x7FFF（无信号 padding），App 也会做
  let pad = 0;
  while (count - pad > 0 && samples[count - pad - 1] === 32767) pad++;
  samples = samples.subarray(0, count - pad);
  const mv = new Float32Array(samples.length);
  const nullMask = new Uint8Array(samples.length); // 1 = 无效点（0x7FFF）
  let nullCount = 0;
  for (let i = 0; i < samples.length; i++) {
    if (samples[i] === INT16_NULL) {
      mv[i] = 0; // 与 Python adc_to_mv / App NULL_VALUE 口径一致
      nullMask[i] = 1;
      nullCount++;
    } else {
      mv[i] = samples[i] * MV_PER_LSB;
    }
  }
  const correctedTime = recordingTime - Math.floor(pad / SAMPLE_RATE) - (pad % SAMPLE_RATE ? 1 : 0);
  return {
    size: L,
    fileVersion: d[0],
    fileType: d[1],
    magic,
    magicOk: magic === DAT_MAGIC,
    recordingTime,
    correctedTime: Math.max(0, correctedTime),
    dataCrc,
    dataCrcCalc,
    crcOk: dataCrc === dataCrcCalc,
    decodedPoints,
    padding: pad,
    samples, // Int16Array（原始 ADC，0x7FFF 原样保留）
    mv, // Float32Array（mV；0x7FFF 已按无效点处理为 0）
    nullMask, // Uint8Array，1 = 该点是无效哨兵 0x7FFF，绘图时应断开而不是连线
    nullCount,
    samplingRate: SAMPLE_RATE,
    quantile: quantiles(samples),
    expectedPoints: recordingTime * SAMPLE_RATE,
    appCompat: !!opts.appCompat,
  };
}

/**
 * 直方图法分位数：O(n)，10M 点也不会卡死浏览器。
 * ⚠️ 直方图 bin 是无符号顺序（`v & 0xffff`），**不等于**有符号数值顺序：
 *    必须先扫 bin 32768..65535（= 值 -32768..-1），再扫 0..32766。
 *    （早期版本直接从 0 扫到 65535，导致负数排在正数之后，分位数完全是错的。）
 * 另外 0x7FFF 无效哨兵不参与统计。
 */
function quantiles(samples) {
  const hist = new Uint32Array(65536);
  let n = 0;
  for (let i = 0; i < samples.length; i++) {
    const v = samples[i];
    if (v === INT16_NULL) continue;
    hist[v & 0xffff]++;
    n++;
  }
  if (!n) return {};
  const pick = (p) => {
    const target = Math.max(1, Math.min(n, Math.round(n * p) || 1));
    let acc = 0;
    for (let i = 32768; i < 65536; i++) {
      acc += hist[i];
      if (acc >= target) return toI16(i);
    }
    for (let i = 0; i < 32767; i++) {
      acc += hist[i];
      if (acc >= target) return toI16(i);
    }
    return 0;
  };
  return { min: pick(0), p01: pick(0.01), p50: pick(0.5), p99: pick(0.99), max: pick(1) };
}

/**
 * 把 int16 采样序列编码成 .dat（仅供自测/造样例；是 decodeDat 的严格逆运算）
 * @param {ArrayLike<number>} samples
 * @param {{recordingTime?: number, version?: number}} [opts]
 */
export function encodeDat(samples, opts = {}) {
  const body = [opts.version ?? 1];
  while (body.length < 10) body.push(0);
  let prev = 0;
  for (const s0 of samples) {
    const s = toI16(s0 | 0);
    const delta = toI16(s - prev);
    if (delta >= -126 && delta <= 126) {
      body.push(delta & 0xff);
    } else if (delta >= 127 && delta <= 382) {
      body.push(0x7f, (delta - 127) & 0xff);
    } else if (delta <= -127 && delta >= -382) {
      body.push(0x81, (-delta - 127) & 0xff);
    } else {
      body.push(0x80, s & 0xff, (s >> 8) & 0xff);
    }
    prev = s;
  }
  const recTime = opts.recordingTime ?? Math.round(samples.length / SAMPLE_RATE);
  const tail = new Uint8Array(20);
  tail[0] = recTime & 0xff;
  tail[1] = (recTime >> 8) & 0xff;
  tail[2] = (recTime >> 16) & 0xff;
  tail[3] = (recTime >> 24) & 0xff;
  const crc = crc16ccitt(Uint8Array.from(body));
  tail[4] = crc & 0xff;
  tail[5] = (crc >> 8) & 0xff;
  // tail[6..15] = 0, tail[16..19] = magic LE
  tail[16] = DAT_MAGIC & 0xff;
  tail[17] = (DAT_MAGIC >> 8) & 0xff;
  tail[18] = (DAT_MAGIC >> 16) & 0xff;
  tail[19] = (DAT_MAGIC >> 24) & 0xff;
  const out = new Uint8Array(body.length + 20);
  out.set(body, 0);
  out.set(tail, body.length);
  return out;
}

/** 解码结果 → CSV 文本（raw ADC + mV 两列） */
export function datToCsv(dec) {
  const lines = ['index,time_s,raw_adc,mV'];
  const dt = 1 / dec.samplingRate;
  for (let i = 0; i < dec.samples.length; i++) {
    lines.push(`${i},${(i * dt).toFixed(5)},${dec.samples[i]},${dec.mv[i].toFixed(4)}`);
  }
  return lines.join('\n');
}

/** 官方 AI 平台文本格式：F-0-01,125,II,405,<raw...> */
export function datToLepuTxt(dec, lead = 'II', gain = 405) {
  return [`F-0-01,${dec.samplingRate},${lead},${gain}`, ...Array.from(dec.samples)].join(',');
}

// ---------------------------------------------------------------- 演示数据

export function mulberry32(seed) {
  let a = seed >>> 0;
  return function () {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** 生成一段合成 ECG（带 QRS/T 波 + 噪声），供演示/离线测试 */
export function synthEcg(seconds = 10, bpm = 72, seed = 42) {
  const rnd = mulberry32(seed);
  const n = Math.round(seconds * SAMPLE_RATE);
  const out = new Int16Array(n);
  const period = (60 / bpm) * SAMPLE_RATE;
  for (let i = 0; i < n; i++) {
    const ph = ((i % period) / period) * Math.PI * 2;
    let v = 40 * Math.sin(ph); // 基线漂移
    const jitter = (rnd() - 0.5) * 6;
    // QRS：相位 0 附近的窄尖峰
    const qrs = 900 * Math.exp(-Math.pow((ph - Math.PI) * 6, 2));
    // P/T 波
    const t = 120 * Math.exp(-Math.pow((ph - Math.PI * 1.5) * 2.2, 2));
    const p = 60 * Math.exp(-Math.pow((ph - Math.PI * 0.45) * 4, 2));
    out[i] = Math.round(v + qrs + t + p + jitter);
  }
  return out;
}
