/**
 * app.js —— ER1 WebBLE 控制台页面逻辑（纯 DOM + 模块调用，无框架无依赖）
 *
 * 分工：
 *   er1core.js   协议核心（维护者冻结）
 *   transport.js Transport（真机 BLE / 模拟设备）+ Er1Client（命令与文件下载状态机）
 *   ecgview.js   EcgView 波形渲染；dsp.js 信号处理
 * 本文件只做：DOM 绑定、状态机、卡片/表格/日志渲染、导出。
 */

import * as core from './er1core.js';
import { Er1Client, createBleTransport, createMockTransport, isWebBluetoothAvailable } from './transport.js';
import { EcgView, renderOverview } from './ecgview.js';

const $ = (id) => document.getElementById(id);
const MB = (n) => (n / 1048576).toFixed(2) + ' MB';
const f2 = (n) => (Number.isFinite(n) ? n.toFixed(2) : '--');

/* ------------------------------------------------------------------ 状态 */

const S = {
  transport: null,
  client: null,
  mode: 'mock',
  liveView: null,
  recView: null,
  rtRunning: false,
  rtTimer: null,
  rtBusy: false,
  rtIdleStreak: 0, // 连续多少次轮询都是「空闲待机」（curStatus=0）且没有波形
  rtAutoPaused: false, // 是否因为设备空闲而自动停了轮询
  lastParam: null, // 最近一次实时参数（链路卡片在轮询停止后还要靠它显示状态）
  dlBusy: false, // 文件下载中：期间禁止恢复实时轮询
  deviceInfo: null,
  config: null,
  record: null, // { dec, raw: Uint8Array, name }
  stats: { tx: 0, txBytes: 0, rx: 0, rxBytes: 0, samples: 0, rt: 0, errors: 0, t0: 0 },
  logLines: [],
  lastMeta: {},
};

/* ------------------------------------------------------------------ 日志 */

const HEX_ON = () => $('chk-log-hex').checked;

function logLine(kind, text, bytes) {
  const ts = new Date().toTimeString().slice(0, 8) + '.' + String(new Date().getMilliseconds()).padStart(3, '0');
  const body = bytes ? core.hex(bytes) : text;
  S.logLines.push({ kind, ts, body, bytes: !!bytes });
  if (S.logLines.length > 700) S.logLines.splice(0, S.logLines.length - 700);
  const el = document.createElement('div');
  el.className = 'logline ' + kind;
  el.innerHTML = `<span class="ts">${ts}</span><span class="body"></span>`;
  el.querySelector('.body').textContent = body;
  el.dataset.bytes = bytes ? '1' : '0';
  const box = $('log-list');
  box.appendChild(el);
  while (box.childElementCount > 700) box.removeChild(box.firstChild);
  if (box.scrollHeight - box.scrollTop - box.clientHeight < 80) box.scrollTop = box.scrollHeight;
}

function relog() {
  const box = $('log-list');
  box.innerHTML = '';
  for (const l of S.logLines) {
    const el = document.createElement('div');
    el.className = 'logline ' + l.kind;
    el.innerHTML = `<span class="ts">${l.ts}</span><span class="body"></span>`;
    el.querySelector('.body').textContent = l.bytes && !HEX_ON() ? '[二进制帧]' : l.body;
    el.dataset.bytes = l.bytes ? '1' : '0';
    box.appendChild(el);
  }
  box.scrollTop = box.scrollHeight;
}

let toastTimer = null;
function toast(msg, kind = '', ms = 2600) {
  const el = $('toast');
  el.textContent = msg;
  el.className = 'toast ' + kind;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.add('hidden'), ms);
}

function alertBanner(html, kind = '') {
  const el = $('alert-area');
  if (!html) {
    el.classList.add('hidden');
    el.innerHTML = '';
    return;
  }
  el.innerHTML = html;
  el.className = 'alert ' + kind;
}

/* ------------------------------------------------------------------ 指标卡 */

const CARD_DEFS = [
  ['dev', '设备', '—'],
  ['link', '链路', '未连接'],
  ['hr', '心率', '--'],
  ['bat', '电量', '--'],
  ['lead', '导联', '--'],
  ['rec', '记录时长', '--'],
  ['status', '运行状态', '--'],
  ['time', '设备时间', '--'],
  ['fw', '固件 / 分支', '--'],
  ['sn', '序列号', '--'],
];

function buildCards() {
  const box = $('cards');
  box.innerHTML = '';
  for (const [key, title] of CARD_DEFS) {
    const d = document.createElement('div');
    d.className = 'card';
    d.id = 'card-' + key;
    d.innerHTML = `<div class="k">${title}</div><div class="v">—</div><div class="n"></div>`;
    box.appendChild(d);
  }
}

function setCard(key, value, note = '', cls = '', small = false) {
  const el = $('card-' + key);
  if (!el) return;
  el.className = 'card ' + cls;
  const v = el.querySelector('.v');
  v.textContent = value;
  v.className = 'v' + (small ? ' small' : '');
  el.querySelector('.n').textContent = note;
}

function resetCards() {
  for (const [key] of CARD_DEFS) setCard(key, '—');
  setCard('link', '未连接', '', '');
}

/**
 * 连接模式：默认就是真机 BLE（界面上不再提供「模拟设备」下拉框，用户有真机时那只是个噪音）。
 * 模拟设备只在两种场合用得到，所以藏在后面：
 *   - 地址加 `?mock=1`（无蓝牙的机器上想看界面/流程）
 *   - 自动化脚本设 `globalThis.__ER1_FORCE_MOCK__ = true`（Node 仿真自检用；每次连接时读取，导入后再设也生效）
 */
function isMockMode() {
  try {
    if (globalThis.__ER1_FORCE_MOCK__) return true;
    const search = String((globalThis.location && globalThis.location.search) || '');
    return /(?:\?|&)mock=1(?:&|$)/.test(search);
  } catch {
    return false;
  }
}

/* ------------------------------------------------------------------ 连接 */

function setStatus(kind, text, devName = '') {
  $('conn-dot').className = 'dot ' + kind;
  $('conn-status').textContent = text;
  $('dev-name').textContent = devName;
}

function syncFilterUI() {
  const ble = !isMockMode();
  const usable = ble && !S.client;
  $('chk-filter-er1').disabled = !usable;
  $('filter-wrap').style.opacity = usable ? '1' : '0.45';
}

function setConnectedUI(on) {
  const btns = ['btn-rt-start', 'btn-get-config', 'btn-get-axis', 'btn-stop-ecg', 'btn-sync-time', 'btn-list-files', 'btn-set-vibrate'];
  $('btn-connect').disabled = on;
  $('btn-disconnect').disabled = !on;
  for (const id of btns) {
    const b = $(id);
    if (!b) continue;
    const needRt = id === 'btn-rt-start';
    // S.dlBusy：文件下载期间禁用**所有**设备命令（0xF1/0x05/0xEC… 都会和 0xF2/F3 抢同一个从设备）
    b.disabled = !on || S.dlBusy || (needRt ? S.rtRunning : false);
  }
  $('btn-rt-stop').disabled = !on || !S.rtRunning;
  syncFilterUI();
}

function friendlyError(e) {
  const m = String((e && e.message) || e);
  if (/User cancelled|cancel|没有选中/i.test(m)) {
    return '没有选中设备（或者附近没搜到 ER1）。排查顺序：①手机上乐普 App 是否还连着它——BLE 设备被某个主机连上后一般就停止广播，浏览器这时搜不到；②页面上旧标签页是否还占着连接，先点「断开」或关掉旧标签页；③设备离开身体后可能进入省电/停止广播状态，贴回胸前或按设备按键唤醒后等 10~30 秒再搜；④Windows 上刚断开的设备需要几秒到几十秒才重新出现。';
  }
  if (/adapter not available|Bluetooth adapter/i.test(m)) return '这台机器没有可用的蓝牙适配器，Chrome 无法使用 Web Bluetooth。换一台有蓝牙的电脑 / 插 USB 蓝牙 dongle；只想看界面可在地址后加 ?mock=1。';
  if (/not supported|NotFoundError.*bluetooth/i.test(m)) return '当前浏览器不支持 Web Bluetooth（请用 Chrome / Edge）。';
  if (/GATT operation already in progress|NetworkError/i.test(m)) return 'GATT 操作失败：设备可能已被别的 App/浏览器占用，或距离太远。先在系统里把 ER1 断开再重试。';
  if (/timeout/i.test(m)) return '命令超时（设备没响应）。确认设备已开机、没被手机 App 占用。';
  return m;
}

/** 官方 SDK README 给出的 ER1 家族蓝牙名（docs/ble-protocol.md §2.62-65）→ requestDevice 的 namePrefix 白名单 */
const ER1_NAME_PREFIXES = ['ER1', 'VBeat', 'HHM1', 'CB1L', 'LEPU'];

/**
 * 真机：按名字白名单过滤浏览器的设备选择框。
 * 有些浏览器不接受 filters.namePrefix → 自动退回「显示全部设备」（并取消勾选，免得来回失败）。
 */
async function openBleTransport() {
  if (!$('chk-filter-er1').checked) {
    logLine('info', '设备选择框：显示全部蓝牙设备');
    return createBleTransport({ acceptAll: true });
  }
  logLine('info', `设备选择框：只显示名字以 ${ER1_NAME_PREFIXES.join(' / ')} 开头的设备`);
  try {
    return await createBleTransport({ acceptAll: false, namePrefixes: ER1_NAME_PREFIXES });
  } catch (e) {
    const m = String((e && e.message) || e);
    if (!/filter|namePrefix|TypeError|Invalid|不接受/i.test(m)) throw e;
    logLine('err', '这个浏览器不接受按名字前缀过滤，退回「显示全部设备」：' + m);
    $('chk-filter-er1').checked = false;
    try {
      const t = await createBleTransport({ acceptAll: true });
      toast('该浏览器不支持按名字过滤，已改为显示全部设备', '', 3600);
      return t;
    } catch (e2) {
      throw new Error('按名字前缀过滤不被这个浏览器支持，已自动取消勾选「只看 ER1 系列」——请再点一次「连接」选设备');
    }
  }
}

async function onConnect() {
  const mode = isMockMode() ? 'mock' : 'ble';
  S.mode = mode;
  alertBanner('');
  if (mode === 'ble' && !isWebBluetoothAvailable()) {
    alertBanner('这个环境没有 Web Bluetooth：Firefox / Safari 不支持，页面也需要 https 或 <span class="mono">localhost</span>。' +
      '请用桌面版 Chrome / Edge（且电脑有蓝牙适配器）。只想看界面和流程：在地址后加 <span class="mono">?mock=1</span>。', 'err');
    return;
  }
  setStatus('busy', '正在连接…');
  $('btn-connect').disabled = true;
  try {
    // 注意：BLE 模式下 requestDevice 必须在用户手势里被第一个 await 触发
    const transport = mode === 'ble' ? await openBleTransport() : createMockTransport();
    if (mode === 'ble' && !transport) throw new Error('用户取消选择');
    S.transport = transport;
    S.client = new Er1Client(transport, { timeout: 4000, rtPoints: 125 });

    S.client.onLog((ev) => {
      if (ev.dir === 'tx') { S.stats.tx++; S.stats.txBytes += (ev.bytes ? ev.bytes.length : 0); }
      if (ev.dir === 'rx') { S.stats.rx++; S.stats.rxBytes += (ev.bytes ? ev.bytes.length : 0); }
      logLine(ev.dir, ev.text || '', ev.bytes);
    });
    transport.onStatus((st) => {
      logLine('info', `链路状态：${st.state}${st.detail ? ' · ' + st.detail : ''}`);
      if (st.state === 'disconnected') {
        setStatus('idle', '已断开');
        stopRealtime();
        setConnectedUI(false);
        setCard('link', '已断开', '点「连接」重连', 'warn');
      } else if (st.state === 'error') {
        setStatus('err', '链路错误');
        setCard('link', '错误', String(st.detail || '').slice(0, 40), 'bad');
      }
    });

    await S.client.connect();
    S.stats.t0 = Date.now();
    setStatus('ok', '已连接', transport.name || '');
    setConnectedUI(true);
    logLine('info', `已连接：${transport.name || transport.kind}（模式 ${transport.kind}）`);
    toast('已连接：' + (transport.name || transport.kind), 'ok');

    // 自动拉设备信息 + 配置
    const { info } = await S.client.getInfo();
    S.deviceInfo = info;
    showDeviceInfo(info);
    try {
      const { config } = await S.client.getConfig();
      S.config = config;
      showConfig(config);
    } catch (e) {
      logLine('err', '读配置失败：' + friendlyError(e));
    }
    startRealtime();
  } catch (e) {
    console.error(e);
    const msg = friendlyError(e);
    setStatus('err', '连接失败');
    setCard('link', '失败', msg.slice(0, 48), 'bad');
    alertBanner(msg, 'err');
    logLine('err', '连接失败：' + msg);
    toast(msg, 'err', 4200);
    setConnectedUI(false);
  }
}

async function onDisconnect() {
  stopRealtime();
  try {
    if (S.client) await S.client.disconnect();
  } catch (e) {
    logLine('err', '断开异常：' + friendlyError(e));
  }
  S.transport = null;
  S.client = null;
  setStatus('idle', '未连接');
  setConnectedUI(false);
  setCard('link', '未连接', '', '');
  logLine('info', '已断开');
}

function showDeviceInfo(info) {
  setCard('dev', info.sn ? 'ER1' : 'ER1', info.branchCode ? 'branch ' + info.branchCode : '', '', true);
  setCard('fw', info.fwVersion, `HW ${info.hwVersion} · BTL ${info.btlVersion}`, 'info');
  setCard('sn', info.sn || '(空)', `deviceType ${info.deviceType} · 协议 ${info.protocolVersion}`, '', true);
  setCard('time', info.deviceTime, `单包上限 ${info.protocolMaxLen} B`, 'info', true);
  logLine('evt', `GET_INFO：${JSON.stringify({ fw: info.fwVersion, branch: info.branchCode, sn: info.sn, maxLen: info.protocolMaxLen })}`);
}

function showConfig(cfg) {
  const on = (b) => (b ? '开' : '关');
  $('config-out').textContent =
    `原始 12 字节: ${cfg.raw}\n` +
    `高心率报警开关: ${on(cfg.hrHighSwitch)}   低心率开关: ${on(cfg.hrLowSwitch)}\n` +
    `电量上报: ${on(cfg.batSwitch)}   波形上报: ${on(cfg.waveSwitch)}   三轴上报: ${on(cfg.axisSwitch)}   事件上报: ${on(cfg.eventSwitch)}\n` +
    `阈值1: ${cfg.hrHigh1}   阈值2: ${cfg.hrHigh2}   低阈值: ${cfg.hrLow}`;
}

/* ------------------------------------------------------------------ 实时 */

/** 链路卡片：轮询状态只在 start/stopRealtime 与每包更新时刷新（否则轮询停了卡片会永远停在"轮询中"） */
function updateLinkCard() {
  const kbps = S.stats.t0 ? (S.stats.rxBytes / 1024 / ((Date.now() - S.stats.t0) / 1000)) : 0;
  const pollState = S.rtRunning ? '轮询中' : (S.rtAutoPaused ? '已自动暂停（设备空闲）' : '已暂停');
  const stName = S.lastParam ? (core.CUR_STATUS[S.lastParam.curStatus] || '') : '';
  setCard('link', `${S.stats.rx} 包`,
    `TX ${S.stats.tx} · 实时 ${S.stats.rt} · 错 ${S.stats.errors} · ${kbps.toFixed(1)} KB/s · ${pollState}${stName ? ' · ' + stName : ''}`,
    '', true);
}

function startRealtime() {
  if (!S.client || S.rtRunning) return;
  if (S.dlBusy) { // 下载中不恢复轮询：0x03 会和 0xF2/F3 抢设备
    logLine('info', '正在下载文件，暂不恢复实时轮询（避免和 0xF2/0xF3 抢设备）');
    updateLinkCard();
    return;
  }
  S.rtRunning = true;
  S.rtIdleStreak = 0;
  S.rtAutoPaused = false;
  S.stats.samples = 0;
  S.stats.rt = 0;
  setConnectedUI(true);
  updateLinkCard();
  $('btn-rt-start').disabled = true;
  logLine('info', '开始轮询实时数据（GET_RT_DATA 0x03，200 ms 一次）');
  rtLoop();
}

function stopRealtime() {
  S.rtRunning = false;
  if (S.rtTimer) clearTimeout(S.rtTimer);
  S.rtTimer = null;
  if (S.client) setConnectedUI(true);
  $('btn-rt-start').disabled = !S.client || S.dlBusy;
  $('btn-rt-stop').disabled = true;
  updateLinkCard(); // 立刻把卡片改成"已暂停"，别让它停在"轮询中"
}

async function rtLoop() {
  if (!S.rtRunning || !S.client) return;
  const t0 = performance.now();
  try {
    const { param, wave } = await S.client.getRtData();
    S.stats.rt++;
    if (wave && wave.count) {
      S.stats.samples += wave.count;
      S.liveView.push(wave.mv, { hr: param.hr });
    }
    updateLive(param, wave);
  } catch (e) {
    S.stats.errors++;
    logLine('err', '实时数据失败：' + friendlyError(e) + `（第 ${S.stats.errors} 次）`);
    if (S.stats.errors > 6) {
      toast('实时数据连续失败，已停止轮询：' + friendlyError(e), 'err', 5000);
      stopRealtime();
      return;
    }
  }
  if (!S.rtRunning) return;
  const spent = performance.now() - t0;
  S.rtTimer = setTimeout(rtLoop, Math.max(0, 200 - spent));
}

function hms(sec) {
  sec = Math.max(0, Math.floor(sec));
  const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = sec % 60;
  return (h ? h + ':' + String(m).padStart(2, '0') : String(m)) + ':' + String(s).padStart(2, '0');
}

function updateLive(param, wave) {
  const st = core.CUR_STATUS[param.curStatus] || ('状态 ' + param.curStatus);
  /*
   * 导联口径（三处官方证据 + 真机实测）：
   *  - 官方 `VTMBLEStruct.h:248`：`curStatus 0x0 空闲待机(导联脱落) / 0x7 导联脱落`；`LepuDemo/README.md:1104` 同。
   *  - 官方 ER1 SDK 的 `Er1BleResponse$RtParam.java:87-90` **根本不解析 sys_flag bit3**。
   *  - 真机实测：贴合测量中 sysFlag=0x48→bit3=0；离体空闲 sysFlag=0x00→bit3=0 ⇒ 该位不随导联变化，是无效位。
   * 所以：只在"设备报告 lead off"时显示脱落；空闲待机时明说"未在测量"（而不是谎报"正常"）；bit3 只展示。
   */
  const idle = param.curStatus === 0;
  const leadOffActive = param.curStatus === 7;
  // 官方状态语义（VTMBLEStruct.h:248）：0 空闲待机(导联脱落) / 1 测量准备 / 2 记录中 / 3 分析存储中 /
  // 4 已存储成功 / 5 少于 30s 未保存 / 6 重测 / 7 导联脱落。
  // 只有 1/2/6 是真的"正在测量"，导联状态才有意义；3/4/5 是测量之后的收尾状态，不能报"正常·测量中"。
  const measuring = param.curStatus === 1 || param.curStatus === 2 || param.curStatus === 6;
  const stName = core.CUR_STATUS[param.curStatus] || `状态 ${param.curStatus}`;
  const bit3 = param.leadOn;
  let leadLabel; let leadCls; let leadNote;
  if (leadOffActive) {
    leadLabel = '脱落 OFF';
    leadCls = 'bad';
    leadNote = '设备主动报告 lead off（curStatus=7）';
  } else if (measuring) {
    leadLabel = '正常';
    leadCls = 'good';
    leadNote = `测量中（curStatus=${param.curStatus} ${stName}）`;
  } else {
    leadLabel = '未在测量';
    leadCls = '';
    leadNote = `当前：${stName}（curStatus=${param.curStatus}）；导联状态只在测量中才有意义`;
  }
  leadNote += ` · sysFlag ${param.sysFlagHex} bit3=${bit3 ? 1 : 0}〔官方 ER1 解析器不解析该位；本机两次实测均为 0，疑为无效位〕`;

  setCard('hr', param.hr || '--', `R波标记 ${param.rFlag ? '有' : '无'}`, param.hr > 100 ? 'warn' : 'good');
  setCard('bat', param.battery + '%', core.BATTERY_STATE[param.batteryState] || '', param.battery < 20 ? 'bad' : 'good');
  setCard('lead', leadLabel, leadNote, leadCls);
  setCard('rec', hms(param.recordTime), param.recordTime === param.recordTimeRaw ? `${param.recordTime} s` : `${param.recordTime} s（原始字段 ${param.recordTimeRaw} s，该状态下官方不计）`, 'info');
  setCard('status', st, `last=${core.CUR_STATUS[param.lastStatus] || param.lastStatus}`);
  S.lastParam = param;
  updateLinkCard();

  // 设备处于「空闲待机」（curStatus=0，官方定义里就含"导联脱落"）时取不到波形，
  // 继续每 200 ms 轮询只会白耗设备电、还容易把文件操作挤成 0xFB —— 连续 ~3 秒就自动停。
  if (param.curStatus === 0 && (!wave || !wave.count)) {
    S.rtIdleStreak++;
    if (S.rtIdleStreak >= 15 && S.rtRunning) {
      S.rtAutoPaused = true;
      stopRealtime(); // 里面会刷新链路卡片，状态立刻从"轮询中"变成"已自动暂停"
      logLine('evt', '设备处于空闲待机（curStatus=0）约 3 秒且没有波形，已自动停止实时轮询（省电，也避免把 0xF1/0xF3 挤成"设备被占用"）。点「开始实时」可继续。');
      toast('设备空闲待机，已自动停止轮询；点「开始实时」可继续', '', 4200);
    }
  } else {
    S.rtIdleStreak = 0;
  }

  $('live-hr-big').textContent = param.hr || '--';
  $('live-hr').textContent = param.hr ? param.hr + ' bpm' : '--';
  const g = S.liveView && S.liveView.getStats ? S.liveView.getStats() : {};
  $('live-extra').innerHTML =
    `<span>状态 <b>${st}</b>（curStatus=${param.curStatus}）</span>` +
    `<span>导联 <b class="${leadCls}">${leadLabel}</b> <small>sysFlag ${param.sysFlagHex} bit3=${bit3 ? 1 : 0}</small></span>` +
    `<span>电量 <b>${param.battery}%</b></span>` +
    `<span>本次包点数 <b>${wave ? wave.count : 0}</b></span>` +
    `<span>firstIndex <b>${param.firstIndex}</b></span>` +
    `<span>累计样本 <b>${S.stats.samples}</b></span>`;
  $('live-stat').textContent =
    `窗口 ${g.windowSec || '--'}s · 绘制 ${g.samplesDrawn || 0} 点 · ${f2(g.lastRenderMs || 0)} ms/帧 · 收 ${S.stats.rx} 包 / ${(S.stats.rxBytes / 1024).toFixed(1)} KB`;
}

/* ------------------------------------------------------------------ 命令按钮 */

function wire(label, fn) {
  return async () => {
    if (!S.client) return;
    if (S.dlBusy) { // 双保险：程序化点击绕过 disabled 也拦得住
      toast('正在下载文件，请等它完成再执行「' + label + '」（避免和 0xF2/F3 抢设备）', '', 3200);
      return;
    }
    try {
      const r = await fn();
      logLine('evt', label + '：' + (typeof r === 'string' ? r : JSON.stringify(r)));
      return r;
    } catch (e) {
      logLine('err', label + ' 失败：' + friendlyError(e));
      toast(label + ' 失败：' + friendlyError(e), 'err', 3600);
    }
  };
}

const cmdSyncTime = wire('设备对时', async () => {
  const { frame } = await S.client.syncTime();
  toast('已把本机时间同步到设备', 'ok');
  return { pkgType: frame.pkgType };
});

const cmdGetConfig = wire('读配置', async () => {
  const { config } = await S.client.getConfig();
  S.config = config;
  showConfig(config);
  return config.raw;
});

const cmdSetVibrate = wire('写入心率提醒', async () => {
  const en = $('chk-hr-alarm').checked;
  const t1 = Math.max(0, Math.min(255, Number($('cfg-hr-high1').value) | 0));
  const t2 = Math.max(0, Math.min(255, Number($('cfg-hr-high2').value) | 0));
  const { ok } = await S.client.setVibrate(en, t1, t2);
  toast(ok ? `已写入：振动 ${en ? '开' : '关'}，阈值 ${t1}/${t2}` : '设备返回失败', ok ? 'ok' : 'err');
  return { ok, en, t1, t2 };
});

const cmdGetAxis = wire('读三轴', async () => {
  const r = await S.client.getRtAxis();
  $('config-out').textContent = '三轴原始内容（GET_RT_AXIS 0x09）：\n' + (r.hex || '');
  toast('已读取三轴原始数据', 'ok');
  return r.hex;
});

const cmdStopEcg = wire('停止测量', async () => {
  const { frame } = await S.client.stopEcg();
  toast('已发送停止测量', 'ok');
  return { pkgType: frame.pkgType };
});

/* ------------------------------------------------------------------ 设备文件 */

/**
 * 文件操作（0xF1 列表 / 0xF2-F4 下载）与实时轮询（0x03，每 200 ms）会**抢同一个从设备**：
 * 真机上就表现为 `pkgType=0xFB 设备被占用`。官方 App 在历史记录/下载界面里也不跑实时流。
 * 所以：任何文件操作前统一暂停轮询，结束后按原状态恢复。
 */
function pausePollingFor(reason) {
  const was = S.rtRunning;
  if (was) {
    stopRealtime();
    logLine('info', `已暂停实时轮询（${reason}）`);
  }
  return was;
}
function resumePolling(was) {
  if (was && S.client) {
    startRealtime();
    logLine('info', '实时轮询已恢复');
  }
}

function fileKind(name) {
  if (/^R/i.test(name)) return { cls: 'ecg', text: '心电记录' };
  if (/^E/i.test(name)) return { cls: 'event', text: '事件标记' };
  return { cls: 'other', text: '其它' };
}

/** 读设备文件列表：文件操作前暂停轮询；0xFB（忙）退避重试；无论成败都把设备返回的原始帧摊在页面上 */
async function cmdListFiles() {
  if (!S.client) return;
  if (S.dlBusy) { // 下载中不许读列表：0xF1 会和 0xF2/F3 抢设备
    toast('正在下载文件，请等它完成再刷新列表（避免和 0xF2/F3 抢设备）', '', 3200);
    return;
  }
  const wasLive = pausePollingFor('读文件列表时避免和 0x03 抢设备');
  const totalTries = 3;
  $('file-hint').textContent = `正在读取设备文件列表（GET_FILE_LIST 0xF1）…${wasLive ? '（已暂停实时轮询）' : ''}`;
  try {
    let frame; let count; let files; let lastErr = null;
    for (let attempt = 1; attempt <= totalTries; attempt++) {
      try {
        ({ frame, count, files } = await S.client.getFileList());
        lastErr = null;
        break;
      } catch (e) {
        lastErr = e;
        const pk = e && e.pkgType !== undefined ? Number(e.pkgType) : null;
        if (pk !== 0xfb || attempt === totalTries) throw e;
        const wait = 600 * attempt;
        $('file-hint').textContent = `第 ${attempt} 次返回 0xFB「设备被占用」，${wait} ms 后重试…`;
        logLine('err', `文件列表第 ${attempt} 次 0xFB（设备被占用），${wait} ms 后重试`);
        await new Promise((r) => setTimeout(r, wait));
      }
    }
    const pkgTxt = frame.pkgType === 1 ? '成功' : (core.PKG_TYPE[frame.pkgType] || ('pkgType=0x' + frame.pkgType.toString(16)));
    $('file-hint').innerHTML =
      `设备返回：pkgType=${frame.pkgType}（${pkgTxt}）· content ${frame.content.length} 字节 · <b>count=${count}</b> · 原始帧：<span class="mono">${core.hex(frame.raw)}</span>`;
    renderFiles(files);
    toast(`设备里有 ${count} 个文件`, count ? 'ok' : '');
    logLine('evt', `文件列表：pkgType=${frame.pkgType} count=${count} raw=${core.hex(frame.raw)}`);
  } catch (e) {
    const pk = e && e.pkgType !== undefined ? Number(e.pkgType) : null;
    $('file-hint').innerHTML =
      `读取失败：<b>${friendlyError(e)}</b>` +
      (pk !== null ? `（设备返回 pkgType=0x${pk.toString(16)} = ${core.PKG_TYPE[pk] || '未知错误码'}）` : '') +
      (pk === 0xfb
        ? ' —— 0xFB「设备被占用」的常见原因：①手机乐普 App 还连着它（先断开 App / 关手机蓝牙）；②另一个标签页占着连接（关掉多余的）；' +
          '③设备正在测量或存储（看「运行状态」卡片，等它回到空闲/已存储成功再试）；④别的程序（nRF Connect 等）连着。本页已暂停实时轮询并重试过 3 次。'
        : ' —— 可以等几秒重试。') +
      frameTail(e);
    logLine('err', '文件列表失败：' + friendlyError(e));
    toast('读文件列表失败：' + friendlyError(e), 'err', 5200);
  } finally {
    resumePolling(wasLive);
  }
}

async function renderFiles(files) {
  const tb = $('file-table');
  tb.innerHTML = '';
  if (!files || !files.length) {
    tb.innerHTML = '<tr><td colspan="4" class="empty">设备报告 0 个文件 —— 设备里还没有「已完成」的记录。<br>' +
      'ER1 是在测量结束、文件保存完成后（运行状态变成「已存储成功」）才会出现在列表里；正在记录中的这一次还没有落盘。<br>' +
      '上面那行有设备返回的原始帧（0xF1），如果 count 不是 0 而这里为空，就是解析问题，请把那行发我。</td></tr>';
    return;
  }
  for (const name of files) {
    const k = fileKind(name);
    const tr = document.createElement('tr');
    tr.innerHTML =
      `<td class="name">${name}</td>` +
      `<td><span class="tag ${k.cls}">${k.text}</span></td>` +
      `<td class="size mono">—</td>` +
      `<td><button data-name="${name}" title="把整个 .dat 读下来并存进浏览器下载目录；是心电记录的话完成后可一键在「记录回放」里打开">下载</button></td>`;
    tb.appendChild(tr);
  }
  tb.querySelectorAll('button[data-name]').forEach((b) => {
    b.addEventListener('click', () => downloadFromDevice(b.dataset.name));
  });
}

/** 设备侧文件名是无扩展名的 16 字节名（如 R20261018103000），落盘时按 App 的做法补 .dat */
const withDat = (n) => (/\.dat$/i.test(n) ? n : n + '.dat');

/** 失败时若错误里带设备原始帧，就摊到页面上（用户不用再去日志里翻） */
function frameTail(e) {
  const raw = e && e.frame && e.frame.raw;
  return raw ? ` · 设备原始帧：<span class="mono">${core.hex(raw)}</span>` : '';
}

/** 给下载失败信息补上错误码含义与最可能的原因，让用户一眼看懂 */
function downloadErrorText(e) {
  const pk = e && e.pkgType !== undefined ? Number(e.pkgType) : null;
  let s = friendlyError(e);
  if (pk !== null) s += `（设备返回 pkgType=0x${pk.toString(16)} = ${core.PKG_TYPE[pk] || '未知错误码'}）`;
  if (pk === 0xfb) s += ' —— 0xFB「设备被占用」：确认手机 App 已断开、没有别的标签页连着（或 nRF Connect 等程序），本页已在下载前暂停实时轮询并重试。';
  else if (pk === 0xe0) s += ' —— 0xE0「未找到」：文件名要和列表里一模一样（列表里是无扩展名的 16 字节名）。';
  else if (pk === 0xe2) s += ' —— 0xE2「读取失败」：换个偏移重试，或先断开再重连。';
  return s;
}

/**
 * 下载设备里的一个文件。
 * 关键：**下载前暂停实时轮询**（App 下载时也不轮询实时流）——0x03 每 200 ms 一次会和 0xF2/F3
 * 抢同一个从设备的服务能力，既容易触发 0xFB「设备被占用」，也会把带宽摊薄成龟速。
 * 失败会重试一次（间隔 800 ms），最后的错误里带 pkgType 含义。
 */
async function downloadFromDevice(name) {
  if (!S.client) return;
  S.dlBusy = true;
  setConnectedUI(!!S.client); // 立刻禁用所有设备命令按钮（含「刷新文件列表」「开始实时」）
  const btns = Array.from(document.querySelectorAll('#file-table button[data-name]'));
  btns.forEach((b) => { b.disabled = true; });
  const wasLive = pausePollingFor('文件下载时避免和 0x03 抢设备（否则易触发 0xFB 设备被占用）');
  const prog = $('dl-progress');
  prog.classList.remove('hidden');
  $('dl-text').textContent = `请求 ${name} …${wasLive ? '（已暂停实时轮询）' : ''}`;
  $('dl-bar').style.width = '0%';
  const t0 = performance.now();
  const totalTries = 2;
  let lastErr = null;
  try {
    for (let attempt = 1; attempt <= totalTries; attempt++) {
      try {
        const res = await S.client.downloadFile(name, {
          onProgress: (done, total) => {
            const p = total ? (done / total) * 100 : 0;
            $('dl-bar').style.width = p.toFixed(2) + '%';
            const sec = Math.max(0.001, (performance.now() - t0) / 1000);
            const kbs = done / 1024 / sec;
            const eta = kbs > 0 && total > done ? ` · 剩余约 ${Math.ceil((total - done) / 1024 / kbs)} s` : '';
            $('dl-text').textContent = `${name}：${(done / 1024).toFixed(0)} / ${(total / 1024).toFixed(0)} KB（${p.toFixed(1)}%，${kbs.toFixed(1)} KB/s${eta}）`;
          },
        });
        lastErr = null;
        $('dl-bar').style.width = '100%';
        const secs = ((performance.now() - t0) / 1000).toFixed(1);
        const isEcg = /^R/i.test(name);
        // 统一行为：下载 → 落盘（不再让你在「下载/仅保存」之间选）
        downloadBlob(withDat(name), new Blob([res.data], { type: 'application/octet-stream' }));
        $('dl-text').innerHTML =
          `${name}：完成，共 ${res.data.length} 字节（${MB(res.data.length)}），用时 ${secs} s，<b>已保存到浏览器下载目录</b>` +
          (isEcg ? ' · <a href="#" id="dl-open-record" style="color:#7ee7ff">在「记录回放」里打开波形</a>' : '');
        toast(`已下载并保存 ${withDat(name)}（${MB(res.data.length)}）`, 'ok', 3600);
        logLine('evt', `下载完成并保存 ${name}：${res.data.length} 字节，${secs} s`);
        if (isEcg) {
          // 顺手解码好，但**不切走标签页**（想看图点上面那个链接）
          await loadRecord(res.data, name, '设备下载');
          const link = $('dl-open-record');
          if (link) {
            link.addEventListener('click', (ev) => {
              ev.preventDefault();
              switchTab('records');
              toast('已在「记录回放」打开', 'ok', 2000);
            });
          }
        }
        return;
      } catch (e) {
        lastErr = e;
        console.error(e);
        logLine('err', `下载第 ${attempt} 次失败：${downloadErrorText(e)}`);
        if (!S.client) { // 中途断开：立刻收手，别白等 800 ms，也别把 null 错误丢给用户
          lastErr = new Error('连接已断开，下载中止（如果设备还连着，重新连接后再试）');
          break;
        }
        if (attempt < totalTries) {
          $('dl-text').textContent = `第 ${attempt} 次失败（${downloadErrorText(e)}），800 ms 后重试…`;
          await new Promise((r) => setTimeout(r, 800));
        }
      }
    }
    throw lastErr;
  } catch (e) {
    const txt = downloadErrorText(e);
    $('dl-text').innerHTML = '下载失败：' + txt + frameTail(e);
    toast('下载失败：' + txt, 'err', 6000);
  } finally {
    S.dlBusy = false;
    btns.forEach((b) => { b.disabled = false; });
    if (S.client) setConnectedUI(true); // 下载结束，按连接/轮询状态复原按钮
    updateLinkCard();
    resumePolling(wasLive);
  }
}

/* ------------------------------------------------------------------ 记录回放 */

/** 记录回放的时间窗（秒）：<select> 取不到值时兜底 10 s */
function recWin() {
  return Number($('sel-record-window').value) || 10;
}

async function loadRecord(bytes, name, origin) {
  const meta = $('record-meta');
  meta.innerHTML = '<div class="mi">解码中…（大文件需要 1~3 秒）</div>';
  await new Promise((r) => setTimeout(r, 30)); // 让 UI 先刷新
  let dec;
  const t0 = performance.now();
  try {
    dec = core.decodeDat(bytes);
  } catch (e) {
    meta.innerHTML = `<div class="mi bad">解码失败<b>${friendlyError(e)}</b></div>`;
    toast('解码失败：' + friendlyError(e), 'err', 4200);
    logLine('err', `解码 ${name} 失败：${friendlyError(e)}`);
    return null;
  }
  const ms = performance.now() - t0;
  S.record = { dec, raw: bytes, name };

  const dur = dec.samples.length / dec.samplingRate;
  const mi = (k, v, cls = '') => `<div class="mi ${cls}"><span>${k}</span><b>${v}</b></div>`;
  meta.innerHTML =
    mi('来源 / 文件名', `${origin} · ${name}`) +
    mi('文件大小', `${bytes.length} 字节（${MB(bytes.length)}）`) +
    mi('记录时长 recordingTime', `${dec.recordingTime} s（${hms(dec.recordingTime)}）`) +
    mi('有效样本（剥离填充）', `${dec.samples.length} 点 / ${dur.toFixed(1)} s`) +
    mi('解码点数（原始）', `${dec.decodedPoints}`) +
    mi('尾部填充 0x7FFF', `${dec.padding} 点`) +
    mi('magic 0xA55A0438', (dec.magicOk ? '通过' : '不匹配 0x' + dec.magic.toString(16)), dec.magicOk ? 'ok' : 'bad') +
    mi('dataCrc（CRC-16/CCITT-FALSE）', dec.crcOk ? `通过 0x${dec.dataCrc.toString(16).toUpperCase()}` : `不匹配（算出 0x${dec.dataCrcCalc.toString(16).toUpperCase()}）`, dec.crcOk ? 'ok' : 'bad') +
    mi('采样率', `${dec.samplingRate} Hz`) +
    mi('值域（raw ADC）', dec.quantile && dec.quantile.min !== undefined ? `${dec.quantile.min} … ${dec.quantile.max}（p50 ${dec.quantile.p50}）` : '—') +
    mi('解码耗时', `${ms.toFixed(0)} ms`);

  const win = recWin();
  S.recView.setRecord(dec, { startSec: 0, windowSec: win });
  S.recView.setOptions({ mode: 'record', windowSec: win, gain: 1, autoScale: true, filter: 'none', unit: 'mV' });
  S.recView.setMeta({ statusText: name, unit: 'mV' });
  S.recView.render();

  const sl = $('sel-record-start');
  sl.max = Math.max(0, dur - win);
  sl.value = 0;
  sl.disabled = false;
  $('sel-record-window').disabled = false;
  updateRecLabel();
  for (const id of ['btn-export-csv', 'btn-export-txt', 'btn-export-png', 'btn-save-dat', 'btn-record-prev', 'btn-record-next']) $(id).disabled = false;
  drawOverview();
  updateRecordStats();
  logLine('evt', `已加载记录 ${name}：${dec.samples.length} 点 / ${dur.toFixed(1)} s，CRC ${dec.crcOk ? '通过' : '不通过'}，耗时 ${ms.toFixed(0)} ms`);
  toast(`已解码 ${name}（${dec.samples.length} 点 / ${hms(dec.recordingTime)}）`, dec.crcOk ? 'ok' : '', 3600);
  return dec;
}

function updateRecLabel() {
  const d = S.record ? S.record.dec.samples.length / S.record.dec.samplingRate : 0;
  const st = Number($('sel-record-start').value) || 0;
  const win = recWin();
  $('rec-start-label').textContent = `${st.toFixed(1)} s ~ ${Math.min(d, st + win).toFixed(1)} s / 共 ${d.toFixed(1)} s`;
}

/**
 * 全览包络：直接交给 EcgView 的 renderOverview —— 它按 dec 做 WeakMap 缓存、
 * 自动跳过 0x7FFF 无效点、并画视窗高亮框（10.8M 点首次 13ms、之后 0.14ms）。
 * （早期版本在这里自己逐点扫，滑块一拖就是几十毫秒的卡顿。）
 */
function drawOverview() {
  const cv = $('record-overview');
  if (!cv || !S.record) return;
  const st = Number($('sel-record-start').value) || 0;
  const win = recWin();
  try {
    renderOverview(cv, S.record.dec, { windowStart: st, windowSec: win });
  } catch (e) {
    logLine('err', '全览绘制失败：' + friendlyError(e));
  }
}

function updateRecordStats() {
  if (!S.record) return;
  const g = S.recView.getStats ? S.recView.getStats() : {};
  let extra = '';
  try {
    const { detectRPeaks } = window.__er1dsp || {};
    if (detectRPeaks && g.viewStart !== undefined) {
      const fs = S.record.dec.samplingRate;
      const a = Math.floor(g.viewStart * fs), b = Math.floor((g.viewEnd || g.viewStart + 10) * fs);
      const seg = S.record.dec.mv.subarray(a, b);
      const r = detectRPeaks(seg, fs);
      extra = ` · 本屏 HR≈${r.hr ? r.hr.toFixed(1) : '--'} bpm（${r.peaks.length} 个 R 波）`;
    }
  } catch (e) { /* 忽略：统计不是关键路径 */ }
  $('record-stats').textContent =
    `点数 ${S.record.dec.samples.length} · 视窗绘制 ${g.samplesDrawn || 0} · 渲染 ${f2(g.lastRenderMs || 0)} ms · 视窗 ${f2(g.viewStart || 0)}–${f2(g.viewEnd || 0)} s${extra}`;
}

/* ------------------------------------------------------------------ 导出 */

function downloadBlob(name, blob) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = name;
  document.body.appendChild(a);
  a.click();
  setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 1500);
}

function bigWarn(points, what) {
  if (points < 1000000) return true;
  return window.confirm(`这条记录有 ${points} 个采样点，导出 ${what} 大约需要 ${(points * 12 / 1048576).toFixed(0)} MB 内存与十几秒，可能让页面卡一下。继续吗？`);
}

$('btn-export-csv').addEventListener('click', () => {
  if (!S.record) return;
  const { dec, name } = S.record;
  if (!bigWarn(dec.samples.length, 'CSV')) return;
  const parts = [];
  let buf = ['index,time_s,raw_adc,mV'];
  const dt = 1 / dec.samplingRate;
  for (let i = 0; i < dec.samples.length; i++) {
    buf.push(`${i},${(i * dt).toFixed(5)},${dec.samples[i]},${dec.mv[i].toFixed(4)}`);
    if (buf.length >= 50000) { parts.push(buf.join('\n') + '\n'); buf = []; }
  }
  parts.push(buf.join('\n') + '\n');
  downloadBlob(name.replace(/\.dat$/i, '') + '.csv', new Blob(parts, { type: 'text/csv' }));
  toast('CSV 已导出（可在 Excel / Python 里直接分析）', 'ok');
  logLine('evt', `导出 CSV：${dec.samples.length} 行`);
});

$('btn-export-txt').addEventListener('click', () => {
  if (!S.record) return;
  const { dec, name } = S.record;
  if (!bigWarn(dec.samples.length, '官方 txt')) return;
  const head = `F-0-01,${dec.samplingRate},II,405`;
  const parts = [];
  let buf = [];
  for (let i = 0; i < dec.samples.length; i++) {
    buf.push(dec.samples[i]);
    if (buf.length >= 50000) {
      parts.push((parts.length ? ',' : head + ',') + buf.join(','));
      buf = [];
    }
  }
  parts.push((parts.length ? ',' : head + ',') + buf.join(','));
  downloadBlob(name.replace(/\.dat$/i, '') + '.txt', new Blob(parts, { type: 'text/plain' }));
  toast('官方 AI 平台 txt 已导出（F-0-01,125,II,405,...）', 'ok');
});

$('btn-export-png').addEventListener('click', () => {
  if (!S.record || !S.recView) return;
  try {
    const url = S.recView.toPngDataUrl();
    const a = document.createElement('a');
    a.href = url;
    a.download = (S.record.name || 'er1').replace(/\.dat$/i, '') + '.png';
    document.body.appendChild(a);
    a.click();
    a.remove();
    toast('当前视窗 PNG 已导出', 'ok');
  } catch (e) {
    toast('导出 PNG 失败：' + friendlyError(e), 'err');
  }
});

$('btn-save-dat').addEventListener('click', () => {
  if (!S.record) return;
  downloadBlob(withDat(S.record.name || 'er1'), new Blob([S.record.raw], { type: 'application/octet-stream' }));
  toast('原始 .dat 已保存（未做任何改动）', 'ok');
});

/* ------------------------------------------------------------------ 记录交互 */

$('sel-record-start').addEventListener('input', () => {
  if (!S.record) return;
  S.recView.setView({ startSec: Number($('sel-record-start').value), windowSec: recWin() });
  updateRecLabel();
  drawOverview();
  updateRecordStats();
});
$('sel-record-window').addEventListener('change', () => {
  if (!S.record) return;
  const win = recWin();
  const dur = S.record.dec.samples.length / S.record.dec.samplingRate;
  const sl = $('sel-record-start');
  sl.max = Math.max(0, dur - win);
  if (Number(sl.value) > Number(sl.max)) sl.value = sl.max;
  S.recView.setOptions({ windowSec: win });
  S.recView.setView({ startSec: Number(sl.value), windowSec: win });
  updateRecLabel(); drawOverview(); updateRecordStats();
});
$('btn-record-prev').addEventListener('click', () => {
  if (!S.record) return;
  const win = recWin();
  const sl = $('sel-record-start');
  sl.value = Math.max(0, Number(sl.value) - win);
  sl.dispatchEvent(new Event('input'));
});
$('btn-record-next').addEventListener('click', () => {
  if (!S.record) return;
  const win = recWin();
  const sl = $('sel-record-start');
  sl.value = Math.min(Number(sl.max), Number(sl.value) + win);
  sl.dispatchEvent(new Event('input'));
});

$('btn-load-dat').addEventListener('change', async (ev) => {
  const f = ev.target.files && ev.target.files[0];
  if (!f) return;
  const buf = new Uint8Array(await f.arrayBuffer());
  await loadRecord(buf, f.name, '本地文件');
  ev.target.value = '';
});

$('btn-load-sample').addEventListener('click', async () => {
  const btn = $('btn-load-sample');
  btn.disabled = true;
  btn.textContent = '加载中…';
  try {
    const r = await fetch('samples/R20210930114104.dat', { cache: 'no-store' });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    const buf = new Uint8Array(await r.arrayBuffer());
    await loadRecord(buf, 'R20210930114104.dat', '内置官方样本');
  } catch (e) {
    toast('加载内置样本失败：' + friendlyError(e), 'err', 4000);
  } finally {
    btn.disabled = false;
    btn.textContent = '加载内置官方真实样本';
  }
});

/* ------------------------------------------------------------------ 实时控件 */

$('sel-window').addEventListener('change', () => S.liveView.setOptions({ windowSec: Number($('sel-window').value) }));
$('sel-gain').addEventListener('change', () => {
  const v = Number($('sel-gain').value);
  S.liveView.setOptions({ gain: v === 0 ? 1 : v, autoScale: v === 0 });
});
$('sel-filter').addEventListener('change', () => S.liveView.setOptions({ filter: $('sel-filter').value }));
$('chk-grid').addEventListener('change', () => S.liveView.setOptions({ showGrid: $('chk-grid').checked }));

/* ------------------------------------------------------------------ Tab / 日志事件 */

function switchTab(name) {
  document.querySelectorAll('.tab').forEach((b) => b.classList.toggle('active', b.dataset.tab === name));
  document.querySelectorAll('.panel').forEach((p) => p.classList.toggle('active', p.id === 'panel-' + name));
  if (name === 'records') { drawOverview(); updateRecordStats(); }
}

document.querySelectorAll('.tab').forEach((b) => b.addEventListener('click', () => switchTab(b.dataset.tab)));
$('btn-log-clear').addEventListener('click', () => { S.logLines = []; $('log-list').innerHTML = ''; });
$('chk-log-hex').addEventListener('change', relog);

/* ------------------------------------------------------------------ 绑定按钮 */

$('btn-connect').addEventListener('click', onConnect);
$('btn-disconnect').addEventListener('click', onDisconnect);
$('btn-rt-start').addEventListener('click', startRealtime);
$('btn-rt-stop').addEventListener('click', () => { S.rtAutoPaused = false; stopRealtime(); toast('已停止实时轮询'); });
$('btn-sync-time').addEventListener('click', cmdSyncTime);
$('btn-get-config').addEventListener('click', cmdGetConfig);
$('btn-set-vibrate').addEventListener('click', cmdSetVibrate);
$('btn-get-axis').addEventListener('click', cmdGetAxis);
$('btn-stop-ecg').addEventListener('click', cmdStopEcg);
$('btn-list-files').addEventListener('click', cmdListFiles);

window.addEventListener('resize', () => {
  drawOverview();
  if (S.liveView && S.liveView.resize) S.liveView.resize();
  if (S.recView && S.recView.resize) S.recView.resize();
});

/* ------------------------------------------------------------------ 启动 */

function boot() {
  buildCards();
  resetCards();

  const cvLive = $('live-canvas');
  const cvRec = $('record-canvas');
  S.liveView = new EcgView(cvLive, { mode: 'live', windowSec: 6, gain: 2, showGrid: true, filter: 'smooth', unit: 'mV' });
  S.recView = new EcgView(cvRec, { mode: 'record', windowSec: 10, gain: 1, autoScale: true, showGrid: true, filter: 'none', unit: 'mV' });
  // 实时空波形先画一次网格，避免白屏
  S.liveView.render();
  S.recView.render();

  if (!isWebBluetoothAvailable() && !isMockMode()) {
    alertBanner(
      '这个环境没有 Web Bluetooth（不是 Chrome/Edge，或页面不是安全上下文）。真机请用桌面版 Chrome/Edge + 蓝牙适配器，' +
      '或安卓 Chrome + <span class="mono">adb reverse tcp:8787 tcp:8787</span> 后访问 <span class="mono">http://localhost:8787/</span>。<br>' +
      '只想看界面和完整流程（含从“设备”下载官方 47 分钟真实记录并解码）：<a href="?mock=1" style="color:#7ee7ff">点这里用模拟设备打开</a>（或自己加 <span class="mono">?mock=1</span>）。', '');
  }
  setConnectedUI(false);
  syncFilterUI();
  logLine('info', 'ER1 WebBLE 控制台已就绪。协议核心：0xA5 帧 / CRC-8 (poly 0x07) / 差分压缩 .dat（125 Hz）。');
  logLine('info', isMockMode()
    ? '当前是模拟设备模式（?mock=1）：用真实协议帧跑通全流程，不需要蓝牙。'
    : '真机模式：点「连接」→ 在浏览器弹窗里选 ER1 系列设备。不接设备只想看界面/流程可在地址后加 ?mock=1。');

  // 给自动化/调试用的钩子
  window.__er1 = { S, core, switchTab, loadRecord, toast, isMockMode };
  import('./dsp.js').then((dsp) => { window.__er1dsp = dsp; }).catch(() => {});
}

boot();
