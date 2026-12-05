/**
 * 原始波形（L0）—— **用 ECharts 画，不再手搓 Canvas**。
 *
 * ## 为什么放弃自研包络渲染（原来 `ecg.ts` 那套）
 * 包络是「每个像素列取该列覆盖样本的 min/max」。这在样本密度 ≥ 1/列时很好，
 * 但 125 Hz = 8 ms 一个样本，一旦缩到 2 s 窗口，一列只有 ~1.3 ms —— **大部分列
 * 一个样本都没有**，只能按"无数据"断线，于是波形碎成一排孤立小竖杠（"一放大就全断"）。
 * 自研的缩放/平移还要自己处理指针捕获、量程自适应、重采样缓存，维护成本高、坑多。
 *
 * ## 现在的做法
 * 交给 ECharts：`dataZoom`（滚轮/拖滑块/拖图）+ `sampling: 'lttb'` 抽稀 + mV 轴。
 * `filterMode: 'filter'` 是关键：抽稀只作用于**当前可见区间**，所以放大后看到的是
 * 真实样本，而不是被整体抽稀过的假曲线。
 *
 * 取舍：密集区间用 lttb 抽稀，极窄的 QRS 尖峰可能被略微削平（换回的东西是缩放不再出错）。
 */

import { EC_COL } from './theme';
import type { EcOption } from './theme';

/** L0 的 ADC → mV 系数（`nk2/pipeline/lake.py:57` 的 `MV_PER_ADU`） */
export const MV_PER_ADU = 1806.3 / 732119.04;

export interface WaveInput {
  /** epoch ms，与 adc 等长（8 ms 间隔 @125 Hz） */
  t: number[];
  /** 原始 ADC */
  adc: ArrayLike<number>;
  /** 无效点（adc == 32767）；缺省视为全有效 */
  valid?: ArrayLike<boolean> | null;
  /** R 峰时刻（epoch ms），画成橙色竖线 */
  peaks: number[];
  /** 窗口内识别出的疑似早搏拍（PVC_like / PAC_like） */
  ectopics?: { t: number; cls: 'PVC_like' | 'PAC_like' }[];
  height?: number;
}

export function chartWave(input: WaveInput): EcOption {
  const { t, adc, valid, peaks, ectopics = [] } = input;

  // 无效点插 null（ECharts 会断开），不要把 32767 当真实电压画上去
  const data: [number, number | null][] = [];
  for (let i = 0; i < t.length; i++) {
    const x = t[i]!;
    if (valid && !valid[i]) {
      data.push([x, null]);
      continue;
    }
    data.push([x, adc[i]! * MV_PER_ADU]);
  }

  const ectMap = new Map<number, 'PVC_like' | 'PAC_like'>();
  for (const e of ectopics) {
    ectMap.set(e.t, e.cls);
  }
  const markData: Record<string, unknown>[] = [];
  for (const x of peaks) {
    if (!ectMap.has(x)) {
      markData.push({ xAxis: x });
    }
  }
  for (const [x, cls] of ectMap.entries()) {
    const isPvc = cls === 'PVC_like';
    markData.push({
      xAxis: x,
      lineStyle: { color: isPvc ? '#B91C1C' : EC_COL.sdnn, width: 2, type: 'solid', opacity: 0.95 },
      label: {
        show: true,
        position: 'insideEndTop',
        formatter: isPvc ? 'PVC?' : 'PAC?',
        color: '#fff',
        backgroundColor: isPvc ? '#B91C1C' : EC_COL.sdnn,
        padding: [2, 5],
        borderRadius: 4,
        fontSize: 10,
        fontWeight: 600,
      },
    });
  }
  const hasMarks = markData.length > 0;
  return {
    animation: false,
    grid: { left: 58, right: 16, top: 20, bottom: 46 },
    tooltip: {
      trigger: 'axis',
      confine: true,
      backgroundColor: 'rgba(255,255,255,0.98)',
      borderColor: '#E2E8F0',
      borderWidth: 1,
      padding: [8, 12],
      textStyle: { color: '#0F172A', fontSize: 12 },
      extraCssText: 'box-shadow:0 10px 28px rgba(15,23,42,.10);border-radius:10px;',
      // 只关心幅度：时间由表头给
      valueFormatter: (v: unknown) => (typeof v === 'number' ? `${v.toFixed(3)} mV` : '—'),
    },
    xAxis: {
      type: 'time',
      // 8 ms 一点，但刻度最细给到 1 s 就够了
      minInterval: 1000,
      axisLabel: { fontSize: 10, color: '#64748B', formatter: '{HH}:{mm}:{ss}' },
      axisLine: { lineStyle: { color: '#E2E8F0' } },
      splitLine: { show: false },
    },
    yAxis: {
      type: 'value',
      scale: true,
      name: 'mV',
      nameTextStyle: { fontSize: 10, color: '#64748B' },
      axisLabel: { fontSize: 10, color: '#64748B' },
      splitLine: { lineStyle: { color: '#F1F5F9', type: [3, 4] } },
    },
    dataZoom: [
      {
        type: 'inside',
        // filter：抽稀只作用于可见区间 —— 放大后是真样本（详见文件头注释）
        filterMode: 'filter',
        throttle: 30,
        minValueSpan: 200,
      },
      {
        type: 'slider',
        filterMode: 'filter',
        bottom: 8,
        height: 16,
        showDetail: false,
        brushSelect: false,
        borderColor: '#E2E8F0',
        backgroundColor: '#F8FAFC',
        fillerColor: 'rgba(220, 76, 70, 0.10)',
        handleStyle: { color: '#FFFFFF', borderColor: EC_COL.hr },
      },
    ],
    series: [
      {
        name: 'ECG (mV)',
        type: 'line',
        data,
        showSymbol: false,
        sampling: 'lttb',
        lineStyle: { width: 1, color: EC_COL.hr },
        animation: false,
        ...(hasMarks
          ? {
              markLine: {
                silent: true,
                symbol: 'none',
                lineStyle: { color: EC_COL.act, width: 1, opacity: 0.75 },
                label: { show: false },
                // x 轴竖线：R 峰时刻 + PVC?/PAC? 高亮标注
                data: markData,
              },
            }
          : {}),
      },
    ],
  };
}
