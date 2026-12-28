/**
 * Browser-side single-source-of-truth Parquet compaction using DuckDB-WASM.
 *
 * Strategy (Option B):
 *   - events          -> daily partitions:   data/events/day=YYYY-MM-DD/gen=<id>.parquet
 *   - hr_1min         -> monthly partitions: data/metrics/hr_1min/month=YYYY-MM/gen=<id>.parquet
 *   - hrv_5min        -> monthly partitions: data/metrics/hrv_5min/month=YYYY-MM/gen=<id>.parquet
 *   - hourly          -> monthly partitions: data/metrics/hourly/month=YYYY-MM/gen=<id>.parquet
 *
 * Every output Parquet includes an explicit `record_id` column (and strips DuckDB's
 * virtual `day`/`month` hive partition column), is sorted by timestamp and deduped
 * on `(record_id, ts)`, uploaded as a new immutable `gen=<id>` object, and swapped
 * atomically via `POST /api/compaction/commit` (CAS on input ETags + R2 delete).
 */
import { commitCompaction, loadCatalog, putObject, refOf } from './api';
import type { Catalog, CompactionCommitInput, CompactionCommitOutput, FileRef, RecordRow } from './api';
import { copyQueryToParquet, dropVirtualFiles, parquetScan, query } from './duck';

const SH_OFFSET_MS = 8 * 3600_000;
const DAY_MS = 24 * 3600_000;

export interface CompactionTableSpec {
  layer: 'events' | 'metrics';
  tbl: string | null;
  label: string;
  tsCol: string;
  granularity: 'day' | 'month';
}

export const COMPACTION_TABLES: CompactionTableSpec[] = [
  { layer: 'events', tbl: null, label: 'events (按日)', tsCol: 'r_peak_ts', granularity: 'day' },
  { layer: 'metrics', tbl: 'hr_1min', label: 'hr_1min (按月)', tsCol: 'ts', granularity: 'month' },
  { layer: 'metrics', tbl: 'hrv_5min', label: 'hrv_5min (按月)', tsCol: 'ts', granularity: 'month' },
  { layer: 'metrics', tbl: 'hourly', label: 'hourly (按月)', tsCol: 'hour_ts', granularity: 'month' },
];

export interface CompactionStatus {
  totalRecords: number;
  uncompactedRecords: number;
  uncompactedEventsFiles: number;
  uncompactedMetricsFiles: number;
  compactedDayFiles: number;
  compactedMonthFiles: number;
}

export function inspectCompactionStatus(cat: Catalog): CompactionStatus {
  let uncompactedEventsFiles = 0;
  let uncompactedMetricsFiles = 0;
  let uncompactedRecords = 0;
  for (const r of cat.records ?? []) {
    let hasPending = false;
    for (const f of r.files ?? []) {
      if (f.layer === 'events') {
        uncompactedEventsFiles++;
        hasPending = true;
      } else if (f.layer === 'metrics' && (f.tbl === 'hr_1min' || f.tbl === 'hrv_5min' || f.tbl === 'hourly')) {
        uncompactedMetricsFiles++;
        hasPending = true;
      }
    }
    if (hasPending || r.compacted_at == null) uncompactedRecords++;
  }
  let compactedDayFiles = 0;
  let compactedMonthFiles = 0;
  for (const f of cat.files ?? []) {
    if (f.layer === 'events' && /\/day=\d{4}-\d{2}-\d{2}\//.test(f.key)) compactedDayFiles++;
    if (f.layer === 'metrics' && /\/month=\d{4}-\d{2}\//.test(f.key)) compactedMonthFiles++;
  }
  return {
    totalRecords: (cat.records ?? []).length,
    uncompactedRecords,
    uncompactedEventsFiles,
    uncompactedMetricsFiles,
    compactedDayFiles,
    compactedMonthFiles,
  };
}

function shDayOfMs(ms: number): string {
  return new Date(ms + SH_OFFSET_MS).toISOString().slice(0, 10);
}

function daysCovering(t0Iso: string, tEndIso: string): string[] {
  const a = Date.parse(t0Iso);
  const b = Date.parse(tEndIso);
  if (!Number.isFinite(a) || !Number.isFinite(b) || b < a) return [];
  const out: string[] = [];
  let cur = shDayOfMs(a);
  const end = shDayOfMs(b);
  for (let i = 0; cur <= end && i < 400; i++) {
    out.push(cur);
    cur = shDayOfMs(Date.parse(`${cur}T00:00:00+08:00`) + DAY_MS);
  }
  return out;
}

function monthsCovering(t0Iso: string, tEndIso: string): string[] {
  const days = daysCovering(t0Iso, tEndIso);
  return Array.from(new Set(days.map((d) => d.slice(0, 7)))).sort();
}

function partitionBoundsMs(part: string, granularity: 'day' | 'month'): [number, number] {
  if (granularity === 'day') {
    const start = Date.parse(`${part}T00:00:00+08:00`);
    return [start, start + DAY_MS];
  }
  const [y, mo] = part.split('-').map(Number) as [number, number];
  const start = Date.UTC(y, mo - 1, 1) - SH_OFFSET_MS;
  const end = Date.UTC(y, mo, 1) - SH_OFFSET_MS;
  return [start, end];
}

function partitionOfKey(key: string, granularity: 'day' | 'month'): string | null {
  const re = granularity === 'day' ? /\/day=(\d{4}-\d{2}-\d{2})\// : /\/month=(\d{4}-\d{2})\//;
  const m = re.exec(key);
  return m ? m[1]! : null;
}

function randomGen(): string {
  const bytes = new Uint8Array(6);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

function makeOutputKey(spec: CompactionTableSpec, part: string, gen: string): string {
  if (spec.granularity === 'day') {
    return `data/events/day=${part}/gen=${gen}.parquet`;
  }
  return `data/metrics/${spec.tbl}/month=${part}/gen=${gen}.parquet`;
}

interface PendingFile {
  record_id: string;
  file: FileRef;
  partitions: string[];
}

/**
 * Group pending files into connected components by shared partitions so each
 * commit consumes every pending file completely across all partitions it spans.
 */
function groupConnected(items: PendingFile[]): { files: PendingFile[]; partitions: string[] }[] {
  const n = items.length;
  const visited = new Array<boolean>(n).fill(false);
  const byPart = new Map<string, number[]>();
  items.forEach((it, idx) => {
    for (const p of it.partitions) {
      const list = byPart.get(p);
      if (list) list.push(idx);
      else byPart.set(p, [idx]);
    }
  });

  const groups: { files: PendingFile[]; partitions: string[] }[] = [];
  for (let i = 0; i < n; i++) {
    if (visited[i]) continue;
    const queue = [i];
    visited[i] = true;
    const compIdx: number[] = [];
    const partSet = new Set<string>();
    while (queue.length) {
      const cur = queue.shift()!;
      compIdx.push(cur);
      for (const p of items[cur]!.partitions) {
        partSet.add(p);
        for (const nxt of byPart.get(p) ?? []) {
          if (!visited[nxt]) {
            visited[nxt] = true;
            queue.push(nxt);
          }
        }
      }
    }
    groups.push({
      files: compIdx.map((idx) => items[idx]!),
      partitions: [...partSet].sort(),
    });
  }
  return groups;
}

export interface BrowserCompactionSummary {
  commits: number;
  consumedFiles: number;
  writtenFiles: number;
  compactedRecords: number;
  deletedR2Objects: number;
}

export async function runBrowserCompaction(opts: {
  minAgeHours?: number;
  dryRun?: boolean;
  onProgress?: (msg: string) => void;
}): Promise<BrowserCompactionSummary> {
  const minAgeHours = opts.minAgeHours ?? 0;
  const dryRun = opts.dryRun ?? false;
  const log = opts.onProgress ?? (() => undefined);

  const cat = await loadCatalog({ limit: 500, refresh: true });
  const cutoffMs = Date.now() - minAgeHours * 3600_000;

  const eligibleRecords: RecordRow[] = (cat.records ?? []).filter((r) => {
    const endMs = Date.parse(r.t_end);
    return Number.isFinite(endMs) && endMs <= cutoffMs;
  });

  // Track which per-record files remain so we only set compacted_at when all 4 tables are done.
  const remainingPerRec = new Map<string, Set<string>>();
  for (const r of eligibleRecords) {
    const set = new Set<string>();
    for (const f of r.files ?? []) {
      if (f.layer === 'events' || (f.layer === 'metrics' && (f.tbl === 'hr_1min' || f.tbl === 'hrv_5min' || f.tbl === 'hourly'))) {
        set.add(f.key);
      }
    }
    if (set.size > 0 || r.compacted_at == null) {
      remainingPerRec.set(r.record_id, set);
    }
  }

  const summary: BrowserCompactionSummary = {
    commits: 0,
    consumedFiles: 0,
    writtenFiles: 0,
    compactedRecords: 0,
    deletedR2Objects: 0,
  };

  for (const spec of COMPACTION_TABLES) {
    const pending: PendingFile[] = [];
    for (const r of eligibleRecords) {
      for (const f of r.files ?? []) {
        if (f.layer !== spec.layer) continue;
        if (spec.tbl !== null ? f.tbl !== spec.tbl : f.tbl != null && f.tbl !== '') continue;
        const t0 = f.t0 ?? r.t0;
        const tEnd = f.t_end ?? r.t_end;
        const partitions = spec.granularity === 'day' ? daysCovering(t0, tEnd) : monthsCovering(t0, tEnd);
        if (!partitions.length) continue;
        pending.push({ record_id: r.record_id, file: f, partitions });
      }
    }
    if (!pending.length) continue;

    // Existing compacted files for this table indexed by partition
    const existingByPart = new Map<string, FileRef[]>();
    for (const f of cat.files ?? []) {
      if (f.layer !== spec.layer) continue;
      if (spec.tbl !== null ? f.tbl !== spec.tbl : f.tbl != null && f.tbl !== '') continue;
      const p = partitionOfKey(f.key, spec.granularity);
      if (!p) continue;
      const list = existingByPart.get(p);
      if (list) list.push(f);
      else existingByPart.set(p, [f]);
    }

    const groups = groupConnected(pending);
    log(`${spec.label}：发现 ${pending.length} 个未压缩文件，分 ${groups.length} 批处理`);

    for (let gi = 0; gi < groups.length; gi++) {
      const grp = groups[gi]!;
      const inputs: CompactionCommitInput[] = grp.files.map((pf) => ({
        record_id: pf.record_id,
        key: pf.file.key,
        etag: pf.file.etag ?? null,
      }));
      for (const p of grp.partitions) {
        for (const ef of existingByPart.get(p) ?? []) {
          inputs.push({ record_id: '*', key: ef.key, etag: ef.etag ?? null });
        }
      }

      const outputs: CompactionCommitOutput[] = [];
      const version = grp.files.map((x) => x.file.version).find((v) => v && v.length > 0) ?? null;

      for (const part of grp.partitions) {
        const partPending = grp.files.filter((pf) => pf.partitions.includes(part)).map((pf) => pf.file);
        const partExisting = existingByPart.get(part) ?? [];
        const allFiles = [...partExisting, ...partPending];
        const allKeys = allFiles.map((f) => f.key);
        const [pStart, pEnd] = partitionBoundsMs(part, spec.granularity);
        const aIso = new Date(pStart).toISOString();
        const bIso = new Date(pEnd).toISOString();

        log(`${spec.label} · 合并 ${part}（${allFiles.length} 个文件，批次 ${gi + 1}/${groups.length}）…`);
        if (dryRun) {
          summary.writtenFiles++;
          continue;
        }

        try {
          const scan = await parquetScan(allFiles.map(refOf), { hive: true, unionByName: true });
          const desc = await query(`DESCRIBE SELECT * FROM ${scan}`);
          const cols = desc
            .map((d) => String(d['column_name']))
            .filter((c) => c !== 'day' && c !== 'month');
          const hasRecordId = cols.includes('record_id');
          const hasComputedAt = cols.includes('computed_at');
          const colSql = cols.map((c) => `"${c.replace(/"/g, '""')}"`).join(', ');
          const dedupSql = hasRecordId
            ? `QUALIFY row_number() OVER (PARTITION BY record_id, "${spec.tsCol}" ORDER BY ${hasComputedAt ? 'computed_at DESC NULLS LAST' : `"${spec.tsCol}"`}) = 1`
            : `QUALIFY row_number() OVER (PARTITION BY "${spec.tsCol}" ORDER BY ${hasComputedAt ? 'computed_at DESC NULLS LAST' : `"${spec.tsCol}"`}) = 1`;

          const selectSql =
            `SELECT ${colSql} FROM ${scan} ` +
            `WHERE "${spec.tsCol}" >= TIMESTAMPTZ '${aIso}' AND "${spec.tsCol}" < TIMESTAMPTZ '${bIso}' ` +
            `${dedupSql} ORDER BY "${spec.tsCol}"`;

          const statRows = await query(
            `SELECT count(*) AS n, CAST(epoch_ms(min("${spec.tsCol}")) AS DOUBLE) AS min_t, CAST(epoch_ms(max("${spec.tsCol}")) AS DOUBLE) AS max_t FROM (${selectSql})`,
          );
          const nRows = Number(statRows[0]?.['n'] ?? 0);
          if (nRows === 0) continue;

          const minT = Number(statRows[0]?.['min_t']);
          const maxT = Number(statRows[0]?.['max_t']);
          const t0Out = Number.isFinite(minT) ? new Date(minT).toISOString() : aIso;
          const tEndOut = Number.isFinite(maxT) ? new Date(maxT).toISOString() : bIso;

          const bytes = await copyQueryToParquet(selectSql, `__compact_${part}.parquet`);
          const outKey = makeOutputKey(spec, part, randomGen());
          const uploaded = await putObject(outKey, bytes);
          outputs.push({
            layer: spec.layer,
            tbl: spec.tbl,
            key: outKey,
            rows: nRows,
            bytes: bytes.byteLength,
            t0: t0Out,
            t_end: tEndOut,
            version,
            etag: uploaded.etag,
          });
        } finally {
          await dropVirtualFiles(allKeys);
        }
      }

      // Mark any record whose remaining uncompacted files drop to 0 after this batch
      const newlyCompacted: string[] = [];
      for (const pf of grp.files) {
        const rem = remainingPerRec.get(pf.record_id);
        if (rem) {
          rem.delete(pf.file.key);
          if (rem.size === 0) {
            newlyCompacted.push(pf.record_id);
            remainingPerRec.delete(pf.record_id);
          }
        }
      }

      if (dryRun) {
        summary.commits++;
        summary.consumedFiles += inputs.length;
        summary.compactedRecords += newlyCompacted.length;
        continue;
      }

      const res = await commitCompaction({
        inputs,
        outputs,
        compacted_records: newlyCompacted,
      });
      summary.commits++;
      summary.consumedFiles += res.deleted_files;
      summary.writtenFiles += res.inserted_files;
      summary.compactedRecords += res.compacted_records;
      summary.deletedR2Objects += res.deleted_r2_objects;
      log(
        `${spec.label} · 批次 ${gi + 1}/${groups.length} 已提交（替换 ${res.deleted_files} → ${res.inserted_files}，删除旧 R2 ${res.deleted_r2_objects} 个）`,
      );
    }
  }

  // Mark any eligible records that had 0 pending files and still had compacted_at = NULL
  const leftoverRids = [...remainingPerRec.entries()]
    .filter(([, rem]) => rem.size === 0)
    .map(([rid]) => rid);
  if (leftoverRids.length && !dryRun) {
    const res = await commitCompaction({ inputs: [], outputs: [], compacted_records: leftoverRids });
    summary.commits++;
    summary.compactedRecords += res.compacted_records;
  }

  return summary;
}
