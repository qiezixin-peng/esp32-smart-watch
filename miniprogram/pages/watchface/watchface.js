// pages/watchface/watchface.js - 表盘背景 2.0：防撞色实时预览 + 直连自研后端 Base64 MQTT 下发
const { formatTime } = require('../../utils/util')
const api = require('../../utils/api')

Page({
  data: {
    preview: '',
    ready: false,
    sending: false,
    previewOverlay: true,
    status: '',
    statusType: '',
    lastAt: ''
  },

  onToggleOverlay() {
    this.setData({ previewOverlay: !this.data.previewOverlay })
  },

  onChooseImage() {
    wx.chooseMedia({
      count: 1,
      mediaType: ['image'],
      sourceType: ['album', 'camera'],
      sizeType: ['compressed'],
      success: (res) => {
        const src = res.tempFiles[0].tempFilePath
        this.setData({ preview: src, ready: false, status: '', statusType: '' })
        this.compress(src)
      },
      fail: () => {}
    })
  },

  compress(src) {
    wx.getImageInfo({
      src,
      success: (info) => {
        const side = Math.min(info.width, info.height)
        const sx = Math.floor((info.width - side) / 2)
        const sy = Math.floor((info.height - side) / 2)
        const ctx = wx.createCanvasContext('wallpaperCanvas', this)
        ctx.drawImage(src, sx, sy, side, side, 0, 0, 240, 240)
        ctx.draw(false, () => {
          wx.canvasToTempFilePath({
            canvasId: 'wallpaperCanvas',
            fileType: 'jpg',
            quality: 0.72,
            destWidth: 240,
            destHeight: 240,
            success: (r) => this.setData({ preview: r.tempFilePath, ready: true }),
            fail: () => this.setData({ ready: true })
          }, this)
        })
      },
      fail: () => this.setData({ ready: true })
    })
  },

  async onUpload() {
    const { preview, ready, sending } = this.data
    if (!preview || !ready || sending) return

    this.setData({ sending: true, status: '正在编码并推送至手表...', statusType: '' })
    try {
      const fsMgr = wx.getFileSystemManager()
      const b64 = fsMgr.readFileSync(preview, 'base64')
      await api.pushWallpaperBase64(b64)
      this.setData({
        status: '壁纸已通过自研平台直达手表（约 5 秒内生效并入 3 槽队列）',
        statusType: 'ok',
        lastAt: formatTime(Date.now())
      })
    } catch (directErr) {
      if (api.hasValidCloudEnv()) {
        try {
          const cloudPath = `wallpaper/${Date.now()}-${Math.floor(Math.random() * 1000)}.jpg`
          const up = await wx.cloud.uploadFile({ cloudPath, filePath: preview })
          const call = await wx.cloud.callFunction({ name: 'sendWallpaper', data: { fileID: up.fileID } })
          const r = call.result || {}
          if (r.ok) {
            this.setData({
              status: '已通过云函数回退链路下发到手表',
              statusType: 'ok',
              lastAt: formatTime(Date.now())
            })
            return
          }
        } catch (cloudErr) {
          this.setData({
            status: '下发失败：' + (cloudErr.errMsg || cloudErr.message || directErr.message),
            statusType: 'err'
          })
          return
        }
      }
      this.setData({
        status: '下发失败：' + directErr.message,
        statusType: 'err'
      })
    } finally {
      this.setData({ sending: false })
    }
  }
})
