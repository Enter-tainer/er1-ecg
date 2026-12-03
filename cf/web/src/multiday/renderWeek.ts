/** Weekly view renderer: human-friendly hero + interactive trend + 24h rhythm + daily checklist + collapsible deep analysis. */
import { disposeChart, mountChart } from '../charts';
import { workoutLabel } from '../charts/workout';
import type { DistStat } from './queries';
import { DOW_CN, METRICS, MIN_COMPARE_DAYS, dowCn, quantile } from './queries';
import type { WeekCard, WeekModel, WeekMatrixRow } from './model';
import {
  FAMILY_HEX,
  deltaText,
  esc,
  fmt,
  fmtSigned,
  footLine,
  must,
  rgba,
  sequentialBg,
  sparklineArea,
} from './ui';
import { violinDomain } from './charts/violin';
import { splitViolin, violinWeekRow } from './violinSvg';
import { weekDailyOption } from './charts/weekDaily';

export interface WeekRenderOpts {
  /** 某一天的看板深链 */
  hrefDay: (day: string) => string;
  /** 当前锚点日（不在本周则忽略） */
  focusDay?: string;
  /** 图表/非链接区域点击某天时的跳转钩子 */
  onNavigateDay?: (day: string) => void;
}

function fmtSleepShort(min: number | null | undefined): string {
  if (min == null || !Number.isFinite(min) || min <= 0) return '—';
  const t = Math.round(min);
  const h = Math.floor(t / 60);
  const m = t % 60;
  return h ? `${h}h${String(m).padStart(2, '0')}m` : `${m}m`;
}

function navDay(day: string, opts: WeekRenderOpts): void {
  if (opts.onNavigateDay) {
    opts.onNavigateDay(day);
    return;
  }
  window.location.href = opts.hrefDay(day);
}

export function renderWeek(m: WeekModel, opts: WeekRenderOpts): void {
  const focusIndex = opts.focusDay ? m.dates.indexOf(opts.focusDay) : -1;
  renderBanner(m);
  renderHero(m);
  renderSummary(m);
  renderMainChart(m, opts);
  renderDayStrip(m, opts, focusIndex);
  renderRhythm(m, opts, focusIndex);
  renderDayList(m, opts, focusIndex);
  renderKpis(m, focusIndex);
  renderCompare(m, focusIndex);
  renderMatrix(m, opts);
  renderReadout(m);
}

function renderBanner(m: WeekModel): void {
  const el = document.querySelector('#week-banner');
  if (!el) return;
  const pill =
    m.valid >= MIN_COMPARE_DAYS
      ? `<span class="md-pill ok">有效 ${m.valid}/7 天</span>`
      : m.wearing > 0
        ? `<span class="md-pill warn">有效 ${m.valid}/7 天（不足 5 天不作环比）</span>`
        : `<span class="md-pill">无佩戴记录</span>`;
  el.innerHTML = `<div class="md-banner-text">${esc(m.humanSummary)}</div>${pill}`;
}

function heroDeltaPill(
  delta: number | null,
  verdict: string,
  unit: string,
  digits = 1,
  fallback = '有效样本不足对比',
): { text: string; cls: string } {
  if (verdict === 'flat') return { text: '与上周持平', cls: 'flat' };
  if ((verdict === 'up' || verdict === 'down') && delta != null) {
    return { text: `较上周 ${fmtSigned(delta, digits)} ${unit}`, cls: 'move' };
  }
  return { text: fallback, cls: 'mute' };
}

function renderHero(m: WeekModel): void {
  const host = document.querySelector('#week-hero');
  if (!host) return;

  // 1. 静息心率
  const hrVals = m.restHrWin.used;
  const hrRange = hrVals.length >= 2 ? `${Math.min(...hrVals).toFixed(1)}–${Math.max(...hrVals).toFixed(1)} bpm` : `门 ${fmt(m.distGate, 1)} bpm`;
  const hrDelta = heroDeltaPill(m.restHrCmp.delta, m.restHrCmp.verdict, 'bpm', 1, `${m.restHrWin.used.length} 天有效`);
  const hrSpark = sparklineArea(m.restHrWin.values, {
    color: FAMILY_HEX.hr,
    digits: 1,
    unit: ' bpm',
    bands: m.dist.rest_hr,
  });

  // 2. 静息 RMSSD
  const hrvVals = m.restRmssdWin.used;
  const hrvRange = hrvVals.length >= 2 ? `${Math.min(...hrvVals).toFixed(1)}–${Math.max(...hrvVals).toFixed(1)} ms` : `${m.distWindowN} 个静息窗`;
  const hrvDelta = heroDeltaPill(m.restRmssdCmp.delta, m.restRmssdCmp.verdict, 'ms', 1, `${m.distWindowN} 个静息窗`);
  const hrvSpark = sparklineArea(m.restRmssdWin.values, {
    color: FAMILY_HEX.hrv,
    digits: 1,
    unit: ' ms',
    bands: m.dist.rest_rmssd,
  });

  // 3. 夜间与睡眠（有睡眠数据优先展示睡眠，否则展示夜间 HR + 呼吸率）
  let c3Html = '';
  if (m.sleepSummary.nights > 0) {
    const deepTxt = m.sleepSummary.medianDeepMin != null ? `深睡 ${Math.round(m.sleepSummary.medianDeepMin)}m` : '';
    const remTxt = m.sleepSummary.medianRemMin != null ? `REM ${Math.round(m.sleepSummary.medianRemMin)}m` : '';
    const nhrTxt = m.nightHrWin.stat != null ? `夜间 HR ${fmt(m.nightHrWin.stat, 1)} bpm` : '';
    const sub3 = [deepTxt, remTxt, nhrTxt].filter(Boolean).join(' · ') || '已同步 HealthKit 睡眠';
    const bars = m.sleepSummary.dailyTst
      .map((min, i) => {
        const pct = min == null ? 0 : Math.min(100, Math.round((min / 540) * 100));
        const tip = `${m.dates[i]} 周${DOW_CN[i]} · ${min == null ? '无睡眠记录' : fmtSleepShort(min)}`;
        return `<span class="md-minibar-col" title="${esc(tip)}"><i style="height:${pct}%;background:${FAMILY_HEX.dc}"></i><em>${DOW_CN[i]}</em></span>`;
      })
      .join('');
    c3Html = `
      <article class="md-hero-card" style="--hc:${FAMILY_HEX.dc}">
        <div class="md-hc-head"><span class="md-hc-title"><i class="md-hc-dot"></i>夜间睡眠</span><span class="md-hc-pill">${m.sleepSummary.nights} 晚</span></div>
        <div class="md-hc-val">${esc(fmtSleepShort(m.sleepSummary.medianTstMin))}</div>
        <div class="md-hc-viz"><div class="md-minibars">${bars}</div></div>
        <div class="md-hc-sub" title="${esc(sub3)}">${esc(sub3)}</div>
      </article>`;
  } else {
    const nhrDelta = heroDeltaPill(m.nightHrCmp.delta, m.nightHrCmp.verdict, 'bpm', 1, `${m.nightHrWin.used.length} 夜有效`);
    const rspTxt = m.rspWin.stat != null ? `夜间呼吸率 ${fmt(m.rspWin.stat, 1)} bpm` : '00:00–06:00 固定夜窗';
    const nhrSpark = sparklineArea(m.nightHrWin.values, {
      color: FAMILY_HEX.dc,
      digits: 1,
      unit: ' bpm',
    });
    c3Html = `
      <article class="md-hero-card" style="--hc:${FAMILY_HEX.dc}">
        <div class="md-hc-head"><span class="md-hc-title"><i class="md-hc-dot"></i>夜间心率</span><span class="md-hc-pill ${nhrDelta.cls}">${esc(nhrDelta.text)}</span></div>
        <div class="md-hc-val">${fmt(m.nightHrWin.stat, 1)}${m.nightHrWin.stat != null ? '<small>bpm</small>' : ''}</div>
        <div class="md-hc-viz">${nhrSpark}</div>
        <div class="md-hc-sub">${esc(rspTxt)}</div>
      </article>`;
  }

  // 4. 佩戴与活动
  const covBars = m.days
    .map((d, i) => {
      const pct = d.coverageH == null ? 0 : Math.min(100, Math.round((d.coverageH / 24) * 100));
      const bg = !d.wearing ? '#E2E8F0' : d.valid ? FAMILY_HEX.sdnn : FAMILY_HEX.amber;
      const tip = `${d.day} 周${DOW_CN[i]} · ${!d.wearing ? '无记录' : `覆盖 ${fmt(d.coverageH, 1)} h${d.valid ? '' : '（<12h 无效）'}`}`;
      return `<span class="md-minibar-col" title="${esc(tip)}"><i style="height:${d.wearing ? Math.max(12, pct) : 6}%;background:${bg}"></i><em>${DOW_CN[i]}</em></span>`;
    })
    .join('');
  const actSub =
    m.workoutCount > 0
      ? `${m.workoutCount} 次锻炼（${m.workoutTotalMin} 分钟） · 中位 ${fmt(m.medianCoverageH, 1)} h/天`
      : `中位佩戴 ${fmt(m.medianCoverageH, 1)} h/天 · 高心率 ${fmt(m.activeMinWin.stat, 0)} min/天`;

  host.innerHTML = `
    <article class="md-hero-card" style="--hc:${FAMILY_HEX.hr}">
      <div class="md-hc-head"><span class="md-hc-title"><i class="md-hc-dot"></i>静息心率</span><span class="md-hc-pill ${hrDelta.cls}">${esc(hrDelta.text)}</span></div>
      <div class="md-hc-val">${fmt(m.restHrWin.stat, 1)}${m.restHrWin.stat != null ? '<small>bpm</small>' : ''}</div>
      <div class="md-hc-viz">${hrSpark}</div>
      <div class="md-hc-sub">本周日值 ${esc(hrRange)}</div>
    </article>
    <article class="md-hero-card" style="--hc:${FAMILY_HEX.hrv}">
      <div class="md-hc-head"><span class="md-hc-title"><i class="md-hc-dot"></i>静息 RMSSD</span><span class="md-hc-pill ${hrvDelta.cls}">${esc(hrvDelta.text)}</span></div>
      <div class="md-hc-val">${fmt(m.restRmssdWin.stat, 1)}${m.restRmssdWin.stat != null ? '<small>ms</small>' : ''}</div>
      <div class="md-hc-viz">${hrvSpark}</div>
      <div class="md-hc-sub">本周日值 ${esc(hrvRange)}</div>
    </article>
    ${c3Html}
    <article class="md-hero-card" style="--hc:${FAMILY_HEX.sdnn}">
      <div class="md-hc-head"><span class="md-hc-title"><i class="md-hc-dot"></i>佩戴与活动</span><span class="md-hc-pill">${m.wearing}/7 有数据</span></div>
      <div class="md-hc-val">${m.valid}<small>/7 天有效</small></div>
      <div class="md-hc-viz"><div class="md-minibars">${covBars}</div></div>
      <div class="md-hc-sub" title="${esc(actSub)}">${esc(actSub)}</div>
    </article>
  `;
}

function renderSummary(m: WeekModel): void {
  const el = must('#week-summary');
  if (m.weekMetric === 'overview') {
    el.innerHTML = `
      <div class="md-summary-main">
        <span>本周静息双轴中位</span>
        <strong>${fmt(m.restHrWin.stat, 1)} <small>bpm</small> · ${fmt(m.restRmssdWin.stat, 1)} <small>ms</small></strong>
      </div>
      <div class="md-summary-item">
        <b>${m.valid}/7</b> 有效日参与走势连线<br>
        <span>共 ${m.distWindowN} 个静息 5 min 窗（门 ${fmt(m.distGate, 1)} bpm）</span>
      </div>`;
    return;
  }

  const { def, stat, used } = m.compareWin;
  const card = m.cards.find((c) => c.key === m.compareMetric);
  const cmp = card?.cmp;
  const change =
    cmp &&
    deltaText(cmp.delta, cmp.verdict, cmp.noise, def.unit, def.digits, {
      cur: cmp.curN,
      prev: cmp.prevN,
      need: MIN_COMPARE_DAYS,
    });
  const canCompare = cmp?.verdict === 'up' || cmp?.verdict === 'down' || cmp?.verdict === 'flat';
  el.innerHTML =
    `<div class="md-summary-main"><span>${esc(def.label)} · 本周中位</span>` +
    `<strong>${fmt(stat, def.digits)}${stat != null && def.unit ? ` <small>${esc(def.unit)}</small>` : ''}</strong></div>` +
    `<div class="md-summary-item"><b>${used.length}</b> 天参与统计<br>` +
    `<span>有记录 ${m.wearing}/7 · 有效 ${m.valid}/7</span></div>` +
    (change
      ? `<div class="md-summary-item" title="${esc(change.sub)}">` +
        (canCompare
          ? `较上周 <b>${esc(change.main)}${def.unit ? ` ${esc(def.unit)}` : ''}</b><br><span>${cmp?.verdict === 'flat' ? '在自身噪声带内' : '超出自身噪声带'}</span>`
          : `<span>${esc(change.sub)}</span>`) +
        `</div>`
      : '');
}

function renderMainChart(m: WeekModel, opts: WeekRenderOpts): void {
  const el = must('#chart-week-daily');
  const isOverview = m.weekMetric === 'overview';
  el.style.height = isOverview ? '355px' : '295px';
  const chart = mountChart(el, weekDailyOption(m, opts.focusDay));
  chart.resize();

  const zr = chart.getZr();
  zr.off('click');
  zr.on('click', (ev: { offsetX: number; offsetY: number }) => {
    const grids = isOverview ? [0, 1] : [0];
    for (const gridIndex of grids) {
      if (!chart.containPixel({ gridIndex }, [ev.offsetX, ev.offsetY])) continue;
      const pt = chart.convertFromPixel({ gridIndex }, [ev.offsetX, ev.offsetY]);
      const idx = Math.round(Array.isArray(pt) ? Number(pt[0]) : Number(pt));
      if (idx >= 0 && idx < m.dates.length && m.days[idx]?.wearing) {
        navDay(m.dates[idx]!, opts);
      }
      return;
    }
  });

  const note = must('#week-plot-note');
  if (isOverview) {
    note.textContent =
      `同步展示静息 HR（上）与静息 RMSSD（下）· 竖条 = 当天过门 5 min 窗 IQR · 仅 ≥12h 有效日连线；覆盖不足 12h 仅标空心琥珀点，不拉偏中位。`;
  } else {
    const def = m.compareWin.def;
    note.textContent =
      `${def.label}${def.unit ? `（${def.unit}）` : ''} · 竖条 = 当天过门 5 min 窗 IQR · 灰虚线 = 上周同星期几对照 · 仅有效日连线。`;
  }
}

function renderDayStrip(m: WeekModel, opts: WeekRenderOpts, focusIndex: number): void {
  const host = document.querySelector('#week-day-strip');
  if (!host) return;
  const singleDef = METRICS[m.compareMetric];
  host.innerHTML = m.dates
    .map((day, i) => {
      const d = m.days[i]!;
      const covPct = d.coverageH == null ? 0 : Math.min(100, Math.round((d.coverageH / 24) * 100));
      const focus = focusIndex === i ? ' focus' : '';
      const wCount = m.workoutsByDay.get(day)?.length ?? 0;
      const sleepMin = m.sleepByDay.get(day)?.tstMin;
      let valHtml = '<span class="md-ds-na">无记录</span>';
      if (d.wearing) {
        if (m.weekMetric === 'overview') {
          valHtml =
            `<span class="md-ds-pair">` +
            `<b>${fmt(d.restHr, 0)}</b><small>bpm</small> · <b>${fmt(d.restRmssd, 0)}</b><small>ms</small>` +
            `</span>`;
        } else {
          const v = singleDef.value(d);
          valHtml = `<span class="md-ds-pair"><b>${fmt(v, singleDef.digits)}</b><small>${esc(singleDef.unit)}</small></span>`;
        }
      }
      const statusCls = !d.wearing ? 'none' : d.valid ? 'valid' : 'partial';
      const inner = `
        <div class="md-ds-top"><span>周${DOW_CN[i]}</span><em>${day.slice(5)}</em></div>
        ${valHtml}
        <div class="md-ds-cov"><i style="width:${covPct}%"></i></div>
        <div class="md-ds-meta">
          <span>${d.wearing ? `${fmt(d.coverageH, 1)}h${d.valid ? '' : '·不足12h'}` : '—'}</span>
          ${wCount ? `<b class="md-ds-tag">锻炼×${wCount}</b>` : sleepMin ? `<b class="md-ds-tag sleep">${fmtSleepShort(sleepMin)}</b>` : ''}
        </div>`;
      if (!d.wearing) {
        return `<div class="md-ds-item ${statusCls}${focus}">${inner}</div>`;
      }
      return `<a class="md-ds-item ${statusCls}${focus}" href="${esc(opts.hrefDay(day))}" title="查看 ${day} 详细波形与指标">${inner}</a>`;
    })
    .join('');
}

// ---------------------------------------------------------------- 24h × 7 天节律

function renderRhythm(m: WeekModel, opts: WeekRenderOpts, focusIndex: number): void {
  const el = must('#rhythm-heatmap');
  if (!m.hourly.length) {
    el.innerHTML = `<div class="md-empty">这一周没有小时级数据。缺少的小时不补 0。</div>`;
    return;
  }
  const key = (day: string, hour: number) => `${day}#${hour}`;
  const grid = new Map<string, WeekModel['hourly'][number]>();
  for (const c of m.hourly) grid.set(key(c.day, c.hour), c);
  const vals = m.hourly
    .map((c) => c.hr)
    .filter((v): v is number => v != null && Number.isFinite(v))
    .sort((a, b) => a - b);
  const lo = vals.length ? (quantile(vals, 0.02) ?? vals[0]!) : 0;
  const hi = vals.length ? (quantile(vals, 0.98) ?? vals[vals.length - 1]!) : 1;
  const hrHex = FAMILY_HEX.hr;

  const isNight = (h: number) => h >= 23 || h <= 6;
  const head =
    `<div class="md-hm-corner">时段</div>` +
    m.dates
      .map((d, i) => {
        const cls = `md-hm-col${focusIndex === i ? ' focus' : ''}`;
        if (m.days[i]?.wearing) {
          return `<a class="${cls}" href="${esc(opts.hrefDay(d))}" title="查看 ${d} 日视图">周${DOW_CN[i]}<small>${d.slice(5)}</small></a>`;
        }
        return `<div class="${cls}">周${DOW_CN[i]}<small>${d.slice(5)}</small></div>`;
      })
      .join('');
  const rows: string[] = [];
  for (let h = 0; h < 24; h++) {
    const night = isNight(h);
    const bandBreak = h === 7 || h === 13 || h === 19 || h === 23 ? ' gap-top' : '';
    rows.push(
      `<div class="md-hm-rowlabel ${night ? 'night' : ''}${bandBreak}">${String(h).padStart(2, '0')}</div>`,
    );
    for (let i = 0; i < 7; i++) {
      const d = m.dates[i]!;
      const cell = grid.get(key(d, h));
      const v = cell?.hr ?? null;
      const focusCls = focusIndex === i ? ' focus' : '';
      if (v == null) {
        rows.push(
          `<div class="md-hm-cell na ${night ? 'night' : ''}${focusCls}${bandBreak}" title="${d} ${String(h).padStart(2, '0')} 时 · 无数据"></div>`,
        );
        continue;
      }
      const bg = sequentialBg(v, lo, hi, hrHex);
      const ink = v > lo + (hi - lo) * 0.62 ? '#ffffff' : '#0F172A';
      rows.push(
        `<div class="md-hm-cell ${night ? 'night' : ''}${focusCls}${bandBreak}" style="background:${bg};color:${ink}" ` +
          `title="${d} ${String(h).padStart(2, '0')} 时 · ${v.toFixed(1)} bpm · n=${cell?.n ?? 0} 小时行">` +
          `${v.toFixed(0)}</div>`,
      );
    }
  }
  el.innerHTML = `<div class="md-hm">${head}${rows.join('')}</div>`;

  const filled = m.hourly.filter((c) => c.hr != null).length;
  const legend = document.querySelector('#rhythm-legend');
  if (legend) {
    legend.innerHTML =
      `<span class="md-lg-item"><i class="md-lg-grad" style="background:linear-gradient(90deg,${rgba(
        hrHex,
        0.08,
      )},${rgba(hrHex, 0.74)})"></i>低 ${fmt(lo, 0)} → 高 ${fmt(hi, 0)} bpm</span>` +
      `<span class="md-lg-item"><i class="md-lg-swatch night"></i>夜窗 23–07</span>` +
      `<span class="md-lg-item"><i class="md-lg-swatch na"></i>无数据（不补 0）</span>`;
  }
  const foot = document.querySelector('#rhythm-foot');
  if (foot) {
    foot.innerHTML = footLine([
      `已覆盖 ${filled}/168 小时格`,
      `凌晨 0–6 时通常为全天心率谷底`,
    ]);
  }
}

// ---------------------------------------------------------------- 逐日健康清单

function renderDayList(m: WeekModel, opts: WeekRenderOpts, focusIndex: number): void {
  const host = document.querySelector('#week-day-list');
  if (!host) return;
  host.innerHTML = m.days
    .map((d, i) => {
      const date = m.dates[i]!;
      const focus = focusIndex === i ? ' focus' : '';
      const covPct = d.coverageH == null ? 0 : Math.min(100, Math.round((d.coverageH / 24) * 100));
      const sleep = m.sleepByDay.get(date);
      const workouts = m.workoutsByDay.get(date) ?? [];
      const tags: string[] = [];
      if (d.wearing && !d.valid) tags.push('<span class="md-tag warn">覆盖 &lt;12h</span>');
      for (const w of workouts.slice(0, 2)) {
        tags.push(`<span class="md-tag work">${esc(workoutLabel(w.activityType))} ${Math.round(w.durationS / 60)}m</span>`);
      }
      if (d.valid && (d.ectopicCount ?? 0) >= 15) {
        tags.push(`<span class="md-tag info">候选 ${Math.round(d.ectopicCount!)} 次</span>`);
      }

      if (!d.wearing) {
        return `
          <div class="md-dl-row empty${focus}">
            <div class="md-dl-date"><b>周${DOW_CN[i]}</b><span>${date.slice(5)}</span></div>
            <div class="md-dl-empty">当天没有佩戴记录</div>
          </div>`;
      }

      const sleepOrNight =
        sleep?.tstMin != null && sleep.tstMin > 0
          ? `<span class="md-dl-stat"><small>睡眠</small><b>${fmtSleepShort(sleep.tstMin)}</b></span>`
          : `<span class="md-dl-stat"><small>夜 HR</small><b>${fmt(d.nightHr, 1)}</b></span>`;

      return `
        <a class="md-dl-row${d.valid ? '' : ' partial'}${focus}" href="${esc(opts.hrefDay(date))}">
          <div class="md-dl-date">
            <b>周${DOW_CN[i]}</b>
            <span>${date.slice(5)}</span>
          </div>
          <div class="md-dl-cov">
            <span>${fmt(d.coverageH, 1)} h</span>
            <div class="md-dl-bar"><i style="width:${covPct}%;background:${d.valid ? FAMILY_HEX.hrv : FAMILY_HEX.amber}"></i></div>
          </div>
          <div class="md-dl-metrics">
            <span class="md-dl-stat"><small>静息 HR</small><b>${fmt(d.restHr, 1)}</b></span>
            <span class="md-dl-stat"><small>RMSSD</small><b>${fmt(d.restRmssd, 1)}</b></span>
            ${sleepOrNight}
          </div>
          <div class="md-dl-tags">${tags.join('')}</div>
        </a>`;
    })
    .join('');
}

// ---------------------------------------------------------------- 深度分析区（折叠）

function kpiCard(card: WeekCard, m: WeekModel, focusIndex: number): string {
  const def = card.def;
  const win = card.win;
  const color = FAMILY_HEX[def.family];
  const titles = m.dates.map(
    (d, i) => `${d} 周${dowCn(d)} · ${fmt(win.values[i], def.digits)}${def.unit}`,
  );
  const dist = m.dist[card.key] ?? null;
  const distStats = dist ?? [];
  const hasDist = distStats.some((s) => s && s.values.length >= 5);
  const dom: [number, number] = hasDist
    ? violinDomain(distStats)
    : (() => {
        const vals = win.values.filter((v): v is number => v != null && Number.isFinite(v));
        const a = vals.length ? Math.min(...vals) : 0;
        const b = vals.length ? Math.max(...vals) : 1;
        const pad = (b - a) * 0.12 || 1;
        return [a - pad, b + pad] as [number, number];
      })();
  const spark = violinWeekRow(distStats, {
    domain: dom,
    color,
    focusIndex,
    titles,
    labels: ['一', '二', '三', '四', '五', '六', '日'],
    ref: card.base.ok ? card.base.value : null,
  });
  const accent = `style="--accent:${color}"`;
  const distN = dist?.reduce((s, d) => s + (d?.n ?? 0), 0) ?? 0;

  const value =
    win.stat == null
      ? `<span class="md-na-value">—</span><small class="md-na-why">${
          win.nValid === 0 ? '本周无有效日' : `${def.gate === 'valid' ? '有效' : '有数据'}日里该列全为 NULL`
        }</small>`
      : `${fmt(win.stat, def.digits)}<small>${def.unit}</small>`;

  const dt = deltaText(
    card.cmp.delta,
    card.cmp.verdict,
    card.cmp.noise,
    def.unit,
    def.digits,
    { cur: card.cmp.curN, prev: card.cmp.prevN, need: MIN_COMPARE_DAYS },
  );
  const deltaMain = dt.main;
  const deltaSub = dt.sub.replace(
    /（本周 (\d+)\/(\d+) · 上周 (\d+)\/(\d+) 有效日）/,
    '（$1/$2 vs $3/$4）',
  );
  const deltaCls = dt.cls;

  const meta = `${win.used.length} 天 · ${distN} 窗`;
  const axis =
    `<span class="md-vaxis-mini"><i style="top:0">${fmt(dom[1], def.digits)}</i>` +
    `<i style="top:50%">${fmt((dom[0] + dom[1]) / 2, def.digits)}</i>` +
    `<i style="top:100%">${fmt(dom[0], def.digits)}</i></span>`;

  return `
  <div class="md-kpi" data-metric="${card.key}" ${accent} title="${esc(def.caliber)}">
    <div class="md-kpi-head"><span class="md-kpi-name">${esc(def.label)}</span><span class="md-kpi-unit">${esc(def.unit)}</span></div>
    <div class="md-kpi-value">${value}</div>
    <div class="md-kpi-spark">${axis}${spark}</div>
    <div class="md-kpi-delta md-${deltaCls}"><b>${esc(deltaMain)}</b><span>${esc(deltaSub)}</span></div>
    <div class="md-kpi-meta">${esc(meta)}</div>
  </div>`;
}

function renderKpis(m: WeekModel, focusIndex: number): void {
  must('#kpi-cards').innerHTML = m.cards.map((c) => kpiCard(c, m, focusIndex)).join('');
}

function renderCompare(m: WeekModel, focusIndex: number): void {
  const def = METRICS[m.compareMetric];
  const el = must('#chart-week-compare');
  const boxes = m.dist[m.compareMetric] ?? [];
  const has = (s: DistStat | null | undefined) => !!s && s.values.length >= 5;
  const idxs = m.dates.map((_, i) => i).filter((i) => has(boxes[i]));
  const nCur = boxes.filter((b) => b && b.n > 0).length;
  const ref = m.compareRef;

  if (!idxs.length) {
    el.innerHTML =
      `<div class="md-empty">本周没有可画的 5 min 窗分布（没有过门窗，或 hrv_5min 缺列）。</div>`;
  } else {
    const all = boxes.filter((b): b is DistStat => b != null);
    let [lo, hi] = violinDomain(all);
    if (ref.ok && ref.q1 != null && ref.q3 != null) {
      lo = Math.min(lo, ref.q1);
      hi = Math.max(hi, ref.q3);
    }
    const d = def.digits;
    const pct = (v: number) => ((v - lo) / (hi - lo)) * 100;
    const ticks = [0, 0.25, 0.5, 0.75, 1].map((t) => lo + (hi - lo) * t);
    const tickHtml =
      `<span class="md-vunit">${esc(def.unit)}</span>` +
      ticks
        .map((v, k) => `<span style="bottom:${(k * 25).toFixed(1)}%">${fmt(v, d)}</span>`)
        .join('');
    const gridLines = ticks
      .map((_, k) =>
        k > 0 && k < 4 ? `<i class="md-vline" style="bottom:${(k * 25).toFixed(1)}%"></i>` : '',
      )
      .join('');
    const cols = idxs
      .map((i) => {
        const b = boxes[i] ?? null;
        const day = m.dates[i]!;
        const focus = focusIndex === i ? ' focus' : '';
        return (
          `<div class="md-vcol${focus}" title="${esc(
            `${day} 周${DOW_CN[i]} · 中位 ${fmt(b?.median, d)}${def.unit} · IQR ${fmt(
              b?.q1,
              d,
            )}–${fmt(b?.q3, d)}（n=${b?.n ?? 0} 窗）`,
          )}">` +
          `<div class="md-vhead2">周${DOW_CN[i]}<small>${day.slice(5)}</small></div>` +
          `<div class="md-vbox">${splitViolin(b, null, { domain: [lo, hi], color: FAMILY_HEX[def.family] })}</div>` +
          `<div class="md-vfoot"><b>${fmt(b?.median, d)}</b><small>n=${b?.n ?? 0}</small></div>` +
          `</div>`
        );
      })
      .join('');
    const band =
      ref.ok && ref.q1 != null && ref.q3 != null
        ? `<i class="md-vrefband" style="bottom:${pct(ref.q1).toFixed(1)}%;height:${Math.max(
            1,
            pct(ref.q3) - pct(ref.q1),
          ).toFixed(1)}%"></i>` +
          `<i class="md-vrefline" style="bottom:${pct(ref.value ?? ref.q1).toFixed(1)}%"></i>` +
          `<span class="md-vreflabel" style="bottom:${Math.min(
            96,
            Math.max(4, pct(ref.q3 ?? ref.q1) + 2),
          ).toFixed(1)}%">参照 ${fmt(ref.value, d)}</span>`
        : '';
    const summary =
      ref.source === 'baseline60'
        ? `参照 = 既往 60 天 ${ref.n} 个有效日：中位 ${fmt(ref.value, d)}，典型 ${fmt(
            ref.q1,
            d,
          )}–${fmt(ref.q3, d)}（阴影带）。`
        : ref.source === 'prior-windows'
          ? `参照 = 本周之前的 ${ref.n} 个有效日、${ref.nWindows} 个过门窗的中位/IQR（阴影带）；这是「此前水平」，不是 60d 基线。`
          : ref.source === 'all-windows'
            ? `本周之前的有效日不足 3 天 → 阴影带用「截至本周的全部有效日（${ref.n} 天、${ref.nWindows} 个过门窗）」代参，仅供定位。`
            : `有效日/过门窗不足，没有参照带可画。`;
    el.innerHTML =
      `<div class="md-vchart">` +
      `<div class="md-vtop"><span class="md-vsummary">${summary}</span>` +
      `<span class="md-vlegend"><i class="cur" style="background:${FAMILY_HEX[def.family]}"></i>本周分布 <i class="ref"></i>个人参照</span></div>` +
      `<div class="md-vplot"><div class="md-vaxis">${tickHtml}</div>` +
      `<div class="md-vcols"><div class="md-varena">${gridLines}${band}</div>${cols}</div></div></div>`;
  }

  const note = document.querySelector('#week-compare-note');
  if (note) {
    note.textContent =
      `值 = ${def.label}（${def.unit}）· 仅有效日（覆盖 ≥12 h）· 本周 ${nCur} 天有分布 · ` +
      `形状 = 当天过门 5 min 窗的核密度（共 ${m.distWindowN} 窗，门 ${fmt(m.distGate, 1)} bpm）。`;
  }
}

function matrixCell(
  row: WeekMatrixRow,
  i: number,
  day: WeekModel['days'][number],
  href: string,
  focusDay?: string,
  dist?: DistStat | null,
): string {
  const def = row.def;
  const v = row.values[i] ?? null;
  const cov = `覆盖 ${fmt(day.coverageH, 1)} h`;
  const titleBase = `${day.day} 周${dowCn(day.day)} · ${cov}`;
  const focus = focusDay === day.day ? ' focus' : '';

  if (!day.wearing) {
    return `<td class="md-cell na none${focus}" title="${esc(`${titleBase} · 无数据`)}">—</td>`;
  }
  const usable = def.gate === 'wearing' ? true : day.valid;
  if (!usable) {
    return `<td class="md-cell na invalid${focus}" title="${esc(
      `${titleBase} · 覆盖 < 12 h（无效日，不参与统计）`,
    )}">—</td>`;
  }
  if (v == null) {
    return `<td class="md-cell na missing${focus}" title="${esc(
      `${titleBase} · 该日 ${def.label} 为 NULL（不回退、不补 0）`,
    )}">—</td>`;
  }

  const title = `${titleBase} · ${def.label} ${fmt(v, def.digits)}${def.unit}` +
    (dist && dist.n > 0
      ? ` · 当天 IQR ${fmt(dist.q1, def.digits)}–${fmt(dist.q3, def.digits)}（${dist.n} 个过门窗）`
      : '');
  return (
    `<td class="md-cell plain${focus}" title="${esc(title)}">` +
    `<a class="md-cell-a" href="${esc(href)}">${fmt(v, def.digits)}</a></td>`
  );
}

function renderMatrix(m: WeekModel, opts: WeekRenderOpts): void {
  const el = must('#day-matrix');
  const head =
    `<tr><th class="md-mh-corner">指标（${m.matrix.length} 行）</th>` +
    m.days
      .map(
        (d, i) =>
          `<th class="md-mh ${d.valid ? '' : 'bad'}${opts.focusDay === d.day ? ' focus' : ''}">` +
          `<a href="${esc(opts.hrefDay(d.day))}" title="${esc(
            `${d.day} 周${dowCn(d.day)} · 覆盖 ${fmt(d.coverageH, 1)} h${
              d.valid ? '' : '（<12 h，无效日，不进统计）'
            }`,
          )}">` +
          `${d.day.slice(5)}<small>周${DOW_CN[i]} · ${fmt(d.coverageH, 1)}h</small></a></th>`,
      )
      .join('') +
    '</tr>';
  const body = m.matrix
    .map(
      (row) =>
        `<tr><th class="md-mh-row" title="${esc(row.def.caliber)}">${esc(row.def.label)}` +
        `<small>${esc(row.def.unit)}${row.def.gate === 'wearing' ? ' · 有数据日' : ' · 有效日'}</small></th>` +
        m.days
          .map((d, i) =>
            matrixCell(row, i, d, opts.hrefDay(d.day), opts.focusDay, m.dist[row.key]?.[i]),
          )
          .join('') +
        '</tr>',
    )
    .join('');
  el.innerHTML = `<table class="md-matrix"><thead>${head}</thead><tbody>${body}</tbody></table>`;

  const foot = document.querySelector('#matrix-foot');
  if (foot) {
    foot.innerHTML = footLine([
      `数值 = 有效日当天中位；悬停看当天 IQR 与过门窗数`,
      `— = 无数据 / 覆盖 <12 h / 缺列`,
    ]);
  }
}

function renderReadout(m: WeekModel): void {
  const r = m.readout;
  must('#week-readout').innerHTML =
    `<ol class="md-readout">${r.sentences.map((s) => `<li>${esc(s)}</li>`).join('')}</ol>` +
    `<div class="md-criteria ${r.ok ? '' : 'warn'}">${esc(r.criteria)}</div>` +
    `<div class="md-criteria dim">规则生成，非医学建议；判据只有上面这一段，没有隐藏评分。</div>`;
}

/** 周视图空态（整周无记录）：与「有数据但覆盖不足」明确区分 */
export function renderWeekEmpty(reason: string): void {
  const banner = document.querySelector('#week-banner');
  if (banner) banner.innerHTML = `<div class="md-banner-text">${esc(reason)}</div><span class="md-pill">无记录</span>`;
  const hero = document.querySelector('#week-hero');
  if (hero) hero.innerHTML = '';
  const strip = document.querySelector('#week-day-strip');
  if (strip) strip.innerHTML = '';
  const dayList = document.querySelector('#week-day-list');
  if (dayList) dayList.innerHTML = `<div class="md-empty">${esc(reason)}</div>`;
  must('#week-summary').innerHTML = '';
  const chartEl = document.querySelector<HTMLElement>('#chart-week-daily');
  if (chartEl) {
    disposeChart(chartEl);
    chartEl.innerHTML = `<div class="md-empty">${esc(reason)}</div>`;
  }
  must('#week-plot-note').textContent = '';
  must('#kpi-cards').innerHTML = `<div class="md-empty-card">${esc(reason)}</div>`;
  must('#chart-week-compare').innerHTML = `<div class="md-empty">${esc(reason)}</div>`;
  for (const sel of ['#rhythm-heatmap', '#day-matrix', '#week-readout']) {
    const el = document.querySelector(sel);
    if (el) el.innerHTML = `<div class="md-empty">${esc(reason)}</div>`;
  }
  const legend = document.querySelector('#rhythm-legend');
  if (legend) legend.innerHTML = '';
  for (const sel of ['#rhythm-foot', '#matrix-foot', '#week-compare-note']) {
    const el = document.querySelector(sel);
    if (el) el.innerHTML = '';
  }
}
