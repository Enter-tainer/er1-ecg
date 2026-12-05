// 把一条记录解码成裸二进制，供 lab 里不需要走 Rust 管线的实验（FastLanes / WebGPU）直接读取。
//
//   cargo run --release -p ecg-core --example dump_signal -- <in.dat> <outdir> [rid]
//
// 产出（全部小端、无头）：
//   <rid>.adc.i16.bin     N×i16  解码后的 ADC（含 0x7FFF 填充点）
//   <rid>.adc.i32.bin     N×i32  同上的 i32 视图（= parquet 里 adc 列 DELTA 编码前的值）
//   <rid>.mv.f32.bin      N×f32  rec.to_mv()，R 峰检测的真实输入
//   <rid>.mv.f64.bin      N×f64  adc × MV_PER_ADU（不经过 f32 截断，做精度对比用）
//   <rid>.ts.i64.bin      N×i64  ts 列，UTC 毫秒
//   <rid>.peaks.bin       M×12   每拍: u32 index, f32 frac, f32_rr 占位（见下）
//   <rid>.beats.bin       M×24   每拍: i64 ts_ms, f32 rr_ms, u32 idx, f32 frac, u8 is_nn, 3B pad
//   <rid>.meta.txt        文本元信息

use std::io::Write;
use std::path::PathBuf;

use palc::Parser;

/// 把一条记录解码成裸二进制，供不走 Rust 管线的实验直接读取。
#[derive(Parser, Debug)]
struct Cli {
    /// 输入 .dat
    dat: PathBuf,

    /// 输出目录（不存在则创建）
    outdir: PathBuf,

    /// 记录 ID（默认取文件名 stem）
    rid: Option<String>,
}

fn main() {
    let cli = Cli::parse();
    let rid = cli.rid.unwrap_or_else(|| {
        cli.dat
            .file_stem()
            .and_then(|s| s.to_str())
            .unwrap_or("record")
            .to_string()
    });
    let outdir = cli.outdir;
    std::fs::create_dir_all(&outdir).expect("mkdir");

    let t0 = std::time::Instant::now();
    let bytes = std::fs::read(&cli.dat).expect("读 .dat");
    let rec = ecg_core::decode::decode_dat(&bytes, &rid).expect("decode");
    let n = rec.len();

    let write = |name: String, data: &[u8]| {
        let p = outdir.join(&name);
        std::fs::write(&p, data).unwrap_or_else(|e| panic!("写 {}: {e}", p.display()));
        println!("{:<40}{:>14} B", name, data.len());
    };

    let mut b = Vec::with_capacity(n * 2);
    for &v in &rec.adc {
        b.extend_from_slice(&v.to_le_bytes());
    }
    write(format!("{rid}.adc.i16.bin"), &b);

    let mut b = Vec::with_capacity(n * 4);
    for &v in &rec.adc {
        b.extend_from_slice(&(v as i32).to_le_bytes());
    }
    write(format!("{rid}.adc.i32.bin"), &b);

    let mv = rec.to_mv(); // Vec<f32>，管线真实输入
    let mut b = Vec::with_capacity(n * 4);
    for &v in &mv {
        b.extend_from_slice(&v.to_le_bytes());
    }
    write(format!("{rid}.mv.f32.bin"), &b);

    let mut b = Vec::with_capacity(n * 8);
    for &a in &rec.adc {
        let v = if a == ecg_core::types::PAD_ADC {
            0.0f64
        } else {
            a as f64 * ecg_core::types::MV_PER_ADU
        };
        b.extend_from_slice(&v.to_le_bytes());
    }
    write(format!("{rid}.mv.f64.bin"), &b);

    let mut b = Vec::with_capacity(n * 8);
    for i in 0..n {
        b.extend_from_slice(&rec.meta.sample_ts_ms(i).to_le_bytes());
    }
    write(format!("{rid}.ts.i64.bin"), &b);

    let peaks = ecg_core::rpeak::detect_rpeaks(&mv, rec.meta.fs);
    let mut b = Vec::with_capacity(peaks.len() * 8);
    for i in 0..peaks.len() {
        b.extend_from_slice(&peaks.index[i].to_le_bytes());
        b.extend_from_slice(&peaks.frac[i].to_le_bytes());
    }
    write(format!("{rid}.peaks.bin"), &b);

    let beats = ecg_core::rr::build_beats(&rec.meta, &peaks);
    let mut b = Vec::with_capacity(beats.len() * 24);
    for bt in beats.beats.iter() {
        b.extend_from_slice(&bt.r_peak_ts_ms.to_le_bytes());
        b.extend_from_slice(&bt.rr_ms.to_le_bytes());
        b.extend_from_slice(&bt.peak_index.to_le_bytes());
        b.extend_from_slice(&bt.peak_frac.to_le_bytes());
        b.push(bt.is_nn as u8);
        b.extend_from_slice(&[0u8; 3]);
    }
    write(format!("{rid}.beats.bin"), &b);

    let meta = format!(
        "rid={rid}\nsamples={}\nfs={}\npeaks={}\nbeats={}\nvalid={}\nt0_unix_ms={}\n",
        n,
        rec.meta.fs,
        peaks.len(),
        beats.len(),
        rec.n_valid(),
        rec.meta.t0_unix_ms
    );
    let p = outdir.join(format!("{rid}.meta.txt"));
    let mut f = std::fs::File::create(&p).expect("meta");
    f.write_all(meta.as_bytes()).expect("meta write");

    println!(
        "\n{rid}: {} 样本 / {} 峰 / {} 拍 / {} 有效，耗时 {:.1} ms",
        n,
        peaks.len(),
        beats.len(),
        rec.n_valid(),
        t0.elapsed().as_secs_f64() * 1000.0
    );
}
