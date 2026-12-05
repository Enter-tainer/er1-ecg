/**
 * 单日五联图 —— `nk2/pipeline/dashboard_st.py:443` `chart_day_echarts()` 的 TS 移植。
 *
 * 五个面板共用一个时间轴：HR / RMSSD / SDNN / DFA α1 / DC+AC。
 * 是一个 option 里的 5 个 grid（不是 5 张图），所以 `dataZoom` 只绑一次 xAxisIndex=[0..4]
 * 就能让五个面板同步平移缩放。轴范围是可随浏览位置移动的时间缓冲区，
 * dataZoom 的绝对起止时刻才是当前可见窗口。
 *
 * ## 移植时最容易踩、且**已经踩过**的坑
 * ECharts 要求 series 的 `xAxisIndex` 和 `yAxisIndex` **指向同一个 grid**。
 * 只写 `yAxisIndex` 时，x 默认落到 0 号轴，和 1..4 号 grid 不匹配 ——
 * ECharts 不报错、不建 canvas，整块空白（Python 版第 573–577 行专门记了这一条）。
 * 所以本文件末尾统一 `xAxisIndex = yAxisIndex`，一个 series 都不放过。
 */
import { DAY_MS, EC_COL, GAP_MIN, HRV_GAP_MIN, NIGHT_END, NIGHT_START, SH_OFFSET_MS, shLocal } from './theme';
import { MIN_DAY_SPAN } from '../day/timeline';
import type { TimeWindow } from '../day/timeline';
import type { EcOption } from './theme';
import { markAreas, nightSpans, pairs, perfOpts, withGate } from './derive';
import type { Pair } from './derive';
import { SLEEP_MARK_AREA, sleepStageSpans } from './sleep';
import type { SleepK } from './sleep';
import type { HrRow, HrvRow, Span } from './types';
import type { SleepNight, Workout } from '../api';
import { workoutBands, workoutSeries } from './workout';

/** 面板布局：照抄 Python 的 grids 数组（第 481–486 行），单位 px */
const GRIDS = [
  { top: 34, height: 172 },
  { top: 216, height: 104 },
  { top: 330, height: 104 },
  { top: 444, height: 84 },
  { top: 538, height: 98 },
] as const;

export const DAY_HR_GRID = GRIDS[0];
const Y_NAMES = ['HR (bpm)', 'RMSSD (ms)', 'SDNN (ms)', 'DFA α1', 'ms'] as const;

export interface DayPanelInput {
  /** Axis extent (epoch ms), a local buffer around the visible range. */
  t0: number;
  t1: number;
  hr: HrRow[];
  hrv: HrvRow[];
  /** 自适应静息门（L2 daily.rest_hr_gate；没有就用 theme.HR_GATE） */
  gate: number;
  /** 需要几个 NN 才过门 */
  minNn: number;
  /** 高心率时段（derive.highHrBouts 的结果），画成琥珀底色 */
  bouts?: Span[];
  /**
   * 这一夜的真实睡眠（HealthKit 旁路数据，见 `charts/sleep.ts`）。
   *
   * **有** → 用分期底色**替换**固定的灰蓝夜窗（23:00–07:00 是我们编的窗，别人测的
   * 分期才是事实）；**没有/解析不出** → 逐字回到旧的灰蓝夜窗，看板与没有这个
   * 功能时完全一致（计划 §7 降级铁律）。
   */
  sleeps?: SleepNight[];
  /** Optional HealthKit labels; no HR statistics or eligibility changes. */
  workouts?: Workout[];
  /**
   * HR 面板的细粒度数据（放大时由调用方按缩放跨度选档，见 `hrDetail.ts`）。
   * 缺省 = 用库里的 `hr_1min`。**只影响 HR 面板**：HRV 是窗口统计量，
   * 那 4 个面板永远用固定 5 min 窗，不跟着缩放换档。
   */
  hrDetail?: { mode: 'sec10' | 'beat'; line: Pair[]; lo?: Pair[]; hi?: Pair[] };
  /** 重新挂载时保留的缩放区间（epoch ms）—— 切分辨率不该把用户的缩放重置掉 */
  zoom?: TimeWindow;
}

/** 图例里额外要显示的信息（面板外自己画，不进 option） */
export interface DayPanelMeta {
  nHr: number;
  nHrv: number;
  nGated: number;
  /**
   * HR 波动带的值来自哪两列（只给调试用，界面不再写说明文字）：
   *   `p05p95` = 新数据有 `hr_p05/hr_p95`，tooltip 的 HR 行带「（lo–hi，p05–p95）」
   *   `minmax` = 旧数据回退，图上的带仍是 min/max，tooltip 只显示均值
   *   `detail` = 放大到 10 s / 逐拍档，带是桶内 min/max，tooltip 只显示均值
   */
  bandSource: 'p05p95' | 'minmax' | 'detail';
}

export function chartDayPanels(input: DayPanelInput): EcOption {
  const { t0, t1, gate, minNn } = input;
  const xmin = t0;
  const xmax = t1;

  // ---- 数据切片（只取用得到的列，避免无效载荷）----
  const dh = input.hr
    .filter((r) => r.t >= t0 && r.t < t1)
    .map((r) => ({
      ...r,
      mean_hr: num(r.mean_hr),
      min_hr: num(r.min_hr),
      max_hr: num(r.max_hr),
      // 新列，旧数据没有 → num() 给 null，后面回退 min_hr/max_hr
      p05: num(r.p05),
      p95: num(r.p95),
    }));

  const dhv = withGate(
    input.hrv.filter((r) => r.t >= t0 && r.t < t1),
    gate,
    minNn,
  );

  const series: Record<string, unknown>[] = [];

  // ---- 1. 心率：p05–p95 波动带（旧数据回退 min/max）+ 均值线 ----
  //
  // ## 带宽为什么用 p05–p95 而不是 min–max（2026-11-08 定稿）
  // min/max 是**极值**：一分钟里只要有一个检峰伪差，min_hr 就能掉到 20 bpm、
  // max_hr 冲到 200 bpm，画出来的"带"会宽得像数据坏了（本机实测：12433 个分钟桶里
  // 下沿 <40 bpm 的有 576 分钟，<25 的 21 分钟）。改成分钟内 5%/95% 分位后
  // 下沿 <40 只剩 64 分钟、<25 的 0 分钟，且不用重算历史就能靠数据重算修正。
  // 注意：这里**只改画什么，不改 min_hr/max_hr 的算法**。
  //
  // 两条 series 叠出这条带（ECharts 5 里面积只能靠 stack：base + 带宽）。
  // 两条**都** `tooltip.show=false`：同名两行、其中一行是"带宽"而不是上界的
  // 误读就是这么来的（原来两条都叫 `HR range`，值 47 和 16.95）。带的数值由
  // 均值线那一行代为显示（见下）。
  const detail = input.hrDetail;
  const bandLo = detail?.lo ?? pairs(dh, (r) => r.t, (r) => r.p05 ?? r.min_hr, GAP_MIN);
  const bandHi = detail?.hi ?? pairs(dh, (r) => r.t, (r) => r.p95 ?? r.max_hr, GAP_MIN);
  const bandDelta = bandLo.map((p, i) => {
    const a = p[1];
    const b = bandHi[i]?.[1] ?? null;
    return [p[0], a === null || b === null ? null : Math.round((b - a) * 100) / 100] as [number, number | null];
  });

  // 两条 band 系列不参与 lttb 采样：采样会破坏 stack 的对齐，面积就画歪了。
  series.push({
    name: 'HR 波动带',
    type: 'line',
    yAxisIndex: 0,
    stack: 'band',
    data: bandLo,
    symbol: 'none',
    showSymbol: false,
    lineStyle: { opacity: 0 },
    areaStyle: { opacity: 0 },
    silent: true,
    animation: false,
    tooltip: { show: false },
  });
  series.push({
    name: 'HR 波动带',
    type: 'line',
    yAxisIndex: 0,
    stack: 'band',
    data: bandDelta,
    symbol: 'none',
    showSymbol: false,
    lineStyle: { opacity: 0 },
    // 渐变波动带：上沿（p95）深、下沿（p05）浅，比一块平涂更像消费级健康 App
    areaStyle: {
      color: {
        type: 'linear',
        x: 0,
        y: 0,
        x2: 0,
        y2: 1,
        colorStops: [
          { offset: 0, color: 'rgba(220,76,70,.22)' },
          { offset: 1, color: 'rgba(220,76,70,.03)' },
        ],
      },
      opacity: 1,
    },
    silent: true,
    animation: false,
    tooltip: { show: false },
  });

  // 均值线是唯一的 HR tooltip 出口：
  // `[t, 均值, p05, p95]` 的第 2/3 维只给 tooltip 用（`encode.tooltip`），画线只用第 1 维，
  // 于是 tooltip 里 HR 只有**一行** `HR 54.0 bpm（47.0–64.0，p05–p95）`——名称、单位、
  // 区间、口径全在那一行里，卡片外面不需要再写任何解释文字（下面的 `axisTooltipText`
  // 负责拼这一行）。旧数据没有 p05/p95 → 退回 2 维 `[t, 均值]`，只显示均值，
  // **不拿 min/max 冒充 p05/p95**（回退的带照样画，只是不出区间）。
  const hrLine = detail?.line ?? pairs(dh, (r) => r.t, (r) => r.mean_hr, GAP_MIN);
  // 只有「绝大多数行都有 p05/p95」才敢让 tooltip 显示范围；混着旧数据就只显示均值。
  //
  // 不能用 `every()`：Rust 侧 `hr_1min` 每条记录的**最后一个分钟桶**可能因为
  // "末拍没有 RR → hr=NaN" 让 `hr_p05/hr_p95` 变 NaN。一天里只要有一个这样的点，
  // `every()` 就会让整天退回"只显示均值"，新口径等于白做。
  // 那几个缺的点由 band 自己单点回退（`r.p05 ?? r.min_hr`），视觉上没影响；
  // tooltip 在那几个点是 null，可接受。90% 这个比例只是"这一天基本用的是 p05/p95"的意思。
  const nP05 = dh.filter((r) => r.p05 != null && r.p95 != null).length;
  const bandAllP = !detail && nP05 >= Math.ceil(dh.length * 0.9);
  const hrData: unknown[] = bandAllP
    ? hrLine.map((p, i) => [p[0], p[1], bandLo[i]?.[1] ?? null, bandHi[i]?.[1] ?? null])
    : hrLine;
  const hrName = detail ? (detail.mode === 'sec10' ? 'HR（10 s）' : 'HR（逐拍）') : 'HR';
  series.push({
    name: hrName,
    type: 'line',
    yAxisIndex: 0,
    data: hrData,
    ...(bandAllP ? { encode: { x: 0, y: 1, tooltip: [1, 2, 3] } } : {}),
    itemStyle: { color: EC_COL.hr },
    lineStyle: { width: 1.6, color: EC_COL.hr },
    animation: false,
    ...perfOpts(hrData as [number, number | null][]),
  });

  // ---- 底色：高心率时段（琥珀）+ 夜窗（真实分期 / 固定灰蓝）----
  // markArea 不依赖系列数据，所以各用一条空数据的不可见系列承载；
  // 一条系列只能带一个 itemStyle，几种底色就要几条系列。
  const boutSpans = (input.bouts ?? [])
    .filter((b) => b.t1 > t0 && b.t0 < t1)
    .map((b) => ({ t0: Math.max(b.t0, t0), t1: Math.min(b.t1, t1) }));
  if (boutSpans.length) {
    series.push({
      name: '_bout',
      type: 'line',
      yAxisIndex: 0,
      data: [],
      silent: true,
      animation: false,
      markArea: markAreas(boutSpans, EC_COL.act, 0.18),
    });
  }

  // 夜窗：**有真实睡眠就画真实分期，没有就画固定的灰蓝 23–07**。
  //
  // 为什么不是"两套都画"：灰蓝窗是我们编的（那时没有睡眠标签），真实分期是别人测的；
  // 两个叠在一起，用户分不清哪块是数据、哪块是假设。所以是**替换**不是叠加。
  // 一条 `_sleep_<k>` 系列只带一种分期色（markArea 一条系列只能一个 itemStyle）。
  //
  // 层级：和原来的 `_night` 一样**不设 z**。试过 `z:1` 想把底色沉到 HR 波动带下面，
  // 实测与本文件其它系列**像素级相同** —— markArea 的层级不跟 series.z 走，
  // 所以别指望用 z 调"底色/数据"的叠放顺序（要改只能改画法）。
  // 底色能看清靠的是 `SLEEP_MARK_AREA` 里的透明度（见 charts/sleep.ts 的说明）。
  const nights = nightSpans(t0, t1);
  const sleepSpans = (input.sleeps ?? []).flatMap((s) => sleepStageSpans(s.segments, t0, t1));
  if (sleepSpans.length) {
    // 日视图里**不画「清醒」**（k=2）：它只出现在睡眠窗内、常常只有几分钟，
    // 铺成整列底色会和「高心率时段」的琥珀带撞色（两个都是竖向色带），
    // 而"夜里醒了几次"这件事本来就在夜间页的分期阶梯图里说清楚了。
    const drawOrder: SleepK[] = [0, 1, 3, 4, 5];
    for (const k of drawOrder) {
      const spans = sleepSpans.filter((s) => s.k === k);
      if (!spans.length) continue;
      const style = SLEEP_MARK_AREA[k];
      series.push({
        name: `_sleep_${k}`,
        type: 'line',
        yAxisIndex: 0,
        data: [],
        silent: true,
        animation: false,
        markArea: markAreas(spans, style.color, style.opacity),
      });
    }
  }
  // Only the corresponding estimated night is replaced by real stages.
  const fallbackNights = nights.filter((n) => !sleepSpans.some((s) => s.t1 > n.t0 && s.t0 < n.t1));
  if (fallbackNights.length) {
    series.push({
      name: '_night',
      type: 'line',
      yAxisIndex: 0,
      data: [],
      silent: true,
      animation: false,
      markArea: markAreas(fallbackNights, '#64748B', 0.1),
    });
  }

  // ---- 2~4. 三个 HRV 指标：过门实线 + 未过门空心圈 ----
  // 显示名单独写（列名 `dfa_a1` 大写后是 `DFA_A1`，和图例/纵轴上的 `DFA α1` 对不上，
  // 而图例项要和 series.name 逐字相同才能点选）。
  const specs: { col: 'rmssd' | 'sdnn' | 'dfa_a1'; name: string; yi: number; color: string; nd: number }[] = [
    { col: 'rmssd', name: 'RMSSD', yi: 1, color: EC_COL.rmssd, nd: 1 },
    { col: 'sdnn', name: 'SDNN', yi: 2, color: EC_COL.sdnn, nd: 1 },
    { col: 'dfa_a1', name: 'DFA α1', yi: 3, color: EC_COL.dfa, nd: 3 },
  ];
  for (const { col, name, yi, color, nd } of specs) {
    const d = dhv
      .filter((r) => r[col] != null)
      .map((r) => ({ t: r.t, v: roundN(r[col], nd), gate: r.gate }));
    const g = d.filter((r) => r.gate);
    const u = d.filter((r) => !r.gate);
    const data = pairs(g, (r) => r.t, (r) => r.v, HRV_GAP_MIN);
    series.push({
      name,
      type: 'line',
      yAxisIndex: yi,
      data,
      itemStyle: { color },
      lineStyle: { width: 1.5, color },
      animation: false,
      ...perfOpts(data),
    });
    if (u.length) {
      series.push({
        name: name + '（未过门）',
        type: 'scatter',
        yAxisIndex: yi,
        data: u.map((r) => [r.t, r.v]),
        symbol: 'circle',
        symbolSize: 4,
        itemStyle: {
          color: 'transparent',
          borderColor: EC_COL.mute,
          borderWidth: 1,
          opacity: 0.75,
        },
        animation: false,
      });
    }
  }

  // DFA α1 = 1.0 参考线（挂在 3 号面板的折线系列上）
  const dfaLine = series.find((s) => s['yAxisIndex'] === 3 && s['type'] === 'line');
  if (dfaLine) {
    dfaLine['markLine'] = {
      silent: true,
      symbol: 'none',
      lineStyle: { color: EC_COL.mute, type: 'dashed', width: 1 },
      data: [{ yAxis: 1.0 }],
      label: { show: false },
    };
  }

  // ---- 5. DC 与 AC 同栏 ----
  const db = dhv
    .filter((r) => r.dc_ms != null && r.ac_ms != null)
    .map((r) => ({ t: r.t, dc: roundN(r.dc_ms, 1), ac: roundN(r.ac_ms, 1) }));
  const dcData = pairs(db, (r) => r.t, (r) => r.dc, 20);
  const acData = pairs(db, (r) => r.t, (r) => r.ac, 20);
  series.push({
    name: 'DC',
    type: 'line',
    yAxisIndex: 4,
    data: dcData,
    itemStyle: { color: EC_COL.dc },
    lineStyle: { width: 1.4, color: EC_COL.dc },
    animation: false,
    ...perfOpts(dcData),
  });
  series.push({
    name: 'AC',
    type: 'line',
    yAxisIndex: 4,
    data: acData,
    itemStyle: { color: EC_COL.ac },
    lineStyle: { width: 1.4, color: EC_COL.ac },
    animation: false,
    ...perfOpts(acData),
  });

  // ⚠️ 每一步都必须成对：xAxisIndex 跟 yAxisIndex 走，否则 ECharts 静默空白
  for (const s of series) {
    s['xAxisIndex'] = (s['yAxisIndex'] as number | undefined) ?? 0;
  }

  const xAxis = GRIDS.map((_, i) => {
    const ax: Record<string, unknown> = {
      type: 'time',
      gridIndex: i,
      min: xmin,
      max: xmax,
      minInterval: 1000,
      boundaryGap: false,
      axisLine: { lineStyle: { color: '#E2E8F0' } },
      splitLine: { show: true, lineStyle: { color: '#F1F5F9' } },
    };
    ax['axisLabel'] =
      i < GRIDS.length - 1
        ? { show: false }
        : {
            formatter: (ms: number) => {
              const local = shLocal(ms);
              if ((ms + SH_OFFSET_MS) % DAY_MS === 0) return `${local.slice(5, 10)}\n00:00`;
              const sec = Math.floor((ms % 60_000) / 1000);
              return sec ? `${local.slice(11)}:${String(sec).padStart(2, '0')}` : local.slice(11);
            },
            fontSize: 10,
            color: '#64748B',
            hideOverlap: true,
          };
    return ax;
  });

  const bands = workoutBands(input.workouts, t0, t1);
  const hasVisibleWorkout = !input.zoom || bands.some(b => b.t0 < input.zoom!.endValue && b.t1 > input.zoom!.startValue);
  if (bands.length) series.push(workoutSeries(bands));

  const yAxis = Y_NAMES.map((name, i) => ({
    ...(i === 0 && bands.length && hasVisibleWorkout ? {
      min: (extent: { min: number; max: number }) => extent.min - Math.max(20, (extent.max - extent.min) * 0.35),
    } : {}),
    gridIndex: i,
    name,
    nameLocation: 'middle',
    nameGap: 46,
    nameRotate: 90,
    nameTextStyle: { fontSize: 10, color: '#64748B' },
    scale: true,
    splitLine: { lineStyle: { color: '#F1F5F9', type: [3, 4] } },
    axisLabel: { fontSize: 9, color: '#64748B' },
  }));

  // 切分辨率会重新挂载 option（notMerge），把当前缩放区间带上，否则用户的缩放被重置
  const zoomCfg = input.zoom ? { startValue: input.zoom.startValue, endValue: input.zoom.endValue } : {};
  const dataZoom = [
    {
      type: 'inside',
      xAxisIndex: [0, 1, 2, 3, 4],
      filterMode: 'none',
      // 最少看 30 s（< 5 min 时 HR 面板自动切逐拍，见 hrDetail.ts），最多 24 h
      minValueSpan: MIN_DAY_SPAN,
      maxValueSpan: DAY_MS,
      moveOnMouseMove: false,
      throttle: 30,
      ...zoomCfg,
    },
    {
      type: 'slider',
      xAxisIndex: [0, 1, 2, 3, 4],
      bottom: 4,
      height: 16,
      filterMode: 'none',
      showDetail: false,
      minValueSpan: MIN_DAY_SPAN,
      maxValueSpan: DAY_MS,
      brushSelect: false,
      borderColor: '#E2E8F0',
      backgroundColor: '#F8FAFC',
      fillerColor: 'rgba(13, 148, 136, 0.12)',
      handleStyle: { color: '#FFFFFF', borderColor: '#0D9488' },
      dataBackground: {
        lineStyle: { color: '#CBD5E1', width: 1 },
        areaStyle: { color: '#EEF2F6' },
      },
      ...zoomCfg,
    },
  ];

  return {
    animation: false,
    grid: GRIDS.map((g) => ({ ...g, left: 74, right: 18 })),
    xAxis,
    yAxis,
    axisPointer: { link: [{ xAxisIndex: 'all' }], label: { show: false } },
    // 图例**按面板顺序**排（HR → RMSSD → SDNN → DFA α1 → DC → AC），并且放在顶部：
    // 用户原来的疑问是"HR 的图在最上面、图例却只有最下面那一栏的 DC/AC，顺序对不上"。
    // 现在从上到下读面板、从左到右读图例是同一个顺序。
    // 波动带（两条同名 'HR 波动带'）**不进图例**：它不是一个可以单独看/关的数据系列，
    // 进了图例只会让人问"这又是什么"。它的数值已经并由 HR 那一行显示。
    legend: {
      data: [hrName, 'RMSSD', 'SDNN', 'DFA α1', 'DC', 'AC'],
      top: 2,
      left: 'center',
      itemWidth: 12,
      itemHeight: 8,
      itemGap: 12,
      textStyle: { fontSize: 11, color: '#334155' },
    },
    // 行文案自己拼（tooltip.formatter 函数式）：每行「名称 + 数值 + 单位」，
    // HR 那一行额外带波动带的区间与口径。这样名称/单位/区间都在 tooltip 里，
    // 不需要在卡片外面再写一行小字解释。band series 仍然 `tooltip.show=false`，
    // 所以不存在重复行（具体格式见下方 `axisTooltipText`）。
    tooltip: {
      trigger: 'axis',
      axisPointer: { type: 'line', lineStyle: { color: '#CBD5E1', type: 'dashed' } },
      confine: true,
      backgroundColor: 'rgba(255,255,255,0.98)',
      borderColor: '#E2E8F0',
      borderWidth: 1,
      padding: [8, 12],
      textStyle: { color: '#0F172A', fontSize: 12 },
      extraCssText: 'box-shadow:0 10px 28px rgba(15,23,42,.10);border-radius:10px;',
      formatter: axisTooltipText,
    },
    dataZoom,
    series,
  };
}

/** 计算这张图的元信息（图注用：多少点、多少窗过门、波动带用的哪两列） */
export function dayPanelMeta(input: DayPanelInput): DayPanelMeta {
  const start = input.zoom?.startValue ?? input.t0;
  const end = input.zoom?.endValue ?? input.t1;
  const hr = input.hr.filter((r) => r.t >= start && r.t < end);
  const hv = withGate(
    input.hrv.filter((r) => r.t >= start && r.t < end),
    input.gate,
    input.minNn,
  );
  // 波动带口径：90% 以上的点有 p05/p95 就算 9 成区间，否则算 min/max（和 chartDayPanels 同一个判据）
  const nP05 = hr.filter((r) => r.p05 != null && r.p95 != null).length;
  const bandSource: DayPanelMeta['bandSource'] = input.hrDetail
    ? 'detail'
    : nP05 >= Math.ceil(hr.length * 0.9)
      ? 'p05p95'
      : 'minmax';
  return { nHr: hr.length, nHrv: hv.length, nGated: hv.filter((r) => r.gate).length, bandSource };
}

function num(v: number | null | undefined): number | null {
  return v == null || !Number.isFinite(v) ? null : v;
}

/** formatter 里拿到的是 unknown（params 的形状由 ECharts 决定），单独做一个安全转换 */
function asNum(v: unknown): number | null {
  if (v == null) return null;
  const n = typeof v === 'number' ? v : Number(v);
  return Number.isFinite(n) ? n : null;
}

/** tooltip 行的单位：按 series 名判断（`HR（10 s）` 这类带后缀的名字靠前缀命中） */
function tooltipUnit(name: string): string {
  if (name.startsWith('HR')) return 'bpm';
  if (name.startsWith('DFA')) return ''; // α1 无量纲
  return 'ms'; // RMSSD / SDNN / DC / AC（含它们的「未过门」圈）
}

/** 数值精度：DFA α1 保留两位（口径精度 ~0.01），其余一位 */
function tooltipNum(name: string, v: number): string {
  return name.startsWith('DFA') ? v.toFixed(2) : v.toFixed(1);
}

/**
 * axis tooltip 的一行：`<彩色圆点><名称>  <数值> <单位>`。
 * HR 行的数据是 `[t, 均值, 下沿, 上沿]`（只有分位档才是 4 维），
 * 于是多接一段 `（47.0~64.0）`；旧数据 / 10 s / 逐拍档是 2 维，只出均值。
 * 文案只写"小的~大的"，不写统计口径（用户明确不要 p05/p95 这种术语）。
 */
function tooltipRow(p: Record<string, unknown>): string | null {
  const name = String(p['seriesName'] ?? '');
  // `_bout` / `_night` 是底色承载 series（空数据），不参与行
  if (!name || name.startsWith('_')) return null;
  const v = p['value'];
  if (!Array.isArray(v) || v.length < 2) return null;
  const mean = asNum(v[1]);
  if (mean === null) return null;
  const marker = typeof p['marker'] === 'string' ? p['marker'] : '';
  const unit = tooltipUnit(name);
  const head = `${marker}${name}  ${tooltipNum(name, mean)}${unit ? ' ' + unit : ''}`;
  if (name.startsWith('HR') && v.length >= 4) {
    const lo = asNum(v[2]);
    const hi = asNum(v[3]);
    if (lo !== null && hi !== null) {
      return `${head}（${lo.toFixed(1)}~${hi.toFixed(1)}）`;
    }
  }
  return head;
}

/** 表头时刻：`YYYY-MM-DD hh:mm`；不在整分（逐拍/10 s 档）时补 `:ss` */
function tooltipTime(p: Record<string, unknown>): string {
  const v = p['value'];
  // 优先用**数据点自己的**时间戳（`value[0]`），不要用 `axisValue`：
  // 后者在某些 ECharts 版本/配置下是"指针时间"，会和右侧数值差一分钟
  // （线上实测：表头 14:55:00，而 47/16.95 其实是 14:56 那一点的数）。
  const ms = (Array.isArray(v) ? asNum(v[0]) : null) ?? asNum(p['axisValue']);
  if (ms === null) return '';
  const sec = Math.floor((ms % 60_000) / 1000);
  return sec ? `${shLocal(ms)}:${String(sec).padStart(2, '0')}` : shLocal(ms);
}

/** tooltip.formatter：第一行时刻，后面每行一个指标（顺序 = params 顺序 = 面板顺序） */
function axisTooltipText(raw: unknown): string {
  const list = (Array.isArray(raw) ? raw : [raw]) as Record<string, unknown>[];
  if (!list.length) return '';
  const rows = list.map(tooltipRow).filter((s): s is string => s !== null);
  if (!rows.length) return '';
  return [tooltipTime(list[0]!), ...rows].join('<br/>');
}

function roundN(v: number | null, nd: number): number | null {
  if (v == null || !Number.isFinite(v)) return null;
  const k = 10 ** nd;
  return Math.round(v * k) / k;
}

/** 夜窗文案（23:00 → 07:00） */
export const NIGHT_LABEL = `${String(NIGHT_START).padStart(2, '0')}:00 → ${String(NIGHT_END).padStart(2, '0')}:00`;
