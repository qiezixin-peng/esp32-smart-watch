const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const DEFAULT_THRESHOLDS = {
  hr_high: 150,
  hr_low: 40,
  spo2_low: 90,
  fall_detect: true
};

const DEFAULT_ALARMS = [
  { id: 1, time: '07:30', label: '晨起体征测量', enabled: true },
  { id: 2, time: '20:00', label: '晚间运动提醒', enabled: true }
];

function formatLocalDate(ts) {
  const d = new Date(ts);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function createWearableDb(dbPath = path.join(__dirname, '..', 'data', 'wearable.db')) {
  if (dbPath !== ':memory:') {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  }

  const db = new DatabaseSync(dbPath);
  if (dbPath !== ':memory:') {
    db.exec('PRAGMA journal_mode = WAL;');
  }

  db.exec(`
    CREATE TABLE IF NOT EXISTS telemetry_records (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ts INTEGER NOT NULL,
      temp REAL,
      hum REAL,
      press REAL,
      bpm REAL,
      spo2 REAL,
      uv REAL,
      alarm INTEGER DEFAULT 0,
      fall_alarm INTEGER DEFAULT 0,
      rssi INTEGER,
      uptime INTEGER,
      steps INTEGER DEFAULT 0,
      dist REAL DEFAULT 0,
      cal REAL DEFAULT 0,
      watch_bat INTEGER,
      c3_bat INTEGER,
      ble_ok INTEGER DEFAULT 1,
      source TEXT DEFAULT 'watch',
      raw_json TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_telemetry_ts ON telemetry_records(ts);

    CREATE TABLE IF NOT EXISTS alert_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ts INTEGER NOT NULL,
      type TEXT NOT NULL,
      severity TEXT NOT NULL,
      bpm REAL,
      spo2 REAL,
      detail TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'active',
      ack_by TEXT,
      ack_ts INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_alerts_ts ON alert_events(ts);

    CREATE TABLE IF NOT EXISTS device_settings (
      key TEXT PRIMARY KEY,
      value_json TEXT NOT NULL,
      updated_at INTEGER NOT NULL
    );
  `);

  const stmtGetSetting = db.prepare('SELECT value_json, updated_at FROM device_settings WHERE key = ?');
  const stmtUpsertSetting = db.prepare(`
    INSERT INTO device_settings (key, value_json, updated_at)
    VALUES (?, ?, ?)
    ON CONFLICT(key) DO UPDATE SET
      value_json = excluded.value_json,
      updated_at = excluded.updated_at
  `);

  function ensureDefaultSetting(key, defaultValue) {
    const existing = stmtGetSetting.get(key);
    if (!existing) {
      stmtUpsertSetting.run(key, JSON.stringify(defaultValue), Date.now());
    }
  }

  ensureDefaultSetting('thresholds', DEFAULT_THRESHOLDS);
  ensureDefaultSetting('alarms', DEFAULT_ALARMS);

  const stmtInsertTelemetry = db.prepare(`
    INSERT INTO telemetry_records (
      ts, temp, hum, press, bpm, spo2, uv, alarm, fall_alarm,
      rssi, uptime, steps, dist, cal, watch_bat, c3_bat, ble_ok, source, raw_json
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  const stmtLatestTelemetry = db.prepare(`
    SELECT * FROM telemetry_records ORDER BY ts DESC, id DESC LIMIT 1
  `);

  const stmtHistory = db.prepare(`
    SELECT id, ts, temp, hum, press, bpm, spo2, uv, alarm, fall_alarm,
           rssi, uptime, steps, dist, cal, watch_bat, c3_bat, ble_ok, source
    FROM telemetry_records
    WHERE ts >= ?
    ORDER BY ts DESC, id DESC
    LIMIT ?
  `);

  const stmtSportWindow = db.prepare(`
    SELECT ts, steps, dist, cal
    FROM telemetry_records
    WHERE ts >= ? AND steps IS NOT NULL
    ORDER BY ts ASC, id ASC
  `);

  const stmtInsertAlert = db.prepare(`
    INSERT INTO alert_events (ts, type, severity, bpm, spo2, detail, status)
    VALUES (?, ?, ?, ?, ?, ?, 'active')
  `);

  const stmtGetAlertById = db.prepare('SELECT * FROM alert_events WHERE id = ?');
  const stmtActiveAlerts = db.prepare(`
    SELECT * FROM alert_events WHERE status = 'active' ORDER BY ts DESC, id DESC
  `);
  const stmtRecentAlerts = db.prepare(`
    SELECT * FROM alert_events ORDER BY ts DESC, id DESC LIMIT ?
  `);
  const stmtAckActiveAlerts = db.prepare(`
    UPDATE alert_events
    SET status = 'acknowledged', ack_by = ?, ack_ts = ?
    WHERE status = 'active'
  `);
  const stmtRecoverVitalAlerts = db.prepare(`
    UPDATE alert_events
    SET status = 'recovered', ack_by = 'auto-recovered', ack_ts = ?
    WHERE status = 'active' AND type IN ('hr_high', 'hr_low', 'spo2_low', 'vital_alarm')
  `);

  function toNumOrNull(val) {
    if (val === undefined || val === null || val === '') return null;
    const n = Number(val);
    return Number.isFinite(n) ? n : null;
  }

  function insertTelemetry(data) {
    let ts = toNumOrNull(data.ts);
    if (ts === null) {
      const tsSec = toNumOrNull(data.ts_sec);
      ts = (tsSec !== null && tsSec > 1700000000) ? Math.round(tsSec * 1000) : Date.now();
    }
    const row = {
      ts,
      temp: toNumOrNull(data.temp),
      hum: toNumOrNull(data.hum),
      press: toNumOrNull(data.press),
      bpm: toNumOrNull(data.bpm),
      spo2: toNumOrNull(data.spo2),
      uv: toNumOrNull(data.uv),
      alarm: Number(data.alarm || 0) ? 1 : 0,
      fall_alarm: Math.max(0, Math.trunc(Number(data.fall_alarm || 0) || 0)),
      rssi: toNumOrNull(data.rssi),
      uptime: toNumOrNull(data.uptime),
      steps: Math.max(0, Math.trunc(Number(data.steps || 0) || 0)),
      dist: toNumOrNull(data.dist) ?? 0,
      cal: toNumOrNull(data.cal) ?? 0,
      watch_bat: toNumOrNull(data.watch_bat),
      c3_bat: toNumOrNull(data.c3_bat),
      ble_ok: data.ble_ok === undefined ? 1 : (Number(data.ble_ok) ? 1 : 0),
      source: String(data.source || 'watch'),
      raw_json: typeof data.raw_json === 'string' ? data.raw_json : JSON.stringify(data)
    };

    const res = stmtInsertTelemetry.run(
      row.ts, row.temp, row.hum, row.press, row.bpm, row.spo2, row.uv,
      row.alarm, row.fall_alarm, row.rssi, row.uptime, row.steps, row.dist,
      row.cal, row.watch_bat, row.c3_bat, row.ble_ok, row.source, row.raw_json
    );

    return { id: Number(res.lastInsertRowid), ...row };
  }

  function getLatestTelemetry() {
    return stmtLatestTelemetry.get() || null;
  }

  function getTelemetryHistory({ hours = 24, limit = 200 } = {}) {
    const safeHours = Math.max(1, Math.min(168, Number(hours) || 24));
    const safeLimit = Math.max(1, Math.min(2000, Number(limit) || 200));
    const since = Date.now() - safeHours * 3600 * 1000;
    return stmtHistory.all(since, safeLimit).reverse();
  }

  function getSportAggregations(nowMs = Date.now()) {
    const todayDate = new Date(nowMs);
    todayDate.setHours(0, 0, 0, 0);
    const startSevenDays = new Date(todayDate);
    startSevenDays.setDate(startSevenDays.getDate() - 6);

    const rows = stmtSportWindow.all(startSevenDays.getTime());
    const todayStr = formatLocalDate(nowMs);
    const hourlySteps = new Array(24).fill(0);
    const dailyMap = new Map();

    for (let i = 6; i >= 0; i--) {
      const d = new Date(todayDate);
      d.setDate(d.getDate() - i);
      const dateKey = formatLocalDate(d.getTime());
      dailyMap.set(dateKey, {
        date: dateKey,
        label: dateKey.slice(5),
        steps: 0
      });
    }

    let prevDay = null;
    let prevSteps = null;
    let todayDist = 0;
    let todayCal = 0;

    for (const r of rows) {
      const dateKey = formatLocalDate(r.ts);
      const stepsVal = Math.max(0, Number(r.steps || 0));
      let delta = 0;

      if (prevDay !== dateKey || prevSteps === null) {
        delta = stepsVal;
      } else if (stepsVal >= prevSteps) {
        delta = stepsVal - prevSteps;
      } else {
        // 设备日内重启导致步数归零再涨
        delta = stepsVal;
      }

      prevDay = dateKey;
      prevSteps = stepsVal;

      if (dailyMap.has(dateKey)) {
        dailyMap.get(dateKey).steps += delta;
      }
      if (dateKey === todayStr) {
        const hour = new Date(r.ts).getHours();
        hourlySteps[hour] += delta;
        todayDist = Number(r.dist ?? 0);
        todayCal = Number(r.cal ?? 0);
      }
    }

    const todaySteps = dailyMap.get(todayStr)?.steps || 0;
    return {
      hourlySteps,
      dailySteps: Array.from(dailyMap.values()),
      todaySummary: {
        steps: todaySteps,
        dist: todayDist || Number((todaySteps * 0.7).toFixed(1)),
        cal: todayCal || Number((todaySteps * 0.04).toFixed(1))
      }
    };
  }

  function createAlert({ ts = Date.now(), type, severity, bpm = null, spo2 = null, detail }) {
    const res = stmtInsertAlert.run(ts, type, severity, bpm, spo2, detail);
    return stmtGetAlertById.get(Number(res.lastInsertRowid));
  }

  function getActiveAlerts() {
    return stmtActiveAlerts.all();
  }

  function getRecentAlerts(limit = 30) {
    return stmtRecentAlerts.all(Math.max(1, Math.min(200, Number(limit) || 30)));
  }

  function acknowledgeActiveAlerts(ackBy = 'Web监护大屏', ackTs = Date.now()) {
    const active = stmtActiveAlerts.all();
    if (active.length === 0) return [];
    stmtAckActiveAlerts.run(ackBy, ackTs);
    return active.map((a) => ({
      ...a,
      status: 'acknowledged',
      ack_by: ackBy,
      ack_ts: ackTs
    }));
  }

  function recoverVitalAlerts(ackTs = Date.now()) {
    const res = stmtRecoverVitalAlerts.run(ackTs);
    return Number(res.changes || 0);
  }

  function getSetting(key, fallback = null) {
    const row = stmtGetSetting.get(key);
    if (!row) return fallback;
    try {
      return JSON.parse(row.value_json);
    } catch {
      return fallback;
    }
  }

  function setSetting(key, value) {
    const now = Date.now();
    stmtUpsertSetting.run(key, JSON.stringify(value), now);
    return value;
  }

  function getAllSettings() {
    return {
      thresholds: getSetting('thresholds', DEFAULT_THRESHOLDS),
      alarms: getSetting('alarms', DEFAULT_ALARMS)
    };
  }

  function close() {
    db.close();
  }

  return {
    dbPath,
    insertTelemetry,
    getLatestTelemetry,
    getTelemetryHistory,
    getSportAggregations,
    createAlert,
    getActiveAlerts,
    getRecentAlerts,
    acknowledgeActiveAlerts,
    recoverVitalAlerts,
    getSetting,
    setSetting,
    getAllSettings,
    close
  };
}

module.exports = {
  createWearableDb,
  DEFAULT_THRESHOLDS,
  DEFAULT_ALARMS
};
