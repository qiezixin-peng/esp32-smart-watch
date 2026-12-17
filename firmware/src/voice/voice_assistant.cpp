#include "voice_assistant.h"
#include "../audio/audio.h"
#include "../ir/ir_remote.h"
#include "../netcfg/netcfg.h"
#include <WiFi.h>
#include <HTTPClient.h>
#include <ArduinoJson.h>
#include <esp_heap_caps.h>
#include <mbedtls/base64.h>
#include <string.h>

/* ==========================================================
 * 端云 AI 语音助手客户端（T-Watch V3 ◄──HTTP──► 自研协同后端）
 * 支持：
 *   1. PDM 麦克风录音直传 WAV 到后端 /api/voice/ask
 *   2. 快捷指令自然语言查询/控表（无需外网 LLM 密钥也可本地 NLU 闭环）
 *   3. 自动播放后端下发的提示音 WAV 并触发手表对应动作
 * ========================================================== */

extern bool wifiOk;
extern void saveHealthConfig(int hrHigh, int hrLow, int spo2Low, bool fallDetect);
extern int  gHrHighThresh, gHrLowThresh, gSpo2LowThresh;
extern bool gFallDetectEnabled;

static char     _status[32] = "待命中 · 点击说话";
static char     _transcript[96] = "可说：开空调 / 定闹钟 / 查心率";
static char     _reply[160] = "点击下方按钮开始语音协同";
static uint16_t _lastPeak = 0;

static void buildApiUrl(char* out, size_t outSize) {
    const WatchNetConfig& cfg = netcfg_get();
    uint16_t httpPort = (cfg.mqttPort == 1883 || cfg.mqttPort == 0) ? 3000 : cfg.mqttPort;
    snprintf(out, outSize, "http://%s:%u/api/voice/ask", cfg.mqttHost, httpPort);
}

static bool handleVoiceResponse(const String& jsonText) {
    JsonDocument doc;
    if (deserializeJson(doc, jsonText) != DeserializationError::Ok) {
        snprintf(_status, sizeof(_status), "响应解析失败");
        return false;
    }

    const char* tr = doc["transcript"] | "";
    const char* rp = doc["reply"] | "已完成处理";
    if (tr[0]) {
        strncpy(_transcript, tr, sizeof(_transcript) - 1);
        _transcript[sizeof(_transcript) - 1] = 0;
    }
    strncpy(_reply, rp, sizeof(_reply) - 1);
    _reply[sizeof(_reply) - 1] = 0;

    // 快速本地动作联动（不等 MQTT 周期即可立刻反馈）
    const char* actType = doc["action"]["type"] | "";
    if (strcmp(actType, "ir_send") == 0) {
        const char* target = doc["action"]["target"] | "";
        if (target[0]) ir_sendCommand(target);
    } else if (strcmp(actType, "set_threshold") == 0) {
        int hi = doc["action"]["patch"]["hr_high"] | gHrHighThresh;
        int lo = doc["action"]["patch"]["hr_low"] | gHrLowThresh;
        int sp = doc["action"]["patch"]["spo2_low"] | gSpo2LowThresh;
        saveHealthConfig(hi, lo, sp, gFallDetectEnabled);
    }

    // 播放后端合成的 WAV 语音提示音（优先解码进 PSRAM）
    const char* b64 = doc["audio_wav_b64"] | "";
    bool played = false;
    if (b64[0]) {
        size_t b64Len = strlen(b64);
        size_t maxOut = (b64Len * 3) / 4 + 8;
        uint8_t* wavBuf = psramFound() ? (uint8_t*)ps_malloc(maxOut) : (uint8_t*)malloc(maxOut);
        if (wavBuf) {
            size_t outLen = 0;
            int rc = mbedtls_base64_decode(wavBuf, maxOut, &outLen, (const unsigned char*)b64, b64Len);
            if (rc == 0 && outLen > 44) {
                played = audio_playWav(wavBuf, outLen);
            }
            free(wavBuf);
        }
    }
    if (!played) {
        audio_playTone(1046, 80, 45);
    }

    snprintf(_status, sizeof(_status), "AI 已应答");
    return true;
}

void voice_init() {
    snprintf(_status, sizeof(_status), "待命中 · 点击说话");
}

bool voice_recordAndAsk() {
    size_t wavLen = 0;
    uint16_t peak = 0;
    snprintf(_status, sizeof(_status), "正在录音 (2.5s)...");
    uint8_t* wavBuf = audio_recordWavPsram(2500, &wavLen, &peak);
    _lastPeak = peak;

    if (!wavBuf || wavLen <= 44) {
        snprintf(_status, sizeof(_status), "录音失败");
        if (wavBuf) free(wavBuf);
        return false;
    }

    if (!wifiOk || WiFi.status() != WL_CONNECTED) {
        free(wavBuf);
        snprintf(_status, sizeof(_status), "WiFi未连 · 仅本地可用");
        snprintf(_reply, sizeof(_reply), "麦克风采样峰值 %u，联网后可与后端AI交互", peak);
        audio_playTone(784, 90, 40);
        return false;
    }

    const WatchNetConfig& cfg = netcfg_get();
    if (strncmp(cfg.mqttHost, "YOUR_", 5) == 0 || !cfg.mqttHost[0]) {
        free(wavBuf);
        snprintf(_status, sizeof(_status), "未配置后端地址");
        return false;
    }

    char url[128];
    buildApiUrl(url, sizeof(url));
    snprintf(_status, sizeof(_status), "识别与思考中...");

    HTTPClient http;
    http.setTimeout(6000);
    if (!http.begin(url)) {
        free(wavBuf);
        snprintf(_status, sizeof(_status), "连接后端失败");
        return false;
    }
    http.addHeader("Content-Type", "audio/wav");
    int code = http.POST(wavBuf, wavLen);
    free(wavBuf);

    if (code != 200) {
        http.end();
        snprintf(_status, sizeof(_status), "HTTP %d", code);
        audio_playTone(520, 100, 40);
        return false;
    }

    String resp = http.getString();
    http.end();
    return handleVoiceResponse(resp);
}

bool voice_sendQuickPrompt(const char* textPrompt) {
    if (!textPrompt || !textPrompt[0]) return false;

    strncpy(_transcript, textPrompt, sizeof(_transcript) - 1);
    _transcript[sizeof(_transcript) - 1] = 0;

    if (!wifiOk || WiFi.status() != WL_CONNECTED) {
        snprintf(_status, sizeof(_status), "离线 · 请先连接WiFi");
        snprintf(_reply, sizeof(_reply), "请打开设备详情扫码配网后使用云端AI");
        audio_playTone(520, 90, 40);
        return false;
    }

    char url[128];
    buildApiUrl(url, sizeof(url));
    snprintf(_status, sizeof(_status), "请求AI中...");

    JsonDocument reqDoc;
    reqDoc["text"] = textPrompt;
    String reqBody;
    serializeJson(reqDoc, reqBody);

    HTTPClient http;
    http.setTimeout(5000);
    if (!http.begin(url)) {
        snprintf(_status, sizeof(_status), "连接失败");
        return false;
    }
    http.addHeader("Content-Type", "application/json");
    int code = http.POST(reqBody);
    if (code != 200) {
        http.end();
        snprintf(_status, sizeof(_status), "服务异常(%d)", code);
        return false;
    }

    String resp = http.getString();
    http.end();
    return handleVoiceResponse(resp);
}

const char* voice_getStatus()      { return _status; }
const char* voice_getTranscript()  { return _transcript; }
const char* voice_getReply()       { return _reply; }
uint16_t    voice_getLastMicPeak() { return _lastPeak; }
