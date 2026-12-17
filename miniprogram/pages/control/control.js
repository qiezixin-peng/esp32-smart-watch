// pages/control/control.js - 双向协同控制中心（阈值同步/多端闹钟/红外遥控/语音指令/BLE校时）
const api = require('../../utils/api')
const ble = require('../../utils/ble')

Page({
  data: {
    serverUrl: api.getServerUrl(),
    connMode: api.getConnMode(),
    bleConnected: false,
    bleConnecting: false,
    hrHigh: 150,
    hrLow: 40,
    spo2Low: 90,
    fallDetect: true,
    alarms: [],
    newAlarmTime: '07:30',
    newAlarmLabel: '吃药提醒',
    notifyText: '',
    voiceText: '',
    aiReply: '',
    statusTip: ''
  },

  onShow() {
    const b = ble.getBleStatus()
    this.setData({
      serverUrl: api.getServerUrl(),
      connMode: api.getConnMode(),
      bleConnected: b.connected,
      bleConnecting: b.connecting
    })
    this.loadSettings()
  },

  async loadSettings() {
    try {
      const ov = await api.fetchOverview()
      const t = (ov.settings && ov.settings.thresholds) || {}
      const alarms = (ov.settings && ov.settings.alarms) || []
      this.setData({
        hrHigh: t.hr_high || 150,
        hrLow: t.hr_low || 40,
        spo2Low: t.spo2_low || 90,
        fallDetect: t.fall_detect !== false,
        alarms
      })
    } catch (e) {
      this.setData({ statusTip: '未连自研后端，可使用蓝牙直连模式或检查服务器地址' })
    }
  },

  onServerUrlInput(e) { this.setData({ serverUrl: e.detail.value }) },
  onSaveServerUrl() {
    const saved = api.setServerUrl(this.data.serverUrl)
    this.setData({ serverUrl: saved, statusTip: `已保存后端地址：${saved}` })
    this.loadSettings()
  },

  async onToggleBleConnect() {
    if (this.data.bleConnected) {
      await ble.disconnectWatch()
      this.setData({ bleConnected: false, statusTip: '已断开与 TWatch-V3 的蓝牙连接' })
      return
    }
    this.setData({ bleConnecting: true, statusTip: '正在扫描 TWatch-V3...' })
    try {
      await ble.connectWatch({
        onStateChange: (s) => this.setData({ bleConnected: s.connected, bleConnecting: s.connecting })
      })
      api.setConnMode('ble')
      this.setData({ bleConnected: true, bleConnecting: false, connMode: 'ble', statusTip: '蓝牙直连成功！可执行校时与离线控制' })
    } catch (err) {
      this.setData({ bleConnecting: false, statusTip: err.message })
    }
  },

  async onBleSyncTime() {
    try {
      await ble.syncTimeViaBle()
      wx.showToast({ title: '手表 RTC 校时成功', icon: 'success' })
    } catch (err) {
      wx.showToast({ title: err.message, icon: 'none' })
    }
  },

  onHrHighChange(e) { this.setData({ hrHigh: Number(e.detail.value) }) },
  onHrLowChange(e) { this.setData({ hrLow: Number(e.detail.value) }) },
  onSpo2LowChange(e) { this.setData({ spo2Low: Number(e.detail.value) }) },
  onFallDetectChange(e) { this.setData({ fallDetect: Boolean(e.detail.value) }) },

  async onSaveThresholds() {
    const payload = {
      hr_high: this.data.hrHigh,
      hr_low: this.data.hrLow,
      spo2_low: this.data.spo2Low,
      fall_detect: this.data.fallDetect
    }
    try {
      if (this.data.bleConnected) {
        await ble.writeWatchCommand({ cmd: 'config', ...payload })
      }
      if (this.data.connMode === 'cloud' || !this.data.bleConnected) {
        await api.saveThresholds(payload)
      }
      wx.showToast({ title: '阈值已下发手表', icon: 'success' })
    } catch (err) {
      wx.showToast({ title: err.message, icon: 'none' })
    }
  },

  onAlarmTimeChange(e) { this.setData({ newAlarmTime: e.detail.value }) },
  onAlarmLabelInput(e) { this.setData({ newAlarmLabel: e.detail.value }) },

  async onAddAlarm() {
    const label = String(this.data.newAlarmLabel || '').trim() || '协同闹钟'
    const nextId = this.data.alarms.reduce((m, a) => Math.max(m, Number(a.id || 0)), 0) + 1
    const next = [...this.data.alarms, { id: nextId, time: this.data.newAlarmTime, label, enabled: true }]
    try {
      const res = await api.saveAlarms(next)
      this.setData({ alarms: res.alarms })
      wx.showToast({ title: '闹钟已同步', icon: 'success' })
    } catch (err) {
      wx.showToast({ title: err.message, icon: 'none' })
    }
  },

  async onToggleAlarm(e) {
    const idx = Number(e.currentTarget.dataset.idx)
    const next = this.data.alarms.map((a, i) => (i === idx ? { ...a, enabled: Boolean(e.detail.value) } : a))
    try {
      const res = await api.saveAlarms(next)
      this.setData({ alarms: res.alarms })
    } catch (err) {
      wx.showToast({ title: err.message, icon: 'none' })
    }
  },

  async onDeleteAlarm(e) {
    const idx = Number(e.currentTarget.dataset.idx)
    const next = this.data.alarms.filter((_, i) => i !== idx)
    try {
      const res = await api.saveAlarms(next)
      this.setData({ alarms: res.alarms })
    } catch (err) {
      wx.showToast({ title: err.message, icon: 'none' })
    }
  },

  onNotifyInput(e) { this.setData({ notifyText: e.detail.value }) },
  async onSendNotify() {
    const txt = String(this.data.notifyText || '').trim()
    if (!txt) return
    try {
      if (this.data.bleConnected && this.data.connMode === 'ble') {
        await ble.writeWatchCommand({ cmd: 'notify', src: '小程序直连', from: '手机端', text: txt })
      } else {
        await api.pushNotify('小程序', '远程监护', txt)
      }
      this.setData({ notifyText: '' })
      wx.showToast({ title: '通知已送达手表', icon: 'success' })
    } catch (err) {
      wx.showToast({ title: err.message, icon: 'none' })
    }
  },

  async onFindWatch() {
    try {
      if (this.data.bleConnected && this.data.connMode === 'ble') {
        await ble.writeWatchCommand({ cmd: 'beep' })
      } else {
        await api.sendCommand('beep')
      }
      wx.showToast({ title: '手表正在响铃震动', icon: 'success' })
    } catch (err) {
      wx.showToast({ title: err.message, icon: 'none' })
    }
  },

  async onIrTap(e) {
    const target = e.currentTarget.dataset.target
    try {
      if (this.data.bleConnected && this.data.connMode === 'ble') {
        await ble.writeWatchCommand({ cmd: 'ir_send', target })
      } else {
        await api.sendCommand('ir_send', target)
      }
      wx.showToast({ title: '已触发手表红外发射', icon: 'success' })
    } catch (err) {
      wx.showToast({ title: err.message, icon: 'none' })
    }
  },

  onVoiceInput(e) { this.setData({ voiceText: e.detail.value }) },
  async onAskVoice() {
    const txt = String(this.data.voiceText || '').trim() || '我现在心率和步数正常吗'
    try {
      const res = await api.askVoice(txt)
      this.setData({ aiReply: res.reply, voiceText: '' })
      this.loadSettings()
    } catch (err) {
      wx.showToast({ title: err.message, icon: 'none' })
    }
  }
})
