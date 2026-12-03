/**
 * 分段按钮组（segmented control）：**可见选项、一下点中**，替代原生 `<select>`。
 *
 * 为什么禁止下拉框选指标：
 *   - 指标是看板的主交互，选项必须一直可见；`<select>` 把 6 个指标藏进一层点击，
 *     移动端还会弹系统 picker，和「同一根时间轴/同一组卡片」的视觉语言不一致；
 *   - 下拉框只能看到当前值，用户不知道还有哪些指标、也没法比较；
 *   - 本仓库 UI 规范：**任何选指标/选窗口都不许用 `<select>`**（CI 有 grep 检查）。
 *
 * a11y：`role=radiogroup` + `role=radio` + `aria-checked`，方向键/Home/End 切换，
 * 只有当前项 `tabindex=0`（roving tabindex），与原生 radio 行为一致。
 */
export interface SegOption<V extends string | number> {
  value: V;
  label: string;
  /** 悬停提示：写单位/口径，不占按钮宽度 */
  title?: string;
}

export interface SegmentedHandle<V extends string | number> {
  readonly el: HTMLElement;
  value(): V;
  setValue(v: V, silent?: boolean): void;
}

export interface SegmentedOpts<V extends string | number> {
  options: SegOption<V>[];
  value: V;
  ariaLabel: string;
  onChange?: (v: V) => void;
}

export function mountSegmented<V extends string | number>(
  host: HTMLElement,
  opts: SegmentedOpts<V>,
): SegmentedHandle<V> {
  host.classList.add('seg');
  host.setAttribute('role', 'radiogroup');
  host.setAttribute('aria-label', opts.ariaLabel);
  host.innerHTML = '';

  let current = opts.options.find((o) => o.value === opts.value)?.value ?? opts.options[0]!.value;
  const buttons: HTMLButtonElement[] = [];

  const sync = (focus: boolean) => {
    for (const btn of buttons) {
      const on = btn.dataset.value === String(current);
      btn.classList.toggle('active', on);
      btn.setAttribute('aria-checked', String(on));
      btn.tabIndex = on ? 0 : -1;
      if (on && focus) btn.focus();
    }
  };

  opts.options.forEach((o) => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'seg-btn';
    btn.dataset.value = String(o.value);
    btn.textContent = o.label;
    btn.title = o.title ?? o.label;
    btn.setAttribute('role', 'radio');
    btn.setAttribute('aria-checked', 'false');
    btn.tabIndex = -1;
    btn.addEventListener('click', () => {
      if (btn.dataset.value === String(current)) return;
      current = o.value;
      sync(false);
      opts.onChange?.(current);
    });
    host.appendChild(btn);
    buttons.push(btn);
  });

  host.addEventListener('keydown', (e) => {
    const idx = buttons.findIndex((b) => b.dataset.value === String(current));
    if (idx < 0) return;
    let next = -1;
    if (e.key === 'ArrowRight' || e.key === 'ArrowDown') next = (idx + 1) % buttons.length;
    else if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') next = (idx - 1 + buttons.length) % buttons.length;
    else if (e.key === 'Home') next = 0;
    else if (e.key === 'End') next = buttons.length - 1;
    if (next < 0) return;
    e.preventDefault();
    const value = opts.options[next]!.value;
    if (value !== current) {
      current = value;
      sync(true);
      opts.onChange?.(current);
    } else {
      sync(true);
    }
  });

  sync(false);

  return {
    el: host,
    value: () => current,
    setValue: (v, silent = true) => {
      const found = opts.options.find((o) => o.value === v)?.value;
      if (found == null) return;
      current = found;
      sync(false);
      if (!silent) opts.onChange?.(current);
    },
  };
}
