// pages/index/index.js - 首页 2.0：WiFi云端 + 户外BLE直连双模 + AI健康日报 + 一键闭环接警
const { formatTime } = require('../../utils/util')
const api = require('../../utils/api')
const ble = require('../../utils/ble')

Page({
  data: {
    loading: true,
    noData: false,
    connMode: api.getConnMode(),
    dataSourceLabel: '自研协同平台',
    bleConnected: false,
    latest: null,
    summary: {},
    stepsToday: 0,
    watchBat: '--',
    c3Bat: '--',
    topo: {
      c3Online: false,
      watchOnline: false,
      stationOnline: false
    },
    alarm: false,
    fallAlarm: false,
    alarmDetail: '',
    aiReport: null
  },

  onShow() {
    const b = ble.getBleStatus()
    this.setData({
      connMode: api.getConnMode(),
      bleConnected: b.connected
    })
    this.loadDashboard()
    this.startAutoRefresh()
  },

  onHide() { this.stopAutoRefresh() },
  onUnload() { this.stopAutoRefresh() },

  startAutoRefresh() {
    this.stopAutoRefresh()
    this.timer = setInterval(() => {
      if (this.data.connMode === 'cloud') {
        this.loadDashboard(true)
      }
    }, 5000)
  },

  stopAutoRefresh() {
    if (this.timer) { clearInterval(this.timer); this.timer = null }
  },

  async onSwitchMode(e) {
    const mode = e.currentTarget.dataset.mode
    api.setConnMode(mode)
    this.setData({ connMode: mode })
    if (mode === 'ble') {
      await this.connectBleDirect()
    } else {
      await this.loadDashboard(false)
    }
  },

  async connectBleDirect() {
    this.setData({ loading: true, dataSourceLabel: 'BLE直连搜索中...' })
    try {
      await ble.connectWatch({
        onTelemetry: (pkt) => this.applyRecord(pkt, 'BLE 5.0 户外直连'),
        onStateChange: (s) => this.setData({ bleConnected: s.connected })
      })
      this.setData({
        loading: false,
        bleConnected: true,
        dataSourceLabel: 'TWatch-V3 蓝牙直连中'
      })
    } catch (err) {
      wx.showToast({ title: err.message, icon: 'none' })
      this.setData({ loading: false, dataSourceLabel: '蓝牙未连接' })
    }
  },

  applyRecord(r, sourceLabel, extra = {}) {
    if (!r) return
    const fallOn = Number(r.fall_alarm || 0) >= 1
    const vitalAlarm = (r.bpm != null && (r.bpm > 150 || (r.bpm < 40 && r.bpm > 0))) ||
                       (r.spo2 != null && r.spo2 < 90 && r.spo2 > 0) ||
                       (Number(r.alarm || 0) === 1)
    const alarmActive = fallOn || vitalAlarm || Boolean(extra.hasActiveAlert)
    const alarmDetail = extra.alertDetail ||
      (fallOn
        ? `检测到疑似跌倒 SOS（心率 ${r.bpm ?? '--'} bpm）`
        : `当前心率 ${r.bpm ?? '--'} 次/分 · 血氧 ${r.spo2 ?? '--'}%`)

    this.setData({
      loading: false,
      noData: false,
      latest: r,
      dataSourceLabel: sourceLabel,
      stepsToday: r.steps != null ? r.steps : (extra.stepsToday || 0),
      watchBat: r.watch_bat != null ? `${r.watch_bat}%` : '--',
      c3Bat: r.c3_bat != null ? `${r.c3_bat}%` : '--',
      alarm: alarmActive,
      fallAlarm: fallOn,
      alarmDetail,
      summary: {
        time: formatTime(r.ts || Date.now()),
        temp: r.temp != null ? Number(r.temp).toFixed(1) : '--',
        hum: r.hum != null ? Math.round(r.hum) : '--',
        press: r.press != null ? Number(r.press).toFixed(0) : '--',
        bpm: r.bpm != null ? Math.round(r.bpm) : '--',
        spo2: r.spo2 != null ? Math.round(r.spo2) : '--',
        uv: r.uv != null ? Number(r.uv).toFixed(1) : '--'
      }
    })
  },

  async loadDashboard(silent = false) {
    if (this.data.connMode === 'ble' && this.data.bleConnected) {
      return
    }
    if (!silent) this.setData({ loading: true, noData: false })

    try {
      const [ov, report] = await Promise.all([
        api.fetchOverview(),
        api.fetchAiReport().catch(() => null)
      ])
      const topo = ov.topology || {}
      const activeAlerts = ov.activeAlerts || []
      this.setData({
        topo: {
          c3Online: Boolean(topo.c3Band && topo.c3Band.online),
          watchOnline: Boolean(topo.tWatch && topo.tWatch.online),
          stationOnline: Boolean(topo.desktopStation && topo.desktopStation.online)
        },
        aiReport: report
      })

      if (ov.latest) {
        this.applyRecord(ov.latest, '自研协同平台 (实时)', {
          stepsToday: ov.sport && ov.sport.todaySummary ? ov.sport.todaySummary.steps : ov.latest.steps,
          hasActiveAlert: activeAlerts.length > 0,
          alertDetail: activeAlerts[0] ? activeAlerts[0].detail : ''
        })
      } else {
        this.setData({ loading: false, noData: true, dataSourceLabel: '自研平台在线(等待设备)' })
      }
      return
    } catch (e) {
      // 自研后端不可达时，仅在配置了有效云环境 ID 时尝试 wx.cloud 回退
      if (api.hasValidCloudEnv()) {
        try {
          await wx.cloud.callFunction({ name: 'collectSensorData' }).catch(() => {})
          const db = wx.cloud.database()
          const res = await db.collection('health_records').orderBy('ts', 'desc').limit(1).get()
          if (res.data && res.data.length > 0) {
            this.applyRecord(res.data[0], '微信云开发回退')
            return
          }
        } catch (cloudErr) {
          console.error('云开发回退失败', cloudErr)
        }
      }
      if (!silent) {
        this.setData({ loading: false, noData: true, dataSourceLabel: '离线 · 点“双向协同”配IP或切蓝牙' })
      }
    }
  },

  async onAckAlert() {
    try {
      if (this.data.connMode === 'ble' && this.data.bleConnected) {
        await ble.writeWatchCommand({ cmd: 'ack_alert' })
      } else {
        await api.ackAlert('微信小程序')
      }
      this.setData({ alarm: false, fallAlarm: false })
      wx.showToast({ title: '已接警并同步消音', icon: 'success' })
    } catch (err) {
      wx.showToast({ title: err.message, icon: 'none' })
    }
  },

  async onRefreshAiReport() {
    try {
      const report = await api.fetchAiReport()
      this.setData({ aiReport: report })
      wx.showToast({ title: 'AI 日报已更新', icon: 'success' })
    } catch (err) {
      wx.showToast({ title: err.message, icon: 'none' })
    }
  },

  goHealth() { wx.navigateTo({ url: '/pages/health/health' }) },
  goSport() { wx.navigateTo({ url: '/pages/sport/sport' }) },
  goControl() { wx.navigateTo({ url: '/pages/control/control' }) },
  goWatchface() { wx.navigateTo({ url: '/pages/watchface/watchface' }) }
})
