// utils/api.js - 自研协同平台 API 客户端（直连 Stage 1 iot-server，支持局域网 / 公网任意部署）
const STORAGE_URL_KEY = 'iot_server_url'
const STORAGE_MODE_KEY = 'watch_conn_mode'
const DEFAULT_SERVER_URL = 'http://127.0.0.1:3000'

function getServerUrl() {
  try {
    const val = wx.getStorageSync(STORAGE_URL_KEY)
    return (val && String(val).trim()) ? String(val).trim().replace(/\/+$/, '') : DEFAULT_SERVER_URL
  } catch (e) {
    return DEFAULT_SERVER_URL
  }
}

function setServerUrl(url) {
  const normalized = String(url || DEFAULT_SERVER_URL).trim().replace(/\/+$/, '')
  wx.setStorageSync(STORAGE_URL_KEY, normalized || DEFAULT_SERVER_URL)
  return normalized || DEFAULT_SERVER_URL
}

function getConnMode() {
  try {
    const mode = wx.getStorageSync(STORAGE_MODE_KEY)
    return mode === 'ble' ? 'ble' : 'cloud'
  } catch (e) {
    return 'cloud'
  }
}

function setConnMode(mode) {
  const next = mode === 'ble' ? 'ble' : 'cloud'
  wx.setStorageSync(STORAGE_MODE_KEY, next)
  return next
}

function request(path, method = 'GET', data = null, timeout = 3500) {
  const base = getServerUrl()
  return new Promise((resolve, reject) => {
    wx.request({
      url: `${base}${path}`,
      method,
      data: data || undefined,
      timeout,
      header: { 'Content-Type': 'application/json' },
      success: (res) => {
        if (res.statusCode >= 200 && res.statusCode < 300) {
          resolve(res.data)
        } else {
          const msg = (res.data && res.data.error) ? res.data.error : `HTTP ${res.statusCode}`
          reject(new Error(msg))
        }
      },
      fail: (err) => {
        reject(new Error((err && err.errMsg) || '无法连接协同后端'))
      }
    })
  })
}

function fetchOverview() {
  return request('/api/overview', 'GET')
}

function fetchHistory(hours = 24, limit = 120) {
  return request(`/api/history?hours=${hours}&limit=${limit}`, 'GET')
}

function fetchAiReport() {
  return request('/api/ai/health-report', 'GET')
}

function ackAlert(ackBy = '微信小程序端') {
  return request('/api/alerts/ack', 'POST', { ackBy })
}

function saveThresholds(thresholds) {
  return request('/api/thresholds', 'POST', thresholds)
}

function saveAlarms(alarms) {
  return request('/api/alarms', 'POST', { alarms })
}

function pushNotify(src, from, text) {
  return request('/api/notify', 'POST', { src, from, text })
}

function sendCommand(cmd, target) {
  const payload = { cmd }
  if (target !== undefined) payload.target = target
  return request('/api/command', 'POST', payload)
}

function askVoice(text) {
  return request('/api/voice/ask', 'POST', { text }, 6000)
}

function pushWallpaperBase64(b64) {
  return request('/api/wallpaper', 'POST', { b64 }, 8000)
}

function hasValidCloudEnv() {
  try {
    const app = getApp()
    const envId = app && app.globalData && app.globalData.envId
    return Boolean(envId && !String(envId).startsWith('YOUR_'))
  } catch (e) {
    return false
  }
}

module.exports = {
  DEFAULT_SERVER_URL,
  getServerUrl,
  setServerUrl,
  getConnMode,
  setConnMode,
  fetchOverview,
  fetchHistory,
  fetchAiReport,
  ackAlert,
  saveThresholds,
  saveAlarms,
  pushNotify,
  sendCommand,
  askVoice,
  pushWallpaperBase64,
  hasValidCloudEnv
}
