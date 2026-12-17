#include "netcfg.h"
#include "../power/power.h"
#include <WiFi.h>
#include <WebServer.h>
#include <DNSServer.h>
#include <Preferences.h>

static WatchNetConfig _cfg;
static DNSServer _dnsServer;
static WebServer _webServer(80);
static bool _portalActive = false;
static bool _reconnectRequested = false;
static unsigned long _stopAtMs = 0;
static unsigned long _lastReconnectAttemptMs = 0;

static bool isPlaceholder(const char* val) {
    return !val || !val[0] || strncmp(val, "YOUR_", 5) == 0;
}

static void copySafe(char* dst, size_t dstLen, const String& src) {
    memset(dst, 0, dstLen);
    strncpy(dst, src.c_str(), dstLen - 1);
}

static void copySafeCStr(char* dst, size_t dstLen, const char* src) {
    memset(dst, 0, dstLen);
    if (src) strncpy(dst, src, dstLen - 1);
}

static String htmlEscape(const char* s) {
    if (!s) return "";
    String out;
    out.reserve(strlen(s) + 8);
    for (const char* p = s; *p; p++) {
        if (*p == '&') out += "&amp;";
        else if (*p == '<') out += "&lt;";
        else if (*p == '>') out += "&gt;";
        else if (*p == '"') out += "&quot;";
        else out += *p;
    }
    return out;
}

static void saveToNvs() {
    Preferences prefs;
    if (prefs.begin("netcfg", false)) {
        prefs.putString("ssid", _cfg.ssid);
        prefs.putString("pass", _cfg.pass);
        prefs.putString("mhost", _cfg.mqttHost);
        prefs.putUShort("mport", _cfg.mqttPort);
        prefs.putString("mcid", _cfg.mqttClientId);
        prefs.putString("muser", _cfg.mqttUser);
        prefs.putString("mpass", _cfg.mqttPass);
        prefs.end();
    }
}

static void handleRoot() {
    int n = WiFi.scanComplete();
    if (n == WIFI_SCAN_FAILED || n < 0) {
        n = WiFi.scanNetworks(false, false);
    }

    String html;
    html.reserve(3200);
    html += "<!DOCTYPE html><html lang='zh-CN'><head><meta charset='UTF-8'>";
    html += "<meta name='viewport' content='width=device-width,initial-scale=1'>";
    html += "<title>T-Watch V3 协同配网</title><style>";
    html += "body{margin:0;padding:18px;font-family:sans-serif;background:#0b1324;color:#e2e8f0;}";
    html += ".card{max-width:440px;margin:0 auto;background:#131f38;border:1px solid #263859;border-radius:14px;padding:18px;}";
    html += "h2{margin:0 0 6px;font-size:18px;color:#38bdf8;}";
    html += ".tip{font-size:12px;color:#94a3b8;line-height:1.5;margin-bottom:12px;}";
    html += ".chips{display:flex;flex-wrap:wrap;gap:6px;margin-bottom:12px;}";
    html += ".chip{background:#1e293b;border:1px solid #334155;color:#bae6fd;padding:5px 10px;border-radius:999px;font-size:12px;cursor:pointer;}";
    html += "label{display:block;font-size:12px;color:#94a3b8;margin:10px 0 4px;}";
    html += "input{width:100%;box-sizing:border-box;padding:9px 10px;border-radius:8px;border:1px solid #334155;background:#0f172a;color:#fff;font-size:14px;}";
    html += "button{width:100%;margin-top:16px;padding:11px;border:0;border-radius:9px;background:#0284c7;color:#fff;font-size:15px;font-weight:bold;cursor:pointer;}";
    html += "</style></head><body><div class='card'>";
    html += "<h2>T-Watch V3 一键联网配置</h2>";
    html += "<div class='tip'>点击下方扫描到的 WiFi 可自动填入；若连电脑本地大屏，MQTT 服务器请填电脑局域网/热点 IP（如 192.168.43.100），端口 1883，账号密码留空即可。</div>";

    html += "<div class='chips'>";
    if (n > 0) {
        int limit = min(n, 8);
        for (int i = 0; i < limit; i++) {
            String s = WiFi.SSID(i);
            if (s.length() == 0) continue;
            String esc = htmlEscape(s.c_str());
            html += "<span class='chip' onclick=\"document.getElementById('ssid').value=this.dataset.s\" data-s='" + esc + "'>"
                 + esc + " (" + String(WiFi.RSSI(i)) + "dBm)</span>";
        }
    } else {
        html += "<span class='tip'>未扫描到附近 WiFi，可手动输入名称</span>";
    }
    html += "</div>";

    html += "<form method='POST' action='/save'>";
    html += "<label>WiFi 名称 (SSID)</label><input id='ssid' name='ssid' required value='"
         + htmlEscape(isPlaceholder(_cfg.ssid) ? "" : _cfg.ssid) + "' placeholder='请输入 WiFi 或手机热点名'>";
    html += "<label>WiFi 密码</label><input name='pass' type='password' value='"
         + htmlEscape(isPlaceholder(_cfg.pass) ? "" : _cfg.pass) + "' placeholder='无密码可留空'>";
    html += "<label>MQTT 服务器地址 (笔记本 IP 或域名)</label><input name='mhost' required value='"
         + htmlEscape(_cfg.mqttHost) + "' placeholder='例如 192.168.43.100'>";
    html += "<label>MQTT 端口</label><input name='mport' type='number' min='1' max='65535' value='"
         + String(_cfg.mqttPort) + "'>";
    html += "<label>Client ID（留空自动生成）</label><input name='mcid' value='"
         + htmlEscape(isPlaceholder(_cfg.mqttClientId) ? "" : _cfg.mqttClientId) + "'>";
    html += "<label>MQTT 用户名（自研后端可留空）</label><input name='muser' value='"
         + htmlEscape(isPlaceholder(_cfg.mqttUser) ? "" : _cfg.mqttUser) + "'>";
    html += "<label>MQTT 密码（自研后端可留空）</label><input name='mpass' type='password' value='"
         + htmlEscape(isPlaceholder(_cfg.mqttPass) ? "" : _cfg.mqttPass) + "'>";
    html += "<button type='submit'>保存并立即连接</button></form></div></body></html>";

    _webServer.send(200, "text/html; charset=utf-8", html);
}

static void handleSave() {
    String ssid = _webServer.arg("ssid");
    ssid.trim();
    if (ssid.length() == 0) {
        _webServer.send(400, "text/plain; charset=utf-8", "SSID 不能为空");
        return;
    }

    copySafe(_cfg.ssid, sizeof(_cfg.ssid), ssid);
    copySafe(_cfg.pass, sizeof(_cfg.pass), _webServer.arg("pass"));

    String mhost = _webServer.arg("mhost");
    mhost.trim();
    if (mhost.length() > 0) copySafe(_cfg.mqttHost, sizeof(_cfg.mqttHost), mhost);

    int mport = _webServer.arg("mport").toInt();
    _cfg.mqttPort = (mport > 0 && mport <= 65535) ? (uint16_t)mport : 1883;

    copySafe(_cfg.mqttClientId, sizeof(_cfg.mqttClientId), _webServer.arg("mcid"));
    copySafe(_cfg.mqttUser, sizeof(_cfg.mqttUser), _webServer.arg("muser"));
    copySafe(_cfg.mqttPass, sizeof(_cfg.mqttPass), _webServer.arg("mpass"));

    saveToNvs();
    _reconnectRequested = true;
    _stopAtMs = millis() + 1500;

    Serial.printf("[NETCFG] Saved SSID=%s MQTT=%s:%u\n", _cfg.ssid, _cfg.mqttHost, _cfg.mqttPort);

    String okHtml = "<!DOCTYPE html><html lang='zh-CN'><head><meta charset='UTF-8'>"
                    "<meta name='viewport' content='width=device-width,initial-scale=1'>"
                    "<style>body{background:#0b1324;color:#e2e8f0;font-family:sans-serif;text-align:center;padding:40px;}"
                    "h2{color:#10b981;}</style></head><body>"
                    "<h2>配网信息已保存</h2>"
                    "<p>手表正在断开配置热点并连接目标网络，请稍候查看手表状态栏。</p>"
                    "</body></html>";
    _webServer.send(200, "text/html; charset=utf-8", okHtml);
}

static void handleCaptiveRedirect() {
    _webServer.sendHeader("Location", "http://192.168.4.1/", true);
    _webServer.send(302, "text/plain", "");
}

void netcfg_init(const char* defSsid, const char* defPass,
                 const char* defMqttHost, uint16_t defMqttPort,
                 const char* defClientId, const char* defUser, const char* defPassMqtt) {
    memset(&_cfg, 0, sizeof(_cfg));
    copySafeCStr(_cfg.ssid, sizeof(_cfg.ssid), defSsid);
    copySafeCStr(_cfg.pass, sizeof(_cfg.pass), defPass);
    copySafeCStr(_cfg.mqttHost, sizeof(_cfg.mqttHost), defMqttHost);
    _cfg.mqttPort = defMqttPort ? defMqttPort : 1883;
    copySafeCStr(_cfg.mqttClientId, sizeof(_cfg.mqttClientId), defClientId);
    copySafeCStr(_cfg.mqttUser, sizeof(_cfg.mqttUser), defUser);
    copySafeCStr(_cfg.mqttPass, sizeof(_cfg.mqttPass), defPassMqtt);

    Preferences prefs;
    if (prefs.begin("netcfg", true)) {
        String s = prefs.getString("ssid", "");
        if (s.length() > 0) {
            copySafe(_cfg.ssid, sizeof(_cfg.ssid), s);
            copySafe(_cfg.pass, sizeof(_cfg.pass), prefs.getString("pass", ""));
        }
        String h = prefs.getString("mhost", "");
        if (h.length() > 0) {
            copySafe(_cfg.mqttHost, sizeof(_cfg.mqttHost), h);
        }
        uint16_t p = prefs.getUShort("mport", 0);
        if (p > 0) _cfg.mqttPort = p;

        if (prefs.isKey("mcid"))  copySafe(_cfg.mqttClientId, sizeof(_cfg.mqttClientId), prefs.getString("mcid", ""));
        if (prefs.isKey("muser")) copySafe(_cfg.mqttUser, sizeof(_cfg.mqttUser), prefs.getString("muser", ""));
        if (prefs.isKey("mpass")) copySafe(_cfg.mqttPass, sizeof(_cfg.mqttPass), prefs.getString("mpass", ""));
        prefs.end();
    }

    Serial.printf("[NETCFG] Loaded SSID=%s MQTT=%s:%u\n", _cfg.ssid, _cfg.mqttHost, _cfg.mqttPort);
}

const WatchNetConfig& netcfg_get() {
    return _cfg;
}

bool netcfg_hasValidSsid() {
    return !isPlaceholder(_cfg.ssid);
}

void netcfg_startPortal() {
    if (_portalActive) return;

    WiFi.mode(WIFI_AP_STA);
    IPAddress apIP(192, 168, 4, 1);
    WiFi.softAPConfig(apIP, apIP, IPAddress(255, 255, 255, 0));
    WiFi.softAP("TWatch-Setup");
    WiFi.scanNetworks(true, false);

    _dnsServer.start(53, "*", apIP);

    _webServer.on("/", HTTP_GET, handleRoot);
    _webServer.on("/save", HTTP_POST, handleSave);
    _webServer.on("/generate_204", HTTP_GET, handleCaptiveRedirect);
    _webServer.on("/hotspot-detect.html", HTTP_GET, handleCaptiveRedirect);
    _webServer.on("/ncsi.txt", HTTP_GET, handleCaptiveRedirect);
    _webServer.on("/fwlink", HTTP_GET, handleCaptiveRedirect);
    _webServer.onNotFound(handleCaptiveRedirect);
    _webServer.begin();

    _portalActive = true;
    _stopAtMs = 0;
    Serial.println("[NETCFG] Portal started: AP=TWatch-Setup IP=192.168.4.1");
}

void netcfg_stopPortal() {
    if (!_portalActive) return;

    _dnsServer.stop();
    _webServer.stop();
    WiFi.softAPdisconnect(true);
    WiFi.mode(WIFI_STA);
    _portalActive = false;
    _stopAtMs = 0;
    Serial.println("[NETCFG] Portal stopped");
}

bool netcfg_isPortalActive() {
    return _portalActive;
}

bool netcfg_takeReconnectRequested() {
    bool v = _reconnectRequested;
    _reconnectRequested = false;
    return v;
}

void netcfg_wifiLoop(unsigned long now, bool& wifiOkOut) {
    if (_portalActive) {
        _dnsServer.processNextRequest();
        _webServer.handleClient();
        if (_stopAtMs != 0 && now >= _stopAtMs) {
            netcfg_stopPortal();
            if (netcfg_hasValidSsid()) {
                WiFi.begin(_cfg.ssid, _cfg.pass);
                _lastReconnectAttemptMs = now;
            }
        }
    }

    bool connected = (WiFi.status() == WL_CONNECTED);
    if (wifiOkOut && !connected) {
        Serial.println("[WiFi] Disconnected!");
    } else if (!wifiOkOut && connected) {
        Serial.printf("[WiFi] Connected: %s\n", WiFi.localIP().toString().c_str());
    }
    wifiOkOut = connected;

    // 非阻塞重连：仅在非配网模式、未处于超省电 WiFi 休眠且配置了真实 SSID 时，每 15 秒发起一次异步重连
    if (!connected && !_portalActive && !power_isWifiDutyPaused() && netcfg_hasValidSsid()) {
        if (_lastReconnectAttemptMs == 0 || (now - _lastReconnectAttemptMs >= 15000UL)) {
            _lastReconnectAttemptMs = now;
            Serial.printf("[WiFi] Non-blocking reconnect -> %s\n", _cfg.ssid);
            WiFi.disconnect(false);
            WiFi.begin(_cfg.ssid, _cfg.pass);
        }
    }
}
