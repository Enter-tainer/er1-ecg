type PanOptions = {
  /** Absolute pan from gesture start as a fraction of one visible chart width. */
  drag: (fraction: number) => void;
  start: () => void;
  end: () => void;
  wheel: (fraction: number) => void;
  activeAt: (x: number, y: number) => boolean;
  plotWidth: () => number;
  /**
   * 惯性滑动是否已顶到时间轴边界（`direction`：+1 往后、-1 往前）。
   * 顶到就立刻收手，免得"已经在最新一天还在空转"。
   */
  atEdge?: (direction: number) => boolean;
};

/** 超过这个位移才认定用户在拖动（而不是点一下）。 */
const LOCK_PX = 6;
/** 速度取样窗口：只看最后这段时间的手指位置，否则"慢慢拖完再松手"会被误判成甩动。 */
const VELOCITY_WINDOW_MS = 120;
/** 松手时低于这个速度不算甩动（px/ms）。 */
const FLING_MIN_V = 0.15;
/** 甩动速度上限，挡住个别设备报出来的离谱瞬时速度（px/ms）。 */
const FLING_MAX_V = 3;
/** 惯性衰减时间常数：位移剩余量 ≈ v × τ，320 ms 大约再滑一小屏。 */
const FLING_TAU_MS = 320;
/** 低于这个速度就停下（px/ms）。 */
const FLING_STOP_V = 0.015;

export type PanHandle = {
  /** Cancel any active gesture or inertia fling cleanly. */
  stop: () => void;
  /** True when a recent drag or fling-brake should suppress a synthetic chart click. */
  isClickSuppressed: () => boolean;
};

/**
 * 单指横向拖动 / 甩动，与 ECharts 自己的滚轮缩放、`dataZoom` 滑块互不干扰。
 *
 * ## 为什么手势的结束**只认 pointerup / pointercancel**
 *
 * 手机上浏览器会在拖拽途中回收 pointer capture（Chrome 在 `touch-action: pan-y`
 * 的容器上开始接管纵向滚动时就会这样），于是 `lostpointercapture` 会**早于**
 * 手指离开地触发。早先把它也当成手势结束，结果是：每次滑动只吃了第一帧的位移
 * （实测一次 166 px 的滑动只让时间轴动了 2 分钟，得反复拖十几次），
 * 也就是 #102「一次只能滑一点点」。
 *
 * 现在改成：
 *   - 指针事件挂在 `window` 上（捕获阶段），capture 丢不丢都不影响继续跟手；
 *   - `lostpointercapture` 只在**没有在拖动**时用来清掉候选指针；
 *   - 松手时按最后 120 ms 的速度接一段惯性滑动；
 *   - 惯性期再次按下会立刻刹停旧惯性并开启新的跟手拖拽，绝不让旧 rAF 杀掉新手势。
 */
export function bindDayPan(el: HTMLElement, options: PanOptions): PanHandle {
  /** 还没锁定方向、或者刚按下时的候选指针 */
  let pointer: {
    id: number;
    startX: number;
    startY: number;
    dragging: boolean;
    caughtFling: boolean;
    pointerType: string;
  } | null = null;
  /** 已经生效的拖动会话（甩动期间继续存在） */
  let pan: { width: number; travel: number } | null = null;
  let samples: { t: number; x: number }[] = [];
  let raf = 0;
  let flingSeq = 0;
  let suppressClick = false;
  let suppressUntil = 0;

  // 纵向交给浏览器滚动，横向由我们接管
  el.style.touchAction = 'pan-y';

  const plotWidth = () => Math.max(1, options.plotWidth());

  const apply = () => {
    if (pan) options.drag(pan.travel / pan.width);
  };

  const stopFling = () => {
    ++flingSeq;
    if (raf) cancelAnimationFrame(raf);
    raf = 0;
  };

  const endPan = () => {
    stopFling();
    if (!pan) return;
    pan = null;
    options.end();
  };

  const detachWindow = () => {
    window.removeEventListener('pointermove', onMove, true);
    window.removeEventListener('pointerup', onUp, true);
    window.removeEventListener('pointercancel', onUp, true);
  };

  const sampleVelocity = (): number => {
    const now = performance.now();
    samples = samples.filter((s) => now - s.t <= VELOCITY_WINDOW_MS);
    if (samples.length < 2) return 0;
    const first = samples[0]!;
    const last = samples[samples.length - 1]!;
    const dt = last.t - first.t;
    if (dt <= 0) return 0;
    // 手指往左 = 时间往后，所以 travel 方向与 x 相反
    const v = -(last.x - first.x) / dt;
    return Math.max(-FLING_MAX_V, Math.min(FLING_MAX_V, v));
  };

  /** 松手后的惯性：继续往同一方向喂更大的 fraction，撞到边界就停。 */
  const startFling = (v0: number) => {
    stopFling();
    const mySeq = flingSeq;
    let v = v0;
    let last = performance.now();
    const step = (now: number) => {
      raf = 0;
      if (mySeq !== flingSeq || !pan) return;
      const dt = Math.min(64, Math.max(0, now - last));
      last = now;
      v *= Math.exp(-dt / FLING_TAU_MS);
      if (Math.abs(v) < FLING_STOP_V) return endPan();
      if (options.atEdge?.(Math.sign(v))) return endPan();
      pan.travel += v * dt;
      apply();
      if (mySeq !== flingSeq || !pan) return;
      raf = requestAnimationFrame(step);
    };
    raf = requestAnimationFrame(step);
  };

  function onMove(ev: PointerEvent): void {
    if (!pointer || ev.pointerId !== pointer.id) return;
    const dx = ev.clientX - pointer.startX;
    const dy = ev.clientY - pointer.startY;

    if (!pointer.dragging) {
      // 先竖着走就说明用户在滚页面，让浏览器接手
      if (Math.abs(dy) > LOCK_PX && Math.abs(dy) > Math.abs(dx)) {
        pointer = null;
        detachWindow();
        return;
      }
      const lockPx = pointer.caughtFling && pointer.pointerType === 'mouse' ? 2 : LOCK_PX;
      if (Math.abs(dx) < lockPx) return;
      stopFling();
      pointer.dragging = true;
      suppressClick = true;
      suppressUntil = performance.now() + 400;
      el.classList?.add('is-panning');
      // 别让浏览器把这次手势解释成文字选择/拖拽
      try { el.setPointerCapture(ev.pointerId); } catch { /* capture 丢了也不影响 */ }
      samples = [{ t: performance.now(), x: ev.clientX }];
      pan = { width: plotWidth(), travel: 0 };
      options.start();
    }

    if (!pan) return;
    pan.travel = -dx;
    samples.push({ t: performance.now(), x: ev.clientX });
    if (samples.length > 64) samples.splice(0, samples.length - 64);
    apply();
  }

  function onUp(ev: PointerEvent): void {
    if (!pointer || ev.pointerId !== pointer.id) return;
    const dragging = pointer.dragging;
    pointer = null;
    detachWindow();
    el.classList?.remove('is-panning');
    if (!dragging) {
      endPan();
      return;
    }
    suppressUntil = performance.now() + 400;
    // pointercancel 时手指是被系统抢走的，不要甩动
    if (ev.type === 'pointerup') {
      const v = sampleVelocity();
      if (Math.abs(v) >= FLING_MIN_V) {
        startFling(v);
        return;
      }
    }
    endPan();
  }

  el.addEventListener('pointerdown', (ev) => {
    if (!ev.isPrimary) {
      // 第二根手指 = 捏合缩放，交给 ECharts，结束当前拖动
      pointer = null;
      detachWindow();
      el.classList?.remove('is-panning');
      endPan();
      return;
    }
    const r = el.getBoundingClientRect();
    if (ev.button !== 0 || !options.activeAt(ev.clientX - r.left, ev.clientY - r.top)) return;
    detachWindow();
    const wasFlinging = raf !== 0;
    if (wasFlinging || pan) {
      stopFling();
      endPan();
    }
    suppressClick = wasFlinging;
    suppressUntil = wasFlinging ? performance.now() + 400 : 0;
    pointer = {
      id: ev.pointerId,
      startX: ev.clientX,
      startY: ev.clientY,
      dragging: false,
      caughtFling: wasFlinging,
      pointerType: ev.pointerType ?? 'mouse',
    };
    samples = [];
    window.addEventListener('pointermove', onMove, true);
    window.addEventListener('pointerup', onUp, true);
    window.addEventListener('pointercancel', onUp, true);
  });

  // 手指还按着时浏览器可能回收 capture（见上方注释），这时**不能**当成松手
  el.addEventListener('lostpointercapture', (ev) => {
    if (pointer && pointer.id === ev.pointerId && !pointer.dragging) pointer = null;
  });
  el.addEventListener('pointerleave', (ev) => {
    if (pointer?.id === ev.pointerId && !pointer.dragging) {
      pointer = null;
      detachWindow();
    }
  });
  el.addEventListener('click', (ev) => {
    if (!suppressClick) return;
    ev.stopImmediatePropagation();
    suppressClick = false;
  }, true);

  el.addEventListener('wheel', (ev) => {
    const r = el.getBoundingClientRect();
    if (ev.ctrlKey || ev.metaKey || !options.activeAt(ev.clientX - r.left, ev.clientY - r.top)) return;
    const delta = ev.shiftKey ? ev.deltaX || ev.deltaY : ev.deltaX;
    if (!delta || (!ev.shiftKey && Math.abs(delta) <= Math.abs(ev.deltaY))) return;
    // ZRender normalizes deltaX as zoom, so intercept the horizontal event first.
    ev.preventDefault();
    ev.stopImmediatePropagation();
    if (raf !== 0 || pan) endPan();
    const width = Math.max(1, options.plotWidth());
    const unit = ev.deltaMode === 1 ? 16 : ev.deltaMode === 2 ? width : 1;
    options.wheel(delta * unit / width);
  }, { capture: true, passive: false });

  return {
    stop: () => {
      pointer = null;
      detachWindow();
      el.classList?.remove('is-panning');
      endPan();
    },
    isClickSuppressed: () => suppressClick || performance.now() < suppressUntil,
  };
}
