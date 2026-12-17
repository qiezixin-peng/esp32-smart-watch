const mqtt = require('mqtt');

const VALID_SCENARIOS = new Set(['normal', 'hr_high', 'spo2_low', 'fall_sos', 'station_ack']);

function randBetween(min, max, decimals = 0) {
  const raw = min + Math.random() * (max - min);
  return decimals > 0 ? Number(raw.toFixed(decimals)) : Math.round(raw);
}

function createSimulator({ mqttUrl, getThresholds, onLog } = {}) {
  let watchClient = null;
  let stationClient = null;
  let telemetryTimer = null;
  let stationHeartbeatTimer = null;
  let scenario = 'normal';
  let paused = false;
  let watchConnected = false;
  let stationConnected = false;
  let steps = 1280;
  let uptime = 120;
  let watchBat = 86;
  let c3Bat = 79;
  let lastWatchNotify = null;
  let lastStationAlert = null;

  function emitLog(direction, summary) {
    if (typeof onLog === 'function') {
      onLog({
        ts: Date.now(),
        category: 'simulator',
        direction,
        summary
      });
    }
  }

  function buildTelemetryPayload() {
    const thresholds = typeof getThresholds === 'function'
      ? getThresholds()
      : { hr_high: 150, hr_low: 40, spo2_low: 90, fall_detect: true };

    uptime += 3;
    if (scenario === 'normal') {
      steps += randBetween(1, 4);
    }

    let bpm = randBetween(72, 83);
    let spo2 = randBetween(97, 99);
    let alarm = 0;
    let fallAlarm = 0;

    if (scenario === 'hr_high') {
      const targetMin = Math.max(156, Number(thresholds.hr_high || 150) + 8);
      bpm = randBetween(targetMin, targetMin + 10);
      spo2 = randBetween(95, 98);
      alarm = 1;
    } else if (scenario === 'spo2_low') {
      const targetMax = Math.min(87, Number(thresholds.spo2_low || 90) - 3);
      bpm = randBetween(96, 108);
      spo2 = randBetween(Math.max(78, targetMax - 3), targetMax);
      alarm = 1;
    } else if (scenario === 'fall_sos') {
      bpm = randBetween(116, 128);
      spo2 = randBetween(94, 97);
      alarm = 1;
      fallAlarm = 2;
    }

    return {
      temp: randBetween(24.1, 25.3, 1),
      hum: randBetween(47, 55),
      press: randBetween(1010, 1014),
      bpm,
      spo2,
      uv: randBetween(1, 3),
      alarm,
      fall_alarm: fallAlarm,
      rssi: randBetween(-56, -42),
      uptime,
      steps,
      dist: Number((steps * 0.7).toFixed(1)),
      cal: Number((steps * 0.04).toFixed(1)),
      watch_bat: watchBat,
      c3_bat: c3Bat,
      ble_ok: 1,
      source: 'sim-twatch-v3'
    };
  }

  function publishTelemetryNow() {
    if (paused || !watchClient || !watchClient.connected) return null;
    const payload = buildTelemetryPayload();
    watchClient.publish('attributes', JSON.stringify(payload));
    return payload;
  }

  function publishStationHeartbeat() {
    if (paused || !stationClient || !stationClient.connected) return;
    stationClient.publish('station/event', JSON.stringify({
      online: 1,
      room_temp: randBetween(24.2, 24.9, 1)
    }));
  }

  async function start() {
    if (watchClient || stationClient) return;

    await new Promise((resolve) => {
      let readyCount = 0;
      const checkReady = () => {
        readyCount += 1;
        if (readyCount >= 2) resolve();
      };

      watchClient = mqtt.connect(mqttUrl, {
        clientId: 'sim-twatch-v3',
        reconnectPeriod: 3000
      });

      stationClient = mqtt.connect(mqttUrl, {
        clientId: 'sim-esp32-station',
        reconnectPeriod: 3000
      });

      watchClient.on('connect', () => {
        watchConnected = true;
        watchClient.subscribe(['attributes', 'data/notify/set', 'data/wallpaper/set'], () => {
          emitLog('sim', '虚拟主表 T-Watch V3 (含 C3 蓝牙手环) 已接入 MQTT');
          checkReady();
        });
      });

      watchClient.on('close', () => {
        watchConnected = false;
      });

      watchClient.on('message', (topic, message) => {
        const text = message.toString();
        if (topic === 'data/notify/set') {
          try {
            lastWatchNotify = JSON.parse(text);
          } catch {
            lastWatchNotify = { text };
          }
          emitLog('downlink', `虚拟手表收到弹窗通知：${lastWatchNotify.from || ''} ${lastWatchNotify.text || text}`.trim());
        } else if (topic === 'attributes') {
          try {
            const obj = JSON.parse(text);
            if (obj.cmd) {
              emitLog('downlink', `虚拟手表收到控制指令 [${obj.cmd}]：${text}`);
            }
          } catch {
            // ignore non-JSON
          }
        } else if (topic === 'data/wallpaper/set') {
          emitLog('downlink', '虚拟手表收到壁纸下发指令');
        }
      });

      stationClient.on('connect', () => {
        stationConnected = true;
        stationClient.subscribe('station/alert/set', () => {
          publishStationHeartbeat();
          emitLog('sim', '虚拟桌面声光监护基站 (ESP32) 已上线');
          checkReady();
        });
      });

      stationClient.on('close', () => {
        stationConnected = false;
      });

      stationClient.on('message', (topic, message) => {
        if (topic === 'station/alert/set') {
          try {
            lastStationAlert = JSON.parse(message.toString());
          } catch {
            lastStationAlert = { raw: message.toString() };
          }
          if (Number(lastStationAlert.alert) === 1) {
            emitLog('downlink', `虚拟桌面基站触发红灯爆闪 + 蜂鸣报警：${lastStationAlert.detail || lastStationAlert.type}`);
          } else {
            emitLog('downlink', '虚拟桌面基站收到消音复位指令');
          }
        }
      });
    });

    telemetryTimer = setInterval(() => {
      publishTelemetryNow();
    }, 2500);

    stationHeartbeatTimer = setInterval(() => {
      publishStationHeartbeat();
    }, 10000);

    // 启动后立即发第一帧
    publishTelemetryNow();
  }

  function setScenario(mode) {
    if (!VALID_SCENARIOS.has(mode)) {
      throw new Error(`Unsupported scenario: ${mode}`);
    }

    if (mode === 'station_ack') {
      if (stationClient && stationClient.connected) {
        stationClient.publish('station/event', JSON.stringify({
          ack_alert: 1,
          by: 'ESP32桌面监护基站'
        }));
      }
      scenario = 'normal';
      paused = false;
      emitLog('sim', '触发模拟动作：按下桌面基站实体接警确认按键');
      setTimeout(() => publishTelemetryNow(), 150);
      return getState();
    }

    scenario = mode;
    paused = false;
    const labels = {
      normal: '切换仿真场景：日常平稳佩戴',
      hr_high: '切换仿真场景：心率异常飙升 (>155 bpm)',
      spo2_low: '切换仿真场景：血氧饱和度过低 (<88%)',
      fall_sos: '切换仿真场景：BMA423 检测到意外跌倒 SOS'
    };
    emitLog('sim', labels[mode] || `切换场景：${mode}`);
    publishTelemetryNow();
    return getState();
  }

  function setPaused(nextPaused) {
    paused = Boolean(nextPaused);
    emitLog('sim', paused ? '虚拟设备模拟器已暂停（方便接入真机）' : '虚拟设备模拟器已恢复运行');
    if (!paused) {
      publishStationHeartbeat();
      publishTelemetryNow();
    }
    return getState();
  }

  function getState() {
    return {
      enabled: true,
      paused,
      scenario,
      watchConnected,
      stationConnected,
      lastWatchNotify,
      lastStationAlert
    };
  }

  async function stop() {
    if (telemetryTimer) {
      clearInterval(telemetryTimer);
      telemetryTimer = null;
    }
    if (stationHeartbeatTimer) {
      clearInterval(stationHeartbeatTimer);
      stationHeartbeatTimer = null;
    }

    await Promise.all([
      watchClient ? new Promise((r) => watchClient.end(true, {}, r)) : Promise.resolve(),
      stationClient ? new Promise((r) => stationClient.end(true, {}, r)) : Promise.resolve()
    ]);
    watchClient = null;
    stationClient = null;
    watchConnected = false;
    stationConnected = false;
  }

  return {
    start,
    stop,
    setScenario,
    setPaused,
    getState,
    publishTelemetryNow
  };
}

if (require.main === module) {
  const port = Number(process.env.MQTT_PORT || 1883);
  const sim = createSimulator({
    mqttUrl: `mqtt://127.0.0.1:${port}`,
    onLog: (entry) => console.log(`[SIM] ${entry.summary}`)
  });
  sim.start().catch((err) => {
    console.error('[SIM] Start failed:', err);
    process.exit(1);
  });
}

module.exports = {
  createSimulator
};
