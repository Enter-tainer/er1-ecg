/**
 * 图表出口：ECharts **按需引入**（tree-shaking）+ 统一的挂载/销毁封装。
 *
 * 别改成 `import * as echarts from 'echarts'`：整包 1 MB+，这些图只用 line/scatter/bar
 * 三种系列和 grid/tooltip/legend/dataZoom/markArea/markLine 六个组件。
 *
 * 各个 `chart*.ts` 只产出 option（纯函数、可单测、和 dashboard_st.py 一一对应），
 * 不碰 DOM；DOM 只在这里出现。
 *
 * 唯一的例外是 `charts/sleep.ts`：它的输入不来自 DuckDB（HealthKit 旁路数据），
 * 只做裁剪/配色/option，同样不碰 DOM。
 */
import * as echarts from 'echarts/core';
import { BarChart, CustomChart, LineChart, ScatterChart } from 'echarts/charts';
import {
  AxisPointerComponent,
  DataZoomComponent,
  GridComponent,
  LegendComponent,
  MarkAreaComponent,
  MarkLineComponent,
  TitleComponent,
  TooltipComponent,
} from 'echarts/components';
import { CanvasRenderer } from 'echarts/renderers';
import type { EcOption } from './theme';

echarts.use([
  LineChart,
  ScatterChart,
  BarChart,
  CustomChart,
  GridComponent,
  TooltipComponent,
  LegendComponent,
  DataZoomComponent,
  MarkAreaComponent,
  MarkLineComponent,
  AxisPointerComponent,
  TitleComponent,
  CanvasRenderer,
]);

export { echarts };
export type { EcOption };

// ---------------------------------------------------------------- 挂载

const instances = new WeakMap<HTMLElement, echarts.ECharts>();
const pendingResize = new Set<HTMLElement>();
let resizeRaf = 0;

const flushChartResize = (): void => {
  resizeRaf = 0;
  for (const el of pendingResize) {
    pendingResize.delete(el);
    if (!el.isConnected || !el.clientWidth || !el.clientHeight) continue;
    const c = instances.get(el);
    if (c && (c.getWidth() !== el.clientWidth || c.getHeight() !== el.clientHeight)) {
      c.resize();
    }
  }
};

const chartObserver =
  typeof ResizeObserver !== 'undefined'
    ? new ResizeObserver((entries) => {
        for (const entry of entries) {
          const el = entry.target as HTMLElement;
          if (instances.has(el)) pendingResize.add(el);
        }
        if (pendingResize.size && !resizeRaf) {
          resizeRaf = requestAnimationFrame(flushChartResize);
        }
      })
    : null;

/** 把一个 option 画到元素上（同一个元素复用实例，不重复 init） */
export function mountChart(el: HTMLElement, option: EcOption): echarts.ECharts {
  let chart = instances.get(el);
  if (!chart) {
    chart = echarts.init(el, undefined, { renderer: 'canvas' });
    instances.set(el, chart);
    chartObserver?.observe(el);
  }
  if (el.clientWidth && el.clientHeight && (chart.getWidth() !== el.clientWidth || chart.getHeight() !== el.clientHeight)) {
    chart.resize();
  }
  chart.setOption(option as never, { notMerge: true, lazyUpdate: false });
  return chart;
}

export function disposeChart(el: HTMLElement): void {
  const c = instances.get(el);
  if (c) {
    chartObserver?.unobserve(el);
    pendingResize.delete(el);
    c.dispose();
    instances.delete(el);
  }
}

/**
 * 按当前容器尺寸把已挂载的图 resize 一次。
 *
 * 跳过**不可见**的容器（`display:none` → `clientWidth === 0`）：ECharts 在 0 宽高容器里
 * resize 会把图压成一条、还会报 "Can't get DOM width or height"；而且之后容器重新可见，
 * 尺寸也不会自己恢复。切回日视图时容器已经可见，这里再量一次就回到正常宽度。
 */
export function resizeAllCharts(): void {
  for (const el of document.querySelectorAll<HTMLElement>('.chart')) {
    if (!el.clientWidth) continue;
    instances.get(el)?.resize();
  }
}

/** 窗口尺寸变化时把所有可见的图 resize 一次（只注册一次） */
let resizeBound = false;
export function bindAutoResize(): void {
  if (resizeBound) return;
  resizeBound = true;
  let tid = 0;
  window.addEventListener('resize', () => {
    window.clearTimeout(tid);
    tid = window.setTimeout(resizeAllCharts, 120);
  });
}

// ---------------------------------------------------------------- option 构造器

export { EC_COL, GAP_MIN, HRV_GAP_MIN, HR_GATE, MIN_NN, RSI_MIN, RSI_MAX, HIGH_HR, HIGH_HR_MIN } from './theme';
export {
  BASE_LONG,
  BASE_LONG_NEED,
  BASE_SHORT,
  BASE_SHORT_NEED,
  COVER_HOURS_MIN,
  DAY_MS,
  NIGHT_END,
  NIGHT_START,
  SH_OFFSET_MS,
  shDayStart,
  shDayStartOf,
  shDayStr,
  shHm,
  shLocal,
} from './theme';
export {
  gaps,
  highHrBouts,
  markAreas,
  median,
  nightSpans,
  pairs,
  perfOpts,
  rollingMedian,
  summarizeDay,
  withGate,
} from './derive';
export { emptyOption, errorOption } from './empty';
export type { Pair } from './derive';
export { chartDayPanels, dayPanelMeta, NIGHT_LABEL } from './dayPanels';
export type { DayPanelInput, DayPanelMeta } from './dayPanels';
export { beatHrSeries, bucket10s, hrModeLabel, pickHrMode, MODE_1H_MS, MODE_5M_MS } from './hrDetail';
export type { BeatRow, HrMode } from './hrDetail';
export { chartHrvTimeline, ecAxis } from './hrvTimeline';
export type { HrvTimelineInput } from './hrvTimeline';
export { chartRsp } from './rsp';
export type { RspInput } from './rsp';
export { chartDailyTrend } from './dailyTrend';
export type { DailyMetric, DailyTrendInput } from './dailyTrend';
export {
  SLEEP_K,
  SLEEP_MARK_AREA,
  SLEEP_STAGE_COLOR,
  SLEEP_STAGE_NAME,
  SLEEP_HYPNOGRAM_H,
  chartSleepHypnogram,
  fmtSleepDur,
  sleepStageSpans,
  sleepSummary,
  sleepWindow,
} from './sleep';
export type { SleepK, SleepSpan, SleepStagesInput } from './sleep';
export { chartWave, MV_PER_ADU } from './wave';
export type { WaveInput } from './wave';
export { chartEctopyHourly } from './ectopy';
export type { EctopicEventRow, EctopyHourlyBucket } from './ectopy';
export type { Bout, DailyRow, EventRow, Gap, HourlyRow, HrRow, HrvRow, SignalRow, Span } from './types';

