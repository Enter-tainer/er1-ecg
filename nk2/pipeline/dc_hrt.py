"""DC/AC（心率减速/加速能力，PRSA 法）与 HRT（心率震荡 TO/TS/TT）。



两个都是**预后/自主神经**指标，不能用普通 HRV 代替。



## DC / AC（Bauer et al. 2006）

用**相位整流信号平均（PRSA）**把与心搏同步的微小 RR 变化从噪声里平均出来：

锚点 = "RR 比前一拍长"（减速），对每个锚点取 ±L 拍的 RR 片段平均得到曲线 X(k)，然后

``DC = [X(0) + X(1) − X(−1) − X(−2)] / 4``（ms）；AC 用"RR 比前一拍短"的锚点并取反号。



## HRT（Schmidt et al. 1999；过滤规则 Grimm et al. 2003）

**关键口径（容易搞错，已按权威实现核对）**：一个室早的序列是



    preRRs(5 个正常间期) → couplRR(耦合间期) → compRR(代偿间期) → postRRs(15 个正常间期)



TO / TS **都只用 preRRs 与 postRRs，耦合间期和代偿间期都要排除**——

否则代偿间期（偏长）会把 TO 系统性推成正数。依据：

[RHRT (CRAN) vignette](https://rdrr.io/cran/RHRT/f/inst/doc/rhrt-vignette.Rmd)

的 HRT 对象槽位（`preRRs / couplRR / compRR / postRRs`）与 `plot(cropped=FALSE)`

"显示耦合与代偿间期" 的说明；公式本身：``TO = 100×[(RR₁+RR₂) − (RR₋₁+RR₋₂)] / (RR₋₁+RR₋₂)``。



* 过滤规则：`RFI = mean(preRRs)`；要求 `couplRR ≤ 0.8×RFI`、`compRR ≥ 1.2×RFI`、

  所有 pre/post 间期 ∈ [300, 2000] ms，且（与 RFI 偏差 ≤20%）或（与前一间期偏差 ≤200 ms）。

* TO：逐室早算后取均值/中位数（Schmidt 的顺序）。

* TS：把各室早的 postRRs **先平均成"平均 tachogram"再回归**（Schmidt 的顺序），

  取任意 5 个连续间期回归斜率的**最大值**（ms/拍）；另给逐室早 TS 中位数作对照。

* TT：最大斜率那个 5 点窗的起始位置（1-based，1..11）。

* nTS：Hallstrom 2004 / RHRT 的归一化（先归一到 800 ms，再减去与室早数/RMSSD 有关的项）。

* 可靠性：RHRT 式单侧 t 检验（TO 对 0、TS 对 2.5），p≥0.05 ⇒ **不可靠（NR）**，不给结论。

* 分类（Schmidt）：HRT0 = TO<0 且 TS>2.5（都正常）；HRT1 = 一项异常；HRT2 = 都异常。



> HRT 只在**可信的室早样早搏**上算，且要求 ≥20 个有效室早；不足时明确标"不可靠"。



产出：``prsa.parquet`` / ``dc_ac_global.parquet`` / ``dc_ac_hourly.parquet`` /

      ``hrt_beats.parquet`` / ``hrt_global.parquet`` / ``hrt_tachogram.parquet`` + 图



    py -3 nk2/pipeline/dc_hrt.py

"""

from __future__ import annotations

import argparse



import sys





try:  # Windows 控制台默认 GBK，中文/符号输出可能抛 UnicodeEncodeError

    sys.stdout.reconfigure(encoding=utf-8, errors=replace)

except Exception:

    pass

from pathlib import Path



import numpy as np

import pandas as pd

import pyarrow as pa

import pyarrow.parquet as pq

from scipy import stats



ROOT = Path(__file__).resolve().parents[2]

sys.path.insert(0, str(Path(__file__).resolve().parent))

sys.path.insert(0, str(ROOT / "nk2" / "tools"))



import metrics as M  # noqa: E402

import store as ST  # noqa: E402



PQ = ROOT / "nk2" / "out" / "parquet"

FIG = ROOT / "nk2" / "fig"

CSV = ROOT / "nk2" / "metrics"



#: 记录起点（本地时间，UTC+8）——所有图都用本地时间

T0_LOCAL = None           # 由 --record 决定，main 里从 records.t0_local 读（见 SPEC §6.5：图用本地时间）



PRSA_L = 5               # PRSA 半窗（拍）；DC 公式只用 k∈[-2,1]

N_PRE = 5                # Grimm 过滤规则用到的耦合前正常间期数

N_POST = 15              # 代偿间期之后的正常间期数（RR₁..RR₁₅）

HRT_SEG = 5              # TS 回归窗长

HRT_MIN_PVC = 20         # 有效室早少于此 ⇒ HRT 不可靠

TS_NORMAL = 2.5          # ms/拍，TS > 2.5 为正常

TO_NORMAL = 0.0          # %，TO < 0 为正常

RFI_COUPL_MAX = 0.80     # 耦合间期 ≤ 0.80×RFI

RFI_COMP_MIN = 1.20      # 代偿间期 ≥ 1.20×RFI

REG_MIN_MS, REG_MAX_MS = 300.0, 2000.0

REG_REL_TOL, REG_ABS_TOL = 0.20, 200.0





# ==========================================================================

# PRSA / DC / AC

# ==========================================================================

def prsa(rr: np.ndarray, valid: np.ndarray, *, L: int = PRSA_L,

         anchor: str = "decel", exclude_consecutive: bool = False):

    """相位整流信号平均。返回 ``(curve, n_anchors)``，curve[k+L] 对应 k=-L..L。"""

    n = rr.size

    if n < 2 * L + 1:

        return None, 0

    cond = np.zeros(n, dtype=bool)

    if anchor == "decel":

        cond[1:] = rr[1:] > rr[:-1]

    else:

        cond[1:] = rr[1:] < rr[:-1]

    cond &= valid

    idx = np.flatnonzero(cond)

    idx = idx[(idx >= L) & (idx < n - L)]

    if idx.size == 0:

        return None, 0

    okm = np.array([valid[i - L:i + L + 1].all() for i in idx])

    idx = idx[okm]

    if exclude_consecutive and idx.size:

        keep = np.ones(idx.size, dtype=bool)

        keep[1:] = np.diff(idx) != 1

        idx = idx[keep]

    if idx.size == 0:

        return None, 0

    mat = np.stack([rr[i - L:i + L + 1] for i in idx])

    return mat.mean(axis=0), int(idx.size)





def dc_from_curve(curve: np.ndarray, L: int = PRSA_L) -> float:

    """``DC = [X(0)+X(1)−X(−1)−X(−2)]/4``（curve 下标 L 即 k=0）。"""

    return float((curve[L] + curve[L + 1] - curve[L - 1] - curve[L - 2]) / 4.0)





def ac_from_curve(curve: np.ndarray, L: int = PRSA_L) -> float:

    """加速能力：对"RR 变短"锚点的 PRSA 曲线取反号（使正常人为正）。"""

    return float((curve[L - 1] + curve[L - 2] - curve[L] - curve[L + 1]) / 4.0)





# ==========================================================================

# HRT

# ==========================================================================

def grim_vpcs(rr: np.ndarray, b: int, is_nn: np.ndarray):

    """按 Grimm 2003 / RHRT 过滤规则切出一个室早的 VPCS；不合格返回 None。



    下标约定：``b`` = 室早**拍**的索引 ⇒ 耦合间期 = ``rr[b-1]``、代偿间期 = ``rr[b]``、

    preRRs = ``rr[b-1-N_PRE : b-1]``、postRRs = ``rr[b+1 : b+1+N_POST]``。

    """

    if b - 1 - N_PRE < 0 or b + N_POST >= rr.size:

        return None

    pre = rr[b - 1 - N_PRE:b - 1]

    coupl, comp = rr[b - 1], rr[b]

    post = rr[b + 1:b + 1 + N_POST]

    win = rr[b - 1 - N_PRE:b + 1 + N_POST]          # 含耦合/代偿，用于 NN 有效性检查

    if not is_nn[b - 1 - N_PRE:b + 1 + N_POST].all():

        return None

    reg = np.concatenate([pre, post])

    if not np.all((reg >= REG_MIN_MS) & (reg <= REG_MAX_MS)):

        return None

    rfi = float(pre.mean())

    if rfi <= 0 or coupl > RFI_COUPL_MAX * rfi or comp < RFI_COMP_MIN * rfi:

        return None

    # 与 RFI 偏差 >20% 且 与前一间期偏差 >200 ms ⇒ 判为不合格（Grimm 的两条并行规则）

    prevs = np.concatenate([[rr[b - 2 - N_PRE]], reg[:-1]])

    dev_rel = np.abs(reg - rfi) / rfi

    dev_abs = np.abs(reg - prevs)

    if np.any((dev_rel > REG_REL_TOL) & (dev_abs > REG_ABS_TOL)):

        return None

    return dict(pre=pre, coupl=float(coupl), comp=float(comp), post=post, rfi=rfi,

                window_valid=True)





def find_grim_vpcs(rr: np.ndarray, is_nn: np.ndarray) -> list[int]:

    """**独立于早搏检测器**地按规则扫描全部心搏，返回满足 Grimm 规则的室早拍索引。



    这是 RHRT `vectorToHRT()` 在没有注释时的做法（纯规则搜索）。注意其已知局限：

    如果某个房早周围的间期恰好满足规则，也会被当成室早 —— 所以本脚本同时给出

    "形态学证实的室早样子集"，两套结果都报。

    """

    out = []

    for b in range(1, rr.size):

        if grim_vpcs(rr, b, is_nn) is not None:

            out.append(b)

    return out





def hrt_params(v: dict) -> dict:

    """从一个合格 VPCS 求 TO / TS / TT（TO 与 TS 都只用 preRRs 与 postRRs）。"""

    y = v["post"]

    ref = (v["pre"][-1] + v["pre"][-2]) / 2.0      # RR₋₁/RR₋₂ 的均值

    to = 100.0 * ((y[0] + y[1]) / 2.0 - ref) / ref

    slopes = [float(np.polyfit(np.arange(HRT_SEG), y[j:j + HRT_SEG], 1)[0])

              for j in range(0, N_POST - HRT_SEG + 1)]

    ts = float(max(slopes))

    tt = int(np.argmax(slopes)) + 1

    return dict(to_pct=float(to), ts_ms_per_beat=ts, tt=int(tt),

                ts_all_slopes=slopes, rfi_ms=float(v["rfi"]))





def ts_of_tachogram(post_mean: np.ndarray) -> tuple[float, int, list[float]]:

    slopes = [float(np.polyfit(np.arange(HRT_SEG), post_mean[j:j + HRT_SEG], 1)[0])

              for j in range(0, N_POST - HRT_SEG + 1)]

    return float(max(slopes)), int(np.argmax(slopes)) + 1, slopes





def unit_tests() -> tuple[bool, list[str]]:

    """解析可验证的构造（HRT 用修正后的正确窗口）。"""

    msgs, ok = [], True

    # --- DC/AC：周期 3 斜坡 [a,b,c] ⇒ DC=(c−a)/8, AC=(c−a)/4 ---

    a, b_, c = 800.0, 900.0, 1000.0

    rr = np.tile([a, b_, c], 400).astype(float)

    cu, na = prsa(rr, np.ones(rr.size, bool), anchor="decel")

    ca, nb = prsa(rr, np.ones(rr.size, bool), anchor="accel")

    for tag, got, exp in (("DC", dc_from_curve(cu), (c - a) / 8.0),

                          ("AC", ac_from_curve(ca), (c - a) / 4.0)):

        good = abs(got - exp) < 1e-9

        ok &= good

        msgs.append(f"{tag} 周期3斜坡: {got:.6f} vs 期望 {exp:.6f} -> {'PASS' if good else 'FAIL'}")

    msgs.append(f"常数列无锚点: n={prsa(np.full(100, 800.0), np.ones(100, bool))[1]}"

                f"（应 0）-> {'PASS' if prsa(np.full(100, 800.0), np.ones(100, bool))[1] == 0 else 'FAIL'}")

    ok &= prsa(np.full(100, 800.0), np.ones(100, bool))[1] == 0



    # --- HRT：构造一个完全可控的室早（TS/TT 的最大值唯一，避免浮点并列）---

    n = 60

    rr2 = np.full(n, 800.0)

    bb = 20                                  # 室早拍

    rr2[bb - 1] = 500.0                      # 耦合 500 (0.625×RFI ✓)

    rr2[bb] = 1100.0                         # 代偿 1100 (1.375×RFI ✓)

    rr2[bb + 1:bb + 1 + N_POST] = 800.0      # 先全部 800

    rr2[bb + 1:bb + 9] = [780.0, 800.0, 800.0, 800.0, 850.0, 900.0, 950.0, 1000.0]

    #   post = [780,800,800,800,850,900,950,1000,800,...]

    #   TO = 100×((780+800)/2 − 800)/800 = −1.25%

    #   5 点窗斜率 j=0..5 -> 14, 25, 40, 50, 0, −35  => max 唯一在 j=3 (1-based TT=4), TS=50

    is_nn = np.ones(n, bool)

    v = grim_vpcs(rr2, bb, is_nn)

    msgs.append(f"Grimm 过滤接受构造室早: {'PASS' if v is not None else 'FAIL'}")

    ok &= v is not None

    p = hrt_params(v)

    for tag, got, exp in (("TO", p["to_pct"], -1.25), ("TS", p["ts_ms_per_beat"], 50.0),

                          ("TT", float(p["tt"]), 4.0)):

        good = abs(got - exp) < 1e-9

        ok &= good

        msgs.append(f"HRT {tag}: {got} vs 期望 {exp} -> {'PASS' if good else 'FAIL'}")

    # 反向：post 头两拍更长 ⇒ TO 应为正（异常方向）

    rr3 = rr2.copy()

    rr3[bb + 1] = 830.0

    rr3[bb + 2] = 840.0

    p3 = hrt_params(grim_vpcs(rr3, bb, is_nn))

    good = p3["to_pct"] > 0

    ok &= good

    msgs.append(f"HRT 异常方向（post 更长 => TO>0）: TO={p3['to_pct']:.4f}% -> "

                f"{'PASS' if good else 'FAIL'}")

    # 代偿间期不满足 ≥1.2×RFI ⇒ 必须被过滤掉

    rr4 = rr2.copy()

    rr4[bb] = 900.0

    good = grim_vpcs(rr4, bb, is_nn) is None

    ok &= good

    msgs.append(f"Grimm 拒绝代偿不足(900<1.2×800): {'PASS' if good else 'FAIL'}")

    # 耦合间期过长 ⇒ 必须被过滤

    rr5 = rr2.copy()

    rr5[bb - 1] = 700.0

    good = grim_vpcs(rr5, bb, is_nn) is None

    ok &= good

    msgs.append(f"Grimm 拒绝耦合过长(700>0.8×800): {'PASS' if good else 'FAIL'}")

    return bool(ok), msgs





# ==========================================================================

def main(argv: list[str] | None = None) -> int:

    global T0_LOCAL

    ap = argparse.ArgumentParser(description="DC/AC（PRSA）与 HRT")

    ap.add_argument("--record", default=None, help="record_id；库里 1 条时可省略")

    a = ap.parse_args(argv)

    rec_id = ST.pick_record(PQ, a.record)

    fig_dir = ST.fig_dir(ROOT, rec_id)

    csv_dir = ST.csv_dir(ROOT, rec_id)

    _recs = ST.list_records(PQ)

    T0_LOCAL = pd.Timestamp(_recs.loc[_recs["record_id"] == rec_id, "t0_local"].iloc[0])

    ok_ut, msgs = unit_tests()

    print("== 解析构造单元测试 ==")

    for m in msgs:

        print("  " + m)

    if not ok_ut:

        print("!! 单元测试未通过，终止")

        return 1



    rrdf = pq.read_table(PQ / "rr_intervals.parquet",

                         filters=[("record_id", "=", rec_id)]).to_pandas()

    rr = rrdf["rr_ms"].to_numpy(dtype=float)

    pk = np.asarray(rrdf["r_peak_index"].to_numpy(), dtype=np.int64)

    t_sec = np.asarray(rrdf["r_peak_t_sec"].to_numpy(), dtype=float)

    is_nn = rrdf["is_nn"].to_numpy()



    # ---- DC / AC ----

    print(f"\n=== DC/AC（PRSA, L={PRSA_L}）—— {rec_id}，{int(is_nn.sum()):,} 个 NN ===")

    variants = {}

    for tag, exc in (("all", False), ("no_consecutive", True)):

        for anchor in ("decel", "accel"):

            cu, na = prsa(rr, is_nn, anchor=anchor, exclude_consecutive=exc)

            v = None if cu is None else (dc_from_curve(cu) if anchor == "decel"

                                         else ac_from_curve(cu))

            variants[(tag, anchor)] = (cu, na, v)

            print(f"  {anchor:5s} anchors={na:6,}  {tag:15s} -> "

                  f"{'DC' if anchor == 'decel' else 'AC'} = {v:7.3f} ms")

    dc_curve, dc_n, dc_v = variants[("all", "decel")]

    ac_curve, ac_n, ac_v = variants[("all", "accel")]

    dc_nc = variants[("no_consecutive", "decel")][2]

    ac_nc = variants[("no_consecutive", "accel")][2]



    # ---- 逐小时 DC/AC ----

    hour = np.floor(t_sec / 3600.0).astype(int)

    hrows = []

    for h in np.unique(hour):

        anchor_ok = is_nn.copy()

        anchor_ok[hour != h] = False

        if anchor_ok.sum() < 200:

            continue

        cu_h, na_h = prsa(rr, anchor_ok, anchor="decel")

        ca_h, nb_h = prsa(rr, anchor_ok, anchor="accel")

        sel = (hour == h) & is_nn

        hrows.append(dict(

            record_id=rec_id, hour_index=int(h),

            t_start_local=(T0_LOCAL + pd.to_timedelta(float(h) * 3600.0, unit="s")),

            n_nn=int(anchor_ok.sum()),

            dc_ms=dc_from_curve(cu_h) if cu_h is not None else None,

            ac_ms=ac_from_curve(ca_h) if ca_h is not None else None,

            n_decel_anchors=na_h, n_accel_anchors=nb_h,

            mean_hr_bpm=float(60000.0 / np.mean(rr[sel])) if sel.any() else None,

        ))

    hdf = pd.DataFrame(hrows)



    # ---- HRT ----

    e = pq.read_table(PQ / "ectopy_beats.parquet",

                      filters=[("record_id", "=", rec_id)]).to_pandas() \
        if (PQ / "ectopy_beats.parquet").exists() else pd.DataFrame()

    all_idx = set(e["ectopic_index"].tolist()) if len(e) else set()



    def hrt_on(subset: pd.DataFrame, label: str, rule_scan: bool = False) -> pd.DataFrame:

        beats = ([int(x) for x in subset["ectopic_index"]] if not rule_scan

                 else find_grim_vpcs(rr, is_nn))

        recs = []

        for b in beats:

            if not rule_scan and any((x != b and abs(x - b) <= N_POST + N_PRE) for x in all_idx):

                continue                                    # 窗口内还有别的早搏 ⇒ 放弃

            v = grim_vpcs(rr, b, is_nn)

            if v is None:

                continue

            p = hrt_params(v)

            cls = ""

            if len(e):

                hit = e[e["ectopic_index"] == b]

                cls = str(hit["ectopic_class"].iloc[0]) if len(hit) else "not_detected"

            to, ts, tt = p["to_pct"], p["ts_ms_per_beat"], p["tt"]

            recs.append(dict(record_id=rec_id, subset=label, ectopic_index=b,

                             r_peak_index=int(pk[b]) if b < pk.size else None,

                             t_sec=float(t_sec[b]) if b < t_sec.size else None,

                             t_local=(T0_LOCAL + pd.to_timedelta(

                                 float(t_sec[b]) if b < t_sec.size else 0.0, unit="s")),

                             ectopic_class=cls,

                             coupling_ms=v["coupl"], compensatory_ms=v["comp"],

                             rfi_ms=v["rfi"],

                             coupling_ratio=v["coupl"] / v["rfi"],

                             comp_ratio=v["comp"] / v["rfi"],

                             to_pct=to, ts_ms_per_beat=ts, tt=tt,

                             **{f"rr_{i + 1}": float(x) for i, x in enumerate(v["post"])}))

        return pd.DataFrame(recs)



    def post_matrix(s: pd.DataFrame) -> np.ndarray:

        """从 hrt_beats 的 rr_1..rr_15 列还原 (n_vpc, 15) 矩阵。"""

        return np.stack([s[f"rr_{i}"].to_numpy(dtype=float) for i in range(1, N_POST + 1)],

                        axis=1)



    df_all_e = e if len(e) else pd.DataFrame(columns=["ectopic_index", "ectopic_class",

                                                      "artifact_suspect"])

    if len(df_all_e):

        sub_pvc = df_all_e[(df_all_e["ectopic_class"] == "PVC_like") & df_all_e["reliable"]]

        sub_any = df_all_e

    else:

        sub_pvc = sub_any = df_all_e

    hb_rule = hrt_on(pd.DataFrame(), "grim_rule_scan", rule_scan=True)

    hb_pvc = hrt_on(sub_pvc, "pvc_reliable")

    hb_any = hrt_on(sub_any, "all_ectopics")

    hb = pd.concat([x for x in (hb_rule, hb_pvc, hb_any) if len(x)], ignore_index=True) \
        if (len(hb_rule) or len(hb_pvc) or len(hb_any)) \
        else pd.DataFrame(columns=["record_id", "subset", "ectopic_index", "r_peak_index",

                                   "t_sec", "t_local", "ectopic_class", "coupling_ms",

                                   "compensatory_ms", "rfi_ms", "coupling_ratio",

                                   "comp_ratio", "to_pct", "ts_ms_per_beat", "tt"])



    # ---- 指标长表 ----

    rows: list[dict] = []



    def add(metric, value, unit="", method=None, n=None, note=None, scope="record"):

        rows.append(dict(record_id=rec_id, scope=scope, metric=metric,

                         value=None if value is None else float(value),

                         unit=unit, method=method, n_used=n, note=note))



    m_prsa = "self:dc_hrt.prsa (Bauer 2006)"

    add("dc", dc_v, "ms", m_prsa, int(dc_n),

        f"PRSA L={PRSA_L}，锚点=RR 相对前一拍上升（含连续锚点）")

    add("ac", ac_v, "ms", m_prsa, int(ac_n),

        f"PRSA L={PRSA_L}，锚点=RR 相对前一拍下降，取反号")

    add("dc_no_consecutive", dc_nc, "ms", m_prsa, int(dc_n),

        "剔除连续锚点（锚点之间至少隔 1 拍）的敏感性分析")

    add("ac_no_consecutive", ac_nc, "ms", m_prsa, None, "同上")

    add("dc_ac_ratio", (dc_v / ac_v) if (dc_v and ac_v) else None, "1", m_prsa)

    add("dc_n_decel_anchors", dc_n, "count", m_prsa)

    add("ac_n_accel_anchors", ac_n, "count", m_prsa)

    add("dc_mean_rr_ms", float(np.mean(rr[is_nn])), "ms", "self:dc_hrt",

        int(is_nn.sum()), "PRSA 所用 NN 均值（DC 与心率水平相关，需一起看）")



    for subset, desc in (("grim_rule_scan", "纯规则扫描（RHRT vectorToHRT 口径，主口径）"),

                         ("pvc_reliable", "其中形态学亦证实为室早样"),

                         ("all_ectopics", "早搏检测器命中且过 Grimm 规则（对照）")):

        s = hb[hb["subset"] == subset] if len(hb) else hb

        n = len(s)

        add(f"hrt_n_{subset}", n, "count", "self:dc_hrt.grim_vpcs", n,

            f"通过 Grimm 过滤规则的有效室早数；{desc}")

        if n == 0:

            add(f"hrt_verdict_{subset}", None, "", "self:dc_hrt", 0,

                "无有效室早 ⇒ HRT 无法计算")

            continue

        enough = n >= HRT_MIN_PVC

        tag = "" if enough else f"**有效室早仅 {n} 个（<{HRT_MIN_PVC}）⇒ HRT 不可靠**"

        # TO：逐室早后平均（Schmidt 顺序）

        to_mean, to_med = float(s["to_pct"].mean()), float(s["to_pct"].median())

        # TS：先把 postRRs 平均成平均 tachogram 再回归（Schmidt 顺序）

        post_mean = post_matrix(s).mean(axis=0)

        ts_avg, tt_avg, _ = ts_of_tachogram(post_mean)

        ts_med = float(s["ts_ms_per_beat"].median())

        add("hrt_to_mean_" + subset, to_mean, "%", "self:dc_hrt.hrt_params", n,

            f"TO<0 为正常；RR₋₁/RR₋₂ = 耦合间期之前的正常间期（**不含耦合与代偿间期**）。{tag}")

        add("hrt_to_median_" + subset, to_med, "%", "self:dc_hrt.hrt_params", n, tag)

        add("hrt_ts_" + subset, ts_avg, "ms/beat", "self:dc_hrt.ts_of_tachogram", n,

            f"TS>2.5 为正常；由**平均 tachogram** 求得（Schmidt 顺序）。{tag}")

        add("hrt_ts_per_beat_median_" + subset, ts_med, "ms/beat",

            "self:dc_hrt.hrt_params", n, f"逐室早 TS 的中位数（对照）。{tag}")

        add("hrt_tt_" + subset, float(tt_avg), "index", "self:dc_hrt.ts_of_tachogram", n,

            f"最大斜率窗的起始位置（1..{N_POST - HRT_SEG + 1}，基于平均 tachogram）。{tag}")

        add("hrt_mean_rfi_ms_" + subset, float(s["rfi_ms"].mean()), "ms",

            "self:dc_hrt.grim_vpcs", n, "参考间期 RFI（耦合前 5 个正常间期均值）")

        # nTS（Hallstrom 2004 / RHRT）：先归一到 800 ms，再扣与室早数/RMSSD 有关的项

        rmssd = float(np.sqrt(np.mean(np.diff(rr[is_nn]) ** 2)))

        ts_800 = ts_avg * (800.0 / float(s["rfi_ms"].mean()))

        nts = ts_800 - 0.02475 * (N_POST - 2) ** 0.9449 * (rmssd / np.sqrt(n))

        add("hrt_ts_normalized_800_" + subset, ts_800, "ms/beat", "self:dc_hrt(Hallstrom 归一)",

            n, f"TS 归一到 800 ms 间期（HR 75 bpm）后的值。{tag}")

        add("hrt_nts_hallstrom_" + subset, nts, "ms/beat", "self:dc_hrt(Hallstrom 2004)",

            n, "RHRT 实现的 Hallstrom 归一化 TS（已扣室早数/RMSSD 项）")

        # 可靠性：RHRT 式单侧 t 检验

        if n >= 3:

            p_to = float(stats.ttest_1samp(s["to_pct"], TO_NORMAL, alternative="greater").pvalue)

            p_ts = float(stats.ttest_1samp(s["ts_ms_per_beat"], TS_NORMAL,

                                           alternative="less").pvalue)

            add("hrt_to_pvalue_" + subset, p_to, "1", "scipy:ttest_1samp(one-sided)", n,

                "H0: mean(TO)=0 vs H1: >0（越异常越显著）；p≥0.05 ⇒ 不可靠（NR）")

            add("hrt_ts_pvalue_" + subset, p_ts, "1", "scipy:ttest_1samp(one-sided)", n,

                "H0: mean(TS)=2.5 vs H1: <2.5；p≥0.05 ⇒ 不可靠（NR）")

            to_ab = to_mean >= TO_NORMAL

            ts_ab = ts_avg <= TS_NORMAL

            cls = 2 if (to_ab and ts_ab) else (1 if (to_ab or ts_ab) else 0)

            reliable = (p_to < 0.05 or p_ts < 0.05)

            add("hrt_class_" + subset, float(cls), "0/1/2", "self:dc_hrt(Schmidt 分类)", n,

                f"HRT{cls}（0=都正常, 1=一项异常, 2=都异常）；TO={'异常' if to_ab else '正常'}"

                f", TS={'异常' if ts_ab else '正常'}；"

                f"{'分类可靠(p<0.05)' if reliable else '**分类不可靠（p≥0.05，按 RHRT 应为 NR）**'}。{tag}")

            verdict = (f"HRT{cls}（TO={to_mean:+.2f}% p={p_to:.3f}；"

                       f"TS={ts_avg:.2f} ms/beat p={p_ts:.3f}）")

            if not reliable:

                verdict += " ⇒ **分类不可靠（RHRT 口径应为 NR），不下结论**"

            if not enough:

                verdict += f" 且有效室早仅 {n} 个（<{HRT_MIN_PVC}）"

            add("hrt_verdict_" + subset, None, "", "self:dc_hrt", n, verdict)

        add(f"hrt_abnormal_pct_{subset}",

            float(100.0 * ((s["to_pct"] >= TO_NORMAL) | (s["ts_ms_per_beat"] <= TS_NORMAL)).mean()),

            "%", "self:dc_hrt(Schmidt 判据)", n, f"逐室早按 TO≥0 或 TS≤2.5 判异常的占比。{tag}")



    gdf = pd.DataFrame(rows)



    # ---- 平均 tachogram（画图 + 复算用）----

    tach_rows = []

    for subset in ("grim_rule_scan", "pvc_reliable", "all_ectopics"):

        s = hb[hb["subset"] == subset] if len(hb) else hb

        if not len(s):

            continue

        pm = post_matrix(s).mean(axis=0)

        for i, v in enumerate(pm, start=1):

            tach_rows.append(dict(record_id=rec_id, subset=subset,

                                  rr_index=i, mean_rr_ms=float(v), n_vpc=int(len(s))))

    tdf = pd.DataFrame(tach_rows)

    hb_out = hb



    # ---- 写盘 ----

    if dc_curve is not None:

        k = np.arange(-PRSA_L, PRSA_L + 1)

        ST.merge_write(pa.table({ "record_id": pa.array([rec_id] * k.size, pa.string()), "k": pa.array(k, pa.int32()), "dc_prsa_ms": pa.array(dc_curve, pa.float64()), "ac_prsa_ms": pa.array(ac_curve, pa.float64()), }),
                   PQ / "prsa.parquet", rec_id)

    ST.merge_write(pa.Table.from_pandas(gdf, preserve_index=False),
                   PQ / "dc_ac_global.parquet", rec_id)

    ST.merge_write(pa.Table.from_pandas(hdf, preserve_index=False),
                   PQ / "dc_ac_hourly.parquet", rec_id)

    ST.merge_write(pa.Table.from_pandas(hb_out, preserve_index=False),
                   PQ / "hrt_beats.parquet", rec_id)

    ST.merge_write(pa.Table.from_pandas(gdf[gdf["metric"].str.startswith("hrt_")], preserve_index=False),
                   PQ / "hrt_global.parquet", rec_id)

    ST.merge_write(pa.Table.from_pandas(tdf, preserve_index=False),
                   PQ / "hrt_tachogram.parquet", rec_id)

    CSV.mkdir(parents=True, exist_ok=True)

    gdf.to_csv(csv_dir / "dc_ac_global.csv", index=False)

    hdf.to_csv(csv_dir / "dc_ac_hourly.csv", index=False)

    hb_out.to_csv(csv_dir / "hrt_beats.csv", index=False)

    tdf.to_csv(csv_dir / "hrt_tachogram.csv", index=False)



    # ---- 图（全部本地时间 UTC+8）----

    import matplotlib

    matplotlib.use("Agg")

    import matplotlib.pyplot as plt

    FIG.mkdir(parents=True, exist_ok=True)



    if dc_curve is not None:

        fig, ax = plt.subplots(1, 2, figsize=(11, 3.8))

        k = np.arange(-PRSA_L, PRSA_L + 1)

        ax[0].plot(k, dc_curve - dc_curve[PRSA_L], "o-", label="deceleration anchors")

        ax[0].axhline(0, c="k", lw=.8)

        ax[0].set_title(f"PRSA (DC) — DC = {dc_v:.2f} ms, {dc_n:,} anchors")

        ax[0].set_xlabel("k (beats from anchor)"); ax[0].set_ylabel("ΔRR (ms)")

        ax[1].plot(k, ac_curve - ac_curve[PRSA_L], "s-", c="C3", label="acceleration anchors")

        ax[1].axhline(0, c="k", lw=.8)

        ax[1].set_title(f"PRSA (AC) — AC = {ac_v:.2f} ms, {ac_n:,} anchors")

        ax[1].set_xlabel("k (beats from anchor)")

        for a in ax:

            a.grid(alpha=.3); a.legend(fontsize=8)

        fig.tight_layout(); fig.savefig(fig_dir / "10_prsa_dc_ac.png", dpi=130); plt.close(fig)



    if not hdf.empty:

        fig, ax = plt.subplots(figsize=(11, 3.4))

        xs = pd.to_datetime(hdf["t_start_local"])

        ax.plot(xs, hdf["dc_ms"], "o-", label="DC")

        ax.plot(xs, hdf["ac_ms"], "s-", c="C3", label="AC")

        ax.set_xlabel("time (local, UTC+8)"); ax.set_ylabel("ms")

        ax.set_title("DC / AC per hour (local time)")

        ax.legend(); ax.grid(alpha=.3)

        fig.autofmt_xdate(); fig.tight_layout()

        fig.savefig(fig_dir / "12_dc_ac_hourly.png", dpi=130); plt.close(fig)



    if len(hb):

        fig, ax = plt.subplots(1, 2, figsize=(11.5, 4.0))

        for subset, col, lab in (("grim_rule_scan", "C2", "rule scan (all beats)"),

                                 ("pvc_reliable", "C3", "morphology-confirmed PVC"),

                                 ("all_ectopics", "C0", "ectopy-detector hits")):

            s = hb[hb["subset"] == subset]

            if len(s):

                ax[0].scatter(s["to_pct"], s["ts_ms_per_beat"], s=32, alpha=.85, c=col,

                              label=f"{lab} (n={len(s)})")

        ax[0].axvline(TO_NORMAL, ls="--", c="k", lw=.8)

        ax[0].axhline(TS_NORMAL, ls="--", c="k", lw=.8)

        ax[0].set_xlabel("TO (%, normal < 0)"); ax[0].set_ylabel("TS (ms/beat, normal > 2.5)")

        ax[0].set_title("HRT per VPC\nnormal quadrant = lower-right")

        ax[0].legend(fontsize=8); ax[0].grid(alpha=.3)

        if len(tdf):

            for subset, col in (("grim_rule_scan", "C2"), ("pvc_reliable", "C3"),

                                ("all_ectopics", "C0")):

                t2 = tdf[tdf["subset"] == subset]

                if len(t2):

                    n_v = int(t2["n_vpc"].iloc[0])

                    ax[1].plot(t2["rr_index"], t2["mean_rr_ms"], "o-", c=col,

                               label=f"{subset} (n={n_v})")

            ax[1].set_xlabel("RR index after compensatory interval (RR$_1$..RR$_{15}$)")

            ax[1].set_ylabel("RR (ms)")

            ax[1].set_title("Averaged post-VPC tachogram")

            ax[1].legend(fontsize=8); ax[1].grid(alpha=.3)

        fig.tight_layout(); fig.savefig(fig_dir / "11_hrt.png", dpi=130); plt.close(fig)



    print(f"\nDC = {dc_v:.2f} ms (anchors {dc_n:,})   AC = {ac_v:.2f} ms (anchors {ac_n:,})")

    print(f"  no-consecutive: DC {dc_nc:.2f} / AC {ac_nc:.2f} ms")

    print(f"过 Grimm 规则的室早：规则扫描 {len(hb_rule)} 个 / 形态证实 {len(hb_pvc)} 个 / "

          f"检测器命中 {len(hb_any)} 个")

    for subset in ("grim_rule_scan", "pvc_reliable"):

        s = hb[hb["subset"] == subset] if len(hb) else hb

        if not len(s):

            continue

        pm = post_matrix(s).mean(axis=0)

        ts_avg, tt_avg, _ = ts_of_tachogram(pm)

        p_to = stats.ttest_1samp(s["to_pct"], TO_NORMAL, alternative="greater").pvalue

        p_ts = stats.ttest_1samp(s["ts_ms_per_beat"], TS_NORMAL, alternative="less").pvalue

        print(f"  [{subset}] n={len(s)}  TO均{s['to_pct'].mean():+.2f}% (中位 "

              f"{s['to_pct'].median():+.2f})  TS {ts_avg:.2f} ms/beat  TT {tt_avg}  "

              f"p(TO)={p_to:.3f} p(TS)={p_ts:.3f} => "

              f"{'可靠' if (p_to < 0.05 or p_ts < 0.05) else '不可靠(NR)'}"

              + ("  [n<20]" if len(s) < HRT_MIN_PVC else ""))

    print("[done] -> prsa / dc_ac_global / dc_ac_hourly / hrt_beats / hrt_global / hrt_tachogram")

    return 0





if __name__ == "__main__":

    raise SystemExit(main())

