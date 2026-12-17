#ifndef AUDIO_MODULE_H
#define AUDIO_MODULE_H

#include <Arduino.h>

// LilyGO T-Watch-2020 V3 板载音频引脚
// MAX98357A I2S 功放扬声器
#define TWATCH_I2S_BCK   26
#define TWATCH_I2S_WS    25
#define TWATCH_I2S_DOUT  33

// SPM1423HM4H-B PDM 数字麦克风
#define TWATCH_MIC_CLK   0
#define TWATCH_MIC_DATA  2

void audio_init();

// 通过 MAX98357A 播放指定频率的短提示音（带平滑包络防止爆音）
void audio_playTone(uint16_t freqHz, uint16_t durationMs, uint8_t volumePct = 45);

// 闹钟/提醒悦耳和弦铃声
void audio_playAlarmChime();

// 跌倒 SOS 紧急双音警报
void audio_playSosSiren();

// 播放标准 16-bit PCM 单声道 WAV 缓冲区
bool audio_playWav(const uint8_t* wavBytes, size_t wavLen);

// 启用板载 PDM 麦克风录制 16kHz 16-bit 单声道 WAV，存入 8MB PSRAM（调用方负责 free()）
uint8_t* audio_recordWavPsram(uint16_t durationMs, size_t* outWavLen, uint16_t* outPeakLevel = nullptr);

#endif
