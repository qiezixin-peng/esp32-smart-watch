#ifndef NETCFG_MODULE_H
#define NETCFG_MODULE_H

#include <Arduino.h>

/* ==========================================================
 * 手机热点网页配网 + 非阻塞 WiFi 保活模块
 * ==========================================================
 * 亮点：
 *   1. 支持打开 AP 热点 "TWatch-Setup" (192.168.4.1) + Captive Portal
 *   2. 手机连上后即可可视化配置 WiFi 账号密码与笔记本/后端 MQTT 地址
 *   3. 所有配置写入 NVS ("netcfg") 断电持久化
 *   4. 主循环 WiFi 重连全程非阻塞，断网不卡触摸
 * ========================================================== */

typedef struct {
    char ssid[36];
    char pass[64];
    char mqttHost[64];
    uint16_t mqttPort;
    char mqttClientId[40];
    char mqttUser[40];
    char mqttPass[40];
} WatchNetConfig;

void netcfg_init(const char* defSsid, const char* defPass,
                 const char* defMqttHost, uint16_t defMqttPort,
                 const char* defClientId, const char* defUser, const char* defPassMqtt);

const WatchNetConfig& netcfg_get();
bool netcfg_hasValidSsid();

void netcfg_startPortal();
void netcfg_stopPortal();
bool netcfg_isPortalActive();

bool netcfg_takeReconnectRequested();
void netcfg_wifiLoop(unsigned long now, bool& wifiOkOut);

#endif
