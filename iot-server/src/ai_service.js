'use strict';

/**
 * 端云 AI 语音控表与 7 日健康分析服务（支持可选 OpenAI-compatible 大模型 + 100% 离线确定性兜底）
 * 目标：
 *   1. 不依赖任何外部 API Key 即可在答辩现场稳定运行自然语言解析、多端联动、音频合成与 7 日报告生成
 *   2. 若设置环境变量 LLM_API_KEY (+ LLM_BASE_URL / LLM_MODEL)，自动增强开放式健康问答回复
 */

const CHINESE_NUM_MAP = {
  零: 0, 〇: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4,
  五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10,
  十一: 11, 十二: 12, 十三: 13, 十四: 14, 十五: 15,
  十六: 16, 十七: 17, 十八: 18, 十九: 19, 二十: 20,
  二十一: 21, 二十二: 22, 二十三: 23, 三十: 30, 四十: 40, 四十五: 45
};

function parseCnNumber(token) {
  if (!token) return null;
  if (/^\d+$/.test(token)) return Number(token);
  if (Object.prototype.hasOwnProperty.call(CHINESE_NUM_MAP, token)) {
    return CHINESE_NUM_MAP[token];
  }
  return null;
}

function pad2(n) {
  return String(Math.max(0, Math.min(99, Math.trunc(n)))).padStart(2, '0');
}

/**
 * 生成标准 8000Hz 16-bit 单声道 WAV 提示音（可直接送给 T-Watch V3 MAX98357A 播放）
 */
function synthesizeChimeWavBase64(kind = 'ok') {
  const sampleRate = 8000;
  const notes = kind === 'warn'
    ? [
        { freq: 880, ms: 110 },
        { freq: 659, ms: 140 }
      ]
    : [
        { freq: 523.25, ms: 95 },
        { freq: 659.25, ms: 95 },
        { freq: 783.99, ms: 140 }
      ];

  const totalSamples = notes.reduce((sum, n) => sum + Math.floor((sampleRate * n.ms) / 1000), 0);
  const pcmBytes = totalSamples * 2;
  const buf = Buffer.alloc(44 + pcmBytes);

  buf.write('RIFF', 0);
  buf.writeUInt32LE(36 + pcmBytes, 4);
  buf.write('WAVE', 8);
  buf.write('fmt ', 12);
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20); // PCM
  buf.writeUInt16LE(1, 22); // Mono
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36);
  buf.writeUInt32LE(pcmBytes, 40);

  let sampleOffset = 0;
  for (const note of notes) {
    const len = Math.floor((sampleRate * note.ms) / 1000);
    const ramp = Math.max(16, Math.floor(len * 0.12));
    for (let i = 0; i < len; i++) {
      let env = 1.0;
      if (i < ramp) env = i / ramp;
      else if (len - i < ramp) env = (len - i) / ramp;
      const t = i / sampleRate;
      const sample = Math.round(Math.sin(2 * Math.PI * note.freq * t) * 14000 * env);
      buf.writeInt16LE(sample, 44 + (sampleOffset + i) * 2);
    }
    sampleOffset += len;
  }

  return buf.toString('base64');
}

/**
 * 解析并校验来自 T-Watch V3 PDM 麦克风的 WAV 二进制音频
 */
function inspectWavBuffer(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 44) {
    return { valid: false, reason: 'Buffer smaller than 44-byte WAV header' };
  }
  const riff = buf.subarray(0, 4).toString('ascii');
  const wave = buf.subarray(8, 12).toString('ascii');
  if (riff !== 'RIFF' || wave !== 'WAVE') {
    return { valid: false, reason: 'Invalid RIFF/WAVE signature' };
  }

  const channels = buf.readUInt16LE(22);
  const sampleRate = buf.readUInt32LE(24);
  const bitsPerSample = buf.readUInt16LE(34);
  const pcmBytes = Math.max(0, buf.length - 44);
  const sampleCount = bitsPerSample === 16 ? Math.floor(pcmBytes / 2) : pcmBytes;
  const durationMs = sampleRate > 0 ? Math.round((sampleCount / Math.max(1, channels) / sampleRate) * 1000) : 0;

  let peak = 0;
  let sumSq = 0;
  if (bitsPerSample === 16 && sampleCount > 0) {
    for (let i = 0; i < sampleCount; i++) {
      const s = buf.readInt16LE(44 + i * 2);
      const abs = Math.abs(s);
      if (abs > peak) peak = abs;
      sumSq += s * s;
    }
  }
  const rms = sampleCount > 0 ? Math.round(Math.sqrt(sumSq / sampleCount)) : 0;

  return {
    valid: true,
    channels,
    sampleRate,
    bitsPerSample,
    pcmBytes,
    durationMs,
    peak,
    rms
  };
}

function extractTimeHHMM(text) {
  const digitalMatch = text.match(/(\d{1,2})\s*[:：点时]\s*(\d{1,2})?/);
  if (digitalMatch) {
    let hour = Number(digitalMatch[1]);
    let minute = digitalMatch[2] ? Number(digitalMatch[2]) : (/半/.test(text) ? 30 : 0);
    if (/(下午|晚上|傍晚)/.test(text) && hour >= 1 && hour <= 11) {
      hour += 12;
    }
    if (hour >= 0 && hour <= 23 && minute >= 0 && minute <= 59) {
      return `${pad2(hour)}:${pad2(minute)}`;
    }
  }

  const cnMatch = text.match(/([零〇一二两三四五六七八九十]{1,3})\s*[点时]\s*(半|一刻|三刻|[零〇一二三四五六七八九十]{1,3}分?)?/);
  if (cnMatch) {
    let hour = parseCnNumber(cnMatch[1]);
    if (hour === null) return null;
    if (/(下午|晚上|傍晚)/.test(text) && hour >= 1 && hour <= 11) {
      hour += 12;
    }
    let minute = 0;
    const minPart = cnMatch[2] || '';
    if (minPart === '半') minute = 30;
    else if (minPart === '一刻') minute = 15;
    else if (minPart === '三刻') minute = 45;
    else if (minPart) {
      const cleaned = minPart.replace(/分$/, '');
      const m = parseCnNumber(cleaned);
      if (m !== null) minute = m;
    }
    if (hour >= 0 && hour <= 23 && minute >= 0 && minute <= 59) {
      return `${pad2(hour)}:${pad2(minute)}`;
    }
  }

  return null;
}

/**
 * 解析中文自然语言指令并生成结构化端云动作
 */
function parseChineseVoiceIntent(text, context = {}) {
  const input = String(text || '').trim();
  const latest = context.latest || null;
  const sport = context.sport?.todaySummary || { steps: 0, dist: 0, cal: 0 };
  const thresholds = context.thresholds || { hr_high: 150, hr_low: 40, spo2_low: 90 };
  const activeAlerts = context.activeAlerts || [];

  // 1. 红外家电控制意图
  if (/空调|电视|风扇|红外|遥控/.test(input)) {
    let target = 'ac_on';
    let deviceReply = '已向手表发射客厅空调开启红外码（38kHz NEC）';
    if (/(关|闭|停).{0,4}空调|空调.{0,4}(关|闭|停)/.test(input)) {
      target = 'ac_off';
      deviceReply = '已向手表下发红外关空调指令，空调将进入待机状态';
    } else if (/(调高|升温|高一点|热一点)/.test(input)) {
      target = 'ac_temp_up';
      deviceReply = '已向手表发射空调升温红外控制信号';
    } else if (/(调低|降温|低一点|冷一点)/.test(input)) {
      target = 'ac_temp_down';
      deviceReply = '已向手表发射空调降温红外控制信号';
    } else if (/电视/.test(input)) {
      target = 'tv_power';
      deviceReply = '已触发手表顶部红外 LED 切换电视电源';
    } else if (/风扇/.test(input)) {
      target = 'fan_toggle';
      deviceReply = '已触发手表红外发射开关电风扇';
    }
    return {
      intent: 'ir_control',
      action: { type: 'ir_send', target },
      reply: deviceReply,
      toneKind: 'ok'
    };
  }

  // 2. 闹钟/日程设置意图
  if (/(闹钟|叫醒|提醒我|定时)/.test(input)) {
    const time = extractTimeHHMM(input) || '07:30';
    let label = '语音日程提醒';
    if (/吃药|服药|用药/.test(input)) label = '按时服药';
    else if (/晨练|晨跑|跑步|运动|锻炼/.test(input)) label = '晨练运动';
    else if (/起床|叫醒/.test(input)) label = '起床闹钟';
    else if (/测量|体征|心率|血氧/.test(input)) label = '体征测量';
    else if (/开会|答辩/.test(input)) label = '重要日程';

    return {
      intent: 'set_alarm',
      action: { type: 'set_alarm', time, label },
      reply: `好的，已为您设定 ${time}「${label}」协同闹钟并实时同步至手表。`,
      toneKind: 'ok'
    };
  }

  // 3. 阈值修改意图
  const hrHighMatch = input.match(/心率上限[^\d]{0,5}(\d{2,3})/);
  const spo2LowMatch = input.match(/血氧下限[^\d]{0,5}(\d{2,3})/);
  if (hrHighMatch || spo2LowMatch) {
    const patch = {};
    if (hrHighMatch) patch.hr_high = Math.max(80, Math.min(220, Number(hrHighMatch[1])));
    if (spo2LowMatch) patch.spo2_low = Math.max(70, Math.min(99, Number(spo2LowMatch[1])));
    return {
      intent: 'set_threshold',
      action: { type: 'set_threshold', patch },
      reply: `已同步最新预警阈值至手表（${patch.hr_high ? `心率上限 ${patch.hr_high} bpm` : `血氧下限 ${patch.spo2_low}%`}）。`,
      toneKind: 'ok'
    };
  }

  // 4. 远程找表 / 消除告警
  if (/(找表|在哪|震动一下|响一下)/.test(input)) {
    return {
      intent: 'find_watch',
      action: { type: 'command', cmd: 'beep' },
      reply: '已发送寻表脉冲信号，手表正在震动并发出提示音。',
      toneKind: 'ok'
    };
  }

  if (/(解除|取消|确认).{0,4}(告警|警报|跌倒|SOS|求救)/.test(input)) {
    return {
      intent: 'ack_alert',
      action: { type: 'ack_alert', ackBy: 'AI语音助手' },
      reply: '已执行一键闭环接警确认，桌面基站已消音并通知手表复位。',
      toneKind: 'ok'
    };
  }

  // 5. 体征与运动健康问答（基于 SQLite 实时最新数据）
  if (!latest) {
    return {
      intent: 'health_query',
      action: { type: 'none' },
      reply: '当前尚未收到手表或传感器手环上报的实时体征，请开启手环或仿真器后重试。',
      toneKind: 'warn'
    };
  }

  const bpmText = latest.bpm != null ? `${Math.round(latest.bpm)} bpm` : '暂无读数';
  const spo2Text = latest.spo2 != null ? `${Math.round(latest.spo2)}%` : '暂无读数';
  const tempText = latest.temp != null ? `${Number(latest.temp).toFixed(1)}℃` : '--';
  const stepsText = `${sport.steps || 0} 步`;

  if (activeAlerts.length > 0) {
    return {
      intent: 'health_query',
      action: { type: 'none' },
      reply: `注意：当前存在「${activeAlerts[0].detail}」告警！最新心率 ${bpmText}、血氧 ${spo2Text}、今日已走 ${stepsText}，建议立即休息并核实。`,
      toneKind: 'warn'
    };
  }

  if (/(环境|温度|湿度|气压|紫外线|防晒)/.test(input)) {
    const uvVal = Number(latest.uv || 0);
    const uvAdvice = uvVal >= 6 ? '紫外线较强，外出建议涂防晒并佩戴遮阳帽' : '紫外线处于安全舒适区间';
    return {
      intent: 'env_query',
      action: { type: 'none' },
      reply: `手环实时环境监测：温度 ${tempText}、湿度 ${latest.hum ?? '--'}%、气压 ${latest.press ?? '--'} hPa、UV ${uvVal}。${uvAdvice}。`,
      toneKind: 'ok'
    };
  }

  return {
    intent: 'health_query',
    action: { type: 'none' },
    reply: `您的当前体征平稳：心率 ${bpmText}（阈值 ${thresholds.hr_low}~${thresholds.hr_high}），血氧 ${spo2Text}，环境温度 ${tempText}，今日累计 ${stepsText}，继续保持规律作息！`,
    toneKind: 'ok'
  };
}

/**
 * 可选外接 LLM（仅在显式配置 LLM_API_KEY 环境变量时调用；失败或未配置自动无缝回退到离线响应）
 */
async function maybeEnhanceWithExternalLlm(transcript, nluResult, context) {
  const apiKey = process.env.LLM_API_KEY;
  if (!apiKey || nluResult.intent !== 'health_query') {
    return nluResult.reply;
  }

  const baseUrl = (process.env.LLM_BASE_URL || 'https://api.deepseek.com/v1').replace(/\/+$/, '');
  const model = process.env.LLM_MODEL || 'deepseek-chat';
  const latest = context.latest || {};
  const sport = context.sport?.todaySummary || {};

  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 3500);
    const resp = await fetch(`${baseUrl}/chat/completions`, {
      method: 'POST',
      signal: controller.signal,
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`
      },
      body: JSON.stringify({
        model,
        temperature: 0.4,
        max_tokens: 120,
        messages: [
          {
            role: 'system',
            content: '你是基于ESP32多端智能穿戴系统的贴身健康管家，用65字以内简明中文回答，可直接播报给手表佩戴者。'
          },
          {
            role: 'user',
            content: `用户问：${transcript}\n实时体征：心率=${latest.bpm ?? '未知'}bpm，血氧=${latest.spo2 ?? '未知'}%，体温环境=${latest.temp ?? '未知'}℃，今日步数=${sport.steps ?? 0}步。`
          }
        ]
      })
    });
    clearTimeout(timer);
    if (!resp.ok) return nluResult.reply;
    const data = await resp.json();
    const content = data?.choices?.[0]?.message?.content?.trim();
    return content || nluResult.reply;
  } catch {
    return nluResult.reply;
  }
}

/**
 * 分析近 7 天 SQLite 历史数据，生成 AI 健康评分、亮点发现与运动处方
 */
function generateAiHealthReport(db) {
  const records = db.getTelemetryHistory({ hours: 168, limit: 2000 });
  const sport = db.getSportAggregations();
  const alerts = db.getRecentAlerts(50);
  const weekStartMs = Date.now() - 7 * 24 * 3600 * 1000;
  const recentAlerts = alerts.filter((a) => Number(a.ts) >= weekStartMs);

  const bpmVals = records.map((r) => r.bpm).filter((v) => Number.isFinite(v) && v > 0);
  const spo2Vals = records.map((r) => r.spo2).filter((v) => Number.isFinite(v) && v > 0);
  const uvVals = records.map((r) => r.uv).filter((v) => Number.isFinite(v) && v >= 0);

  const avg = (arr) => (arr.length ? Number((arr.reduce((a, b) => a + b, 0) / arr.length).toFixed(1)) : null);
  const avgBpm = avg(bpmVals);
  const minBpm = bpmVals.length ? Math.round(Math.min(...bpmVals)) : null;
  const maxBpm = bpmVals.length ? Math.round(Math.max(...bpmVals)) : null;
  const avgSpo2 = avg(spo2Vals);
  const minSpo2 = spo2Vals.length ? Math.round(Math.min(...spo2Vals)) : null;
  const maxUv = uvVals.length ? Number(Math.max(...uvVals).toFixed(1)) : null;

  const weekSteps = (sport.dailySteps || []).reduce((sum, d) => sum + Number(d.steps || 0), 0);
  const todaySteps = Number(sport.todaySummary?.steps || 0);
  const avgDailySteps = Math.round(weekSteps / 7);

  let score = 88;
  const highlights = [];
  const suggestions = [];

  if (records.length === 0) {
    score = 80;
    highlights.push('当前数据库尚未积累多条连续监测样本，系统待机监测已就绪');
    suggestions.push('佩戴 ESP32-C3 手环与 T-Watch V3 步行 5 分钟即可自动形成心率/血氧趋势曲线');
  } else {
    if (avgBpm !== null) {
      if (avgBpm >= 55 && avgBpm <= 95) {
        score += 4;
        highlights.push(`7日平均心率 ${avgBpm} bpm（波动区间 ${minBpm}~${maxBpm} bpm），窦性节律整体平稳`);
      } else {
        score -= 8;
        highlights.push(`7日平均心率 ${avgBpm} bpm（峰值 ${maxBpm} bpm），建议关注静息心率恢复情况`);
        suggestions.push('避免熬夜与过量咖啡因摄入，连续监测静息状态下 10 分钟心率基线');
      }
    }

    if (avgSpo2 !== null) {
      if (avgSpo2 >= 96 && (minSpo2 === null || minSpo2 >= 92)) {
        score += 3;
        highlights.push(`7日平均血氧饱和度 ${avgSpo2}%（最低 ${minSpo2}%），心肺携氧能力良好`);
      } else {
        score -= 12;
        highlights.push(`监测到血氧偏低波动（均值 ${avgSpo2}%，最低 ${minSpo2}%），需注意通气环境`);
        suggestions.push('室内保持开窗通风，若反复出现 SpO2 < 92% 请进行深呼吸调节或线下复查');
      }
    }

    if (todaySteps >= 2000 || avgDailySteps >= 2000) {
      score += 4;
      highlights.push(`今日累计 ${todaySteps} 步（近7日总计 ${weekSteps} 步），已达到阶段运动推荐目标`);
    } else {
      score -= 4;
      highlights.push(`今日累计 ${todaySteps} 步，距 2000 步日目标尚差 ${Math.max(0, 2000 - todaySteps)} 步`);
      suggestions.push('建议饭后开展 15~20 分钟中等步频快走（约 1500 步）以提升心肺耐力');
    }

    if (recentAlerts.length > 0) {
      score -= Math.min(20, recentAlerts.length * 5);
      highlights.push(`近 7 日共记录 ${recentAlerts.length} 次多端协同预警（已同步桌面基站与大屏归档）`);
      suggestions.push('请在 Web 大屏或小程序确认近期预警详情，必要时适度收紧或放宽个人阈值');
    }

    if (maxUv !== null && maxUv >= 6) {
      suggestions.push(`曾测得较高紫外线指数（UV ${maxUv}），户外活动请注意防晒防护`);
    }
  }

  if (suggestions.length === 0) {
    suggestions.push('当前体征与运动均衡度表现优秀，继续保持每日 2000 步以上活力节律与充足睡眠。');
  }

  score = Math.max(45, Math.min(99, Math.round(score)));
  const level = score >= 88 ? 'excellent' : (score >= 72 ? 'good' : 'attention');
  const levelLabel = score >= 88 ? '状态优秀' : (score >= 72 ? '整体平稳' : '重点关注');

  const summary = records.length === 0
    ? '暂无足够历史采样，当前给出初始化基线建议。'
    : `综合近 ${records.length} 条穿戴采样与 ${recentAlerts.length} 条告警日志，健康综合评分 ${score} 分（${levelLabel}）。` +
      (avgBpm !== null ? `平均心率 ${avgBpm} bpm` : '') +
      (avgSpo2 !== null ? `，平均血氧 ${avgSpo2}%` : '') +
      `，今日步数 ${todaySteps} 步。`;

  return {
    ok: true,
    generatedAt: Date.now(),
    sampleCount: records.length,
    score,
    level,
    levelLabel,
    metrics: {
      avgBpm,
      minBpm,
      maxBpm,
      avgSpo2,
      minSpo2,
      maxUv,
      todaySteps,
      weekSteps,
      avgDailySteps,
      alertCount: recentAlerts.length
    },
    summary,
    highlights,
    suggestions
  };
}

module.exports = {
  synthesizeChimeWavBase64,
  inspectWavBuffer,
  parseChineseVoiceIntent,
  maybeEnhanceWithExternalLlm,
  generateAiHealthReport
};
