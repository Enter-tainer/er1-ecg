/**
 * HRV 时间线 —— `nk2/pipeline/dashboard_st.py:628` `ech_hrv_timeline()` 的移植。
 *
 * 过静息门的窗画实线，没过门的画**空心灰圈**（不是丢弃）：不过门不等于没测到，
 * 只是不能拿来解释。这条在 Python 版的设计文档里是硬规则（§6.3）。
 */
import { EC_COL, HRV_GAP_MIN } from './theme';
import type { EcOption } from './theme';
import { markAreas, pairs, perfOpts, withGate } from './derive';
import type { HrvRow, Span } from './types';
import { emptyOption } from './empty';

export interface HrvTimelineInput {
  t0: number;
  t1: number;
  hrv: HrvRow[];
  gate: number;
  minNn: number;
  metric: 'rmssd' | 'sdnn' | 'dfa_a1';
  height?: number;
  bouts?: Span[];
}

export function chartHrvTimeline(input: HrvTimelineInput): EcOption {
  const { t0, t1, metric } = input;
  const height = input.height ?? 240;
  const raw = input.hrv.filter((r) => r.t >= t0 && r.t < t1);
  if (!raw.length) return emptyOption('这一夜没有可用窗口');
  const rows = withGate(raw, input.gate, input.minNn).filter((r) => r[metric] != null);
  if (!rows.length) return emptyOption('这一夜没有过门窗口');

  const nd = metric === 'dfa_a1' ? 3 : 1;
  const g = rows.filter((r) => r.gate);
  const u = rows.filter((r) => !r.gate);
  const series: Record<string, unknown>[] = [];

  if (g.length) {
    const data = pairs(g, (r) => r.t, (r) => r[metric], HRV_GAP_MIN);
    const ser: Record<string, unknown> = {
      name: metric.toUpperCase(),
      type: 'line',
      xAxisIndex: 0,
      yAxisIndex: 0,
      data,
      itemStyle: { color: EC_COL.rmssd },
      lineStyle: { width: 2, color: EC_COL.rmssd },
      areaStyle: {
        color: {
          type: 'linear',
          x: 0,
          y: 0,
          x2: 0,
          y2: 1,
          colorStops: [
            { offset: 0, color: 'rgba(13, 148, 136, 0.16)' },
            { offset: 1, color: 'rgba(13, 148, 136, 0.01)' },
          ],
        },
      },
      animation: false,
      ...perfOpts(data),
    };
    if (metric === 'dfa_a1') {
      ser['markLine'] = {
        silent: true,
        symbol: 'none',
        lineStyle: { color: EC_COL.mute, type: 'dashed', width: 1 },
        label: { show: false },
        data: [{ yAxis: 1.0 }],
      };
    }
    series.push(ser);
  }
  if (u.length) {
    series.push({
      name: '未过门',
      type: 'scatter',
      xAxisIndex: 0,
      yAxisIndex: 0,
      data: u.map((r) => [r.t, roundN(r[metric], nd)]),
      symbol: 'circle',
      symbolSize: 4,
      itemStyle: {
        color: 'transparent',
        borderColor: EC_COL.mute,
        borderWidth: 1,
        opacity: 0.7,
      },
      animation: false,
    });
  }
  const boutSpans = (input.bouts ?? [])
    .filter((b) => b.t1 > t0 && b.t0 < t1)
    .map((b) => ({ t0: Math.max(b.t0, t0), t1: Math.min(b.t1, t1) }));
  if (boutSpans.length) {
    series.push({
      name: '_bout',
      type: 'line',
      xAxisIndex: 0,
      yAxisIndex: 0,
      data: [],
      silent: true,
      animation: false,
      markArea: markAreas(boutSpans, EC_COL.act, 0.18),
    });
  }

  return {
    animation: false,
    grid: [{ top: 14, height: Math.max(60, height - 54), left: 66, right: 18 }],
    xAxis: [
      {
        type: 'time',
        gridIndex: 0,
        min: t0,
        max: t1,
        boundaryGap: false,
        axisLine: { lineStyle: { color: '#E2E8F0' } },
        axisTick: { show: false },
        axisLabel: { formatter: '{HH}:{mm}', fontSize: 10, color: '#64748B' },
        splitLine: { lineStyle: { color: '#F1F5F9', type: [3, 4] } },
      },
    ],
    yAxis: [ecAxis('value', metric === 'dfa_a1' ? 'DFA α1' : 'ms')],
    tooltip: {
      trigger: 'axis',
      confine: true,
      backgroundColor: 'rgba(255,255,255,0.98)',
      borderColor: '#E2E8F0',
      borderWidth: 1,
      padding: [8, 12],
      textStyle: { color: '#0F172A', fontSize: 12 },
      extraCssText: 'box-shadow:0 10px 28px rgba(15,23,42,.10);border-radius:10px;',
    },
    dataZoom: [{ type: 'inside', xAxisIndex: [0], filterMode: 'none', minValueSpan: 10 * 60 * 1000 }],
    series,
  };
}

/** dashboard_st.py `_ec_axis`（第 619 行） */
export function ecAxis(kind: string, name: string, grid = 0, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    gridIndex: grid,
    type: kind,
    name,
    nameLocation: 'middle',
    nameGap: 44,
    nameRotate: 90,
    nameTextStyle: { fontSize: 10, color: '#64748B' },
    axisLabel: { fontSize: 10, color: '#64748B' },
    axisLine: { show: false },
    axisTick: { show: false },
    scale: true,
    splitLine: { lineStyle: { color: '#F1F5F9', type: [3, 4] } },
    ...extra,
  };
}

function roundN(v: number | null, nd: number): number | null {
  if (v == null || !Number.isFinite(v)) return null;
  const k = 10 ** nd;
  return Math.round(v * k) / k;
}
