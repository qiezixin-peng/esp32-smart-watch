#ifndef RTC_MODULE_H
#define RTC_MODULE_H

#include <Arduino.h>

/* ==========================================================
 * PCF8563 硬件实时时钟模块（挂在 Wire1，I2C 地址 0x51）
 * ==========================================================
 * 作用：
 *   1. 开机无网络时从主板独立电池供电的 RTC 芯片读取精确时间
 *   2. NTP 联网校时成功后把最新时间写回 PCF8563 校准
 * ========================================================== */

#define PCF8563_I2C_ADDR 0x51

bool rtc_init();
bool rtc_isAvailable();
bool rtc_syncToSystem();
bool rtc_writeFromSystem();

#endif
