"""ER1 RR 增强桥（rr-bridge）。

把乐普 ER1 变成"能把 RR 间期广播出去的标准 BLE 心率带"：

    真实 ER1（0x2A37 只有 1 Hz HR，没有 RR）
        │  bleak 作 central，轮询私有通道 GET_RT_DATA(0x03)
        ▼
    er1_central.py   ── 复用 er1lib 的 Er1Protocol / FrameParser / parse_rt_data
        │             产出 RtChunk(hr, 125 Hz 波形 mV, sysFlag)
        ▼
    rpeak.py         ── 125 Hz 波形 → R 峰 → 逐拍 RR（Pan–Tompkins 变体）
        ▼
    hr_peripheral.py ── bless 作 peripheral，广播 0x180D，
                       0x2A37 notify（flags bit4=1，带 RR，单位 1/1024 s）
        ▼
    HRV / 跑步动态类客户端（Garmin、Polar、nRF Connect、Linux 订阅脚本…）

模块按依赖从下到上：``synth_ecg`` → ``rpeak`` → ``er1_central``/``hr_peripheral`` → ``main``。
``er1_central`` 依赖 bleak，``hr_peripheral`` 依赖 bless，两者都是**可选依赖**：
没装时模块仍可 import（只在真正使用时抛错），所以本机 Windows 也能跑全部单测。
"""

from __future__ import annotations

import pathlib
import sys

#: 仓库根（bridge/ 的上一级）。er1lib 与本包同级，需要它才能 import er1lib。
REPO_ROOT = pathlib.Path(__file__).resolve().parents[1]
if str(REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(REPO_ROOT))

__version__ = "0.1.0"

__all__ = ["__version__", "REPO_ROOT"]
