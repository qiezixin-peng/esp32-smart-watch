/*
 * 端 3 硬件固件：ESP32 桌面声光监护接警基站（路线 1 新增硬件端）
 * ==========================================================
 * 功能职责：
 *   1. 通过 WiFi MQTT 接入自研协同后端（iot-server:1883）
 *   2. 订阅 `station/alert/set`：收到穿戴端跌倒 SOS / 异常心率血氧报警时，
 *      立即点亮红色警示灯爆闪 + 有源蜂鸣器间歇鸣响 + 0.96寸 OLED 显示患者体征与告警类型
 *   3. 实体物理按键（GPIO14）：
 *      - 短按：立刻本地消音并向 `station/event` 发布 {"ack_alert":1,"by":"ESP32桌面监护基站"}，
 *              触发后端自动熄灭 Web 大屏红卡并下发通知回传 T-Watch V3 消除报警
 *      - 长按 >= 3 秒：打开/关闭 "Station-Setup" 手机网页配网热点
 *   4. 定时 10 秒发送 `station/event` 在线心跳
 */

#include <Arduino.h>
#include <Wire.h>
#include <WiFi.h>
#include <PubSubClient.h>
#include <ArduinoJson.h>
#include "oled/ssd1306_mini.h"
#include "station_netcfg.h"

#define PIN_OLED_SDA   21
#define PIN_OLED_SCL   22
#define PIN_LED_RED    25
#define PIN_LED_GREEN  26
#define PIN_BUZZER     27
#define PIN_BTN_ACK    14

static WiFiClient   wifiClient;
static PubSubClient mqtt(wifiClient);
static Ssd1306Mini  oled;

static bool          alertActive = false;
static char          alertType[32] = "NORMAL";
static float         alertBpm = 0;
static float         alertSpo2 = 0;
static unsigned long lastAlertBlinkMs = 0;
static bool          alertOutputPhase = false;

static unsigned long lastMqttTryMs = 0;
static unsigned long lastHeartbeatMs = 0;
static unsigned long lastOledMs = 0;

// 物理按键消抖与长短按状态
static bool          btnPressedLast = false;
static unsigned long btnDownMs = 0;
static bool          btnLongHandled = false;

static void renderOled() {
    if (!oled.isPresent()) return;
    oled.clear();
    oled.drawTextLine(0, "ESP32 GUARD STATION");
    if (_staPortalActive) {
        oled.drawTextLine(2, "AP: STATION-SETUP");
        oled.drawTextLine(3, "IP: 192.168.4.1");
        oled.drawTextLine(5, "OPEN PHONE WIFI CFG");
    } else if (alertActive) {
        oled.drawTextLine(2, "!! SOS / VITAL ALERT !!");
        oled.drawTextLine(3, alertType);
        char line[24];
        snprintf(line, sizeof(line), "HR:%.0f SPO2:%.0f%%", alertBpm, alertSpo2);
        oled.drawTextLine(4, line);
        oled.drawTextLine(6, "PRESS KEY TO ACK");
    } else {
        oled.drawTextLine(2, WiFi.status() == WL_CONNECTED ? "WIFI: ONLINE" : "WIFI: WAITING");
        oled.drawTextLine(3, mqtt.connected() ? "MQTT: GUARDING" : "MQTT: RETRY");
        if (WiFi.status() == WL_CONNECTED) {
            oled.drawTextLine(5, WiFi.localIP().toString().c_str());
        }
        oled.drawTextLine(7, "HOLD 3S = HOTSPOT");
    }
    oled.display();
}

static void publishHeartbeat(bool force) {
    if (!mqtt.connected()) return;
    unsigned long now = millis();
    if (!force && now - lastHeartbeatMs < 10000UL) return;
    lastHeartbeatMs = now;
    char msg[96];
    snprintf(msg, sizeof(msg), "{\"online\":1,\"alerting\":%d,\"room_temp\":24.5}", alertActive ? 1 : 0);
    mqtt.publish("station/event", msg);
}

static void onStationMqttMessage(char* topic, byte* payload, unsigned int len) {
    if (strcmp(topic, "station/alert/set") != 0) return;
    char buf[256];
    unsigned int n = min(len, (unsigned int)(sizeof(buf) - 1));
    memcpy(buf, payload, n);
    buf[n] = 0;

    JsonDocument doc;
    if (deserializeJson(doc, buf) != DeserializationError::Ok) return;

    int isAlert = doc["alert"] | 0;
    if (isAlert == 1) {
        alertActive = true;
        const char* tp = doc["type"] | "ALERT";
        strncpy(alertType, tp, sizeof(alertType) - 1);
        alertType[sizeof(alertType) - 1] = 0;
        alertBpm = doc["bpm"] | 0.0f;
        alertSpo2 = doc["spo2"] | 0.0f;
        alertOutputPhase = true;
        digitalWrite(PIN_LED_GREEN, LOW);
        Serial.printf("[STATION] ALERT ON type=%s HR=%.0f SpO2=%.0f\n", alertType, alertBpm, alertSpo2);
    } else {
        alertActive = false;
        snprintf(alertType, sizeof(alertType), "NORMAL");
        digitalWrite(PIN_LED_RED, LOW);
        digitalWrite(PIN_BUZZER, LOW);
        digitalWrite(PIN_LED_GREEN, mqtt.connected() ? HIGH : LOW);
        Serial.println("[STATION] ALERT CLEARED");
    }
    renderOled();
}

static void connectStationMqtt(unsigned long now) {
    if (mqtt.connected() || WiFi.status() != WL_CONNECTED) return;
    if (staIsPlaceholder(_staCfg.mqttHost)) return;
    if (now - lastMqttTryMs < 5000UL) return;
    lastMqttTryMs = now;

    mqtt.setServer(_staCfg.mqttHost, _staCfg.mqttPort);
    mqtt.setCallback(onStationMqttMessage);

    uint64_t mac = ESP.getEfuseMac();
    char cid[32];
    snprintf(cid, sizeof(cid), "esp32-station-%04X", (unsigned int)(mac & 0xFFFF));
    if (mqtt.connect(cid)) {
        mqtt.subscribe("station/alert/set");
        publishHeartbeat(true);
        if (!alertActive) digitalWrite(PIN_LED_GREEN, HIGH);
        Serial.printf("[STATION] MQTT connected (%s -> %s:%u)\n", cid, _staCfg.mqttHost, _staCfg.mqttPort);
        renderOled();
    }
}

static void handleAckButton(unsigned long now) {
    bool pressed = (digitalRead(PIN_BTN_ACK) == LOW);
    if (pressed && !btnPressedLast) {
        btnPressedLast = true;
        btnDownMs = now;
        btnLongHandled = false;
    } else if (pressed && btnPressedLast && !btnLongHandled && (now - btnDownMs >= 3000UL)) {
        btnLongHandled = true;
        if (_staPortalActive) stationStopPortal();
        else stationStartPortal();
        renderOled();
    } else if (!pressed && btnPressedLast) {
        btnPressedLast = false;
        unsigned long held = now - btnDownMs;
        if (!btnLongHandled && held >= 40 && held < 2500) {
            // 短按物理按键：触发四端接警闭环
            alertActive = false;
            digitalWrite(PIN_LED_RED, LOW);
            digitalWrite(PIN_BUZZER, LOW);
            digitalWrite(PIN_LED_GREEN, HIGH);
            if (mqtt.connected()) {
                mqtt.publish("station/event", "{\"ack_alert\":1,\"by\":\"ESP32桌面监护基站\"}");
            }
            Serial.println("[STATION] Physical ACK button pressed -> published station/event ack_alert=1");
            renderOled();
        }
    }
}

void setup() {
    Serial.begin(115200);
    pinMode(PIN_LED_RED, OUTPUT);
    pinMode(PIN_LED_GREEN, OUTPUT);
    pinMode(PIN_BUZZER, OUTPUT);
    pinMode(PIN_BTN_ACK, INPUT_PULLUP);
    digitalWrite(PIN_LED_RED, LOW);
    digitalWrite(PIN_LED_GREEN, LOW);
    digitalWrite(PIN_BUZZER, LOW);

    Wire.begin(PIN_OLED_SDA, PIN_OLED_SCL);
    oled.begin(0x3C);

    stationCfgInit();
    WiFi.mode(WIFI_STA);
    if (!staIsPlaceholder(_staCfg.ssid)) {
        WiFi.begin(_staCfg.ssid, _staCfg.pass);
    }
    renderOled();
    Serial.println("[STATION] Desktop Guard Station Booted");
}

void loop() {
    unsigned long now = millis();
    handleAckButton(now);

    if (stationMaintainWifi(now)) {
        connectStationMqtt(now);
        if (mqtt.connected()) {
            mqtt.loop();
            publishHeartbeat(false);
        }
    } else if (!alertActive) {
        digitalWrite(PIN_LED_GREEN, LOW);
    }

    // 声光报警非阻塞 250ms 脉冲驱动
    if (alertActive && (now - lastAlertBlinkMs >= 250UL)) {
        lastAlertBlinkMs = now;
        alertOutputPhase = !alertOutputPhase;
        digitalWrite(PIN_LED_RED, alertOutputPhase ? HIGH : LOW);
        digitalWrite(PIN_BUZZER, alertOutputPhase ? HIGH : LOW);
    }

    if (now - lastOledMs >= 2000UL) {
        lastOledMs = now;
        renderOled();
    }
    delay(15);
}
