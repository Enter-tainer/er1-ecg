import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import ts from 'typescript';

// 与 test/workout.mjs 同一套内存转译（不生成中间文件、不引入 DOM 运行时）
const modules = new Map();
function load(name) {
  const path = resolve(import.meta.dirname, '..', name);
  if (modules.has(path)) return modules.get(path);
  const exports = {};
  modules.set(path, exports);
  const source = readFileSync(path, 'utf8');
  const { outputText } = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } });
  const require = (n) => load(resolve(dirname(path), n + '.ts'));
  new Function('require', 'exports', outputText)(require, exports);
  return exports;
}

// ---------------------------------------------------------------- 假 DOM / 假时钟

let now = 0;
const rafQueue = [];

class Emitter {
  constructor() { this.listeners = new Map(); }
  addEventListener(type, fn) {
    if (!this.listeners.has(type)) this.listeners.set(type, new Set());
    this.listeners.get(type).add(fn);
  }
  removeEventListener(type, fn) { this.listeners.get(type)?.delete(fn); }
  emit(type, ev = {}) {
    let stopped = false;
    const e = {
      type, pointerId: 1, isPrimary: true, button: 0, clientX: 0, clientY: 0,
      stopImmediatePropagation: () => { stopped = true; },
      ...ev,
    };
    for (const fn of [...(this.listeners.get(type) ?? [])]) {
      if (stopped) break;
      fn(e);
    }
    return e;
  }
  count(type) { return this.listeners.get(type)?.size ?? 0; }
}

function makeEnv() {
  const win = new Emitter();
  globalThis.window = win;
  globalThis.performance = { now: () => now };
  globalThis.requestAnimationFrame = (cb) => { rafQueue.push(cb); return rafQueue.length; };
  globalThis.cancelAnimationFrame = (id) => { rafQueue[id - 1] = null; };

  const el = new Emitter();
  el.style = {};
  const classes = new Set();
  el.classList = {
    add: (c) => classes.add(c),
    remove: (c) => classes.delete(c),
    has: (c) => classes.has(c),
  };
  el.rect = { left: 0, top: 0, width: 400, height: 700 };
  el.getBoundingClientRect = () => el.rect;
  el.setPointerCapture = () => { el.captured = (el.captured ?? 0) + 1; };
  return { win, el };
}

/** 推 k 帧 rAF（每帧 16 ms） */
function stepFrames(k) {
  let n = 0;
  while (n < k && rafQueue.some((x) => x)) {
    const idx = rafQueue.findIndex((x) => x);
    const cb = rafQueue[idx];
    rafQueue[idx] = null;
    now += 16;
    cb(now);
    n++;
  }
  return n;
}

/** 把 rAF 队列按 16 ms 一帧推完，返回推了多少帧 */
function flushFrames(maxFrames = 600) {
  let n = 0;
  while (rafQueue.some((x) => x) && n < maxFrames) {
    const cb = rafQueue.find((x) => x);
    rafQueue[rafQueue.indexOf(cb)] = null;
    now += 16;
    cb(now);
    n++;
  }
  return Math.max(0, n - 1);
}

function bind({ width = 240, active = true } = {}) {
  const { bindDayPan } = load('src/day/pan.ts');
  const { el, win } = makeEnv();
  const calls = [];
  const flingCalls = [];
  const wheels = [];
  let started = 0;
  let ended = 0;
  const handle = bindDayPan(el, {
    plotWidth: () => width,
    activeAt: () => active,
    start: () => { started++; calls.length = 0; },
    end: () => { ended++; },
    drag: (f) => { calls.push(f); if (rafQueue.some((x) => x)) flingCalls.push(f); },
    wheel: (f) => { wheels.push(f); },
  });
  return { el, win, calls, flingCalls, wheels, handle, started: () => started, ended: () => ended };
}

const down = (el, x = 300, y = 100, extra = {}) => el.emit('pointerdown', { clientX: x, clientY: y, pointerType: 'mouse', ...extra });
const move = (win, x, y = 100) => win.emit('pointermove', { clientX: x, clientY: y });
const up = (win, x) => win.emit('pointerup', { clientX: x });

// ---------------------------------------------------------------- 用例

test('横向拖动 1:1 跟手：位移按绘图宽度换算成整窗的分数', () => {
  now = 0; rafQueue.length = 0;
  const { el, win, calls, started } = bind();
  down(el, 300);
  move(win, 280);
  assert.equal(started(), 1, '越过阈值后开始拖动');
  move(win, 200);
  assert.equal(calls.at(-1), 100 / 240, '拖了 100px / 240px 绘图宽度');
  move(win, 150);
  assert.equal(calls.at(-1), 150 / 240);
});

test('**回归 #102**：浏览器中途回收 pointer capture 不能结束手势', () => {
  now = 0; rafQueue.length = 0;
  const { el, win, calls, ended } = bind();
  down(el, 300);
  move(win, 280);
  // Chrome 在 touch-action:pan-y 的容器上真的会这样做；旧实现把它当成松手
  el.emit('lostpointercapture', { clientX: 280 });
  move(win, 200);
  move(win, 120);
  assert.equal(calls.at(-1), 180 / 240, 'capture 丢后仍然继续跟手');
  assert.equal(ended(), 0, '此时还没松手，不该 end');
  up(win, 120);
  assert.equal(ended(), 1);
});

test('松手后才 end，且 end 只调用一次', () => {
  now = 0; rafQueue.length = 0;
  const { el, win, ended } = bind();
  down(el, 300);
  move(win, 250);
  up(win, 250);
  assert.equal(ended(), 1);
  flushFrames();
  assert.equal(ended(), 1, '惯性/收尾不会重复 end');
});

test('竖向为主的手势不抢页面滚动', () => {
  now = 0; rafQueue.length = 0;
  const { el, win, calls, started } = bind();
  down(el, 300, 100);
  move(win, 297, 140); // dy=40 > dx=3
  assert.equal(started(), 0);
  assert.equal(calls.length, 0);
});

test('快速甩动有惯性：松手后继续推进，且单调同向', () => {
  now = 0; rafQueue.length = 0;
  const { el, win, calls, ended } = bind();
  down(el, 340, 100);
  // 每帧 16 ms、每帧 24 px → ≈1.5 px/ms，真人快甩量级
  for (let i = 1; i <= 5; i++) { now += 16; move(win, 340 - i * 24, 100); }
  const atRelease = calls.at(-1);
  now += 16;
  up(win, 220);
  assert.equal(ended(), 0, '甩动期间还没结束');
  const frames = flushFrames();
  assert.ok(frames > 3, `惯性应推进若干帧，实际 ${frames}`);
  assert.ok(calls.at(-1) > atRelease, '惯性让位移继续增大');
  for (let i = 1; i < calls.length; i++) assert.ok(calls[i] >= calls[i - 1], '同向单调');
  assert.equal(ended(), 1);
});

test('慢慢拖完再松手不触发惯性', () => {
  now = 0; rafQueue.length = 0;
  const { el, win, calls, ended } = bind();
  down(el, 340, 100);
  // 每 200 ms 才动 30 px → 0.15 px/ms 以下
  for (let i = 1; i <= 4; i++) { now += 300; move(win, 340 - i * 30, 100); }
  const atRelease = calls.at(-1);
  up(win, 220);
  assert.equal(ended(), 1, '直接结束');
  assert.equal(flushFrames(), 0);
  assert.equal(calls.at(-1), atRelease);
});

test('惯性撞到边界（atEdge）时立刻收手', () => {
  now = 0; rafQueue.length = 0;
  const { bindDayPan } = load('src/day/pan.ts');
  const { el, win } = makeEnv();
  let ended = 0;
  const calls = [];
  let atEdge = false;
  bindDayPan(el, {
    plotWidth: () => 240,
    activeAt: () => true,
    start: () => {},
    end: () => { ended++; },
    drag: (f) => calls.push(f),
    wheel: () => {},
    atEdge: () => atEdge,
  });
  down(el, 340, 100);
  for (let i = 1; i <= 5; i++) { now += 16; move(win, 340 - i * 24, 100); }
  const duringDrag = calls.length;
  atEdge = true; // 松手时已经顶到底了
  now += 16;
  up(win, 220);
  const frames = flushFrames();
  assert.equal(frames, 0, '到边界后不该再推进惯性帧');
  assert.equal(calls.length, duringDrag, '惯性不再产生位移');
  assert.equal(ended, 1);
});

test('两根手指（捏合）优先：结束单指拖动，交给 ECharts 缩放', () => {
  now = 0; rafQueue.length = 0;
  const { el, win, calls, ended } = bind();
  down(el, 300);
  move(win, 250);
  assert.ok(calls.length > 0);
  el.emit('pointerdown', { isPrimary: false, clientX: 200 });
  assert.equal(ended(), 1);
  const before = calls.length;
  move(win, 100);
  assert.equal(calls.length, before, '第二根手指按下后单指拖动不再响应');
});

test('点一下（位移未过阈值）不算拖动', () => {
  now = 0; rafQueue.length = 0;
  const { el, win, calls, started, ended } = bind();
  down(el, 300);
  move(win, 296);
  up(win, 296);
  assert.equal(started(), 0);
  assert.equal(calls.length, 0);
  assert.equal(ended(), 0, '没有开始过拖动，就不该 end（否则点击会顺带触发重绘）');
});

test('从图表外按下不起手（activeAt=false）', () => {
  now = 0; rafQueue.length = 0;
  const { el, win, calls, started } = bind({ active: false });
  down(el, 300);
  move(win, 200);
  assert.equal(started(), 0);
  assert.equal(calls.length, 0);
});

test('惯性滑动期间再次抓取并拖动（同向/反向）：立刻停下旧惯性且继续跟手', () => {
  now = 0; rafQueue.length = 0;
  const { el, win, calls, started, ended } = bind();
  // 1. 先快甩一次触发惯性
  down(el, 340, 100);
  for (let i = 1; i <= 5; i++) { now += 16; move(win, 340 - i * 24, 100); }
  now += 16;
  up(win, 220);
  assert.equal(started(), 1);
  assert.equal(ended(), 0);
  stepFrames(3);
  const countBeforeCatch = calls.length;

  // 2. 惯性还没停时鼠标按下抓住它
  down(el, 200, 100);
  assert.equal(ended(), 1, '按下立刻结束上一段惯性');
  // 即使外部推进几帧，惯性也不能再推进位移
  stepFrames(3);
  assert.equal(calls.length, countBeforeCatch, '旧惯性不再推进');

  // 3. 按住并向反方向（向右）拖 60px，再继续拖 60px
  move(win, 260, 100);
  assert.equal(started(), 2, '开启第二段拖动');
  assert.equal(el.classList.has('is-panning'), true);
  assert.equal(calls.at(-1), -60 / 240);
  // 即使推帧也不会被旧 rAF 杀掉或干扰
  stepFrames(2);
  move(win, 320, 100);
  assert.equal(calls.at(-1), -120 / 240);
  assert.equal(ended(), 1, '仍在拖动中，不应被旧惯性提前 end');

  // 4. 慢放并松手（速度低，不再触发惯性）
  now += 300;
  move(win, 322, 100);
  up(win, 322);
  assert.equal(ended(), 2);
  assert.equal(el.classList.has('is-panning'), false);
});

test('惯性滑动期间点按刹停（不拖动）：冻在当前位置并吞掉点击', () => {
  now = 0; rafQueue.length = 0;
  const { el, win, calls, handle, started, ended } = bind();
  down(el, 340, 100);
  for (let i = 1; i <= 5; i++) { now += 16; move(win, 340 - i * 24, 100); }
  now += 16;
  up(win, 220);
  stepFrames(2);
  const frozenCount = calls.length;

  // 原地按下再松手：刹停惯性，不开新拖拽，并吞掉随后的 click
  down(el, 200, 100);
  assert.equal(ended(), 1);
  assert.equal(handle.isClickSuppressed(), true);
  up(win, 200);
  assert.equal(started(), 1);
  assert.equal(ended(), 1, '不重复调用 end');
  assert.equal(flushFrames(), 0, '松手后不会恢复旧惯性');
  assert.equal(calls.length, frozenCount);

  let propagated = true;
  el.emit('click', { stopImmediatePropagation: () => { propagated = false; } });
  assert.equal(propagated, false, '刹停产生的 click 必须被吞掉');

  // 下一轮静止点击正常放行
  down(el, 200, 100);
  up(win, 200);
  assert.equal(handle.isClickSuppressed(), false);
});

test('惯性滑动期间再次反向快甩：按新方向顺滑甩出', () => {
  now = 0; rafQueue.length = 0;
  const { el, win, calls, started, ended } = bind();
  down(el, 340, 100);
  for (let i = 1; i <= 5; i++) { now += 16; move(win, 340 - i * 24, 100); }
  now += 16;
  up(win, 220);
  stepFrames(2);

  // 抓住并快速往右甩
  down(el, 150, 100);
  for (let i = 1; i <= 5; i++) { now += 16; move(win, 150 + i * 24, 100); }
  const atRelease = calls.at(-1);
  now += 16;
  up(win, 270);
  assert.equal(started(), 2);
  assert.equal(ended(), 1, '新惯性尚在进行中');
  const frames = flushFrames();
  assert.ok(frames > 3, `反向甩动应有惯性帧，实际 ${frames}`);
  assert.ok(calls.at(-1) < atRelease, '往右甩应继续往负方向推进');
  assert.equal(ended(), 2);
});

test('惯性滑动期间横向滚轮与外部 stop() 均能立刻终止惯性', () => {
  now = 0; rafQueue.length = 0;
  const a = bind();
  down(a.el, 340, 100);
  for (let i = 1; i <= 5; i++) { now += 16; move(a.win, 340 - i * 24, 100); }
  now += 16;
  up(a.win, 220);
  stepFrames(2);
  a.el.emit('wheel', { deltaX: 40, deltaY: 0, deltaMode: 0, preventDefault: () => {} });
  assert.equal(a.ended(), 1, '横向滚轮立刻结束惯性');
  assert.equal(a.wheels.length, 1);
  assert.equal(flushFrames(), 0);

  const b = bind();
  down(b.el, 340, 100);
  for (let i = 1; i <= 5; i++) { now += 16; move(b.win, 340 - i * 24, 100); }
  now += 16;
  up(b.win, 220);
  stepFrames(2);
  b.handle.stop();
  assert.equal(b.ended(), 1, 'stop() 立刻结束惯性');
  assert.equal(flushFrames(), 0);
});
