const fs = require('node:fs');
const path = require('node:path');
const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const mqtt = require('mqtt');
const { createIotPlatform } = require('../src/server');

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const FIRMWARE_SRC = path.join(REPO_ROOT, 'firmware', 'src');
const C3_SRC = path.join(REPO_ROOT, 'c3-sensor', 'src');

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

function subscribeAsync(client, topics) {
  return new Promise((resolve, reject) => {
    client.subscribe(topics, (err) => (err ? reject(err) : resolve()));
  });
}

function closeMqtt(client) {
  if (!client) return Promise.resolve();
  return new Promise((resolve) => client.end(true, {}, resolve));
}

describe('Stage 3 Fall Detection, Offline Replay & Low-Power Upgrade', () => {
  it('1. 双固件（firmware/src 与 c3-sensor/src）全量头文件引用存在且括号严格闭合', () => {
    const targets = [
      { root: FIRMWARE_SRC, minFiles: 28 },
      { root: C3_SRC, minFiles: 7 }
    ];

    for (const group of targets) {
      const files = collectCppFiles(group.root);
      assert.ok(files.length >= group.minFiles, `Expected >=${group.minFiles} files in ${group.root}, got ${files.length}`);

      for (const filePath of files) {
        const raw = fs.readFileSync(filePath, 'utf8');
        const rel = path.relative(REPO_ROOT, filePath);

        const includeRe = /^\s*#include\s+"([^"]+)"/gm;
        let match;
        while ((match = includeRe.exec(raw)) !== null) {
          const target = match[1];
          if (rel.endsWith('bma4.h') && (target === 'aux_akm9916.h' || target === 'aux_bmm150.h')) {
            continue;
          }
          const fromFile = path.resolve(path.dirname(filePath), target);
          const fromSrc = path.resolve(group.root, target);
          assert.ok(
            fs.existsSync(fromFile) || fs.existsSync(fromSrc),
            `Missing include "${target}" in ${rel}`
          );
        }

        const cleaned = stripCommentsAndStrings(raw);
        const balanced = checkBalancedDelimiters(cleaned);
        assert.equal(balanced.ok, true, `Syntax delimiter check failed in ${rel}: ${balanced.reason || ''}`);
      }
    }
  });

  it('2. Stage 3 核心特性静态断言（±4g 跌倒状态机/离线队列/三级省电/C3 电量与降流）', () => {
    const sportCpp = fs.readFileSync(path.join(FIRMWARE_SRC, 'sport', 'sport.cpp'), 'utf8');
    assert.match(sportCpp, /BMA4_ACCEL_RANGE_4G/);
    assert.match(sportCpp, /512\.0f/);
    assert.match(sportCpp, /fall_feedSample/);

    const fallCpp = fs.readFileSync(path.join(FIRMWARE_SRC, 'fall', 'fall.cpp'), 'utf8');
    assert.match(fallCpp, /FALL_STATE_FREEFALL/);
    assert.match(fallCpp, /FALL_STATE_IMPACT/);
    assert.match(fallCpp, /FALL_STATE_COUNTDOWN/);
    assert.match(fallCpp, /FALL_STATE_SOS/);
    assert.match(fallCpp, /10000UL/);

    const offlineCpp = fs.readFileSync(path.join(FIRMWARE_SRC, 'offline', 'offline_queue.cpp'), 'utf8');
    assert.match(offlineCpp, /offline_q\.jsonl|OFFLINE_QUEUE_FILE/);
    assert.match(offlineCpp, /offline_flushStep/);

    const powerCpp = fs.readFileSync(path.join(FIRMWARE_SRC, 'power', 'power.cpp'), 'utf8');
    assert.match(powerCpp, /setCpuFrequencyMhz\(80\)/);
    assert.match(powerCpp, /WIFI_PS_MAX_MODEM/);
    assert.match(powerCpp, /ultraEcoEnabled/);
    assert.match(powerCpp, /power_serviceEcoLoop/);

    const batH = fs.readFileSync(path.join(C3_SRC, 'sensors', 'battery.h'), 'utf8');
    assert.match(batH, /analogReadMilliVolts/);

    const maxH = fs.readFileSync(path.join(C3_SRC, 'sensors', 'max30102.h'), 'utf8');
    assert.match(maxH, /setIdlePowerSave/);

    const c3Main = fs.readFileSync(path.join(C3_SRC, 'main.cpp'), 'utf8');
    assert.match(c3Main, /setCpuFrequencyMhz\(80\)/);
    assert.match(c3Main, /\\"bat\\"/);
  });

  describe('Stage 3 离线断点续传与跌倒 SOS 闭环联调', () => {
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

    it('3. 断网离线缓存恢复联网批量重放：按历史时间戳还原顺序、步数准确累加且不误拉响基站报警', async () => {
      const watchClient = await connectMqtt(mqttUrl, 'twatch-offline-replay');
      const stationClient = await connectMqtt(mqttUrl, 'station-offline-watch');
      await subscribeAsync(stationClient, ['station/alert/set']);

      let stationAlertCount = 0;
      stationClient.on('message', (topic, buf) => {
        if (topic === 'station/alert/set') {
          const msg = JSON.parse(buf.toString());
          if (Number(msg.alert) === 1) stationAlertCount++;
        }
      });

      const nowSec = Math.floor(Date.now() / 1000);
      const todayMidnightSec = Math.floor(new Date().setHours(0, 0, 0, 0) / 1000);
      const t1 = Math.max(todayMidnightSec + 10, nowSec - 180);
      const t2 = Math.max(todayMidnightSec + 20, nowSec - 120);
      const t3 = Math.max(todayMidnightSec + 30, nowSec - 60);

      const batch = [
        { ts_sec: t1, temp: 24.1, hum: 48, press: 1012, bpm: 75, spo2: 98, uv: 1, alarm: 0, fall_alarm: 0, steps: 100, watch_bat: 88, c3_bat: 85, ble_ok: 1, offline_replayed: 1 },
        { ts_sec: t2, temp: 24.3, hum: 49, press: 1012, bpm: 162, spo2: 97, uv: 2, alarm: 1, fall_alarm: 0, steps: 145, watch_bat: 87, c3_bat: 84, ble_ok: 1, offline_replayed: 1 },
        { ts_sec: t3, temp: 24.2, hum: 50, press: 1012, bpm: 79, spo2: 98, uv: 1, alarm: 0, fall_alarm: 0, steps: 210, watch_bat: 87, c3_bat: 84, ble_ok: 1, offline_replayed: 1 }
      ];

      for (const item of batch) {
        watchClient.publish('attributes', JSON.stringify(item));
      }

      await new Promise((r) => setTimeout(r, 200));

      const history = await fetch(`${httpBase}/api/history?hours=24&limit=50`).then((r) => r.json());
      assert.equal(history.records.length, 3);
      assert.equal(history.records[0].ts, t1 * 1000);
      assert.equal(history.records[1].ts, t2 * 1000);
      assert.equal(history.records[2].ts, t3 * 1000);
      assert.equal(history.todaySummary.steps, 210);

      const overview = await fetch(`${httpBase}/api/overview`).then((r) => r.json());
      assert.equal(overview.activeAlerts.length, 0);
      assert.equal(stationAlertCount, 0);

      await Promise.all([closeMqtt(watchClient), closeMqtt(stationClient)]);
    });

    it('4. 跌倒 SOS 告警同步回传 C3 电量并触发基站报警，基站按键接警后反向通知手表消除报警', async () => {
      const watchClient = await connectMqtt(mqttUrl, 'twatch-fall-test');
      const stationClient = await connectMqtt(mqttUrl, 'station-fall-test');
      await subscribeAsync(watchClient, ['data/notify/set']);
      await subscribeAsync(stationClient, ['station/alert/set']);

      const stationSosPromise = new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('Station did not receive fall_sos alert')), 4000);
        stationClient.on('message', (topic, buf) => {
          if (topic !== 'station/alert/set') return;
          const msg = JSON.parse(buf.toString());
          if (msg.alert === 1 && msg.type === 'fall_sos') {
            clearTimeout(timer);
            resolve(msg);
          }
        });
      });

      watchClient.publish('attributes', JSON.stringify({
        temp: 25.0,
        hum: 52,
        press: 1011,
        bpm: 118,
        spo2: 96,
        uv: 1,
        alarm: 1,
        fall_alarm: 2,
        steps: 260,
        watch_bat: 76,
        c3_bat: 83,
        ble_ok: 1
      }));

      const sosMsg = await stationSosPromise;
      assert.equal(sosMsg.type, 'fall_sos');

      const overview = await fetch(`${httpBase}/api/overview`).then((r) => r.json());
      assert.equal(overview.topology.c3Band.bat, 83);
      assert.equal(overview.topology.tWatch.bat, 76);
      assert.equal(overview.activeAlerts[0].type, 'fall_sos');

      const watchAckPromise = new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('Watch did not receive ack notify')), 4000);
        watchClient.on('message', (topic, buf) => {
          if (topic !== 'data/notify/set') return;
          const msg = JSON.parse(buf.toString());
          if (String(msg.text || '').includes('接警')) {
            clearTimeout(timer);
            resolve(msg);
          }
        });
      });

      stationClient.publish('station/event', JSON.stringify({
        ack_alert: 1,
        by: 'ESP32桌面基站'
      }));

      const ackNotify = await watchAckPromise;
      assert.match(ackNotify.text, /接警/);

      const afterAck = await fetch(`${httpBase}/api/overview`).then((r) => r.json());
      assert.equal(afterAck.activeAlerts.length, 0);

      await Promise.all([closeMqtt(watchClient), closeMqtt(stationClient)]);
    });
  });
});
