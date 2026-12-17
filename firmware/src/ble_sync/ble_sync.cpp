#include "ble_sync.h"
#include "../power/power.h"
#include "../rtc/rtc.h"
#include "../notify/notify.h"
#include "../fall/fall.h"
#include "../offline/offline_queue.h"
#include "../ir/ir_remote.h"
#include "../audio/audio.h"
#include <BLEDevice.h>
#include <BLEServer.h>
#include <BLEUtils.h>
#include <BLE2902.h>
#include <ArduinoJson.h>
#include <math.h>
#include <sys/time.h>

/* ==========================================================
 * T-Watch V3 手机小程序 BLE 直连协同服务端（Peripheral）
 * 与作为 Central 连接 ESP32-C3 手环的双角色共存设计：
 *   - 上行 State 特征（Read + Notify）：体征、步数、电量、离线缓存条数、跌倒状态
 *   - 下行 Command 特征（Write）：蓝牙一键校时（回写 PCF8563）、阈值下发、消息通知、找表、红外、接警确认
 * ========================================================== */

extern float sensorTemp, sensorHum, sensorPress;
extern float sensorBpm, sensorSpo2, sensorUv;
extern int   sensorC3Bat;
extern volatile bool haveSensorData;
extern volatile bool pendingBuzz;
extern bool  healthAlarm;
extern uint32_t sportSteps;
extern float sportDistanceKm;
extern float sportCalories;
extern int   gHrHighThresh, gHrLowThresh, gSpo2LowThresh;
extern bool  gFallDetectEnabled;
extern void  saveHealthConfig(int hrHigh, int hrLow, int spo2Low, bool fallDetect);
extern void  updateHealthAlarm();

static BLEServer*         _syncServer = nullptr;
static BLECharacteristic* _stateChar  = nullptr;
static BLECharacteristic* _cmdChar    = nullptr;
static volatile bool      _phoneConnected = false;
static unsigned long      _lastAdvCheckMs = 0;
static unsigned long      _lastNotifyMs   = 0;

class SyncServerCallbacks : public BLEServerCallbacks {
    void onConnect(BLEServer*) override {
        _phoneConnected = true;
        Serial.println("[BLE-SYNC] MiniProgram phone connected");
    }
    void onDisconnect(BLEServer*) override {
        _phoneConnected = false;
        Serial.println("[BLE-SYNC] MiniProgram phone disconnected, restarting adv");
        BLEDevice::startAdvertising();
    }
};

class SyncCmdCallbacks : public BLECharacteristicCallbacks {
    void onWrite(BLECharacteristic* ch) override {
        String val = ch->getValue();
        if (val.length() == 0) return;

        JsonDocument doc;
        if (deserializeJson(doc, val) != DeserializationError::Ok) {
            Serial.printf("[BLE-SYNC] Invalid cmd JSON: %s\n", val.c_str());
            return;
        }

        const char* cmd = doc["cmd"] | "";
        if (strcmp(cmd, "sync_time") == 0) {
            long ts = doc["ts"] | 0L;
            if (ts > 1700000000L) {
                struct timeval tv;
                tv.tv_sec = (time_t)ts;
                tv.tv_usec = 0;
                settimeofday(&tv, nullptr);
                rtc_writeFromSystem();
                pendingBuzz = true;
                Serial.printf("[BLE-SYNC] RTC synced from phone ts=%ld\n", ts);
            }
        } else if (strcmp(cmd, "config") == 0) {
            int hrHigh = doc["hr_high"] | gHrHighThresh;
            int hrLow  = doc["hr_low"]  | gHrLowThresh;
            int spo2   = doc["spo2_low"] | gSpo2LowThresh;
            bool fall  = doc["fall_detect"] | gFallDetectEnabled;
            saveHealthConfig(hrHigh, hrLow, spo2, fall);
            if (haveSensorData && (sensorBpm > 0 || sensorSpo2 > 0)) {
                updateHealthAlarm();
            }
            pendingBuzz = true;
            Serial.println("[BLE-SYNC] Health thresholds updated via BLE");
        } else if (strcmp(cmd, "notify") == 0) {
            notifyParse(val.c_str());
        } else if (strcmp(cmd, "ir_send") == 0) {
            const char* target = doc["target"] | "ac_on";
            ir_sendCommand(target);
            pendingBuzz = true;
        } else if (strcmp(cmd, "beep") == 0) {
            pendingBuzz = true;
            audio_playTone(1760, 100, 45);
        } else if (strcmp(cmd, "ack_alert") == 0) {
            fall_cancel();
            pendingBuzz = true;
        }
    }
};

static void updateStateValue(bool pushNotify) {
    if (!_stateChar) return;

    JsonDocument doc;
    if (haveSensorData) {
        doc["bpm"]   = roundf(sensorBpm);
        doc["spo2"]  = roundf(sensorSpo2);
        doc["temp"]  = roundf(sensorTemp * 10.0f) / 10.0f;
        doc["hum"]   = roundf(sensorHum);
        doc["press"] = roundf(sensorPress);
        doc["uv"]    = roundf(sensorUv * 10.0f) / 10.0f;
    } else {
        doc["bpm"] = nullptr;
        doc["spo2"] = nullptr;
    }
    doc["steps"] = sportSteps;
    doc["dist"]  = roundf(sportDistanceKm * 1000.0f * 10.0f) / 10.0f;
    doc["cal"]   = roundf(sportCalories * 10.0f) / 10.0f;
    doc["wbat"]  = getBatteryPercent();
    doc["cbat"]  = sensorC3Bat;
    doc["q"]     = offline_pendingCount();
    doc["alarm"] = healthAlarm ? 1 : 0;
    doc["fall"]  = fall_getAlarmCode();

    char payload[240];
    size_t len = serializeJson(doc, payload, sizeof(payload));
    _stateChar->setValue((uint8_t*)payload, len);
    if (pushNotify && _phoneConnected) {
        _stateChar->notify();
    }
}

void bleSync_init() {
    _syncServer = BLEDevice::createServer();
    _syncServer->setCallbacks(new SyncServerCallbacks());

    BLEService* svc = _syncServer->createService(TWATCH_SYNC_SERVICE_UUID);
    _stateChar = svc->createCharacteristic(
        TWATCH_SYNC_STATE_UUID,
        BLECharacteristic::PROPERTY_READ | BLECharacteristic::PROPERTY_NOTIFY
    );
    _stateChar->addDescriptor(new BLE2902());

    _cmdChar = svc->createCharacteristic(
        TWATCH_SYNC_CMD_UUID,
        BLECharacteristic::PROPERTY_WRITE | BLECharacteristic::PROPERTY_WRITE_NR
    );
    _cmdChar->setCallbacks(new SyncCmdCallbacks());

    svc->start();
    BLEAdvertising* adv = BLEDevice::getAdvertising();
    adv->addServiceUUID(TWATCH_SYNC_SERVICE_UUID);
    adv->setScanResponse(true);
    adv->setMinPreferred(0x06);
    BLEDevice::startAdvertising();

    updateStateValue(false);
    Serial.println("[BLE-SYNC] GATT Peripheral advertising as TWatch-V3");
}

void bleSync_loop(unsigned long now) {
    if (now - _lastNotifyMs >= 2000) {
        _lastNotifyMs = now;
        updateStateValue(true);
    }
    if (!_phoneConnected && (now - _lastAdvCheckMs >= 15000)) {
        _lastAdvCheckMs = now;
        BLEDevice::startAdvertising();
    }
}

bool bleSync_isPhoneConnected() {
    return _phoneConnected;
}
