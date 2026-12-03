//! `ecg-cli` 的 ECGL0 子命令：`l0-encode` / `l0-decode` / `l0-bench`。
//!
//! 三个子命令的输入都同时支持两种形态（自动识别，不靠扩展名）：
//!
//! | 输入 | 识别 | 说明 |
//! |---|---|---|
//! | `part-00000.parquet`（`data/signal/record_id=*/`） | 首 4 字节 `PAR1` | 读 `adc`/`valid`/`ts` 三列真值 |
//! | `RYYYYMMDDHHMMSS`（设备 `.dat`） | 其它 | 走 `ecg_core::decode::decode_dat` |
//!
//! 为什么 parquet 也当输入：本机没有原始 `.dat`（`Downloads/` 下无 `R*.dat`），而
//! `adc` 列就是 `.dat` 解码后的逐点真值；下游 `verify-eval` 也用它做真值对照。
//!
//! 锚点（R 峰）来源，按优先级：
//! 1. `--events <events.parquet>` 显式指定；
//! 2. 输入是 `data/signal/record_id=<RID>/part-00000.parquet` 时，自动取
//!    `data/events/record_id=<RID>/part-00000.parquet` 的 `r_peak_index`；
//! 3. `--detect-anchors`：现场跑 `ecg_core::rpeak::detect_rpeaks`（慢，但 .dat 也能用）；
//! 4. 都没有 → 不给锚点，全走 mode 0。
//!
//! 用法：
//! ```text
//! ecg-cli l0-encode <in> <out.ecgl0> [--events P] [--detect-anchors] [--no-anchors] [--block N]
//! ecg-cli l0-decode <in.ecgl0> <out.raw | --check> [--parquet truth.parquet]
//! ecg-cli l0-bench  <in> [--events P] [--windows 300]
//! ```

use std::path::{Path, PathBuf};
use std::process::ExitCode;
use std::time::Instant;

use ecg_core::l0::{self, DecodedL0, EncodeStats, L0Config, L0Header};

/// 结果类型：CLI 只做搬运和展示，用 `String` 带上下文足够。
type R<T> = Result<T, String>;

// ---------------------------------------------------------------------------
// 输入
// ---------------------------------------------------------------------------

/// 一份待编码的真值。
struct Input {
    adc: Vec<i16>,
    /// `None` ⇒ 由 `adc == 32767` 推导（14 条真实记录上与 valid 列完全等价）。
    valid: Option<Vec<u8>>,
    t0_unix_ms: i64,
    fs_hz: u32,
    label: String,
    /// 输入 parquet 文件本身的字节数（体积对比基线用）。
    parquet_bytes: Option<u64>,
}

fn ms(since: Instant) -> f64 {
    since.elapsed().as_secs_f64() * 1000.0
}

/// 首 4 字节是否为 `PAR1`（parquet 魔数）。
fn is_parquet(p: &Path) -> bool {
    use std::io::Read;
    let mut head = [0u8; 4];
    match std::fs::File::open(p) {
        Ok(mut f) => f.read_exact(&mut head).is_ok() && &head == b"PAR1",
        Err(_) => false,
    }
}

/// 从 ts 列推 `(t0, fs)`：要求等间隔且整除 1000（与容器派生公式一致）。
fn fs_from_ts(ts: &[i64]) -> R<(i64, u32)> {
    if ts.len() < 2 {
        return Err("ts 列太短，无法推断采样率".into());
    }
    let t0 = ts[0];
    let step = ts[1] - ts[0];
    if step <= 0 || step > 1000 {
        return Err(format!("ts 步长异常: {step} ms"));
    }
    if 1000 % step != 0 {
        return Err(format!("ts 步长 {step} ms 不能整除 1000"));
    }
    let fs = (1000 / step) as u32;
    l0::check_regular_ts(t0, fs, ts).map_err(|e| format!("{e}"))?;
    Ok((t0, fs))
}

fn load_input(p: &Path) -> R<Input> {
    let label = p
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("input")
        .to_string();
    if is_parquet(p) {
        let sig = l0::read_parquet_adc(p).map_err(|e| format!("读 parquet: {e}"))?;
        if sig.is_empty() {
            return Err("parquet 里 adc 为空".into());
        }
        let (t0, fs) = fs_from_ts(&sig.ts)?;
        let parquet_bytes = std::fs::metadata(p).ok().map(|m| m.len());
        // 用 RID 做 label 更可读
        let label = rid_of_parquet_path(p).unwrap_or(label);
        return Ok(Input {
            adc: sig.adc,
            valid: Some(sig.valid),
            // ts 已在上面用 `fs_from_ts` 校验并折算出 (t0, fs)，容器里不存 ts
            t0_unix_ms: t0,
            fs_hz: fs,
            label,
            parquet_bytes,
        });
    }

    // 设备 .dat
    let bytes = std::fs::read(p).map_err(|e| format!("读 {}: {e}", p.display()))?;
    let rid = label.clone();
    let rec = ecg_core::decode::decode_dat(&bytes, &rid).map_err(|e| format!("解码 .dat: {e}"))?;
    Ok(Input {
        adc: rec.adc,
        valid: None,
        t0_unix_ms: rec.meta.t0_unix_ms,
        fs_hz: rec.meta.fs,
        label: rid,
        parquet_bytes: None,
    })
}

/// `.../signal/record_id=<RID>/part-00000.parquet` → `<RID>`。
fn rid_of_parquet_path(p: &Path) -> Option<String> {
    for comp in p.components() {
        if let std::path::Component::Normal(s) = comp {
            if let Some(rid) = s.to_str().and_then(|s| s.strip_prefix("record_id=")) {
                return Some(rid.to_string());
            }
        }
    }
    None
}

/// 由输入路径推同记录的 events parquet（`signal` → `events`）。
fn sibling_events(p: &Path) -> Option<PathBuf> {
    let rid = rid_of_parquet_path(p)?;
    // 找到 data 根：.../signal/record_id=<RID>/part-00000.parquet 的祖父
    let rec_dir = p.parent()?; // record_id=<RID>
    let kind_dir = rec_dir.parent()?; // signal
    let root = kind_dir.parent()?; // data
    let cand = root
        .join("events")
        .join(format!("record_id={rid}"))
        .join("part-00000.parquet");
    if cand.exists() {
        Some(cand)
    } else {
        None
    }
}

/// 解析锚点（见模块文档的 3 级优先级）。
fn resolve_anchors(
    input_path: &Path,
    events: Option<&Path>,
    no_anchors: bool,
) -> R<(Vec<u32>, String)> {
    if no_anchors {
        return Ok((Vec::new(), "禁用（--no-anchors）".into()));
    }
    if let Some(p) = events {
        let a = l0::read_parquet_peak_index(p).map_err(|e| format!("读 events: {e}"))?;
        return Ok((a, format!("--events {}", p.display())));
    }
    if let Some(p) = sibling_events(input_path) {
        let a = l0::read_parquet_peak_index(&p).map_err(|e| format!("读 events: {e}"))?;
        return Ok((a, format!("同级 events（{}）", p.display())));
    }
    Ok((Vec::new(), "无（全 mode 0）".into()))
}


// ---------------------------------------------------------------------------
// 先验概率表 I/O（离线实验：不进格式、不进 model_id）
// ---------------------------------------------------------------------------

/// 读 `u16` LE 数组（先验表 = `n_ctx * n_slot` 个 u16，行优先）。
fn read_u16_file(p: &Path) -> R<Vec<u16>> {
    let bytes = std::fs::read(p).map_err(|e| format!("读 {}: {e}", p.display()))?;
    if bytes.len() % 2 != 0 {
        return Err(format!("{} 长度不是偶数（不是 u16 数组）", p.display()));
    }
    Ok(bytes
        .chunks_exact(2)
        .map(|c| u16::from_le_bytes([c[0], c[1]]))
        .collect())
}

/// 写 `u16` LE 数组。
fn write_u16_file(p: &Path, v: &[u16]) -> R<()> {
    let mut buf = Vec::with_capacity(v.len() * 2);
    for &x in v {
        buf.extend_from_slice(&x.to_le_bytes());
    }
    std::fs::write(p, buf).map_err(|e| format!("写 {}: {e}", p.display()))
}

/// 编码（可选先验输入 / 快照输出）。返回 `(码流, 统计, 本次使用的先验)`。
fn encode_with_prior(
    input: &Input,
    anchors: &[u32],
    cfg: &L0Config,
    model: &ModelArgs,
) -> R<(Vec<u8>, ecg_core::l0::EncodeStats, Option<Vec<u16>>)> {
    let prior = match &model.prior_in {
        Some(p) => Some(read_u16_file(p)?),
        None => None,
    };
    // `.dat` 输入没有 valid 列：按 `adc == 32767` 推导（与历史行为/parquet valid 列等价）
    let derived = if input.valid.is_none() {
        l0::derive_valid(&input.adc)
    } else {
        None
    };
    let valid_ref = input.valid.as_deref().or(derived.as_deref());
    let mut snapshot: Vec<u16> = Vec::new();
    let want_out = model.prior_out.is_some();
    let (bytes, stats) = l0::encode_l0_ex(
        &input.adc,
        valid_ref,
        input.t0_unix_ms,
        input.fs_hz,
        if anchors.is_empty() {
            None
        } else {
            Some(anchors)
        },
        cfg,
        prior.as_deref(),
        if want_out { Some(&mut snapshot) } else { None },
    )
    .map_err(|e| format!("编码: {e}"))?;
    if let Some(p) = &model.prior_out {
        write_u16_file(p, &snapshot)?;
    }
    Ok((bytes, stats, prior))
}

// ---------------------------------------------------------------------------
// l0-encode
// ---------------------------------------------------------------------------

/// 模型参数（`--block / --sync / --bins / --model / --ltp`），三处子命令共用。
struct ModelArgs {
    block: u32,
    sync: u32,
    bins: u32,
    /// 是否显式给了 `--bins`（否则按记录长度自动选，见 `L0Config::auto_for`）
    bins_set: bool,
    /// 模型编号（`model_id`），见 `l0::ModelSpec::from_id` 的表。
    model: u8,
    model_set: bool,
    /// 是否显式给了 `--sync`（否则用模型分档默认值：model 3 → 524288）
    sync_set: bool,
    /// 先验概率表输入（离线实验；**不进码流/不进 model_id**）。
    prior_in: Option<PathBuf>,
    /// 编码结束时的概率表快照输出（离线实验）。
    prior_out: Option<PathBuf>,
    ltp: bool,
}

impl Default for ModelArgs {
    fn default() -> Self {
        Self {
            block: l0::DEFAULT_BLOCK_SAMPLES,
            sync: l0::DEFAULT_SYNC_SAMPLES,
            bins: l0::DEFAULT_PHASE_BINS,
            bins_set: false,
            model: l0::L0_MODEL_ID,
            model_set: false,
            sync_set: false,
            prior_in: None,
            prior_out: None,
            ltp: false,
        }
    }
}

impl ModelArgs {
    /// 生成编码配置：未显式给 `--bins` / `--model` 时按记录长度自动降级（`L0Config::auto_for`）。
    fn cfg(&self, n_samples: u32) -> L0Config {
        let mut c = if self.model_set {
            L0Config::with_model(self.model)
        } else if self.bins_set {
            L0Config::default()
        } else {
            L0Config::auto_for(n_samples)
        };
        c.block_samples = self.block;
        // 只在显式给了 --sync 时覆盖；否则用模型分档默认值（with_model/uto_for 已设好）
        if self.sync_set {
            c.sync_samples = self.sync;
        }
        if self.bins_set {
            c.phase_bins = self.bins;
        }
        if self.model_set {
            c.model = self.model;
        }
        c.ltp = self.ltp;
        c
    }

    /// 尝试吃掉一个参数（命中返回 `true` 并推进 `i`）。
    fn try_parse(&mut self, args: &[String], i: &mut usize) -> R<bool> {
        match args[*i].as_str() {
            "--block" => {
                *i += 1;
                self.block = args
                    .get(*i)
                    .ok_or("--block 缺少数值")?
                    .parse()
                    .map_err(|e| format!("--block: {e}"))?;
            }
            "--sync" => {
                *i += 1;
                self.sync_set = true;
                self.sync = args
                    .get(*i)
                    .ok_or("--sync 缺少数值")?
                    .parse()
                    .map_err(|e| format!("--sync: {e}"))?;
            }
            "--bins" => {
                *i += 1;
                self.bins_set = true;
                self.bins = args
                    .get(*i)
                    .ok_or("--bins 缺少数值")?
                    .parse()
                    .map_err(|e| format!("--bins: {e}"))?;
            }
            "--model" => {
                *i += 1;
                self.model_set = true;
                self.model = args
                    .get(*i)
                    .ok_or("--model 缺少数值")?
                    .parse()
                    .map_err(|e| format!("--model: {e}"))?;
            }
            "--prior-in" => {
                *i += 1;
                self.prior_in = Some(PathBuf::from(args.get(*i).ok_or("--prior-in 缺少路径")?));
            }
            "--prior-out" => {
                *i += 1;
                self.prior_out = Some(PathBuf::from(args.get(*i).ok_or("--prior-out 缺少路径")?));
            }
            "--ltp" => self.ltp = true,
            _ => return Ok(false),
        }
        Ok(true)
    }
}

/// `l0-encode <in> <out.ecgl0> [--events P] [--no-anchors] [--block N]`
pub fn cmd_encode(args: &[String]) -> ExitCode {
    match encode_impl(args) {
        Ok(()) => ExitCode::SUCCESS,
        Err(e) => {
            eprintln!("失败: {e}");
            ExitCode::FAILURE
        }
    }
}

fn encode_impl(args: &[String]) -> R<()> {
    if args.len() < 2 {
        return Err("用法: l0-encode <in.(dat|parquet)> <out.ecgl0> [--events P] [--no-anchors] [--block N]"
            .into());
    }
    let in_path = PathBuf::from(&args[0]);
    let out_path = PathBuf::from(&args[1]);
    let mut events: Option<PathBuf> = None;
    let mut no_anchors = false;
    let mut model = ModelArgs::default();
    let mut i = 2;
    while i < args.len() {
        match args[i].as_str() {
            "--events" => {
                i += 1;
                events = Some(PathBuf::from(args.get(i).ok_or("--events 缺少路径")?));
            }
            "--no-anchors" => no_anchors = true,
            _ => {
                if !model.try_parse(args, &mut i)? {
                    return Err(format!("未知参数: {}", args[i]));
                }
            }
        }
        i += 1;
    }

    let t = Instant::now();
    let input = load_input(&in_path)?;
    let load_ms = ms(t);
    let n = input.adc.len();

    let t = Instant::now();
    let (anchors, anchor_src) = resolve_anchors(&in_path, events.as_deref(), no_anchors)?;
    // 锚点必须落在记录内且升序
    let mut anchors: Vec<u32> = anchors.into_iter().filter(|&a| (a as usize) < n).collect();
    anchors.sort_unstable();
    anchors.dedup();
    let anchor_ms = ms(t);

    let cfg = model.cfg(n as u32);
    let t = Instant::now();
    let (bytes, stats, _prior) = encode_with_prior(&input, &anchors, &cfg, &model)?;
    let enc_ms = ms(t);

    let t = Instant::now();
    std::fs::write(&out_path, &bytes).map_err(|e| format!("写 {}: {e}", out_path.display()))?;
    let write_ms = ms(t);

    let total = load_ms + anchor_ms + enc_ms + write_ms;
    println!("输入      {}  n={} fs={} Hz t0={}", input.label, n, input.fs_hz, input.t0_unix_ms);
    println!("锚点      {} 个（{}）", anchors.len(), anchor_src);
    println!(
        "输出      {}  {} B  {:.4} B/点",
        out_path.display(),
        bytes.len(),
        bytes.len() as f64 / n as f64
    );
    if let Some(pq) = input.parquet_bytes {
        println!(
            "对比      parquet {} B  {:.4} B/点  →  {:.2}×",
            pq,
            pq as f64 / n as f64,
            pq as f64 / bytes.len() as f64
        );
    }
    println!(
        "块        共 {} 块，mode0 {} / mode1 {}，锚点写入 {} 个",
        stats.n_blocks, stats.blocks_mode0, stats.blocks_mode1, stats.n_anchors
    );
    // 模型摘要必须走 `ModelSpec`（`phase_bins` 只在 model_id=1 有意义；
    // 用 phase_bins 推 N_CTX 会在 model 3 下打出 3757 这种完全错误的数字）。
    let spec = cfg.model_spec().ok_or("未知 model_id")?;
    println!(
        "模型      model_id={}（{}，N_CTX={}，N_SLOT={}，bins={}）block={} sync={} ltp={}",
        spec.id,
        spec.name(),
        spec.n_ctx(),
        spec.n_slot,
        spec.bins,
        cfg.block_samples,
        cfg.sync_samples,
        cfg.ltp
    );
    println!(
        "耗时      总 {:.1} ms  (读 {:.1} / 锚点 {:.1} / 编码 {:.1} / 写 {:.1})",
        total, load_ms, anchor_ms, enc_ms, write_ms
    );
    Ok(())
}

// ---------------------------------------------------------------------------
// l0-decode
// ---------------------------------------------------------------------------

/// `l0-decode <in.ecgl0> <out.raw|--check> [--parquet truth.parquet]`
pub fn cmd_decode(args: &[String]) -> ExitCode {
    match decode_impl(args) {
        Ok(()) => ExitCode::SUCCESS,
        Err(e) => {
            eprintln!("失败: {e}");
            ExitCode::FAILURE
        }
    }
}

fn decode_impl(args: &[String]) -> R<()> {
    if args.is_empty() {
        return Err("用法: l0-decode <in.ecgl0> <out.raw | --check> [--parquet truth.parquet]".into());
    }
    let in_path = PathBuf::from(&args[0]);
    let mut out: Option<PathBuf> = None;
    let mut check = false;
    let mut truth: Option<PathBuf> = None;
    let mut i = 1;
    while i < args.len() {
        match args[i].as_str() {
            "--check" => check = true,
            "--parquet" => {
                i += 1;
                truth = Some(PathBuf::from(args.get(i).ok_or("--parquet 缺少路径")?));
            }
            other if !other.starts_with("--") => out = Some(PathBuf::from(other)),
            other => return Err(format!("未知参数: {other}")),
        }
        i += 1;
    }
    if out.is_none() && !check {
        return Err("需要输出文件或 --check".into());
    }

    let bytes = std::fs::read(&in_path).map_err(|e| format!("读 {}: {e}", in_path.display()))?;
    let h = l0::decode_l0_header(&bytes).map_err(|e| format!("头部: {e}"))?;
    println!(
        "输入      {}  {} B  n={} fs={} Hz blocks={}×{}",
        in_path.display(),
        bytes.len(),
        h.n_samples,
        h.fs_hz,
        h.n_blocks,
        h.block_samples
    );

    let t = Instant::now();
    let dec = l0::decode_l0(&bytes).map_err(|e| format!("解码: {e}"))?;
    let dec_ms = ms(t);
    println!(
        "解码      n={}  {:.1} ms  {:.4} B/点{}",
        dec.adc.len(),
        dec_ms,
        bytes.len() as f64 / h.n_samples.max(1) as f64,
        if dec.valid.is_some() { "（含 valid 位图）" } else { "" }
    );

    if let Some(p) = &out {
        // 裸 i16 小端（下游可 `np.frombuffer(dtype='<i2')` 直接读）
        let mut raw = Vec::with_capacity(dec.adc.len() * 2);
        for &v in &dec.adc {
            raw.extend_from_slice(&v.to_le_bytes());
        }
        std::fs::write(p, &raw).map_err(|e| format!("写 {}: {e}", p.display()))?;
        println!("输出      {}（i16 小端，{} B）", p.display(), raw.len());
    }

    if let Some(tp) = &truth {
        let sig = l0::read_parquet_adc(tp).map_err(|e| format!("读真值: {e}"))?;
        compare_with_truth(&dec, &sig)?;
        println!("真值      {} 一致（adc/valid/ts 逐点）", tp.display());
    }

    if check {
        let (ok, total) = check_windows(&bytes, &dec.adc, h.block_samples, 300, 0xC0FF_EE00, None)?;
        println!("窗口      {ok}/{total} 个随机窗口 == 全量切片");
        if ok != total {
            return Err(format!("窗口一致性失败: {ok}/{total}"));
        }
    }
    Ok(())
}

/// 与 parquet 真值逐点对照：adc 全等、valid 全等、ts 派生一致。
fn compare_with_truth(dec: &DecodedL0, sig: &l0::ParquetSignal) -> R<()> {
    if dec.adc.len() != sig.adc.len() {
        return Err(format!(
            "长度不符: ecgl0={} parquet={}",
            dec.adc.len(),
            sig.adc.len()
        ));
    }
    for (i, (&a, &b)) in dec.adc.iter().zip(sig.adc.iter()).enumerate() {
        if a != b {
            return Err(format!("adc 第 {i} 点不符: ecgl0={a} parquet={b}"));
        }
    }
    match &dec.valid {
        None => {
            if sig.valid.iter().any(|&v| v == 0) {
                let i = sig.valid.iter().position(|&v| v == 0).unwrap();
                return Err(format!("ecgl0 无位图，但 parquet 第 {i} 点 invalid"));
            }
        }
        Some(v) => {
            if v != &sig.valid {
                let i = v.iter().zip(sig.valid.iter()).position(|(a, b)| a != b).unwrap();
                return Err(format!("valid 第 {i} 点不符"));
            }
        }
    }
    let (t0, fs) = fs_from_ts(&sig.ts)?;
    if dec.t0_unix_ms != t0 || dec.fs_hz != fs {
        return Err(format!(
            "时间基不符: ecgl0 (t0={}, fs={}) vs parquet (t0={t0}, fs={fs})",
            dec.t0_unix_ms, dec.fs_hz
        ));
    }
    Ok(())
}

/// 确定性 xorshift32（不引入 rand 依赖）。
struct Rng(u32);

impl Rng {
    fn next(&mut self) -> u32 {
        let mut x = self.0;
        x ^= x << 13;
        x ^= x >> 17;
        x ^= x << 5;
        self.0 = x;
        x
    }
    fn below(&mut self, n: u32) -> u32 {
        if n == 0 {
            0
        } else {
            self.next() % n
        }
    }
}

/// 随机窗口一致性（SPEC §7.4）：窗口解码 == 全量解码切片。
fn check_windows(
    bytes: &[u8],
    full: &[i16],
    block_samples: u32,
    count: usize,
    seed: u32,
    prior: Option<&[u16]>,
) -> R<(usize, usize)> {
    let n = full.len() as u32;
    let mut rng = Rng(seed | 1);
    let mut ok = 0usize;
    for _ in 0..count {
        // 一半窗口是"30 s 看板窗口"，一半是随机长度（含跨块/块内/尾部）
        let (start, len) = if rng.below(2) == 0 {
            let len = (30 * 125u32).min(n.max(1));
            let start = rng.below(n.saturating_sub(len) + 1);
            (start, len)
        } else {
            let start = rng.below(n + 1);
            let max_len = n - start;
            let len = if max_len == 0 {
                0
            } else {
                1 + rng.below(max_len.min(block_samples * 2))
            };
            (start, len)
        };
        let got = l0::decode_l0_window_with_prior(bytes, start, len, prior).map_err(|e| format!("窗口: {e}"))?;
        let want = &full[start as usize..(start + len) as usize];
        if got != want {
            return Err(format!("窗口 start={start} len={len} 不一致"));
        }
        ok += 1;
    }
    Ok((ok, count))
}

// ---------------------------------------------------------------------------
// l0-bench
// ---------------------------------------------------------------------------

/// `l0-bench <in> [--events P] [--no-anchors] [--block N] [--windows 300] [--json]`
pub fn cmd_bench(args: &[String]) -> ExitCode {
    match bench_impl(args) {
        Ok(()) => ExitCode::SUCCESS,
        Err(e) => {
            eprintln!("失败: {e}");
            ExitCode::FAILURE
        }
    }
}

fn bench_impl(args: &[String]) -> R<()> {
    if args.is_empty() {
        return Err("用法: l0-bench <in.(dat|parquet)> [--events P] [--no-anchors] [--block N] [--windows N]"
            .into());
    }
    let in_path = PathBuf::from(&args[0]);
    let mut events: Option<PathBuf> = None;
    let mut no_anchors = false;
    let mut model = ModelArgs::default();
    let mut windows = 300usize;
    let mut i = 1;
    while i < args.len() {
        match args[i].as_str() {
            "--events" => {
                i += 1;
                events = Some(PathBuf::from(args.get(i).ok_or("--events 缺少路径")?));
            }
            "--no-anchors" => no_anchors = true,
            "--windows" => {
                i += 1;
                windows = args
                    .get(i)
                    .ok_or("--windows 缺少数值")?
                    .parse()
                    .map_err(|e| format!("--windows: {e}"))?;
            }
            _ => {
                if !model.try_parse(args, &mut i)? {
                    return Err(format!("未知参数: {}", args[i]));
                }
            }
        }
        i += 1;
    }

    let t = Instant::now();
    let input = load_input(&in_path)?;
    let load_ms = ms(t);
    let n = input.adc.len();

    let t = Instant::now();
    let (anchors, anchor_src) = resolve_anchors(&in_path, events.as_deref(), no_anchors)?;
    let mut anchors: Vec<u32> = anchors.into_iter().filter(|&a| (a as usize) < n).collect();
    anchors.sort_unstable();
    anchors.dedup();
    let anchor_ms = ms(t);

    let cfg = model.cfg(n as u32);
    let t = Instant::now();
    let (bytes, stats, prior) = encode_with_prior(&input, &anchors, &cfg, &model)?;
    let enc_ms = ms(t);
    let n_blocks = stats.n_blocks;

    // 解码全量 + 随机访问耗时（温启动后单块访问 = 从 sync 点重放）
    let t = Instant::now();
    let dec = l0::decode_l0_with_prior(&bytes, prior.as_deref())
        .map_err(|e| format!("解码: {e}"))?;
    let dec_ms = ms(t);
    if dec.adc != input.adc {
        return Err("解码结果与输入不一致（无损性失败）".into());
    }
    let (block_ms_max, block_ms_mean) = measure_blocks(
        &bytes,
        &input.adc,
        n_blocks,
        cfg.block_samples,
        prior.as_deref(),
    )?;

    // 全量切片 + 随机窗口一致性
    let (ok, total) = check_windows(
        &bytes,
        &dec.adc,
        cfg.block_samples,
        windows,
        0x5EED_1234,
        prior.as_deref(),
    )?;

    let h = l0::decode_l0_header(&bytes).map_err(|e| format!("头部: {e}"))?;
    let bpp = bytes.len() as f64 / n as f64;
    println!("输入      {}  n={}  fs={} Hz  t0={}", input.label, n, input.fs_hz, input.t0_unix_ms);
    println!("锚点      {} 个（{}）", anchors.len(), anchor_src);
    println!();
    println!(
        "体积      {} B   {:.4} B/点   {:.3} bit/点",
        bytes.len(),
        bpp,
        bpp * 8.0
    );
    if let Some(pq) = input.parquet_bytes {
        println!(
            "基线      parquet {} B  {:.4} B/点   →  {:.2}×  （省 {:.2}×）",
            pq,
            pq as f64 / n as f64,
            pq as f64 / bytes.len() as f64,
            bpp / (pq as f64 / n as f64)
        );
    }
    println!(
        "构成      头 {} B + 索引 {} B + 位图 {} B + 块 {} B",
        l0::HEADER_LEN,
        h.index_len,
        bytes.len() - l0::HEADER_LEN - h.index_len as usize - stats.block_bytes as usize,
        stats.block_bytes
    );
    println!(
        "mode      块 {} 个：mode0 {} / mode1 {}（{:.1}% 块用 LTP）；锚点写入 {} 个，平均 {:.1} B/块",
        n_blocks,
        stats.blocks_mode0,
        stats.blocks_mode1,
        100.0 * stats.blocks_mode1 as f64 / n_blocks.max(1) as f64,
        stats.n_anchors,
        if n_blocks > 0 {
            stats.block_bytes as f64 / n_blocks as f64
        } else {
            0.0
        }
    );
    println!(
        "试算      mode0 {} B / mode1 {} B；选择后 {} B；mode1 净省 {} B ({:.4} B/点)",
        stats.trial_bytes_mode0,
        stats.trial_bytes_mode1,
        stats.block_bytes,
        stats.saved_by_mode1,
        stats.saved_by_mode1 as f64 / n as f64
    );
    println!();
    println!("耗时      读 {:.1} ms / 锚点 {:.1} ms / 编码 {:.1} ms / 解码 {:.1} ms", load_ms, anchor_ms, enc_ms, dec_ms);
    let spec_desc = match h.spec() {
        Some(s) => format!(
            "model_id={}（{}，N_CTX={}，N_SLOT={}，bins={}）",
            s.id,
            s.name(),
            s.n_ctx(),
            s.n_slot,
            s.bins
        ),
        None => format!("model_id=? ({})", h.model_id),
    };
    println!(
        "模型      {} block={} sync={} ltp={}；块体平均 {:.0} B，锚点 {:.1} B/块",
        spec_desc,
        cfg.block_samples,
        cfg.sync_samples,
        cfg.ltp,
        if n_blocks > 0 {
            stats.block_bytes as f64 / n_blocks as f64
        } else {
            0.0
        },
        if n_blocks > 0 {
            stats.anchor_bytes as f64 / n_blocks as f64
        } else {
            0.0
        }
    );
    println!(
        "随机访问  平均 {:.2} ms  最大 {:.2} ms（含从 sync 点重放；预算 ≤100 ms）",
        block_ms_mean, block_ms_max
    );
    println!(
        "窗口      {ok}/{total} 个随机窗口 == 全量切片；全量解码 == 输入逐点"
    );
    Ok(())
}

/// 随机访问计时：对若干块起点调 `decode_l0_window`（温启动下 = 从 sync 点重放到该块）。
fn measure_blocks(
    bytes: &[u8],
    full: &[i16],
    n_blocks: u32,
    block_samples: u32,
    prior: Option<&[u16]>,
) -> R<(f64, f64)> {
    let bs = block_samples as usize;
    let mut worst = 0.0f64;
    let mut sum = 0.0f64;
    let mut cnt = 0usize;
    // 最多测 64 个块起点（覆盖开头/中间/尾部）
    let step = (n_blocks as usize / 64).max(1);
    let mut b = 0usize;
    while b < n_blocks as usize {
        let start = b * bs;
        let len = (full.len() - start).min(bs);
        let t = Instant::now();
        let got = l0::decode_l0_window_with_prior(bytes, start as u32, len as u32, prior)
            .map_err(|e| format!("块 {b} 解码: {e}"))?;
        let dt = ms(t);
        if got != &full[start..start + len] {
            return Err(format!("块 {b} 解码结果不符"));
        }
        worst = worst.max(dt);
        sum += dt;
        cnt += 1;
        b += step;
    }
    Ok((worst, sum / cnt.max(1) as f64))
}

// ---------------------------------------------------------------------------
// 内部辅助（供 main 的 --help 用）
// ---------------------------------------------------------------------------

/// 三个子命令的用法摘要。
pub fn usage() -> &'static str {
    concat!(
        "ECGL0 子命令：\n",
        "  l0-encode <in.(dat|parquet)> <out.ecgl0> [--events P] [--no-anchors] [--block N] [--sync N] [--bins 0|16|32] [--ltp]\n",
        "  l0-decode <in.ecgl0> <out.raw | --check> [--parquet truth.parquet]\n",
        "  l0-bench  <in.(dat|parquet)> [--events P] [--no-anchors] [--block N] [--sync N] [--bins 0|16|32] [--windows N]\n"
    )
}

/// `l0-decode` 输出裸 i16 时用的辅助（wasm/Node 侧同款布局，便于交叉校验）。
#[allow(dead_code)]
pub fn i16_le_bytes(v: &[i16]) -> Vec<u8> {
    let mut out = Vec::with_capacity(v.len() * 2);
    for &x in v {
        out.extend_from_slice(&x.to_le_bytes());
    }
    out
}

/// 头字段摘要（`l0-bench --json` 之类将来要用）。
#[allow(dead_code)]
pub fn header_line(h: &L0Header, total: usize) -> String {
    format!(
        "v{} flags={:#06x} n={} bs={} blocks={} bpp={:.4}",
        h.version,
        h.flags,
        h.n_samples,
        h.block_samples,
        h.n_blocks,
        h.bytes_per_sample(total)
    )
}

/// 统计摘要（给报告直接引用）。
#[allow(dead_code)]
pub fn stats_line(s: &EncodeStats) -> String {
    format!(
        "blocks={} mode0={} mode1={} anchors={} saved={}",
        s.n_blocks, s.blocks_mode0, s.blocks_mode1, s.n_anchors, s.saved_by_mode1
    )
}
