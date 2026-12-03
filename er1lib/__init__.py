"""er1lib —— ER1 心电设备 BLE 协议 / ``.dat`` 记录的纯 Python 实现。

不用 App、不依赖官方 ``lepu-blepro`` AAR 也能拿到 ER1 的数据：

* :mod:`er1lib.frame`    0xA5 裸帧 + CRC8 组包/拆包/粘包
* :mod:`er1lib.protocol` 17 个命令构造 + 全部已还原响应的解析
* :mod:`er1lib.ecg`      ``.dat``（10B 头 + 1B/点差分压缩 + 20B 尾）解析、
                         逆差分编码器、官方 AI ``.txt`` / CSV / SVG 导出、int16→mV
* :mod:`er1lib.transport` BLE 传输（可选依赖 bleak，**未真机验证**）
* :mod:`er1lib.cli`      ``python -m er1lib replay|info|files|plot|live|download|scan``

协议与格式均来自 ``com.lepu.lepucare`` v2.8.0 的 jadx 反编译源码 + 官方 SDK/真实
``.dat`` 样本交叉验证，逐条依据见 ``docs/er1lib.md``。离线部分只用标准库，
自测：``py -3 scripts/er1_selftest.py``。
"""

from .ecg import (
    AI_AMPLIFY_FACTOR,
    AI_TEXT_PREFIX,
    APP_AI_TEXT_PREFIX,
    DAT_MAGIC,
    ECG_ADC_SCALE_MV,
    OFFICIAL_MV_PER_LSB,
    SAMPLE_RATE_HZ,
    DatError,
    DatFile,
    DatHeader,
    EcgText,
    adc_to_mv,
    build_dat,
    decode_delta,
    encode_delta,
    iter_delta,
    parse_aecg_lead,
    parse_dat,
    parse_dat_header,
    parse_ecg_text,
    render_svg,
    slice_seconds,
    to_ai_text,
    to_app_text,
    to_ecg_text,
    write_csv,
    write_svg,
    write_txt,
)
from .frame import (
    CRC8_TABLE,
    CommandEncoder,
    Frame,
    FrameError,
    FrameParser,
    crc8,
    encode,
    iter_frames,
    parse_frame,
)
from .protocol import (
    Ack,
    Er1Config,
    Er1Event,
    Er1EventFile,
    Er1File,
    Er1FileList,
    Er1Protocol,
    ErrorResponse,
    LepuDevice,
    ProtocolError,
    RawResponse,
    RtAxis,
    RtData,
    RtParam,
    RtWave,
    parse_response,
)

__version__ = "0.1.0"

__all__ = [
    "__version__",
    # frame
    "crc8",
    "CRC8_TABLE",
    "Frame",
    "FrameError",
    "FrameParser",
    "CommandEncoder",
    "encode",
    "parse_frame",
    "iter_frames",
    # protocol
    "Er1Protocol",
    "parse_response",
    "ProtocolError",
    "LepuDevice",
    "RtParam",
    "RtWave",
    "RtData",
    "RtAxis",
    "Er1Config",
    "Er1FileList",
    "Er1EventFile",
    "Er1Event",
    "Er1File",
    "Ack",
    "ErrorResponse",
    "RawResponse",
    # ecg
    "SAMPLE_RATE_HZ",
    "ECG_ADC_SCALE_MV",
    "OFFICIAL_MV_PER_LSB",
    "AI_AMPLIFY_FACTOR",
    "AI_TEXT_PREFIX",
    "APP_AI_TEXT_PREFIX",
    "DAT_MAGIC",
    "DatError",
    "DatFile",
    "DatHeader",
    "EcgText",
    "adc_to_mv",
    "iter_delta",
    "decode_delta",
    "encode_delta",
    "parse_dat_header",
    "parse_dat",
    "build_dat",
    "parse_ecg_text",
    "to_ai_text",
    "to_app_text",
    "to_ecg_text",
    "slice_seconds",
    "write_txt",
    "write_csv",
    "write_svg",
    "render_svg",
    "parse_aecg_lead",
]
