/**
 * DuckDB-WASM 初始化 + 查询封装。
 *
 * 为什么是这套用法（踩过的坑，别再改）：
 *  1. duckdb-wasm 的 httpfs 在纯 HTTP(S) 下**不能 glob**（glob 只支持 S3 API 那样列桶），
 *     所以调用方必须先在 JS 里把完整的文件 URL 列表拼好，再 `read_parquet([...])`。
 *     文件清单来自 D1 catalog（`/api/records`），不是目录遍历。
 *  2. 每个 URL 要先 `registerFileURL(虚拟名, url, HTTP)` 注册；虚拟名用**R2 键原样**
 *     （`data/signal/record_id=R.../data.parquet`），因为 `record_id` 这一列不在文件里，
 *     是 DuckDB 从路径里的 hive 分区推出来的。虚拟名一改，record_id 就丢了。
 *  3. 时间列一律在 SQL 里 `epoch_ms(ts)` 转成毫秒 double 再回前端。
 *     Arrow 的 Timestamp 向量在不同版本里返回 Date / BigInt / 微秒整数，不可依赖。
 *  4. 只读、同源：`/f/*` 是 Worker 的 Range 代理（CF Access Cookie 才生效），
 *     不直连 R2 域名。
 */
import * as duckdb from '@duckdb/duckdb-wasm';
import eh_worker from '@duckdb/duckdb-wasm/dist/duckdb-browser-eh.worker.js?url';

/**
 * 一个 parquet 对象：`key` 是 R2 键（也是 DuckDB 里的虚拟文件名），`url` 是取数地址。
 * `bytes` 来自 catalog；有值时用来决定「整块下载进内存」还是「走 HTTP Range」。
 * `version` 是内容版本（etag / 公式版本），同一个 key 换了版本要重下（见 `registered`）。
 */
export interface ParquetRef {
  key: string;
  url: string;
  bytes?: number | null;
  version?: string;
}

/** 查询返回的行：列名 → 标量。时间列已由 SQL 转成 epoch ms。 */
export type Row = Record<string, string | number | boolean | null>;

interface DuckHandle {
  db: duckdb.AsyncDuckDB;
  conn: duckdb.AsyncDuckDBConnection;
  version: string;
}

let handlePromise: Promise<DuckHandle> | null = null;
/**
 * 已注册的虚拟文件 → 注册时的内容版本。
 *
 * 只存 key 是不够的：同一个 key 重传覆盖后内容变了，而我们按 key 判重会把新字节当成
 * 「已注册」直接跳过，于是图表永远读旧 parquet（浏览器缓存已经由 `?v=` 解决了，
 * 这里是**进程内**的那一层）。版本不一致时先 `dropFile` 再重下。
 */
const registered = new Map<string, string>();
/** 正在下载/注册中的文件：并发调用同一个 key 时只下载一次（重复 register 会抛错） */
const inflight = new Map<string, Promise<void>>();

/**
 * 超过这个大小的对象不整块下载，仍交给 DuckDB 的 HTTP Range。
 * 指标/事件 parquet 最大 ~2.7 MB，整块下载后所有查询都在内存里；
 * signal 层（ECGL0，最大 7 MB+）不经过 parquetScan，不受影响。
 */
const MAX_BUFFER_BYTES = 8 * 1024 * 1024;
/** 并行下载数：文件很小，多开几个把 RTT 叠起来；太高会打满 Worker 连接。
 *  生产走 HTTP/2，同源请求会复用连接，12 个并发 ≈ 2 个 RTT 就能拉完一周指标。 */
const FETCH_CONCURRENCY = 12;

/** 进度/诊断信息，页面底部直接显示，排障不用开 devtools。 */
export const duckStats = {
  phase: 'init' as 'init' | 'ready' | 'error',
  version: '',
  registered: 0,
  lastQueryMs: 0,
  lastSql: '',
  error: '' as string,
  /** 整块预取：文件数 / 字节数 / 最后一批耗时 / 失败后回退 Range 的次数 */
  fetchedFiles: 0,
  fetchedBytes: 0,
  lastFetchMs: 0,
  totalFetchMs: 0,
  fetchFallbacks: 0,
};

/**
 * 只带 EH 一套（WASM exception handling，Chrome 95+/Edge 95+/Safari 15.2+/Firefox 121+）。
 *
 * ## `.wasm` 为什么不打包，而是从 R2 取
 * `duckdb-eh.wasm` 是 **32.7 MiB**，而 Cloudflare Workers 静态资源**单文件上限 25 MiB** ——
 * 打包进 `dist/` 会让 `wrangler deploy` 直接失败（实测：Asset too large）。
 * `@duckdb/duckdb-wasm@1.32.0` 的三个 bundle 全超（eh 32.66 / coi 32.39 / mvp 37.54 MiB），
 * 换版本也压不下去。
 *
 * 所以：`.wasm` 放 R2，经同源代理 `/f/assets/wasm/duckdb-eh.wasm` 取
 * （cf-worker 已实现 `PUT /api/obj/assets/wasm/*` 与 `GET /f/*` 的 Range 代理）。
 * **worker 脚本只有 773 KB，仍然照常打包**。
 *
 * 本地开发：`.env.development` 把 `VITE_DUCKDB_WASM_URL` 指到 `/dev-wasm/duckdb-eh.wasm`
 * （由 `vite.config.ts` 的 dev 中间件从 node_modules 直接喂，带 Range）。
 *
 * 生产：**走 jsDelivr，不自己托管**（2026-10-30 改）。
 *
 * 为什么不自己放 R2 了：
 *   1. 自己托管就得让 `.wasm` 也走 `/f/*`，而 `/f/*` 在 Cloudflare Access 后面 ——
 *      DuckDB 在 Web Worker 里 `compileStreaming(fetch(url))`，拿到的若是 Access 的
 *      302 登录页，Chrome 只会报一句 `HTTP status code is not ok` 的 TypeError，
 *      完全看不出原因（就这么踩了一次）。为静态的公开文件引入鉴权依赖纯属自找麻烦。
 *   2. jsDelivr 直接给 `Content-Encoding: br`，34 MB 只传 **4.95 MB**；
 *      我们放 R2 是原始 34 MB，还得指望 CF 边缘记得压缩它。
 *   3. 体积不变（本来也不进 dist），少一个部署步骤、少一个 R2 对象。
 *
 * 版本必须与 `cf/web/package.json` 里的 `@duckdb/duckdb-wasm` **完全一致**：
 * wasm 与 worker 脚本是配套的，版本错配会报莫名其妙的 ABI 错误。
 * （升级依赖时记得同步这里；`mainWorker` 仍从 node_modules 打包，不会漂。）
 */
const DUCKDB_WASM_VERSION = '1.32.0'; // ← 与 cf/web/package.json 保持一致

const WASM_URL =
  (import.meta.env.VITE_DUCKDB_WASM_URL as string | undefined) ??
  `https://cdn.jsdelivr.net/npm/@duckdb/duckdb-wasm@${DUCKDB_WASM_VERSION}/dist/duckdb-eh.wasm`;

const BUNDLES = {
  eh: {
    mainModule: WASM_URL,
    mainWorker: eh_worker,
  },
} as unknown as duckdb.DuckDBBundles;

function log(...args: unknown[]) {
  // 统一出口，浏览器验证时直接抓 console
  console.log('%c[duck]', 'color:#17A2A2', ...args);
}

/** 懒初始化 + 单例。第二次调用直接复用。 */
export async function initDuck(): Promise<DuckHandle> {
  if (handlePromise) return handlePromise;
  handlePromise = (async () => {
    duckStats.phase = 'init';
    const t0 = performance.now();
    const bundle = await duckdb.selectBundle(BUNDLES).catch(() => null);
    if (!bundle || !bundle.mainWorker) {
      throw new Error('当前浏览器不支持 WASM exception handling（DuckDB-WASM 只打了 EH 版）');
    }
    const worker = new Worker(bundle.mainWorker);
    const logger = new duckdb.VoidLogger();
    const db = new duckdb.AsyncDuckDB(logger, worker);
    await db.instantiate(bundle.mainModule, bundle.pthreadWorker);
    const conn = await db.connect();
    const version = await db.getVersion();
    duckStats.phase = 'ready';
    duckStats.version = version;
    log('ready', version, `${Math.round(performance.now() - t0)} ms`);
    return { db, conn, version };
  })();
  try {
    return await handlePromise;
  } catch (e) {
    duckStats.phase = 'error';
    duckStats.error = String(e);
    handlePromise = null;
    log('init failed', e);
    throw e;
  }
}

/**
 * 整块取一个 parquet 对象。
 *
 * 为什么不直接让 DuckDB 走 HTTP Range：线上 `/f/*` 是 Worker 转 R2，每次 Range
 * 请求都要一次边缘往返。DuckDB 读一个 parquet 至少两次（先取尾 4 字节 magic，
 * 再按 row group 取数据），一周 10 几条记录就是几十次串行往返 —— 实测 6–10 s。
 * 指标 parquet 全库也只有几 MB，一次并发 `fetch` 整块拿回来注册成内存文件，
 * 之后所有查询都是本地读，且浏览器 HTTP 缓存（`immutable`）还能跨刷新复用。
 */
async function fetchParquetBytes(ref: ParquetRef): Promise<Uint8Array> {
  const res = await fetch(ref.url, {
    credentials: 'same-origin',
    headers: { accept: 'application/vnd.apache.parquet' },
  });
  if (!res.ok) throw new Error(`${ref.url} → HTTP ${res.status}`);
  const buf = new Uint8Array(await res.arrayBuffer());
  // CF Access 未登录时会回 200 的 HTML 登录页
  if (buf.length >= 2 && buf[0] === 0x3c && buf[1] === 0x21) {
    throw new Error(`${ref.url} → 返回 HTML（可能被 CF Access 拦截），不是 parquet`);
  }
  return buf;
}

/** 有限并发跑一批异步任务（保持结果顺序；出错向上抛）。 */
async function runPool<T>(items: T[], limit: number, fn: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const item = items[next++];
      if (item !== undefined) await fn(item);
    }
  });
  await Promise.all(workers);
}

/** 注册一个 parquet：优先整块下载进内存，失败/太大则回退 HTTP Range。 */
async function ensureRegistered(ref: ParquetRef): Promise<void> {
  const token = ref.version ?? '';
  // 版本一致才算命中；版本变了要按新 URL 重下（旧字节会被 dropFile 丢掉）。
  if (registered.get(ref.key) === token) return;
  const existing = inflight.get(ref.key);
  if (existing) {
    await existing;
    if (registered.get(ref.key) === token) return;
  }
  const job = (async () => {
    const { db } = await initDuck();
    if (registered.has(ref.key)) {
      // 同名虚拟文件不能重复注册（duckdb 直接抛错）；先丢旧的再注册新的。
      await db.dropFile(ref.key).catch(() => {
        /* 文件可能已经被 drop 掉了，忽略 */
      });
      registered.delete(ref.key);
    }
    const size = ref.bytes ?? null;
    // 大小未知时不要赌：整块下载会在内存里再翻一倍，交给 DuckDB 走 HTTP Range 更安全
    // （以前把 null 当 0，会把任意大的对象全量拉进内存）。
    if (size === null || size > MAX_BUFFER_BYTES) {
      await db.registerFileURL(ref.key, ref.url, duckdb.DuckDBDataProtocol.HTTP, false);
      return;
    }
    const started = performance.now();
    try {
      const bytes = await fetchParquetBytes(ref);
      // registerFileBuffer 会把 ArrayBuffer transfer 到 worker，之后 byteLength 会变 0，
      // 所以先记大小再注册。
      const nBytes = bytes.byteLength;
      await db.registerFileBuffer(ref.key, bytes);
      const took = Math.round(performance.now() - started);
      duckStats.fetchedFiles++;
      duckStats.fetchedBytes += nBytes;
      duckStats.lastFetchMs = took;
      duckStats.totalFetchMs += took;
    } catch (e) {
      // 预取不是正确性前提：失败就退回原来的 HTTP Range 路径
      duckStats.fetchFallbacks++;
      log('prefetch failed, fallback to HTTP range', ref.key, String(e));
      await db.registerFileURL(ref.key, ref.url, duckdb.DuckDBDataProtocol.HTTP, false);
    }
  })();
  inflight.set(ref.key, job);
  try {
    await job;
    registered.set(ref.key, token);
    duckStats.registered = registered.size;
  } finally {
    inflight.delete(ref.key);
  }
}

/**
 * 注册一批 parquet 对象并返回可直接塞进 SQL 的 `read_parquet([...])` 片段。
 * 注册是幂等的：同一个 key 只注册一次（重复注册同名会报错）。
 */
const RECORD_ID_PATH_RE = /\/record_id=[^/]+\//;

function readParquetExpr(refs: ParquetRef[], hive: boolean, unionByName: boolean): string {
  const list = refs.map((r) => `'${r.key.replace(/'/g, "''")}'`).join(', ');
  const hiveFlag = hive ? 'true' : 'false';
  return unionByName
    ? `read_parquet([${list}], hive_partitioning=${hiveFlag}, union_by_name=true)`
    : `read_parquet([${list}], hive_partitioning=${hiveFlag})`;
}

export async function parquetScan(
  refs: ParquetRef[],
  opts: { hive?: boolean; unionByName?: boolean } = {},
): Promise<string> {
  if (!refs.length) throw new Error('parquetScan: 文件列表为空（catalog 里没有该层的对象）');
  // 去重后并发下载：同一批里重复 key 只下一次
  const uniq: ParquetRef[] = [];
  const seen = new Set<string>();
  for (const r of refs) {
    if (seen.has(r.key)) continue;
    seen.add(r.key);
    uniq.push(r);
  }
  await runPool(uniq, FETCH_CONCURRENCY, ensureRegistered);
  const wantHive = opts.hive !== false;
  const unionByName = opts.unionByName ?? uniq.length > 1;
  if (!wantHive) {
    return readParquetExpr(uniq, false, unionByName);
  }

  // DuckDB 的 hive_partitioning=true 要求同一次 read_parquet([...]) 内所有路径具有相同的
  // hive 分区键集合；混读已压缩分区（day=/month=，列内已含 record_id）和未压缩暂存文件
  // （record_id=R...，靠路径推 record_id）会报 Hive partition mismatch。
  // 这里按路径形状拆分后用 UNION ALL BY NAME 无缝合流，彻底避免冲突且不泄漏虚拟 day/month 列。
  const perRecord = uniq.filter((r) => RECORD_ID_PATH_RE.test(r.key));
  const compacted = uniq.filter((r) => !RECORD_ID_PATH_RE.test(r.key));
  if (perRecord.length && compacted.length) {
    const a = readParquetExpr(compacted, false, true);
    const b = readParquetExpr(perRecord, true, true);
    return `(SELECT * FROM ${a} UNION ALL BY NAME SELECT * FROM ${b}) AS __pq`;
  }
  if (compacted.length) {
    return readParquetExpr(compacted, false, unionByName);
  }
  return readParquetExpr(perRecord, true, unionByName);
}

/** 把 DuckDB 查询结果直接写成 ZSTD Parquet 字节（用于浏览器端 compaction）。 */
export async function copyQueryToParquet(sql: string, outName = '__compact_out.parquet'): Promise<Uint8Array> {
  const { db, conn } = await initDuck();
  const escaped = outName.replace(/'/g, "''");
  await db.dropFile(outName).catch(() => undefined);
  try {
    await conn.query(`COPY (${sql}) TO '${escaped}' (FORMAT PARQUET, COMPRESSION ZSTD)`);
    const bytes = await db.copyFileToBuffer(outName);
    return new Uint8Array(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength));
  } finally {
    await db.dropFile(outName).catch(() => undefined);
  }
}

/** 释放已注册的虚拟文件，控制浏览器端批量 compaction 的内存占用。 */
export async function dropVirtualFiles(keys: string[]): Promise<void> {
  if (!keys.length || !handlePromise) return;
  const { db } = await initDuck();
  for (const k of keys) {
    if (!registered.has(k)) continue;
    await db.dropFile(k).catch(() => undefined);
    registered.delete(k);
  }
  duckStats.registered = registered.size;
}

/** 跑一条 SQL，返回普通对象数组（Arrow 的 Proxy 行已拍平）。 */
export async function query(sql: string): Promise<Row[]> {
  const { conn } = await initDuck();
  const t0 = performance.now();
  const table = await conn.query(sql);
  duckStats.lastQueryMs = Math.round(performance.now() - t0);
  duckStats.lastSql = sql;
  const out: Row[] = [];
  for (const r of table.toArray()) {
    out.push({ ...(r as unknown as Row) });
  }
  log(`query ${duckStats.lastQueryMs} ms → ${out.length} 行`, sql.replace(/\s+/g, ' ').slice(0, 240));
  return out;
}

/** 取第一行第一列（用于 `SELECT count(*)` 这类探针）。 */
export async function queryScalar(sql: string): Promise<string | number | boolean | null> {
  const rows = await query(sql);
  if (!rows.length) return null;
  const first = rows[0];
  const vals = Object.values(first);
  return vals.length ? vals[0] : null;
}

/** 一个对象上的探针：行数 + 该表的列名。用来证明「读到了真数据」。 */
export async function probeObject(ref: ParquetRef): Promise<{
  key: string;
  url: string;
  rows: number;
  columns: string[];
  ms: number;
}> {
  const t0 = performance.now();
  const scan = await parquetScan([ref], { hive: false });
  const rows = Number(await queryScalar(`SELECT count(*) AS n FROM ${scan}`));
  const desc = await query(`DESCRIBE SELECT * FROM ${scan}`);
  return {
    key: ref.key,
    url: ref.url,
    rows,
    columns: desc.map((d) => String(d.column_name)),
    ms: Math.round(performance.now() - t0),
  };
}

/**
 * 常用 SQL 片段：把各种命名的时间列统一成毫秒。
 * `ts` / `hour_ts` / `r_peak_ts` / `day_ts` 都是 TIMESTAMP WITH TIME ZONE。
 */
export function msOf(col: string, alias = 't'): string {
  return `CAST(epoch_ms(${col}) AS DOUBLE) AS ${alias}`;
}
