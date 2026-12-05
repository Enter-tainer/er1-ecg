# webble 接口契约（冻结版 v1）

> 所有模块**必须**严格按本文件实现。谁想改接口，先发消息给 lead，由 lead 改本文件并广播。
> 每个文件**只有一个 owner**，不要碰别人的文件。

## 目录 / owner

| 文件 | owner | 说明 |
|---|---|---|
| `webble/er1core.js` | lead（**冻结**） | 协议核心：帧/CRC/命令/解析/`.dat` 编解码。已验证正确，不要改。 || `webble/transport.js` | ble-dev | `Transport`（真机 BLE + 模拟设备）+ `Er1Client`（命令/等待/文件下载状态机） |
| `webble/mockdevice.js` | ble-dev | 模拟 ER1 设备（字节级真实帧，随机切包投递） |
| `webble/ecgview.js` | view-dev | `EcgView` Canvas 波形渲染（实时 sweep + 记录回放） |
| `webble/dsp.js` | view-dev | `filterSignal` / `detectRPeaks` / `envelopeDecimate` |
| `webble/index.html` / `style.css` / `app.js` / `serve.py` | 维护者 | 页面骨架、样式、DOM 逻辑、本地静态服务器 |
| `webble/test_core.mjs` / `test_integration.mjs` | verifier | 测试（verifier 只改自己的测试文件） |
| `webble/samples/` | 维护者 | 内置样本（`R20210930114104.dat` 官方真实 47min 记录） |

**通用**：ESM（`export` / `import`），浏览器 + Node 双用，**零依赖、零构建**。
Node 侧表示层用 `Uint8Array`；不要用 `Buffer`、不要用 `require`、不要用顶层 `await`（浏览器 `<script type="module">` 里 `await` 只能在函数内）。
中文注释与中文 UI 文案。

---

## 1. `transport.js`

```js
import { UUID, CMD, FrameParser, encodeFrame, decodeFrame, hex } from './er1core.js';

export { UUID };
export function isWebBluetoothAvailable(): boolean;      // navigator.bluetooth 存在且可用

/** 统一传输接口（BLE 与模拟设备同一套语义） */
export class Transport {
  get kind()                    // 'ble' | 'mock'
  get name()                    // 设备名（未连接时 ''）
  get connected()               // boolean
  async connect()               // 连接 + 订阅 notify + 喂 FrameParser
  async disconnect()
  async write(bytes)            // 发送一条完整帧（Uint8Array）
  onFrame(cb)                   // cb(frame) frame=er1core.decodeFrame 的返回对象；返回 unsubscribe()
  onStatus(cb)                  // cb({state:'connecting'|'connected'|'disconnected'|'error', detail?})；返回 unsubscribe()
  onLog(cb)                     // cb({dir:'tx'|'rx'|'info'|'error', bytes?, text?})；返回 unsubscribe()
}

/** 真机：必须在用户手势里第一个 await 调用（内部会调 navigator.bluetooth.requestDevice） */
export async function createBleTransport(opts = {}): Promise<Transport>
//   opts = { acceptAll = true, namePrefixes = ['ER1'], optionalServices = [UUID.service] }
//   实现要点：
//   - acceptAll=true → requestDevice({acceptAllDevices:true, optionalServices:[UUID.service]})
//     否则用 filters:[{namePrefix}]（Chrome 只支持 namePrefix 精确前缀，UI 可多选）
//   - device.gatt.connect() → getPrimaryService(UUID.service)
//     → getCharacteristic(UUID.notify).startNotifications() + addEventListener('characteristicvaluechanged')
//     → getCharacteristic(UUID.write)
//   - write: 若 char.properties.writeWithoutResponse → writeValueWithoutResponse，否则 writeValue；
//     两者都失败再互补重试一次；把 TX 原始字节通过 onLog 发出去
//   - 'gattserverdisconnected' 事件 → onStatus 发 disconnected，connected=false

/** 模拟设备（无蓝牙也能全流程跑；浏览器与 Node 都可用） */
export function createMockTransport(opts = {}): Transport
//   opts = { name = 'ER1 0300（模拟）', samplesBase = 'samples/',
//            fetchImpl = globalThis.fetch, chunkSize = 137, rtPoints = 25 }
//   Node 下调用方通过 opts.readSampleFile(name) -> Uint8Array 注入真实样本（见 mockdevice.js）
```

### `Er1Client`（协议会话层，**不碰 DOM**，必须能在 Node 里直接测）

```js
export class Er1Client {
  constructor(transport, { timeout = 3000, rtPoints = 125 } = {})
  get transport()
  async connect(); async disconnect();

  onLog(cb)        // 透传 transport.onLog
  onEvent(cb)      // cb({type, ...}) 见下

  async getInfo()            // -> { frame, info }            info = core.parseInfo(content)
  async getConfig()          // -> { frame, config }          config = core.parseConfig(content)
  async setConfig(cfg)       // -> { frame, ok }              core.encodeConfig(cfg)
  async setVibrate(en, t1, t2)
  async getRtData()          // -> { frame, param, wave }     core.parseRtData(content)
  async getRtAxis()          // -> { frame, content, hex }    原始内容（页面只展示 hex）
  async syncTime(date = new Date())
  async stopEcg(); async reset(); async factoryReset()
  async getFileList()        // -> { frame, count, files:[string] }
  async downloadFile(name, { onProgress, startOffset = 0 } = {})
                             // -> { name, data: Uint8Array, size }
                             // 状态机严格照 er1lib/transport.py:259-315：
                             //   READ_FILE_START(name,0) → content[:4] u32LE = 文件总大小
                             //   size==0 → READ_FILE_END 直接返回空
                             //   循环 READ_FILE_DATA(offset) 追加，offset += content.length 直到 offset>=size
                             //   READ_FILE_END 后校验 index===size，否则抛错
  async request(cmd, frameBytes, { timeout } = {})  // 按 cmd 匹配响应（不校验 pkgNo）
}
```

**错误约定**：所有失败抛 `Error`，带属性 `code`：
`'timeout'`（超时）/ `'device'`（pkgType!=1，带 `pkgType`）/ `'not-connected'` / `'overflow'`（收包溢出）。
`onEvent` 事件（app.js 会用）：`{type:'frame', frame}`、`{type:'tx', bytes}`、`{type:'rx', bytes}`、`{type:'error', error}`。

---

## 2. `mockdevice.js`

```js
export function createMockDevice(opts = {}): MockDevice
// MockDevice 内部只做两件事：收到请求帧 → 生成响应帧 → 用随机切分异步回调投递给“传输层”
// opts = { name, rtPoints = 25, chunkSize = 137, files: [{name, bytes|loader}] }
export function defaultMockFiles(opts)   // -> [{name, loader: async () => Uint8Array}]
```

模拟设备必须实现：
- `GET_INFO 0xE1` → 48+ 字节 content，`core.parseInfo` 能解析出：hw `'A'`、fw `2.0.0.0`（**四段**，App 源码 `Er2DeviceInfo.java:52` = `bArr[4].bArr[3].bArr[2].bArr[1]`，不做裁剪）、branchCode `'0300'`、SN `'ER1MOCK0001'`、protocolMaxLen 500、设备时间 = 当前时间。
- `GET_RT_DATA 0x03` → 20B RtParam + RtWave（`rtPoints` 个 int16）。波形来自 `core.synthEcg` 生成的**连续**长信号（60s 循环，跨响应边界不能断），心率在 68~86 之间缓慢漂移；`recordTime` 随连接时长增长；电量从 94% 缓慢下降；`sysFlag` bit3 导联 ON，偶尔（每 ~40s 一次、持续 ~1.5s）翻成 OFF 以便看到「导联脱落」；`runStatus` 低 4 位 = 2（记录中）。
- `GET_CONFIG 0x00` → 12B 配置；`SET_CONFIG 0x04`（12B）与 `SET_VIBRATE`（3B）→ pkgType 1 并记住；`GET_RT_AXIS 0x09` → 6B 三轴；`SET_TIME 0xEC`/`STOP_ECG 0x05`/`RESET 0xE2`/`FACTORY_RESET 0xE3/0xEE` → pkgType 1。
- `GET_FILE_LIST 0xF1` → `[count][count × 16B 名字]`；默认 3 个文件：
  `R20210930114104`（官方真实样本，走 loader 注入）、`R20261018103000`（现造 30s 合成记录，用 `core.encodeDat(core.synthEcg(30, 74, 7))`）、`E20210930114104`（事件文件，按 `docs/ble-protocol.md` §4.4 生成 8 个事件）。
  > **名字是无扩展名的**：字段只有 16 字节（`docs/ble-protocol.md:333`：`R20261018103000` = 15 字符 + 1 个 `\0`），
  > `.dat` 是 App 落盘时自己追加的（`DownloadHelper` → `... + ".dat"`）。所以**不要**在设备文件列表里带 `.dat`。
- `READ_FILE_START 0xF2` → content = u32LE 文件总大小；`READ_FILE_DATA 0xF3` → 从 offset 起**最多 200 字节**（模拟设备单包上限）；offset 越界 → pkgType 0xe2；`READ_FILE_END 0xF4` → pkgType 1。
- **响应帧必须用 `encodeFrame` 真编码**，并按 `chunkSize` **随机切包**（例如 1~chunkSize 字节一段，`setTimeout(..., 2~8ms)` 逐段投递），投递时故意把两个响应粘在一起（概率 ~15%），从而真正压测 `FrameParser`。
- 未知 cmd → pkgType 0xfd（不支持）；pkgNo 回显请求的 pkgNo。
- **接触即可用**：`connect()` 成功不需要任何权限；`disconnect()` 停掉定时器。

---

## 3. `ecgview.js` / `dsp.js`

```js
export class EcgView {
  constructor(canvas, opts = {})
  // opts = { mode:'live'|'record', windowSec:6, gain:1, autoScale:true,
  //          showGrid:true, filter:'none'|'smooth'|'notch', bg:'#0b1220', fg:'#22d3ee' }
  setOptions(patch)                  // 局部更新，内部做合法性收敛后重绘
  push(samples, meta)                // 实时模式：Int16Array|Float32Array|number[]（mV 或 raw 由 setOptions({unit}) 决定）
  setRecord(dec, { startSec, windowSec })   // 记录模式：dec = core.decodeDat 的返回；内部只保存引用
  setView({ startSec, windowSec })
  setMeta({ hr, leadOff, battery, statusText, unit })
  render()                           // 幂等；内部 requestAnimationFrame 节流（自行实现，不要每 push 都同步画）
  clear()
  toPngDataUrl(): string             // 导出当前画面（canvas.toDataURL('image/png')）
  getStats(): { mode, points, samplesDrawn, fps, viewStart, viewEnd, yMin, yMax }
  resize()                           // 监听 ResizeObserver + devicePixelRatio
}
export function filterSignal(samples, fs = 125, { smooth = true, notch50 = true, baseline = true } = {}): Float32Array
export function detectRPeaks(samples, fs = 125): { peaks: Int32Array, hr: number, rrMs: number[] }
export function envelopeDecimate(samples, buckets = 2000): { min: Float32Array, max: Float32Array }
```

要求：
- **10,800,000 点（24h）不能卡死**：`record` 模式渲染必须只处理当前视窗，且每像素列取 min/max（用 `envelopeDecimate` 或等价的分桶），绝不能全量逐点画。
- 网格：标准心电纸风格（小格 1mm、大格 5mm），深色底 + 淡青网格，1mV = 10mm 标尺；最近 1s 之外有淡出更好。
- `live` 模式：从右向左 sweep，超窗自动滚动；`record` 模式：静态视窗 + 视窗内标尺。
- 抗锯齿关闭（`imageSmoothingEnabled=false`）；像素对齐用 `Math.round` 避免糊。
- 空数据、NaN、极值（±32768）都要安全，不抛异常。
- **无效点哨兵 0x7FFF（32767）**：`decodeDat` 返回的 `nullMask: Uint8Array`（1=该点是哨兵）与
  `nullCount`；`dec.mv` 里这些点已经是 **0**（与 App `NULL_VALUE=32767`、Python `adc_to_mv` 口径一致），
  但 `dec.samples` 保留原始 32767。`record` 模式渲染**必须**在 `nullMask[i]===1` 处**断开折线**
  （不能连过去），否则会画出到 0 的竖直假线；`push()` 进来的实时样本若等于 32767 同样按无效点处理。
  24h 真实样本里 mid-file 有 1549 / 3545 个这样的点（已实测）。
- `toPngDataUrl()` 在 Node 无 canvas 时会失败 —— 允许抛错，但 app.js 会 try/catch。

---

## 4. DOM 契约（`index.html` 里已存在的 id，app.js 只用这些）

```
#btn-connect       <button>  连接
#btn-disconnect    <button>  断开
#chk-filter-er1    <input type=checkbox>  只显示 ER1 系列（requestDevice 的 namePrefix 白名单）
#filter-wrap       <label>   上面那个复选框的外层（模式/连接状态变化时禁用+置灰）
#conn-status       <span>    文本状态
#conn-dot          <span>    圆点，class 含 'ok'/'err'/'idle' 之一
#dev-name          <span>
#cards             <div>     动态渲染的卡片容器（app.js 生成）
#tabbar            <div>     <button data-tab="live|files|records|log">
#panel-live #panel-files #panel-records #panel-log   <section>
#live-canvas       <canvas>
#live-hr #live-hr-big #live-extra   <span>/<div>
#live-stat         <div>     画布右下角统计（字体小）
#btn-rt-start #btn-rt-stop  <button>
#sel-window #sel-gain #sel-filter #chk-grid  <select>/<input>
#btn-sync-time #btn-get-config #btn-set-vibrate #btn-get-axis #btn-stop-ecg  <button>
#chk-hr-alarm #cfg-hr-high1 #cfg-hr-high2  振动提醒表单
#config-out        <pre>
#btn-list-files    <button>
#file-hint         <span>    文件列表诊断行（设备返回的 pkgType/count/原始帧）
#file-table        <tbody>
#dl-progress       <div> 内含 #dl-bar(内层宽度%) 与 #dl-text
#record-canvas     <canvas>
#record-meta       <div>（app.js 填）
#record-overview   <canvas>（全览缩略图）
#sel-record-start #sel-record-window #btn-record-prev #btn-record-next  <input>/<button>
#btn-load-dat      <input type="file">
#btn-load-sample   <button>  加载内置官方真实样本
#btn-export-csv #btn-export-txt #btn-export-png #btn-save-dat  <button>
#record-stats      <div>
#rec-start-label   <span>
#log-list          <div>  日志行容器
#btn-log-clear #chk-log-hex  <button>/<input>
#toast             <div>
```

**连接模式（v2，已去掉界面上的模式下拉框）**：界面**只有真机 BLE**。模拟设备只在这两处可达：
`?mock=1`（URL 查询参数）或自动化设 `globalThis.__ER1_FORCE_MOCK__ = true`（每次连接时读取，导入后再设也生效）。
`app.js` 用 `isMockMode()` 判定；测试脚本请改用这个钩子，不要再找 `#conn-mode`（该元素已删除）。

## 5. 验收（verifier 独立复核，lead 最终跑）

1. `node webble/test_core.mjs` → 全 PASS（verifier 先修 3 处**测试自身**的 bug）
2. `node webble/test_integration.mjs` → Er1Client × MockTransport：info/config/RT/文件下载 → 下载到的 `R20210930114104.dat` 与磁盘上官方样本**逐字节相同** → `decodeDat` 后 `crcOk && magicOk && samples.length===345921`
3. JS 解码器 × Python `er1lib` 在 3 个官方样本上**抽样逐点一致**
4. Chrome 无头/有头打开 `http://127.0.0.1:8787`：演示模式连接 → 波形 canvas 有像素 → 4 个 tab 都能开 → 控制台 0 error → 截图存 `out/webble/`
