/**
 * 周视图主图：7 日（周一..周日）交互式走势。
 *
 * 支持两种形态：
 *   - `overview`：静息 HR + 静息 RMSSD 同步双联图（共用周一..周日轴）；
 *   - 单指标：聚焦某一个核心指标（本周中位线 + 日内 IQR 胶囊 + 上周虚线对比 + 个人参照带）。
 *
 * 硬规则：
 *   - 只连接有效日（覆盖 ≥12 h），缺口断开；
 *   - 覆盖 <12 h 但有数据/过门窗的半天，用空心琥珀点标在原位（不连线、不进中位），防止半天伪装成低谷。
 */
import { workoutLabel } from '../../charts/workout';
import type { WeekModel } from '../model';
import type { CompareRefBand } from '../model';
import type { DistStat, MetricKey } from '../queries';
import { DOW_CN, METRICS } from '../queries';
import type { EcOption } from './common';
import { areaGradient, categoryAxis, familyColor, hexToRgba, valueAxis } from './common';
import { emptyOption } from '../../charts/empty';

type CoordApi = { coord: (v: [number, number]) => number[]; style?: (o: Record<string, unknown>) => unknown };

function fmtSleepMin(min: number | null | undefined): string {
  if (min == null || !Number.isFinite(min) || min <= 0) return '';
  const total = Math.round(min);
  const h = Math.floor(total / 60);
  const m = total % 60;
  return h ? `${h}h${String(m).padStart(2, '0')}m` : `${m}m`;
}

function partialVal(m: WeekModel, key: MetricKey, idx: number): number | null {
  const day = m.days[idx];
  if (!day || !day.wearing || day.valid) return null;
  const def = METRICS[key];
  const raw = def.value(day);
  if (raw != null && Number.isFinite(raw)) return raw;
  const distMed = m.rawDist[key]?.[idx]?.median;
  return distMed != null && Number.isFinite(distMed) ? distMed : null;
}

function computeDomain(
  vals: (number | null)[],
  partials: (number | null)[],
  dists: (DistStat | null)[],
  prevVals: (number | null)[],
  ref: CompareRefBand,
  digits: number,
): [number, number] {
  const nums: number[] = [];
  for (const v of vals) if (v != null && Number.isFinite(v)) nums.push(v);
  for (const v of partials) if (v != null && Number.isFinite(v)) nums.push(v);
  for (const v of prevVals) if (v != null && Number.isFinite(v)) nums.push(v);
  for (const d of dists) {
    if (!d) continue;
    if (d.q1 != null && Number.isFinite(d.q1)) nums.push(d.q1);
    if (d.q3 != null && Number.isFinite(d.q3)) nums.push(d.q3);
  }
  if (ref.ok && ref.q1 != null && ref.q3 != null) {
    nums.push(ref.q1, ref.q3);
  }
  if (!nums.length) return [0, 1];
  const min = Math.min(...nums);
  const max = Math.max(...nums);
  const step = 10 ** -digits;
  const pad = Math.max((max - min) * 0.14, 2 * step);
  const lo = Math.floor((min - pad) / step) * step;
  const hi = Math.ceil((max + pad) / step) * step;
  return hi > lo ? [lo, hi] : [lo, lo + 1];
}

function buildIqrSeries(
  name: string,
  dists: (DistStat | null)[],
  axisIndex: number,
  color: string,
): Record<string, unknown> {
  const data = dists.map((d, i) => [i, d?.q1 ?? null, d?.q3 ?? null]);
  return {
    name,
    type: 'custom',
    xAxisIndex: axisIndex,
    yAxisIndex: axisIndex,
    silent: true,
    z: 2,
    animation: false,
    tooltip: { show: false },
    data,
    renderItem: (params: { dataIndex: number }, api: CoordApi): unknown => {
      const d = dists[params.dataIndex];
      if (!d || d.q1 == null || d.q3 == null) return null;
      const p1 = api.coord([params.dataIndex, d.q1]);
      const p3 = api.coord([params.dataIndex, d.q3]);
      const x = p1[0] ?? 0;
      const top = Math.min(p1[1] ?? 0, p3[1] ?? 0);
      const bot = Math.max(p1[1] ?? 0, p3[1] ?? 0);
      const h = Math.max(4, bot - top);
      return {
        type: 'rect',
        shape: { x: x - 5, y: top, width: 10, height: h, r: 5 },
        style: { fill: hexToRgba(color, 0.16), stroke: hexToRgba(color, 0.35), lineWidth: 1 },
      };
    },
  };
}

function buildMetricPanelSeries(args: {
  m: WeekModel;
  key: MetricKey;
  axisIndex: number;
  focusIndex: number;
  ref: CompareRefBand;
  showArea: boolean;
  includePrev: boolean;
}): { series: Record<string, unknown>[]; domain: [number, number] } {
  const { m, key, axisIndex, focusIndex, ref, showArea, includePrev } = args;
  const def = METRICS[key];
  const color = familyColor(def.family);
  const validVals = m.days.map((d) => (d.valid ? def.value(d) : null));
  const partials = m.dates.map((_, i) => partialVal(m, key, i));
  const dists = m.dist[key] ?? m.dates.map(() => null);
  const prevVals = includePrev ? m.prevDays.map((d) => (d.valid ? def.value(d) : null)) : [];
  const domain = computeDomain(validVals, partials, dists, prevVals, ref, def.digits);
  const series: Record<string, unknown>[] = [];

  if (dists.some((d) => d?.q1 != null && d.q3 != null)) {
    series.push(buildIqrSeries(`${def.label} 日内 IQR`, dists, axisIndex, color));
  }

  if (includePrev && prevVals.some((v) => v != null)) {
    series.push({
      name: `上周 ${def.label}`,
      type: 'line',
      xAxisIndex: axisIndex,
      yAxisIndex: axisIndex,
      data: prevVals.map((v) => (v == null ? null : Number(v.toFixed(def.digits)))),
      symbol: 'circle',
      symbolSize: 5,
      connectNulls: false,
      lineStyle: { width: 1.6, type: 'dashed', color: '#94A3B8' },
      itemStyle: { color: '#94A3B8' },
      z: 3,
      animation: false,
    });
  }

  const mainLine: Record<string, unknown> = {
    name: def.label,
    type: 'line',
    xAxisIndex: axisIndex,
    yAxisIndex: axisIndex,
    data: validVals.map((v, i) => {
      if (v == null) return null;
      const rounded = Number(v.toFixed(def.digits));
      if (i === focusIndex) {
        return {
          value: rounded,
          symbolSize: 10,
          itemStyle: { color, borderColor: '#FFFFFF', borderWidth: 2.5, shadowBlur: 6, shadowColor: hexToRgba(color, 0.35) },
        };
      }
      return rounded;
    }),
    symbol: 'circle',
    symbolSize: 7,
    connectNulls: false,
    lineStyle: { width: 2.5, color },
    itemStyle: { color, borderColor: '#FFFFFF', borderWidth: 1.8 },
    ...(showArea ? { areaStyle: { color: areaGradient(color, 0.14, 0.01) } } : {}),
    z: 5,
    animation: false,
  };

  if (ref.ok && ref.q1 != null && ref.q3 != null) {
    mainLine['markArea'] = {
      silent: true,
      itemStyle: { color: hexToRgba(color, 0.05) },
      data: [[{ yAxis: ref.q1 }, { yAxis: ref.q3 }]],
    };
    if (ref.value != null) {
      mainLine['markLine'] = {
        silent: true,
        symbol: 'none',
        lineStyle: { color: hexToRgba(color, 0.45), type: 'dashed', width: 1 },
        label: {
          show: true,
          position: 'insideEndTop',
          formatter: `参照 ${ref.value.toFixed(def.digits)}`,
          fontSize: 10,
          color: '#64748B',
        },
        data: [{ yAxis: ref.value }],
      };
    }
  }
  series.push(mainLine);

  if (partials.some((v) => v != null)) {
    series.push({
      name: `${def.label}（不足 12h）`,
      type: 'scatter',
      xAxisIndex: axisIndex,
      yAxisIndex: axisIndex,
      data: partials.map((v) => (v == null ? null : Number(v.toFixed(def.digits)))),
      symbol: 'circle',
      symbolSize: 8,
      itemStyle: { color: '#FFFBEB', borderColor: '#D97706', borderWidth: 2 },
      z: 6,
      animation: false,
    });
  }

  return { series, domain };
}

function tooltipHtml(m: WeekModel, idx: number, isOverview: boolean): string {
  const day = m.days[idx];
  const date = m.dates[idx];
  if (!day || !date) return '';
  const covTxt = !day.wearing
    ? '无佩戴记录'
    : day.valid
      ? `覆盖 ${day.coverageH?.toFixed(1) ?? '—'} h`
      : `⚠ 仅 ${day.coverageH?.toFixed(1) ?? '—'} h（<12h，未计入周统计）`;
  const lines = [`<b>${date} 周${DOW_CN[idx]}</b> · ${covTxt}`];

  const addMetricLine = (key: MetricKey, labelOverride?: string) => {
    const def = METRICS[key];
    const color = familyColor(def.family);
    const dot = `<span style="display:inline-block;width:8px;height:8px;border-radius:50%;background:${color};margin-right:6px;"></span>`;
    const validVal = day.valid ? def.value(day) : null;
    const partVal = partialVal(m, key, idx);
    const val = validVal ?? partVal;
    const dist = (day.valid ? m.dist[key]?.[idx] : m.rawDist[key]?.[idx]) ?? null;
    const unit = def.unit ? ` ${def.unit}` : '';
    if (val == null) {
      lines.push(`${dot}${labelOverride ?? def.label}  —`);
      return;
    }
    let row = `${dot}${labelOverride ?? def.label}  <b>${val.toFixed(def.digits)}</b>${unit}`;
    if (dist && dist.n > 0 && dist.q1 != null && dist.q3 != null) {
      row += ` <span style="color:#64748B">（IQR ${dist.q1.toFixed(def.digits)}–${dist.q3.toFixed(def.digits)} · ${dist.n} 窗）</span>`;
    }
    if (!isOverview) {
      const prev = m.prevDays[idx];
      const prevV = prev?.valid ? def.value(prev) : null;
      if (prevV != null) {
        row += `<br/><span style="color:#64748B;margin-left:14px;">上周同日 ${prevV.toFixed(def.digits)}${unit}</span>`;
      }
    }
    lines.push(row);
  };

  if (isOverview) {
    addMetricLine('rest_hr');
    addMetricLine('rest_rmssd');
  } else {
    addMetricLine(m.compareMetric);
  }

  const sleep = m.sleepByDay.get(date);
  const sleepTxt = fmtSleepMin(sleep?.tstMin);
  if (sleepTxt) {
    const deepTxt = sleep?.deepMin ? ` · 深 ${Math.round(sleep.deepMin)}m` : '';
    lines.push(`<span style="color:#2563EB">●</span> 睡眠  <b>${sleepTxt}</b>${deepTxt}`);
  }
  const wList = m.workoutsByDay.get(date);
  if (wList?.length) {
    const names = [...new Set(wList.map((w) => workoutLabel(w.activityType)))];
    const mins = Math.round(wList.reduce((s, w) => s + w.durationS, 0) / 60);
    lines.push(`<span style="color:#D97706">●</span> 锻炼  ${names.join('、')}（${mins} 分钟）`);
  }
  return lines.join('<br/>');
}

export function weekDailyOption(m: WeekModel, focusDay?: string): EcOption {
  const cats = m.dates.map((d, i) => `周${DOW_CN[i]}\n${d.slice(5)}`);
  const focusIndex = focusDay ? m.dates.indexOf(focusDay) : -1;
  const isOverview = m.weekMetric === 'overview';

  if (m.wearing === 0) {
    return emptyOption('本周暂无佩戴记录');
  }

  if (isOverview) {
    const hrPanel = buildMetricPanelSeries({
      m,
      key: 'rest_hr',
      axisIndex: 0,
      focusIndex,
      ref: m.compareRefHr,
      showArea: false,
      includePrev: false,
    });
    const hrvPanel = buildMetricPanelSeries({
      m,
      key: 'rest_rmssd',
      axisIndex: 1,
      focusIndex,
      ref: m.compareRefRmssd,
      showArea: true,
      includePrev: false,
    });
    const hasAny = m.days.some((d) => d.wearing && (d.restHr != null || d.restRmssd != null));
    if (!hasAny) return emptyOption('本周暂无静息 HR / RMSSD 有效数据');

    return {
      animation: false,
      textStyle: { fontFamily: 'inherit' },
      grid: [
        { top: 34, left: 52, right: 24, height: 118 },
        { top: 184, left: 52, right: 24, height: 126 },
      ],
      axisPointer: { link: [{ xAxisIndex: 'all' }] },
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
        formatter: (raw: unknown): string => {
          const arr = (Array.isArray(raw) ? raw : [raw]) as { dataIndex?: number }[];
          const idx = arr[0]?.dataIndex;
          return typeof idx === 'number' ? tooltipHtml(m, idx, true) : '';
        },
      },
      legend: {
        top: 2,
        right: 16,
        itemWidth: 12,
        itemHeight: 8,
        textStyle: { fontSize: 11, color: '#334155' },
        data: ['静息 HR', '静息 RMSSD'],
      },
      xAxis: [
        { ...categoryAxis(cats), gridIndex: 0, boundaryGap: true, axisLabel: { show: false } },
        { ...categoryAxis(cats), gridIndex: 1, boundaryGap: true },
      ],
      yAxis: [
        { ...valueAxis('bpm', hrPanel.domain), gridIndex: 0, nameGap: 8 },
        { ...valueAxis('ms', hrvPanel.domain), gridIndex: 1, nameGap: 8 },
      ],
      series: [...hrPanel.series, ...hrvPanel.series],
    };
  }

  const key = m.compareMetric;
  const def = METRICS[key];
  const single = buildMetricPanelSeries({
    m,
    key,
    axisIndex: 0,
    focusIndex,
    ref: m.compareRef,
    showArea: true,
    includePrev: true,
  });
  const hasAny = m.days.some((d) => d.wearing && (def.value(d) != null || m.rawDist[key]?.[m.days.indexOf(d)]?.median != null));
  if (!hasAny) return emptyOption(`本周暂无 ${def.label} 可用数据`);

  const legendData = [def.label];
  if (m.prevDays.some((d) => d.valid && def.value(d) != null)) legendData.push(`上周 ${def.label}`);

  return {
    animation: false,
    textStyle: { fontFamily: 'inherit' },
    grid: [{ top: 38, left: 54, right: 24, bottom: 42 }],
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
      formatter: (raw: unknown): string => {
        const arr = (Array.isArray(raw) ? raw : [raw]) as { dataIndex?: number }[];
        const idx = arr[0]?.dataIndex;
        return typeof idx === 'number' ? tooltipHtml(m, idx, false) : '';
      },
    },
    legend: {
      top: 2,
      right: 16,
      itemWidth: 12,
      itemHeight: 8,
      textStyle: { fontSize: 11, color: '#334155' },
      data: legendData,
    },
    xAxis: [{ ...categoryAxis(cats), gridIndex: 0, boundaryGap: true }],
    yAxis: [{ ...valueAxis(def.unit, single.domain), gridIndex: 0 }],
    series: single.series,
  };
}
