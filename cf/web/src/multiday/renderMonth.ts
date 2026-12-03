/**
 * 月视图渲染：
 *   1. 月度总览横幅 + 4 张核心英雄卡（静息 HR / 静息 RMSSD / 睡眠或夜间 HR / 佩戴与活动）
 *   2. 左侧语义染色月历（裁掉开篇全空周、附佩戴条与锻炼点）+ 右侧悬停快览与「值得留意」清单
 *   3. 直接可见的「本月逐日趋势」（IQR 胶囊 + 样本加权点 + 琥珀低覆盖警示 + 7d 滚动中位）
 *   4. 直接可见的「24 小时昼夜节律画像」（按钟点 HR 与 静息/全窗 RMSSD）
 *   5. 折叠区「进阶统计与周对比」（6 项月中位 / ISO 周聚合 / 周内节律）
 */
import { disposeChart, errorOption, mountChart } from '../charts';
import { DAY_MS, SH_OFFSET_MS } from '../charts/theme';
import { workoutLabel } from '../charts/workout';
import type { BarAgg } from './queries';
import { DOW_CN, METRICS, addDays, dowCn, dowOf, weekStartOf } from './queries';
import type { MonthModel } from './model';
import { FAMILY_HEX, esc, fmt, fmtSigned, footLine, must, rgba, tierBg } from './ui';
import { monthTrendOption } from './charts/trend';
import { circadianHrOption, circadianHrvOption } from './charts/circadian';

export interface MonthRenderOpts {
  hrefDay: (day: string) => string;
  /** 当前锚点日（日历焦点环 / 周柱高亮 / 趋势竖线）；不在本月则忽略 */
  focusDay?: string;
  /** 图表点击某天时的跳转钩子 */
  onNavigateDay?: (day: string) => void;
}

function fmtSleepShort(min: number | null | undefined): string {
  if (min == null || !Number.isFinite(min) || min <= 0) return '—';
  const t = Math.round(min);
  const h = Math.floor(t / 60);
  const m = t % 60;
  return h ? `${h}h${String(m).padStart(2, '0')}m` : `${m}m`;
}

function navDay(day: string, opts: MonthRenderOpts): void {
  if (opts.onNavigateDay) {
    opts.onNavigateDay(day);
    return;
  }
  window.location.href = opts.hrefDay(day);
}

export function renderMonth(m: MonthModel, opts: MonthRenderOpts): void {
  renderMonthBanner(m);
  renderMonthHero(m);
  renderCalendar(m, opts);
  renderDayPreview(m, opts, pickPreviewDay(m, opts.focusDay));
  renderNotableDays(m, opts);
  renderTrend(m, opts);
  renderCircadian(m);
  renderMonthKpis(m);
  renderIsoWeeks(m, opts);
  renderWeekday(m, opts);
  renderMonthFoot(m);
}

function pickPreviewDay(m: MonthModel, focusDay?: string): string {
  if (focusDay && m.dates.includes(focusDay)) return focusDay;
  const lastWorn = m.days.slice().reverse().find((d) => d.wearing);
  return lastWorn?.day ?? m.dates[m.dates.length - 1] ?? '';
}

function renderMonthBanner(m: MonthModel): void {
  const el = document.querySelector('#month-banner');
  if (!el) return;
  const pill =
    m.stats.valid > 0
      ? `<span class="md-pill ok">有效 ${m.stats.valid}/${m.stats.elapsedDays || m.stats.days} 天</span>`
      : m.stats.wearing > 0
        ? `<span class="md-pill warn">无有效日（覆盖均 &lt;12h）</span>`
        : `<span class="md-pill">无记录</span>`;
  el.innerHTML = `<div class="md-banner-text">${esc(m.humanSummary)}</div>${pill}`;
}

function renderMonthHero(m: MonthModel): void {
  const host = document.querySelector('#month-hero');
  if (!host) return;
  const kpi = (key: string) => m.monthKpi.find((k) => k.key === key);
  const hr = kpi('rest_hr');
  const hrv = kpi('rest_rmssd');
  const prev = m.prevMonthSummary;

  const hrDeltaTxt =
    prev.restHrDelta != null
      ? `较上月 ${fmtSigned(prev.restHrDelta, 1)} bpm`
      : prev.prevValid > 0
        ? `上月有效 ${prev.prevValid} 天`
        : `${hr?.n ?? 0} 天有效`;
  const hrvDeltaTxt =
    prev.restRmssdDelta != null
      ? `较上月 ${fmtSigned(prev.restRmssdDelta, 1)} ms`
      : `${m.distWindowN} 个静息窗`;

  const nightHrs = m.days.filter((d) => d.valid && d.nightHr != null).map((d) => d.nightHr!);
  const nightHrMed = nightHrs.length ? nightHrs.slice().sort((a, b) => a - b)[nightHrs.length >> 1]! : null;
  const rsps = m.days.filter((d) => d.valid && d.rsp != null).map((d) => d.rsp!);
  const rspMed = rsps.length ? rsps.slice().sort((a, b) => a - b)[rsps.length >> 1]! : null;

  let c3Html = '';
  if (m.sleepSummary.nights > 0) {
    const deep = m.sleepSummary.medianDeepMin != null ? `深睡 ${Math.round(m.sleepSummary.medianDeepMin)}m` : '';
    const rem = m.sleepSummary.medianRemMin != null ? `REM ${Math.round(m.sleepSummary.medianRemMin)}m` : '';
    const nhr = nightHrMed != null ? `夜间 HR ${nightHrMed.toFixed(1)} bpm` : '';
    const sub = [deep, rem, nhr].filter(Boolean).join(' · ') || 'HealthKit 夜间睡眠中位';
    c3Html = `
      <article class="md-hero-card compact" style="--hc:${FAMILY_HEX.dc}">
        <div class="md-hc-head"><span class="md-hc-title"><i class="md-hc-dot"></i>夜间睡眠</span><span class="md-hc-pill">${m.sleepSummary.nights} 晚</span></div>
        <div class="md-hc-val">${esc(fmtSleepShort(m.sleepSummary.medianTstMin))}</div>
        <div class="md-hc-sub" title="${esc(sub)}">${esc(sub)}</div>
      </article>`;
  } else {
    const sub = rspMed != null ? `夜间呼吸率中位 ${rspMed.toFixed(1)} bpm` : '00:00–06:00 固定夜窗中位';
    c3Html = `
      <article class="md-hero-card compact" style="--hc:${FAMILY_HEX.dc}">
        <div class="md-hc-head"><span class="md-hc-title"><i class="md-hc-dot"></i>夜间心率</span><span class="md-hc-pill">${nightHrs.length} 夜有效</span></div>
        <div class="md-hc-val">${fmt(nightHrMed, 1)}${nightHrMed != null ? '<small>bpm</small>' : ''}</div>
        <div class="md-hc-sub">${esc(sub)}</div>
      </article>`;
  }

  const streakTxt = m.stats.longestStreak ? `最长连续 ${m.stats.longestStreak.days} 天` : '暂无连续记录';
  const actTxt =
    m.workoutCount > 0
      ? `${streakTxt} · ${m.workoutCount} 次锻炼（${m.workoutTotalMin}m）`
      : `${streakTxt} · 覆盖中位 ${fmt(m.stats.medianCoveragePct, 0)}%`;

  host.innerHTML = `
    <article class="md-hero-card compact" style="--hc:${FAMILY_HEX.hr}">
      <div class="md-hc-head"><span class="md-hc-title"><i class="md-hc-dot"></i>静息心率</span><span class="md-hc-pill">${esc(hrDeltaTxt)}</span></div>
      <div class="md-hc-val">${fmt(hr?.median, 1)}${hr?.median != null ? '<small>bpm</small>' : ''}</div>
      <div class="md-hc-sub">典型范围 ${fmt(hr?.q1, 1)}–${fmt(hr?.q3, 1)} bpm</div>
    </article>
    <article class="md-hero-card compact" style="--hc:${FAMILY_HEX.hrv}">
      <div class="md-hc-head"><span class="md-hc-title"><i class="md-hc-dot"></i>静息 RMSSD</span><span class="md-hc-pill">${esc(hrvDeltaTxt)}</span></div>
      <div class="md-hc-val">${fmt(hrv?.median, 1)}${hrv?.median != null ? '<small>ms</small>' : ''}</div>
      <div class="md-hc-sub">典型范围 ${fmt(hrv?.q1, 1)}–${fmt(hrv?.q3, 1)} ms</div>
    </article>
    ${c3Html}
    <article class="md-hero-card compact" style="--hc:${FAMILY_HEX.sdnn}">
      <div class="md-hc-head"><span class="md-hc-title"><i class="md-hc-dot"></i>佩戴与活动</span><span class="md-hc-pill">${m.stats.wearing}/${m.stats.elapsedDays || m.stats.days} 有记录</span></div>
      <div class="md-hc-val">${m.stats.valid}<small>天有效</small></div>
      <div class="md-hc-sub" title="${esc(actTxt)}">${esc(actTxt)}</div>
    </article>
  `;
}

// ---------------------------------------------------------------- 1. 日级四态日历

function renderCalendar(m: MonthModel, opts: MonthRenderOpts): void {
  const def = METRICS[m.calMetric];
  const color = FAMILY_HEX[def.family];
  const ref = m.stats.ref;
  const digits = def.digits;
  const unit = def.unit ? ` ${esc(def.unit)}` : '';

  // 如果整月开篇连续几周都在首条历史记录之前，裁掉整行空白周，只保留一句紧凑提示
  let startDate = `${m.month}-01`;
  let trimmedBeforeText = '';
  if (m.firstEverDay && m.firstEverDay.startsWith(m.month + '-')) {
    const firstWeekMon = weekStartOf(m.firstEverDay);
    if (firstWeekMon > startDate) {
      startDate = firstWeekMon;
      const lastPre = addDays(firstWeekMon, -1);
      trimmedBeforeText = `本月 1 日至 ${Number(lastPre.slice(8))} 日尚无佩戴记录`;
    }
  }

  const visibleDates = m.dates.filter((d) => d >= startDate);
  const pad = dowOf(startDate);
  const cells: string[] = [];
  for (let i = 0; i < 7; i++) cells.push(`<div class="md-cal-dow">周${DOW_CN[i]}</div>`);
  for (let i = 0; i < pad; i++) cells.push('<div class="md-cal-cell pad"></div>');

  const byDay = new Map(m.days.map((d) => [d.day, d]));
  for (const day of visibleDates) {
    const d = byDay.get(day)!;
    const n = Number(day.slice(8));
    const focus = opts.focusDay === day ? ' focus' : '';
    const current = focus ? ' aria-current="date"' : '';
    const hasWorkout = (m.workoutsByDay.get(day)?.length ?? 0) > 0;
    const wDot = hasWorkout ? '<i class="md-cwdot" title="当天有锻炼记录"></i>' : '';

    if (m.firstEverDay && day < m.firstEverDay) {
      cells.push(
        `<div class="md-cal-cell pre${focus}"${current} data-cal-day="${day}" title="${day} · 记录开始前（首条记录 ${m.firstEverDay}）">` +
          `<span class="md-cd">${n}</span></div>`,
      );
      continue;
    }
    if (m.lastEverDay && day > m.lastEverDay) {
      cells.push(
        `<div class="md-cal-cell post${focus}"${current} data-cal-day="${day}" title="${day} · 记录结束后（最后一条 ${m.lastEverDay}）">` +
          `<span class="md-cd">${n}</span></div>`,
      );
      continue;
    }
    if (!d.wearing) {
      cells.push(
        `<div class="md-cal-cell none${focus}"${current} data-cal-day="${day}" title="${day} 无佩戴记录">` +
          `<span class="md-cd">${n}</span><span class="md-cv">·</span></div>`,
      );
      continue;
    }
    const href = esc(opts.hrefDay(day));
    const v = m.calValues.get(day) ?? null;
    const covPct = d.coverageH == null ? 0 : Math.min(100, Math.round((d.coverageH / 24) * 100));
    const covBar = `<span class="md-cbar"><i style="width:${covPct}%;background:${d.valid ? color : FAMILY_HEX.amber}"></i></span>`;

    if (v == null) {
      const why = d.valid ? `${def.label}不可算（${def.caliber}）` : `覆盖 ${fmt(d.coverageH, 1)} h < 12 h（不计入统计）`;
      const label = esc(`${day} · ${why} · 查看日图`);
      cells.push(
        `<a class="md-cal-cell low${focus}"${current} data-cal-day="${day}" href="${href}" aria-label="${label}" title="${label}">` +
          `<div class="md-c-top"><span class="md-cd">${n}</span>${wDot}</div><span class="md-cv">—</span>${covBar}</a>`,
      );
      continue;
    }
    const tier = tierBg(v, ref.q1, ref.q3, color);
    const gateLow = d.restFrac != null && d.restFrac < 0.3;
    const lowCov = !d.valid ? ' lowcov' : '';
    const markCov = m.calMetric === 'coverage';
    const best = markCov && m.stats.best?.day === day ? ' best' : '';
    const worst = markCov && m.stats.worst?.day === day ? ' worst' : '';
    const gateText = d.restFrac == null ? '—' : `${fmt(d.restFrac * 100, 0)}%`;
    const label = esc(
      `${day} 周${DOW_CN[dowOf(day)]} · ${def.label} ${fmt(v, digits)} ${def.unit} · ` +
        `覆盖 ${fmt(d.coverageH, 1)} h${d.valid ? '' : '（<12 h）'} · 静息门通过率 ${gateText} · 查看日图`,
    );
    cells.push(
      `<a class="md-cal-cell has${lowCov}${gateLow ? ' gatelow' : ''}${focus}${best}${worst}"${current} ` +
        `data-cal-day="${day}" href="${href}" ${tier.bg ? `style="background-color:${tier.bg}" ` : ''}aria-label="${label}" title="${label}">` +
        `<div class="md-c-top"><span class="md-cd">${n}</span>${wDot}</div>` +
        `<span class="md-cv">${fmt(v, digits)}${tier.mark}</span>${covBar}</a>`,
    );
  }

  const legend =
    `<div class="md-cal-legend">` +
    (ref.q1 != null && ref.q3 != null
      ? `<span class="md-lg-item"><i class="md-lg-swatch" style="background:${rgba(color, 0.14)}"></i>偏低` +
        `<i class="md-lg-swatch" style="background:${rgba(color, 0.30)}"></i>典型` +
        `<i class="md-lg-swatch" style="background:${rgba(color, 0.52)}"></i>偏高</span>`
      : '') +
    `<span class="md-lg-item"><i class="md-lg-swatch low"></i>覆盖 &lt;12h 或不可算</span>` +
    `<span class="md-lg-item"><i class="md-lg-swatch none"></i>无记录</span>` +
    (cells.some((c) => c.includes('md-cwdot'))
      ? `<span class="md-lg-item"><i class="md-lg-dot work"></i>含锻炼记录</span>`
      : '') +
    `</div>`;

  must('#month-summary').innerHTML =
    `<div class="md-summary-main"><span>${esc(def.label)} · 本月中位</span>` +
    `<strong>${fmt(ref.value, digits)}${ref.value != null && unit ? ` <small>${unit.trim()}</small>` : ''}</strong></div>` +
    `<div class="md-summary-item"><b>${ref.n}</b> 天参与统计<br>` +
    `<span>有记录 ${m.stats.wearing}/${m.stats.elapsedDays || m.stats.days} · 有效 ${m.stats.valid} 天</span></div>`;

  const trimNote = trimmedBeforeText ? `<div class="md-cal-trim">${esc(trimmedBeforeText)}</div>` : '';
  const calHost = must('#month-calendar');
  calHost.innerHTML = `${trimNote}<div class="md-cal">${cells.join('')}</div>${legend}`;

  for (const el of calHost.querySelectorAll<HTMLElement>('[data-cal-day]')) {
    const d = el.dataset.calDay;
    if (!d) continue;
    el.addEventListener('mouseenter', () => renderDayPreview(m, opts, d));
    el.addEventListener('focus', () => renderDayPreview(m, opts, d));
  }
}

// ---------------------------------------------------------------- 2. 右侧当日快览 + 值得留意

function renderDayPreview(m: MonthModel, opts: MonthRenderOpts, day: string): void {
  const host = document.querySelector('#month-day-preview');
  if (!host) return;
  const d = m.days.find((x) => x.day === day);
  if (!d) {
    host.innerHTML = `<div class="md-empty">悬停或选择日历中的日期</div>`;
    return;
  }
  const sleep = m.sleepByDay.get(day);
  const workouts = m.workoutsByDay.get(day) ?? [];
  const covPct = d.coverageH == null ? 0 : Math.min(100, Math.round((d.coverageH / 24) * 100));

  if (!d.wearing) {
    host.innerHTML = `
      <div class="md-dp-head">
        <div><strong>${day}</strong><span>周${dowCn(day)}</span></div>
        <span class="md-pill">无记录</span>
      </div>
      <div class="md-dp-empty">这一天没有佩戴心电设备记录。</div>`;
    return;
  }

  const sleepTxt = fmtSleepShort(sleep?.tstMin);
  const wTags = workouts.map((w) => `<span class="md-tag work">${esc(workoutLabel(w.activityType))} ${Math.round(w.durationS / 60)}m</span>`).join('');
  const statusPill = d.valid
    ? `<span class="md-pill ok">有效日 · ${fmt(d.coverageH, 1)}h</span>`
    : `<span class="md-pill warn">不足 12h · ${fmt(d.coverageH, 1)}h</span>`;

  host.innerHTML = `
    <div class="md-dp-head">
      <div><strong>${day}</strong><span>周${dowCn(day)}</span></div>
      ${statusPill}
    </div>
    <div class="md-dp-bar"><i style="width:${covPct}%;background:${d.valid ? FAMILY_HEX.hrv : FAMILY_HEX.amber}"></i></div>
    <div class="md-dp-grid">
      <div class="md-dp-item"><span>静息 HR</span><b>${fmt(d.restHr, 1)} <small>bpm</small></b></div>
      <div class="md-dp-item"><span>静息 RMSSD</span><b>${fmt(d.restRmssd, 1)} <small>ms</small></b></div>
      <div class="md-dp-item"><span>夜间 HR</span><b>${fmt(d.nightHr, 1)} <small>bpm</small></b></div>
      <div class="md-dp-item"><span>${sleepTxt !== '—' ? '夜间睡眠' : '静息 SDNN'}</span><b>${sleepTxt !== '—' ? esc(sleepTxt) : `${fmt(d.restSdnn, 1)} <small>ms</small>`}</b></div>
    </div>
    ${wTags ? `<div class="md-dp-tags">${wTags}</div>` : ''}
    <a class="md-dp-link" href="${esc(opts.hrefDay(day))}">查看当日完整波形与五联图 →</a>`;
}

function renderNotableDays(m: MonthModel, opts: MonthRenderOpts): void {
  const host = document.querySelector('#month-notable');
  if (!host) return;
  if (!m.notableDays.length) {
    host.innerHTML = `<div class="md-empty">本月暂无可重点提示的日期（需 ≥3 个有效日或低覆盖日）</div>`;
    return;
  }
  host.innerHTML = `<div class="md-notable-list">${m.notableDays
    .map(
      (n) => `
      <a class="md-notable-item ${n.tone}" href="${esc(opts.hrefDay(n.day))}">
        <div class="md-nb-top">
          <b>${n.day.slice(5)} 周${dowCn(n.day)}</b>
          <span class="md-nb-badge ${n.tone}">${esc(n.tag)}</span>
        </div>
        <div class="md-nb-detail">${esc(n.detail)}</div>
      </a>`,
    )
    .join('')}</div>`;
}

// ---------------------------------------------------------------- 3. 本月逐日趋势（直接可见）

function renderTrend(m: MonthModel, opts: MonthRenderOpts): void {
  const def = METRICS[m.trendMetric];
  const el = must('#chart-month-trend');
  const focusT = opts.focusDay ? Date.parse(`${opts.focusDay}T12:00:00+08:00`) : null;
  const distArr = m.dist[m.trendMetric];
  const boxes = m.trendPoints.map((p) => {
    const idx = m.dates.indexOf(p.day);
    return idx >= 0 ? (distArr?.[idx] ?? null) : null;
  });
  try {
    const chart = mountChart(
      el,
      monthTrendOption({
        points: m.trendPoints,
        lowCovPoints: m.lowCovTrendPoints,
        roll: m.trendRoll,
        boxes,
        t0: m.t0,
        t1: m.t1,
        label: def.label,
        unit: def.unit,
        digits: def.digits,
        family: def.family,
        band: m.trendBand,
        monthMedian: m.trendMonthMedian,
        height: 290,
        focusT,
      }),
    );
    chart.resize();

    const allPts = [...m.trendPoints, ...m.lowCovTrendPoints];
    const zr = chart.getZr();
    zr.off('click');
    zr.on('click', (ev: { offsetX: number; offsetY: number }) => {
      if (!chart.containPixel({ gridIndex: 0 }, [ev.offsetX, ev.offsetY])) return;
      const v = chart.convertFromPixel({ gridIndex: 0 }, [ev.offsetX, ev.offsetY]);
      const ts = Array.isArray(v) ? Number(v[0]) : Number(v);
      if (!Number.isFinite(ts)) return;
      let best: string | null = null;
      let bestDiff = 14 * 3_600_000;
      for (const p of allPts) {
        const diff = Math.abs(p.t - ts);
        if (diff < bestDiff) {
          bestDiff = diff;
          best = p.day;
        }
      }
      if (best) navDay(best, opts);
    });
  } catch (e) {
    mountChart(el, errorOption(String((e as Error).message))).resize();
  }
  const note = document.querySelector('#month-trend-note');
  if (note) {
    const bandTxt = m.trendBand
      ? `60d 参考带 ${fmt(m.trendBand.q1, def.digits)}–${fmt(m.trendBand.q3, def.digits)} ${def.unit}（n=${m.trendBand.n}）`
      : `60d 个人基线需 30 有效日（此前 ${m.trendBaseN} 天），暂以虚线标本月有效日中位`;
    note.textContent =
      `指标 = ${def.label}${def.unit ? `（${def.unit}）` : ''} · 竖条 = 日内 IQR · 7d 滚动中位只算有效日（≥12h）；` +
      `${m.lowCovTrendPoints.length ? `琥珀列（${m.lowCovTrendPoints.length} 天）为覆盖 <12h 提示，不进统计 · ` : ''}${bandTxt}。`;
  }
}

// ---------------------------------------------------------------- 4. 24 小时昼夜节律画像

function renderCircadian(m: MonthModel): void {
  const hrEl = document.querySelector<HTMLElement>('#chart-month-circadian-hr');
  const hrvEl = document.querySelector<HTMLElement>('#chart-month-circadian-hrv');
  if (hrEl) mountChart(hrEl, circadianHrOption(m.circadianHr, 230)).resize();
  if (hrvEl) mountChart(hrvEl, circadianHrvOption(m.circadianHrv, 230)).resize();

  const note = document.querySelector('#month-circadian-note');
  if (note) {
    const validHr = m.circadianHr.filter((p) => p.median != null);
    const minHr = validHr.length ? validHr.slice().sort((a, b) => a.median! - b.median!)[0] : null;
    const maxHr = validHr.length ? validHr.slice().sort((a, b) => b.median! - a.median!)[0] : null;
    const gatedTotal = m.circadianHrv.reduce((s, p) => s + p.gatedN, 0);
    const allTotal = m.circadianHrv.reduce((s, p) => s + p.allN, 0);
    const hrDesc =
      minHr && maxHr
        ? `心率谷底在 ${String(minHr.hour).padStart(2, '0')}:00 附近（中位 ${minHr.median!.toFixed(1)} bpm），高峰在 ${String(maxHr.hour).padStart(2, '0')}:00（${maxHr.median!.toFixed(1)} bpm）`
        : '分小时心率聚合中';
    note.textContent =
      `${hrDesc} · 右图对比全部可用 5 min 窗（${allTotal} 窗）与静息过门窗（${gatedTotal} 窗），说明白天的 HRV 回落主要由日常活动心率升高引起。`;
  }
}

// ---------------------------------------------------------------- 5. 进阶统计折叠区

function renderMonthKpis(m: MonthModel): void {
  const s = m.stats;
  const chip = (k: string, v: string, sub?: string) =>
    `<div class="md-chip"><div class="md-chip-k">${esc(k)}</div>` +
    `<div class="md-chip-v">${esc(v)}</div>` +
    (sub ? `<div class="md-chip-sub">${esc(sub)}</div>` : '') +
    `</div>`;

  must('#month-kpis').innerHTML = m.monthKpi
    .map((k) =>
      chip(
        k.label,
        k.median == null ? '—' : `${fmt(k.median, k.digits)}${k.unit ? ` ${k.unit}` : ''}`,
        `${k.n} 个有效日 · IQR ${fmt(k.q1, k.digits)}–${fmt(k.q3, k.digits)}`,
      ),
    )
    .join('');

  must('#month-kpi-foot').innerHTML = footLine([
    `有效日 = coverage_min ≥ 720（12 h）；生理中位仅算有效日`,
    s.anomalyReason,
    `静息门通过率中位 ${s.medianRestFrac == null ? '—' : (s.medianRestFrac * 100).toFixed(0) + '%'}（门值 ${fmt(s.restHrGate, 1)} bpm）`,
  ]);
}

function gateWord(gate: 'valid' | 'wearing'): string {
  return gate === 'wearing' ? '有数据日' : '有效日（覆盖 ≥12 h）';
}

function rangePlot(
  bars: BarAgg[],
  opts: { unit: string; digits: number; color: string; highlightIndex?: number | null },
): string {
  const nums: number[] = [];
  for (const b of bars) {
    for (const v of [b.q1, b.q3, b.median]) if (v != null && Number.isFinite(v)) nums.push(v);
  }
  let lo = nums.length ? Math.min(...nums) : 0;
  let hi = nums.length ? Math.max(...nums) : 1;
  if (!(hi > lo)) hi = lo + 1;
  const pad = (hi - lo) * 0.08;
  lo -= pad;
  hi += pad;
  const pct = (v: number) => Math.max(0, Math.min(100, ((v - lo) / (hi - lo)) * 100));
  const rows = bars
    .map((b, i) => {
      const hiRow = opts.highlightIndex === i ? ' focus' : '';
      const label = esc(b.label);
      if (b.median == null) {
        return (
          `<div class="md-rrow empty${hiRow}"><span class="md-rlabel">${label}</span>` +
          `<span class="md-rtrack"><span class="md-rempty">无有效日</span></span>` +
          `<span class="md-rval">—</span><span class="md-rn">n=0</span></div>`
        );
      }
      const left = pct(b.q1 ?? b.median);
      const right = pct(b.q3 ?? b.median);
      const pos = pct(b.median);
      return (
        `<div class="md-rrow${hiRow}" title="${esc(
          `${b.key || b.label} · 中位 ${fmt(b.median, opts.digits)}${opts.unit} · IQR ${fmt(
            b.q1,
            opts.digits,
          )}–${fmt(b.q3, opts.digits)}${opts.unit}（n=${b.n}）`,
        )}">` +
        `<span class="md-rlabel">${label}</span>` +
        `<span class="md-rtrack"><i class="md-rline" style="left:${left.toFixed(1)}%;width:${Math.max(
          0.8,
          right - left,
        ).toFixed(1)}%"></i><b class="md-rdot" style="left:${pos.toFixed(1)}%"></b></span>` +
        `<span class="md-rval">${fmt(b.median, opts.digits)}</span>` +
        `<span class="md-rn">n=${b.n}</span></div>`
      );
    })
    .join('');
  return (
    `<div class="md-range" style="--rc:${opts.color}">` +
    `<div class="md-rhead"><span></span><span class="md-rscale"><i>${fmt(lo, opts.digits)}</i>` +
    `<em>${esc(opts.unit)}</em><i>${fmt(hi, opts.digits)}</i></span><span></span></div>` +
    rows +
    `</div>`
  );
}

function renderIsoWeeks(m: MonthModel, opts: MonthRenderOpts): void {
  const def = METRICS[m.calMetric];
  const el = must('#chart-iso-weeks');
  disposeChart(el);
  const focusWeek = opts.focusDay ? weekStartOf(opts.focusDay) : null;
  const highlightIndex = focusWeek ? m.isoWeeks.findIndex((w) => w.key === focusWeek) : -1;
  if (!m.isoWeeks.length) {
    el.innerHTML =
      `<div class="md-empty">本月没有可聚合的日（该指标在有效日内全为 NULL）。</div>`;
  } else {
    el.innerHTML = rangePlot(m.isoWeeks, {
      unit: def.unit,
      digits: def.digits,
      color: FAMILY_HEX[def.family],
      highlightIndex: highlightIndex >= 0 ? highlightIndex : null,
    });
  }
  const note = document.querySelector('#iso-weeks-note');
  if (note) {
    note.textContent =
      `横条 = 该 ISO 周内有效日的 IQR（q25–q75），点 = 周中位，n = 有效日数 · 口径 = ${gateWord(def.gate)}。`;
  }
}

function renderWeekday(m: MonthModel, opts: MonthRenderOpts): void {
  const def = METRICS[m.calMetric];
  const el = must('#chart-weekday');
  disposeChart(el);
  const focusDow = opts.focusDay ? dowOf(opts.focusDay) : null;
  if (!m.weekdays.some((w) => w.n > 0)) {
    el.innerHTML = `<div class="md-empty">本月没有有效日，无法看周内节律。</div>`;
  } else {
    el.innerHTML = rangePlot(m.weekdays, {
      unit: def.unit,
      digits: def.digits,
      color: FAMILY_HEX[def.family],
      highlightIndex: focusDow,
    });
  }

  const scored = m.weekdays.filter((w) => w.median != null && w.n > 0);
  const sorted = scored.slice().sort((a, b) => a.median! - b.median!);
  let sentence = '本月有效日不足以比较周内节律。';
  if (sorted.length >= 2) {
    const lo = sorted[0]!;
    const hi = sorted[sorted.length - 1]!;
    const maxN = Math.max(...scored.map((w) => w.n));
    sentence =
      `${def.label} 周内中位：${hi.label} 最高 ${fmt(hi.median, def.digits)}、` +
      `${lo.label} 最低 ${fmt(lo.median, def.digits)} ${def.unit}` +
      `（相差 ${fmt(hi.median! - lo.median!, def.digits)} ${def.unit}）；` +
      `每个星期几只有 ${maxN} 个样本 → 只画分布，不给规律结论。`;
  }
  const note = document.querySelector('#weekday-note');
  if (note) note.textContent = sentence;
}

function renderMonthFoot(m: MonthModel): void {
  const el = document.querySelector('#month-foot');
  if (!el) return;
  const s = m.stats;
  el.innerHTML = footLine([
    `有效日：覆盖 ≥12 h`,
    m.calMetric === 'coverage' ? `覆盖统计按有记录日` : `仅有效日参与指标统计`,
    ...(s.ref.q1 != null && s.ref.q3 != null ? [`色阶按本月四分位分档，不表示医学异常`] : []),
    `UTC+8 生物日（${new Date(Date.now() + SH_OFFSET_MS).toISOString().slice(0, 10)} 视图）`.replace(/（.*）/, ''),
  ]);
}

/** 月视图空态：整月无记录 */
export function renderMonthEmpty(reason: string): void {
  const banner = document.querySelector('#month-banner');
  if (banner) banner.innerHTML = `<div class="md-banner-text">${esc(reason)}</div><span class="md-pill">无记录</span>`;
  const hero = document.querySelector('#month-hero');
  if (hero) hero.innerHTML = '';
  const preview = document.querySelector('#month-day-preview');
  if (preview) preview.innerHTML = `<div class="md-empty">${esc(reason)}</div>`;
  const notable = document.querySelector('#month-notable');
  if (notable) notable.innerHTML = `<div class="md-empty">${esc(reason)}</div>`;

  must('#month-summary').innerHTML = '';
  must('#month-calendar').innerHTML = `<div class="md-empty">${esc(reason)}</div>`;
  must('#month-kpis').innerHTML = `<div class="md-empty-card">${esc(reason)}</div>`;
  const kf = document.querySelector('#month-kpi-foot');
  if (kf) kf.innerHTML = '';
  for (const sel of [
    '#chart-iso-weeks',
    '#chart-weekday',
    '#chart-month-trend',
    '#chart-month-circadian-hr',
    '#chart-month-circadian-hrv',
  ]) {
    const el = document.querySelector<HTMLElement>(sel);
    if (el) {
      disposeChart(el);
      el.innerHTML = `<div class="md-empty">${esc(reason)}</div>`;
    }
  }
  for (const sel of ['#iso-weeks-note', '#weekday-note', '#month-trend-note', '#month-circadian-note', '#month-foot']) {
    const n = document.querySelector(sel);
    if (n) n.textContent = '';
  }
}

export function drawMonthTrend(): void {
  // 趋势图现已直接挂载并可见，留空导出保持兼容
  void DAY_MS;
}
