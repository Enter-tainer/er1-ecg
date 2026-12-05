"""事件类特征：**HRT / 心律失常模式 / 节律不规则**（纯函数，不落库、不画图）。

本模块只做"口径实现 + 薄封装"，接线进 L2 由 `metrics_wire.py` 负责：

* :func:`hrt_summary`      —— 心率震荡（TO / TS / TT / HRT class）
* :func:`arrhythmia_patterns` —— 成对 / 三联 / NSVT / 二联律 / PVC·PAC 负荷
* :func:`rhythm_irregularity` —— 30 s 窗不规则负荷（**AF 筛查代理，不是诊断**）

为什么单独一个模块
------------------
这三项都是**事件类**特征：输入是"早搏发生在哪一拍"，而不是某个 HRV 统计量。
它们的共同前提是 ``rr_ms`` **全序列** + ``is_nn`` 掩码（HRT 还要排除早搏拍周围的
间期），所以不能塞进 `metrics.time_domain()` 那种"只喂 NN"的函数里。

口径出处（唯一来源 `nk2/SPEC.md` §3 / §6）
------------------------------------------
* HRT：Schmidt et al. 1999 *Lancet* 353:1390-96；过滤规则 Grimm et al. 2003；
  实现**直接复用** `dc_hrt.py`（已按 RHRT 的 `preRRs/couplRR/compRR/postRRs` 槽位
  核对过），本模块不重写任何 PRSA/回归逻辑。
* 复合型早搏模式：`nk2/SPEC.md` §6.2 最后一行（成对=2 连发；三联=3 连发；
  ≥4 连发单独计；二联律=早搏与正常拍交替 ≥3 次）。
* 不规则负荷：`nk2/SPEC.md` §3（30 s 窗、`pNN50 ≥ 40%` 且 `CV_RR ≥ 10%` 且
  `n_beats ≥ 20`）。

单位与 NULL 约定（SPEC §1.3 / 命名规则）
---------------------------------------
* 百分数统一 0–100，后缀 `_pct`；`tt` 是无量纲的窗起始下标（1-based）。
* **算不出来返回 None（入库为 NULL），绝不填 0 冒充**。唯一例外是计数类
  （`n_vpcs` / `couplets` / ...）：这类"数出来是 0 就是 0"没有"算不出来"的歧义。

.. warning::
   HRT 的方向极易写反：**TO ≥ 0% 是异常（越正越异常）、TS ≤ 2.5 ms/beat 是异常
   （越平或越负越异常）**。健康人是 TO 明显为负、TS 明显为正。

用法（纯函数，无命令行）::

    from hrt import arrhythmia_patterns, hrt_summary, rhythm_irregularity
"""
from __future__ import annotations

import numpy as np

import metrics as M
from dc_hrt import (HRT_MIN_PVC, N_POST, N_PRE, TO_NORMAL, TS_NORMAL,
                    find_grim_vpcs, grim_vpcs, hrt_params, ts_of_tachogram)

#: 二联律判据：早搏之间"正好隔 1 个正常拍"且连续这么多次（= 早搏个数）
BIGEMINY_MIN = 3          # SPEC §6.2：早搏-正常-早搏-正常-早搏-正常

#: 早搏分类取值（legacy Python ETL 的 `ectopic_class`，该 ETL 已删除）
PVC_LIKE = "PVC_like"
PAC_LIKE = "PAC_like"

#: 输出键（与 `metrics_wire.HRT_COLS` / `ARRHY_COLS` / `IRREG_COLS` 对齐）
HRT_KEYS = ("n_vpcs", "to_pct", "ts_ms_per_beat", "tt", "hrt_class", "hrt_usable")
ARRHY_KEYS = ("couplets", "triplets", "nsvt", "bigeminy_runs",
              "pvc_burden_pct", "pac_burden_pct", "ectopic_per_hour")
IRREG_KEYS = ("irregular_burden_pct", "irregular_window_count",
              "irregular_window_total")


# ==========================================================================
# 1. HRT（心率震荡）
# ==========================================================================
def hrt_summary(rr_ms: np.ndarray, is_nn: np.ndarray) -> dict:
    """HRT 汇总：一个记录一行（`metrics_wire.HRT_COLS` 的超集）。

    算法全部来自 `dc_hrt.py`，这里只做"扫全序列 → 逐室早参数 → 取中位数/分类"：

    1. :func:`dc_hrt.find_grim_vpcs` 按 Grimm 规则**独立于早搏检测器**扫全部心搏；
    2. 每个候选再过一遍 :func:`dc_hrt.grim_vpcs` + :func:`dc_hrt.hrt_params`；
    3. TO / TS / TT 取**逐室早中位数**（Schmidt 的均值口径另给 `to_pct_mean`）。

    返回键
    ------
    ``n_vpcs`` : int
        通过 Grimm 规则的合格室早数（**永远照实报**，即使不可用）。
    ``to_pct`` : float | None
        TO 中位数（%）。**≥0 为异常**。``hrt_usable=False`` 时为 None。
    ``ts_ms_per_beat`` : float | None
        TS 中位数（ms/beat，逐室早 TS）。**≤2.5 为异常**。不可用时 None。
    ``tt`` : float | None
        TT 中位数（1-based，1..11）。不可用时 None。
    ``hrt_class`` : int | None
        0/1/2（TO 异常记 1 项、TS 异常记 1 项）；**不可用时 None**——SPEC §6.4
        规定「有效室早 <20 ⇒ HRT 不可靠」，此时不给分类结论。需要"照算但别当真"
        的版本用非契约键 ``hrt_class_all``。
    ``hrt_usable`` : bool
        ``n_vpcs >= dc_hrt.HRT_MIN_PVC``（=20）。

    非契约键（便于对照，`metrics_wire` 会忽略）
    ------------------------------------------
    ``hrt_class_all``
        不管可用性、只要 ≥1 个室早就照算的分类（放在 note/报告里对照用）。
    ``to_pct_mean`` / ``ts_ms_per_beat_tachogram`` / ``tt_tachogram`` / ``rfi_ms_median``
        SPEC §6.4 主口径的 TS 是"先把各室早 postRRs 平均成平均 tachogram 再取最大
        5 点斜率"（Schmidt 顺序），而任务契约要求报**逐室早 TS 的中位数**。两者
        都给，避免下游各自猜。nTS（Hallstrom 归一）需要 RMSSD，不在这里算。

    耗时（本机实测，53 k 拍）
    ------------------------
    `find_grim_vpcs` 是 53 k 次 Python 循环 + numpy 切片，约 2–4 s/条；
    调用方（L2 重算整层）应把它当"每条记录一次"的成本，别放进 5 min 窗循环。
    """
    rr = np.asarray(rr_ms, dtype=float).ravel()
    nn = np.asarray(is_nn, dtype=bool).ravel()
    if nn.size != rr.size:
        raise ValueError(f"is_nn 与 rr_ms 长度不一致：{nn.size} vs {rr.size}")

    out: dict = {k: None for k in HRT_KEYS}
    out["n_vpcs"] = 0
    out["hrt_usable"] = False
    out["hrt_class_all"] = None
    out["to_pct_mean"] = None
    out["ts_ms_per_beat_tachogram"] = None
    out["tt_tachogram"] = None
    out["rfi_ms_median"] = None

    if rr.size < N_PRE + N_POST + 3:      # 一个 VPCS 至少要 5+1+1+15 个间期
        return out

    beats = find_grim_vpcs(rr, nn)
    # 极端情况：find_grim_vpcs 已保证 grim_vpcs 非 None，这里仍防御性再过滤
    vpcs = [v for v in (grim_vpcs(rr, int(b), nn) for b in beats) if v is not None]
    n = len(vpcs)
    out["n_vpcs"] = int(n)
    out["hrt_usable"] = bool(n >= HRT_MIN_PVC)
    if n == 0:
        return out

    params = [hrt_params(v) for v in vpcs]
    to = np.array([p["to_pct"] for p in params], dtype=float)
    ts = np.array([p["ts_ms_per_beat"] for p in params], dtype=float)
    tt = np.array([p["tt"] for p in params], dtype=float)
    rfi = np.array([p["rfi_ms"] for p in params], dtype=float)

    # 平均 tachogram 口径（SPEC §6.4 主口径）：postRRs 先平均，再取最大 5 点斜率
    post_mean = np.stack([v["post"] for v in vpcs], axis=0).mean(axis=0)
    ts_tach, tt_tach, _ = ts_of_tachogram(post_mean)

    out["to_pct_mean"] = float(to.mean())
    out["ts_ms_per_beat_tachogram"] = float(ts_tach)
    out["tt_tachogram"] = float(tt_tach)
    out["rfi_ms_median"] = float(np.median(rfi))

    # 方向别写反：TO ≥0 异常、TS ≤2.5 异常
    def _class_of(to_val: float, ts_val: float) -> int:
        to_ab = bool(to_val >= TO_NORMAL)
        ts_ab = bool(ts_val <= TS_NORMAL)
        return int(2 if (to_ab and ts_ab) else (1 if (to_ab or ts_ab) else 0))

    out["hrt_class_all"] = _class_of(float(np.median(to)), float(np.median(ts)))

    if not out["hrt_usable"]:
        # <20 个有效室早：数值与分类都不给（SPEC §6.4「不得给分类结论」）
        return out

    out["to_pct"] = float(np.median(to))
    out["ts_ms_per_beat"] = float(np.median(ts))
    out["tt"] = float(np.median(tt))
    out["hrt_class"] = out["hrt_class_all"]
    return out


# ==========================================================================
# 2. 心律失常模式（复合型早搏 + 负荷）
# ==========================================================================
def _runs(mask: np.ndarray) -> list[int]:
    """连续 True 的**段长度**列表（按出现顺序）。"""
    m = np.asarray(mask, dtype=bool).ravel()
    if m.size == 0:
        return []
    # 段边界：True 且 (首拍或前一拍 False)
    d = np.diff(np.concatenate([[False], m, [False]]).astype(np.int8))
    starts = np.flatnonzero(d == 1)
    ends = np.flatnonzero(d == -1)
    return [int(e - s) for s, e in zip(starts, ends)]


def _class_mask(class_arr, name: str) -> np.ndarray | None:
    """``class_arr`` → 等于 ``name`` 的 bool 掩码；``class_arr`` 为 None ⇒ None。"""
    if class_arr is None:
        return None
    arr = np.asarray(class_arr, dtype=object).ravel()
    return np.array([isinstance(x, str) and x == name for x in arr], dtype=bool)


def _two_gap_chains(idx: np.ndarray) -> list[int]:
    """"早搏-正常-早搏..."链：相邻早搏下标差恰好为 2 的**极大连续段**，返回其长度。

    长度是**早搏个数**（≥2 才算一条链）。二联律 = 链长 ≥ ``BIGEMINY_MIN``。
    与 legacy Python ETL 的 `bigeminy_runs` 口径一致（那边是 while 循环，这边向量化）。
    """
    if idx.size < 2:
        return []
    gap2 = np.diff(idx) == 2
    chains, cur = [], 1
    for ok in gap2:
        if ok:
            cur += 1
        else:
            if cur >= 2:
                chains.append(cur)
            cur = 1
    if cur >= 2:
        chains.append(cur)
    return chains


def arrhythmia_patterns(rr_ms: np.ndarray, ectopic_mask: np.ndarray,
                        class_arr=None) -> dict:
    """从**给定的**早搏掩码统计复合型模式与负荷（**不重新检测早搏**）。

    早搏检测属于 L1（原 Python ETL，已随 py 收敛删除）。这里只回答"这些早搏
    是怎么连的"，所以可以和检测改造并行开发、也可以用于 legacy 掩码回放。

    参数
    ----
    rr_ms : ndarray (n,)
        全 RR 序列（ms）。用于时间加权负荷与每小时频次。
    ectopic_mask : ndarray (n,) bool
        早搏**拍**掩码（与 `rr_ms` 等长；True = 该拍是早搏拍）。
    class_arr : ndarray (n,) object | None
        每拍分类，取值 ``"PVC_like"`` / ``"PAC_like"`` / None。给 None 时
        只算总数类，PVC/PAC 相关键与 ``nsvt`` 为 None。

    返回键
    ------
    ``couplets`` : int
        **恰好 2 连发**的段数（口径同 legacy `ectopy_couplets`：按段的长度分类，
        4 连发不计成 2 个成对）。
    ``triplets`` : int
        **恰好 3 连发**的段数。
    ``nsvt`` : int | None
        **连续 ≥3 个 PVC_like** 的段数（非持续性室速，临床最硬指标之一）。
        ``class_arr=None`` 时为 None。注意：单导 125 Hz 的 PVC_like 是**形态学
        推断**（`morph_corr<0.80`），不是电生理确诊。
    ``bigeminy_runs`` : int
        早搏-正常-早搏-正常-早搏-正常…（相邻早搏下标差恒为 2）的**极大段数**，
        段内早搏数 ≥3。
    ``pvc_burden_pct`` / ``pac_burden_pct`` : float | None
        **时间加权**占比（`metrics.burden_pct`：命中拍 rr 之和 / 总 rr 之和 ×100）。
        与 legacy `ectopic_burden_pct` 的"拍数/总拍数"不同，见 docstring 末尾。
    ``ectopic_per_hour`` : float | None
        早搏拍数 / 记录小时数（与 legacy 同口径）。

    非契约键（对照用）：``runs_total`` / ``runs_ge4`` / ``longest_run`` /
    ``n_ectopic`` / ``n_pvc_like`` / ``n_pac_like`` / ``couplet_pairs_any``。
    ``couplet_pairs_any`` 是"任意位置的相邻早搏对"数（4 连发算 3 对），
    可用来区分"按段计数"与"按对计数"两种口径的差异。

    ⚠️ 与 legacy 数字对照时注意
    ---------------------------
    legacy Python ETL 的检测阶段有**成对补检规则**（`couplet_first`：若某间期已
    判为"短+代偿"，且它前一个间期也短，则把前一拍也记为早搏）。统计阶段又是
    在**补检后的掩码**上数连发段，于是"1 个成对"被算了两次（补出来的第 1 拍
    + 原本的第 2 拍构成一个 length-2 段）。所以 legacy 的 `ectopic_couplets`
    **与补检规则同源，不是独立验证过的成对负荷**，偏高是预期的。
    """
    rr = np.asarray(rr_ms, dtype=float).ravel()
    mask = np.asarray(ectopic_mask, dtype=bool).ravel()
    if mask.size != rr.size:
        raise ValueError(f"ectopic_mask 与 rr_ms 长度不一致：{mask.size} vs {rr.size}")

    out: dict = {k: None for k in ARRHY_KEYS}
    out.update({k: None for k in ("runs_total", "runs_ge4", "longest_run",
                                  "n_ectopic", "n_pvc_like", "n_pac_like",
                                  "couplet_pairs_any")})
    out["couplets"] = 0
    out["triplets"] = 0
    out["bigeminy_runs"] = 0
    out["runs_total"] = 0
    out["runs_ge4"] = 0
    out["longest_run"] = 0
    out["n_ectopic"] = int(mask.sum())
    out["couplet_pairs_any"] = 0
    if mask.size == 0 and rr.size == 0:      # 空序列：计数类就是 0，不发生除零
        pvc = _class_mask(class_arr, PVC_LIKE)
        pac = _class_mask(class_arr, PAC_LIKE)
        if pvc is not None:
            out["n_pvc_like"] = 0
            out["nsvt"] = 0
        if pac is not None:
            out["n_pac_like"] = 0
        return out

    lens = _runs(mask)
    out["runs_total"] = len(lens)
    out["couplets"] = int(sum(1 for x in lens if x == 2))
    out["triplets"] = int(sum(1 for x in lens if x == 3))
    out["runs_ge4"] = int(sum(1 for x in lens if x >= 4))
    out["longest_run"] = int(max(lens)) if lens else 0
    out["couplet_pairs_any"] = int(sum(max(x - 1, 0) for x in lens))

    idx = np.flatnonzero(mask)
    chains = _two_gap_chains(idx)
    out["bigeminy_runs"] = int(sum(1 for c in chains if c >= BIGEMINY_MIN))

    total_ms = float(np.sum(rr))
    hours = total_ms / 3_600_000.0 if total_ms > 0 else 0.0
    out["ectopic_per_hour"] = float(out["n_ectopic"] / hours) if hours > 0 else None

    pvc = _class_mask(class_arr, PVC_LIKE)
    pac = _class_mask(class_arr, PAC_LIKE)
    if pvc is not None:
        if pvc.size != rr.size:
            raise ValueError(f"class_arr 与 rr_ms 长度不一致：{pvc.size} vs {rr.size}")
        out["n_pvc_like"] = int(pvc.sum())
        out["pvc_burden_pct"] = M.burden_pct(rr, mask & pvc)
        # NSVT：连续 ≥3 个 **PVC_like**（只数完全落在 PVC_like 上的段）
        out["nsvt"] = int(sum(1 for x in _runs(mask & pvc) if x >= 3))
    if pac is not None:
        out["n_pac_like"] = int(pac.sum())
        out["pac_burden_pct"] = M.burden_pct(rr, mask & pac)
    return out


# ==========================================================================
# 3. 节律不规则（AF 筛查代理）
# ==========================================================================
def rhythm_irregularity(rr_ms: np.ndarray, t_sec: np.ndarray) -> dict:
    """30 s 窗不规则负荷 —— **AF 筛查代理，不是 AF 诊断**。

    实现**完全复用** :func:`metrics.event_metrics`（SPEC §3 口径：30 s 窗内
    `pNN50 ≥ 40%` 且 `CV_RR ≥ 10%` 且 `n_beats ≥ 20` 记为"不规则"），
    这里只把那三个键透传出来。**不要**在本函数里重写分窗逻辑，否则会出现
    两套口径（`irregular_burden_pct` 与 L2 hourly 里的同名指标不一致）。

    参数
    ----
    rr_ms : ndarray (n,)
        全 RR 序列（ms）。
    t_sec : ndarray (n,) 或 (n+1,)
        每拍时间戳（秒，相对记录起点）。长度 n 或 n+1 都接受——`event_metrics`
        对两种都处理（`t_sec` 是 R 峰时刻，`rr[i]` 代表 beat i → i+1）。

    返回键
    ------
    ``irregular_burden_pct`` : float | None
        不规则窗占"有效窗（窗内 ≥20 拍）"的百分比（0–100）。
    ``irregular_window_count`` : int | None
        不规则窗数。
    ``irregular_window_total`` : int | None
        有效窗总数（分母）。
    ``n_windows`` 之外的键不返回；空序列 / <20 拍 ⇒ 三个键全 None。

    ⚠️ 假阳性（必须写进报告）
    -------------------------
    * 这不是 AF 诊断，设备是 **125 Hz 单导**，没有 P 波判据，只能看 RR 规则性。
    * **高 HRV 会假阳性**：窦性心律不齐、运动后恢复期、频发房早/室早都会把
      `pNN50`/`CV_RR` 推过阈值。本库实测 rec1（高 HRV：SDNN≈200 ms、
      pNN50≈49%）`irregular_burden_pct≈12.6%`，而 rec2 只有 0.39%——rec1 那个
      数字**更可能是运动+高 HRV**，不是房颤。
    * 早搏未剔除：一个早搏会同时制造"短 RR + 长 RR"，直接抬高窗内 pNN50。
      解读时必须和 `arrhythmia_patterns` 的负荷一起看。
    """
    rr = np.asarray(rr_ms, dtype=float).ravel()
    t = np.asarray(t_sec, dtype=float).ravel()
    out: dict = {k: None for k in IRREG_KEYS}
    if rr.size == 0 or t.size == 0:
        return out
    ev = M.event_metrics(rr, t)
    for k in IRREG_KEYS:
        v = ev.get(k)
        out[k] = None if v is None else (int(v) if isinstance(v, (int, np.integer))
                                         else float(v))
    return out
