# ios/core/tests —— ER1 文件回读引擎测试

被测实现：`../er1_file_sync.{h,c}`（可移植 C99，无 Foundation/文件系统依赖）。
本目录自带 **ER1 设备侧模拟器** 与 **全量故障注入测试**，桌面即可跑，不需要真机。

## 一条命令跑全量测试

```bash
# macOS / Linux / Git-Bash（Windows）
bash ios/core/tests/run_tests.sh

# Windows / PowerShell 7+
pwsh -File ios/core/tests/run_tests.ps1

# 想看引擎日志与状态 JSON 样例
bash ios/core/tests/run_tests.sh --verbose
pwsh -File ios/core/tests/run_tests.ps1 -Verbose
```

编译门禁（脚本内置）：`-std=c99 -Wall -Wextra -Werror`，任何警告=失败。
换编译器：`CC=gcc bash ios/core/tests/run_tests.sh`。
可选 sanitizer（两个脚本都支持 `CFLAGS_EXTRA`，空格分隔追加到编译命令）：

```bash
CFLAGS_EXTRA="-fsanitize=address,undefined" bash ios/core/tests/run_tests.sh
```

```powershell
# Windows：ASAN 运行时 DLL 目录要先进 PATH（clang 20.x 自带，路径里的 20 按实际版本改）
$env:PATH = "C:\Users\<you>\scoop\apps\llvm\current\lib\clang\20\lib\windows;$env:PATH"
$env:CFLAGS_EXTRA = "-fsanitize=address -g"
pwsh -File ios/core/tests/run_tests.ps1

# UBSAN（Windows 用 trap 模式，不依赖 ubsan_standalone 运行时）：
$env:CFLAGS_EXTRA = "-fsanitize=undefined -fsanitize-trap=undefined -fno-sanitize-recover=all"
pwsh -File ios/core/tests/run_tests.ps1
```

门禁 R1 复验记录（2026-11-07）：33 tests / 375 checks 全绿；同一套用例在
`-fsanitize=address` 与 UBSAN-trap 下均无报告。

当前结果（Windows clang 20.1，2026-11-07，门禁 R1 修复后）：

```
33 tests, 0 failed, 375 checks total
```

## 与 Python 参考实现逐字节对账

帧构造必须与 `er1lib/protocol.py`（`er1lib.frame.encode`）字节一致。C 测试里硬编码了
向量（含 `docs/ble-protocol.md` §4.2 的 R20261018103000 F2/F3/F4 真实帧）。

`tools/gen_sync_vectors.py` 跑**两段**：

1. Python（`er1lib.frame.encode`）↔ C 测试里硬编码的 hex；
2. **真正执行 C**：脚本把同一组向量生成成 `vec_expected.h`，编译并运行一个小探针
   （调用 `er1_sync_build_*` / `er1_crc8` 实算），逐条比对，输出 `C PROBE PASS`。
   探针临时目录在 `.tmp/vecprobe/`（跑完删掉），不污染仓库。

```bash
python3 ios/core/tests/tools/gen_sync_vectors.py
# 本机（Windows 无裸 python3）：
py -3 ios/core/tests/tools/gen_sync_vectors.py
# 没有 C 编译器时只跑 Python 段：
py -3 ios/core/tests/tools/gen_sync_vectors.py --python-only
```

预期输出末尾 `PASS: 8 vectors, 0 mismatch（Python↔硬编码 hex + C 探针）` 与
`C PROBE PASS (0 failures)`，并且 CRC-8/ATM("123456789") == 0xF4。
该脚本可直接接 CI，防协议字节漂移（Python 侧和 C 侧任一漂移都会 FAIL）。

## 文件

| 文件 | 说明 |
|---|---|
| `er1_sim.{h,c}` | ER1 设备侧模拟器（纯 C99，可被 macOS mule 复用）。请求帧进 → 响应帧字节出，带故障注入 |
| `er1_file_sync_test.c` | 33 个用例（测试桩 = 内存 `.partial` + 状态 JSON + 时钟） |
| `run_tests.sh` / `run_tests.ps1` | 一键编译 + 运行（均支持 `CC` / `CFLAGS_EXTRA`） |
| `tools/gen_sync_vectors.py` | Python ↔ 硬编码 hex ↔ **C 探针** 三方对账（er1lib 为真值） |

## 测试用例清单（用例名 → 覆盖的契约 §4 语义）

| 用例 | 覆盖点 |
|---|---|
| `builders_parsers` | 0xE4/0xF1–F4 帧向量（含 pkgNo/offset/u32 上限）、5 个解析器边界、文件名规则、配置默认值、初始状态 JSON |
| `happy_small` | 1 KB 小样本，chunk=244；BATTERY→LIST→OPEN→首个 F3(0)→…→END→VERIFY→NEXT→DONE；完成判据=offset==size |
| `happy_medium` | 300 KB 中样本，chunk=2048，147 块 |
| `partial_feed_and_garbage` | 每次 notify 只喂 1 字节（半包）+ 帧间垃圾字节，拆包器必须自恢复 |
| `drop_one_chunk` | 丢 1 个 0xF3 响应 → 超时后**同 offset 重发**，只补 1 次 |
| `empty_chunk_retry` | `len==0` 的 0xF3 响应 2 次 → 同 offset 重发，数据不丢 |
| `restart_after_4_drops` | 首发+3 次重发全丢 → 退避后**重新 OPEN**（F2 第 2 次），文件仍完整 |
| `corrupt_chunk_reverify` | 数据块翻字节（帧 CRC 合法）→ VERIFY 失败 → 丢弃半成品重下；最终字节一致 |
| `duplicate_chunk_reverify` | 同一块到两次 → offset 错位 → VERIFY 失败 → 重下 |
| `overshoot_last_chunk` | 尾块越界（设备回满 chunk）→ 只落盘 `min(len, size-offset)`，按完成处理 |
| `disconnect_resume_at_30pct` | 30% 处断连 → 再 `er1_sync_start()` **先 LIST**、从落盘 offset 续（300+700=1000，未从头重下） |
| `restart_resume_new_engine` | 进程重启（新引擎/新模拟器，磁盘+state.json 还在）→ 只拉剩余字节，首个 0xF3 offset>0 |
| `size_change_redownload` | 同名文件大小变化 → 丢弃半成品从 0 重下 |
| `state_json_corrupt_tolerated` | state.json 损坏 → 当无状态从头开始，不崩 |
| `charging_gate_from_battery` | 0xE4 报 charging!=0 → 不 LIST，直接 DONE（usb_occupied） |
| `charging_gate_from_caller` | 调用方 `set_charging(1)` → 一帧都不发，DONE（charging_gate） |
| `device_occupied_backoff` | 0xF1 回 0xFB DeviceOccupied → 退避后重试 LIST 成功 |
| `empty_list` | 空文件列表（content.len==0）→ DONE(no_files)，不发 F2 |
| `empty_file` | 0xF2 报 size==0 → 不发 F3、直接 F4 收尾并 finalize 空文件 |
| `max_files_per_session` | max_files=2 → 两个文件后 DONE(file_quota)；下次会话续完第三个（done[] 去重） |
| `budget_bytes_then_resume` | 会话预算（字节）到点 → 优雅 0xF4 + 保存 offset + DONE(budget)；下个会话续传 |
| `budget_time_and_resume` | 会话预算（时间）到点且请求在飞 → 优雅 0xF4；下个会话续传 |
| `cancel_then_resume` | 读到一半 cancel → 0xF4 收尾，partial+offset 保留；再 start 续传完成 |
| `skip_events_and_invalid_names` | `E*`/`X*`/`R123` 全部跳过，只回读 `^R\d{14}$` |
| `multi_file_serial` | 3 个文件串行、顺序不变、逐文件 F2/F4 |
| `u32_size_no_overflow` | 设备报 size=0xFFFFFFFF → offset 推进不回绕（244×2=488），预算可停 |
| `idempotent_start` | 重复 `er1_sync_start()` 不重发请求（BATTERY/LIST 等响应期间） |
| `cancel_sticky_lost_f4` | cancel 后收尾 0xF4 的响应丢失 → 只收尾：不再 OPEN、offset 不涨、终态 `cancelled`（门禁 B-1） |
| `cancel_during_backoff` | 0xFB 退避期间 cancel → 退避到期也不重新 LIST/OPEN，终态 `cancelled`（门禁 B-1） |
| `verify_fail_transient` | 一次性 VERIFY 失败（`verify_fail_next` 注入）→ 丢弃重下 1 次即成功 |
| `verify_fail_persistent_skips` | 持久 VERIFY 失败 → 重下 `max_restart_retry` 次后 skip 该文件并继续后面的文件，reason=`verify_failed`，不烧会话预算（门禁 B-2） |
| `chunk_4089_bytes` | 单块 4089 B（> 旧 4096 帧缓冲上限）正常拆出：9000 B 文件 3 块收全（门禁 B-3） |
| `state_json_deep_nesting` | 4090 层嵌套 `[` 的 state JSON 不栈溢出，按"无状态"从头开始（门禁 B-6） |

## 状态 JSON（引擎生成，iOS 端原样持久化）

契约 §4 要求含 `current{name,size,offset}` 与 `done[]`。格式：

```json
{"v":1,"current":{"name":"R20261018103000","size":2000,"offset":732},"done":[]}
```

- `current`：正在回读/被预算或取消中断的文件。`offset` 是**已成功落盘**字节数；
  引擎以 `partial_size()`（磁盘实际长度）为续传唯一真相，`size` 只用于判定"文件大小变化"。
- `current:null`：当前没有进行中的文件（未开始 / 已完成 / 刚换文件）。
- `done[]`：已 VERIFY 通过的文件名（上限 64，满则丢最旧）。用来跨会话去重、不再重下。
- 引擎内部解析/格式化缓冲 4096 B（`ER1_SYNC_STATE_JSON_CAP`），调用方给
  `state_load` 4 KB 以上即可（64 KB 绰绰有余）。
- VERIFY 顺序：`data_verify(.partial)` 通过后才 `partial_finalize`（rename/落库）；
  空文件跳过 CRC 校验直接 finalize。`on_file_done` 的 `dat_path` 恒 NULL。

完成 3 个文件后的真实样例（`multi_file_serial --verbose`）：

```json
{"v":1,"current":null,"done":["R20261018103000","R20261017103000","R20261016103000"]}
```

## 协议层限制：0xF3 响应无 offset 回显（重要，别高估去重能力）

`0xF3 READ_FILE_DATA` 的响应是**裸数据块**：没有 offset 回显、没有长度前缀、没有块序号。
因此：

- **重复块无法字节级去重**。同一块到两次时，引擎只能"收到就追加"，offset 被多推进
  一个块长；丢块同理（少推进）。协议层没有任何信息能判断"这块是不是我已经有的"。
  所谓"重叠字节丢弃"在本协议上**做不到**，本文档与代码都不做此宣称。
- 一旦错位，后面所有块都错位，只能**靠 VERIFY 兜底**：`data_verify`（magic + CRC16 +
  长度）比对失败 → 丢弃半成品、从 0 重下（`duplicate_chunk_reverify` / `corrupt_chunk_reverify`
  覆盖）。重下次数有上限（`max_restart_retry`），持久失败则 skip 该文件、reason 降级
  `verify_failed`，继续后面的文件（`verify_fail_persistent_skips`）。
- 状态 JSON 里的 `offset` 是"引擎已连续落盘的字节数"（自己算的），不是设备回显值；
  续传时以 `partial_size()`（磁盘实际长度）为唯一真相，所以**跨会话**不会重复追加，
  但**同一会话内**的重复/丢失块只能靠 CRC 事后发现。
- 推论：想真正省流量/省时间，只能改协议（让设备回显 offset 或块序号）；当前固件不支持。

## 给 macOS mule 复用模拟器

`er1_sim.h` 是纯 C99、无测试框架依赖，mule 直接编译 `er1_sim.c` 即可：

```c
Er1SimCfg sc; Er1Sim *sim;
er1_sim_cfg_default(&sc); sc.chunk = 2048;     /* 设备每 0xF3 回多少字节 */
sim = er1_sim_new(&sc);
er1_sim_add_file(sim, "R20261018103000", dat, dat_len);

/* 引擎 send 回调 → 模拟器 */
int my_send(void *ud, const uint8_t *frame, size_t n) {
    return er1_sim_send(sim, frame, n);
}
/* 主循环：把模拟器响应喂回 er1_sync_feed（可任意切分） */
while (er1_sim_pending(sim) > 0) {
    uint8_t buf[512];
    size_t n = er1_sim_read(sim, buf, sizeof buf);
    er1_sync_feed(engine, buf, n, now);
}
```

故障注入：`er1_sim_drop_next` / `er1_sim_duplicate_next_chunk` /
`er1_sim_corrupt_next_chunk` / `er1_sim_empty_next_chunks` / `er1_sim_set_overshoot` /
`er1_sim_set_stop_after_bytes`（断连）/ `er1_sim_set_charging` /
`er1_sim_set_error(cmd, code, times)` / `er1_sim_set_force_f2_size`。

## 未覆盖 / 风险（诚实清单）

1. **0xE4 响应布局是推断值**：`[state, percent, voltage u16 LE]` 取自官方
   `VTMBatteryInfo{state,percent,voltage}` 与旧栈 `BatteryInfo` 4 B；真机未验。
   引擎只依赖 `content[0]`（state!=0 = 插线），布局若有偏差只需改 `er1_sync_parse_battery`。
2. **设备单包大小/速率未知**：模拟器覆盖 244/2048/**4089**/overshoot；真机可能一次回
   224 B 或跨多个 notify（拆包器已覆盖）。引擎不假设包长，永远用 `len(chunk)` 推进；
   单帧上限是"u16 长度 + 64 KiB 粘包余量"，≥4096 B 的块不会被丢（`chunk_4089_bytes`）。
3. **真机未验**：无 BLE 栈、无真 ER1；`write-without-response` 丢帧、连接参数、
   iOS 后台调度都不在本测试范围（由 M3 mule + 真机阶段覆盖）。
4. **"文件大小变化才重下"依赖 state.json 的 `current.size`**：若 state.json 丢失而
   只剩半成品文件，引擎会按磁盘长度续传；真发生"同名新旧文件混写"时会由
   `data_verify` 的 CRC16 兜底发现并从 0 重下（安全网已测试）。
5. **不 pipelining**：严格 ping-pong（收一包才发下一包），与官方实现一致；
   未测试多包并发（官方明确不安全）。
6. **E\* 事件文件默认不下载**（契约 §4.6 可选）；跳过逻辑已测，下载逻辑未实现。
7. **0xE1/0xEC 握手不在本引擎**：适配器负责连接后握手；引擎从 0xE4 开始。
8. **时间预算是轮询式**：预算到点最迟在下一次 `er1_sync_tick` / 下一个块响应时生效
   （不会打断进行中的 `send`）；对 10 分钟级预算这是毫秒级误差。
9. **取消是粘性的**：`er1_sync_cancel()` 之后本次会话只会 `finish("cancelled")`，
   任何超时/退避/0xFB 都不会把文件重新拉起来；下一次 `er1_sync_start()` 才清标志。
10. **未在 macOS 上实跑**：本机（Windows clang 20）全绿；`run_tests.sh` 可直接在
    Mac 上跑（仓库既有 CI 同款 clang 命令）。ASAN 可用 `CFLAGS_EXTRA` 手动开
    （pwsh 版同样支持；Windows 需把 clang 的 ASAN 运行时目录加进 PATH）。
