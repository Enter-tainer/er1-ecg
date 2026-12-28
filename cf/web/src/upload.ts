/**
 * 入库页（upload.html）：拖拽 → wasm 解码/检峰/写 parquet → PUT /api/obj/* → POST commit。
 *
 * ## wasm ABI（已由维护者在 2026-10-29 定稿，见 docs/cloud-native-plan.md §6 同步版）
 * ```js
 * import init, { decodeDat, r2Key } from './wasm/ecg_core.js';
 * await init();
 * const rec = decodeDat(bytes, rid);        // 句柄；Err 时抛异常
 * rec.rid / rec.t0UnixMs / rec.nSamples / rec.nValid / rec.adc(Int16Array) / rec.mvArray()
 * const peaks = rec.detectPeaks();          // {indexes, fracs, len}
 * const bundle = rec.buildParquet(peaks);   // Map<tableName, Uint8Array>（signal 是 ECGL0 字节）
 * const meta = JSON.parse(rec.summaryJson(peaks));   // 直接是 commit 的 record 字段
 * r2Key('signal', rec.rid);                 // 'data/signal/record_id=R.../data.ecgl0'
 * ```
 *
 * ## 三条硬规则
 *  1. **原始 .dat 绝不上传**（用户明确否决）。只有 parquet 走网络。
 *  2. **不假装成功**：wasm 未就绪 / 是 mock / 网络失败，界面要如实显示，方便集成时区分
 *     「入库逻辑坏了」和「wasm 还没交付」。
 *  3. 上传是**先全部 PUT 成功再 commit**（计划 §5）；commit 失败留孤儿对象（无害）。
 *     PUT 是幂等覆盖，所以重试只补失败的那几步，不重头来。
 */
import './style.css';
import { commitRecord, loadCatalog, putObject, sourceMode } from './api';
import type { CommitBody, CommitFile } from './api';
import { inspectCompactionStatus, runBrowserCompaction } from './compaction';
import { refreshDailyForRecords } from './daily/auto';
import type { DailyWasm } from './daily/auto';
import { loadEcgModule } from './wasm';

// ---------------------------------------------------------------- 类型（对齐 ABI）

interface PeaksHandle {
  indexes: Uint32Array;
  fracs: Float32Array;
  len: number;
}

interface EcgRecordHandle {
  rid: string;
  t0UnixMs: number;
  nSamples: number;
  nValid: number;
  adc: Int16Array;
  mvArray(): Float32Array;
  detectPeaks(): PeaksHandle;
  buildParquet(peaks: PeaksHandle): Map<string, Uint8Array>;
  summaryJson(peaks: PeaksHandle): string;
}

interface EcgWasmModule extends DailyWasm {
  default: (input?: unknown) => Promise<unknown>;
  decodeDat: (bytes: Uint8Array, rid: string) => EcgRecordHandle;
  r2Key: (table: string, rid: string) => string;
}

type WasmKind = 'wasm' | 'mock';

interface WasmEnv {
  kind: WasmKind;
  module: EcgWasmModule | null;
  /** mock 时不需要 init；wasm 时已 init 完成 */
  detail: string;
  error: string;
}

const TABLES = ['signal', 'events', 'hr_1min', 'hrv_5min', 'hourly', 'record_summary'] as const;

function layerOf(table: string): 'signal' | 'events' | 'metrics' {
  if (table === 'signal') return 'signal';
  if (table === 'events') return 'events';
  return 'metrics';
}

// ---------------------------------------------------------------- wasm 加载

let wasmEnv: WasmEnv | null = null;

/**
 * 找 `src/wasm/ecg_core.js`。加载逻辑在 `wasm.ts`（看板也要用，只放一份）：
 * 那个目录是 wasm-pack 的构建产物（.gitignore 掉了），没构建时不能把整个构建搞崩。
 */
async function loadWasm(): Promise<WasmEnv> {
  const loaded = await loadEcgModule();
  if (!loaded.module) {
    return {
      kind: 'mock',
      module: null,
      detail: `${loaded.error} → 使用 mock`,
      error: loaded.error,
    };
  }
  const mod = loaded.module as unknown as EcgWasmModule;
  if (typeof mod.decodeDat !== 'function' || typeof mod.r2Key !== 'function') {
    return {
      kind: 'mock',
      module: null,
      detail: 'wasm 模块缺少 decodeDat / r2Key 导出 → 使用 mock',
      error: 'missing exports',
    };
  }
  return { kind: 'wasm', module: mod, detail: `已加载 ${loaded.key}`, error: '' };
}

// ---------------------------------------------------------------- mock（只在演练模式跑）

/**
 * mock 严格照 ABI 的形状实现，唯一的区别是**数据是假的**。
 * 因此 mock 模式下强制演练（不写 R2/D1），避免把垃圾 parquet 提交进 catalog。
 */
class MockRecord implements EcgRecordHandle {
  rid: string;
  t0UnixMs: number;
  nSamples: number;
  nValid: number;
  adc: Int16Array;
  private mvCache: Float32Array | null = null;

  constructor(rid: string) {
    this.rid = rid;
    const digits = rid.slice(1);
    const y = Number(digits.slice(0, 4));
    const mo = Number(digits.slice(4, 6));
    const d = Number(digits.slice(6, 8));
    const h = Number(digits.slice(8, 10));
    const mi = Number(digits.slice(10, 12));
    const s = Number(digits.slice(12, 14));
    this.t0UnixMs = Date.UTC(y, mo - 1, d, h - 8, mi, s);
    this.nSamples = 600 * 125; // mock：10 min @125 Hz，够走完流程
    this.adc = new Int16Array(this.nSamples);
    let nValid = 0;
    for (let i = 0; i < this.nSamples; i++) {
      const ph = (i % 100) / 100;
      const v = Math.round(Math.sin(ph * Math.PI * 2) * 1800 + Math.sin(i / 977) * 90);
      this.adc[i] = i % 5000 === 0 ? 32767 : v; // 掺一点设备的 0x7FFF 填充点
      if (this.adc[i] !== 32767) nValid++;
    }
    this.nValid = nValid;
  }

  mvArray(): Float32Array {
    if (!this.mvCache) {
      const k = 1806.3 / 732119.04; // MV_PER_ADU（nk2/pipeline/lake.py:57）
      const out = new Float32Array(this.nSamples);
      for (let i = 0; i < this.nSamples; i++) out[i] = this.adc[i] * k;
      this.mvCache = out;
    }
    return this.mvCache;
  }

  detectPeaks(): PeaksHandle {
    // mock 峰值：每 800 ms 一个（≈75 bpm）
    const step = Math.round(125 * 0.8);
    const n = Math.floor(this.nSamples / step);
    const indexes = new Uint32Array(n);
    const fracs = new Float32Array(n);
    for (let i = 0; i < n; i++) indexes[i] = i * step;
    return { indexes, fracs, len: n };
  }

  buildParquet(_peaks: PeaksHandle): Map<string, Uint8Array> {
    // mock 的字节不是合法 parquet（真实内容只有 Rust 能给），只在演练模式下用
    const out = new Map<string, Uint8Array>();
    for (const t of TABLES) out.set(t, new Uint8Array(1024 + t.length));
    return out;
  }

  summaryJson(peaks: PeaksHandle): string {
    const dur = this.nSamples / 125 / 3600;
    return JSON.stringify({
      rid: this.rid,
      t0: new Date(this.t0UnixMs).toISOString(),
      t_end: new Date(this.t0UnixMs + (this.nSamples / 125) * 1000).toISOString(),
      n_samples: this.nSamples,
      duration_h: Number(dur.toFixed(3)),
      n_valid: this.nValid,
      valid_pct: Number(((100 * this.nValid) / this.nSamples).toFixed(2)),
      n_rr: peaks.len,
      n_nn: peaks.len,
      mean_sqi: 0.95,
      signal_version: 'l0-1',
      events_version: 'rus2.1',
      metrics_version: 'rus1.2',
      source: 'web-wasm-mock',
    });
  }
}

const mockModule: EcgWasmModule = {
  default: async () => undefined,
  decodeDat: (bytes: Uint8Array, rid: string) => {
    if (!bytes.length) throw new Error('decodeDat: 收到 0 字节');
    return new MockRecord(rid);
  },
  /**
   * R2 键布局（计划 §3）：signal / events 各一层；metrics 必须带 `<tbl>/` 这一段，
   * 否则 6 张表会撞成同一个 key（第一版 mock 就写错了，paypload 里 6 条 files 全同键）。
   */
  r2Key: (table: string, rid: string) => {
    const prefix =
      table === 'signal' ? 'data/signal' : table === 'events' ? 'data/events' : `data/metrics/${table}`;
    return `${prefix}/record_id=${rid}/data.parquet`;
  },
  // mock 模式强制演练，永远不会走到 daily 计算。
  computeDailyJson: () => {
    throw new Error('mock wasm 不支持 computeDailyJson');
  },
};

// ---------------------------------------------------------------- 任务状态机

type Stage =
  | 'pending'
  | 'reading'
  | 'decoding'
  | 'peaks'
  | 'parquet'
  | 'uploading'
  | 'committing'
  | 'daily'
  | 'done'
  | 'error';

interface StepLog {
  at: number;
  text: string;
  bad?: boolean;
}

interface Job {
  id: string;
  file: File;
  name: string;
  rid: string | null;
  stage: Stage;
  /** 一句话当前状态 */
  msg: string;
  error: string;
  pct: number;
  /** 已完成的中间产物，重试时复用，不从头算 */
  bytes: Uint8Array | null;
  rec: EcgRecordHandle | null;
  peaks: PeaksHandle | null;
  bundle: Map<string, Uint8Array> | null;
  meta: Record<string, unknown> | null;
  uploaded: Map<string, { bytes: number; etag: string | null }>;
  log: StepLog[];
  /** commit 载荷（演练模式下展示用） */
  payload: CommitBody | null;
}

const jobs: Job[] = [];
let running = false;
let dryRun = false;

const $ = <T extends HTMLElement>(sel: string): T => {
  const el = document.querySelector(sel);
  if (!el) throw new Error(`缺少 DOM 节点 ${sel}`);
  return el as T;
};

function setStatus(msg: string) {
  const el = $('#status');
  el.textContent = msg;
  const bar = el.parentElement!;
  bar.classList.add('show');
  window.setTimeout(() => {
    if (el.textContent === msg) bar.classList.remove('show');
  }, 4000);
}

function setBadge(text: string, kind: 'ok' | 'warn' | 'err' | '' = '') {
  const el = $('#env-badge');
  el.textContent = text;
  el.className = 'badge' + (kind ? ' ' + kind : '');
}

/**
 * record_id 从文件名取：`RYYYYMMDDHHMMSS`，**扩展名可有可无**。
 * 实测：`C:\Users\<you>\Downloads\` 里拷出来的文件就叫 `R20261027223833`（没有 .dat），
 * 只认 `.dat` 会把真文件挡在门外。也接受 `.DAT` 和 `_2.dat` 这类副本后缀。
 */
const RID_RE = /^(R\d{14})(?:[_.-].*)?$/i;

function ridOf(name: string): string | null {
  const base = name.replace(/\.dat$/i, '');
  const m = RID_RE.exec(base);
  return m ? m[1]!.toUpperCase() : null;
}

function fmtBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(2)} MB`;
}

function addJob(file: File): Job {
  const rid = ridOf(file.name);
  const job: Job = {
    id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    file,
    name: file.name,
    rid,
    stage: rid ? 'pending' : 'error',
    msg: rid ? '排队中' : '文件名不包含 RYYYYMMDDHHMMSS',
    error: rid ? '' : '文件名不包含 RYYYYMMDDHHMMSS，无法确定 record_id',
    pct: 0,
    bytes: null,
    rec: null,
    peaks: null,
    bundle: null,
    meta: null,
    uploaded: new Map(),
    log: [],
    payload: null,
  };
  jobs.push(job);
  return job;
}

function log(job: Job, text: string, bad = false) {
  job.log.push({ at: Date.now(), text, bad });
  if (job.log.length > 60) job.log.shift();
  renderJobs();
}

// ---------------------------------------------------------------- 主流程

async function processJob(job: Job): Promise<void> {
  const env = wasmEnv!;
  const mod = env.kind === 'wasm' ? env.module! : mockModule;
  const mock = env.kind === 'mock';
  if (!job.rid) return;

  try {
    // 1) 读文件
    if (!job.bytes) {
      job.stage = 'reading';
      job.msg = `读取 ${fmtBytes(job.file.size)}…`;
      renderJobs();
      job.bytes = new Uint8Array(await job.file.arrayBuffer());
      log(job, `读取完成 ${fmtBytes(job.bytes.length)}`);
    }

    // 2) 解码（wasm stub 时这里会抛，界面如实显示）
    if (!job.rec) {
      job.stage = 'decoding';
      job.msg = 'wasm 解码 .dat…';
      renderJobs();
      const t0 = performance.now();
      job.rec = mod.decodeDat(job.bytes, job.rid);
      log(
        job,
        `解码完成：${job.rec.nSamples.toLocaleString()} 样本 · 有效 ${job.rec.nValid.toLocaleString()} · ` +
          `${Math.round(performance.now() - t0)} ms`,
      );
    }

    // 3) 检峰
    if (!job.peaks) {
      job.stage = 'peaks';
      job.msg = '检 R 峰…';
      renderJobs();
      const t0 = performance.now();
      job.peaks = job.rec.detectPeaks();
      log(job, `检出 ${job.peaks.len.toLocaleString()} 个 R 峰 · ${Math.round(performance.now() - t0)} ms`);
    }

    // 4) 写 parquet
    if (!job.bundle) {
      job.stage = 'parquet';
      job.msg = '生成 parquet…';
      renderJobs();
      const t0 = performance.now();
      job.bundle = job.rec.buildParquet(job.peaks);
      const total = [...job.bundle.values()].reduce((a, b) => a + b.length, 0);
      log(
        job,
        `parquet 就绪：${job.bundle.size} 张表 · 共 ${fmtBytes(total)} · ${Math.round(performance.now() - t0)} ms`,
      );
      if (!job.bundle.size) throw new Error('buildParquet 返回了空 Map —— wasm 可能是 stub');
    }

    if (!job.meta) {
      job.meta = JSON.parse(job.rec.summaryJson(job.peaks)) as Record<string, unknown>;
      log(job, `record 摘要：${job.meta['n_samples']} 样本 · n_rr=${job.meta['n_rr']}`);
    }

    // 5) 上传对象
    const files: CommitFile[] = [];
    const entries = [...job.bundle.entries()];
    const totalBytes = entries.reduce((a, [, b]) => a + b.length, 0);
    let sentBytes = 0;
    for (const [table, bytes] of entries) {
      const key = mod.r2Key(table, job.rid);
      const done = job.uploaded.get(table);
      if (done) {
        sentBytes += done.bytes;
        files.push(fileEntry(job, table, key, bytes, done.etag));
        continue;
      }
      job.stage = 'uploading';
      job.msg = `上传 ${table}（${fmtBytes(bytes.length)}）`;
      renderJobs();
      if (dryRun) {
        job.uploaded.set(table, { bytes: bytes.length, etag: 'dry-run' });
        sentBytes += bytes.length;
        files.push(fileEntry(job, table, key, bytes, 'dry-run'));
        continue;
      }
      try {
        let lastPct = -1;
        const res = await putObject(key, bytes, (loaded) => {
          const p = Math.round(((sentBytes + loaded) / Math.max(1, totalBytes)) * 100);
          if (p !== lastPct) {
            lastPct = p;
            job.pct = p;
            job.msg = `上传 ${table} ${p}%`;
            renderJobs();
          }
        });
        job.uploaded.set(table, { bytes: bytes.length, etag: res.etag });
        sentBytes += bytes.length;
        files.push(fileEntry(job, table, key, bytes, res.etag));
      } catch (e) {
        throw new Error(`上传 ${table} 失败：${(e as Error).message}（点「重试」只会补传失败的对象）`);
      }
      log(job, `PUT ${key} · ${bytes.length.toLocaleString()} B`);
      job.pct = Math.round((sentBytes / Math.max(1, totalBytes)) * 100);
      renderJobs();
    }

    // 6) 提交 catalog
    const body: CommitBody = {
      record: job.meta as unknown as CommitBody['record'],
      files,
    };
    job.payload = body;
    job.stage = 'committing';
    job.msg = dryRun ? '演练：跳过 commit' : '提交 catalog（单事务）';
    renderJobs();
    if (!dryRun) {
      await commitRecord(job.rid, body);
      batchCommittedCount++;
      log(job, `commit 成功：${job.rid}`);
      // 浏览器/Rust 是 daily 的 source of truth：commit 后重算受影响日并整行回写。
      if (!mock && sourceMode() !== 'local') {
        job.stage = 'daily';
        job.msg = '重算 daily…';
        renderJobs();
        try {
          const cat = await loadCatalog({ refresh: true });
          const rec = cat.records.find((r) => r.record_id === job.rid);
          if (rec) {
            const n = await refreshDailyForRecords(mod, [rec]);
            log(job, n ? `daily 已回写 ${n} 天` : 'daily 无需更新');
          }
        } catch (e) {
          // daily 失败不回滚入库；看板会继续读上一版 daily。
          log(job, `daily 回写失败（不影响入库）：${(e as Error).message}`, true);
        }
      }
    } else {
      log(job, `演练模式：未写 R2、未 commit；载荷见下`);
    }

    job.stage = 'done';
    job.pct = 100;
    job.msg = dryRun ? '演练完成（未真正入库）' : '已入库';
    setStatus(`${job.name} ${job.msg}`);
    if (mock) job.msg += ' · mock 数据';
  } catch (e) {
    job.stage = 'error';
    job.error = String((e as Error).message ?? e);
    // stage='error' 本身已经渲染成「失败」，这里再写 '失败' 会显示成「失败 · 失败」。
    // 真正的原因在 job.error 里，已经进日志了。
    job.msg = '';
    log(job, job.error, true);
  }
  renderJobs();
}

function fileEntry(
  job: Job,
  table: string,
  key: string,
  bytes: Uint8Array,
  etag: string | null,
): CommitFile {
  const meta = job.meta ?? {};
  const ver =
    table === 'signal'
      ? meta['signal_version']
      : table === 'events'
        ? meta['events_version']
        : meta['metrics_version'];
  return {
    key,
    layer: layerOf(table),
    // `tbl` 语义是 **L2 metrics 的子表名**；signal / events 是整层一张表，没有子表，
    // 必须发 null。Worker 会校验「tbl 与 key 前缀推导值一致」：
    //   data/signal/...      → 推导 tbl = null
    //   data/metrics/hr_1min → 推导 tbl = 'hr_1min'
    // 早期这里无条件发 `table`，导致 signal/events 的 commit 被 400 拒绝
    // （`files[0].tbl 对 signal 层必须为 null`）——集成时才暴露。
    tbl: layerOf(table) === 'metrics' ? table : null,
    // 能从 record 摘要无歧义得到的行数就填上，其余给 null（Worker 允许）：
    //   signal → n_samples（完整网格）
    //   events → n_rr（末拍没后继 RR 不写，行数 = n_rr）
    //   L2 四张表的行数 wasm 没导出，留 null，由离线对账补
    rows:
      table === 'signal'
        ? Number(meta['n_samples'] ?? 0) || null
        : table === 'events'
          ? Number(meta['n_rr'] ?? 0) || null
          : null,
    bytes: bytes.length,
    t0: (meta['t0'] as string) ?? null,
    t_end: (meta['t_end'] as string) ?? null,
    version: typeof ver === 'string' ? ver : null,
    etag,
  };
}

let autoCompactRunner: (() => Promise<void>) | null = null;
let refreshCompactionStatusFn: (() => Promise<void>) | null = null;
let batchCommittedCount = 0;

async function pump(): Promise<void> {
  if (running) return;
  running = true;
  batchCommittedCount = 0;
  try {
    for (;;) {
      const job = jobs.find((j) => j.stage === 'pending');
      if (!job) break;
      await processJob(job);
    }
  } finally {
    running = false;
  }

  if (batchCommittedCount > 0 && !dryRun) {
    const autoBox = document.querySelector<HTMLInputElement>('#auto-compact');
    if (autoBox?.checked && autoCompactRunner) {
      await autoCompactRunner();
    } else if (refreshCompactionStatusFn) {
      await refreshCompactionStatusFn();
    }
  }
}

// ---------------------------------------------------------------- 渲染

function stageText(s: Stage): string {
  return (
    {
      pending: '排队',
      reading: '读取',
      decoding: '解码',
      peaks: '检峰',
      parquet: '写 parquet',
      uploading: '上传',
      committing: '提交',
      daily: '重算 daily',
      done: '完成',
      error: '失败',
    } as Record<Stage, string>
  )[s];
}

function renderJobs(): void {
  const host = $('#jobs');
  $('#jobs-empty').style.display = jobs.length ? 'none' : '';
  host.innerHTML = '';
  for (const job of jobs) {
    const el = document.createElement('div');
    el.className = 'job' + (job.stage === 'error' ? ' err' : job.stage === 'done' ? ' done' : '');
    const canRetry = job.stage === 'error' && job.rid;
    const logHtml = job.log
      .slice(-40)
      .map((l) => `${new Date(l.at).toLocaleTimeString('zh-CN', { hour12: false })} ${escapeHtml(l.text)}`)
      .join('\n');
    const payloadHtml = dryRun && job.payload ? `\n\ncommit 载荷：\n${escapeHtml(JSON.stringify(job.payload, null, 1)).slice(0, 2600)}` : '';
    el.innerHTML = `
      <div class="job-head">
        <span class="name">${escapeHtml(job.name)}</span>
        <span class="hint">${job.rid ?? ''}</span>
        <span class="state">${stageText(job.stage)}${job.msg ? ' · ' + escapeHtml(job.msg) : ''}</span>
        ${canRetry ? '<button class="btn" data-retry="' + job.id + '">重试</button>' : ''}
      </div>
      <div class="bar"><i style="width:${job.pct}%"></i></div>
      <pre>${logHtml}${payloadHtml}</pre>
    `;
    host.appendChild(el);
  }
  host.querySelectorAll('button[data-retry]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const id = (btn as HTMLButtonElement).dataset.retry;
      const job = jobs.find((j) => j.id === id);
      if (!job) return;
      job.stage = 'pending';
      job.error = '';
      job.msg = '重试中…';
      renderJobs();
      void pump();
    });
  });
}

function escapeHtml(s: string): string {
  return s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);
}

// ---------------------------------------------------------------- 环境探测 + 启动

async function probeApi(): Promise<{ ok: boolean; detail: string }> {
  try {
    const res = await fetch('/api/records?limit=1', {
      headers: { accept: 'application/json' },
      credentials: 'same-origin',
    });
    const ct = res.headers.get('content-type') || '';
    if (res.ok && ct.includes('json')) return { ok: true, detail: `GET /api/records → HTTP ${res.status}` };
    return { ok: false, detail: `GET /api/records → HTTP ${res.status} ${ct || '(非 JSON)'}` };
  } catch (e) {
    return { ok: false, detail: `GET /api/records → ${(e as Error).message}` };
  }
}

/**
 * 一次性把 catalog 里所有记录覆盖的日重算一遍（`?rebuild_daily=1`）。
 * 用于从旧 daily 迁移到浏览器/Rust 口径；正常入库只算受影响日。
 */
async function rebuildAllDaily(): Promise<void> {
  const env = wasmEnv;
  if (!env || env.kind !== 'wasm') throw new Error('wasm 未就绪，不能重算 daily');
  const cat = await loadCatalog({ refresh: true });
  if (!cat.records.length) return;
  setStatus(`重算 ${cat.records.length} 条记录覆盖的 daily…`);
  const n = await refreshDailyForRecords(env.module!, cat.records);
  setStatus(`daily 重算完成：${n} 天`);
}

async function boot(): Promise<void> {
  wasmEnv = await loadWasm();
  const api = await probeApi();
  const mock = wasmEnv.kind === 'mock';
  const dryBox = $<HTMLInputElement>('#dry-run');
  const wantDry = new URLSearchParams(location.search).get('dry');
  dryRun = mock || !api.ok || wantDry === '1' || wantDry === '';
  dryBox.checked = dryRun;
  dryBox.disabled = mock || !api.ok;
  dryRun = dryBox.checked;

  const envBody = $('#env-body');
  const line = (ok: boolean, text: string) =>
    `<span class="${ok ? 'ok' : 'bad'}">${ok ? '✔' : '✘'}</span> ${escapeHtml(text)}`;
  const lines = [
    mock
      ? `<span class="bad">✘ wasm 未就绪，当前是 mock（不会真正入库）</span> · ${escapeHtml(wasmEnv.detail)}`
      : `<span class="ok">✔ wasm 已加载</span> · ${escapeHtml(wasmEnv.detail)}`,
    line(api.ok, `Worker API：${api.detail}`),
    api.ok
      ? `<span class="dim">数据源：${sourceMode()} · PUT /api/obj/* + POST /api/records/:rid/commit</span>`
      : `<span class="dim">没有 Worker → 强制演练模式；拖文件只验证「解码/写 parquet/状态机」。</span>`,
    dryRun
      ? `<span class="dim">当前：演练模式（不写 R2、不提交 D1）</span>`
      : `<span class="dim">当前：真实上传（先全部 PUT 成功，再 commit）</span>`,
  ];
  if (wasmEnv.error) lines.push(`<span class="bad">wasm 加载错误：${escapeHtml(wasmEnv.error)}</span>`);
  envBody.innerHTML = lines.join('<br>');
  setBadge(
    mock ? 'mock wasm · 演练' : api.ok ? 'wasm 就绪' : 'wasm 就绪 · 无 Worker',
    mock ? 'err' : api.ok ? 'ok' : 'warn',
  );

  dryBox.addEventListener('change', () => {
    dryRun = dryBox.checked;
    void bootEnvOnly();
  });

  const drop = $('#dropzone');
  const input = $<HTMLInputElement>('#file-input');
  drop.addEventListener('click', () => input.click());
  input.addEventListener('change', () => {
    if (input.files) addFiles([...input.files]);
    input.value = '';
  });
  for (const ev of ['dragenter', 'dragover'] as const) {
    drop.addEventListener(ev, (e) => {
      e.preventDefault();
      drop.classList.add('drag');
    });
  }
  for (const ev of ['dragleave', 'drop'] as const) {
    drop.addEventListener(ev, (e) => {
      e.preventDefault();
      drop.classList.remove('drag');
    });
  }
  drop.addEventListener('drop', (e) => {
    const dt = (e as DragEvent).dataTransfer;
    if (dt?.files?.length) addFiles([...dt.files]);
  });

  $('#clear-done').addEventListener('click', () => {
    for (let i = jobs.length - 1; i >= 0; i--) if (jobs[i]!.stage === 'done') jobs.splice(i, 1);
    renderJobs();
  });

  setupCompactionUi(api.ok);
  renderJobs();

  if (new URLSearchParams(location.search).get('rebuild_daily') === '1' && !mock && api.ok) {
    void rebuildAllDaily().catch((e) => setStatus(`daily 重算失败：${(e as Error).message}`));
  }
}

function setupCompactionUi(apiOk: boolean): void {
  const box = $('#compact-status');
  const btnRun = $<HTMLButtonElement>('#compact-run');
  const btnRefresh = $<HTMLButtonElement>('#compact-refresh');
  if (!apiOk) {
    box.textContent = '未连接 Worker API，暂不可整理';
    btnRun.disabled = true;
    btnRefresh.disabled = true;
    return;
  }

  let busy = false;
  const refreshStatus = async () => {
    if (busy) return;
    box.textContent = '读取目录状态…';
    try {
      const cat = await loadCatalog({ limit: 500, refresh: true });
      const st = inspectCompactionStatus(cat);
      const pendingFiles = st.uncompactedEventsFiles + st.uncompactedMetricsFiles;
      box.innerHTML =
        `记录总数 <b>${st.totalRecords}</b> · 待整理记录 <b>${st.uncompactedRecords}</b>（待合并小文件：events ${st.uncompactedEventsFiles}、metrics ${st.uncompactedMetricsFiles}）<br>` +
        `已整理分区：events 日文件 <b>${st.compactedDayFiles}</b> · metrics 月文件 <b>${st.compactedMonthFiles}</b>`;
      btnRun.disabled = pendingFiles === 0 && st.uncompactedRecords === 0;
    } catch (e) {
      box.textContent = `状态读取失败：${(e as Error).message}`;
    }
  };

  const triggerCompact = async () => {
    if (busy) return;
    busy = true;
    btnRun.disabled = true;
    btnRefresh.disabled = true;
    const logs: string[] = [];
    const pushLog = (msg: string) => {
      logs.push(msg);
      box.innerHTML = logs.slice(-8).map((l) => escapeHtml(l)).join('<br>');
      setStatus(msg);
    };
    try {
      const res = await runBrowserCompaction({
        minAgeHours: 0,
        dryRun,
        onProgress: pushLog,
      });
      pushLog(
        `${dryRun ? '[演练] ' : ''}整理完成：提交 ${res.commits} 批，消费 ${res.consumedFiles} → 写入 ${res.writtenFiles}，标记记录 ${res.compactedRecords} 条，删除旧 R2 ${res.deletedR2Objects} 个`,
      );
    } catch (e) {
      pushLog(`整理失败：${(e as Error).message}`);
    } finally {
      busy = false;
      btnRefresh.disabled = false;
      await refreshStatus();
    }
  };

  autoCompactRunner = triggerCompact;
  refreshCompactionStatusFn = refreshStatus;
  btnRefresh.addEventListener('click', () => void refreshStatus());
  btnRun.addEventListener('click', () => void triggerCompact());

  void refreshStatus();
}

async function bootEnvOnly(): Promise<void> {
  const body = $('#env-body');
  const dry = body.innerHTML.replace(/当前：[^<]*/, `当前：${dryRun ? '演练模式（不写 R2、不提交 D1）' : '真实上传（先全部 PUT 成功，再 commit）'}`);
  body.innerHTML = dry;
}

function addFiles(files: File[]): void {
  const added: Job[] = [];
  for (const f of files) {
    if (!ridOf(f.name)) {
      setStatus(`跳过 ${f.name}：文件名不是 RYYYYMMDDHHMMSS（扩展名可有可无）`);
      continue;
    }
    added.push(addJob(f));
  }
  if (!added.length) return;
  renderJobs();
  setStatus(`已加入 ${added.length} 个任务`);
  void pump();
}

void boot().catch((e) => {
  console.error(e);
  setBadge('启动失败', 'err');
  $('#env-body').textContent = String(e);
});



