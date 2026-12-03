/**
 * transport.js — ER1 会话层（浏览器 / Node 双用，零依赖，严格按 webble/CONTRACT.md §1）
 *
 * 三层结构：
 *   Transport       —— 统一传输接口（真机 BLE 与模拟设备同一套语义：onFrame/onStatus/onLog）
 *   ├ BleTransport  —— Web Bluetooth：requestDevice → gatt.connect → notify 订阅 + FrameParser → write 特征
 *   └ MockTransport —— 模拟设备（无蓝牙也能全流程跑），底层是 mockdevice.js
 *   Er1Client       —— 协议会话层：请求/等待/超时/文件下载状态机（不碰 DOM，Node 里可直接测）
 */

import {
  UUID,
  CMD,
  PKG_TYPE,
  FrameParser,
  build,
  hex,
  toU8,
  u32le,
  parseInfo,
  parseConfig,
  parseRtData,
  parseFileList,
} from './er1core.js';
import { createMockDevice } from './mockdevice.js';

export { UUID };

/** 造一个带 code 属性的 Error（契约要求的错误约定） */
function fail(message, code, extra) {
  const e = new Error(message);
  if (code) e.code = code;
  if (extra) Object.assign(e, extra);
  return e;
}

/**
 * 真机文件名字段只有 16 B，放不下 ".dat"（真机列表返回 `R20210930114104` 这样的 15 字符名）。
 * 这里统一去掉扩展名再截 16 字节，保证 `downloadFile('X.dat')` 与 `downloadFile('X')` 都能命中。
 */
function wireFileName(name) {
  return String(name == null ? '' : name)
    .replace(/\0+$/g, '')
    .trim()
    .replace(/\.[A-Za-z0-9]{1,6}$/, '')
    .slice(0, 16);
}

/** navigator.bluetooth 是否存在且可用 */
export function isWebBluetoothAvailable() {
  if (typeof navigator === 'undefined') return false;
  const bt = navigator.bluetooth;
  return !!bt && typeof bt.requestDevice === 'function';
}

// ---------------------------------------------------------------- Transport 基类

/**
 * 统一传输接口（基类 / 文档形态）。真机与模拟设备语义完全一致：
 *   - 上行：write(bytes) 发一条完整帧
 *   - 下行：任意切分/合并的字节流 → 内部 FrameParser → onFrame(frame) 回调
 */
export class Transport {
  constructor() {
    this._kind = 'abstract';
    this._deviceName = '';
    this._connected = false;
    this._frameCbs = new Set();
    this._statusCbs = new Set();
    this._logCbs = new Set();
    this._parser = new FrameParser();
    this._stats = { txChunks: 0, txBytes: 0, rxChunks: 0, rxBytes: 0, frames: 0, framesPerChunkMax: 0 };
  }

  get kind() {
    return this._kind;
  }
  /** 设备名（未连接时 ''） */
  get name() {
    return this._connected ? this._deviceName : '';
  }
  get connected() {
    return this._connected;
  }
  /** 传输统计（调试/测试用）：帧被拆成了几段、有没有一包里出现多帧 */
  get stats() {
    return { ...this._stats, crcError: this._parser.crcError, dropped: this._parser.dropped };
  }
  /** FrameParser 实例（测试里查 crcError 用） */
  get parser() {
    return this._parser;
  }

  /** 抽象：连接 + 订阅 notify + 喂 FrameParser */
  async connect() {
    throw fail('Transport 是抽象基类，请用 createBleTransport() 或 createMockTransport()', 'abstract');
  }
  /** 抽象：断开 */
  async disconnect() {
    this._connected = false;
  }
  /** 抽象：发送一条完整帧（Uint8Array） */
  async write(_bytes) {
    throw fail('Transport.write() 是抽象方法', 'abstract');
  }

  /** cb(frame) frame = decodeFrame 的返回对象；返回 unsubscribe() */
  onFrame(cb) {
    if (typeof cb !== 'function') throw new Error('onFrame 需要函数');
    this._frameCbs.add(cb);
    return () => this._frameCbs.delete(cb);
  }
  /** cb({state:'connecting'|'connected'|'disconnected'|'error', detail?})；返回 unsubscribe() */
  onStatus(cb) {
    if (typeof cb !== 'function') throw new Error('onStatus 需要函数');
    this._statusCbs.add(cb);
    return () => this._statusCbs.delete(cb);
  }
  /** cb({dir:'tx'|'rx'|'info'|'error', bytes?, text?})；返回 unsubscribe() */
  onLog(cb) {
    if (typeof cb !== 'function') throw new Error('onLog 需要函数');
    this._logCbs.add(cb);
    return () => this._logCbs.delete(cb);
  }

  // -- 内部事件广播 ------------------------------------------------------

  _emitFrame(frame) {
    for (const cb of [...this._frameCbs]) {
      try {
        cb(frame);
      } catch (e) {
        this._emitLog({ dir: 'error', text: `onFrame 回调异常：${e && e.message}` });
      }
    }
  }

  _emitStatus(state, detail) {
    for (const cb of [...this._statusCbs]) {
      try {
        cb(detail === undefined ? { state } : { state, detail });
      } catch {
        /* 忽略回调异常 */
      }
    }
  }

  _emitLog(entry) {
    for (const cb of [...this._logCbs]) {
      try {
        cb(entry);
      } catch {
        /* 忽略回调异常 */
      }
    }
  }

  /** 收到任意切分的下行字节 → rx 日志 → FrameParser → onFrame */
  _feed(bytes) {
    const u = toU8(bytes);
    if (!u.length) return;
    this._stats.rxChunks++;
    this._stats.rxBytes += u.length;
    this._emitLog({ dir: 'rx', bytes: u });
    const frames = this._parser.feed(u);
    if (frames.length > this._stats.framesPerChunkMax) this._stats.framesPerChunkMax = frames.length;
    this._stats.frames += frames.length;
    for (const f of frames) this._emitFrame(f);
  }
}

// ---------------------------------------------------------------- 真机 BLE

class BleTransport extends Transport {
  constructor(device, opts = {}) {
    super();
    this._kind = 'ble';
    this._device = device;
    this._deviceName = (device && device.name) || '（未命名 BLE 设备）';
    this._opts = opts;
    this._server = null;
    this._service = null;
    this._notify = null;
    this._writeChar = null;
    this._onNotify = null;
    this._onDisconnected = null;
  }

  get device() {
    return this._device;
  }

  async connect() {
    if (this._connected) return this;
    this._emitStatus('connecting', { name: this._deviceName });
    try {
      const gatt = this._device && this._device.gatt;
      if (!gatt) throw new Error('该蓝牙设备没有 GATT 服务（device.gatt 为空）');
      this._server = await gatt.connect();
      this._service = await this._server.getPrimaryService(UUID.service);

      const notify = await this._service.getCharacteristic(UUID.notify);
      this._notify = notify;
      this._onNotify = (ev) => {
        const v = ev && ev.target ? ev.target.value : null;
        if (!v) return;
        this._feed(new Uint8Array(v.buffer, v.byteOffset, v.byteLength));
      };
      notify.addEventListener('characteristicvaluechanged', this._onNotify);
      await notify.startNotifications();

      this._writeChar = await this._service.getCharacteristic(UUID.write);

      this._onDisconnected = () => {
        this._connected = false;
        this._emitLog({ dir: 'info', text: '设备已断开（gattserverdisconnected）' });
        this._emitStatus('disconnected', { name: this._deviceName, reason: 'gattserverdisconnected' });
      };
      this._device.addEventListener('gattserverdisconnected', this._onDisconnected);

      this._connected = true;
      this._emitStatus('connected', { name: this._deviceName });
      return this;
    } catch (e) {
      this._emitStatus('error', { name: this._deviceName, message: e && e.message });
      await this._cleanup();
      throw fail(`BLE 连接失败：${e && e.message}`, 'ble-connect-failed', { cause: e });
    }
  }

  async disconnect() {
    try {
      if (this._notify) await this._notify.stopNotifications().catch(() => {});
    } catch {
      /* 忽略 */
    }
    await this._cleanup();
    this._connected = false;
    this._emitStatus('disconnected', { name: this._deviceName });
  }

  async _cleanup() {
    try {
      if (this._notify && this._onNotify) this._notify.removeEventListener('characteristicvaluechanged', this._onNotify);
      if (this._device && this._onDisconnected) this._device.removeEventListener('gattserverdisconnected', this._onDisconnected);
      if (this._server && this._server.disconnect) this._server.disconnect();
    } catch {
      /* 忽略 */
    }
    this._notify = null;
    this._onNotify = null;
    this._onDisconnected = null;
  }

  async write(bytes) {
    if (!this._connected) throw fail('未连接，无法写入', 'not-connected');
    const u = toU8(bytes);
    this._stats.txChunks++;
    this._stats.txBytes += u.length;
    this._emitLog({ dir: 'tx', bytes: u });
    const ch = this._writeChar;
    if (!ch) throw fail('写特征尚未就绪（connect() 未完成？）', 'ble-write-failed');
    const preferNoResp = !!(ch.properties && ch.properties.writeWithoutResponse);
    const first = preferNoResp ? 'writeValueWithoutResponse' : 'writeValue';
    const second = preferNoResp ? 'writeValue' : 'writeValueWithoutResponse';
    try {
      await ch[first](u);
    } catch (e1) {
      try {
        await ch[second](u); // 回退到互补写法再试一次
      } catch (e2) {
        throw fail(`BLE 写入失败：${e1 && e1.message} / 回退也失败：${e2 && e2.message}`, 'ble-write-failed', {
          cause: e2,
        });
      }
    }
    return u.length;
  }
}

/**
 * 真机传输：**必须在用户手势里第一个 await 调用**（内部会调 navigator.bluetooth.requestDevice）。
 * @param {{acceptAll?:boolean, namePrefixes?:string[], optionalServices?:string[]}} [opts]
 */
export async function createBleTransport(opts = {}) {
  if (!isWebBluetoothAvailable()) {
    throw fail(
      '当前环境不支持 Web Bluetooth（navigator.bluetooth 不可用）。' +
        '请用桌面版 Chrome / Edge 打开 https 或 localhost 页面；' +
        '如果本机没有蓝牙适配器，请把连接模式切换为「模拟设备」。',
      'no-bluetooth',
    );
  }
  const acceptAll = opts.acceptAll ?? true;
  const namePrefixes = Array.isArray(opts.namePrefixes) && opts.namePrefixes.length ? opts.namePrefixes : ['ER1'];
  const optionalServices = Array.isArray(opts.optionalServices) && opts.optionalServices.length ? opts.optionalServices : [UUID.service];

  const requestOpts = acceptAll
    ? { acceptAllDevices: true, optionalServices }
    : { filters: namePrefixes.map((p) => ({ namePrefix: p })), optionalServices };

  let device;
  try {
    device = await navigator.bluetooth.requestDevice(requestOpts);
  } catch (e) {
    const name = (e && e.name) || '';
    const hint =
      name === 'NotFoundError'
        ? '（通常是用户取消了选择，或附近没有设备）'
        : '（requestDevice 必须在用户手势里首次调用；页面需 https 或 localhost）';
    throw fail(`requestDevice 失败：${(e && e.message) || name}${hint}`, name === 'NotFoundError' ? 'cancelled' : 'request-device-failed', {
      cause: e,
    });
  }
  return new BleTransport(device, opts);
}

// ---------------------------------------------------------------- 模拟设备传输

class MockTransport extends Transport {
  constructor(device, opts = {}) {
    super();
    this._kind = 'mock';
    this._device = device;
    this._deviceName = device.name;
    this._opts = opts;
    // 只注册一次：连-断-连 时不能重复挂 sink，否则同一段字节会被喂两遍
    this._unsubDeviceLog = device.onLog((entry) => this._emitLog(entry));
    this._unsubDeviceSink = device.setSink((chunk) => this._feed(chunk));
  }

  /** 模拟设备本体（测试里查 stats / waveBuffer 用） */
  get device() {
    return this._device;
  }

  async connect() {
    if (this._connected) return this;
    this._emitStatus('connecting', { name: this._deviceName });
    try {
      await this._device.connect();
      this._connected = true;
      this._emitStatus('connected', { name: this._deviceName });
      return this;
    } catch (e) {
      this._emitStatus('error', { name: this._deviceName, message: e && e.message });
      throw fail(`模拟设备连接失败：${e && e.message}`, 'mock-connect-failed', { cause: e });
    }
  }

  async disconnect() {
    const was = this._connected;
    this._connected = false;
    await this._device.disconnect();
    if (was) this._emitStatus('disconnected', { name: this._deviceName });
  }

  async write(bytes) {
    if (!this._connected) throw fail('未连接，无法写入', 'not-connected');
    const u = toU8(bytes);
    this._stats.txChunks++;
    this._stats.txBytes += u.length;
    this._emitLog({ dir: 'tx', bytes: u });
    this._device.pushRequest(u);
  }
}

/**
 * 模拟设备传输（无蓝牙也能全流程跑；浏览器与 Node 都可用）。
 * @param {object} [opts]
 * @param {string} [opts.name='ER1 0300（模拟）']
 * @param {string} [opts.samplesBase='samples/'] 浏览器里官方样本的 fetch 目录
 * @param {Function} [opts.fetchImpl=globalThis.fetch]
 * @param {Function} [opts.readSampleFile] Node 下注入真实样本字节：async (name) => Uint8Array
 * @param {number} [opts.chunkSize=137] 单次投递最大字节数
 * @param {number} [opts.rtPoints=25]   每次 RT 响应的点数（125Hz 下 25 点 ≈ 200ms）
 * 另外支持（测试/演示用）：pace('fast' 默认 | 'realistic' 2..8ms/段) / chunkDelayMs /
 * files / glueProbability / timeScale / seed。切包与 ~15% 粘包在两种 pace 下都保留。
 */
export function createMockTransport(opts = {}) {
  const device = createMockDevice({
    name: opts.name ?? 'ER1 0300（模拟）',
    rtPoints: opts.rtPoints ?? 25,
    chunkSize: opts.chunkSize ?? 137,
    pace: opts.pace,
    chunkDelayMs: opts.chunkDelayMs,
    glueProbability: opts.glueProbability,
    timeScale: opts.timeScale,
    seed: opts.seed,
    files: opts.files,
    samplesBase: opts.samplesBase ?? 'samples/',
    fetchImpl: opts.fetchImpl ?? (typeof globalThis.fetch === 'function' ? globalThis.fetch.bind(globalThis) : null),
    readSampleFile: opts.readSampleFile,
  });
  return new MockTransport(device, opts);
}

// ---------------------------------------------------------------- Er1Client

/**
 * ER1 协议会话层：命令 → 等响应（按 cmd 匹配，不校验 pkgNo）→ 解析。
 * 不碰 DOM，Node 里可直接测。
 */
export class Er1Client {
  constructor(transport, { timeout = 3000, rtPoints = 125 } = {}) {
    if (!transport) throw new Error('Er1Client 需要 transport');
    this._t = transport;
    this._timeout = timeout;
    this._rtPoints = rtPoints;
    this._connected = false;
    /** cmd → 等待者队列（同一 cmd 可并发在途，FIFO 匹配） */
    this._waiters = new Map();
    this._eventCbs = new Set();

    // 传输层日志 → tx/rx/error 事件；帧 → 分发给等待者 + frame 事件
    this._unsubs = [
      transport.onLog((e) => {
        if (!e) return;
        if (e.dir === 'tx' && e.bytes) this._emitEvent({ type: 'tx', bytes: e.bytes });
        else if (e.dir === 'rx' && e.bytes) this._emitEvent({ type: 'rx', bytes: e.bytes });
        else if (e.dir === 'error') this._emitEvent({ type: 'error', error: fail(e.text || '传输层错误', 'transport') });
      }),
      transport.onFrame((f) => this._handleFrame(f)),
    ];
    if (typeof transport.onStatus === 'function') {
      this._unsubs.push(
        transport.onStatus((s) => {
          if (s && s.state === 'disconnected') {
            this._connected = false;
            this._failAll(fail('设备已断开', 'not-connected'));
          }
        }),
      );
    }
  }

  get transport() {
    return this._t;
  }
  get connected() {
    return this._connected;
  }
  /** 本次会话向设备请求 RT 数据时的点数 */
  get rtPoints() {
    return this._rtPoints;
  }

  // -- 生命周期 ----------------------------------------------------------

  async connect() {
    if (this._connected) return this;
    await this._t.connect();
    this._connected = true;
    return this;
  }

  async disconnect() {
    this._failAll(fail('已断开连接', 'not-connected'));
    this._connected = false;
    await this._t.disconnect();
  }

  // -- 事件 --------------------------------------------------------------

  /** 透传 transport.onLog */
  onLog(cb) {
    return this._t.onLog(cb);
  }

  /** cb({type:'frame'|'tx'|'rx'|'error', ...})；返回 unsubscribe() */
  onEvent(cb) {
    if (typeof cb !== 'function') throw new Error('onEvent 需要函数');
    this._eventCbs.add(cb);
    return () => this._eventCbs.delete(cb);
  }

  _emitEvent(ev) {
    for (const cb of [...this._eventCbs]) {
      try {
        cb(ev);
      } catch {
        /* 忽略回调异常 */
      }
    }
  }

  _handleFrame(frame) {
    this._emitEvent({ type: 'frame', frame });
    const list = this._waiters.get(frame.cmd);
    if (!list || !list.length) return; // 没人等这条：只当事件播出去
    const entry = list.shift();
    if (!list.length) this._waiters.delete(frame.cmd);
    clearTimeout(entry.timer);
    if (frame.pkgType !== 1) {
      const e = fail(
        `设备返回错误：cmd=0x${frame.cmd.toString(16).toUpperCase()} pkgType=0x${frame.pkgType
          .toString(16)
          .toUpperCase()}（${PKG_TYPE[frame.pkgType] || '未知'}）`,
        'device',
        { pkgType: frame.pkgType, frame },
      );
      this._emitEvent({ type: 'error', error: e });
      entry.reject(e);
    } else {
      entry.resolve(frame);
    }
  }

  _failAll(error) {
    for (const [cmd, list] of [...this._waiters]) {
      this._waiters.delete(cmd);
      for (const entry of list) {
        clearTimeout(entry.timer);
        entry.reject(error);
      }
    }
  }

  // -- 请求 / 等待 -------------------------------------------------------

  /**
   * 发送一条完整帧并等待同 cmd 的响应（不校验 pkgNo）。
   * 失败抛 Error，code ∈ 'timeout' | 'device' | 'not-connected' | 'overflow'。
   */
  async request(cmd, frameBytes, { timeout } = {}) {
    if (!this._connected) throw fail('未连接（请先 await client.connect()）', 'not-connected');
    const ms = timeout ?? this._timeout;
    return new Promise((resolve, reject) => {
      const entry = { resolve, reject, timer: null };
      const drop = () => {
        const list = this._waiters.get(cmd);
        if (!list) return;
        const i = list.indexOf(entry);
        if (i >= 0) list.splice(i, 1);
        if (!list.length) this._waiters.delete(cmd);
      };
      entry.timer = setTimeout(() => {
        drop();
        const e = fail(`等待 cmd=0x${cmd.toString(16).toUpperCase()} 响应超时（${ms}ms）`, 'timeout', { cmd });
        this._emitEvent({ type: 'error', error: e });
        reject(e);
      }, ms);
      const list = this._waiters.get(cmd) || [];
      list.push(entry);
      this._waiters.set(cmd, list);
      Promise.resolve()
        .then(() => this._t.write(frameBytes))
        .catch((e) => {
          drop();
          clearTimeout(entry.timer);
          reject(e);
        });
    });
  }

  // -- 高层命令 ----------------------------------------------------------

  /** -> { frame, info } */
  async getInfo() {
    const frame = await this.request(CMD.GET_INFO, build.getInfo());
    return { frame, info: parseInfo(frame.content) };
  }

  /** -> { frame, config } */
  async getConfig() {
    const frame = await this.request(CMD.GET_CONFIG, build.getConfig());
    return { frame, config: parseConfig(frame.content) };
  }

  /** -> { frame, ok } */
  async setConfig(cfg) {
    const frame = await this.request(CMD.SET_CONFIG, build.setConfig(cfg));
    return { frame, ok: frame.pkgType === 1 };
  }

  /** -> { frame, ok }（0x04 + 3 字节，与官方 SDK 的「心率提醒」一致） */
  async setVibrate(en, t1, t2) {
    const frame = await this.request(CMD.SET_VIBRATE, build.setVibrate(en, t1, t2));
    return { frame, ok: frame.pkgType === 1 };
  }

  /** -> { frame, param, wave } */
  async getRtData() {
    const frame = await this.request(CMD.GET_RT_DATA, build.getRtData(this._rtPoints));
    return { frame, ...parseRtData(frame.content) };
  }

  /** -> { frame, content, hex }（页面只展示 hex） */
  async getRtAxis() {
    const frame = await this.request(CMD.GET_RT_AXIS, build.getRtAxis());
    return { frame, content: frame.content, hex: hex(frame.content) };
  }

  /** -> { frame, ok } */
  async syncTime(date = new Date()) {
    const frame = await this.request(CMD.SET_TIME, build.syncTime(date));
    return { frame, ok: frame.pkgType === 1 };
  }

  /** -> { frame, ok } */
  async stopEcg() {
    const frame = await this.request(CMD.STOP_ECG, build.stopEcg());
    return { frame, ok: frame.pkgType === 1 };
  }

  /** -> { frame, ok } */
  async reset() {
    const frame = await this.request(CMD.RESET, build.reset());
    return { frame, ok: frame.pkgType === 1 };
  }

  /** -> { frame, ok } */
  async factoryReset() {
    const frame = await this.request(CMD.FACTORY_RESET, build.factoryReset());
    return { frame, ok: frame.pkgType === 1 };
  }

  /** -> { frame, ok } */
  async factoryResetAll() {
    const frame = await this.request(CMD.FACTORY_RESET_ALL, build.factoryResetAll());
    return { frame, ok: frame.pkgType === 1 };
  }

  /** -> { frame, count, files:[string] } */
  async getFileList() {
    const frame = await this.request(CMD.GET_FILE_LIST, build.getFileList());
    const parsed = parseFileList(frame.content);
    return { frame, count: parsed.count, files: parsed.files };
  }

  /**
   * 文件下载状态机（照 er1lib/transport.py:259-315）：
   *   READ_FILE_START(name, startOffset) → content[:4] u32LE = 文件总大小
   *   size == 0 → READ_FILE_END 直接返回空
   *   循环 READ_FILE_DATA(offset) 追加，offset += content.length 直到 offset >= size
   *   READ_FILE_END 后校验 offset === size，否则抛错
   * @param {string} name 文件名（`X.dat` 或真机列表里的 `X` 都行）
   * @param {{onProgress?: (offset:number, size:number) => void, startOffset?: number}} [opts]
   * @returns {Promise<{name:string, data:Uint8Array, size:number}>}
   */
  async downloadFile(name, { onProgress, startOffset = 0 } = {}) {
    const wire = wireFileName(name); // 16B 字段放不下 ".dat"
    const start = await this.request(CMD.READ_FILE_START, build.readFileStart(wire, startOffset));
    const size = start.content.length >= 4 ? u32le(start.content, 0) : 0;

    if (size === 0) {
      await this.request(CMD.READ_FILE_END, build.readFileEnd());
      return { name, data: new Uint8Array(0), size: 0 };
    }

    const out = new Uint8Array(size);
    let offset = Math.min(Math.max(0, startOffset | 0), size);
    while (offset < size) {
      const frame = await this.request(CMD.READ_FILE_DATA, build.readFileData(offset));
      const chunk = frame.content;
      if (!chunk.length) {
        throw fail(`READ_FILE_DATA 返回空包（offset=${offset}/${size}）`, 'device', { pkgType: frame.pkgType, offset });
      }
      if (offset + chunk.length > size) {
        throw fail(`文件收包溢出：${offset} + ${chunk.length} > ${size}`, 'overflow', { offset, size });
      }
      out.set(chunk, offset);
      offset += chunk.length;
      if (typeof onProgress === 'function') {
        try {
          onProgress(offset, size);
        } catch {
          /* 进度回调异常不影响下载 */
        }
      }
    }

    await this.request(CMD.READ_FILE_END, build.readFileEnd());
    if (offset !== size) throw fail(`下载不完整：${offset}/${size}`, 'incomplete', { offset, size });
    const data = startOffset > 0 ? out.subarray(startOffset) : out;
    return { name, data, size };
  }
}
