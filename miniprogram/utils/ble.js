// utils/ble.js - 微信小程序 户外蓝牙 BLE 直连模块（直连 TWatch-V3 Peripheral GATT Server）
const SERVICE_UUID = 'C3D4E5F6-A7B8-9012-CDEF-123456789012'
const STATE_CHAR_UUID = 'D4E5F6A7-B8C9-0123-DEF0-234567890123'
const CMD_CHAR_UUID = 'E5F6A7B8-C9D0-1234-EF01-345678901234'

const state = {
  connected: false,
  connecting: false,
  deviceId: '',
  serviceId: '',
  stateCharId: '',
  cmdCharId: '',
  onTelemetry: null,
  onStateChange: null
}

function strToUtf8ArrayBuffer(str) {
  const bytes = []
  for (let i = 0; i < str.length; i++) {
    const code = str.charCodeAt(i)
    if (code < 0x80) {
      bytes.push(code)
    } else if (code < 0x800) {
      bytes.push(0xc0 | (code >> 6), 0x80 | (code & 0x3f))
    } else {
      bytes.push(0xe0 | (code >> 12), 0x80 | ((code >> 6) & 0x3f), 0x80 | (code & 0x3f))
    }
  }
  return new Uint8Array(bytes).buffer
}

function arrayBufferToStr(buf) {
  const arr = new Uint8Array(buf)
  let out = ''
  let i = 0
  while (i < arr.length) {
    const c = arr[i++]
    if (c < 128) {
      out += String.fromCharCode(c)
    } else if (c > 191 && c < 224 && i < arr.length) {
      const c2 = arr[i++]
      out += String.fromCharCode(((c & 31) << 6) | (c2 & 63))
    } else if (i + 1 < arr.length) {
      const c2 = arr[i++]
      const c3 = arr[i++]
      out += String.fromCharCode(((c & 15) << 12) | ((c2 & 63) << 6) | (c3 & 63))
    }
  }
  return out
}

function emitState() {
  if (typeof state.onStateChange === 'function') {
    state.onStateChange({
      connected: state.connected,
      connecting: state.connecting,
      deviceId: state.deviceId
    })
  }
}

function normalizeBleTelemetry(rawObj) {
  return {
    ts: Date.now(),
    bpm: rawObj.bpm != null ? rawObj.bpm : null,
    spo2: rawObj.spo2 != null ? rawObj.spo2 : null,
    temp: rawObj.temp != null ? rawObj.temp : null,
    hum: rawObj.hum != null ? rawObj.hum : null,
    press: rawObj.press != null ? rawObj.press : null,
    uv: rawObj.uv != null ? rawObj.uv : null,
    steps: rawObj.steps != null ? rawObj.steps : 0,
    dist: rawObj.dist != null ? rawObj.dist : 0,
    cal: rawObj.cal != null ? rawObj.cal : 0,
    watch_bat: rawObj.wbat != null ? rawObj.wbat : null,
    c3_bat: rawObj.cbat != null ? rawObj.cbat : null,
    offline_pending: rawObj.q != null ? rawObj.q : 0,
    alarm: rawObj.alarm ? 1 : 0,
    fall_alarm: rawObj.fall || 0,
    source: 'ble-direct'
  }
}

function wxPromise(fn, opts = {}) {
  return new Promise((resolve, reject) => {
    fn({
      ...opts,
      success: resolve,
      fail: (err) => reject(new Error((err && err.errMsg) || 'BLE error'))
    })
  })
}

async function connectWatch({ onTelemetry, onStateChange } = {}) {
  if (onTelemetry) state.onTelemetry = onTelemetry
  if (onStateChange) state.onStateChange = onStateChange
  if (state.connected) return { deviceId: state.deviceId }

  state.connecting = true
  emitState()

  try {
    await wxPromise(wx.openBluetoothAdapter)
    wx.onBLEConnectionStateChange((res) => {
      if (res.deviceId === state.deviceId && !res.connected) {
        state.connected = false
        emitState()
      }
    })

    const foundDevice = await new Promise((resolve, reject) => {
      let done = false
      const timer = setTimeout(() => {
        if (!done) {
          done = true
          wx.stopBluetoothDevicesDiscovery({})
          reject(new Error('未扫描到 TWatch-V3，请确认手表已开机'))
        }
      }, 9000)

      wx.onBluetoothDeviceFound((res) => {
        if (done) return
        const hit = (res.devices || []).find((d) => {
          const name = String(d.name || d.localName || '')
          return name.includes('TWatch-V3')
        })
        if (hit) {
          done = true
          clearTimeout(timer)
          wx.stopBluetoothDevicesDiscovery({})
          resolve(hit)
        }
      })

      wx.startBluetoothDevicesDiscovery({
        allowDuplicatesKey: false,
        fail: (err) => {
          if (!done) {
            done = true
            clearTimeout(timer)
            reject(new Error((err && err.errMsg) || '蓝牙扫描启动失败'))
          }
        }
      })
    })

    state.deviceId = foundDevice.deviceId
    await wxPromise(wx.createBLEConnection, { deviceId: state.deviceId })
    try { await wxPromise(wx.setBLEMTU, { deviceId: state.deviceId, mtu: 247 }) } catch (e) { /* iOS 忽略 */ }

    const svcRes = await wxPromise(wx.getBLEDeviceServices, { deviceId: state.deviceId })
    const svc = (svcRes.services || []).find((s) => s.uuid.toUpperCase() === SERVICE_UUID)
    if (!svc) throw new Error('手表未开启 BLE 直连服务')
    state.serviceId = svc.uuid

    const chRes = await wxPromise(wx.getBLEDeviceCharacteristics, {
      deviceId: state.deviceId,
      serviceId: state.serviceId
    })
    for (const c of chRes.characteristics || []) {
      const up = c.uuid.toUpperCase()
      if (up === STATE_CHAR_UUID) state.stateCharId = c.uuid
      if (up === CMD_CHAR_UUID) state.cmdCharId = c.uuid
    }
    if (!state.stateCharId || !state.cmdCharId) {
      throw new Error('未找到直连读写特征值')
    }

    wx.onBLECharacteristicValueChange((res) => {
      if (res.characteristicId.toUpperCase() !== STATE_CHAR_UUID) return
      try {
        const text = arrayBufferToStr(res.value)
        const parsed = normalizeBleTelemetry(JSON.parse(text))
        if (typeof state.onTelemetry === 'function') state.onTelemetry(parsed)
      } catch (e) {
        console.error('BLE telemetry parse err:', e)
      }
    })

    await wxPromise(wx.notifyBLECharacteristicValueChange, {
      deviceId: state.deviceId,
      serviceId: state.serviceId,
      characteristicId: state.stateCharId,
      state: true
    })

    try {
      await wxPromise(wx.readBLECharacteristicValue, {
        deviceId: state.deviceId,
        serviceId: state.serviceId,
        characteristicId: state.stateCharId
      })
    } catch (e) { /* 等待 Notify 即可 */ }

    state.connected = true
    state.connecting = false
    emitState()
    return { deviceId: state.deviceId }
  } catch (err) {
    state.connected = false
    state.connecting = false
    emitState()
    throw err
  }
}

async function writeWatchCommand(cmdObj) {
  if (!state.connected || !state.deviceId || !state.cmdCharId) {
    throw new Error('蓝牙尚未连接 TWatch-V3')
  }
  const buffer = strToUtf8ArrayBuffer(JSON.stringify(cmdObj))
  await wxPromise(wx.writeBLECharacteristicValue, {
    deviceId: state.deviceId,
    serviceId: state.serviceId,
    characteristicId: state.cmdCharId,
    value: buffer
  })
  return true
}

function syncTimeViaBle() {
  return writeWatchCommand({
    cmd: 'sync_time',
    ts: Math.floor(Date.now() / 1000)
  })
}

async function disconnectWatch() {
  if (state.deviceId) {
    try { await wxPromise(wx.closeBLEConnection, { deviceId: state.deviceId }) } catch (e) { /* ignore */ }
  }
  state.connected = false
  state.connecting = false
  emitState()
}

function getBleStatus() {
  return {
    connected: state.connected,
    connecting: state.connecting,
    deviceId: state.deviceId
  }
}

module.exports = {
  SERVICE_UUID,
  STATE_CHAR_UUID,
  CMD_CHAR_UUID,
  connectWatch,
  writeWatchCommand,
  syncTimeViaBle,
  disconnectWatch,
  getBleStatus,
  normalizeBleTelemetry
}
