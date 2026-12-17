#include "audio.h"
#include "../power/power.h"
#include <driver/i2s.h>
#include <esp_heap_caps.h>
#include <math.h>
#include <string.h>

/* ==========================================================
 * T-Watch V3 I2S 扬声器（MAX98357A）与 PDM 麦克风（SPM1423）驱动
 * 设计要点：
 *   1. TX 扬声器与 RX 麦克风共享 I2S_NUM_0，切换前自动彻底卸载旧驱动
 *   2. 空闲时释放 AXP202 LDO4 音频功放供电与 I2S DMA 队列，实现零待机底噪与零额外耗电
 *   3. 录音缓冲优先分配至 8MB PSRAM，避免挤占内部 SRAM 导致 WiFi/MQTT 内存紧张
 * ========================================================== */

enum AudioMode {
    AUDIO_MODE_IDLE = 0,
    AUDIO_MODE_TX   = 1,
    AUDIO_MODE_RX   = 2
};

static AudioMode     _audioMode = AUDIO_MODE_IDLE;
static uint32_t      _txSampleRate = 16000;
static unsigned long _lastChimeMs = 0;

static void setAudioAmpPower(bool on) {
    uint8_t axpId = readAXP(0x03);
    if (axpId != 0x41) return;

    if (on) {
        // 确保 LDO4 输出设为 3.3V（0x28 低 3 位通常用于 LDO4/LDO2 档位，开启 0x12 bit3 与 bit6）
        uint8_t ctl = readAXP(0x12);
        writeAXP(0x12, ctl | 0x48);
    } else {
        // 仅关闭 LDO4（bit3），保持 LDO2（bit2 屏幕与触摸）常通
        uint8_t ctl = readAXP(0x12);
        writeAXP(0x12, (ctl & ~0x08) | 0x04);
    }
}

static void releaseI2sDriver() {
    if (_audioMode != AUDIO_MODE_IDLE) {
        i2s_driver_uninstall(I2S_NUM_0);
        _audioMode = AUDIO_MODE_IDLE;
    }
    setAudioAmpPower(false);
}

static bool enterTxMode(uint32_t sampleRate) {
    if (_audioMode == AUDIO_MODE_TX && _txSampleRate == sampleRate) {
        setAudioAmpPower(true);
        return true;
    }
    releaseI2sDriver();

    setAudioAmpPower(true);
    i2s_config_t cfg = {};
    cfg.mode = (i2s_mode_t)(I2S_MODE_MASTER | I2S_MODE_TX);
    cfg.sample_rate = sampleRate;
    cfg.bits_per_sample = I2S_BITS_PER_SAMPLE_16BIT;
    cfg.channel_format = I2S_CHANNEL_FMT_ONLY_LEFT;
    cfg.communication_format = I2S_COMM_FORMAT_STAND_I2S;
    cfg.intr_alloc_flags = 0;
    cfg.dma_buf_count = 6;
    cfg.dma_buf_len = 256;
    cfg.use_apll = false;
    cfg.tx_desc_auto_clear = true;

    if (i2s_driver_install(I2S_NUM_0, &cfg, 0, NULL) != ESP_OK) {
        Serial.println("[AUDIO] I2S TX install failed");
        setAudioAmpPower(false);
        return false;
    }

    i2s_pin_config_t pins = {};
    pins.bck_io_num = TWATCH_I2S_BCK;
    pins.ws_io_num = TWATCH_I2S_WS;
    pins.data_out_num = TWATCH_I2S_DOUT;
    pins.data_in_num = I2S_PIN_NO_CHANGE;

    if (i2s_set_pin(I2S_NUM_0, &pins) != ESP_OK) {
        Serial.println("[AUDIO] I2S TX set pin failed");
        i2s_driver_uninstall(I2S_NUM_0);
        setAudioAmpPower(false);
        return false;
    }

    _txSampleRate = sampleRate;
    _audioMode = AUDIO_MODE_TX;
    return true;
}

static bool enterRxPdmMode(uint32_t sampleRate) {
    releaseI2sDriver();

    i2s_config_t cfg = {};
    cfg.mode = (i2s_mode_t)(I2S_MODE_MASTER | I2S_MODE_RX | I2S_MODE_PDM);
    cfg.sample_rate = sampleRate;
    cfg.bits_per_sample = I2S_BITS_PER_SAMPLE_16BIT;
    cfg.channel_format = I2S_CHANNEL_FMT_ONLY_LEFT;
    cfg.communication_format = I2S_COMM_FORMAT_STAND_I2S;
    cfg.intr_alloc_flags = 0;
    cfg.dma_buf_count = 6;
    cfg.dma_buf_len = 256;
    cfg.use_apll = false;

    if (i2s_driver_install(I2S_NUM_0, &cfg, 0, NULL) != ESP_OK) {
        Serial.println("[AUDIO] PDM RX install failed");
        return false;
    }

    i2s_pin_config_t pins = {};
    pins.bck_io_num = I2S_PIN_NO_CHANGE;
    pins.ws_io_num = TWATCH_MIC_CLK;
    pins.data_out_num = I2S_PIN_NO_CHANGE;
    pins.data_in_num = TWATCH_MIC_DATA;

    if (i2s_set_pin(I2S_NUM_0, &pins) != ESP_OK) {
        Serial.println("[AUDIO] PDM RX set pin failed");
        i2s_driver_uninstall(I2S_NUM_0);
        return false;
    }

    _audioMode = AUDIO_MODE_RX;
    return true;
}

void audio_init() {
    setAudioAmpPower(false);
    _audioMode = AUDIO_MODE_IDLE;
    Serial.println("[AUDIO] Ready (MAX98357A TX + SPM1423 PDM RX, power-gated idle)");
}

static void streamSineTone(uint16_t freqHz, uint16_t durationMs, uint8_t volumePct) {
    const uint32_t sr = 16000;
    uint32_t totalSamples = (sr * durationMs) / 1000;
    if (totalSamples < 64) totalSamples = 64;
    if (volumePct > 90) volumePct = 90;

    const float amp = 32000.0f * ((float)volumePct / 100.0f);
    const float phaseInc = 2.0f * 3.14159265f * (float)freqHz / (float)sr;
    const uint32_t rampSamples = (sr * 6) / 1000;  // 6ms 淡入淡出消除爆音

    int16_t chunk[256];
    float phase = 0.0f;
    uint32_t sent = 0;

    while (sent < totalSamples) {
        uint32_t n = totalSamples - sent;
        if (n > 256) n = 256;
        for (uint32_t i = 0; i < n; i++) {
            uint32_t idx = sent + i;
            float env = 1.0f;
            if (idx < rampSamples) {
                env = (float)idx / (float)rampSamples;
            } else if (totalSamples - idx < rampSamples) {
                env = (float)(totalSamples - idx) / (float)rampSamples;
            }
            chunk[i] = (int16_t)(sinf(phase) * amp * env);
            phase += phaseInc;
            if (phase >= 6.2831853f) phase -= 6.2831853f;
        }
        size_t written = 0;
        i2s_write(I2S_NUM_0, chunk, n * sizeof(int16_t), &written, portMAX_DELAY);
        sent += n;
    }
}

void audio_playTone(uint16_t freqHz, uint16_t durationMs, uint8_t volumePct) {
    if (!enterTxMode(16000)) return;
    streamSineTone(freqHz, durationMs, volumePct);
    releaseI2sDriver();
}

void audio_playAlarmChime() {
    unsigned long now = millis();
    if (now - _lastChimeMs < 1200) return;
    _lastChimeMs = now;
    if (!enterTxMode(16000)) return;
    streamSineTone(1046, 70, 50);  // C6
    streamSineTone(1318, 70, 50);  // E6
    releaseI2sDriver();
}

void audio_playSosSiren() {
    if (!enterTxMode(16000)) return;
    for (int i = 0; i < 2; i++) {
        streamSineTone(880, 120, 65);
        streamSineTone(1320, 120, 65);
    }
    releaseI2sDriver();
}

static uint32_t readLe32(const uint8_t* p) {
    return (uint32_t)p[0] | ((uint32_t)p[1] << 8) | ((uint32_t)p[2] << 16) | ((uint32_t)p[3] << 24);
}

static uint16_t readLe16(const uint8_t* p) {
    return (uint16_t)p[0] | ((uint16_t)p[1] << 8);
}

bool audio_playWav(const uint8_t* wavBytes, size_t wavLen) {
    if (!wavBytes || wavLen <= 44) return false;
    if (memcmp(wavBytes, "RIFF", 4) != 0 || memcmp(wavBytes + 8, "WAVE", 4) != 0) {
        return false;
    }

    uint16_t channels = readLe16(wavBytes + 22);
    uint32_t sampleRate = readLe32(wavBytes + 24);
    uint16_t bitsPerSample = readLe16(wavBytes + 34);
    if (channels != 1 || bitsPerSample != 16 || sampleRate < 4000 || sampleRate > 48000) {
        return false;
    }

    size_t pos = 12;
    const uint8_t* pcmPtr = nullptr;
    size_t pcmBytes = 0;
    while (pos + 8 <= wavLen) {
        uint32_t chunkSize = readLe32(wavBytes + pos + 4);
        if (memcmp(wavBytes + pos, "data", 4) == 0) {
            pcmPtr = wavBytes + pos + 8;
            pcmBytes = min((size_t)chunkSize, wavLen - (pos + 8));
            break;
        }
        pos += 8 + chunkSize;
    }
    if (!pcmPtr || pcmBytes < 2) return false;

    if (!enterTxMode(sampleRate)) return false;

    size_t offset = 0;
    while (offset < pcmBytes) {
        size_t chunk = min((size_t)512, pcmBytes - offset);
        size_t written = 0;
        i2s_write(I2S_NUM_0, pcmPtr + offset, chunk, &written, portMAX_DELAY);
        offset += chunk;
    }
    releaseI2sDriver();
    return true;
}

static void writeLe16(uint8_t* p, uint16_t v) {
    p[0] = (uint8_t)(v & 0xFF);
    p[1] = (uint8_t)((v >> 8) & 0xFF);
}

static void writeLe32(uint8_t* p, uint32_t v) {
    p[0] = (uint8_t)(v & 0xFF);
    p[1] = (uint8_t)((v >> 8) & 0xFF);
    p[2] = (uint8_t)((v >> 16) & 0xFF);
    p[3] = (uint8_t)((v >> 24) & 0xFF);
}

uint8_t* audio_recordWavPsram(uint16_t durationMs, size_t* outWavLen, uint16_t* outPeakLevel) {
    if (durationMs < 300) durationMs = 300;
    if (durationMs > 5000) durationMs = 5000;

    const uint32_t sr = 16000;
    const size_t sampleCount = (size_t)((sr * durationMs) / 1000);
    const size_t pcmSize = sampleCount * sizeof(int16_t);
    const size_t wavSize = 44 + pcmSize;

    uint8_t* wavBuf = psramFound()
        ? (uint8_t*)ps_malloc(wavSize)
        : (uint8_t*)malloc(wavSize);
    if (!wavBuf) {
        Serial.println("[AUDIO] PSRAM alloc failed for recording");
        return nullptr;
    }

    if (!enterRxPdmMode(sr)) {
        free(wavBuf);
        return nullptr;
    }

    // 丢弃前 40ms PDM 滤波稳定采样，防止起始爆音
    int16_t warm[256];
    for (int w = 0; w < 3; w++) {
        size_t bytesRead = 0;
        i2s_read(I2S_NUM_0, warm, sizeof(warm), &bytesRead, portMAX_DELAY);
    }

    int16_t* pcm = (int16_t*)(wavBuf + 44);
    size_t capturedSamples = 0;
    int64_t sum = 0;
    while (capturedSamples < sampleCount) {
        size_t wantBytes = min((size_t)512, (sampleCount - capturedSamples) * sizeof(int16_t));
        size_t bytesRead = 0;
        i2s_read(I2S_NUM_0, pcm + capturedSamples, wantBytes, &bytesRead, portMAX_DELAY);
        size_t gotSamples = bytesRead / sizeof(int16_t);
        if (gotSamples == 0) break;
        for (size_t i = 0; i < gotSamples; i++) {
            sum += pcm[capturedSamples + i];
        }
        capturedSamples += gotSamples;
    }
    releaseI2sDriver();

    // 去直流偏置 + 2x 安全增益
    int32_t dcOffset = capturedSamples > 0 ? (int32_t)(sum / (int64_t)capturedSamples) : 0;
    uint16_t peak = 0;
    for (size_t i = 0; i < capturedSamples; i++) {
        int32_t v = ((int32_t)pcm[i] - dcOffset) * 2;
        if (v > 32767) v = 32767;
        if (v < -32768) v = -32768;
        pcm[i] = (int16_t)v;
        uint16_t av = (uint16_t)(v < 0 ? -v : v);
        if (av > peak) peak = av;
    }

    const uint32_t realPcmSize = (uint32_t)(capturedSamples * sizeof(int16_t));
    memcpy(wavBuf + 0, "RIFF", 4);
    writeLe32(wavBuf + 4, 36 + realPcmSize);
    memcpy(wavBuf + 8, "WAVE", 4);
    memcpy(wavBuf + 12, "fmt ", 4);
    writeLe32(wavBuf + 16, 16);
    writeLe16(wavBuf + 20, 1);        // PCM
    writeLe16(wavBuf + 22, 1);        // Mono
    writeLe32(wavBuf + 24, sr);       // 16kHz
    writeLe32(wavBuf + 28, sr * 2);   // ByteRate
    writeLe16(wavBuf + 32, 2);        // BlockAlign
    writeLe16(wavBuf + 34, 16);       // BitsPerSample
    memcpy(wavBuf + 36, "data", 4);
    writeLe32(wavBuf + 40, realPcmSize);

    if (outWavLen) *outWavLen = 44 + realPcmSize;
    if (outPeakLevel) *outPeakLevel = peak;
    Serial.printf("[AUDIO] Recorded %u bytes WAV (peak=%u)\n", (unsigned int)(44 + realPcmSize), peak);
    return wavBuf;
}
