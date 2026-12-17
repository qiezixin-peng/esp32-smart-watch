const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const Aedes = require('aedes');
const { WebSocketServer } = require('ws');
const { createWearableDb } = require('./db');
const { createSimulator } = require('./simulator');
const {
  synthesizeChimeWavBase64,
  inspectWavBuffer,
  parseChineseVoiceIntent,
  maybeEnhanceWithExternalLlm,
  generateAiHealthReport
} = require('./ai_service');

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon'
};

function getLanIPv4Addresses() {
  const result = [];
  const nets = os.networkInterfaces();
  for (const name of Object.keys(nets)) {
    for (const netIf of nets[name] || []) {
      if (netIf.family === 'IPv4' && !netIf.internal) {
        result.push({ iface: name, address: netIf.address });
      }
    }
  }
  return result;
}

function readJsonBody(req, maxBytes = 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(Object.assign(new Error('Request body too large'), { statusCode: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(Object.assign(new Error('Invalid JSON payload'), { statusCode: 400 }));
      }
    });
    req.on('error', reject);
  });
}

function readRawBody(req, maxBytes = 4 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(Object.assign(new Error('Request body too large'), { statusCode: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function sendJson(res, statusCode, data) {
  const body = JSON.stringify(data);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type'
  });
  res.end(body);
}

function createIotPlatform(options = {}) {
  const httpPort = options.httpPort ?? Number(process.env.HTTP_PORT || 3000);
  const mqttPort = options.mqttPort ?? Number(process.env.MQTT_PORT || 1883);
  const dbPath = options.dbPath ?? path.join(__dirname, '..', 'data', 'wearable.db');
  const enableSim = options.enableSim ?? false;
  const publicDir = path.resolve(options.publicDir || path.join(__dirname, '..', 'public'));

  const db = createWearableDb(dbPath);
  const broker = Aedes.createBroker();
  const mqttServer = net.createServer(broker.handle);

  const watchState = {
    online: false,
    clientId: null,
    lastSeen: 0,
    bleOk: false,
    rssi: null,
    watchBat: null,
    c3Bat: null
  };

  const stationState = {
    online: false,
    clientId: null,
    lastSeen: 0,
    roomTemp: null,
    alerting: false
  };

  const eventLogs = [];
  let simulator = null;
  let started = false;
  let activeHttpPort = httpPort;
  let activeMqttPort = mqttPort;

  const httpServer = http.createServer(handleHttpRequest);
  const wss = new WebSocketServer({ server: httpServer, path: '/ws' });

  function broadcastWs(payload) {
    const encoded = JSON.stringify(payload);
    for (const wsClient of wss.clients) {
      if (wsClient.readyState === 1) {
        wsClient.send(encoded);
      }
    }
  }

  function pushLog({ ts = Date.now(), category = 'system', direction = 'info', summary }) {
    const entry = { ts, category, direction, summary };
    eventLogs.unshift(entry);
    if (eventLogs.length > 80) {
      eventLogs.length = 80;
    }
    broadcastWs({ event: 'log', entry });
    return entry;
  }

  function publishMqtt(topic, payloadObj) {
    const payload = Buffer.from(
      typeof payloadObj === 'string' ? payloadObj : JSON.stringify(payloadObj),
      'utf8'
    );
    return new Promise((resolve, reject) => {
      broker.publish(
        {
          cmd: 'publish',
          qos: 0,
          dup: false,
          retain: false,
          topic,
          payload
        },
        (err) => {
          if (err) reject(err);
          else resolve();
        }
      );
    });
  }

  function buildTopology() {
    return {
      c3Band: {
        online: Boolean(watchState.online && watchState.bleOk),
        label: 'ESP32-C3 感知手环',
        link: 'BLE 5.0',
        bat: watchState.c3Bat
      },
      tWatch: {
        online: watchState.online,
        label: 'T-Watch V3 主控手表',
        link: 'WiFi MQTT',
        rssi: watchState.rssi,
        bat: watchState.watchBat,
        lastSeen: watchState.lastSeen
      },
      desktopStation: {
        online: stationState.online,
        label: 'ESP32 桌面声光基站',
        link: 'WiFi MQTT',
        roomTemp: stationState.roomTemp,
        alerting: stationState.alerting,
        lastSeen: stationState.lastSeen
      },
      webClients: {
        online: wss.clients.size > 0,
        count: wss.clients.size,
        label: 'Web 大屏 / 小程序端',
        link: 'WebSocket'
      }
    };
  }

  function buildOverview() {
    return {
      topology: buildTopology(),
      latest: db.getLatestTelemetry(),
      activeAlerts: db.getActiveAlerts(),
      recentAlerts: db.getRecentAlerts(20),
      settings: db.getAllSettings(),
      sport: db.getSportAggregations(),
      sim: simulator ? simulator.getState() : { enabled: false, paused: true, scenario: 'normal' },
      logs: eventLogs.slice(0, 30),
      serverInfo: {
        httpPort: activeHttpPort,
        mqttPort: activeMqttPort,
        lanIps: getLanIPv4Addresses()
      }
    };
  }

  function evaluateAlert(row) {
    const thresholds = db.getSetting('thresholds');
    const fallDetect = thresholds.fall_detect !== false;
    const hrHigh = Number(thresholds.hr_high ?? 150);
    const hrLow = Number(thresholds.hr_low ?? 40);
    const spo2Low = Number(thresholds.spo2_low ?? 90);

    if (fallDetect && Number(row.fall_alarm || 0) >= 1) {
      return {
        type: 'fall_sos',
        severity: 'critical',
        detail: `检测到意外跌倒动作 (心率 ${row.bpm ?? '--'} bpm / 血氧 ${row.spo2 ?? '--'}%)`
      };
    }
    if (row.spo2 !== null && row.spo2 > 0 && row.spo2 < spo2Low) {
      return {
        type: 'spo2_low',
        severity: 'critical',
        detail: `血氧饱和度过低 (${row.spo2}% < 阈值 ${spo2Low}%)`
      };
    }
    if (row.bpm !== null && row.bpm > 0 && row.bpm > hrHigh) {
      return {
        type: 'hr_high',
        severity: 'warning',
        detail: `心率过高 (${row.bpm} bpm > 阈值 ${hrHigh} bpm)`
      };
    }
    if (row.bpm !== null && row.bpm > 0 && row.bpm < hrLow) {
      return {
        type: 'hr_low',
        severity: 'warning',
        detail: `心率过低 (${row.bpm} bpm < 阈值 ${hrLow} bpm)`
      };
    }
    if (Number(row.alarm || 0) === 1) {
      return {
        type: 'vital_alarm',
        severity: 'warning',
        detail: `穿戴端触发体征异常告警 (心率 ${row.bpm ?? '--'} bpm / 血氧 ${row.spo2 ?? '--'}%)`
      };
    }
    return null;
  }

  async function acknowledgeWorkflow(ackBy = 'Web监护大屏') {
    const acked = db.acknowledgeActiveAlerts(ackBy);
    stationState.alerting = false;

    await publishMqtt('station/alert/set', {
      alert: 0,
      acked_by: ackBy,
      ts: Date.now()
    });

    await publishMqtt('data/notify/set', {
      src: '协同监护',
      from: ackBy,
      text: '已接警并确认处置'
    });

    pushLog({
      category: 'alert',
      direction: 'loop',
      summary: `[闭环接警] ${ackBy} 已确认接警（消音基站 + 回传通知至手表）`
    });

    const activeAlerts = db.getActiveAlerts();
    const recentAlerts = db.getRecentAlerts(20);
    broadcastWs({
      event: 'alert_acked',
      ackBy,
      ackedCount: acked.length,
      activeAlerts,
      recentAlerts,
      topology: buildTopology()
    });

    return { ackedCount: acked.length, activeAlerts, recentAlerts };
  }

  async function handleTelemetryPacket(rawStr, payload, client) {
    watchState.online = true;
    watchState.clientId = client.id;
    watchState.lastSeen = Date.now();

    const hasTelemetryField = [
      'temp', 'hum', 'press', 'bpm', 'spo2', 'uv',
      'steps', 'dist', 'cal', 'alarm', 'fall_alarm',
      'watch_bat', 'c3_bat', 'ble_ok', 'rssi', 'uptime'
    ].some((k) => payload[k] !== undefined);

    if (!hasTelemetryField) {
      broadcastWs({ event: 'presence', topology: buildTopology() });
      return;
    }

    if (payload.ble_ok !== undefined) {
      watchState.bleOk = Boolean(Number(payload.ble_ok));
    } else {
      watchState.bleOk = payload.bpm !== undefined || payload.temp !== undefined || payload.spo2 !== undefined;
    }
    if (payload.rssi !== undefined) watchState.rssi = Number(payload.rssi);
    if (payload.watch_bat !== undefined) watchState.watchBat = Number(payload.watch_bat);
    if (payload.c3_bat !== undefined) watchState.c3Bat = Number(payload.c3_bat);

    const row = db.insertTelemetry({
      ...payload,
      source: payload.source || client.id || 'watch',
      raw_json: rawStr
    });

    const isOfflineReplay = Boolean(Number(payload.offline_replayed || 0));
    if (isOfflineReplay) {
      const tStr = new Date(row.ts).toTimeString().slice(0, 8);
      pushLog({
        category: 'offline',
        direction: 'uplink',
        summary: `[断点续传] 已补录离线历史记录 (${tStr} · 步数 ${row.steps})`
      });
    }

    const shouldEvaluateAlert = !isOfflineReplay || Number(row.fall_alarm || 0) >= 2;
    const alertSpec = shouldEvaluateAlert ? evaluateAlert(row) : null;
    if (alertSpec) {
      const currentActive = db.getActiveAlerts();
      if (!currentActive.some((a) => a.type === alertSpec.type)) {
        const created = db.createAlert({
          ts: row.ts,
          type: alertSpec.type,
          severity: alertSpec.severity,
          bpm: row.bpm,
          spo2: row.spo2,
          detail: alertSpec.detail
        });
        stationState.alerting = true;
        await publishMqtt('station/alert/set', {
          alert: 1,
          id: created.id,
          type: created.type,
          severity: created.severity,
          bpm: created.bpm,
          spo2: created.spo2,
          detail: created.detail,
          ts: created.ts
        });
        pushLog({
          category: 'alert',
          direction: 'uplink',
          summary: `[紧急告警] ${created.detail} → 已推送至桌面基站与大屏`
        });
        broadcastWs({
          event: 'alert',
          alert: created,
          activeAlerts: db.getActiveAlerts(),
          recentAlerts: db.getRecentAlerts(20),
          topology: buildTopology()
        });
      }
    } else if (!isOfflineReplay) {
      const recovered = db.recoverVitalAlerts(Date.now());
      const remaining = db.getActiveAlerts();
      if (recovered > 0 && remaining.length === 0) {
        stationState.alerting = false;
        await publishMqtt('station/alert/set', { alert: 0, reason: 'recovered', ts: Date.now() });
        pushLog({
          category: 'alert',
          direction: 'info',
          summary: '体征指标恢复正常，已自动解除基站声光报警'
        });
        broadcastWs({
          event: 'alert_cleared',
          activeAlerts: remaining,
          recentAlerts: db.getRecentAlerts(20),
          topology: buildTopology()
        });
      }
    }

    broadcastWs({
      event: 'telemetry',
      telemetry: row,
      sport: db.getSportAggregations(),
      topology: buildTopology()
    });
  }

  async function handleStationEvent(payload, client) {
    stationState.online = true;
    stationState.clientId = client.id;
    stationState.lastSeen = Date.now();
    if (payload.room_temp !== undefined) {
      stationState.roomTemp = Number(payload.room_temp);
    }

    if (Number(payload.ack_alert) === 1) {
      const ackBy = String(payload.by || 'ESP32桌面监护基站');
      await acknowledgeWorkflow(ackBy);
      return;
    }

    broadcastWs({ event: 'presence', topology: buildTopology() });
  }

  broker.on('publish', (packet, client) => {
    if (!client) return;
    if (!packet.topic || packet.topic.startsWith('$SYS/')) return;

    const rawStr = packet.payload.toString('utf8');
    let payload;
    try {
      payload = JSON.parse(rawStr);
    } catch {
      return;
    }

    if (packet.topic === 'attributes') {
      if (payload && payload.cmd) return;
      handleTelemetryPacket(rawStr, payload, client).catch((err) => {
        console.error('[MQTT] attributes error:', err);
      });
    } else if (packet.topic === 'station/event') {
      handleStationEvent(payload, client).catch((err) => {
        console.error('[MQTT] station/event error:', err);
      });
    }
  });

  broker.on('clientDisconnect', (client) => {
    if (!client) return;
    let changed = false;
    if (client.id === watchState.clientId) {
      watchState.online = false;
      watchState.bleOk = false;
      changed = true;
    }
    if (client.id === stationState.clientId) {
      stationState.online = false;
      changed = true;
    }
    if (changed) {
      broadcastWs({ event: 'presence', topology: buildTopology() });
    }
  });

  wss.on('connection', (wsClient) => {
    wsClient.send(JSON.stringify({ event: 'init', overview: buildOverview() }));
    broadcastWs({ event: 'presence', topology: buildTopology() });

    wsClient.on('close', () => {
      broadcastWs({ event: 'presence', topology: buildTopology() });
    });
  });

  async function handleApiRoute(req, res, pathname, searchParams) {
    if (req.method === 'GET' && pathname === '/api/overview') {
      sendJson(res, 200, buildOverview());
      return;
    }

    if (req.method === 'GET' && pathname === '/api/history') {
      const hours = Number(searchParams.get('hours') || 24);
      const limit = Number(searchParams.get('limit') || 200);
      const records = db.getTelemetryHistory({ hours, limit });
      const sport = db.getSportAggregations();
      sendJson(res, 200, {
        records,
        hourlySteps: sport.hourlySteps,
        dailySteps: sport.dailySteps,
        todaySummary: sport.todaySummary
      });
      return;
    }

    if (req.method === 'POST' && pathname === '/api/notify') {
      const body = await readJsonBody(req);
      const text = String(body.text || '').trim();
      if (!text) {
        sendJson(res, 400, { ok: false, error: '通知内容 text 不能为空' });
        return;
      }
      const payload = {
        src: String(body.src || '大屏协同').slice(0, 20),
        from: String(body.from || '监护台').slice(0, 24),
        text: text.slice(0, 60)
      };
      await publishMqtt('data/notify/set', payload);
      pushLog({
        category: 'notify',
        direction: 'downlink',
        summary: `[下发通知] ${payload.src} · ${payload.from}: ${payload.text}`
      });
      sendJson(res, 200, { ok: true, payload });
      return;
    }

    if (req.method === 'POST' && pathname === '/api/thresholds') {
      const body = await readJsonBody(req);
      const current = db.getSetting('thresholds');
      const next = {
        hr_high: Number(body.hr_high ?? current.hr_high),
        hr_low: Number(body.hr_low ?? current.hr_low),
        spo2_low: Number(body.spo2_low ?? current.spo2_low),
        fall_detect: body.fall_detect === undefined ? Boolean(current.fall_detect) : Boolean(body.fall_detect)
      };

      if (!Number.isFinite(next.hr_high) || !Number.isFinite(next.hr_low) || !Number.isFinite(next.spo2_low)) {
        sendJson(res, 400, { ok: false, error: '阈值必须为有效数字' });
        return;
      }
      if (next.hr_low >= next.hr_high) {
        sendJson(res, 400, { ok: false, error: '心率下限必须小于心率上限' });
        return;
      }

      db.setSetting('thresholds', next);
      await publishMqtt('attributes', { cmd: 'config', ...next });
      pushLog({
        category: 'config',
        direction: 'downlink',
        summary: `[同步阈值] 心率 ${next.hr_low}~${next.hr_high} bpm · 血氧下限 ${next.spo2_low}% · 跌倒检测 ${next.fall_detect ? '开启' : '关闭'}`
      });
      broadcastWs({ event: 'settings', settings: db.getAllSettings() });
      sendJson(res, 200, { ok: true, thresholds: next });
      return;
    }

    if (req.method === 'POST' && pathname === '/api/alarms') {
      const body = await readJsonBody(req);
      const rawList = Array.isArray(body) ? body : body.alarms;
      if (!Array.isArray(rawList)) {
        sendJson(res, 400, { ok: false, error: 'alarms 必须为数组' });
        return;
      }
      const normalized = rawList.slice(0, 10).map((item, idx) => ({
        id: Number(item.id || idx + 1),
        time: /^\d{2}:\d{2}$/.test(String(item.time || '')) ? String(item.time) : '08:00',
        label: String(item.label || '定时提醒').slice(0, 24),
        enabled: Boolean(item.enabled)
      }));

      db.setSetting('alarms', normalized);
      await publishMqtt('attributes', { cmd: 'alarms', items: normalized });
      pushLog({
        category: 'alarm',
        direction: 'downlink',
        summary: `[同步闹钟] 已更新 ${normalized.length} 组多端协同闹钟`
      });
      broadcastWs({ event: 'settings', settings: db.getAllSettings() });
      sendJson(res, 200, { ok: true, alarms: normalized });
      return;
    }

    if (req.method === 'POST' && pathname === '/api/alerts/ack') {
      const body = await readJsonBody(req);
      const ackBy = String(body.ackBy || 'Web监护大屏').slice(0, 32);
      const result = await acknowledgeWorkflow(ackBy);
      sendJson(res, 200, { ok: true, ...result });
      return;
    }

    if (req.method === 'POST' && pathname === '/api/command') {
      const body = await readJsonBody(req);
      const cmd = String(body.cmd || '').trim();
      if (!cmd) {
        sendJson(res, 400, { ok: false, error: 'cmd 不能为空' });
        return;
      }
      const payload = { cmd };
      if (body.target !== undefined) payload.target = String(body.target);
      if (body.value !== undefined) payload.value = body.value;
      await publishMqtt('attributes', payload);
      pushLog({
        category: 'command',
        direction: 'downlink',
        summary: `[远程指令] 已下发至手表：${JSON.stringify(payload)}`
      });
      sendJson(res, 200, { ok: true, payload });
      return;
    }

    if (req.method === 'POST' && pathname === '/api/wallpaper') {
      const body = await readJsonBody(req, 128 * 1024);
      const rawB64 = String(body.b64 || '').trim();
      const cleanB64 = rawB64.replace(/^data:image\/[a-zA-Z0-9+.-]+;base64,/, '');
      if (!cleanB64) {
        sendJson(res, 400, { ok: false, error: '壁纸 Base64 数据 b64 不能为空' });
        return;
      }
      if (cleanB64.length > 24000) {
        sendJson(res, 413, { ok: false, error: '壁纸编码超过手表 MQTT 单包 24000 字符上限，请适当降低画质' });
        return;
      }
      await publishMqtt('data/wallpaper/set', { b64: cleanB64 });
      pushLog({
        category: 'wallpaper',
        direction: 'downlink',
        summary: `[壁纸下发] 已向手表推送 240x240 表盘背景图 (${cleanB64.length} B)`
      });
      sendJson(res, 200, { ok: true, length: cleanB64.length });
      return;
    }

    if (req.method === 'POST' && pathname === '/api/voice/ask') {
      const contentType = String(req.headers['content-type'] || '').toLowerCase();
      let transcript = '';
      let wavInfo = null;

      if (contentType.includes('audio/wav') || contentType.includes('application/octet-stream')) {
        const audioBuf = await readRawBody(req);
        wavInfo = inspectWavBuffer(audioBuf);
        if (!wavInfo.valid) {
          sendJson(res, 400, { ok: false, error: `无效音频流: ${wavInfo.reason}` });
          return;
        }
        transcript = String(searchParams.get('text') || '我现在心率和步数正常吗');
      } else {
        const body = await readJsonBody(req, 2 * 1024 * 1024);
        if (body.audio_b64) {
          const decoded = Buffer.from(String(body.audio_b64), 'base64');
          wavInfo = inspectWavBuffer(decoded);
        }
        transcript = String(body.text || '我现在心率和步数正常吗').trim();
      }

      const context = {
        latest: db.getLatestTelemetry(),
        sport: db.getSportAggregations(),
        thresholds: db.getSetting('thresholds'),
        activeAlerts: db.getActiveAlerts()
      };

      const nlu = parseChineseVoiceIntent(transcript, context);
      const replyText = await maybeEnhanceWithExternalLlm(transcript, nlu, context);
      const action = nlu.action || { type: 'none' };

      if (action.type === 'ir_send') {
        await publishMqtt('attributes', { cmd: 'ir_send', target: action.target });
      } else if (action.type === 'set_alarm') {
        const currentAlarms = db.getSetting('alarms') || [];
        const nextId = currentAlarms.reduce((m, a) => Math.max(m, Number(a.id || 0)), 0) + 1;
        const nextAlarms = [
          ...currentAlarms.slice(0, 9),
          { id: nextId, time: action.time, label: action.label, enabled: true }
        ];
        db.setSetting('alarms', nextAlarms);
        await publishMqtt('attributes', { cmd: 'alarms', items: nextAlarms });
        broadcastWs({ event: 'settings', settings: db.getAllSettings() });
      } else if (action.type === 'set_threshold') {
        const cur = db.getSetting('thresholds');
        const next = { ...cur, ...action.patch };
        db.setSetting('thresholds', next);
        await publishMqtt('attributes', { cmd: 'config', ...next });
        broadcastWs({ event: 'settings', settings: db.getAllSettings() });
      } else if (action.type === 'command') {
        await publishMqtt('attributes', { cmd: action.cmd });
      } else if (action.type === 'ack_alert') {
        await acknowledgeWorkflow(action.ackBy || 'AI语音助手');
      }

      const audioSuffix = wavInfo ? ` (麦克风 ${wavInfo.durationMs}ms · 峰值 ${wavInfo.peak})` : '';
      pushLog({
        category: 'voice',
        direction: 'loop',
        summary: `[AI语音协同] 问：「${transcript}」${audioSuffix} → 答：${replyText}`
      });

      const audioWavB64 = synthesizeChimeWavBase64(nlu.toneKind || 'ok');
      sendJson(res, 200, {
        ok: true,
        intent: nlu.intent,
        transcript,
        reply: replyText,
        action,
        wavInfo,
        audio_wav_b64: audioWavB64
      });
      return;
    }

    if (req.method === 'GET' && pathname === '/api/ai/health-report') {
      const report = generateAiHealthReport(db);
      sendJson(res, 200, report);
      return;
    }

    if (req.method === 'POST' && pathname === '/api/sim') {
      if (!simulator) {
        sendJson(res, 400, { ok: false, error: '当前服务未开启内置仿真器（请使用 --with-sim 启动）' });
        return;
      }
      const body = await readJsonBody(req);
      let simState;
      if (body.action === 'scenario') {
        simState = simulator.setScenario(String(body.mode || 'normal'));
      } else if (body.action === 'toggle') {
        const nextPaused = body.paused === undefined ? !simulator.getState().paused : Boolean(body.paused);
        simState = simulator.setPaused(nextPaused);
      } else {
        sendJson(res, 400, { ok: false, error: '不支持的仿真操作 action' });
        return;
      }
      broadcastWs({ event: 'sim', sim: simState });
      sendJson(res, 200, { ok: true, sim: simState });
      return;
    }

    sendJson(res, 404, { ok: false, error: 'API route not found' });
  }

  function handleStaticRequest(res, pathname) {
    const relativePath = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
    const resolved = path.resolve(publicDir, relativePath);
    if (resolved !== publicDir && !resolved.startsWith(publicDir + path.sep)) {
      res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Forbidden');
      return;
    }

    fs.readFile(resolved, (err, content) => {
      if (err) {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Not Found');
        return;
      }
      const ext = path.extname(resolved).toLowerCase();
      res.writeHead(200, {
        'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
        'Cache-Control': 'no-store'
      });
      res.end(content);
    });
  }

  async function handleHttpRequest(req, res) {
    try {
      const reqUrl = new URL(req.url || '/', 'http://localhost');
      const pathname = decodeURIComponent(reqUrl.pathname);

      if (pathname.startsWith('/api/')) {
        if (req.method === 'OPTIONS') {
          res.writeHead(204, {
            'Access-Control-Allow-Origin': '*',
            'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
            'Access-Control-Allow-Headers': 'Content-Type'
          });
          res.end();
          return;
        }
        await handleApiRoute(req, res, pathname, reqUrl.searchParams);
        return;
      }

      if (req.method === 'GET' || req.method === 'HEAD') {
        handleStaticRequest(res, pathname);
        return;
      }

      sendJson(res, 405, { ok: false, error: 'Method Not Allowed' });
    } catch (err) {
      const status = err.statusCode || 500;
      sendJson(res, status, { ok: false, error: err.message || 'Internal Server Error' });
    }
  }

  async function start() {
    if (started) return getAddresses();

    await new Promise((resolve, reject) => {
      mqttServer.once('error', reject);
      mqttServer.listen(mqttPort, '0.0.0.0', () => {
        mqttServer.removeListener('error', reject);
        activeMqttPort = mqttServer.address().port;
        resolve();
      });
    });

    await new Promise((resolve, reject) => {
      httpServer.once('error', reject);
      httpServer.listen(httpPort, '0.0.0.0', () => {
        httpServer.removeListener('error', reject);
        activeHttpPort = httpServer.address().port;
        resolve();
      });
    });

    started = true;
    pushLog({
      category: 'system',
      direction: 'info',
      summary: `自研多端协同后端已启动 (HTTP :${activeHttpPort} / MQTT :${activeMqttPort})`
    });

    if (enableSim) {
      simulator = createSimulator({
        mqttUrl: `mqtt://127.0.0.1:${activeMqttPort}`,
        getThresholds: () => db.getSetting('thresholds'),
        onLog: (entry) => pushLog(entry)
      });
      await simulator.start();
    }

    return getAddresses();
  }

  function getAddresses() {
    return {
      httpPort: activeHttpPort,
      mqttPort: activeMqttPort,
      lanIps: getLanIPv4Addresses()
    };
  }

  async function stop() {
    if (simulator) {
      await simulator.stop();
      simulator = null;
    }

    for (const wsClient of wss.clients) {
      wsClient.terminate();
    }
    await new Promise((resolve) => wss.close(() => resolve()));

    if (httpServer.listening) {
      await new Promise((resolve) => httpServer.close(() => resolve()));
    }
    if (mqttServer.listening) {
      await new Promise((resolve) => mqttServer.close(() => resolve()));
    }

    await new Promise((resolve) => broker.close(() => resolve()));
    db.close();
    started = false;
  }

  return {
    start,
    stop,
    getAddresses,
    db,
    broker,
    publishMqtt
  };
}

module.exports = {
  createIotPlatform,
  getLanIPv4Addresses
};
