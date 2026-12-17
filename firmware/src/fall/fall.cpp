#include "fall.h"
#include <math.h>

/* 三段式跌倒判定阈值（单位：g） */
#define FALL_FREEFALL_G        0.55f    // 失重下限阈值
#define FALL_FREEFALL_WIN_MS   600UL    // 失重后等待撞击的观察窗
#define FALL_IMPACT_G          2.40f    // 失重伴随撞击阈值
#define FALL_DIRECT_IMPACT_G   3.10f    // 无明显长失重的剧烈重摔阈值
#define FALL_SETTLE_START_MS   1200UL   // 撞击后缓冲期（跳过晃动回弹）
#define FALL_SETTLE_END_MS     3200UL   // 静止姿态观察截止时间
#define FALL_STILL_TOL_G       0.28f    // 静止合加速度偏离 1g 的容差
#define FALL_COUNTDOWN_MS      10000UL  // 10 秒防误触倒计时

static int           _state = FALL_STATE_IDLE;
static unsigned long _freefallMs = 0;
static unsigned long _impactMs = 0;
static unsigned long _countdownStartMs = 0;
static float         _peakImpactG = 0.0f;
static int           _stableCnt = 0;
static int           _unstableCnt = 0;
static bool          _stateChanged = false;

static void setState(int next) {
    if (_state != next) {
        _state = next;
        if (next == FALL_STATE_COUNTDOWN || next == FALL_STATE_SOS || next == FALL_STATE_IDLE) {
            _stateChanged = true;
        }
    }
}

void fall_init() {
    _state = FALL_STATE_IDLE;
    _freefallMs = 0;
    _impactMs = 0;
    _countdownStartMs = 0;
    _peakImpactG = 0.0f;
    _stableCnt = 0;
    _unstableCnt = 0;
    _stateChanged = false;
    Serial.println("[FALL] BMA423 3-stage fall detection FSM initialized");
}

void fall_cancel() {
    if (_state != FALL_STATE_IDLE) {
        Serial.println("[FALL] Alert cancelled/reset -> IDLE");
        _peakImpactG = 0.0f;
        _stableCnt = 0;
        _unstableCnt = 0;
        setState(FALL_STATE_IDLE);
    }
}

void fall_feedSample(float ax, float ay, float az, unsigned long nowMs, bool enabled) {
    if (!enabled) {
        if (_state != FALL_STATE_IDLE) {
            fall_cancel();
        }
        return;
    }

    float mag = sqrtf(ax * ax + ay * ay + az * az);

    switch (_state) {
        case FALL_STATE_IDLE:
            if (mag < FALL_FREEFALL_G) {
                _freefallMs = nowMs;
                _peakImpactG = 0.0f;
                setState(FALL_STATE_FREEFALL);
            } else if (mag > FALL_DIRECT_IMPACT_G) {
                _impactMs = nowMs;
                _peakImpactG = mag;
                _stableCnt = 0;
                _unstableCnt = 0;
                setState(FALL_STATE_IMPACT);
                Serial.printf("[FALL] Direct impact %.2fg -> IMPACT\n", mag);
            }
            break;

        case FALL_STATE_FREEFALL:
            if (mag > FALL_IMPACT_G) {
                _impactMs = nowMs;
                _peakImpactG = mag;
                _stableCnt = 0;
                _unstableCnt = 0;
                setState(FALL_STATE_IMPACT);
                Serial.printf("[FALL] Freefall+Impact %.2fg -> IMPACT\n", mag);
            } else if (nowMs - _freefallMs > FALL_FREEFALL_WIN_MS) {
                setState(FALL_STATE_IDLE);
            }
            break;

        case FALL_STATE_IMPACT: {
            unsigned long elapsed = nowMs - _impactMs;
            if (elapsed <= 400UL && mag > _peakImpactG) {
                _peakImpactG = mag;
            }
            if (elapsed < FALL_SETTLE_START_MS) {
                break;
            }
            if (fabsf(mag - 1.0f) < FALL_STILL_TOL_G) {
                _stableCnt++;
            } else {
                _unstableCnt++;
            }
            int total = _stableCnt + _unstableCnt;
            if ((elapsed >= 2500UL && _stableCnt >= 40 && _unstableCnt <= 3) || elapsed >= FALL_SETTLE_END_MS) {
                if (total >= 10 && (_stableCnt * 100 / total) >= 75) {
                    _countdownStartMs = nowMs;
                    setState(FALL_STATE_COUNTDOWN);
                    Serial.printf("[FALL] Confirmed static posture (%d/%d), peak=%.2fg -> 10s COUNTDOWN\n",
                                  _stableCnt, total, _peakImpactG);
                } else {
                    Serial.printf("[FALL] Posture active (%d/%d), ignore false trigger -> IDLE\n",
                                  _stableCnt, total);
                    setState(FALL_STATE_IDLE);
                }
            }
            break;
        }

        case FALL_STATE_COUNTDOWN:
            if (nowMs - _countdownStartMs >= FALL_COUNTDOWN_MS) {
                setState(FALL_STATE_SOS);
                Serial.println("[FALL] Countdown expired -> SOS!");
            }
            break;

        case FALL_STATE_SOS:
        default:
            break;
    }
}

void fall_tick(unsigned long nowMs) {
    if (_state == FALL_STATE_COUNTDOWN && (nowMs - _countdownStartMs >= FALL_COUNTDOWN_MS)) {
        setState(FALL_STATE_SOS);
        Serial.println("[FALL] Countdown expired (tick) -> SOS!");
    }
}

int fall_getState() {
    return _state;
}

int fall_getAlarmCode() {
    if (_state == FALL_STATE_COUNTDOWN) return 1;
    if (_state == FALL_STATE_SOS) return 2;
    return 0;
}

int fall_getCountdownSec(unsigned long nowMs) {
    if (_state != FALL_STATE_COUNTDOWN) return 0;
    unsigned long elapsed = (nowMs >= _countdownStartMs) ? (nowMs - _countdownStartMs) : 0;
    if (elapsed >= FALL_COUNTDOWN_MS) return 0;
    return (int)((FALL_COUNTDOWN_MS - elapsed + 999UL) / 1000UL);
}

float fall_getPeakImpactG() {
    return _peakImpactG;
}

bool fall_takeStateChanged() {
    bool v = _stateChanged;
    _stateChanged = false;
    return v;
}
