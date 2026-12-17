#include "offline_queue.h"
#include <LittleFS.h>
#include <FS.h>

static bool _fsReady = false;
static int  _pendingCount = 0;

static int countLinesInFile() {
    if (!_fsReady || !LittleFS.exists(OFFLINE_QUEUE_FILE)) return 0;
    File f = LittleFS.open(OFFLINE_QUEUE_FILE, FILE_READ);
    if (!f) return 0;
    int cnt = 0;
    while (f.available()) {
        String line = f.readStringUntil('\n');
        line.trim();
        if (line.length() > 0) cnt++;
    }
    f.close();
    return cnt;
}

bool offline_init() {
    if (!LittleFS.begin(true)) {
        Serial.println("[OFFLINE] LittleFS mount failed");
        _fsReady = false;
        _pendingCount = 0;
        return false;
    }
    _fsReady = true;
    _pendingCount = countLinesInFile();
    Serial.printf("[OFFLINE] LittleFS queue ready, pending=%d\n", _pendingCount);
    return true;
}

int offline_pendingCount() {
    return _pendingCount;
}

bool offline_enqueue(const char* jsonLine) {
    if (!_fsReady || !jsonLine || !jsonLine[0]) return false;

    // 达到环形上限时丢弃最旧记录，只保留最新 (OFFLINE_QUEUE_MAX - 1) 条再追加
    if (_pendingCount >= OFFLINE_QUEUE_MAX && LittleFS.exists(OFFLINE_QUEUE_FILE)) {
        File in = LittleFS.open(OFFLINE_QUEUE_FILE, FILE_READ);
        File out = LittleFS.open(OFFLINE_QUEUE_TMP, FILE_WRITE);
        if (in && out) {
            int skip = (_pendingCount - OFFLINE_QUEUE_MAX) + 1;
            int kept = 0;
            while (in.available()) {
                String line = in.readStringUntil('\n');
                line.trim();
                if (line.length() == 0) continue;
                if (skip > 0) {
                    skip--;
                    continue;
                }
                out.println(line);
                kept++;
            }
            out.println(jsonLine);
            kept++;
            in.close();
            out.close();
            LittleFS.remove(OFFLINE_QUEUE_FILE);
            LittleFS.rename(OFFLINE_QUEUE_TMP, OFFLINE_QUEUE_FILE);
            _pendingCount = kept;
            Serial.printf("[OFFLINE] Queue rotated, pending=%d\n", _pendingCount);
            return true;
        }
        if (in) in.close();
        if (out) out.close();
    }

    File f = LittleFS.open(OFFLINE_QUEUE_FILE, FILE_APPEND);
    if (!f) {
        f = LittleFS.open(OFFLINE_QUEUE_FILE, FILE_WRITE);
    }
    if (!f) {
        Serial.println("[OFFLINE] Open queue file failed");
        return false;
    }
    f.println(jsonLine);
    f.close();
    _pendingCount++;
    Serial.printf("[OFFLINE] Enqueued record, pending=%d\n", _pendingCount);
    return true;
}

int offline_flushStep(PubSubClient& mqttClient, int maxBatch) {
    if (!_fsReady || _pendingCount <= 0 || !mqttClient.connected()) return 0;
    if (!LittleFS.exists(OFFLINE_QUEUE_FILE)) {
        _pendingCount = 0;
        return 0;
    }

    File in = LittleFS.open(OFFLINE_QUEUE_FILE, FILE_READ);
    if (!in) return 0;

    int sent = 0;
    int remaining = 0;
    bool publishFailed = false;
    File tmpOut;
    bool tmpOpened = false;

    while (in.available()) {
        String line = in.readStringUntil('\n');
        line.trim();
        if (line.length() == 0) continue;

        if (!publishFailed && sent < maxBatch) {
            if (mqttClient.publish("attributes", line.c_str())) {
                sent++;
                continue;
            }
            publishFailed = true;
        }

        if (!tmpOpened) {
            tmpOut = LittleFS.open(OFFLINE_QUEUE_TMP, FILE_WRITE);
            tmpOpened = true;
        }
        if (tmpOut) {
            tmpOut.println(line);
            remaining++;
        }
    }

    in.close();
    if (tmpOpened && tmpOut) {
        tmpOut.close();
    }

    if (sent == 0) {
        if (tmpOpened && LittleFS.exists(OFFLINE_QUEUE_TMP)) {
            LittleFS.remove(OFFLINE_QUEUE_TMP);
        }
        return 0;
    }

    LittleFS.remove(OFFLINE_QUEUE_FILE);
    if (remaining > 0 && LittleFS.exists(OFFLINE_QUEUE_TMP)) {
        LittleFS.rename(OFFLINE_QUEUE_TMP, OFFLINE_QUEUE_FILE);
    } else if (LittleFS.exists(OFFLINE_QUEUE_TMP)) {
        LittleFS.remove(OFFLINE_QUEUE_TMP);
    }

    _pendingCount = remaining;
    Serial.printf("[OFFLINE] Replayed %d record(s), remaining=%d\n", sent, _pendingCount);
    return sent;
}

void offline_clear() {
    if (_fsReady && LittleFS.exists(OFFLINE_QUEUE_FILE)) {
        LittleFS.remove(OFFLINE_QUEUE_FILE);
    }
    if (_fsReady && LittleFS.exists(OFFLINE_QUEUE_TMP)) {
        LittleFS.remove(OFFLINE_QUEUE_TMP);
    }
    _pendingCount = 0;
}
