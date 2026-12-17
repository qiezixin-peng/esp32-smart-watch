#ifndef STATION_NETCFG_H
#define STATION_NETCFG_H

#include <Arduino.h>
#include <Preferences.h>
#include <WiFi.h>
#include <WebServer.h>
#include <DNSServer.h>

/* ==========================================================
 * ESP32 桌面声光监护基站 — WiFi + 自研后端 MQTT 配网模块
 * 长按基站接警按钮 3 秒即可开启 "Station-Setup" 热点 (192.168.4.1)
 * ========================================================== */

struct StationConfig {
    char     ssid[40];
    char     pass[64];
    char     mqttHost[64];
    uint16_t mqttPort;
};

static StationConfig _staCfg = { "YOUR_WIFI_SSID", "YOUR_WIFI_PASSWORD", "192.168.43.1", 1883 };
static WebServer     _staWeb(80);
static DNSServer     _staDns;
static bool          _staPortalActive = false;
static unsigned long _lastWifiTryMs = 0;

inline bool staIsPlaceholder(const char* s) {
    return !s || !s[0] || strncmp(s, "YOUR_", 5) == 0;
}

inline void stationCfgInit() {
    Preferences prefs;
    if (prefs.begin("stacfg", true)) {
        String s = prefs.getString("ssid", "");
        String p = prefs.getString("pass", "");
        String h = prefs.getString("mhost", "");
        uint16_t pt = prefs.getUShort("mport", 1883);
        if (s.length() > 0) strncpy(_staCfg.ssid, s.c_str(), sizeof(_staCfg.ssid) - 1);
        if (p.length() > 0) strncpy(_staCfg.pass, p.c_str(), sizeof(_staCfg.pass) - 1);
        if (h.length() > 0) strncpy(_staCfg.mqttHost, h.c_str(), sizeof(_staCfg.mqttHost) - 1);
        if (pt > 0) _staCfg.mqttPort = pt;
        prefs.end();
    }
}

inline void stationCfgSave(const char* ssid, const char* pass, const char* host, uint16_t port) {
    strncpy(_staCfg.ssid, ssid, sizeof(_staCfg.ssid) - 1);
    strncpy(_staCfg.pass, pass, sizeof(_staCfg.pass) - 1);
    strncpy(_staCfg.mqttHost, host, sizeof(_staCfg.mqttHost) - 1);
    _staCfg.mqttPort = port ? port : 1883;
    Preferences prefs;
    if (prefs.begin("stacfg", false)) {
        prefs.putString("ssid", _staCfg.ssid);
        prefs.putString("pass", _staCfg.pass);
        prefs.putString("mhost", _staCfg.mqttHost);
        prefs.putUShort("mport", _staCfg.mqttPort);
        prefs.end();
    }
}

inline void stationStartPortal() {
    if (_staPortalActive) return;
    WiFi.mode(WIFI_AP_STA);
    WiFi.softAP("Station-Setup");
    _staDns.start(53, "*", WiFi.softAPIP());

    _staWeb.on("/", HTTP_GET, []() {
        String html = F("<!DOCTYPE html><html><meta charset='utf-8'><meta name='viewport' content='width=device-width,initial-scale=1'>"
                        "<body style='font-family:sans-serif;background:#0f172a;color:#e2e8f0;padding:18px'>"
                        "<h3>ESP32 桌面监护基站配网</h3><form method='POST' action='/save'>"
                        "WiFi 名称:<br><input name='ssid' style='width:100%;padding:8px;margin:6px 0'><br>"
                        "WiFi 密码:<br><input name='pass' type='password' style='width:100%;padding:8px;margin:6px 0'><br>"
                        "自研平台后端 IP:<br><input name='host' value='");
        html += String(_staCfg.mqttHost);
        html += F("' style='width:100%;padding:8px;margin:6px 0'><br>"
                  "MQTT 端口:<br><input name='port' value='1883' style='width:100%;padding:8px;margin:6px 0'><br><br>"
                  "<button type='submit' style='width:100%;padding:12px;background:#0284c7;color:#fff;border:0;border-radius:8px'>保存并接入平台</button>"
                  "</form></body></html>");
        _staWeb.send(200, "text/html", html);
    });
    _staWeb.on("/save", HTTP_POST, []() {
        String ssid = _staWeb.arg("ssid");
        String pass = _staWeb.arg("pass");
        String host = _staWeb.arg("host");
        uint16_t port = (uint16_t)_staWeb.arg("port").toInt();
        stationCfgSave(ssid.c_str(), pass.c_str(), host.c_str(), port);
        _staWeb.send(200, "text/html; charset=utf-8", "<h3>配网成功！桌面基站正在接入网络...</h3>");
        delay(500);
        _staPortalActive = false;
        _staWeb.stop();
        _staDns.stop();
        WiFi.softAPdisconnect(true);
        WiFi.mode(WIFI_STA);
        WiFi.begin(_staCfg.ssid, _staCfg.pass);
    });
    _staWeb.onNotFound([]() { _staWeb.sendHeader("Location", "/", true); _staWeb.send(302, "text/plain", ""); });
    _staWeb.begin();
    _staPortalActive = true;
    Serial.println("[STATION-NET] Portal AP started: Station-Setup (192.168.4.1)");
}

inline void stationStopPortal() {
    if (!_staPortalActive) return;
    _staPortalActive = false;
    _staWeb.stop();
    _staDns.stop();
    WiFi.softAPdisconnect(true);
    WiFi.mode(WIFI_STA);
}

inline bool stationMaintainWifi(unsigned long now) {
    if (_staPortalActive) {
        _staDns.processNextRequest();
        _staWeb.handleClient();
    }
    if (WiFi.status() == WL_CONNECTED) return true;
    if (!staIsPlaceholder(_staCfg.ssid) && (now - _lastWifiTryMs >= 15000UL)) {
        _lastWifiTryMs = now;
        WiFi.begin(_staCfg.ssid, _staCfg.pass);
    }
    return false;
}

#endif
