#ifndef FALL_MODULE_H
#define FALL_MODULE_H

#include <Arduino.h>

/* ==========================================================
 * BMA423 跌倒检测三段式有限状态机（Stage 3 核心算法）
 * ==========================================================
 * 状态机原理：
 *   IDLE (0) ──[合加速度 < 0.55g 失重]──► FREEFALL (1, 600ms 观察窗)
 *      │                                     │
 *      │ [极剧烈撞击 > 3.10g]                │ [撞击峰值 > 2.40g]
 *      └───────────────► IMPACT (2) ◄────────┘
 *                            │
 *                [冲击后 1.2s~3.2s 保持静止姿态 ≥75%]
 *                            ▼
 *                      COUNTDOWN (3) ──[10 秒未取消]──► SOS (4)
 * ========================================================== */

#define FALL_STATE_IDLE       0
#define FALL_STATE_FREEFALL   1
#define FALL_STATE_IMPACT     2
#define FALL_STATE_COUNTDOWN  3
#define FALL_STATE_SOS        4

void  fall_init();
void  fall_feedSample(float ax, float ay, float az, unsigned long nowMs, bool enabled);
void  fall_tick(unsigned long nowMs);
void  fall_cancel();

int   fall_getState();
int   fall_getAlarmCode();                  // 0=正常, 1=防误触倒计时预警, 2=确认跌倒 SOS
int   fall_getCountdownSec(unsigned long nowMs);
float fall_getPeakImpactG();
bool  fall_takeStateChanged();

#endif
