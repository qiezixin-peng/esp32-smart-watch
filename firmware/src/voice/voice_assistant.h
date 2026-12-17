#ifndef VOICE_ASSISTANT_MODULE_H
#define VOICE_ASSISTANT_MODULE_H

#include <Arduino.h>

void voice_init();

// 启动板载 SPM1423 录音 2.5s 并上传自研后端 /api/voice/ask，解析指令并扬声器播放回复
bool voice_recordAndAsk();

// 一键快捷自然语言测试（同样走自研后端 AI NLU 管线并返回语音提示）
bool voice_sendQuickPrompt(const char* textPrompt);

const char* voice_getStatus();
const char* voice_getTranscript();
const char* voice_getReply();
uint16_t    voice_getLastMicPeak();

#endif
