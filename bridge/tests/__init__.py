"""bridge 单测包（纯标准库 ``unittest``，无需 pytest）。

运行方式（仓库根目录）::

    uv run python -m unittest discover -s bridge/tests -t . -v

设计原则：**所有测试都不连真机**。数据来源只有两种：
* ``bridge.synth_ecg`` 合成 125 Hz 心电（带真值 R 峰）
* 仓库里已有的事实数据（``er1lib/samples/*``：真实 15 s 心电、抓包帧）
"""
