#ifndef IR_REMOTE_MODULE_H
#define IR_REMOTE_MODULE_H

#include <Arduino.h>

// LilyGO T-Watch-2020 V3 顶部红外发射二极管引脚
#define TWATCH_IR_PIN 13

// 初始化顶部 38kHz 红外发射通道
void ir_init();

// 按语义指令发射对应红外编码（ac_on/ac_off/ac_temp_up/ac_temp_down/tv_power/fan_toggle）
bool ir_sendCommand(const char* target);

// 发射标准 NEC 38kHz 协议帧
void ir_sendNec(uint16_t addr, uint8_t cmd);

// 读取最近一次发射的目标名称与累计发射次数（用于 UI 状态反馈）
const char* ir_lastTarget();
uint32_t    ir_txCount();

#endif
