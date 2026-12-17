#ifndef BLE_SYNC_MODULE_H
#define BLE_SYNC_MODULE_H

#include <Arduino.h>

// 微信小程序「户外蓝牙直连模式」与 T-Watch V3 通信的独立 GATT Service / Characteristics UUID
#define TWATCH_SYNC_SERVICE_UUID "c3d4e5f6-a7b8-9012-cdef-123456789012"
#define TWATCH_SYNC_STATE_UUID   "d4e5f6a7-b8c9-0123-def0-234567890123"
#define TWATCH_SYNC_CMD_UUID     "e5f6a7b8-c9d0-1234-ef01-345678901234"

// 在 BLEDevice::init("TWatch-V3") 之后调用，挂载与 C3 传感器扫描共存的 BLE Peripheral 服务
void bleSync_init();

// 周期维护（每 2 秒刷新状态特征并通过 Notify 推送到已连接手机小程序）
void bleSync_loop(unsigned long now);

bool bleSync_isPhoneConnected();

#endif
