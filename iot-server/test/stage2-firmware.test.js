const fs = require('node:fs');
const path = require('node:path');
const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const mqtt = require('mqtt');
const { createIotPlatform } = require('../src/server');

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const FIRMWARE_DIR = path.join(REPO_ROOT, 'firmware');
const SRC_DIR = path.join(FIRMWARE_DIR, 'src');

function collectCppFiles(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      collectCppFiles(full, out);
    } else if (/\.(h|hpp|cpp)$/i.test(entry.name)) {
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
    // 行注释
    if (ch === '/' && next === '/') {
      i += 2;
      while (i < src.length && src[i] !== '\n') i++;
      continue;
    }
    // 块注释
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < src.length && !(src[i] === '*' && src[i + 1] === '/')) i++;
      i += 2;
      continue;
    }
    // 字符串字面量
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
        return { ok: false, reason: `Mismatched closing '${ch}' at cleaned offset ${i}` };
      }
      stack.pop();
    }
  }
  if (stack.length > 0) {
    return { ok: false, reason: `Unclosed '${stack[stack.length - 1]}'` };
  }
  return { ok: true };
}

function connectMqtt(url, clientId) {
  return new Promise((resolve, reject) => {
    const client = mqtt.connect(url, { clientId, reconnectPeriod: 0 });
    const timer = setTimeout(() => reject(new Error(`MQTT connect timeout: ${clientId}`)), 4000);
    client.once('connect', () => {
      clearTimeout(timer);
      resolve(client);
    });
    client.once('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}

function closeMqtt(client) {
  if (!client) return Promise.resolve();
  return new Promise((resolve) => client.end(true, {}, resolve));
}

describe('Stage 2 Firmware Static Integrity & Protocol Contract', () => {
  it('1. firmware/src 下全部 .h/.cpp 头文件引用存在且括号严格闭合', () => {
    const files = collectCppFiles(SRC_DIR);
    assert.ok(files.length >= 25, `Expected >=25 firmware files, found ${files.length}`);

    for (const filePath of files) {
      const raw = fs.readFileSync(filePath, 'utf8');
      const rel = path.relative(REPO_ROOT, filePath);

      // 校验局部 #include "..." 均可解析（支持相对于当前文件或 firmware/src）
      const includeRe = /^\s*#include\s+"([^"]+)"/gm;
      let match;
      while ((match = includeRe.exec(raw)) !== null) {
        const target = match[1];
        // Bosch 官方 bma4.h 中可选磁力计扩展头文件（受 #ifdef AKM9916 / BMM150 保护）
        if (rel.endsWith('bma4.h') && (target === 'aux_akm9916.h' || target === 'aux_bmm150.h')) {
          continue;
        }
        const fromFile = path.resolve(path.dirname(filePath), target);
        const fromSrc = path.resolve(SRC_DIR, target);
        assert.ok(
          fs.existsSync(fromFile) || fs.existsSync(fromSrc),
          `Missing include "${target}" in ${rel}`
        );
      }

      const cleaned = stripCommentsAndStrings(raw);
      const balanced = checkBalancedDelimiters(cleaned);
      assert.equal(balanced.ok, true, `Syntax delimiter check failed in ${rel}: ${balanced.reason || ''}`);
    }
  });

  it('2. Stage 2 关键改造静态断言（PSRAM/RTC/配网/去重/常亮保活）', () => {
    const pioIni = fs.readFileSync(path.join(FIRMWARE_DIR, 'platformio.ini'), 'utf8');
    assert.match(pioIni, /-DBOARD_HAS_PSRAM/);

    const rtcCpp = fs.readFileSync(path.join(SRC_DIR, 'rtc', 'rtc.cpp'), 'utf8');
    assert.match(rtcCpp, /PCF8563_I2C_ADDR|0x51/);
    assert.match(rtcCpp, /rtc_syncToSystem/);
    assert.match(rtcCpp, /rtc_writeFromSystem/);

    const netcfgCpp = fs.readFileSync(path.join(SRC_DIR, 'netcfg', 'netcfg.cpp'), 'utf8');
    assert.match(netcfgCpp, /TWatch-Setup/);
    assert.match(netcfgCpp, /netcfg_wifiLoop/);

    const mainCpp = fs.readFileSync(path.join(SRC_DIR, 'main.cpp'), 'utf8');
    assert.equal(mainCpp.includes('WiFi.reconnect()'), false, 'Blocking WiFi.reconnect() loop must be removed');
    const loopBody = mainCpp.slice(mainCpp.indexOf('void loop()'));
    assert.equal(loopBody.includes('delay(200)'), false, 'Blocking delay(200) in loop() must be removed');
    const wfMarker = mainCpp.indexOf('// ====== 模式A：全屏表盘 ======');
    assert.ok(wfMarker > 0, 'Missing watchface Mode A section');
    const wfBranch = mainCpp.slice(wfMarker, wfMarker + 2200);
    assert.match(wfBranch, /serviceNetworkAndCloud\(now\)/);

    const notifyCpp = fs.readFileSync(path.join(SRC_DIR, 'notify', 'notify.cpp'), 'utf8');
    assert.match(notifyCpp, /cleanText/);
    assert.match(notifyCpp, /0xEF/);
  });

  describe('3. Stage 2 主表单机与双机双态协议联调', () => {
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

    it('手表单独开机上报与 C3 上线切换均正确入库，且支持云端闹钟与红外控制下发', async () => {
      const watchClient = await connectMqtt(mqttUrl, 'twatch-stage2-test');
      await new Promise((resolve, reject) => {
        watchClient.subscribe(['attributes'], (err) => (err ? reject(err) : resolve()));
      });

      // 状态 A：仅主表在线（C3 手环未连接，ble_ok=0，体征字段为 null）
      watchClient.publish('attributes', JSON.stringify({
        temp: null,
        hum: null,
        press: null,
        bpm: null,
        spo2: null,
        uv: null,
        alarm: 0,
        fall_alarm: 0,
        rssi: -52,
        uptime: 40,
        steps: 320,
        dist: 224.0,
        cal: 12.8,
        watch_bat: 92,
        charging: 0,
        ble_ok: 0
      }));

      await new Promise((r) => setTimeout(r, 120));
      const standalone = await fetch(`${httpBase}/api/overview`).then((r) => r.json());
      assert.equal(standalone.topology.tWatch.online, true);
      assert.equal(standalone.topology.c3Band.online, false);
      assert.equal(standalone.latest.steps, 320);
      assert.equal(standalone.latest.watch_bat, 92);
      assert.equal(standalone.latest.bpm, null);
      assert.equal(standalone.activeAlerts.length, 0);

      // 状态 B：C3 手环连接后恢复双机完整体征上报
      watchClient.publish('attributes', JSON.stringify({
        temp: 24.8,
        hum: 50,
        press: 1012,
        bpm: 76,
        spo2: 98,
        uv: 1.5,
        alarm: 0,
        fall_alarm: 0,
        rssi: -49,
        uptime: 80,
        steps: 360,
        dist: 252.0,
        cal: 14.4,
        watch_bat: 91,
        charging: 0,
        ble_ok: 1
      }));

      await new Promise((r) => setTimeout(r, 120));
      const dual = await fetch(`${httpBase}/api/overview`).then((r) => r.json());
      assert.equal(dual.topology.c3Band.online, true);
      assert.equal(dual.latest.bpm, 76);
      assert.equal(dual.latest.steps, 360);

      // 状态 C：大屏下发多端闹钟同步 + 红外指令，验证手表准确接收
      const received = [];
      watchClient.on('message', (topic, buf) => {
        if (topic !== 'attributes') return;
        const parsed = JSON.parse(buf.toString());
        if (parsed.cmd) received.push(parsed);
      });

      const alarmRes = await fetch(`${httpBase}/api/alarms`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          alarms: [{ id: 1, time: '06:45', label: '晨跑测量', enabled: true }]
        })
      }).then((r) => r.json());
      assert.equal(alarmRes.ok, true);

      const irRes = await fetch(`${httpBase}/api/command`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ cmd: 'ir_send', target: 'ac_on' })
      }).then((r) => r.json());
      assert.equal(irRes.ok, true);

      await new Promise((r) => setTimeout(r, 120));
      const alarmCmd = received.find((m) => m.cmd === 'alarms');
      const irCmd = received.find((m) => m.cmd === 'ir_send');
      assert.ok(alarmCmd, 'Watch did not receive alarms sync payload');
      assert.equal(alarmCmd.items[0].time, '06:45');
      assert.ok(irCmd, 'Watch did not receive ir_send payload');
      assert.equal(irCmd.target, 'ac_on');

      await closeMqtt(watchClient);
    });
  });
});
