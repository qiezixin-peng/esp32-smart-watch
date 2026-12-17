const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const mqtt = require('mqtt');
const { WebSocket } = require('ws');
const { createIotPlatform } = require('../src/server');

function waitForEvent(emitter, eventName, timeoutMs = 4000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`Timeout waiting for event: ${eventName}`));
    }, timeoutMs);
    emitter.once(eventName, (...args) => {
      clearTimeout(timer);
      resolve(args);
    });
  });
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

describe('ESP32 Multi-End IoT Platform Stage 1 E2E', () => {
  let platform;
  let httpBase;
  let mqttUrl;
  let wsUrl;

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
    wsUrl = `ws://127.0.0.1:${addr.httpPort}/ws`;
  });

  afterEach(async () => {
    if (platform) {
      await platform.stop();
      platform = null;
    }
  });

  it('1. 正常体征与步数上报可写入 SQLite、推送 WebSocket 并提供概览与历史查询', async () => {
    const ws = new WebSocket(wsUrl);
    const wsEvents = [];
    await waitForEvent(ws, 'open');

    const telemetryWaiter = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('No WS telemetry received')), 4000);
      ws.on('message', (raw) => {
        const msg = JSON.parse(raw.toString());
        wsEvents.push(msg);
        if (msg.event === 'telemetry') {
          clearTimeout(timer);
          resolve(msg);
        }
      });
    });

    const watchClient = await connectMqtt(mqttUrl, 'test-twatch');
    watchClient.publish('attributes', JSON.stringify({
      temp: 25.3,
      hum: 51,
      press: 1012,
      bpm: 78,
      spo2: 98,
      uv: 2,
      alarm: 0,
      rssi: -48,
      uptime: 60,
      steps: 1350,
      dist: 945.0,
      cal: 54.0,
      watch_bat: 88,
      c3_bat: 81,
      ble_ok: 1
    }));

    const wsTelemetry = await telemetryWaiter;
    assert.equal(wsTelemetry.telemetry.bpm, 78);
    assert.equal(wsTelemetry.telemetry.steps, 1350);

    const overview = await fetch(`${httpBase}/api/overview`).then((r) => r.json());
    assert.equal(overview.latest.bpm, 78);
    assert.equal(overview.topology.tWatch.online, true);
    assert.equal(overview.topology.c3Band.online, true);
    assert.equal(overview.sport.todaySummary.steps, 1350);

    const history = await fetch(`${httpBase}/api/history?hours=24&limit=50`).then((r) => r.json());
    assert.equal(history.records.length, 1);
    assert.equal(history.records[0].spo2, 98);

    ws.close();
    await closeMqtt(watchClient);
  });

  it('2 & 3. 异常心率触发基站声光报警，桌面基站按键接警后反向通知手表形成完整闭环', async () => {
    const watchClient = await connectMqtt(mqttUrl, 'test-watch-loop');
    const stationClient = await connectMqtt(mqttUrl, 'test-station-loop');

    await subscribeAsync(watchClient, ['data/notify/set']);
    await subscribeAsync(stationClient, ['station/alert/set']);

    const stationAlertPromise = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Station did not receive alert=1')), 4000);
      stationClient.on('message', (topic, buf) => {
        if (topic !== 'station/alert/set') return;
        const msg = JSON.parse(buf.toString());
        if (msg.alert === 1) {
          clearTimeout(timer);
          resolve(msg);
        }
      });
    });

    // 步骤 A：手表上报心率异常飙升
    watchClient.publish('attributes', JSON.stringify({
      temp: 25.0,
      hum: 50,
      press: 1011,
      bpm: 168,
      spo2: 97,
      uv: 1,
      alarm: 1,
      steps: 1400,
      ble_ok: 1
    }));

    const stationAlertMsg = await stationAlertPromise;
    assert.equal(stationAlertMsg.alert, 1);
    assert.equal(stationAlertMsg.type, 'hr_high');
    assert.equal(stationAlertMsg.bpm, 168);

    const overviewDuringAlert = await fetch(`${httpBase}/api/overview`).then((r) => r.json());
    assert.equal(overviewDuringAlert.activeAlerts.length, 1);
    assert.equal(overviewDuringAlert.activeAlerts[0].status, 'active');

    // 步骤 B：监听手表收到的反向接警确认通知 + 基站收到的消音指令
    const watchNotifyPromise = new Promise((resolve, reject) => {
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

    const stationClearPromise = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Station did not receive alert=0')), 4000);
      stationClient.on('message', (topic, buf) => {
        if (topic !== 'station/alert/set') return;
        const msg = JSON.parse(buf.toString());
        if (msg.alert === 0) {
          clearTimeout(timer);
          resolve(msg);
        }
      });
    });

    // 桌面基站按下实体接警按键
    stationClient.publish('station/event', JSON.stringify({
      ack_alert: 1,
      by: 'ESP32桌面基站'
    }));

    const [watchNotify, stationClear] = await Promise.all([watchNotifyPromise, stationClearPromise]);
    assert.equal(watchNotify.from, 'ESP32桌面基站');
    assert.equal(stationClear.alert, 0);

    const overviewAfterAck = await fetch(`${httpBase}/api/overview`).then((r) => r.json());
    assert.equal(overviewAfterAck.activeAlerts.length, 0);
    assert.equal(overviewAfterAck.recentAlerts[0].status, 'acknowledged');
    assert.equal(overviewAfterAck.recentAlerts[0].ack_by, 'ESP32桌面基站');

    await Promise.all([closeMqtt(watchClient), closeMqtt(stationClient)]);
  });

  it('4. Web 端远程修改阈值与下发通知可精准推送至手表 MQTT 订阅通道', async () => {
    const watchClient = await connectMqtt(mqttUrl, 'test-watch-downlink');
    await subscribeAsync(watchClient, ['attributes', 'data/notify/set']);

    const configPromise = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Config downlink timeout')), 4000);
      watchClient.on('message', (topic, buf) => {
        if (topic !== 'attributes') return;
        const msg = JSON.parse(buf.toString());
        if (msg.cmd === 'config') {
          clearTimeout(timer);
          resolve(msg);
        }
      });
    });

    const notifyPromise = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Notify downlink timeout')), 4000);
      watchClient.on('message', (topic, buf) => {
        if (topic !== 'data/notify/set') return;
        const msg = JSON.parse(buf.toString());
        if (msg.text === '请按时喝水休息') {
          clearTimeout(timer);
          resolve(msg);
        }
      });
    });

    const threshRes = await fetch(`${httpBase}/api/thresholds`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ hr_high: 145, hr_low: 45, spo2_low: 92, fall_detect: true })
    }).then((r) => r.json());
    assert.equal(threshRes.ok, true);
    assert.equal(threshRes.thresholds.hr_high, 145);

    const notifyRes = await fetch(`${httpBase}/api/notify`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ src: '测试', from: '大屏', text: '请按时喝水休息' })
    }).then((r) => r.json());
    assert.equal(notifyRes.ok, true);

    const [cfgMsg, ntfMsg] = await Promise.all([configPromise, notifyPromise]);
    assert.equal(cfgMsg.hr_high, 145);
    assert.equal(cfgMsg.spo2_low, 92);
    assert.equal(ntfMsg.from, '大屏');

    await closeMqtt(watchClient);
  });
});

describe('ESP32 Multi-End Simulator & Static Dashboard Integration', () => {
  let simPlatform;

  afterEach(async () => {
    if (simPlatform) {
      await simPlatform.stop();
      simPlatform = null;
    }
  });

  it('5. 内置仿真器与 Web 大屏静态页面可联动完成跌倒告警到基站按键消警全流程', async () => {
    simPlatform = createIotPlatform({
      httpPort: 0,
      mqttPort: 0,
      dbPath: ':memory:',
      enableSim: true
    });
    const addr = await simPlatform.start();
    const base = `http://127.0.0.1:${addr.httpPort}`;

    const html = await fetch(`${base}/`).then((r) => r.text());
    assert.match(html, /基于 ESP32 的多端协同智能穿戴实时监护平台/);

    // 触发模拟意外跌倒 SOS
    const fallRes = await fetch(`${base}/api/sim`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'scenario', mode: 'fall_sos' })
    }).then((r) => r.json());
    assert.equal(fallRes.ok, true);
    assert.equal(fallRes.sim.scenario, 'fall_sos');

    // 等待 MQTT 异步入库完成
    await new Promise((r) => setTimeout(r, 250));
    const duringFall = await fetch(`${base}/api/overview`).then((r) => r.json());
    assert.equal(duringFall.topology.tWatch.online, true);
    assert.equal(duringFall.topology.desktopStation.online, true);
    assert.ok(duringFall.activeAlerts.some((a) => a.type === 'fall_sos'));

    // 触发模拟按下桌面基站实体接警键
    const ackRes = await fetch(`${base}/api/sim`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'scenario', mode: 'station_ack' })
    }).then((r) => r.json());
    assert.equal(ackRes.ok, true);

    await new Promise((r) => setTimeout(r, 250));
    const afterAck = await fetch(`${base}/api/overview`).then((r) => r.json());
    assert.equal(afterAck.activeAlerts.length, 0);
  });
});
