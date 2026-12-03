/** Shared period-view markup for the standalone and embedded entry points. */
export function mountMultidaySkeleton(root: HTMLElement): void {
  root.innerHTML = `
    <section class="card" id="nav-card">
      <div class="md-navrow">
        <div class="md-seg" role="tablist" aria-label="视图切换">
          <button type="button" class="md-seg-btn active" data-view="week" role="tab" aria-selected="true">周视图</button>
          <button type="button" class="md-seg-btn" data-view="month" role="tab" aria-selected="false">月视图</button>
        </div>
        <div class="md-period">
          <button type="button" class="btn ghost" id="period-prev" title="上一周期（←）" aria-label="上一周期">‹</button>
          <div class="md-period-label">
            <div class="md-period-main" id="period-label">—</div>
            <div class="md-period-sub hint" id="period-sub"></div>
          </div>
          <button type="button" class="btn ghost" id="period-next" title="下一周期（→）" aria-label="下一周期">›</button>
          <button type="button" class="btn ghost" id="period-latest">回到最近一周</button>
        </div>
        <div class="controls md-metric-controls"><span class="hint" id="kbd-hint"></span></div>
      </div>
    </section>

    <div class="md-view" id="view-week">
      <section class="md-banner" id="week-banner" aria-live="polite"></section>
      <section class="md-hero-grid" id="week-hero" aria-label="本周核心概览"></section>

      <section class="card md-primary" aria-labelledby="week-title">
        <header class="md-primary-head">
          <div>
            <h2 id="week-title">本周 7 日逐日走势</h2>
            <p class="hint">实心点 = 有效日（≥12h）· 竖条 = 日内波动区间（IQR）· 空心琥珀点 = 不足 12h · 点某日进日视图</p>
          </div>
          <div class="md-metric-row"><div class="seg" id="week-metric"></div></div>
        </header>
        <div class="md-summary" id="week-summary"></div>
        <div class="chart md-week-chart" id="chart-week-daily"></div>
        <div class="md-day-strip" id="week-day-strip" aria-label="本周每日快捷切换"></div>
        <p class="md-note" id="week-plot-note"></p>
      </section>

      <section class="md-week-split">
        <section class="card md-panel">
          <header class="md-panel-head">
            <h3>24 小时作息心率</h3>
            <span class="hint">深浅 = 该小时心率高低 · 灰纹 = 23–07 夜窗</span>
          </header>
          <div id="rhythm-heatmap"></div>
          <div class="md-legend" id="rhythm-legend"></div>
          <div id="rhythm-foot"></div>
        </section>

        <section class="card md-panel">
          <header class="md-panel-head">
            <h3>逐日健康清单</h3>
            <span class="hint">点任意一天查看当日波形与五联图</span>
          </header>
          <div class="md-day-list" id="week-day-list"></div>
        </section>
      </section>

      <details class="md-analysis" id="week-analysis">
        <summary><span>深度统计与口径</span><small>日内分布小提琴 · 6 项指标 · 数值矩阵 · 周报读法</small></summary>
        <section class="md-analysis-section">
          <h3>日内分布与个人参照</h3>
          <div class="md-dist-chart" id="chart-week-compare"></div>
          <p class="md-note" id="week-compare-note"></p>
        </section>
        <section class="md-analysis-section">
          <h3>核心指标周报</h3>
          <div class="md-kpis" id="kpi-cards"></div>
        </section>
        <section class="md-analysis-section">
          <h3>每天数值表</h3>
          <div class="table-wrap" id="day-matrix" tabindex="0" role="region" aria-label="每天数值表，可横向滚动"></div>
          <div id="matrix-foot"></div>
        </section>
        <section class="md-analysis-section">
          <h3>本周读法与统计判据</h3>
          <div id="week-readout"></div>
        </section>
      </details>
    </div>

    <div class="md-view" id="view-month" hidden>
      <section class="md-banner" id="month-banner" aria-live="polite"></section>
      <section class="md-hero-grid" id="month-hero" aria-label="本月核心概览"></section>

      <section class="md-month-top-grid">
        <section class="card md-primary" id="month-cal-card" aria-labelledby="month-title">
          <header class="md-primary-head">
            <div>
              <h2 id="month-title">月度日历</h2>
              <p class="hint">悬停预览当日 · 点击进入当日五联图</p>
            </div>
            <div class="md-metric-row"><div class="seg" id="month-metric"></div></div>
          </header>
          <div class="md-summary" id="month-summary"></div>
          <div id="month-calendar"></div>
          <div id="month-foot"></div>
        </section>

        <aside class="md-month-side">
          <section class="card md-panel" id="month-day-preview" aria-label="选中日期快览"></section>
          <section class="card md-panel" aria-label="本月值得留意的日子">
            <header class="md-panel-head">
              <h3>本月值得留意</h3>
              <span class="hint">按实测数据自动挑出，点按可下钻</span>
            </header>
            <div id="month-notable"></div>
          </section>
        </aside>
      </section>

      <section class="card md-primary" aria-labelledby="month-trend-title">
        <header class="md-primary-head">
          <div>
            <h2 id="month-trend-title">本月逐日趋势</h2>
            <p class="hint">点大小反映过门窗数 · 竖条 = 日内 IQR · 粗线 = 7d 滚动中位 · 琥珀柱 = 不足 12h</p>
          </div>
          <div class="md-metric-row"><div class="seg" id="month-trend-metric"></div></div>
        </header>
        <div class="chart" id="chart-month-trend"></div>
        <p class="md-note" id="month-trend-note"></p>
      </section>

      <section class="card md-panel" aria-labelledby="month-circadian-title">
        <header class="md-panel-head">
          <div>
            <h3 id="month-circadian-title">24 小时昼夜节律画像</h3>
            <span class="hint">把全月数据折叠进一天 24 小时：看作息曲线与「活动压低白天 HRV」的真实幅度</span>
          </div>
        </header>
        <div class="md-circadian-grid">
          <div class="md-circadian-box">
            <div class="md-circadian-sub">按钟点心率（中位 + P25–P75）</div>
            <div class="chart md-circadian-chart" id="chart-month-circadian-hr"></div>
          </div>
          <div class="md-circadian-box">
            <div class="md-circadian-sub">按钟点 RMSSD（静息过门窗 vs 全部可用窗）</div>
            <div class="chart md-circadian-chart" id="chart-month-circadian-hrv"></div>
          </div>
        </div>
        <p class="md-note" id="month-circadian-note"></p>
      </section>

      <details class="md-analysis" id="month-analysis">
        <summary><span>进阶统计与周对比</span><small>6 项月中位 · ISO 周聚合 · 周内星期节律</small></summary>
        <section class="md-analysis-section">
          <h3>6 项核心指标月中位</h3>
          <div class="md-chips" id="month-kpis"></div>
          <div id="month-kpi-foot"></div>
        </section>
        <section class="md-analysis-section md-month-mid">
          <div>
            <h3>ISO 周聚合</h3>
            <div id="chart-iso-weeks"></div>
            <p class="md-note" id="iso-weeks-note"></p>
          </div>
          <div>
            <h3>周内节律（周一..周日）</h3>
            <div id="chart-weekday"></div>
            <p class="md-note" id="weekday-note"></p>
          </div>
        </section>
      </details>
    </div>
  `;
}
