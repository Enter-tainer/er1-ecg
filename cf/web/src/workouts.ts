/** HealthKit workout wire data. Epoch seconds (fractional), never an ECG HR source. */
export interface Workout {
  uuid: string;
  startTs: number;
  endTs: number;
  activityType: number;
  durationS: number;
  source: string;
  sourceName: string | null;
  capturedAt: number;
  syncedAt: number;
}

export function isWorkout(value: unknown): value is Workout {
  if (!value || typeof value !== 'object') return false;
  const w = value as Workout;
  return typeof w.uuid === 'string' && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(w.uuid)
    && typeof w.startTs === 'number' && Number.isFinite(w.startTs) && w.startTs >= 0
    && typeof w.endTs === 'number' && Number.isFinite(w.endTs) && w.endTs > w.startTs
    && w.endTs * 1000 <= 8.64e15
    && Number.isSafeInteger(w.activityType) && w.activityType >= 0
    && typeof w.durationS === 'number' && Number.isFinite(w.durationS) && w.durationS >= 0
    && w.durationS <= w.endTs - w.startTs + 2
    && typeof w.source === 'string' && w.source.length > 0 && w.source.length <= 255
    && (w.sourceName == null || (typeof w.sourceName === 'string' && w.sourceName.length <= 255))
    && Number.isSafeInteger(w.capturedAt) && Number.isSafeInteger(w.syncedAt);
}

const MAX_RANGE_S = 31 * 86400;
const MIN_SPLIT_S = 3600;
const SUCCESS_TTL = 5 * 60_000;
const FAILURE_TTL = 30_000;
const CACHE_LIMIT = 32;

/** Dependency injection keeps timeout/TTL/overflow tests independent of the DOM. */
export function createWorkoutLoader(options: {
  fetch?: typeof fetch;
  now?: () => number;
  timeoutMs?: number;
  warn?: (error: unknown) => void;
} = {}) {
  const request = options.fetch ?? ((...args: Parameters<typeof fetch>) => fetch(...args));
  const now = options.now ?? Date.now;
  const cache = new Map<string, { expires: number; rows: Workout[] }>();
  const inflight = new Map<string, Promise<Workout[]>>();
  const controllers = new Set<AbortController>();
  let generation = 0;

  async function page(mode: 'api' | 'local', from: number, to: number, signal: AbortSignal): Promise<Workout[]> {
    if (signal.aborted) throw new Error('workout: 请求已取消');
    const url = mode === 'local' ? '/devdata/workouts.json' : `/api/workouts?from=${from}&to=${to}`;
    const response = await request(url, { signal, credentials: 'same-origin', headers: { accept: 'application/json' } });
    if (mode === 'local' && response.status === 404) return [];
    if (!(response.headers.get('content-type') ?? '').includes('json')) throw new Error('workout: 非 JSON 响应');
    const body = await response.json() as { workouts?: unknown; code?: string };
    if (signal.aborted) throw new Error('workout: 请求已取消');
    if (!response.ok) {
      if (mode === 'api' && ['workout_query_overflow', 'too_many_workouts'].includes(body.code ?? '') && to - from > MIN_SPLIT_S) {
        const mid = from + (to - from) / 2;
        // Sequential subdivision bounds outstanding work even for dense imported data.
        return [...await page(mode, from, mid, signal), ...await page(mode, mid, to, signal)];
      }
      throw new Error(`workout: HTTP ${response.status} ${body.code ?? ''}`);
    }
    const list = Array.isArray(body) && mode === 'local' ? body : body.workouts;
    if (!Array.isArray(list)) throw new Error('workout: 缺少 workouts 数组');
    return list.filter(isWorkout).filter(w => w.startTs < to && w.endTs > from);
  }

  function clear(): void {
    generation++;
    for (const controller of controllers) controller.abort();
    controllers.clear();
    cache.clear();
    inflight.clear();
  }

  function load(mode: 'api' | 'local', from: number, to: number): Promise<Workout[]> {
    if (!Number.isFinite(from) || !Number.isFinite(to) || from < 0 || to <= from) return Promise.resolve([]);
    const key = `${mode}:${from}:${to}`;
    const hit = cache.get(key);
    if (hit && hit.expires > now()) {
      cache.delete(key); cache.set(key, hit);
      return Promise.resolve(hit.rows);
    }
    cache.delete(key);
    const running = inflight.get(key);
    if (running) return running;
    // Also bound concurrent unique range requests when rapidly browsing.
    if (inflight.size >= CACHE_LIMIT) return Promise.resolve([]);
    const epoch = generation;
    const controller = new AbortController();
    controllers.add(controller);
    let timer: ReturnType<typeof setTimeout>;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => { controller.abort(); reject(new Error('workout: 请求超时')); }, options.timeoutMs ?? 3000);
    });
    const work = (async () => {
      const rows: Workout[] = [];
      for (let a = from; a < to; a += MAX_RANGE_S) {
        rows.push(...await page(mode, a, Math.min(to, a + MAX_RANGE_S), controller.signal));
      }
      const unique = new Map<string, Workout>();
      for (const row of rows) {
        const id = row.uuid.toLowerCase();
        const old = unique.get(id);
        if (!old || row.syncedAt > old.syncedAt) unique.set(id, { ...row, uuid: id });
      }
      return [...unique.values()].sort((a, b) => a.startTs - b.startTs || a.endTs - b.endTs || a.uuid.localeCompare(b.uuid));
    })();
    let failed = false;
    const job = Promise.race([work, timeout]).catch(error => {
      failed = true;
      options.warn?.(error);
      return [] as Workout[];
    }).then(rows => {
      if (generation === epoch) {
        cache.set(key, { rows, expires: now() + (failed ? FAILURE_TTL : SUCCESS_TTL) });
        while (cache.size > CACHE_LIMIT) cache.delete(cache.keys().next().value!);
      }
      return rows;
    }).finally(() => {
      clearTimeout(timer);
      controllers.delete(controller);
      if (inflight.get(key) === job) inflight.delete(key);
    });
    inflight.set(key, job);
    return job;
  }
  return { load, clear };
}
