/**
 * wasm 模块加载（看板与入库页共用）。
 *
 * 为什么单独一个模块：`src/wasm/` 是 wasm-pack 的构建产物且被 `.gitignore` 掉了，
 * 没构建时不能把整个前端构建搞崩。两个页面都要用它，所以加载逻辑（含 `import.meta.glob`
 * 兜底与 init）只放这里一份 —— 之前在 `upload.ts` 里独有一份，看板要用就得复制。
 *
 * 只声明**确实会被 JS 调用**的导出；`src/wasm/*.d.ts` 不进版本库，类型只能手写。
 *
 * 注意 `decodeL0HeaderJson` 返回的是 JSON 字符串（Rust 侧 `format!` 拼的），
 * 字段名是 camelCase，见 `L0Header`。
 */

export interface L0Header {
  version: number;
  flags: number;
  fsHz: number;
  t0UnixMs: number;
  nSamples: number;
  blockSamples: number;
  nBlocks: number;
  nInvalid: number;
  hasValidBitmap: boolean;
  bytes: number;
  bytesPerSample: number;
}

/** ECGL0 相关的导出（看板只用这几个）。 */
export interface EcgL0Module {
  default: (input?: unknown) => Promise<unknown>;
  /** `encodeL0(adc, t0UnixMs, anchors?)` → ECGL0 字节 */
  encodeL0: (adc: Int16Array, t0UnixMs: number, anchors?: Uint32Array) => Uint8Array;
  /** 全量解码 → ADC */
  decodeL0: (bytes: Uint8Array) => Int16Array;
  /** 窗口随机访问：`decodeL0Window(bytes, start, len)` → ADC */
  decodeL0Window: (bytes: Uint8Array, start: number, len: number) => Int16Array;
  /** 头字段 JSON（字段名 camelCase） */
  decodeL0HeaderJson: (bytes: Uint8Array) => string;
  /** valid 位图（`1` = 有效）；容器里没有位图时返回**空数组**（语义 = 全部有效） */
  decodeL0Valid: (bytes: Uint8Array) => Uint8Array;
  /**
   * 一天完整 109 列 daily。参数顺序见 `docs/daily-rust-contract.md`。
   * `rids` 是 `|` 分隔的 record_id；所有数组按拍对齐。
   */
  computeDailyJson: (
    day: string,
    rids: string,
    tMs: Float64Array,
    rrMs: Float64Array,
    isNn: Uint8Array,
    quality: Float32Array,
    ectopic: Uint8Array,
    missed: Uint8Array,
    recordIdx: Uint16Array,
    hourlyTMs: Float64Array,
    hourlyRsp: Float32Array,
    hourlyPause2: Int32Array,
    hourlyPause3: Int32Array,
    hourlyEctopic: Int32Array,
    hourlyTachy: Float32Array,
    hr1Ms: Float64Array,
    hr1Hr: Float32Array,
  ) => string;
}

export interface LoadedEcg {
  module: EcgL0Module | null;
  /** 命中的产物路径（日志/自检显示用） */
  key: string;
  /** 失败原因（成功时为空串） */
  error: string;
}

let cached: Promise<LoadedEcg> | null = null;

/**
 * 加载并初始化 wasm 模块（进程内只做一次）。
 *
 * 返回 `module: null` 表示没构建或加载失败 —— 调用方必须自己决定降级方式，
 * 不要在这里抛异常：入库页要能退回 mock 演练，看板要能显示可读的错误。
 */
export function loadEcgModule(): Promise<LoadedEcg> {
  if (cached) return cached;
  cached = (async (): Promise<LoadedEcg> => {
    const mods = import.meta.glob('./wasm/ecg_core.js') as Record<string, () => Promise<unknown>>;
    const key = Object.keys(mods)[0];
    if (!key) {
      return { module: null, key: '', error: '没找到 src/wasm/ecg_core.js（未构建）' };
    }
    try {
      const mod = (await mods[key]()) as EcgL0Module;
      if (typeof mod.decodeL0Window !== 'function' || typeof mod.decodeL0 !== 'function') {
        throw new Error('wasm 模块缺少 decodeL0 / decodeL0Window 导出');
      }
      await mod.default();
      return { module: mod, key, error: '' };
    } catch (e) {
      return { module: null, key, error: String(e) };
    }
  })();
  return cached;
}
