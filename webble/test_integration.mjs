/**
 * Node 侧集成测试：createMockTransport × Er1Client 端到端（CONTRACT §1/§2/§5）
 * 运行：node webble/test_integration.mjs
 *
 * 覆盖：
 *  A. 会话基础：connect / getInfo / getConfig / setConfig / setVibrate / getRtAxis / syncTime / getFileList
 *  B. RT 连续 200 次：点数、hr 区间、与模拟设备 master 波形逐点一致、跨响应连续
 *  C. 下载 R20210930114104.dat：与磁盘官方样本逐字节相等（sha256 + 长度）→ decodeDat 校验
 *  D. FrameParser 压测：随机切包 + ~15% 粘包下 crcError===0（并证明粘包真的发生过）
 *  E. 错误路径：未知 cmd / 不存在的文件 / 下载中途断开
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import * as core from './er1core.js';
import { createMockTransport, Er1Client } from './transport.js';
import { OFFICIAL_SAMPLE, SYNTH_SAMPLE, EVENT_SAMPLE } from './mockdevice.js';

const HERE = path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Z]:)/, '$1'));
const DAT_DIR = path.join(HERE, '..', 'extract', 'sdk', 'Lepu-AI', 'ecg_demo_file');
const SAMPLES_DIR = path.join(HERE, 'samples');

let pass = 0;
let fail = 0;
const fails = [];
async function t(name, fn) {
  const t0 = Date.now();
  try {
    await fn();
    pass++;
    console.log(`[PASS] ${name} (${Date.now() - t0} ms)`);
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
const sha256 = (u8) => crypto.createHash('sha256').update(u8).digest('hex');
const readSampleFile = async (name) => new Uint8Array(fs.readFileSync(path.join(DAT_DIR, name)));
/** 设备侧 16B 文件名字段不含扩展名（notes §9.1/§9.3：`R20261018103000` 15 字符，`.dat` 是 App 落盘时追加） */
const wire = (name) => name.replace(/\.dat$/, '');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 下载硬预算：mock 若退化成慢投递，这里会 FAIL 并打印实际耗时（lead 约定目标 ≤10s，硬上限 60s） */
const DOWNLOAD_BUDGET_MS = 60000;
const DOWNLOAD_TARGET_MS = 10000;
function withBudget(promise, ms, label) {
  let timer;
  const guard = new Promise((_, rej) => {
    timer = setTimeout(() => rej(new Error(`${label} 超过 ${ms / 1000}s 硬预算`)), ms);
  });
  return Promise.race([promise, guard]).finally(() => clearTimeout(timer));
}

/** 起一套新的「模拟设备 + 传输 + 会话」 */
async function newSession(opts = {}) {
  const transport = createMockTransport({
    chunkSize: 137,
    rtPoints: 25,
    seed: 20261018,
    readSampleFile,
    ...opts,
  });
  const client = new Er1Client(transport, { timeout: 4000, rtPoints: 25 });
  await client.connect();
  return { transport, client };
}

// ---------------------------------------------------------------- A. 会话基础

async function phaseA() {
  const { transport, client } = await newSession();
  try {
    await t('connect：transport.connected / kind=mock / name 非空', () => {
      eq(transport.connected, true, 'transport.connected');
      eq(transport.kind, 'mock', 'kind');
      ok(transport.name.includes('ER1'), `name=${transport.name}`);
      eq(client.connected, true, 'client.connected');
    });

    await t('getInfo：hw=A fw=2.0.0.0 btl=1.0.0.0 branch=0300 SN=ER1MOCK0001 maxLen=500', async () => {
      const { frame, info } = await client.getInfo();
      eq(frame.cmd, core.CMD.GET_INFO, 'cmd');
      eq(frame.pkgType, 1, 'pkgType');
      eq(info.hwVersion, 'A', 'hw');
      // 四段、不裁剪：LepuDevice.java:93 `b[4].b[3].b[2].b[1]`（Er2DeviceInfo.java:52 同）
      eq(info.fwVersion, '2.0.0.0', 'fw');
      eq(info.btlVersion, '1.0.0.0', 'btl');
      eq(info.branchCode, '0300', 'branch');
      eq(info.sn, 'ER1MOCK0001', 'sn');
      eq(info.snLen, 11, 'snLen');
      eq(info.protocolMaxLen, 500, 'maxLen');
      eq(info.deviceType, 300, 'deviceType');
    });

    await t('getConfig：12B，开关/阈值往返一致', async () => {
      const { config } = await client.getConfig();
      eq(config.raw.replace(/ /g, '').length, 24, 'config hex 长度');
      eq(config.hrHighSwitch, true, 'hrHighSwitch');
      eq(config.hrHigh1, 120, 'hrHigh1');
      eq(config.hrHigh2, 140, 'hrHigh2');
      eq(config.hrLow, 30, 'hrLow');
    });

    await t('setConfig + setVibrate：pkgType=1，设备记住配置', async () => {
      const cfg = {
        hrHighSwitch: false,
        batSwitch: true,
        waveSwitch: true,
        axisSwitch: true,
        eventSwitch: false,
        hrLowSwitch: true,
        hrHigh1: 111,
        hrHigh2: 155,
        hrLow: 44,
      };
      const r1 = await client.setConfig(cfg);
      eq(r1.ok, true, 'setConfig ok');
      const { config } = await client.getConfig();
      for (const k of Object.keys(cfg)) eq(config[k], cfg[k], `回读 ${k}`);
      const r2 = await client.setVibrate(true, 130, 160);
      eq(r2.ok, true, 'setVibrate ok');
    });

    await t('getRtAxis：6B（3×int16 LE）+ hex 非空', async () => {
      const r = await client.getRtAxis();
      eq(r.content.length, 6, 'content 长度');
      ok(/^[0-9A-F ]+$/.test(r.hex) && r.hex.length > 0, `hex=${r.hex}`);
    });

    await t('syncTime / stopEcg / reset：pkgType=1', async () => {
      eq((await client.syncTime(new Date(2026, 9, 18, 10, 30, 0))).ok, true, 'syncTime');
      eq((await client.stopEcg()).ok, true, 'stopEcg');
      eq((await client.reset()).ok, true, 'reset');
    });

    await t('getFileList：3 个文件（设备侧 16B 名字无扩展名）', async () => {
      const { count, files } = await client.getFileList();
      eq(count, 3, 'count');
      eq(files.length, 3, 'files.length');
      eq(files.join(','), [wire(OFFICIAL_SAMPLE), wire(SYNTH_SAMPLE), wire(EVENT_SAMPLE)].join(','), '文件列表');
    });
  } finally {
    await client.disconnect();
  }
}

// ---------------------------------------------------------------- B. RT 连续 200 次

async function phaseB() {
  const { transport, client } = await newSession();
  const device = transport.device;
  try {
    await t('RT 连续 200 次：每次 25 点、hr∈[68,86]、与设备 master 波形逐点一致且跨包连续', async () => {
      const wave = device.waveBuffer;
      const t0 = Date.now();
      let prevRT = -1;
      let expectAbs = 0;
      let hrMin = 999;
      let hrMax = -1;
      let totalPoints = 0;
      for (let i = 0; i < 200; i++) {
        const { param, wave: w } = await client.getRtData();
        eq(w.count, 25, `第 ${i} 次点数`);
        totalPoints += w.count;
        eq(param.firstIndex, expectAbs % wave.length, `第 ${i} 次 firstIndex`);
        ok(param.hr >= 68 && param.hr <= 86, `第 ${i} 次 hr=${param.hr} 越界`);
        hrMin = Math.min(hrMin, param.hr);
        hrMax = Math.max(hrMax, param.hr);
        // 与模拟设备 master 波形逐点比对（独立于解析器自证）
        for (let k = 0; k < w.count; k++) {
          const want = wave[(param.firstIndex + k) % wave.length];
          if (w.raw[k] !== want) {
            throw new Error(`第 ${i} 次第 ${k} 点：解析 ${w.raw[k]} != 设备 ${want}`);
          }
        }
        expectAbs += w.count;
        eq(param.curStatus, 2, `第 ${i} 次 curStatus`);
        // recordTime 是「连接时长秒」，与样本数无关（mock 播放远快于实时：5000 样本=40s 信号但墙钟仅毫秒级）。
        // 因此断言：单调不减 + 与墙钟偏差 ≤1s；不要用 floor(样本数/125) 做下界。
        ok(param.recordTime >= prevRT, `第 ${i} 次 recordTime 回退 ${prevRT}→${param.recordTime}`);
        const wallSec = (Date.now() - t0) / 1000;
        ok(
          Math.abs(param.recordTime - wallSec) <= 1,
          `第 ${i} 次 recordTime=${param.recordTime} 与连接时长 ${wallSec.toFixed(2)}s 偏差 >1s`,
        );
        prevRT = param.recordTime;
        ok(param.battery >= 20 && param.battery <= 94, `第 ${i} 次 battery=${param.battery}`);
      }
      eq(totalPoints, 200 * 25, '总点数');
      // 显式验证 recordTime 会随连接时长增长（不依赖轮询快慢）
      await sleep(1200);
      const { param: grown } = await client.getRtData();
      ok(grown.recordTime >= 1, `等待 1.2s 后 recordTime=${grown.recordTime} 仍 <1`);
      ok(grown.recordTime >= prevRT, `recordTime 回退 ${prevRT}→${grown.recordTime}`);
      console.log(
        `       hr 范围 ${hrMin}~${hrMax}，设备 master 波形 ${wave.length} 点，全部逐点一致；` +
          `recordTime ${prevRT}s → ${grown.recordTime}s（等待 1.2s 后）`,
      );
    });

    await t('RT 期间 onEvent 收到 frame/tx/rx，日志方向正确', async () => {
      const kinds = new Set();
      const unsub = client.onEvent((e) => kinds.add(e.type));
      await client.getRtData();
      await client.getInfo();
      unsub();
      for (const k of ['frame', 'tx', 'rx']) ok(kinds.has(k), `缺少 ${k} 事件（实际 ${[...kinds].join(',')}）`);
    });
  } finally {
    await client.disconnect();
  }
}

// ---------------------------------------------------------------- C. 下载 + 逐字节相等

async function phaseC() {
  const { transport, client } = await newSession();
  try {
    const diskPath = path.join(DAT_DIR, OFFICIAL_SAMPLE);
    const disk = new Uint8Array(fs.readFileSync(diskPath));
    const diskSha = sha256(disk);
    const diskLen = disk.length;
    const st0 = transport.stats;

    await t(`downloadFile('${OFFICIAL_SAMPLE}')：与磁盘官方样本逐字节相等（sha256+长度）`, async () => {
      const progresses = [];
      const t0 = Date.now();
      let r;
      try {
        r = await withBudget(
          client.downloadFile(OFFICIAL_SAMPLE, { onProgress: (o, s) => progresses.push([o, s]) }),
          DOWNLOAD_BUDGET_MS,
          'downloadFile',
        );
      } catch (e) {
        throw new Error(`${e.message}（实际已用 ${((Date.now() - t0) / 1000).toFixed(1)}s）`);
      }
      const sec = (Date.now() - t0) / 1000;
      eq(r.size, diskLen, 'size');
      eq(r.data.length, diskLen, 'data.length');
      const gotSha = sha256(r.data);
      eq(gotSha, diskSha, 'sha256');
      ok(progresses.length > 0, '未收到 onProgress');
      for (let i = 1; i < progresses.length; i++) ok(progresses[i][0] > progresses[i - 1][0], '进度非单调递增');
      eq(progresses[progresses.length - 1][0], diskLen, '最终进度');
      // 下载路径也必须真的经历「随机切包」且 FrameParser 无 CRC 错误：
      // 单帧 208B > chunkSize 137B，因此 rxChunks 必须明显多于 frames
      const st = transport.stats;
      const dChunks = st.rxChunks - st0.rxChunks;
      const dFrames = st.frames - st0.frames;
      eq(st.crcError, 0, '下载期间 crcError');
      eq(st.dropped, 0, '下载期间 dropped');
      ok(dFrames > 2000, `下载期间帧数 ${dFrames} 异常偏少`);
      ok(dChunks >= dFrames, `下载期间未发生切包：chunks=${dChunks} frames=${dFrames}`);
      console.log(
        `       ${diskLen} B, sha256=${gotSha.slice(0, 16)}..., ${progresses.length} 次进度回调，下载耗时 ${sec.toFixed(2)} s\n` +
          `       下载期间 rxChunks=${dChunks} frames=${dFrames}（切包率 ${(dChunks / dFrames).toFixed(2)}）crcError=${st.crcError} dropped=${st.dropped}` +
          (sec * 1000 > DOWNLOAD_TARGET_MS ? `  ⚠️ 超过 ${DOWNLOAD_TARGET_MS / 1000}s 目标（硬预算 ${DOWNLOAD_BUDGET_MS / 1000}s）` : ''),
      );
    });

    await t('下载结果 decodeDat：magicOk && crcOk && samples.length===345921 && recordingTime===2820', async () => {
      const r = await client.downloadFile(OFFICIAL_SAMPLE);
      const dec = core.decodeDat(r.data);
      ok(dec.magicOk, `magic=0x${dec.magic.toString(16)}`);
      ok(dec.crcOk, `crc 0x${dec.dataCrc.toString(16)} vs 0x${dec.dataCrcCalc.toString(16)}`);
      eq(dec.recordingTime, 2820, 'recordingTime');
      eq(dec.samples.length, 345921, 'samples.length');
      eq(dec.padding, 6579, 'padding');
      eq(dec.correctedTime, 2767, 'correctedTime');
    });

    await t('downloadFile 也接受不带扩展名的真机名字', async () => {
      const r = await client.downloadFile('R20210930114104');
      eq(r.size, diskLen, 'size');
      eq(sha256(r.data), diskSha, 'sha256');
    });

    await t('webble/samples 里 lead 拷的官方样本与 extract 原件逐字节相同', () => {
      const p = path.join(SAMPLES_DIR, OFFICIAL_SAMPLE);
      ok(fs.existsSync(p), `不存在 ${p}`);
      const b = new Uint8Array(fs.readFileSync(p));
      eq(b.length, diskLen, '长度');
      eq(sha256(b), diskSha, 'sha256');
    });
  } finally {
    await client.disconnect();
  }
}

// ---------------------------------------------------------------- D. FrameParser 压测

async function phaseD() {
  // 并发请求 → 模拟设备队列里出现多帧 → 才会触发「粘包」路径
  const { transport, client } = await newSession({ glueProbability: 0.15 });
  try {
    await t('并发 40 条 RT 请求：粘包真的发生（framesPerChunkMax≥2 且 glued>0）且 crcError===0', async () => {
      const rs = await Promise.all(Array.from({ length: 40 }, () => client.getRtData()));
      eq(rs.length, 40, '响应数');
      for (const r of rs) eq(r.wave.count, 25, '每条点数');
      const st = transport.stats;
      console.log(
        `       rxChunks=${st.rxChunks} frames=${st.frames} framesPerChunkMax=${st.framesPerChunkMax} ` +
          `glued=${transport.device.stats.glued} crcError=${st.crcError} dropped=${st.dropped}`,
      );
      ok(transport.device.stats.glued > 0, '本次没有发生粘包，压测场景未覆盖');
      ok(st.framesPerChunkMax >= 2, `一包多帧未出现（framesPerChunkMax=${st.framesPerChunkMax}）`);
      eq(st.crcError, 0, 'crcError');
    });

    await t('混合并发（info/config/axis/RT）后 crcError 仍为 0，无丢帧', async () => {
      await Promise.all([
        ...Array.from({ length: 10 }, () => client.getInfo()),
        ...Array.from({ length: 10 }, () => client.getConfig()),
        ...Array.from({ length: 10 }, () => client.getRtAxis()),
        ...Array.from({ length: 10 }, () => client.getRtData()),
      ]);
      eq(transport.parser.crcError, 0, 'crcError');
      eq(transport.stats.frames, 40 + 40, '帧总数（第一轮 40 + 本轮 40）');
    });
  } finally {
    await client.disconnect();
  }
}

// ---------------------------------------------------------------- E. 错误路径

async function phaseE() {
  const { client } = await newSession();
  try {
    await t('未知 cmd(0x99) → code=device, pkgType=0xfd（不支持）', async () => {
      let err = null;
      try {
        await client.request(0x99, core.encodeFrame(0x99));
      } catch (e) {
        err = e;
      }
      ok(err, '未抛错');
      eq(err.code, 'device', 'code');
      eq(err.pkgType, 0xfd, 'pkgType');
    });

    await t('下载不存在的文件 → code=device, pkgType=0xe0（NotFound）', async () => {
      let err = null;
      try {
        await client.downloadFile('NOPE_20260101.dat');
      } catch (e) {
        err = e;
      }
      ok(err, '未抛错');
      eq(err.code, 'device', 'code');
      eq(err.pkgType, 0xe0, 'pkgType');
    });

    await t('下载中途断开 → 在途 downloadFile 必须拒绝（code=not-connected），不能挂死', async () => {
      let err = null;
      let dropped = false;
      const p = client.downloadFile(OFFICIAL_SAMPLE, {
        onProgress: () => {
          if (!dropped) {
            dropped = true;
            client.disconnect(); // 不 await：模拟用户中途点「断开」
          }
        },
      });
      const guard = new Promise((_, rej) => setTimeout(() => rej(new Error('5s 内未返回，疑似挂死')), 5000));
      try {
        await Promise.race([p, guard]);
      } catch (e) {
        err = e;
      }
      ok(err, '既没成功也没抛错');
      eq(err.code, 'not-connected', 'code');
      ok(dropped, '未触发中途断开');
      eq(client.connected, false, 'client.connected');
    });
  } finally {
    try {
      await client.disconnect();
    } catch {
      /* 已断开 */
    }
  }
}

// ---------------------------------------------------------------- 汇总

const grandT0 = Date.now();
async function phase(label, fn) {
  console.log(`\n=== ${label} ===`);
  const t0 = Date.now();
  await fn();
  console.log(`    ↳ ${label} 用时 ${((Date.now() - t0) / 1000).toFixed(2)} s`);
}

await phase('A. 会话基础', phaseA);
await phase('B. RT 连续 200 次', phaseB);
await phase('C. 文件下载逐字节比对', phaseC);
await phase('D. FrameParser 切包/粘包压测', phaseD);
await phase('E. 错误路径', phaseE);

console.log(`\n结果：${pass}/${pass + fail} PASS, ${fail} FAIL（总耗时 ${((Date.now() - grandT0) / 1000).toFixed(2)} s）`);
if (fail) {
  console.log('失败项：\n - ' + fails.join('\n - '));
  process.exit(1);
}
process.exit(0);
