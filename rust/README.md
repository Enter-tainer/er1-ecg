# rust/ —— ER1 心电计算核（原生 + WASM）

同一份代码，两个宿主：

| 宿主 | 用途 |
|---|---|
| 原生 (`ecg-cli`, `cargo test`) | golden 对账、回刷历史数据、CI |
| `wasm32-unknown-unknown` | 浏览器里拖拽入库时现场算完、现场写 parquet |

## 构建

> ⚠️ **本机必须先把 TMP/TEMP 指到工作区**，否则 MSVC 的 `cl.exe` 写不了
> `%TEMP%` 里的中间文件，会报 `C1083: Cannot open compiler intermediate file ... Permission denied`。
> PowerShell 每开一个新会话都要设一次：
>
> ```powershell
> $env:TMP  = "<repo>\.tmp\rusttmp"
> $env:TEMP = $env:TMP
> New-Item -ItemType Directory -Force -Path $env:TMP | Out-Null
> ```

### 原生（默认，开发用这个迭代最快）

```powershell
cd rust
cargo test --release          # 含 golden 对账
cargo run --release -p ecg-cli -- ..\inbox\R20261027223833 --out ..\.tmp\cli-out
```

### WASM

`parquet` 的 zstd 后端是 C 代码，交叉编译到 wasm32 需要一个能出 wasm 的 C 编译器。
本机已验证可用的组合是 scoop 装的 LLVM：

```powershell
$env:CC  = "clang"
$env:AR  = "llvm-ar"
cargo build --release --target wasm32-unknown-unknown
# 或用 wasm-pack 出 npm 包（给前端直接 import）
wasm-pack build ecg-core --release --target web --out-dir ../cf/web/src/wasm
```

已验证的依赖版本（2026-10-29）：`parquet 57.3.2` + `zstd 0.13.3` + `zstd-sys 2.1.2`。
产出的文件用 DuckDB 读回显示 `compression=ZSTD`、`encodings=RLE,DELTA_BINARY_PACKED`、
`dictionary_page_offset=NULL`（即字典已关）。

## 模块

| 文件 | 职责 | 参考实现 |
|---|---|---|
| `src/types.rs` | 共享类型、时间换算、mv 换算 | `nk2/SPEC.md` §0 |
| `src/decode.rs` | `.dat` → ADC | `er1lib/ecg.py` |
| `src/rpeak.rs` | R 峰检测 | `ios/core/rpeak.c`（已验证） |
| `src/rr.rs` | 峰 → 逐拍 RR + 质量标记 | `nk2/SPEC.md` §1.2 |
| `src/metrics.rs` | L2 四张表 | `nk2/pipeline/{metrics,build_metrics,spectral}.py` |
| `src/parquet_out.rs` | 6 个 parquet 对象 | `nk2/SPEC.md` §1.1 编码契约 |
| `src/wasm.rs` | wasm-bindgen 边界 | — |

## 两条硬约束

1. **编码参数不能丢**：ZSTD（云端 `signal` level 1、其余表 3 / 本地 Python 湖 9）
   + `dictionary_enabled(false)` + 整数列 `DELTA_BINARY_PACKED`。
   丢了体积会从 1.25 B/点 涨到 2.47×。
   level 只是体积/速度权衡（`signal` 1 vs 3 差 0.11% 体积、1.8× 速度；3 vs 9 差 0.08% 体积、2.96× 速度），
   但 codec / encoding / dictionary / row group 必须原样。
   `"adc".parse::<ColumnPath>()` 编译不过，要用 `ColumnPath::from("adc")`。
2. **不要"改进"算法**：`rpeak.rs` 是 `ios/core/rpeak.c` 的逐位移植，连 numpy/scipy
   的边界行为（percentile 线性插值、平台极大值、稳定排序、抛物线插值判零）
   都要照抄，否则 golden 对账过不去。
