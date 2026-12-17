const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const mqtt = require('mqtt');
const { createIotPlatform } = require('../src/server');

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const FIRMWARE_SRC = path.join(REPO_ROOT, 'firmware', 'src');
const C3_SRC = path.join(REPO_ROOT, 'c3-sensor', 'src');
const STATION_SRC = path.join(REPO_ROOT, 'station-firmware', 'src');
const MINIPROGRAM_DIR = path.join(REPO_ROOT, 'miniprogram');

function collectFiles(dir, extRe, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      collectFiles(full, extRe, out);
    } else if (extRe.test(entry.name)) {
      out.push(full);
    }
  }
  return out;
}

function stripCommentsAndStrings(src) {
  let out = '';
  let i = 0;
  while (i < src.length) {
    const ch = src[i];
    const next = src[i + 1];
    if (ch === '/' && next === '/') {
      i += 2;
      while (i < src.length && src[i] !== '\n') i++;
      continue;
    }
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < src.length && !(src[i] === '*' && src[i + 1] === '/')) i++;
      i += 2;
      continue;
    }
    if (ch === '"' || ch === "'") {
      const quote = ch;
      i++;
      while (i < src.length) {
        if (src[i] === '\\') {
          i += 2;
          continue;
        }
        if (src[i] === quote) {
          i++;
          break;
        }
        i++;
      }
      out += ' ';
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}

function checkBalancedDelimiters(code) {
  const stack = [];
  const pairs = { ')': '(', '}': '{', ']': '[' };
  for (let i = 0; i < code.length; i++) {
    const ch = code[i];
    if (ch === '(' || ch === '{' || ch === '[') {
      stack.push(ch);
    } else if (ch === ')' || ch === '}' || ch === ']') {
      if (stack.length === 0 || stack[stack.length - 1] !== pairs[ch]) {
        return { ok: false, reason: `Mismatched '${ch}' at offset ${i}` };
      }
      stack.pop();
    }
  }
  return stack.length === 0 ? { ok: true } : { ok: false, reason: `Unclosed '${stack[stack.length - 1]}'` };
}

function connectMqtt(url, clientId) {
  return new Promise((resolve, reject) => {
    const client = mqtt.connect(url, { clientId, reconnectPeriod: 0 });
    const timer = setTimeout(() => reject(new Error(`MQTT timeout ${clientId}`)), 4000);
    client.once('connect', () => { clearTimeout(timer); resolve(client); });
    client.once('error', (err) => { clearTimeout(timer); reject(err); });
  });
}

function subscribeAsync(client, topics) {
  return new Promise((resolve, reject) => {
    client.subscribe(topics, (err) => (err ? reject(err) : resolve()));
  });
}

function closeMqtt(client) {
  return client ? new Promise((r) => client.end(true, {}, r)) : Promise.resolve();
}

function buildTestWavBuffer(sampleRate = 16000, samples = 3200) {
  const pcmBytes = samples * 2;
  const buf = Buffer.alloc(44 + pcmBytes);
  buf.write('RIFF', 0);
  buf.writeUInt32LE(36 + pcmBytes, 4);
  buf.write('WAVE', 8);
  buf.write('fmt ', 12);
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36);
  buf.writeUInt32LE(pcmBytes, 40);
  for (let i = 0; i < samples; i++) {
    buf.writeInt16LE(Math.round(Math.sin(i * 0.2) * 8000), 44 + i * 2);
  }
  return buf;
}

describe('Stages 4, 5 & 6 Multi-Node Audio/IR/AI, MiniProgram 2.0, PCB & Thesis Package', () => {
  it('1. 三端全部 ESP32 固件 (firmware + c3-sensor + station-firmware) 头文件完整且括号严格闭合', () => {
    const groups = [
      { root: FIRMWARE_SRC, minFiles: 34 },
      { root: C3_SRC, minFiles: 7 },
      { root: STATION_SRC, minFiles: 3 }
    ];

    for (const g of groups) {
      assert.ok(fs.existsSync(g.root), `Missing firmware root: ${g.root}`);
      const files = collectFiles(g.root, /\.(h|hpp|cpp)$/i);
      assert.ok(files.length >= g.minFiles, `Expected >=${g.minFiles} files in ${g.root}, got ${files.length}`);

      for (const filePath of files) {
        const raw = fs.readFileSync(filePath, 'utf8');
        const rel = path.relative(REPO_ROOT, filePath);
        const includeRe = /^\s*#include\s+"([^"]+)"/gm;
        let match;
        while ((match = includeRe.exec(raw)) !== null) {
          const target = match[1];
          if (rel.endsWith('bma4.h') && (target === 'aux_akm9916.h' || target === 'aux_bmm150.h')) continue;
          const fromFile = path.resolve(path.dirname(filePath), target);
          const fromSrc = path.resolve(g.root, target);
          assert.ok(fs.existsSync(fromFile) || fs.existsSync(fromSrc), `Missing include "${target}" in ${rel}`);
        }
        const balanced = checkBalancedDelimiters(stripCommentsAndStrings(raw));
        assert.equal(balanced.ok, true, `Delimiter imbalance in ${rel}: ${balanced.reason || ''}`);
      }
    }
  });

  it('2. Stage 4 音频/红外/语音/BLE双角色 与 桌面基站核心静态特性断言', () => {
    const irCpp = fs.readFileSync(path.join(FIRMWARE_SRC, 'ir', 'ir_remote.cpp'), 'utf8');
    assert.match(irCpp, /TWATCH_IR_PIN|38000/);
    assert.match(irCpp, /ac_on/);
    assert.match(irCpp, /ir_sendNec/);

    const audioCpp = fs.readFileSync(path.join(FIRMWARE_SRC, 'audio', 'audio.cpp'), 'utf8');
    assert.match(audioCpp, /TWATCH_I2S_BCK/);
    assert.match(audioCpp, /TWATCH_MIC_DATA/);
    assert.match(audioCpp, /i2s_driver_uninstall/);
    assert.match(audioCpp, /audio_recordWavPsram/);

    const voiceCpp = fs.readFileSync(path.join(FIRMWARE_SRC, 'voice', 'voice_assistant.cpp'), 'utf8');
    assert.match(voiceCpp, /\/api\/voice\/ask/);
    assert.match(voiceCpp, /audio_wav_b64/);

    const bleSyncCpp = fs.readFileSync(path.join(FIRMWARE_SRC, 'ble_sync', 'ble_sync.cpp'), 'utf8');
    assert.match(bleSyncCpp, /sync_time/);
    assert.match(bleSyncCpp, /rtc_writeFromSystem/);
    assert.match(bleSyncCpp, /TWATCH_SYNC_SERVICE_UUID/);

    const staMain = fs.readFileSync(path.join(STATION_SRC, 'main.cpp'), 'utf8');
    assert.match(staMain, /station\/alert\/set/);
    assert.match(staMain, /ack_alert/);
    assert.match(staMain, /Station-Setup|stationStartPortal/);
  });

  it('3. 微信小程序 2.0 页面完整性与全部 JS 模块语法校验', () => {
    const appJson = JSON.parse(fs.readFileSync(path.join(MINIPROGRAM_DIR, 'app.json'), 'utf8'));
    assert.ok(appJson.pages.includes('pages/control/control'), 'pages/control/control must be registered in app.json');

    for (const page of appJson.pages) {
      for (const ext of ['.js', '.wxml', '.wxss']) {
        const p = path.join(MINIPROGRAM_DIR, `${page}${ext}`);
        assert.ok(fs.existsSync(p), `Missing MiniProgram page file: ${page}${ext}`);
      }
    }

    const jsFiles = collectFiles(MINIPROGRAM_DIR, /\.js$/i)
      .filter((p) => !p.includes(`${path.sep}cloudfunctions${path.sep}`));
    assert.ok(jsFiles.length >= 8);
    for (const jf of jsFiles) {
      const code = fs.readFileSync(jf, 'utf8');
      assert.doesNotThrow(() => {
        new vm.Script(`(function(exports, require, module, __filename, __dirname){ ${code}\n})`, { filename: jf });
      }, `MiniProgram syntax error in ${path.relative(REPO_ROOT, jf)}`);
    }

    const bleUtil = fs.readFileSync(path.join(MINIPROGRAM_DIR, 'utils', 'ble.js'), 'utf8');
    assert.match(bleUtil, /TWatch-V3/);
    assert.match(bleUtil, /syncTimeViaBle/);
  });

  it('4. Stage 6 定制双板嘉立创 Gerber ZIP、SVG 原理图/版图与论文文档交付检查', () => {
    const zipNames = ['c3-wristband-carrier-gerber.zip', 'esp32-desktop-station-gerber.zip'];
    for (const zn of zipNames) {
      const zp = path.join(REPO_ROOT, 'hardware-pcb', 'output', zn);
      assert.ok(fs.existsSync(zp), `Missing Gerber archive: ${zn}`);
      const buf = fs.readFileSync(zp);
      assert.equal(buf[0], 0x50, `${zn} missing ZIP PK signature`);
      assert.equal(buf[1], 0x4b, `${zn} missing ZIP PK signature`);
      assert.ok(buf.includes(Buffer.from('TopLayer.GTL')), `${zn} missing TopLayer.GTL`);
      assert.ok(buf.includes(Buffer.from('BottomLayer.GBL')), `${zn} missing BottomLayer.GBL`);
      assert.ok(buf.includes(Buffer.from('Drill_PTH.DRL')), `${zn} missing Drill_PTH.DRL`);
    }

    const svgFiles = [
      'pcb-c3-wristband-carrier.svg',
      'pcb-esp32-desktop-station.svg',
      'hardware-schematic-overview.svg'
    ];
    for (const sf of svgFiles) {
      const sp = path.join(REPO_ROOT, 'docs', 'thesis-assets', sf);
      assert.ok(fs.existsSync(sp), `Missing SVG asset: ${sf}`);
      const txt = fs.readFileSync(sp, 'utf8');
      assert.match(txt, /<svg[\s\S]*<\/svg>/);
    }

    const benchDoc = fs.readFileSync(path.join(REPO_ROOT, 'docs', '毕业论文实验测试数据与图表素材.md'), 'utf8');
    assert.match(benchDoc, /P95/);
    assert.match(benchDoc, /```mermaid/);

    const handBook = fs.readFileSync(path.join(REPO_ROOT, 'docs', '答辩演示零翻车操作手册.md'), 'utf8');
    assert.match(handBook, /start-v2-demo\.bat/);
  });

  describe('5. Stage 4/5 后端 AI 语音联动、WAV 音频上行、健康日报与壁纸直推端到端联调', () => {
    let platform;
    let httpBase;
    let mqttUrl;

    beforeEach(async () => {
      platform = createIotPlatform({
        httpPort: 0,
        mqttPort: 0,
        dbPath: ':memory:',
        enableSim: false
      });
      const addr = await platform.start();
      httpBase = `http://127.0.0.1:${addr.httpPort}`;
      mqttUrl = `mqtt://127.0.0.1:${addr.mqttPort}`;
    });

    afterEach(async () => {
      if (platform) {
        await platform.stop();
        platform = null;
      }
    });

    it('语音自然语言设置闹钟与红外遥控精准触达手表，并下发标准 RIFF WAV 提示音', async () => {
      const watchClient = await connectMqtt(mqttUrl, 'twatch-stage4-test');
      await subscribeAsync(watchClient, ['attributes']);

      const cmdMsgs = [];
      watchClient.on('message', (topic, buf) => {
        if (topic !== 'attributes') return;
        const parsed = JSON.parse(buf.toString());
        if (parsed.cmd) cmdMsgs.push(parsed);
      });

      const alarmAsk = await fetch(`${httpBase}/api/voice/ask`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: '帮我明天早上07:45定个晨练闹钟' })
      }).then((r) => r.json());

      assert.equal(alarmAsk.ok, true);
      assert.equal(alarmAsk.intent, 'set_alarm');
      assert.equal(alarmAsk.action.time, '07:45');
      assert.ok(alarmAsk.audio_wav_b64 && alarmAsk.audio_wav_b64.length > 100);
      const wavDecoded = Buffer.from(alarmAsk.audio_wav_b64, 'base64');
      assert.equal(wavDecoded.subarray(0, 4).toString('ascii'), 'RIFF');
      assert.equal(wavDecoded.subarray(8, 12).toString('ascii'), 'WAVE');

      const irAsk = await fetch(`${httpBase}/api/voice/ask`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: '帮我打开客厅空调' })
      }).then((r) => r.json());

      assert.equal(irAsk.ok, true);
      assert.equal(irAsk.action.target, 'ac_on');

      await new Promise((r) => setTimeout(r, 120));
      const alarmCmd = cmdMsgs.find((m) => m.cmd === 'alarms');
      const irCmd = cmdMsgs.find((m) => m.cmd === 'ir_send');
      assert.ok(alarmCmd && alarmCmd.items.some((a) => a.time === '07:45'));
      assert.ok(irCmd && irCmd.target === 'ac_on');

      await closeMqtt(watchClient);
    });

    it('接收手表 PDM 麦克风二进制 WAV 上行并返回 7 日 AI 健康评估与壁纸直推', async () => {
      const watchClient = await connectMqtt(mqttUrl, 'twatch-stage5-test');
      await subscribeAsync(watchClient, ['data/wallpaper/set']);

      watchClient.publish('attributes', JSON.stringify({
        temp: 25.2, hum: 50, press: 1013, bpm: 78, spo2: 98, uv: 2.0,
        alarm: 0, fall_alarm: 0, steps: 2150, dist: 1505, cal: 86, ble_ok: 1
      }));
      await new Promise((r) => setTimeout(r, 100));

      // 验证二进制 audio/wav 上行
      const wavPayload = buildTestWavBuffer();
      const wavAsk = await fetch(`${httpBase}/api/voice/ask?text=${encodeURIComponent('我现在心率和步数正常吗')}`, {
        method: 'POST',
        headers: { 'Content-Type': 'audio/wav' },
        body: wavPayload
      }).then((r) => r.json());

      assert.equal(wavAsk.ok, true);
      assert.equal(wavAsk.wavInfo.valid, true);
      assert.equal(wavAsk.wavInfo.sampleRate, 16000);
      assert.match(wavAsk.reply, /78/);

      // 验证 7 日 AI 健康评估接口
      const report = await fetch(`${httpBase}/api/ai/health-report`).then((r) => r.json());
      assert.equal(report.ok, true);
      assert.ok(report.score >= 80 && report.score <= 99);
      assert.equal(report.metrics.todaySteps, 2150);

      // 验证壁纸直推
      const wpWait = new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('Watch did not receive wallpaper')), 3000);
        watchClient.on('message', (topic, buf) => {
          if (topic === 'data/wallpaper/set') {
            clearTimeout(timer);
            resolve(JSON.parse(buf.toString()));
          }
        });
      });

      const fakeJpgB64 = Buffer.from('/9j/4AAQSkZJRgABAQAAAQABAAD//g==').toString('base64');
      const wpRes = await fetch(`${httpBase}/api/wallpaper`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ b64: `data:image/jpeg;base64,${fakeJpgB64}` })
      }).then((r) => r.json());

      assert.equal(wpRes.ok, true);
      const wpMqtt = await wpWait;
      assert.equal(wpMqtt.b64, fakeJpgB64);

      const oversized = await fetch(`${httpBase}/api/wallpaper`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ b64: 'A'.repeat(25000) })
      });
      assert.equal(oversized.status, 413);

      await closeMqtt(watchClient);
    });
  });
});
