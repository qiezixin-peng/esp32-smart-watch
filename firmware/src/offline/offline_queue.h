#ifndef OFFLINE_QUEUE_H
#define OFFLINE_QUEUE_H

#include <Arduino.h>
#include <PubSubClient.h>

/* ==========================================================
 * LittleFS 断网本地离线缓存与断点续传队列（Stage 3）
 * ==========================================================
 * 原理：
 *   - 断网 / 超省电关闭 WiFi 期间，每分钟将体征+步数快照
 *     追加写入 Flash (/offline_q.jsonl)
 *   - 队列上限 180 条（~3 小时历史，严格控容 < 36KB）
 *   - 恢复联网后在 loop 中分批非阻塞重放（每次最多 2 条）
 * ========================================================== */

#define OFFLINE_QUEUE_FILE "/offline_q.jsonl"
#define OFFLINE_QUEUE_TMP  "/offline_q.tmp"
#define OFFLINE_QUEUE_MAX  180

bool offline_init();
int  offline_pendingCount();
bool offline_enqueue(const char* jsonLine);
int  offline_flushStep(PubSubClient& mqttClient, int maxBatch = 2);
void offline_clear();

#endif
