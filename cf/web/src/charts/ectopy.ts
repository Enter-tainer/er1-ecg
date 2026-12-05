/**
 * 早搏趋势观察图表（TECH-114）：24 小时 PVC 样 / PAC 样堆叠柱状图。
 * 仅用于趋势观察，不构成医疗诊断结论。
 */
import type { EcOption } from './theme';
import { EC_COL } from './theme';

export interface EctopicEventRow {
  t: number;
  cls: 'PVC_like' | 'PAC_like';
  rule: string | null;
  rr_ms: number | null;
  rr_ratio_local: number | null;
  morph_corr: number | null;
  qrs_width_ms: number | null;
  prominence_ratio: number | null;
}

export interface EctopyHourlyBucket {
  hour: number;
  pvc: number;
  pac: number;
}

export function chartEctopyHourly(buckets: EctopyHourlyBucket[]): EcOption {
  const byHour = new Map<number, EctopyHourlyBucket>();
  for (const b of buckets) {
    byHour.set(b.hour, b);
  }
  const labels: string[] = [];
  const pvcVals: number[] = [];
  const pacVals: number[] = [];
  for (let h = 0; h < 24; h++) {
    labels.push(String(h).padStart(2, '0'));
    const cur = byHour.get(h);
    pvcVals.push(cur?.pvc ?? 0);
    pacVals.push(cur?.pac ?? 0);
  }

  return {
    animation: false,
    grid: { top: 28, right: 16, bottom: 26, left: 42 },
    legend: {
      top: 0,
      right: 12,
      itemWidth: 10,
      itemHeight: 10,
      textStyle: { fontSize: 11, color: '#475569' },
      data: ['PVC 样', 'PAC 样'],
    },
    tooltip: {
      trigger: 'axis',
      axisPointer: { type: 'shadow' },
      formatter: (params: unknown) => {
        const list = Array.isArray(params) ? (params as { axisValueLabel?: string; seriesName?: string; value?: number }[]) : [];
        if (!list.length) return '';
        const h = list[0]?.axisValueLabel ?? '';
        const lines = list.map((p) => `${p.seriesName}: <b>${p.value ?? 0}</b> 次`);
        return `${h}:00–${h}:59<br/>` + lines.join('<br/>');
      },
    },
    xAxis: {
      type: 'category',
      data: labels,
      axisLine: { lineStyle: { color: '#CBD5E1' } },
      axisLabel: { fontSize: 10, color: '#64748B', interval: 1 },
    },
    yAxis: {
      type: 'value',
      name: '次',
      minInterval: 1,
      nameTextStyle: { fontSize: 10, color: '#64748B' },
      axisLabel: { fontSize: 10, color: '#64748B' },
      splitLine: { lineStyle: { color: '#F1F5F9', type: [3, 4] } },
    },
    series: [
      {
        name: 'PVC 样',
        type: 'bar',
        stack: 'ect',
        barMaxWidth: 18,
        itemStyle: { color: EC_COL.hr, borderRadius: [0, 0, 0, 0] },
        data: pvcVals,
      },
      {
        name: 'PAC 样',
        type: 'bar',
        stack: 'ect',
        barMaxWidth: 18,
        itemStyle: { color: EC_COL.sdnn, borderRadius: [3, 3, 0, 0] },
        data: pacVals,
      },
    ],
  };
}
