/**
 * multiday 图表的公共口径：颜色语义 + 坐标轴 + 数值格式。
 *
 * 颜色语义按设计文档 §1.3（本页**不沿用** `charts/theme.ts` 的 EC_COL.hr = #C0392B，
 * 因为那是砖红，与「红只用于系统错误」冲突）：
 *   蓝 = HR / 覆盖 · 青 = HRV · 琥珀 = 待复核/候选 · 灰 = 缺失 · 红**只**给系统错误。
 * 这条差异已写进 设计记录（未公开）（给设计文档的反馈之一）。
 *
 * option 全部是纯函数（输入行数组/标量 → option 对象），不碰 DOM。
 */
import type { EcOption } from '../../charts/theme';
import type { MetricFamily } from '../queries';

export type { EcOption };

export const MD_COLORS = {
  /** 珊瑚红：心率（与单日看板 EC_COL.hr 一致） */
  hr: '#DC4C46',
  /** 青绿：RMSSD（与 charts/theme.ts 的 EC_COL.rmssd 一致） */
  hrv: '#0D9488',
  /** 蓝：DC（与 AC 做冷暖对比） */
  dc: '#2563EB',
  /** 红橙：AC（与 DC 蓝形成冷暖对比） */
  ac: '#EA6A47',
  /** 紫：SDNN（与单日五联图一致） */
  sdnn: '#7C5CFA',
  /** 琥珀：待复核 / 低覆盖提示 */
  amber: '#D97706',
  /** 蓝灰：覆盖与 DFA */
  slate: '#526D82',
  /** 灰：缺失 */
  mute: '#94A3B8',
  /** 红：系统错误 */
  err: '#B91C1C',
  /** 月历发散色：低于参考 */
  below: '#2563EB',
  /** 月历发散色：高于参考 */
  above: '#7C5CFA',
} as const;

export function familyColor(family: MetricFamily): string {
  switch (family) {
    case 'hr':
      return MD_COLORS.hr;
    case 'hrv':
      return MD_COLORS.hrv;
    case 'sdnn':
      return MD_COLORS.sdnn;
    case 'dc':
      return MD_COLORS.dc;
    case 'ac':
      return MD_COLORS.ac;
    case 'amber':
      return MD_COLORS.amber;
    case 'slate':
      return MD_COLORS.slate;
  }
}

/** #RRGGBB → rgba(r,g,b,a)；图表渐变/阴影都从这里来 */
export function hexToRgba(hex: string, alpha: number): string {
  const h = hex.replace('#', '');
  const r = parseInt(h.slice(0, 2), 16);
  const g = parseInt(h.slice(2, 4), 16);
  const b = parseInt(h.slice(4, 6), 16);
  const a = Math.max(0, Math.min(1, alpha));
  return `rgba(${r}, ${g}, ${b}, ${a})`;
}

/**
 * 面积渐变（上深下浅）：Apple Health / Garmin 的趋势图都用「线 + 渐隐面积」表达
 * 「这段时间的量」，而不是一条孤零零的折线（竞品调研 P4/P10 的视觉同构）。
 */
export function areaGradient(
  hex: string,
  top = 0.3,
  bottom = 0.02,
): Record<string, unknown> {
  return {
    type: 'linear',
    x: 0,
    y: 0,
    x2: 0,
    y2: 1,
    colorStops: [
      { offset: 0, color: hexToRgba(hex, top) },
      { offset: 1, color: hexToRgba(hex, bottom) },
    ],
  };
}

/** 柱体渐变（顶部饱和、底部变浅），配合圆角柱头，观感更接近消费级健康 App */
export function barGradient(
  hex: string,
  top = 1,
  bottom = 0.55,
): Record<string, unknown> {
  return {
    type: 'linear',
    x: 0,
    y: 0,
    x2: 0,
    y2: 1,
    colorStops: [
      { offset: 0, color: hexToRgba(hex, top) },
      { offset: 1, color: hexToRgba(hex, bottom) },
    ],
  };
}

/** 折线本身的渐变（左深右浅），让「最近」的一端更醒目 */
export function lineGradient(hex: string): Record<string, unknown> {
  return {
    type: 'linear',
    x: 0,
    y: 0,
    x2: 1,
    y2: 0,
    colorStops: [
      { offset: 0, color: hexToRgba(hex, 0.55) },
      { offset: 1, color: hex },
    ],
  };
}

/** 数值轴：单位固定、网格淡、不给 0 基线（生理量在 0 附近没有意义） */
export function valueAxis(unit: string, range?: [number, number]): Record<string, unknown> {
  return {
    type: 'value',
    name: unit,
    nameGap: 12,
    nameTextStyle: { fontSize: 10, color: MD_COLORS.mute, padding: [0, 0, 4, 0] },
    scale: true,
    ...(range ? { min: range[0], max: range[1], scale: false } : {}),
    axisLabel: {
      fontSize: 10,
      color: '#64748B',
      margin: 8,
      // ECharts 在显式 min/max 时会用完整浮点打印边界值（42.58347867653644… 会顶出画布），
      // 这里统一格式化：整数原样、<10 留 2 位、其余 1 位。
      formatter: (v: number) => {
        const n = Number(v);
        if (!Number.isFinite(n)) return '';
        if (Number.isInteger(n)) return String(n);
        const a = Math.abs(n);
        return a >= 10 ? n.toFixed(1) : n.toFixed(2);
      },
    },
    splitLine: { lineStyle: { color: '#F1F5F9', type: [3, 4] } },
    axisLine: { show: false },
    axisTick: { show: false },
  };
}

/** 类别轴：短标签、不旋转（周/月视图标签都短） */
export function categoryAxis(cats: string[]): Record<string, unknown> {
  return {
    type: 'category',
    data: cats,
    boundaryGap: false,
    axisLabel: {
      fontSize: 11,
      color: '#64748B',
      interval: 0,
      margin: 10,
      hideOverlap: true,
      lineHeight: 14,
    },
    axisTick: { show: false },
    axisLine: { show: false },
    splitLine: { show: false },
  };
}

export function legendOpts(): Record<string, unknown> {
  return {
    top: 0,
    right: 0,
    itemWidth: 14,
    itemHeight: 8,
    textStyle: { fontSize: 11, color: '#334155' },
  };
}

export function tooltipOpts(unit: string): Record<string, unknown> {
  return {
    trigger: 'axis',
    confine: true,
    backgroundColor: 'rgba(255,255,255,0.98)',
    borderColor: '#E2E8F0',
    borderWidth: 1,
    padding: [8, 12],
    textStyle: { color: '#0F172A', fontSize: 12 },
    extraCssText:
      'box-shadow:0 10px 28px rgba(15,23,42,.10);border-radius:10px;',
    axisPointer: {
      type: 'line',
      lineStyle: { color: '#CBD5E1', width: 1, type: 'dashed' },
      label: { backgroundColor: '#334155', fontSize: 10, borderRadius: 3 },
    },
    valueFormatter: (v: unknown) =>
      v == null || !Number.isFinite(Number(v)) ? '—' : `${Number(v).toFixed(1)} ${unit}`,
  };
}

/** 图表基础骨架（每张图都长这样，别各写一份） */
export function baseOption(height: number): Record<string, unknown> {
  return {
    animation: false,
    textStyle: { fontFamily: 'inherit' },
    // right 留 26：类别轴首末标签是居中对齐，16px 时最后一个标签会被裁掉
    grid: { top: 34, left: 50, right: 26, bottom: 30, height: Math.max(80, height - 64) },
  };
}
