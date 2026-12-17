// app.js - 小程序入口（支持 Stage 1 自研后端直连 + 可选微信云开发回退）
App({
  onLaunch() {
    if (wx.cloud && this.globalData.envId && !this.globalData.envId.startsWith('YOUR_')) {
      wx.cloud.init({
        env: this.globalData.envId,
        traceUser: true
      })
    }
  },
  globalData: {
    envId: 'YOUR_CLOUD_ENV_ID'
  }
})
