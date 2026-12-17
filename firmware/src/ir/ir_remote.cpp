#include "ir_remote.h"
#include <string.h>

/* ==========================================================
 * T-Watch V3 顶部红外发射驱动（GPIO 13，38kHz 载波）
 * 兼容 Arduino-ESP32 v2.x 与 v3.x LEDC API，零第三方库依赖
 * ========================================================== */

#define IR_CARRIER_HZ   38000
#define IR_PWM_CHANNEL  6
#define IR_PWM_RES_BITS 8
#define IR_DUTY_ON      85   // 约 33% 占空比，兼顾发射距离与 LED 功耗

static bool     _irInited = false;
static char     _lastTarget[24] = "未发射";
static uint32_t _txCount = 0;

static void irCarrierOn() {
#if defined(ESP_ARDUINO_VERSION_MAJOR) && ESP_ARDUINO_VERSION_MAJOR >= 3
    ledcWrite(TWATCH_IR_PIN, IR_DUTY_ON);
#else
    ledcWrite(IR_PWM_CHANNEL, IR_DUTY_ON);
#endif
}

static void irCarrierOff() {
#if defined(ESP_ARDUINO_VERSION_MAJOR) && ESP_ARDUINO_VERSION_MAJOR >= 3
    ledcWrite(TWATCH_IR_PIN, 0);
#else
    ledcWrite(IR_PWM_CHANNEL, 0);
#endif
}

static void irMark(uint16_t us) {
    irCarrierOn();
    delayMicroseconds(us);
    irCarrierOff();
}

static void irSpace(uint16_t us) {
    irCarrierOff();
    delayMicroseconds(us);
}

void ir_init() {
    if (_irInited) return;
#if defined(ESP_ARDUINO_VERSION_MAJOR) && ESP_ARDUINO_VERSION_MAJOR >= 3
    ledcAttach(TWATCH_IR_PIN, IR_CARRIER_HZ, IR_PWM_RES_BITS);
#else
    ledcSetup(IR_PWM_CHANNEL, IR_CARRIER_HZ, IR_PWM_RES_BITS);
    ledcAttachPin(TWATCH_IR_PIN, IR_PWM_CHANNEL);
#endif
    irCarrierOff();
    _irInited = true;
    Serial.println("[IR] Initialized GPIO13 @ 38kHz");
}

void ir_sendNec(uint16_t addr, uint8_t cmd) {
    if (!_irInited) ir_init();

    // 32 位完整 NEC 帧：[addrLow, addrHigh, cmd, ~cmd]（LSB 先发）
    uint32_t frame = ((uint32_t)(addr & 0xFFFF)) |
                     ((uint32_t)cmd << 16) |
                     ((uint32_t)((uint8_t)~cmd) << 24);

    // 引导码：9ms 载波 + 4.5ms 空闲
    irMark(9000);
    irSpace(4500);

    for (int i = 0; i < 32; i++) {
        irMark(560);
        if ((frame >> i) & 0x01) {
            irSpace(1690);
        } else {
            irSpace(560);
        }
    }

    // 结束位
    irMark(560);
    irCarrierOff();
}

struct IrPreset {
    const char* key;
    const char* label;
    uint16_t    addr;
    uint8_t     cmd;
};

static const IrPreset kIrPresets[] = {
    { "ac_on",        "空调开启", 0x01FE, 0x48 },
    { "ac_off",       "空调关闭", 0x01FE, 0x58 },
    { "ac_temp_up",   "温度调高", 0x01FE, 0x78 },
    { "ac_temp_down", "温度调低", 0x01FE, 0xF8 },
    { "tv_power",     "电视电源", 0x04FB, 0x08 },
    { "fan_toggle",   "风扇开关", 0x807F, 0x1A }
};

bool ir_sendCommand(const char* target) {
    if (!target || !target[0]) return false;

    for (size_t i = 0; i < sizeof(kIrPresets) / sizeof(kIrPresets[0]); i++) {
        if (strcmp(target, kIrPresets[i].key) == 0) {
            ir_sendNec(kIrPresets[i].addr, kIrPresets[i].cmd);
            delay(40);
            ir_sendNec(kIrPresets[i].addr, kIrPresets[i].cmd);  // 连发 1 帧提升接收稳定度
            strncpy(_lastTarget, kIrPresets[i].label, sizeof(_lastTarget) - 1);
            _lastTarget[sizeof(_lastTarget) - 1] = 0;
            _txCount++;
            Serial.printf("[IR] Sent preset=%s (0x%04X:0x%02X) count=%lu\n",
                          target, kIrPresets[i].addr, kIrPresets[i].cmd, (unsigned long)_txCount);
            return true;
        }
    }

    // 自定义指令兜底编码（确保扩展指令也可触发顶部 38kHz 发射）
    uint8_t hash = 0;
    for (size_t i = 0; target[i]; i++) hash = (uint8_t)(hash * 31 + (uint8_t)target[i]);
    ir_sendNec(0x00FF, hash);
    strncpy(_lastTarget, target, sizeof(_lastTarget) - 1);
    _lastTarget[sizeof(_lastTarget) - 1] = 0;
    _txCount++;
    Serial.printf("[IR] Sent custom target=%s cmd=0x%02X\n", target, hash);
    return false;
}

const char* ir_lastTarget() { return _lastTarget; }
uint32_t    ir_txCount()    { return _txCount; }
