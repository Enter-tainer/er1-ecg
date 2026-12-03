import { DAY_MS } from '../charts/theme';

export type TimeWindow = { startValue: number; endValue: number };
export const MIN_DAY_SPAN = 30_000;

export function clampWindow(w: TimeWindow, bounds: TimeWindow): TimeWindow {
  const capacity = bounds.endValue - bounds.startValue;
  const span = Math.min(capacity, Math.max(MIN_DAY_SPAN, Math.min(DAY_MS, w.endValue - w.startValue)));
  const startValue = Math.round(Math.max(bounds.startValue, Math.min(w.startValue, bounds.endValue - span)));
  return { startValue, endValue: Math.round(startValue + span) };
}

/** Local slider extent; keep it usable even when the catalog spans years. */
export function axisWindow(w: TimeWindow, bounds: TimeWindow): TimeWindow {
  const pad = Math.max(3_600_000, w.endValue - w.startValue);
  return { startValue: Math.max(bounds.startValue, w.startValue - pad), endValue: Math.min(bounds.endValue, w.endValue + pad) };
}

export function containsWindow(outer: TimeWindow, inner: TimeWindow): boolean {
  return inner.startValue >= outer.startValue && inner.endValue <= outer.endValue;
}

/** Reuse both loaded and pending chunks. Failed reads are never cached. */
export function boundedCache<T>(maxEntries: number) {
  const entries = new Map<string, Promise<T>>();
  return (key: string, load: () => Promise<T>): Promise<T> => {
    const cached = entries.get(key);
    entries.delete(key);
    const job = cached ?? Promise.resolve().then(load).catch((e: unknown) => {
      if (entries.get(key) === job) entries.delete(key);
      throw e;
    });
    entries.set(key, job);
    if (entries.size > maxEntries) entries.delete(entries.keys().next().value!);
    return job;
  };
}
