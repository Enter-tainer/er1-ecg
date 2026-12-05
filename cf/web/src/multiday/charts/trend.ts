/**
 * 月视图趋势：日内 IQR 竖胶囊 + 样本量加权日中位点 + 7d 滚动中位 + 60d 参考带
 *           + 覆盖不足 12h 的半天琥珀柱（P0-2：防止半天低谷误导）。
 *
 * 三层语义（设计 §3.3）：日分布=这天怎样 · 7d 滚动中位=这周怎样 · 60d IQR 带=什么算正常。
 * 基线不足 30 个有效日时**不画 60d 带**，退用淡虚线标本月有效日中位。
 */
import { DAY_MS } from '../../charts/theme';
import type { MonthTrendDayPoint } from '../model';
import type { DistStat, MetricFamily } from '../queries';
import type { EcOption } from './common';
import { areaGradient, familyColor, hexToRgba, legendOpts, MD_COLORS, valueAxis } from './common';
import { emptyOption } from '../../charts/empty';

export interface MonthTrendInput {
  points: MonthTrendDayPoint[];
  lowCovPoints?: MonthTrendDayPoint[];
  roll: { t: number; v: number }[];
  /** 与 points 对齐的日内分布 */
  boxes?: (DistStat | null)[];
  t0: number;
  t1: number;
  label: string;
  unit: string;
  digits?: number;
  family: MetricFamily;
  band: { q1: number; q3: number; n: number } | null;
  monthMedian?: number | null;
  height?: number;
  focusT?: number | null;
}

type CoordApi = { coord: (v: [number, number]) => number[] };

function dotSizeOf(winN: number | null | undefined): number {
  if (winN == null || !Number.isFinite(winN)) return 6.5;
  if (winN >= 100) return 8;
  if (winN >= 30) return 6.5;
  return 5;
}

export function monthTrendOption(input: MonthTrendInput): EcOption {
  const lowPts = input.lowCovPoints ?? [];
  if (!input.points.length && !lowPts.length) {
    return emptyOption('本月没有该指标的可展示记录');
  }
  const height = input.height ?? 300;
  const color = familyColor(input.family);
  const nd = input.digits ?? 1;
  const boxes = input.boxes ?? [];

  const nums: number[] = [];
  for (const p of input.points) nums.push(p.v);
  for (const p of lowPts) nums.push(p.v);
  for (const b of boxes) {
    if (!b) continue;
    if (b.q1 != null && Number.isFinite(b.q1)) nums.push(b.q1);
    if (b.q3 != null && Number.isFinite(b.q3)) nums.push(b.q3);
  }
  if (input.band) nums.push(input.band.q1, input.band.q3);
  let lo = nums.length ? Math.min(...nums) : 0;
  let hi = nums.length ? Math.max(...nums) : 1;
  const pad = (hi - lo) * 0.14 || 1;
  lo -= pad;
  hi += pad;

  const pointByT = new Map<number, { pt: MonthTrendDayPoint; box: DistStat | null; low: boolean }>();
  input.points.forEach((pt, i) => pointByT.set(pt.t, { pt, box: boxes[i] ?? null, low: false }));
  lowPts.forEach((pt) => {
    if (!pointByT.has(pt.t)) pointByT.set(pt.t, { pt, box: null, low: true });
  });

  const iqrData = input.points.map((p, i) => {
    const b = boxes[i];
    return [p.t, b?.q1 ?? null, b?.q3 ?? null];
  });
  const hasIqr = iqrData.some((d) => d[1] != null && d[2] != null);

  const series: Record<string, unknown>[] = [];

  if (hasIqr) {
    series.push({
      name: '日内 IQR',
      type: 'custom',
      silent: true,
      z: 2,
      animation: false,
      tooltip: { show: false },
      data: iqrData,
      renderItem: (params: { dataIndex: number }, api: CoordApi): unknown => {
        const row = iqrData[params.dataIndex];
        if (!row || row[1] == null || row[2] == null) return null;
        const p1 = api.coord([row[0]!, row[1]]);
        const p3 = api.coord([row[0]!, row[2]]);
        const cx = p1[0] ?? 0;
        const top = Math.min(p1[1] ?? 0, p3[1] ?? 0);
        const bot = Math.max(p1[1] ?? 0, p3[1] ?? 0);
        return {
          type: 'rect',
          shape: { x: cx - 3.5, y: top, width: 7, height: Math.max(4, bot - top), r: 3.5 },
          style: { fill: hexToRgba(color, 0.18), stroke: hexToRgba(color, 0.38), lineWidth: 1 },
        };
      },
    });
  }

  const inBandPts = input.points.filter(
    (p) => input.band && p.v >= input.band.q1 && p.v <= input.band.q3,
  );
  const outBandPts = input.band
    ? input.points.filter((p) => !(p.v >= input.band!.q1 && p.v <= input.band!.q3))
    : [];

  series.push({
    name: '日中位',
    type: 'scatter',
    data: (input.band ? inBandPts : input.points).map((p) => ({
      value: [p.t, Number(p.v.toFixed(nd))],
      symbolSize: dotSizeOf(p.winN),
    })),
    itemStyle: { color: MD_COLORS.slate, borderColor: '#fff', borderWidth: 1.4 },
    z: 5,
    animation: false,
  });

  if (input.band && outBandPts.length) {
    series.push({
      name: '参考带外',
      type: 'scatter',
      data: outBandPts.map((p) => ({
        value: [p.t, Number(p.v.toFixed(nd))],
        symbolSize: dotSizeOf(p.winN) + 1.5,
      })),
      itemStyle: { color: MD_COLORS.amber, borderColor: '#fff', borderWidth: 1.4 },
      z: 5,
      animation: false,
    });
  }

  if (lowPts.length) {
    series.push({
      name: '覆盖不足 (<12h)',
      type: 'scatter',
      data: lowPts.map((p) => [p.t, Number(p.v.toFixed(nd))]),
      symbol: 'circle',
      symbolSize: 8,
      itemStyle: { color: '#FFFBEB', borderColor: MD_COLORS.amber, borderWidth: 2 },
      markArea: {
        silent: true,
        itemStyle: { color: 'rgba(217, 119, 6, 0.08)' },
        data: lowPts.map((p) => [{ xAxis: p.t - DAY_MS * 0.35 }, { xAxis: p.t + DAY_MS * 0.35 }]),
      },
      z: 6,
      animation: false,
    });
  }

  const rollSeries: Record<string, unknown> = {
    name: '7d 滚动中位',
    type: 'line',
    data: input.roll.map((p) => [p.t, Number(p.v.toFixed(nd))]),
    symbol: 'none',
    smooth: 0.28,
    lineStyle: { width: 2.6, color },
    itemStyle: { color },
    areaStyle: { color: areaGradient(color, 0.14, 0.01) },
    z: 4,
    animation: false,
  };

  if (input.band) {
    rollSeries['markArea'] = {
      silent: true,
      itemStyle: {
        color: hexToRgba(MD_COLORS.slate, 0.06),
        borderColor: hexToRgba(MD_COLORS.slate, 0.22),
        borderWidth: 1,
        borderType: [4, 4],
      },
      label: {
        show: true,
        position: 'insideTopRight',
        formatter: `60d 参考带 ${input.band.q1.toFixed(nd)}–${input.band.q3.toFixed(nd)} ${input.unit}（n=${input.band.n}）`,
        fontSize: 10,
        color: '#64748B',
      },
      data: [[{ xAxis: 'min', yAxis: input.band.q1 }, { xAxis: 'max', yAxis: input.band.q3 }]],
    };
  } else if (input.monthMedian != null && Number.isFinite(input.monthMedian)) {
    rollSeries['markLine'] = {
      silent: true,
      symbol: 'none',
      lineStyle: { color: hexToRgba(color, 0.38), type: 'dashed', width: 1 },
      label: {
        show: true,
        position: 'insideEndTop',
        formatter: `本月中位 ${input.monthMedian.toFixed(nd)}${input.unit ? ' ' + input.unit : ''}`,
        fontSize: 10,
        color: '#64748B',
      },
      data: [{ yAxis: input.monthMedian }],
    };
  }

  if (input.focusT != null) {
    const existing = (rollSeries['markLine'] as { data?: unknown[] } | undefined)?.data ?? [];
    rollSeries['markLine'] = {
      silent: true,
      symbol: 'none',
      lineStyle: { color: hexToRgba(color, 0.35), width: 1.2, type: [3, 4] },
      label: { show: false },
      data: [...existing, { xAxis: input.focusT }],
    };
  }
  series.push(rollSeries);

  const legendData = ['日中位', '7d 滚动中位'];
  if (hasIqr) legendData.push('日内 IQR');
  if (lowPts.length) legendData.push('覆盖不足 (<12h)');
  if (input.band && outBandPts.length) legendData.push('参考带外');

  return {
    ...baseHeightOption(height),
    legend: {
      ...legendOpts(),
      data: legendData,
    },
    tooltip: {
      trigger: 'axis',
      confine: true,
      backgroundColor: 'rgba(255,255,255,0.98)',
      borderColor: '#E2E8F0',
      borderWidth: 1,
      padding: [10, 12],
      textStyle: { color: '#0F172A', fontSize: 12 },
      extraCssText: 'box-shadow:0 10px 28px rgba(15,23,42,.10);border-radius:10px;',
      axisPointer: { type: 'line', lineStyle: { color: '#CBD5E1', type: 'dashed' } },
      formatter: (params: unknown): string => {
        const arr = (Array.isArray(params) ? params : [params]) as { value?: unknown }[];
        const firstVal = arr[0]?.value;
        const ts = Array.isArray(firstVal) ? Number(firstVal[0]) : NaN;
        if (!Number.isFinite(ts)) return '';
        const info = pointByT.get(ts);
        if (!info) return '';
        const { pt, box, low } = info;
        const unit = input.unit ? ` ${input.unit}` : '';
        const lines = [
          `<b>${pt.day}</b>${pt.covH != null ? ` · 覆盖 ${pt.covH.toFixed(1)} h` : ''}`,
          `${low ? '<span style="color:#D97706">⚠ 覆盖 &lt;12h，未进滚动中位</span><br/>' : ''}日中位  <b>${pt.v.toFixed(nd)}</b>${unit}`,
        ];
        if (box && box.n > 0 && box.q1 != null && box.q3 != null) {
          lines.push(`日内 IQR  ${box.q1.toFixed(nd)}–${box.q3.toFixed(nd)}${unit}（n=${box.n} 窗）`);
        } else if (pt.winN != null) {
          lines.push(`过门窗  n=${pt.winN}`);
        }
        return lines.join('<br/>');
      },
    },
    xAxis: {
      type: 'time',
      min: input.t0,
      max: input.t1,
      axisLabel: { formatter: '{MM}-{dd}', fontSize: 10, color: '#64748B', margin: 10, hideOverlap: true },
      splitLine: { show: false },
      axisLine: { lineStyle: { color: '#E2E8F0' } },
      axisTick: { show: false },
    },
    yAxis: { ...valueAxis(input.unit), min: lo, max: hi },
    series,
  };
}

function baseHeightOption(height: number): Record<string, unknown> {
  return {
    animation: false,
    textStyle: { fontFamily: 'inherit' },
    grid: { top: 38, left: 50, right: 24, bottom: 32, height: Math.max(100, height - 70) },
  };
}
