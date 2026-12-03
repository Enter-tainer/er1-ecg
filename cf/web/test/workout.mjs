import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import ts from 'typescript';
import { createRequire } from 'node:module';
const echarts = createRequire(import.meta.url)('echarts');

// In-memory TS loading: no generated test files, browser/DOM or new runtime dependency.
const modules = new Map();
function load(name) {
  const path = resolve(import.meta.dirname, '..', name);
  if (modules.has(path)) return modules.get(path);
  const exports = {};
  modules.set(path, exports);
  const source = readFileSync(path, 'utf8');
  const { outputText } = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } });
  const require = name => load(resolve(dirname(path), name + '.ts'));
  new Function('require', 'exports', outputText)(require, exports);
  return exports;
}
const { createWorkoutLoader, isWorkout } = load('src/workouts.ts');
const { workoutBands, workoutBandRect, workoutsAtPoint, workoutLabel, workoutSeries } = load('src/charts/workout.ts');
const { chartDayPanels } = load('src/charts/dayPanels.ts');
const row = (n = 1, start = 100, end = 200, extra = {}) => ({
  uuid: `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`, startTs: start, endTs: end,
  activityType: 37, durationS: end - start, source: 'com.example.watch', sourceName: '健身', capturedAt: 1, syncedAt: 2, ...extra,
});
const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

test('wire validation rejects corrupt HR-independent labels but accepts unknown types and fractional timestamps', () => {
  assert.equal(isWorkout(row(1, 1.125, 10.625, { activityType: 99999 })), true);
  for (const broken of [null, {}, row(1, 2, 1), row(1, 2, 3, { durationS: Infinity }), row(1, 2, 3, { source: '' }), row(1, 2, 3, { startTs: '2' })]) {
    assert.equal(isWorkout(broken), false);
  }
  assert.equal(workoutLabel(9), '攀岩');
  assert.equal(workoutLabel(16), '椭圆机');
  assert.equal(workoutLabel(35), '划船');
  assert.equal(workoutLabel(99999), '未知训练（99999）');
});

test('cross-midnight clipping preserves original identity and seconds; touching half-open endpoints do not overlap', () => {
  const midnight = Date.parse('2026-11-16T00:00:00+08:00');
  const w = row(1, (midnight - 1800000) / 1000 + .25, (midnight + 2400000) / 1000 + .25);
  const yesterday = workoutBands([w], midnight - 86400000, midnight);
  const today = workoutBands([w], midnight, midnight + 86400000);
  assert.equal(yesterday[0].t1, midnight);
  assert.equal(today[0].t0, midnight);
  assert.equal(today[0].workouts[0], w);
  assert.equal(yesterday[0].t0, w.startTs * 1000);
  assert.deepEqual(workoutBands([row(2, 1, 100)], 100000, 200000), []);
});

test('stable overlap tracks retain sources and overflow changes counts at exact boundaries', () => {
  const input = [row(4, 120, 140), row(2), row(1), row(3, 110, 160)];
  const a = workoutBands(input, 0, 300000);
  const b = workoutBands([...input].reverse(), 0, 300000);
  assert.deepEqual(a, b);
  assert.deepEqual(a.filter(x => !x.overflow).map(x => x.lane), [0, 1]);
  assert.deepEqual(a.filter(x => x.overflow).map(x => [x.t0, x.t1, x.workouts.length]), [[110000, 120000, 1], [120000, 140000, 2], [140000, 160000, 1]]);
  assert.equal(new Set(a.flatMap(x => x.workouts.map(w => w.uuid))).size, 4);
  assert.deepEqual(workoutBands([null, {}, row()], NaN, 10), []);
  assert.equal(workoutBands([row(), row()], 0, 300000).length, 1);
});

test('pixel clipping never widens real time span and series contains labels without y-axis data', () => {
  const band = workoutBands([row()], 0, 300000)[0];
  const grid = { x: 74, y: 34, width: 200, height: 172 };
  assert.deepEqual(workoutBandRect(band, grid, 73, 74.5), { x: 74, y: 172, width: .5, height: 15 });
  assert.equal(workoutBandRect(band, grid, 10, 20), null);
  const series = workoutSeries([band]);
  assert.deepEqual(series.encode, { x: [0, 1], y: [] });
  const rendered = series.renderItem({ dataIndex: 0, coordSys: grid }, { coord: p => [p[0] / 1000, 0] });
  assert.equal(rendered.children[0].shape.width, 100);
});

test('workout hit testing intercepts only label rows, includes hidden sources and expands tiny tap targets only', () => {
  const grid = { x: 74, y: 34, width: 200, height: 172 };
  const pixel = t => t / 1000;
  const bands = workoutBands([row(1), row(2), row(3)], 0, 300000);
  assert.equal(workoutsAtPoint(bands, grid, 150, 175, pixel, 150000).length, 3);
  assert.equal(workoutsAtPoint(bands, grid, 150, 100, pixel, 150000), null);
  assert.equal(workoutsAtPoint(bands, grid, 210, 175, pixel, 210000), null);
  const tiny = workoutBands([row(1, 100, 100.25)], 0, 300000);
  assert.equal(workoutsAtPoint(tiny, grid, 96, 175, pixel, 96000)[0].uuid, row().uuid);
});

test('empty/bad workout data produces the exact old option; valid labels add one series to same five grids', () => {
  const input = { t0: 0, t1: 300000, hr: [], hrv: [], gate: 100, minNn: 100 };
  const plain = chartDayPanels(input);
  const snapshot = value => JSON.stringify(value, (_key, item) => typeof item === 'function' ? item.toString() : item);
  assert.equal(snapshot(chartDayPanels({ ...input, workouts: [null, {}] })), snapshot(plain));
  assert.equal(snapshot(chartDayPanels({ ...input, workouts: [] })), snapshot(plain));
  const tagged = chartDayPanels({ ...input, workouts: [row()] });
  assert.equal(tagged.grid.length, 5);
  assert.equal(tagged.series.length, plain.series.length + 1);
  assert.equal(tagged.series.at(-1).type, 'custom');
  assert.deepEqual(tagged.yAxis.slice(1), plain.yAxis.slice(1));
});

test('real ECharts custom renderer paints workout labels and removes them without creating another instance', () => {
  const chart = echarts.init(null, undefined, { renderer: 'svg', ssr: true, width: 1000, height: 700 });
  const input = { t0: 0, t1: 300000, hr: [{ t: 100000, mean_hr: 80, min_hr: 70, max_hr: 90 }], hrv: [], gate: 100, minNn: 100 };
  try {
    chart.setOption(chartDayPanels({ ...input, workouts: [row(), row(2), row(3)] }), { notMerge: true });
    const svg = chart.renderToSVGString();
    assert.match(svg, /跑步/);
    assert.match(svg, /\+1/);
    assert.equal(chart.getOption().grid.length, 5);
    chart.dispatchAction({ type: 'dataZoom', startValue: 90000, endValue: 210000 }, { silent: true });
    assert.match(chart.renderToSVGString(), /跑步/, 'workout stays visible during immediate dataZoom');
    chart.dispatchAction({ type: 'dataZoom', startValue: 120000, endValue: 240000 }, { silent: true });
    assert.match(chart.renderToSVGString(), /跑步/, 'workout stays visible during a second pan');
    chart.setOption(chartDayPanels(input), { notMerge: true });
    assert.doesNotMatch(chart.renderToSVGString(), /跑步/);
    assert.equal(chart.getOption().series.some(s => s.id === 'workouts'), false);
  } finally { chart.dispose(); }
});

test('loader coalesces concurrent loads, expires success at 5min and keeps bounded LRU', async () => {
  let clock = 0, calls = 0;
  const loader = createWorkoutLoader({ now: () => clock, fetch: async () => { calls++; return json({ workouts: [row()] }); } });
  const first = loader.load('api', 0, 300);
  assert.equal(loader.load('api', 0, 300), first);
  assert.equal((await first).length, 1);
  await loader.load('api', 0, 300);
  assert.equal(calls, 1);
  clock = 300000;
  await loader.load('api', 0, 300);
  assert.equal(calls, 2);
  for (let i = 1; i <= 32; i++) await loader.load('api', i, 300 + i);
  await loader.load('api', 0, 300);
  assert.equal(calls, 35, 'oldest of 33 cached ranges was evicted');
  loader.clear();
  await loader.load('api', 0, 300);
  assert.equal(calls, 36);
});

test('failure TTL is 30s, malformed/HTTP errors never escape, source modes do not contaminate each other', async () => {
  let clock = 0, calls = 0;
  const loader = createWorkoutLoader({ now: () => clock, fetch: async url => {
    calls++;
    if (String(url).startsWith('/devdata')) return json([row()]);
    return json({ error: 'broken' }, 500);
  } });
  assert.deepEqual(await loader.load('api', 0, 300), []);
  await loader.load('api', 0, 300); assert.equal(calls, 1);
  clock = 30000;
  await loader.load('api', 0, 300); assert.equal(calls, 2);
  assert.equal((await loader.load('local', 0, 300)).length, 1);
  const missing = createWorkoutLoader({ fetch: async () => new Response('', { status: 404 }) });
  assert.deepEqual(await missing.load('local', 0, 300), []);
});

test('overflow splits queries, preserves half-open boundaries and deduplicates a crossing UUID', async () => {
  const ranges = [];
  const loader = createWorkoutLoader({ fetch: async url => {
    const q = new URL(String(url), 'https://example.test').searchParams;
    const from = Number(q.get('from')), to = Number(q.get('to'));
    ranges.push([from, to]);
    if (to - from > 3600) return json({ code: 'workout_query_overflow' }, 422);
    return json({ workouts: [row(1, 2000, 5000)] });
  } });
  assert.equal((await loader.load('api', 0, 7200)).length, 1);
  assert.deepEqual(ranges, [[0, 7200], [0, 3600], [3600, 7200]]);
  const dense = createWorkoutLoader({ fetch: async () => json({ code: 'workout_query_overflow' }, 422) });
  assert.deepEqual(await dense.load('api', 0, 3600), []);
});

test('source refresh aborts old requests and unique inflight ranges stay bounded', async () => {
  const signals = [];
  const loader = createWorkoutLoader({ timeoutMs: 1000, fetch: (_url, opts) => new Promise((_resolve, reject) => {
    signals.push(opts.signal);
    opts.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
  }) });
  const jobs = Array.from({ length: 32 }, (_, i) => loader.load('api', i, i + 100));
  assert.deepEqual(await loader.load('api', 1000, 1100), []);
  assert.equal(signals.length, 32);
  loader.clear();
  assert.equal(signals.every(signal => signal.aborted), true);
  assert.equal((await Promise.all(jobs)).every(rows => rows.length === 0), true);
});

test('large windows are split to <=31 days; timeout aborts, resolves empty and late completion cannot cache data', async () => {
  const ranges = [];
  const loader = createWorkoutLoader({ fetch: async url => {
    const q = new URL(String(url), 'https://example.test').searchParams;
    ranges.push([Number(q.get('from')), Number(q.get('to'))]);
    return json({ workouts: [] });
  } });
  await loader.load('api', 0, 32 * 86400);
  assert.deepEqual(ranges, [[0, 31 * 86400], [31 * 86400, 32 * 86400]]);
  let signal, complete, calls = 0;
  const slow = createWorkoutLoader({ timeoutMs: 5, fetch: (_url, opts) => {
    calls++; signal = opts.signal;
    return new Promise(resolve => { complete = resolve; });
  } });
  assert.deepEqual(await slow.load('api', 0, 300), []);
  assert.equal(signal.aborted, true);
  complete(json({ workouts: [row()] }));
  await Promise.resolve();
  assert.deepEqual(await slow.load('api', 0, 300), []);
  assert.equal(calls, 1);
});
