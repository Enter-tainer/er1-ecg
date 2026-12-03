/**
 * 呼吸率（小时级主频）—— `nk2/pipeline/dashboard_st.py:685` `ech_rsp()` 的移植。
 *
 * 纵轴**固定 8–24 bpm，不随数据缩放**：呼吸率本来就该在这个量级，
 * 自适应纵轴会把"18 bpm 的一条平线"放大成剧烈的波动，是视觉欺骗。
 * 缺失的小时是空白，不是 0（没有数据 ≠ 呼吸为零）。
 */
import { EC_COL, RSI_MAX, RSI_MIN } from './theme';
import type { EcOption } from './theme';
import { ecAxis } from './hrvTimeline';
import type { HourlyRow } from './types';
import { emptyOption } from './empty';

export interface RspInput {
  t0: number;
  t1: number;
  hourly: HourlyRow[];
  height?: number;
}

export function chartRsp(input: RspInput): EcOption {
  const { t0, t1 } = input;
  const height = input.height ?? 130;
  const rows = input.hourly.filter((r) => r.t >= t0 && r.t < t1 && r.rsp_bpm != null);
  if (!rows.length) return emptyOption('这一夜没有可用呼吸率');
  return {
    animation: false,
    grid: [{ top: 12, height: Math.max(50, height - 46), left: 66, right: 18 }],
    xAxis: [
      {
        type: 'time',
        gridIndex: 0,
        min: t0,
        max: t1,
        axisLine: { lineStyle: { color: '#E2E8F0' } },
        axisTick: { show: false },
        axisLabel: { formatter: '{HH}:{mm}', fontSize: 10, color: '#64748B' },
      },
    ],
    yAxis: [ecAxis('value', 'bpm', 0, { min: RSI_MIN, max: RSI_MAX, scale: false })],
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
    series: [
      {
        name: '呼吸率',
        type: 'bar',
        xAxisIndex: 0,
        yAxisIndex: 0,
        data: rows.map((r) => [r.t, round1(r.rsp_bpm)]),
        itemStyle: { color: EC_COL.rmssd, borderRadius: [4, 4, 0, 0] },
        barMaxWidth: 12,
        animation: false,
      },
    ],
  };
}

function round1(v: number | null): number | null {
  return v == null || !Number.isFinite(v) ? null : Math.round(v * 10) / 10;
}
