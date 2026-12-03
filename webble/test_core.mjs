/**
 * Node 侧自测：验证 er1core.js 的帧/CRC/解析/.dat 解码
 * 运行：node webble/test_core.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import * as core from './er1core.js';

let pass = 0;
let fail = 0;
const fails = [];
function t(name, fn) {
  try {
    fn();
    pass++;
    console.log(`[PASS] ${name}`);
  } catch (e) {
    fail++;
    fails.push(`${name}: ${e.message}`);
    console.log(`[FAIL] ${name}\n       ${e.message}`);
  }
}
function eq(a, b, msg = '') {
  if (a !== b) throw new Error(`${msg} 期望 ${b}，实际 ${a}`);
}
function ok(v, msg = '') {
  if (!v) throw new Error(msg || '断言失败');
}

const HERE = path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Z]:)/, '$1'));
const DAT_DIR = path.join(HERE, '..', 'extract', 'sdk', 'Lepu-AI', 'ecg_demo_file');
const readDat = (name) => new Uint8Array(fs.readFileSync(path.join(DAT_DIR, name)));

// ---------------------------------------------------------------- 帧 / CRC

t('CRC8：GET_INFO 帧尾 = 0xBF', () => {
  eq(core.crc8([0xa5, 0xe1, 0x1e, 0x00, 0x02, 0x00, 0x00]), 0xbf);
});

t('组帧：GET_INFO（pkgNo=2）= A5E11E00020000BF', () => {
  const f = core.encodeFrame(core.CMD.GET_INFO, [], { pkgNo: 2 });
  eq(core.hex(f, ''), 'A5E11E00020000BF');
});

t('组帧：GET_RT_DATA（pkgNo=1）= A503FC00010100 7D 35', () => {
  const f = core.encodeFrame(core.CMD.GET_RT_DATA, [0x7d], { pkgNo: 1 });
  eq(core.hex(f, ''), 'A503FC00010100 7D35'.replace(/\s/g, ''));
});

t('组帧：SET_TIME 2026-10-18 10:30:00 = A5EC1300030700EA070A120A1E00CD', () => {
  const f = core.encodeFrame(core.CMD.SET_TIME, core.encodeTime(new Date(2026, 9, 18, 10, 30, 0)), {
    pkgNo: 3,
  });
  eq(core.hex(f, ''), 'A5EC1300030700EA070A120A1E00CD');
});

t('组帧：READ_FILE_START 名字 16B + offset LE', () => {
  const f = core.encodeFrame(core.CMD.READ_FILE_START, (() => {
    const c = new Uint8Array(20);
    c.set(new TextEncoder().encode('R20261018103000'));
    return c;
  })(), { pkgNo: 4 });
  ok(f.length === 28, `帧长 ${f.length}`);
  eq(core.crc8(f.subarray(0, f.length - 1)), f[f.length - 1]);
});

t('拆帧：任意切分 + 粘包 + 坏 CRC 跳过', () => {
  const p = new core.FrameParser();
  const a = core.encodeFrame(core.CMD.GET_INFO, [], { pkgNo: 10 });
  const b = core.encodeFrame(core.CMD.GET_RT_DATA, [0x7d], { pkgNo: 11 });
  const bad = Uint8Array.from(a);
  bad[bad.length - 1] ^= 0xff; // 破坏 CRC
  const stream = new Uint8Array(bad.length + a.length + b.length);
  stream.set(bad, 0);
  stream.set(a, bad.length);
  stream.set(b, bad.length + a.length);
  const out = [];
  for (let i = 0; i < stream.length; i += 3) out.push(...p.feed(stream.subarray(i, i + 3)));
  eq(out.length, 2, `解析出 ${out.length} 帧`);
  eq(out[0].cmd, core.CMD.GET_INFO);
  eq(out[1].cmd, core.CMD.GET_RT_DATA);
  eq(p.crcError, 1);
});

// ---------------------------------------------------------------- 响应解析

t('GET_INFO 解析（48B 合成内容）', () => {
  // 协议布局（docs/ble-protocol.md §6）：content ≥38B，c[37]=snLen，SN 从 c[38] 起。
  // 本测试写 10 字节 SN → 需要 38+10 = 48 字节，40 字节会越界（原测试 bug）。
  const c = new Uint8Array(48);
  c[0] = 0x41; // hw 'A'
  c[1] = 0; c[2] = 0; c[3] = 2; c[4] = 2; // fw = 2.2.0.0
  c[5] = 1; c[6] = 0; c[7] = 0; c[8] = 1; // btl = 1.0.0.1
  c.set(new TextEncoder().encode('0300'), 9);
  c[17] = 5;
  c[18] = 0x12; c[19] = 0x34;
  c[20] = 3; c[21] = 0; // deviceType 3
  c[22] = 1; c[23] = 2; // protocol 1.2
  // 年份 u16 LE：2026 = 0x07EA（原测试写 0x07E5 = 2021，与断言 2026 矛盾 —— 被前面越界异常掩盖的第 4 个测试 bug）
  c[24] = 0xea; c[25] = 0x07; c[26] = 10; c[27] = 18; c[28] = 10; c[29] = 30; c[30] = 0;
  c[31] = 0xf4; c[32] = 0x01; // maxLen 500
  c[37] = 10;
  c.set(new TextEncoder().encode('ER1SN12345'), 38);
  const i = core.parseInfo(c);
  eq(i.hwVersion, 'A');
  eq(i.fwVersion, '2.2.0.0');
  eq(i.branchCode, '0300');
  eq(i.deviceType, 3);
  eq(i.deviceTime, '2026-10-18 10:30:00');
  eq(i.protocolMaxLen, 500);
  eq(i.snLen, 10);
  eq(i.sn, 'ER1SN12345');
});

t('RT_DATA 解析：hr/battery/lead/波形 mV', () => {
  const c = new Uint8Array(20 + 2 + 3 * 2);
  const dv = new DataView(c.buffer);
  dv.setUint16(0, 72, true); // hr
  c[2] = (1 << 0) | (1 << 3) | (3 << 6); // R波 + 导联ON + 低电量
  c[3] = 94; // battery
  dv.setUint32(4, 3600, true); // recordTime
  c[8] = 0x22; // curStatus 2 / lastStatus 2
  dv.setUint32(9, 123456, true);
  dv.setUint16(20, 3, true); // 3 点
  dv.setInt16(22, 100, true);
  dv.setInt16(24, -140, true);
  dv.setInt16(26, 0x7fff - 32768, true); // -1
  const { param, wave } = core.parseRtData(c);
  eq(param.hr, 72);
  eq(param.leadOn, true);
  eq(param.battery, 94);
  eq(param.curStatus, 2);
  eq(wave.count, 3);
  eq(wave.raw[0], 100);
  eq(wave.raw[1], -140);
  ok(Math.abs(wave.mv[0] - 100 * core.MV_PER_LSB) < 1e-6);
});

t('文件列表解析', () => {
  const c = new Uint8Array(1 + 32);
  c[0] = 2;
  c.set(new TextEncoder().encode('R20261018103000'), 1);
  c.set(new TextEncoder().encode('E20261018103500'), 17);
  const r = core.parseFileList(c);
  eq(r.count, 2);
  eq(r.files[0], 'R20261018103000');
  eq(r.files[1], 'E20261018103500');
});

// ---------------------------------------------------------------- 真机黄金向量（用户真机抓包，唯一原始字节）

t('真机黄金向量：GET_FILE_LIST(0xF1) 响应 → count=0（真机贴合但无已完成文件）', () => {
  // 用户真机上抓到的完整响应帧（verifier 2026-10-18 独立复核）：
  //   A5 | F1 | 0E(~cmd) | 01(pkgType=成功) | 2D(pkgNo) | 01 00(len=1) | 00(content=[0x00]) | 6C(CRC8)
  const HEX = 'A5 F1 0E 01 2D 01 00 00 6C';
  const raw = Uint8Array.from(HEX.split(' ').map((h) => parseInt(h, 16)));
  eq(raw.length, 9, '帧长');
  eq(core.crc8(raw.subarray(0, raw.length - 1)), raw[raw.length - 1], 'CRC8');

  // 1) 一次投递整帧
  const p1 = new core.FrameParser();
  const f1 = p1.feed(raw);
  eq(f1.length, 1, '整帧投递解析帧数');
  eq(p1.crcError, 0, '整帧投递 crcError');

  // 2) 逐字节切分投递（BLE notify 的真实边界与帧边界无关）
  const p2 = new core.FrameParser();
  const acc = [];
  for (let i = 0; i < raw.length; i++) acc.push(...p2.feed(raw.subarray(i, i + 1)));
  eq(acc.length, 1, '逐字节投递解析帧数');
  eq(p2.crcError, 0, '逐字节投递 crcError');

  const f = acc[0];
  eq(f.cmd, core.CMD.GET_FILE_LIST, 'cmd');
  eq(f.pkgType, 1, 'pkgType（1=成功，不是错误码）');
  eq(f.pkgNo, 0x2d, 'pkgNo');
  eq(f.len, 1, 'len');
  eq(core.hex(f.raw), HEX, '整帧 hex 应与真机原文逐字节一致');
  const list = core.parseFileList(f.content);
  eq(list.count, 0, 'count');
  eq(list.files.length, 0, 'files.length');

  // 3) 我方请求帧形状与官方 App 一致：8 字节空 content 的 0xF1
  eq(core.build.getFileList().length, 8, 'GET_FILE_LIST 请求帧长');
});

t('12B 配置 编解码往返', () => {
  const cfg = {
    hrHighSwitch: true,
    batSwitch: false,
    waveSwitch: true,
    axisSwitch: true,
    eventSwitch: false,
    hrLowSwitch: true,
    hrHigh1: 120,
    hrHigh2: 170,
    hrLow: 30,
  };
  const enc = core.encodeConfig(cfg);
  eq(enc.length, 12);
  const dec = core.parseConfig(enc);
  for (const k of Object.keys(cfg)) eq(dec[k], cfg[k], k);
});

// ---------------------------------------------------------------- 官方真实 .dat

const EXPECT = {
  'R20210525181552.dat': { rt: 86400, points: 10800000, crc: 0xd85a },
  'R20210930114104.dat': { rt: 2820, points: 352500, crc: 0xd2c8, padding: 6579, valid: 345921 },
  'R20211015090642.dat': { rt: 86400, points: 10800000, crc: 0xaf54 },
};

for (const [name, exp] of Object.entries(EXPECT)) {
  t(`真实样本解码：${name}`, () => {
    const raw = readDat(name);
    const t0 = Date.now();
    const dec = core.decodeDat(raw);
    const ms = Date.now() - t0;
    ok(dec.magicOk, `magic 0x${dec.magic.toString(16)}`);
    // 注意：字段名是 dataCrc/dataCrcCalc；旧测试写成 dec.crc 是 undefined，
    // 且模板字符串先于 ok() 求值 → 即使 crcOk=true 也必抛（原测试 bug）。
    ok(dec.crcOk, `crc 0x${dec.dataCrc.toString(16)} vs 0x${dec.dataCrcCalc.toString(16)}`);
    eq(dec.dataCrc, exp.crc, 'dataCrc');
    eq(dec.recordingTime, exp.rt, 'recordingTime');
    eq(dec.decodedPoints, exp.points, '解码点数');
    if (exp.padding !== undefined) {
      eq(dec.padding, exp.padding, '尾部 padding');
      eq(dec.samples.length, exp.valid, '有效点数');
    }
    ok(dec.samples.length > 0);
    console.log(`       1 点抽样检查：raw=${dec.samples[0]} mV=${dec.mv[0].toFixed(4)} (${ms} ms)`);
  });
}

t('appCompat 模式应少解约 30 点', () => {
  const raw = readDat('R20211015090642.dat');
  const full = core.decodeDat(raw);
  const app = core.decodeDat(raw, { appCompat: true });
  const diff = full.samples.length - app.samples.length;
  ok(diff >= 25 && diff <= 35, `差异 ${diff} 点`);
});

// ---------------------------------------------------------------- 0x7FFF 哨兵回归

t('decodeDat 0x7FFF 哨兵回归：nullCount/nullMask/mv=0，且 samples 保留原始 32767', () => {
  // 依据：App `Er3PageFilterEcgViewBg.NULL_VALUE = 32767` 绘制时跳过；Python adc_to_mv 特判 0.0
  eq(core.INT16_NULL, 32767, 'INT16_NULL');
  const dec = core.decodeDat(readDat('R20210525181552.dat'));
  eq(dec.nullCount, 1549, 'nullCount');
  eq(dec.nullMask.length, dec.samples.length, 'nullMask 长度');
  let rawNulls = 0;
  let bad = 0;
  for (let i = 0; i < dec.samples.length; i++) {
    if (dec.samples[i] === core.INT16_NULL) {
      rawNulls++;
      if (dec.nullMask[i] !== 1 || dec.mv[i] !== 0) bad++;
    } else if (dec.nullMask[i] !== 0) {
      bad++;
    }
  }
  eq(rawNulls, 1549, 'samples 里 32767 的个数');
  eq(bad, 0, 'nullMask/mv 与 samples 不一致的点');
  const firstNull = dec.samples.indexOf(core.INT16_NULL);
  ok(firstNull >= 0, '找不到哨兵点');
  eq(dec.samples[firstNull], 32767, 'samples 必须保留原始 32767（导出用 raw）');
  eq(dec.mv[firstNull], 0, '哨兵点 mv 必须为 0');
  eq(core.decodeDat(readDat('R20210930114104.dat')).nullCount, 0, 'R20210930114104 应无哨兵');
});

// ---------------------------------------------------------------- 编码往返

t('.dat 编码→解码 严格往返（合成 6s ECG）', () => {
  const src = core.synthEcg(6, 72, 7);
  const dat = core.encodeDat(src);
  const dec = core.decodeDat(dat);
  ok(dec.magicOk && dec.crcOk, 'magic/crc');
  eq(dec.samples.length, src.length, '点数');
  for (let i = 0; i < src.length; i++) eq(dec.samples[i], src[i], `第 ${i} 点`);
});

t('官方 AI 文本格式前缀正确', () => {
  const dat = core.encodeDat(core.synthEcg(1));
  const dec = core.decodeDat(dat);
  const txt = core.datToLepuTxt(dec);
  ok(txt.startsWith('F-0-01,125,II,405,'), txt.slice(0, 30));
  // 头 "F-0-01,125,II,405" 本身就是 4 个字段，后面才是 N 个样本 → 4+N（旧测试写 5+N）
  eq(txt.split(',').length, 4 + dec.samples.length);
});

t('CSV 导出行数正确', () => {
  const dat = core.encodeDat(core.synthEcg(1));
  const dec = core.decodeDat(dat);
  const csv = core.datToCsv(dec);
  eq(csv.split('\n').length, 1 + dec.samples.length);
});

// ---------------------------------------------------------------- 汇总

console.log(`\n结果：${pass}/${pass + fail} PASS, ${fail} FAIL`);
if (fail) {
  console.log('失败项：\n - ' + fails.join('\n - '));
  process.exit(1);
}
