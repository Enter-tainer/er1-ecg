/**
 * 月视图「24 小时昼夜节律画像」（对应 设计记录（未公开） P1-2）：
 *   1. 按钟点心率：中位 + P25–P75 四分位带 + 夜间 23–07 底色；
 *   2. 按钟点 RMSSD：全可用窗 vs 静息过门窗两条曲线对比（说明白天的回落主要由活动引起）。
 */
import type { CircadianHrPoint, CircadianHrvPoint } from '../queries';
import type { EcOption } from './common';
import { baseOption, categoryAxis, hexToRgba, legendOpts, MD_COLORS, valueAxis } from './common';
import { emptyOption } from '../../charts/empty';

const HOURS = Array.from({ length: 24 }, (_, h) => String(h).padStart(2, '0'));

function nightMarkArea(): Record<string, unknown> {
  return {
    silent: true,
    itemStyle: { color: 'rgba(100, 116, 139, 0.08)' },
    data: [
      [{ xAxis: '00' }, { xAxis: '06' }],
      [{ xAxis: '23' }, { xAxis: '23' }],
    ],
  };
}

function iqrBandSeries(
  q1: (number | null)[],
  q3: (number | null)[],
  color: string,
  stackName: string,
): Record<string, unknown>[] {
  const delta = q1.map((a, i) => {
    const b = q3[i];
    return a == null || b == null ? null : Number(Math.max(0, b - a).toFixed(1));
  });
  return [
    {
      name: `${stackName}_lo`,
      type: 'line',
      stack: stackName,
      data: q1.map((v) => (v == null ? null : Number(v.toFixed(1)))),
      symbol: 'none',
      smooth: 0.25,
      lineStyle: { opacity: 0 },
      areaStyle: { opacity: 0 },
      silent: true,
      tooltip: { show: false },
      animation: false,
    },
    {
      name: `${stackName}_band`,
      type: 'line',
      stack: stackName,
      data: delta,
      symbol: 'none',
      smooth: 0.25,
      lineStyle: { opacity: 0 },
      areaStyle: { color: hexToRgba(color, 0.14), opacity: 1 },
      silent: true,
      tooltip: { show: false },
      animation: false,
    },
  ];
}

export function circadianHrOption(points: CircadianHrPoint[], height = 230): EcOption {
  if (!points.some((p) => p.median != null)) {
    return emptyOption('本月暂无分小时心率数据');
  }
  const color = MD_COLORS.hr;
  const meds = points.map((p) => (p.median == null ? null : Number(p.median.toFixed(1))));
  const q1s = points.map((p) => p.q1);
  const q3s = points.map((p) => p.q3);
  const nums = points.flatMap((p) => [p.q1, p.median, p.q3]).filter((v): v is number => v != null);
  const min = nums.length ? Math.floor(Math.min(...nums) - 4) : 40;
  const max = nums.length ? Math.ceil(Math.max(...nums) + 4) : 120;

  return {
    ...baseOption(height),
    grid: { top: 34, left: 46, right: 16, bottom: 28, height: Math.max(80, height - 62) },
    legend: { ...legendOpts(), data: ['心率中位'] },
    tooltip: {
      trigger: 'axis',
      confine: true,
      backgroundColor: 'rgba(255,255,255,0.98)',
      borderColor: '#E2E8F0',
      borderWidth: 1,
      padding: [8, 12],
      textStyle: { color: '#0F172A', fontSize: 12 },
      extraCssText: 'box-shadow:0 10px 28px rgba(15,23,42,.10);border-radius:10px;',
      formatter: (raw: unknown): string => {
        const arr = (Array.isArray(raw) ? raw : [raw]) as { dataIndex?: number }[];
        const idx = arr[0]?.dataIndex;
        const p = typeof idx === 'number' ? points[idx] : undefined;
        if (!p) return '';
        if (p.median == null) return `<b>${String(p.hour).padStart(2, '0')}:00</b><br/>无数据`;
        return [
          `<b>${String(p.hour).padStart(2, '0')}:00–${String((p.hour + 1) % 24).padStart(2, '0')}:00</b>`,
          `心率中位  <b>${p.median.toFixed(1)}</b> bpm`,
          `P25–P75  ${p.q1?.toFixed(1) ?? '—'}–${p.q3?.toFixed(1) ?? '—'} bpm（${p.n} 个小时点）`,
        ].join('<br/>');
      },
    },
    xAxis: {
      ...categoryAxis(HOURS),
      boundaryGap: false,
      axisLabel: {
        fontSize: 10,
        color: '#64748B',
        interval: 3,
      },
    },
    yAxis: valueAxis('bpm', [min, max]),
    series: [
      ...iqrBandSeries(q1s, q3s, color, 'hr_iqr'),
      {
        name: '心率中位',
        type: 'line',
        data: meds,
        symbol: 'circle',
        symbolSize: 4,
        smooth: 0.25,
        connectNulls: false,
        lineStyle: { width: 2.3, color },
        itemStyle: { color },
        markArea: nightMarkArea(),
        z: 4,
        animation: false,
      },
    ],
  };
}

export function circadianHrvOption(points: CircadianHrvPoint[], height = 230): EcOption {
  if (!points.some((p) => p.allMed != null || p.gatedMed != null)) {
    return emptyOption('本月暂无 5 min HRV 窗数据');
  }
  const color = MD_COLORS.hrv;
  const allMeds = points.map((p) => (p.allMed == null ? null : Number(p.allMed.toFixed(1))));
  const gatedMeds = points.map((p) => (p.gatedMed == null ? null : Number(p.gatedMed.toFixed(1))));
  const gq1 = points.map((p) => p.gatedQ1);
  const gq3 = points.map((p) => p.gatedQ3);
  const nums = points
    .flatMap((p) => [p.allMed, p.gatedQ1, p.gatedMed, p.gatedQ3])
    .filter((v): v is number => v != null);
  const min = nums.length ? Math.max(0, Math.floor(Math.min(...nums) - 6)) : 10;
  const max = nums.length ? Math.ceil(Math.max(...nums) + 8) : 140;

  return {
    ...baseOption(height),
    grid: { top: 34, left: 46, right: 16, bottom: 28, height: Math.max(80, height - 62) },
    legend: { ...legendOpts(), data: ['静息过门窗', '全部可用窗'] },
    tooltip: {
      trigger: 'axis',
      confine: true,
      backgroundColor: 'rgba(255,255,255,0.98)',
      borderColor: '#E2E8F0',
      borderWidth: 1,
      padding: [8, 12],
      textStyle: { color: '#0F172A', fontSize: 12 },
      extraCssText: 'box-shadow:0 10px 28px rgba(15,23,42,.10);border-radius:10px;',
      formatter: (raw: unknown): string => {
        const arr = (Array.isArray(raw) ? raw : [raw]) as { dataIndex?: number }[];
        const idx = arr[0]?.dataIndex;
        const p = typeof idx === 'number' ? points[idx] : undefined;
        if (!p) return '';
        const hStr = `${String(p.hour).padStart(2, '0')}:00–${String((p.hour + 1) % 24).padStart(2, '0')}:00`;
        const lines = [`<b>${hStr}</b>`];
        if (p.gatedMed != null) {
          lines.push(
            `<span style="color:${color}">●</span> 静息过门窗  <b>${p.gatedMed.toFixed(1)}</b> ms（IQR ${p.gatedQ1?.toFixed(1) ?? '—'}–${p.gatedQ3?.toFixed(1) ?? '—'} · n=${p.gatedN}）`,
          );
        } else {
          lines.push(`<span style="color:${color}">●</span> 静息过门窗  —（n=${p.gatedN}）`);
        }
        if (p.allMed != null) {
          lines.push(`<span style="color:#94A3B8">●</span> 全部可用窗  <b>${p.allMed.toFixed(1)}</b> ms（n=${p.allN}）`);
        }
        return lines.join('<br/>');
      },
    },
    xAxis: {
      ...categoryAxis(HOURS),
      boundaryGap: false,
      axisLabel: {
        fontSize: 10,
        color: '#64748B',
        interval: 3,
      },
    },
    yAxis: valueAxis('ms', [min, max]),
    series: [
      ...iqrBandSeries(gq1, gq3, color, 'hrv_iqr'),
      {
        name: '全部可用窗',
        type: 'line',
        data: allMeds,
        symbol: 'none',
        smooth: 0.25,
        connectNulls: false,
        lineStyle: { width: 1.7, type: 'dashed', color: '#94A3B8' },
        itemStyle: { color: '#94A3B8' },
        z: 3,
        animation: false,
      },
      {
        name: '静息过门窗',
        type: 'line',
        data: gatedMeds,
        symbol: 'circle',
        symbolSize: 4,
        smooth: 0.25,
        connectNulls: false,
        lineStyle: { width: 2.3, color },
        itemStyle: { color },
        markArea: nightMarkArea(),
        z: 5,
        animation: false,
      },
    ],
  };
}
