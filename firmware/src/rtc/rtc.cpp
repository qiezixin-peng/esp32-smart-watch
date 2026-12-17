#include "rtc.h"
#include <Wire.h>
#include <time.h>
#include <sys/time.h>
#include <stdlib.h>

static bool _rtcAvail = false;

static uint8_t bcd2dec(uint8_t v) {
    return (uint8_t)(((v >> 4) * 10) + (v & 0x0F));
}

static uint8_t dec2bcd(uint8_t v) {
    return (uint8_t)(((v / 10) << 4) | (v % 10));
}

bool rtc_init() {
    Wire1.beginTransmission(PCF8563_I2C_ADDR);
    if (Wire1.endTransmission() != 0) {
        _rtcAvail = false;
        Serial.println("[RTC] PCF8563 not found at 0x51");
        return false;
    }

    // 清控制寄存器 1 的 STOP/TEST 位，确保时钟正常走字
    Wire1.beginTransmission(PCF8563_I2C_ADDR);
    Wire1.write(0x00);
    Wire1.write(0x00);
    Wire1.endTransmission();

    _rtcAvail = true;
    Serial.println("[RTC] PCF8563 detected OK (0x51)");
    return true;
}

bool rtc_isAvailable() {
    return _rtcAvail;
}

bool rtc_syncToSystem() {
    if (!_rtcAvail) return false;

    Wire1.beginTransmission(PCF8563_I2C_ADDR);
    Wire1.write(0x02);
    if (Wire1.endTransmission(false) != 0) return false;

    int got = Wire1.requestFrom((int)PCF8563_I2C_ADDR, 7);
    if (got != 7) return false;

    uint8_t buf[7];
    for (int i = 0; i < 7; i++) {
        buf[i] = Wire1.read();
    }

    // VL (bit 7 of seconds) == 1 表示纽扣电池掉电过，时间不可信
    if (buf[0] & 0x80) {
        Serial.println("[RTC] VL flag set, waiting for NTP");
        return false;
    }

    uint8_t sec   = bcd2dec(buf[0] & 0x7F);
    uint8_t min   = bcd2dec(buf[1] & 0x7F);
    uint8_t hour  = bcd2dec(buf[2] & 0x3F);
    uint8_t day   = bcd2dec(buf[3] & 0x3F);
    uint8_t month = bcd2dec(buf[5] & 0x1F);
    int     year  = 2000 + bcd2dec(buf[6]);

    if (year < 2024 || year > 2099 || month < 1 || month > 12 ||
        day < 1 || day > 31 || hour > 23 || min > 59 || sec > 59) {
        Serial.printf("[RTC] Invalid RTC datetime: %04d-%02d-%02d %02d:%02d:%02d\n",
                      year, month, day, hour, min, sec);
        return false;
    }

    setenv("TZ", "CST-8", 1);
    tzset();

    struct tm tmv;
    memset(&tmv, 0, sizeof(tmv));
    tmv.tm_year = year - 1900;
    tmv.tm_mon  = month - 1;
    tmv.tm_mday = day;
    tmv.tm_hour = hour;
    tmv.tm_min  = min;
    tmv.tm_sec  = sec;
    tmv.tm_isdst = 0;

    time_t epoch = mktime(&tmv);
    if (epoch < 1700000000) return false;

    struct timeval tv;
    tv.tv_sec = epoch;
    tv.tv_usec = 0;
    settimeofday(&tv, nullptr);

    Serial.printf("[RTC] System clock synced from PCF8563: %04d-%02d-%02d %02d:%02d:%02d\n",
                  year, month, day, hour, min, sec);
    return true;
}

bool rtc_writeFromSystem() {
    if (!_rtcAvail) return false;

    time_t now = time(nullptr);
    if (now < 1700000000) return false;

    setenv("TZ", "CST-8", 1);
    tzset();
    struct tm tmv;
    localtime_r(&now, &tmv);

    int year = tmv.tm_year + 1900;
    if (year < 2000 || year > 2099) return false;

    Wire1.beginTransmission(PCF8563_I2C_ADDR);
    Wire1.write(0x02);
    Wire1.write(dec2bcd((uint8_t)tmv.tm_sec) & 0x7F);   // 清 VL 位
    Wire1.write(dec2bcd((uint8_t)tmv.tm_min));
    Wire1.write(dec2bcd((uint8_t)tmv.tm_hour));
    Wire1.write(dec2bcd((uint8_t)tmv.tm_mday));
    Wire1.write((uint8_t)(tmv.tm_wday & 0x07));
    Wire1.write(dec2bcd((uint8_t)(tmv.tm_mon + 1)) & 0x1F);
    Wire1.write(dec2bcd((uint8_t)(year - 2000)));
    if (Wire1.endTransmission() != 0) {
        Serial.println("[RTC] Write PCF8563 failed");
        return false;
    }

    Serial.printf("[RTC] PCF8563 calibrated to %04d-%02d-%02d %02d:%02d:%02d\n",
                  year, tmv.tm_mon + 1, tmv.tm_mday, tmv.tm_hour, tmv.tm_min, tmv.tm_sec);
    return true;
}
