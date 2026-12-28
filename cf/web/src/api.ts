/**
 * Worker API 客户端（契约见 docs/cloud-native-plan.md §5）。
 *
 *   GET    /api/records?limit=&offset=      记录列表（D1）
 *   GET    /api/records/:rid                单条记录 + files[]
 *   GET    /api/sleep/nights?from=&to=      HealthKit 睡眠（旁路 sidecar，见下）
 *   PUT    /api/obj/:key                    写 R2（body 直接转发）
 *   POST   /api/records/:rid/commit         提交 catalog（单事务）
 *   DELETE /api/records/:rid                删记录
 *   GET    /f/<key>                         R2 Range 代理（同源！CF Access Cookie 才生效）
 *
 * 两种数据源：
 *   - `api`   ：线上，走 Worker + CF Access + D1。
 *   - `local` ：本地开发，没有 Worker，读 `public/devdata/`（由 .tmp/cfweb_devdata.py 生成），
 *               对象地址是 `/devdata/<key>`，形状与 Worker 返回的 JSON 完全一致。
 * 自动选择：`?src=api|local` 强制；默认先试 `/api/records`，拿不到 JSON 就退到 devdata。
 */
import type { ParquetRef } from './duck';
import { createWorkoutLoader } from './workouts';
export type { Workout } from './workouts';

const workoutLoader = createWorkoutLoader({ warn: error => console.warn('[workout] 锻炼不可用，保留 ECG 主图：', error) });
/** Epoch seconds, half-open range. Sidecar failures always resolve to an empty list. */
export function loadWorkouts(from: number, to: number) {
  return workoutLoader.load(activeMode(), from, to);
}

// ---------------------------------------------------------------- 类型

export interface FileRef {
  /** R2 键，例如 `data/signal/record_id=R20261028230636/data.ecgl0`（signal 是 ECGL0，其余是 parquet） */
  key: string;
  /** signal | events | metrics */
  layer: string;
  /** metrics 层表名；其余为 null */
  tbl?: string | null;
  rows?: number | null;
  bytes?: number | null;
  t0?: string | null;
  t_end?: string | null;
  version?: string | null;
  etag?: string | null;
}

export interface RecordRow {
  record_id: string;
  t0: string;
  t_end: string;
  n_samples: number;
  duration_h: number;
  n_valid?: number | null;
  valid_pct?: number | null;
  n_rr?: number | null;
  n_nn?: number | null;
  mean_sqi?: number | null;
  /** record_summary.mean_hr（列表接口可不带） */
  mean_hr?: number | null;
  min_hr?: number | null;
  max_hr?: number | null;
  signal_version?: string | null;
  events_version?: string | null;
  metrics_version?: string | null;
  source?: string;
  published_at?: number;
  compacted_at?: number | null;
  /** 明细接口才带；列表接口可能没有 */
  files?: FileRef[];
}

export interface Catalog {
  records: RecordRow[];
  /** 跨记录共享对象（`daily` 表），不属于任何单条记录 */
  files?: FileRef[];
  count: number;
  limit?: number;
  offset?: number;
  source?: string;
}

export type SourceMode = 'api' | 'local' | 'auto';

/** `GET /api/daily` 的一行：列名与 D1 `daily` 表一致（snake_case）。 */
export interface DailyApiRow extends Record<string, string | number | null> {
  /** YYYY-MM-DD（本地日） */
  day: string;
}

/**
 * `POST /api/daily` 的一行：浏览器 Rust 算出的完整 109 列（daily + daily_extra）。
 * `computed_at` 由 Worker 写；`day` 必须带。
 */
export interface DailyUpsertRow extends Record<string, string | number | null> {
  day: string;
}

export interface CommitFile {
  key: string;
  layer: string;
  /**
   * **L2 metrics 的子表名**（`hr_1min` / `hrv_5min` / `hourly` / `record_summary`）。
   * signal / events 是整层一张表、没有子表，必须发 `null`。
   * Worker 会校验它等于 key 前缀推导出来的值，否则 400：
   *   `data/signal/...`      → 必须 null（键以 .ecgl0 结尾）
   *   `data/metrics/hr_1min` → 必须是 'hr_1min'
   */
  tbl: string | null;
  /** 行数；wasm 目前只导出 signal 的行数（= record.n_samples），其余为 null */
  rows: number | null;
  bytes: number;
  t0?: string | null;
  t_end?: string | null;
  version?: string | null;
  etag?: string | null;
}

export interface CommitBody {
  record: Omit<RecordRow, 'files'>;
  files: CommitFile[];
}

/**
 * 一条睡眠分段的**紧凑编码**：`[k, a, b]`。
 *
 * `a`/`b` 是 **epoch 秒**（不是毫秒、不是 ISO 串）；`k` 见下面的分期表。
 * 为什么不用对象数组：一夜 100–300 段，键名会占掉一半体积（计划 §3）。
 *
 * | k | 含义 | HealthKit |
 * | --- | --- | --- |
 * | 0 | 在床 | `…SleepAnalysisInBed` |
 * | 1 | 睡眠（未分期） | `…AsleepUnspecified` |
 * | 2 | 清醒 | `…Awake` |
 * | 3 | 浅睡 Core | `…AsleepCore` |
 * | 4 | 深睡 Deep | `…AsleepDeep` |
 * | 5 | REM | `…AsleepREM` |
 */
export type SleepSeg = [number, number, number];

/**
 * 一夜睡眠（`GET /api/sleep/nights` 与 `/devdata/sleep.json` 的**同一种形状**）。
 *
 * 字段全是 camelCase（D1 列是 snake_case，Worker 侧映射一次，计划 §5）；
 * 时间是带 +08:00 偏移的 ISO8601；`night` 是「醒来那天」的 `YYYY-MM-DD`。
 * 除了 `night`，其余字段**都可能缺**：老数据、iPhone-only 的夜没有分期字段。
 *
 * 睡眠是**旁路 sidecar**：它缺了/坏了只能让睡眠相关的呈现降级，
 * 绝不允许影响 ECG 主链路（计划 §7 降级铁律）。
 */
export interface SleepNight {
  /** 'YYYY-MM-DD'（Asia/Shanghai 的「睡眠日」= 醒来那天） */
  night: string;
  /** 第一段 asleep* 的起点 / 最后一段的终点 */
  sleepStart?: string | null;
  sleepEnd?: string | null;
  /** 在床区间（Watch 直戴常见，没有 inBed 段时 Worker 用 asleep 兜底） */
  inBedStart?: string | null;
  inBedEnd?: string | null;
  /** 总睡眠 = asleep* 合计（分钟） */
  tstMin?: number | null;
  /** 睡眠窗口内的 awake 合计（分钟） */
  wasoMin?: number | null;
  /** tst / in_bed 时长（0..1） */
  efficiency?: number | null;
  deepMin?: number | null;
  coreMin?: number | null;
  remMin?: number | null;
  /** asleepUnspecified（有睡眠、但没有 Core/Deep/REM 分期） */
  unspecifiedMin?: number | null;
  awakeMin?: number | null;
  /** 1 = 这一夜有 Core/Deep/REM（否则只有「在床/睡眠/清醒」） */
  staged?: boolean;
  /** 采用的数据源 bundle id */
  source?: string | null;
  /** 数据源的人话名（'Apple Watch' / 'iPhone'） */
  sourceName?: string | null;
  segments?: SleepSeg[] | null;
  /** 'Asia/Shanghai' */
  tz?: string | null;
}

export interface SleepNightsResponse {
  nights?: SleepNight[];
  count?: number;
}

// ---------------------------------------------------------------- 状态

let mode: Exclude<SourceMode, 'auto'> | null = null;
let catalogCache: Catalog | null = null;

export function sourceMode(): SourceMode {
  if (mode) return mode;
  const forced = new URLSearchParams(location.search).get('src');
  return forced === 'api' || forced === 'local' ? forced : 'auto';
}

export function setSourceMode(m: Exclude<SourceMode, 'auto'>) {
  mode = m;
  catalogCache = null;
  // 换数据源 = 换一套睡眠数据：两种源的范围缓存不能互相污染
  sleepCache.clear();
  sleepInflight.clear();
  localSleepFile = null;
  workoutLoader.clear();
}

/**
 * ETag 归一化：去掉 `W/` 和引号。
 *
 * R2 的 `httpEtag` 带引号、`/api/obj` JSON body 里的 `etag` 不带；iOS 侧也是这么归一化的
 * （`Uploader.m` 的 `UploaderNormalizeETag`）。归一化后既好拼进 URL，也能直接比对。
 */
function normalizeVersion(v: string | null | undefined): string | null {
  if (typeof v !== 'string') return null;
  const s = v.trim().replace(/^W\//, '').replace(/^"|"$/g, '');
  return s || null;
}

/**
 * 对象地址：线上走 Worker 的 Range 代理,本地走静态目录。都是同源相对路径。
 *
 * **`version` 必须带**（etag 或 version）：数据湖对象是可变键（`PUT` 允许原地覆盖），
 * 而 `/f/*` 只对带 `?v=` 的 URL 回 `immutable`。没有版本串的 URL 拿不到一年缓存，
 * 有了版本串才能在「重传 → 内容变了」时自然换 URL，不会读到旧 parquet。
 * 注意版本只加在 **URL** 上：DuckDB 的虚拟文件名仍然是 `key`，否则 hive 分区列会丢。
 */
export function fileUrl(key: string, version?: string | null): string {
  const m = mode ?? (sourceMode() === 'local' ? 'local' : 'api');
  const prefix = m === 'local' ? '/devdata/' : '/f/';
  const base = prefix + key.split('/').map(encodeURIComponent).join('/');
  const v = normalizeVersion(version);
  return v ? `${base}?v=${encodeURIComponent(v)}` : base;
}

export function refOf(f: FileRef): ParquetRef {
  // 优先 etag（内容摘要，重算/重传必然变）；老数据没有 etag 时退回 version（公式版本）。
  const v = normalizeVersion(f.etag) ?? normalizeVersion(f.version);
  return { key: f.key, url: fileUrl(f.key, v), bytes: f.bytes ?? null, version: v ?? undefined };
}

export function refsOf(files: FileRef[]): ParquetRef[] {
  return files.map(refOf);
}

/**
 * 整块取一个对象的原始字节（ECGL0 波形用；parquet 走 DuckDB 的 Range，不经过这里）。
 *
 * 为什么单独一个函数而不是复用 `getJson`：ECGL0 是二进制、且**必须**整块拿到
 * （窗口解码需要块索引与上下文状态，没法只取一段字节）。一条 24 h 记录约 7.3 MB，
 * 几十秒的窗口也一样要拉整块 —— 所以调用方要自己缓存，别每次交互都重拉。
 *
 * 失败时给出可读原因：CF Access 拦下来会返回 HTML 登录页（200 但不是我们的容器），
 * 这种情况报"被 CF Access 拦截"比报"magic 不对"有用得多。
 */
export async function fetchObjectBytes(key: string, version?: string | null): Promise<Uint8Array> {
  const url = fileUrl(key, version);
  const res = await fetch(url, { credentials: 'same-origin' });
  if (!res.ok) throw new Error(`${url} → HTTP ${res.status}`);
  const buf = new Uint8Array(await res.arrayBuffer());
  if (buf.length >= 2 && buf[0] === 0x3c && buf[1] === 0x21) {
    // "<!" —— HTML 开头，多半是 CF Access 的登录页
    throw new Error(`${url} → 返回的是 HTML（可能被 CF Access 拦截），不是二进制对象`);
  }
  return buf;
}

// ---------------------------------------------------------------- HTTP

async function getJson<T>(url: string): Promise<T> {
  const res = await fetch(url, { credentials: 'same-origin', headers: { accept: 'application/json' } });
  if (!res.ok) throw new Error(`${url} → HTTP ${res.status}`);
  const ct = res.headers.get('content-type') || '';
  if (!ct.includes('json')) {
    // CF Access 未登录时会把 API 重定向成 HTML 登录页，这里要能识别出来
    throw new Error(`${url} → 非 JSON 响应（${ct || '无 content-type'}），可能被 CF Access 拦截`);
  }
  return (await res.json()) as T;
}

/** 记录列表 + 各记录的文件清单。 */
export async function loadCatalog(opts: { limit?: number; refresh?: boolean } = {}): Promise<Catalog> {
  if (opts.refresh) workoutLoader.clear();
  if (catalogCache && !opts.refresh) return catalogCache;
  const limit = opts.limit ?? 500;
  const want = sourceMode();

  if (want !== 'local') {
    try {
      const cat = await getJson<Catalog>(`/api/records?limit=${limit}&offset=0`);
      mode = 'api';
      catalogCache = normalize(cat);
      return catalogCache;
    } catch (e) {
      if (want === 'api') throw e;
      console.warn('[api] /api/records 不可用，回退 devdata：', (e as Error).message);
    }
  }
  const cat = await getJson<Catalog>(`/devdata/catalog.json`);
  mode = 'local';
  catalogCache = normalize(cat);
  return catalogCache;
}

function normalize(cat: Catalog): Catalog {
  const records = (cat.records ?? []).slice().sort((a, b) => (a.t0 < b.t0 ? 1 : -1));
  return { ...cat, records, count: records.length };
}

/** 单条记录 + files[]（列表接口没带 files 时才需要单独拉）。 */
export async function getRecord(rid: string): Promise<RecordRow> {
  if (mode === 'local') {
    const cat = await loadCatalog();
    const r = cat.records.find((x) => x.record_id === rid);
    if (!r) throw new Error(`devdata 里没有记录 ${rid}`);
    return r;
  }
  return getJson<RecordRow>(`/api/records/${encodeURIComponent(rid)}`);
}

/** 某条记录某层的文件列表。 */
export function filesOf(rec: RecordRow, layer: string, tbl?: string): FileRef[] {
  const all = rec.files ?? [];
  return all.filter((f) => f.layer === layer && (tbl == null || f.tbl === tbl));
}

const COMPACT_DAY_RE = /\/day=(\d{4}-\d{2}-\d{2})\//;
const COMPACT_MONTH_RE = /\/month=(\d{4}-\d{2})\//;

function fileSpanMs(f: FileRef, fallbackRec?: RecordRow): [number, number] | null {
  const a = f.t0 ? Date.parse(f.t0) : Number.NaN;
  const b = f.t_end ? Date.parse(f.t_end) : Number.NaN;
  if (Number.isFinite(a) && Number.isFinite(b)) return [a, b];

  const dm = COMPACT_DAY_RE.exec(f.key);
  if (dm) {
    const start = Date.parse(`${dm[1]}T00:00:00+08:00`);
    if (Number.isFinite(start)) return [start, start + 86_400_000];
  }
  const mm = COMPACT_MONTH_RE.exec(f.key);
  if (mm) {
    const [y, mo] = mm[1]!.split('-').map(Number) as [number, number];
    const start = Date.UTC(y, mo - 1, 1) - 8 * 3600_000;
    const end = Date.UTC(y, mo, 1) - 8 * 3600_000;
    return [start, end];
  }
  if (fallbackRec) {
    const ra = Date.parse(fallbackRec.t0);
    const rb = Date.parse(fallbackRec.t_end);
    if (Number.isFinite(ra) && Number.isFinite(rb)) return [ra, rb];
  }
  return null;
}

/**
 * 统一查覆盖 `[startMs, endMs)` 的所有派生文件（同时包含已压缩 `cat.files` 的 day=/month=
 * 分区文件，以及尚未压缩的 `cat.records[].files` 暂存文件）。
 */
export function filesCovering(
  cat: Catalog,
  layer: 'events' | 'metrics',
  tbl: string | null = null,
  startMs?: number,
  endMs?: number,
): FileRef[] {
  const wantSpan = startMs != null && endMs != null && Number.isFinite(startMs) && Number.isFinite(endMs);
  const out: FileRef[] = [];
  const seen = new Set<string>();
  const maybeAdd = (f: FileRef, rec?: RecordRow) => {
    if (f.layer !== layer) return;
    if (tbl !== null) {
      if (f.tbl !== tbl) return;
    } else if (layer === 'events' && f.tbl != null && f.tbl !== '') {
      return;
    }
    if (seen.has(f.key)) return;
    if (wantSpan) {
      const span = fileSpanMs(f, rec);
      if (span && !(span[0] < endMs! && span[1] >= startMs!)) return;
    }
    seen.add(f.key);
    out.push(f);
  };

  for (const f of cat.files ?? []) maybeAdd(f);
  for (const r of cat.records ?? []) {
    for (const f of r.files ?? []) maybeAdd(f, r);
  }
  return out;
}

/** 跨记录共享的 daily 对象。 */
export async function dailyFiles(): Promise<FileRef[]> {
  const cat = await loadCatalog();
  const own = (cat.files ?? []).filter((f) => f.tbl === 'daily' || /metrics\/daily\//.test(f.key));
  if (own.length) return own;
  // 兜底：从任意记录的 files[] 里找（云端 commit 可能把 daily 挂在记录上）
  for (const r of cat.records) {
    const hit = filesOf(r, 'metrics', 'daily');
    if (hit.length) return hit;
  }
  return [];
}

// ---------------------------------------------------------------- 睡眠（HealthKit 旁路）

/**
 * 按范围缓存：`'api:2026-11-01:2026-11-30' → nights[]`。
 *
 * 为什么按范围而不是按天：接口本来就是范围查询（`?from=&to=`，闭区间），
 * 缓存键跟着请求走，调用方问同一个范围时不可能多打一次接口。
 * 切日期 → 换键；切 scale（日↔周↔月↔趋势）回到同一天 → 同一个键，直接命中。
 */
const sleepCache = new Map<string, SleepNight[]>();
/** 同一范围并发请求只打一次（看板有两个卡片都要这一夜的睡眠） */
const sleepInflight = new Map<string, Promise<SleepNight[]>>();
/** 本地 `/devdata/sleep.json` 只读一次（可能不存在，那也是一次结论） */
let localSleepFile: Promise<SleepNight[]> | null = null;

/** 当前实际在用的数据源；`auto` 还没落地时按 api 处理（和 `fileUrl()` 同一个口径）。 */
function activeMode(): 'api' | 'local' {
  return mode ?? (sourceMode() === 'local' ? 'local' : 'api');
}

/**
 * 取 `[from, to]`（闭区间，`YYYY-MM-DD`）内的睡眠夜。
 *
 * **永不 reject**：拿不到就是 `[]` + 一条 `console.warn`。这是计划 §7 的降级铁律 ——
 * 睡眠是旁路数据，它挂了不能让看板主图报错、更不能让页面白屏。
 * 空结果也会进缓存（同一个坏接口不重复打）。
 */
export async function loadSleepNights(from: string, to: string): Promise<SleepNight[]> {
  const m = activeMode();
  const key = `${m}:${from}:${to}`;
  const hit = sleepCache.get(key);
  if (hit) return hit;
  const running = sleepInflight.get(key);
  if (running) return running;

  const job = (async (): Promise<SleepNight[]> => {
    try {
      const list = m === 'local' ? filterNightRange(await readLocalSleep(), from, to) : await fetchSleepNights(from, to);
      sleepCache.set(key, list);
      return list;
    } catch (e) {
      console.warn('[sleep] 睡眠数据不可用，按「无睡眠数据」降级：', (e as Error).message);
      const none: SleepNight[] = [];
      sleepCache.set(key, none);
      return none;
    } finally {
      sleepInflight.delete(key);
    }
  })();
  sleepInflight.set(key, job);
  return job;
}

/** 线上：`GET /api/sleep/nights?from=&to=`（字段 camelCase，见计划 §5）。 */
async function fetchSleepNights(from: string, to: string): Promise<SleepNight[]> {
  const q = `?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`;
  const body = await getJson<SleepNightsResponse | SleepNight[]>(`/api/sleep/nights${q}`);
  const list = Array.isArray(body) ? body : (body.nights ?? []);
  return list.filter(isSleepNight);
}

/**
 * 本地开发：`/devdata/sleep.json`（由 `scripts/gen_devdata.py` 生成，**可以没有**）。
 *
 * 文件不存在是正常状态（本地没造睡眠数据），返回 `[]` 而不是抛错；
 * 只有真正的非 404 失败才向上抛，由 `loadSleepNights` 统一降级 + warn。
 */
function readLocalSleep(): Promise<SleepNight[]> {
  if (!localSleepFile) {
    const url = '/devdata/sleep.json';
    localSleepFile = (async (): Promise<SleepNight[]> => {
      const res = await fetch(url, { credentials: 'same-origin', headers: { accept: 'application/json' } });
      if (res.status === 404) return [];
      if (!res.ok) throw new Error(`${url} → HTTP ${res.status}`);
      const body = (await res.json()) as SleepNightsResponse | SleepNight[];
      const list = Array.isArray(body) ? body : (body.nights ?? []);
      return list.filter(isSleepNight);
    })();
    // 失败不缓存 rejected promise（否则一次抽风就永久没有睡眠数据）
    localSleepFile.catch(() => {
      localSleepFile = null;
    });
  }
  return localSleepFile;
}

/** `night` 是 `YYYY-MM-DD` 字符串，按字典序比较就是按日期比较 */
function filterNightRange(list: SleepNight[], from: string, to: string): SleepNight[] {
  return list.filter((n) => n.night >= from && n.night <= to);
}

/** 形状兜底：Worker 一旦返回垃圾行，不能让下面 `night.slice()` / `Date.parse` 把页面带崩 */
function isSleepNight(v: unknown): v is SleepNight {
  if (!v || typeof v !== 'object') return false;
  const n = v as { night?: unknown };
  return typeof n.night === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(n.night);
}

/**
 * 读 D1 的 cross-record `daily` 表（已从 R2 单 Parquet 迁过来）。
 *
 * 这是线上主路径；本地 dev 没有 Worker，调用方捕获失败后回退 `dailyFiles()` 的 Parquet。
 * `from`/`to` 是闭区间的本地日；不传则返回全部（个人数据一年 365 行）。
 */
export async function fetchDailyRows(
  opts: { from?: string; to?: string } = {},
): Promise<DailyApiRow[]> {
  const p = new URLSearchParams();
  if (opts.from) p.set('from', opts.from);
  if (opts.to) p.set('to', opts.to);
  const qs = p.toString();
  const data = await getJson<{ rows?: DailyApiRow[]; count?: number }>(
    `/api/daily${qs ? `?${qs}` : ''}`,
  );
  if (!Array.isArray(data.rows)) {
    throw new Error('/api/daily 返回里没有 rows 数组（Worker 版本太旧？）');
  }
  return data.rows;
}

/**
 * 浏览器回写完整 daily 行（109 列，整行替换）。失败会抛异常，调用方自己决定
 * 是否影响入库主流程（当前策略：只 warning，不回滚）。
 */
export async function upsertDaily(rows: DailyUpsertRow[]): Promise<{ days: number }> {
  const res = await fetch('/api/daily', {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify({ days: rows }),
  })
  if (!res.ok) {
    const text = await res.text().catch(() => '')
    throw new Error(`POST /api/daily → HTTP ${res.status} ${text.slice(0, 300)}`)
  }
  return (await res.json()) as { days: number }
}

/**
 * PUT 一个 R2 对象。用 XHR 是为了拿到上传进度（fetch 的 request body 没有进度事件）。
 * key 里含 `/`，整套路径一起 encodeURIComponent 会变成 %2F；Worker 端应按
 * `decodeURIComponent(path)` 还原，所以这里保留 `/` 分隔、只编码每段。
 *
 * 返回 R2/Worker 回的 `ETag`（有就带进 commit 的 files[]，没有就 null）。
 */
export function putObject(
  key: string,
  body: Uint8Array | ArrayBuffer,
  onProgress?: (loaded: number, total: number) => void,
): Promise<{ etag: string | null }> {
  const url = '/api/obj/' + key.split('/').map(encodeURIComponent).join('/');
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('PUT', url, true);
    xhr.setRequestHeader('content-type', 'application/octet-stream');
    xhr.upload.onprogress = (ev) => {
      if (ev.lengthComputable && onProgress) onProgress(ev.loaded, ev.total);
    };
    xhr.onload = () => {
      if (xhr.status >= 200 && xhr.status < 300) {
        // 真实 Worker 现在两处都给（头 + body）；老 Worker 只在 body 里给。
        // 以前只读头 → 真实部署里 etag 恒为 null，catalog 的 files[].etag 全是空，
        // 也就没法用 `?v=` 做缓存键（iOS 端一直是两处都试，见 Uploader.m）。
        let etag = normalizeVersion(xhr.getResponseHeader('ETag'));
        if (!etag) {
          try {
            const body = JSON.parse(xhr.responseText) as { etag?: unknown };
            etag = normalizeVersion(typeof body.etag === 'string' ? body.etag : null);
          } catch {
            /* body 不是 JSON（mock / 反向代理）就按 null 处理 */
          }
        }
        resolve({ etag });
      } else {
        reject(new Error(`PUT ${key} → HTTP ${xhr.status} ${xhr.statusText}`));
      }
    };
    xhr.onerror = () => reject(new Error(`PUT ${key} → 网络错误`));
    xhr.send(body instanceof Uint8Array ? (body as unknown as XMLHttpRequestBodyInit) : body);
  });
}

/** 提交 catalog（单事务，原子发布）。 */
export async function commitRecord(rid: string, body: CommitBody): Promise<void> {
  const res = await fetch(`/api/records/${encodeURIComponent(rid)}/commit`, {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`commit ${rid} → HTTP ${res.status} ${text.slice(0, 300)}`);
  }
  catalogCache = null;
}

export interface CompactionCommitInput {
  record_id: string;
  key: string;
  etag?: string | null;
}

export interface CompactionCommitOutput {
  layer: 'events' | 'metrics';
  tbl: string | null;
  key: string;
  rows: number | null;
  bytes: number;
  t0: string;
  t_end: string;
  version?: string | null;
  etag?: string | null;
}

export interface CompactionCommitBody {
  inputs: CompactionCommitInput[];
  outputs: CompactionCommitOutput[];
  compacted_records?: string[];
}

export interface CompactionCommitResult {
  deleted_files: number;
  inserted_files: number;
  compacted_records: number;
  deleted_r2_objects: number;
  r2_delete_errors: number;
}

export async function commitCompaction(body: CompactionCommitBody): Promise<CompactionCommitResult> {
  const res = await fetch('/api/compaction/commit', {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`POST /api/compaction/commit → HTTP ${res.status} ${text.slice(0, 300)}`);
  }
  catalogCache = null;
  return (await res.json()) as CompactionCommitResult;
}

export async function deleteRecord(rid: string): Promise<void> {
  const res = await fetch(`/api/records/${encodeURIComponent(rid)}`, {
    method: 'DELETE',
    credentials: 'same-origin',
  });
  if (!res.ok) throw new Error(`DELETE ${rid} → HTTP ${res.status}`);
  catalogCache = null;
}


