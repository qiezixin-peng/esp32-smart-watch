#include "mqtt.h"
#include "power/power.h"
#include "../notify/notify.h"
#include "../wallpaper/wallpaper.h"
#include "../netcfg/netcfg.h"
#include "../clock/alarm.h"
#include "../clock/clock.h"
#include "../ui/ui.h"
#include "../fall/fall.h"
#include "../offline/offline_queue.h"
#include "../ir/ir_remote.h"
#include "../audio/audio.h"
#include <ArduinoJson.h>
#include <math.h>
#include <time.h>

/* ==========================================================
 * MQTT 模块 — 实现（Stage 2 升级：自研平台双向协同 + 单机容错）
 * ==========================================================
 * 上报周期：每 40 秒一次（在 loop() 中由定时器触发）
 * 响应延迟：主循环已将 mqtt.loop() 提速至 100ms 周期
 * 下行能力：通知弹窗 / 壁纸下发 / 阈值配置 / 多端闹钟同步 / 远程控制
 * ========================================================== */

extern float sensorTemp, sensorHum, sensorPress;
extern float sensorBpm, sensorSpo2, sensorUv;
extern int   sensorC3Bat;
extern volatile bool haveSensorData;
extern int   seconds;
extern bool  healthAlarm;
extern bool  bleConnected;
extern bool  wifiOk;

extern int  gHrHighThresh, gHrLowThresh, gSpo2LowThresh;
extern bool gFallDetectEnabled;
extern void saveHealthConfig(int hrHigh, int hrLow, int spo2Low, bool fallDetect);
extern void updateHealthAlarm();
extern volatile bool pendingBuzz;

extern uint32_t sportSteps;
extern float    sportDistanceKm;
extern float    sportCalories;
extern bool     sportAvailable;

static unsigned long _lastFailMs = 0;
static int _failCount = 0;

static bool isPlaceholderStr(const char* s) {
    return !s || !s[0] || strncmp(s, "YOUR_", 5) == 0;
}

static void resolveClientId(const WatchNetConfig& cfg, char* out, size_t outSize) {
    if (!isPlaceholderStr(cfg.mqttClientId)) {
        strncpy(out, cfg.mqttClientId, outSize - 1);
        out[outSize - 1] = 0;
        return;
    }
    uint64_t mac = ESP.getEfuseMac();
    snprintf(out, outSize, "twatch-%04X", (unsigned int)(mac & 0xFFFF));
}

void mqtt_resetConnection() {
    _lastFailMs = 0;
    _failCount = 0;
    mqttIPResolved = false;
    mqttOk = false;
    if (mqtt.connected()) {
        mqtt.disconnect();
    }
    wifiClient.stop();
}

// 作用：MQTT 收到消息回调（解析通知/壁纸/阈值/闹钟/远程指令）
void mqttCallback(char* topic, byte* payload, unsigned int len) {
    if (strcmp(topic, "data/notify/set") == 0) {
        char buf[192];
        int n = min((int)len, (int)sizeof(buf) - 1);
        memcpy(buf, payload, n);
        buf[n] = 0;
        notifyParse(buf);
        if (strstr(buf, "\u63a5\u8b66") != nullptr || strstr(buf, "接警") != nullptr) {
            fall_cancel();
            Serial.println("[FALL] Alert acknowledged via notify downlink");
        }
        return;
    }

    if (strcmp(topic, "data/wallpaper/set") == 0) {
        wallpaperSetPayload(payload, len);
        return;
    }

    if (strcmp(topic, "attributes") == 0) {
        char msg[512];
        unsigned int n = min(len, (unsigned int)(sizeof(msg) - 1));
        memcpy(msg, payload, n);
        msg[n] = 0;

        JsonDocument doc;
        if (deserializeJson(doc, msg) == DeserializationError::Ok) {
            const char* cmd = doc["cmd"] | "";
            if (!cmd[0]) {
                // 过滤自身或模拟端发出的常规上行 attributes，避免循环处理
                return;
            }
            if (strcmp(cmd, "beep") == 0) {
                pendingBuzz = true;
                audio_playTone(1760, 110, 50);
                Serial.println("[MQTT] CMD beep (vibrate + audio tone)");
            } else if (strcmp(cmd, "config") == 0) {
                int hrHigh = doc["hr_high"] | gHrHighThresh;
                int hrLow = doc["hr_low"] | gHrLowThresh;
                int spo2Low = doc["spo2_low"] | gSpo2LowThresh;
                bool fallDet = doc["fall_detect"] | gFallDetectEnabled;
                saveHealthConfig(hrHigh, hrLow, spo2Low, fallDet);
                Serial.printf("[MQTT] Config synced HR(%d~%d) SpO2(%d) Fall(%d)\n",
                              gHrLowThresh, gHrHighThresh, gSpo2LowThresh, (int)gFallDetectEnabled);
                if (haveSensorData && (sensorBpm > 0 || sensorSpo2 > 0)) {
                    updateHealthAlarm();
                }
            } else if (strcmp(cmd, "alarms") == 0) {
                JsonArrayConst items = doc["items"].as<JsonArrayConst>();
                if (!items.isNull()) {
                    alarm_syncFromJson(items);
                    if (sysMode == MODE_APPS && currentPage == PAGE_CLOCK && clock_getPage() == CLOCK_PAGE_ALARM) {
                        clock_drawPage(&tft);
                    }
                }
            } else if (strcmp(cmd, "ir_send") == 0) {
                const char* target = doc["target"] | "ac_on";
                ir_sendCommand(target);
                audio_playTone(1568, 40, 30);
                pendingBuzz = true;
                if (sysMode == MODE_APPS && currentPage == PAGE_IR) {
                    drawMainScreen();
                }
            } else if (strcmp(cmd, "ack_alert") == 0) {
                fall_cancel();
                pendingBuzz = true;
                Serial.println("[FALL] Cancelled via ack_alert command");
            }
            return;
        }

        if (strstr(msg, "beep")) {
            pendingBuzz = true;
        }
    }
}

// 作用：上报传感器、运动、跌倒状态与设备电量（在线直发，断网自动写入 LittleFS 离线队列）
void publishSensorData() {
    extern void sport_savePersist();
    sport_savePersist();

    JsonDocument doc;
    if (haveSensorData) {
        doc["temp"] = roundf(sensorTemp * 10.0f) / 10.0f;
        doc["hum"] = roundf(sensorHum);
        doc["press"] = roundf(sensorPress);
        doc["bpm"] = roundf(sensorBpm);
        doc["spo2"] = roundf(sensorSpo2);
        doc["uv"] = roundf(sensorUv * 10.0f) / 10.0f;
    } else {
        doc["temp"] = nullptr;
        doc["hum"] = nullptr;
        doc["press"] = nullptr;
        doc["bpm"] = nullptr;
        doc["spo2"] = nullptr;
        doc["uv"] = nullptr;
    }

    doc["alarm"] = healthAlarm ? 1 : 0;
    doc["fall_alarm"] = fall_getAlarmCode();
    doc["rssi"] = wifiOk ? WiFi.RSSI() : 0;
    doc["uptime"] = seconds;
    doc["steps"] = sportAvailable ? sportSteps : 0;
    doc["dist"] = sportAvailable ? roundf(sportDistanceKm * 1000.0f * 10.0f) / 10.0f : 0.0f;
    doc["cal"] = sportAvailable ? roundf(sportCalories * 10.0f) / 10.0f : 0.0f;
    doc["watch_bat"] = getBatteryPercent();
    if (sensorC3Bat >= 0) {
        doc["c3_bat"] = sensorC3Bat;
    }
    doc["charging"] = isCharging() ? 1 : 0;
    doc["ble_ok"] = bleConnected ? 1 : 0;

    time_t nowSec = time(nullptr);
    if (nowSec > 1700000000) {
        doc["ts_sec"] = (uint32_t)nowSec;
    }

    char json[416];
    bool onlineReady = (wifiOk && mqttOk && mqtt.connected());
    if (onlineReady) {
        serializeJson(doc, json, sizeof(json));
        if (mqtt.publish("attributes", json)) {
            Serial.printf("[MQTT] Sent: %s\n", json);
            return;
        }
    }

    doc["offline_replayed"] = 1;
    serializeJson(doc, json, sizeof(json));
    offline_enqueue(json);
}

static void mqttDiagHandshake(const WatchNetConfig& cfg, const char* cid) {
    if (!WiFi.isConnected()) { Serial.println("[MQTTD] no WiFi"); return; }
    WiFiClient diag;
    if (!diag.connect(mqttIP, cfg.mqttPort, 3000)) { Serial.println("[MQTTD] TCP connect FAIL"); return; }
    Serial.println("[MQTTD] TCP OK, sending CONNECT...");

    bool useAuth = !isPlaceholderStr(cfg.mqttUser);
    uint8_t pkt[160];
    int n = 0;
    pkt[n++] = 0x10;
    int rlPos = n++;
    pkt[n++] = 0x00; pkt[n++] = 0x04;
    memcpy(pkt + n, "MQTT", 4); n += 4;
    pkt[n++] = 0x04;
    pkt[n++] = useAuth ? 0xC2 : 0x02;
    pkt[n++] = 0x00; pkt[n++] = 0x3C;

    size_t cidLen = strlen(cid);
    pkt[n++] = 0x00; pkt[n++] = (uint8_t)cidLen;
    memcpy(pkt + n, cid, cidLen); n += (int)cidLen;

    if (useAuth) {
        size_t usrLen = strlen(cfg.mqttUser);
        pkt[n++] = 0x00; pkt[n++] = (uint8_t)usrLen;
        memcpy(pkt + n, cfg.mqttUser, usrLen); n += (int)usrLen;

        size_t pwdLen = strlen(cfg.mqttPass);
        pkt[n++] = 0x00; pkt[n++] = (uint8_t)pwdLen;
        memcpy(pkt + n, cfg.mqttPass, pwdLen); n += (int)pwdLen;
    }

    pkt[rlPos] = (uint8_t)(n - rlPos - 1);
    diag.write(pkt, n);
    delay(400);
    uint8_t resp[8] = {0};
    int got = 0;
    while (diag.available() && got < 8) { resp[got++] = diag.read(); }
    if (got >= 4) {
        Serial.printf("[MQTTD] CONNACK type=0x%02X rlen=%u rc=%u\n", resp[0], resp[2], resp[3]);
    } else {
        Serial.printf("[MQTTD] no CONNACK, got=%d bytes\n", got);
    }
    diag.stop();
}

bool connectMQTT() {
    if (!WiFi.isConnected()) return false;

    const WatchNetConfig& cfg = netcfg_get();
    if (isPlaceholderStr(cfg.mqttHost)) {
        return false;
    }

    unsigned long backoffMs = (_failCount <= 1) ? 15000UL : (_failCount == 2 ? 30000UL : 90000UL);
    if (_lastFailMs != 0 && millis() - _lastFailMs < backoffMs) {
        return false;
    }

    bool needBigBuf = (mqtt.getBufferSize() < 24576);
    int freeHeap = (int)ESP.getFreeHeap();
    if (freeHeap < (needBigBuf ? 24576 : 0) + 8000) {
        Serial.printf("[MQTT] skipped (heap low %d)\n", freeHeap);
        return false;
    }

    if (!mqttIPResolved) {
        if (!WiFi.hostByName(cfg.mqttHost, mqttIP)) {
            Serial.printf("[MQTT] DNS resolution failed for %s\n", cfg.mqttHost);
            _lastFailMs = millis();
            if (_failCount < 100) _failCount++;
            return false;
        }
        mqttIPResolved = true;
        Serial.printf("[MQTT] Server IP: %s:%u\n", mqttIP.toString().c_str(), cfg.mqttPort);
    }

    mqtt.setServer(mqttIP, cfg.mqttPort);
    mqtt.setCallback(mqttCallback);
    if (mqtt.getBufferSize() < 24576) {
        if (!mqtt.setBufferSize(24576)) {
            Serial.println("[MQTT] buffer alloc FAIL");
            return false;
        }
    }
    mqtt.setKeepAlive(60);
    mqtt.setSocketTimeout(5);

    wifiClient.stop();
    delay(20);

    if (!wifiClient.connect(mqttIP, cfg.mqttPort, 3000)) {
        mqttLastRc = -7;
        mqttOk = false;
        _lastFailMs = millis();
        if (_failCount < 100) _failCount++;
        Serial.printf("[MQTT] TCP connect FAIL to %s:%u\n", mqttIP.toString().c_str(), cfg.mqttPort);
        return false;
    }

    char cid[40];
    resolveClientId(cfg, cid, sizeof(cid));
    bool connected = !isPlaceholderStr(cfg.mqttUser)
        ? mqtt.connect(cid, cfg.mqttUser, cfg.mqttPass)
        : mqtt.connect(cid);

    if (connected) {
        mqtt.subscribe("attributes");
        mqtt.subscribe("data/notify/set");
        mqtt.subscribe("data/wallpaper/set");
        mqtt.publish("attributes", "{\"online\":1}");
        mqttOk = true;
        _failCount = 0;
        _lastFailMs = 0;
        Serial.printf("[MQTT] Connected (%s)\n", cid);
        return true;
    }

    mqttLastRc = mqtt.state();
    mqttOk = false;
    _lastFailMs = millis();
    if (_failCount < 100) _failCount++;
    Serial.printf("[MQTT] Connect failed rc=%d fail#%d\n", mqttLastRc, _failCount);

    static unsigned long lastDiagMs = 0;
    if (millis() - lastDiagMs > 120000) {
        lastDiagMs = millis();
        mqttDiagHandshake(cfg, cid);
    }
    wifiClient.stop();
    return false;
}
