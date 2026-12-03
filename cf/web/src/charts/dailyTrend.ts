/**
 * 每日趋势 —— `nk2/pipeline/dashboard_st.py:703` `ech_daily_trend()` 的移植。
 *
 * 一句话记住这张图的三层语义（设计文档 §3.3 要求写在图注里）：
 *   **日点**告诉你昨天怎样（噪声）· **滚动中位**告诉你这周怎样（信号）·
 *   **周中位**（365 d 视图）告诉你这个季度怎样（更慢的信号）。
 *
 * 只画有效日（`valid` = 当日覆盖 ≥ 12 h）；缺日留空，绝不跨缺口连线。
 */
import { BASE_SHORT, EC_COL, SH_OFFSET_MS } from './theme';
import type { EcOption } from './theme';
import { ecAxis } from './hrvTimeline';
import { median, rollingMedian } from './derive';
import type { DailyRow } from './types';
import { emptyOption } from './empty';

/** 可画的日级指标（都来自 `data/metrics/daily`） */
export type DailyMetric =
  | 'rest_rmssd'
  | 'rest_hr'
  | 'rest_sdnn'
  | 'night_hr_clock'
  | 'dfa_a1'
  | 'rmssd'
  | 'sdnn'
  | 'mean_hr';

export interface DailyTrendInput {
  /** 窗口内全部日行（含无效日，函数内部会过滤） */
  daily: DailyRow[];
  metric: DailyMetric;
  /** 窗口首日 0 点（epoch ms） */
  t0: number;
  /** 窗口末日 23:59（epoch ms） */
  t1: number;
  /** 365 d 视图折成 ISO 周中位 */
  weekly?: boolean;
  /** Keep the requested calendar range visible in the dedicated long-range view. */
  fullRange?: boolean;
}

const META: Record<DailyMetric, { axis: string; unit: string; color: string; digits: number }> = {
  rest_rmssd: { axis: '静息 RMSSD (ms)', unit: 'ms', color: EC_COL.rmssd, digits: 1 },
  rest_hr: { axis: '静息 HR (bpm)', unit: 'bpm', color: EC_COL.hr, digits: 1 },
  rest_sdnn: { axis: '静息 SDNN (ms)', unit: 'ms', color: EC_COL.sdnn, digits: 1 },
  night_hr_clock: { axis: '夜间 HR (bpm)', unit: 'bpm', color: EC_COL.hr, digits: 1 },
  dfa_a1: { axis: 'DFA α1', unit: '', color: EC_COL.dfa, digits: 2 },
  rmssd: { axis: 'RMSSD (ms)', unit: 'ms', color: EC_COL.rmssd, digits: 1 },
  sdnn: { axis: 'SDNN (ms)', unit: 'ms', color: EC_COL.sdnn, digits: 1 },
  mean_hr: { axis: 'HR (bpm)', unit: 'bpm', color: EC_COL.hr, digits: 1 },
};

function dayOf(t: number): string {
  return new Date(t + SH_OFFSET_MS).toISOString().slice(0, 10);
}

/** ISO 周（周一起）的一周标识，用来把日点折成周中位 */
function weekKey(t: number): string {
  const local = new Date(t + SH_OFFSET_MS);
  const dow = (local.getUTCDay() + 6) % 7; // 周一=0
  return dayOf(t - dow * 86_400_000);
}

function rgba(hex: string, alpha: number): string {
  const h = hex.replace('#', '');
  const r = parseInt(h.slice(0, 2), 16);
  const g = parseInt(h.slice(2, 4), 16);
  const b = parseInt(h.slice(4, 6), 16);
  return `rgba(${r}, ${g}, ${b}, ${alpha})`;
}

export function chartDailyTrend(input: DailyTrendInput): EcOption {
  const { metric } = input;
  const meta = META[metric];
  const dayMs = 86_400_000;
  const accent = meta.color;
  const nd = meta.digits;
  const rows = input.daily
    .filter((d) => d.t >= input.t0 && d.t <= input.t1)
    .filter((d) => d.valid)
    .filter((d) => {
      const v = d[metric];
      return v != null && Number.isFinite(Number(v));
    })
    .map((d) => ({ t: d.t, v: Number(d[metric]), covH: d.coverage_h }));
  if (!rows.length) return emptyOption('窗口内没有有效日（有效日 = 覆盖 ≥ 12 h）');

  const covByT = new Map(rows.map((r) => [r.t, r.covH]));
  const series: Record<string, unknown>[] = [];
  if (input.weekly) {
    // 365 d：日点当极淡背景，周中位当信号
    series.push({
      name: '日值',
      type: 'scatter',
      xAxisIndex: 0,
      yAxisIndex: 0,
      data: rows.map((r) => [r.t, roundN(r.v, nd)]),
      symbolSize: 5,
      itemStyle: { color: '#94A3B8', opacity: 0.42 },
      animation: false,
    });
    const buckets = new Map<string, number[]>();
    for (const r of rows) {
      const k = weekKey(r.t);
      const arr = buckets.get(k);
      if (arr) arr.push(r.v);
      else buckets.set(k, [r.v]);
    }
    const weeklyPts: [number, number | null][] = [];
    const firstWeek = Date.parse(weekKey(rows[0]!.t) + 'T00:00:00+08:00');
    const lastT = rows[rows.length - 1]!.t;
    for (let t = firstWeek; t <= lastT; t += 7 * dayMs) {
      const vals = buckets.get(dayOf(t));
      const v = vals ? median(vals) : null;
      weeklyPts.push([Math.max(t, input.t0), v == null ? null : roundN(v, nd)]);
    }
    series.push({
      name: '周中位',
      type: 'line',
      xAxisIndex: 0,
      yAxisIndex: 0,
      data: weeklyPts,
      symbol: 'circle',
      symbolSize: 7,
      smooth: 0.25,
      connectNulls: false,
      lineStyle: { width: 2.6, color: accent },
      itemStyle: { color: accent, borderColor: '#fff', borderWidth: 1.5 },
      areaStyle: {
        color: {
          type: 'linear',
          x: 0,
          y: 0,
          x2: 0,
          y2: 1,
          colorStops: [
            { offset: 0, color: rgba(accent, 0.16) },
            { offset: 1, color: rgba(accent, 0.01) },
          ],
        },
      },
      animation: false,
    });
  } else {
    series.push({
      name: '日值',
      type: 'scatter',
      xAxisIndex: 0,
      yAxisIndex: 0,
      data: rows.map((r) => [r.t, roundN(r.v, nd)]),
      symbolSize: 7,
      itemStyle: { color: '#64748B', borderColor: '#FFFFFF', borderWidth: 1.4, opacity: 0.85 },
      z: 3,
      animation: false,
    });
    // 7 日滚动中位（min_periods=3）：日点是噪声，这条线才是「这周怎样」
    const roll = rollingMedian(
      rows.map((r) => r.v),
      BASE_SHORT,
      3,
    );
    const pts: [number, number | null][] = [];
    rows.forEach((r, i) => {
      if (i > 0 && r.t - rows[i - 1]!.t > dayMs) pts.push([rows[i - 1]!.t + dayMs, null]);
      const v = roll[i];
      pts.push([r.t, v == null ? null : roundN(v, nd)]);
    });
    if (pts.some((p) => p[1] != null)) {
      series.push({
        name: '滚动中位',
        type: 'line',
        xAxisIndex: 0,
        yAxisIndex: 0,
        data: pts,
        symbol: 'none',
        smooth: 0.25,
        connectNulls: false,
        lineStyle: { width: 2.6, color: accent },
        itemStyle: { color: accent },
        areaStyle: {
          color: {
            type: 'linear',
            x: 0,
            y: 0,
            x2: 0,
            y2: 1,
            colorStops: [
              { offset: 0, color: rgba(accent, 0.16) },
              { offset: 1, color: rgba(accent, 0.01) },
            ],
          },
        },
        z: 4,
        animation: false,
      });
    }
  }

  // 窗口两端按「实际有数据的范围」截断；即使在长期视图下，如果真实跨度占请求窗口不足 55%，
  // 也收紧到真实起止附近，避免左边大面积空白、所有点挤在最右侧 20%。
  const half = 43_200_000;
  const firstT = rows[0]!.t;
  const lastT = rows[rows.length - 1]!.t;
  const span = lastT - firstT;
  const reqSpan = input.t1 - input.t0;
  const sparseFull = Boolean(input.fullRange) && reqSpan > 0 && span < reqSpan * 0.55;
  const xMin = sparseFull
    ? Math.max(input.t0, firstT - 2 * dayMs)
    : input.fullRange
      ? input.t0
      : Math.max(input.t0, firstT - half);
  const xMax = sparseFull
    ? Math.min(input.t1, lastT + 2 * dayMs)
    : input.fullRange
      ? input.t1
      : Math.min(input.t1, lastT + half);

  return {
    animation: false,
    grid: [{ top: 40, bottom: 38, left: 64, right: 24 }],
    xAxis: [
      {
        type: 'time',
        gridIndex: 0,
        min: xMin,
        max: xMax,
        minInterval: dayMs,
        axisLabel: {
          formatter: (t: number) => dayOf(t).slice(5),
          fontSize: 11,
          hideOverlap: true,
          color: '#64748B',
        },
        axisLine: { lineStyle: { color: '#E2E8F0' } },
        axisTick: { show: false },
        splitLine: { show: false },
      },
    ],
    yAxis: [ecAxis('value', meta.axis)],
    legend: {
      top: 0,
      left: 'center',
      itemWidth: 14,
      itemHeight: 8,
      itemGap: 14,
      textStyle: { fontSize: 11, color: '#334155' },
    },
    tooltip: {
      trigger: 'axis',
      confine: true,
      backgroundColor: 'rgba(255,255,255,0.98)',
      borderColor: '#E2E8F0',
      borderWidth: 1,
      padding: [8, 12],
      textStyle: { color: '#0F172A', fontSize: 12 },
      extraCssText: 'box-shadow:0 10px 28px rgba(15,23,42,.10);border-radius:10px;',
      axisPointer: { type: 'line', lineStyle: { color: '#CBD5E1', type: 'dashed' } },
      formatter: (raw: unknown): string => {
        const list = (Array.isArray(raw) ? raw : [raw]) as { seriesName?: string; value?: unknown; marker?: string }[];
        if (!list.length) return '';
        const firstVal = list[0]?.value;
        const ts = Array.isArray(firstVal) ? Number(firstVal[0]) : NaN;
        if (!Number.isFinite(ts)) return '';
        const cov = covByT.get(ts);
        const unit = meta.unit ? ` ${meta.unit}` : '';
        const lines = [`<b>${dayOf(ts)}</b>${cov != null ? ` · 覆盖 ${cov.toFixed(1)} h` : ''}`];
        for (const p of list) {
          const val = Array.isArray(p.value) ? Number(p.value[1]) : NaN;
          if (!Number.isFinite(val)) continue;
          lines.push(`${p.marker ?? ''}${p.seriesName ?? ''}  <b>${val.toFixed(nd)}</b>${unit}`);
        }
        return lines.join('<br/>');
      },
    },
    dataZoom: [{ type: 'inside', xAxisIndex: [0], filterMode: 'none' }],
    series,
  };
}

function roundN(v: number, nd: number): number {
  const k = 10 ** nd;
  return Math.round(v * k) / k;
}
