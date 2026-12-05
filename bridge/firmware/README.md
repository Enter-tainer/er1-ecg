# ER1 心率桥 · 嵌入式固件（nRF52 / ESP32）

> 同一份 C 核心，跑在两种 MCU 上：**连 ER1 拉私有 125 Hz 心电波形 → 算 R 峰/RR → 广播标准 BLE 心率服务 `0x180D`**。
> 对客户端而言就是一条普通心率带（Polar H10 同类），客户端不需要知道 ER1 的存在。

---

## 1. 为什么是一份核心 + 两个薄平台层

```
                ┌──────────────────────────────┐
                │  core/  平台无关 C11（约 1100 行）│
                │  er1_proto.c   CRC8/组帧/解帧/RT_DATA/0x2A37
                │  er1_dsp.c     带通/包络/自适应阈值/峰定位/合成心电
                │  er1_bridge.c  对齐去重、漏拍处理、兜底心率
                └───────────┬──────────────────┘
                 ┌──────────┴──────────┐
        nrf52/   │                     │   esp32/
      Zephyr     │                     │   ESP-IDF
   （bsim 可测） │                     │ （esp-emu 可测）
```

平台层只做三件事：**喂样本 / 发广播 / 收广播**。算法与协议一行都不用重写，
所以换芯片不会引入"行为漂移"。

`core/` 与已有的 Python 版（`bridge/rpeak.py`）、Kotlin 版（`bridge/android/.../Dsp.kt`）
参数完全一致：Butterworth 3 阶 5–25 Hz 零相位、120 ms 积分窗、`thr = med + 0.25*(p92-med)`、
噪声门 `p99/med ≥ 4.5`、`min_rr=300 ms`、`max_rr=2000 ms`、`post_ctx=200 ms`、`pre_ctx=600 ms`。

---

## 2. 主机单元测试（不需要任何硬件，已实测通过）

```powershell
clang -std=c11 -O2 -I core core/er1_proto.c core/er1_dsp.c core/er1_bridge.c host_test/test_core.c -o build/test_core
./build/test_core
```

实测结果（Windows clang 20，**44 项检查 0 失败**）：

```
目标HR |  拍数 | 平均RR(ms) |   MAE(ms) | 最大偏差(ms)
   60  |    29 |     1000.0 |      0.00 |         0.01
   90  |    43 |      666.7 |      0.16 |         0.25
  120  |    58 |      500.0 |      0.33 |         0.36
   45  |    21 |     1333.3 |      0.12 |         0.19

噪声σ(mV) | 拍数 |   MAE(ms) | 最大偏差(ms)
     0.05 |   29 |      0.27 |         0.64
     0.10 |   29 |      0.54 |         1.29
     0.20 |   29 |      1.09 |         2.75

纯噪声 60 s：误检 0 个峰
HRV（RSA 0.08）：SDNN 51.2 ms，RMSSD 71.9 ms
```

覆盖范围：CRC8 标准向量（`"123456789" → 0xF4`）、组帧/粘包/坏 CRC 丢弃、
RT_DATA 字段与 `0x7FFF` 无效点、`0x2A37` 字节级（`16 3C 00 04` = 1000 ms）、
流式检测精度、噪声鲁棒性、NaN 重置、桥接的重复块/序号跳变/3 s 兜底。

静态内存占用（实测 `sizeof`）：

| 结构 | 大小 |
|---|---|
| `rpeak_t`（检测器全部状态） | 28.1 KB |
| `er1_bridge_t` | 28.1 KB |
| `er1_parser_t` | 2.0 KB |
| 合计（不含 BLE 栈） | **30.1 KB** |

→ nRF52840（256 KB RAM）、ESP32（520 KB）都很宽裕；nRF52832（64 KB）与 SoftDevice 共存偏紧，但可跑。

---

## 3. nRF52（Zephyr）

### 3.1 演示模式（默认，可在 BabbleSim 模拟器里空跑）

```bash
west build -b nrf52840dk/nrf52840 bridge/firmware/nrf52
west flash
```

也可以直接在 **nrf52_bsim** 上跑（无硬件）：

```bash
west build -b nrf52_bsim bridge/firmware/nrf52
cp build/zephyr/zephyr.exe $BSIM_OUT_PATH/bin/bs_er1_bridge.exe
```

### 3.2 真实模式（连 ER1）

```bash
west build -b nrf52840dk/nrf52840 bridge/firmware/nrf52 -- -DEXTRA_CONF_FILE=real.conf
```

行为：扫描名字以 `ER1` 开头的设备 → 连接 → 发现私有服务 `14839ac4-…` →
订阅通知通道 `0734594A-…` → 每 200 ms 向 `8B00ACE7-…` 发 `GET_RT_DATA(0x7D)` 请求 →
解析回包波形 → 检测 → 广播 `0x180D`。

### 3.3 客户端验收

用 Zephyr 自带示例当"手表"：

```bash
west build -b nrf52_bsim samples/bluetooth/central_hr
```

它会订阅 `0x2A37` 并打印心率——如果数字在跳，说明整条链路通了。

---

## 4. ESP32（ESP-IDF + NimBLE）

```bash
cd bridge/firmware/esp32
idf.py set-target esp32c3        # C3/S3/C6 都行；经典 ESP32 无官方模拟器
idf.py build
idf.py -p COMx flash monitor
```

真实模式：`idf.py menuconfig` → `ER1 心率桥` → 打开 `真实模式`，或
`idf.py -D CONFIG_ER1_REAL_MODE=y build`。

`main/app_main.c` 负责外设端（HRS 服务 + 广播），`main/er1_central.c` 负责中央端
（扫描/连接/发现/订阅/轮询），由 `CONFIG_ER1_REAL_MODE` 决定是否编入。

---

## 5. 模拟器验证（官方工具，需 WSL2）

| 平台 | 官方模拟器 | BLE 能力 | 结论 |
|---|---|---|---|
| nRF52 | **nrf52_bsim**（BabbleSim，Zephyr board） | **真无线链路**，多设备可互相发现/连接，官方 CI 用它跑 GATT notify | ✅ 最适合端到端 |
| ESP32 | **esp-emu**（2026-05 发布，Beta） | HCI 层拦截 + Bumble 虚拟控制器，主机协议栈真跑 | ⚠️ 只支持 C3/C5/C6/H2/P4/S3，**不支持经典 ESP32**；仅 Linux/WSL2 |

两条都已派人在 WSL2 上实际搭建，报告见 `.tmp/bsim-report.md` / `.tmp/esp-report.md`。

---

## 6. 红线（本固件严格遵守）

1. **只读**：只订阅 ER1 的通知 + 发 `GET_RT_DATA` 请求；不写配置、不改参数、不碰 DFU。
2. 不实现任何厂商服务器的认证接口，不使用 APK 里硬编码的密钥。
3. 不做固件分发/修改；本项目与 ER1 原厂无关。
4. 广播内容只有标准心率服务，不夹带设备序列号等隐私字段。

---

## 7. 已知限制

1. **RR 的医学精度未验证**：单测证明算法在合成信号上 MAE < 0.4 ms，但真实人体 + 真实电极的
   端到端精度需要与参考设备（Polar H10 等）对照。
2. **采样率 125 vs 128 Hz 未定案**：两套滤波器系数都已内置，改一个宏即可切换；
   若搞错会带来 ±2.4% 的系统性 RR 偏差。
3. **双角色共存需实测**：同一颗芯片同时做 central（连 ER1）与 peripheral（被手表连），
   模拟器不建模射频时分，必须真机验证。
4. **nRF52832 + SoftDevice 内存偏紧**：28 KB 检测器状态 + BLE 栈，建议用 nRF52840。
5. **ER1 单连接**：桥占用 ER1 时，乐普 App 用不了（设备属性，非本固件问题）。
