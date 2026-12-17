#ifndef C3_BATTERY_H
#define C3_BATTERY_H

#include <Arduino.h>

/*
 * BatteryMonitor 类 — ESP32-C3 锂电池电量分压采样（Stage 3）
 * ============================================================
 * 硬件接线（可选扩展）：
 *   BAT+ ──[100kΩ]──┬──[100kΩ]── GND
 *                   └── GPIO0 (ADC1_CH0)
 *
 * 兼容保护：
 *   - 若当前尚未接分压电路（纯 USB 插线调试，ADC < 500mV），自动回退返回 100%
 *   - 接入 100k+100k 分压电阻后，自动做 8 次滑动平均并线性映射 3300~4200mV → 0~100%
 */

#ifndef C3_BAT_ADC_PIN
#define C3_BAT_ADC_PIN 0
#endif

class BatteryMonitor {
public:
    BatteryMonitor(uint8_t pin = C3_BAT_ADC_PIN) : _pin(pin), _lastMv(0) {}

    void begin() {
        pinMode(_pin, INPUT);
        analogReadResolution(12);
        analogSetPinAttenuation(_pin, ADC_11db);
    }

    int readPercent() {
        uint32_t sumMv = 0;
        for (int i = 0; i < 8; i++) {
            sumMv += analogReadMilliVolts(_pin);
            delayMicroseconds(200);
        }
        int batMv = (int)((sumMv / 8) * 2);
        _lastMv = batMv;

        // 未接分压采样电路（USB 裸调试）时保持返回 100%
        if (batMv < 500) return 100;
        if (batMv >= 4200) return 100;
        if (batMv <= 3300) return 0;
        return (batMv - 3300) * 100 / (4200 - 3300);
    }

    int readVoltageMv() const { return _lastMv; }

private:
    uint8_t _pin;
    int _lastMv;
};

#endif
