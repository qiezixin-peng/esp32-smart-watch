(() => {
  const state = {
    overview: null,
    history: [],
    hourlySteps: new Array(24).fill(0),
    alarms: [],
    thresholds: { hr_high: 150, hr_low: 40, spo2_low: 90, fall_detect: true }
  };

  const els = {
    wsStatusPill: document.getElementById('wsStatusPill'),
    lanIpPill: document.getElementById('lanIpPill'),
    nodeC3: document.getElementById('nodeC3'),
    nodeWatch: document.getElementById('nodeWatch'),
    nodeStation: document.getElementById('nodeStation'),
    nodeWeb: document.getElementById('nodeWeb'),
    topoC3Meta: document.getElementById('topoC3Meta'),
    topoWatchMeta: document.getElementById('topoWatchMeta'),
    topoStationMeta: document.getElementById('topoStationMeta'),
    topoWebMeta: document.getElementById('topoWebMeta'),
    simStateText: document.getElementById('simStateText'),
    btnToggleSim: document.getElementById('btnToggleSim'),
    alertBanner: document.getElementById('alertBanner'),
    alertBannerTitle: document.getElementById('alertBannerTitle'),
    alertBannerDetail: document.getElementById('alertBannerDetail'),
    btnAckAlert: document.getElementById('btnAckAlert'),
    valBpm: document.getElementById('valBpm'),
    valSpo2: document.getElementById('valSpo2'),
    valTemp: document.getElementById('valTemp'),
    valHum: document.getElementById('valHum'),
    valPress: document.getElementById('valPress'),
    valUv: document.getElementById('valUv'),
    subBpm: document.getElementById('subBpm'),
    subSpo2: document.getElementById('subSpo2'),
    valSteps: document.getElementById('valSteps'),
    valDist: document.getElementById('valDist'),
    valCal: document.getElementById('valCal'),
    sportPctText: document.getElementById('sportPctText'),
    sportProgressBar: document.getElementById('sportProgressBar'),
    lastUpdateText: document.getElementById('lastUpdateText'),
    vitalsChart: document.getElementById('vitalsChart'),
    stepsChart: document.getElementById('stepsChart'),
    thresholdForm: document.getElementById('thresholdForm'),
    inputHrHigh: document.getElementById('inputHrHigh'),
    inputHrLow: document.getElementById('inputHrLow'),
    inputSpo2Low: document.getElementById('inputSpo2Low'),
    inputFallDetect: document.getElementById('inputFallDetect'),
    notifyForm: document.getElementById('notifyForm'),
    inputNotifySrc: document.getElementById('inputNotifySrc'),
    inputNotifyFrom: document.getElementById('inputNotifyFrom'),
    inputNotifyText: document.getElementById('inputNotifyText'),
    btnCmdBeep: document.getElementById('btnCmdBeep'),
    btnCmdIrAc: document.getElementById('btnCmdIrAc'),
    alarmList: document.getElementById('alarmList'),
    alarmAddForm: document.getElementById('alarmAddForm'),
    inputAlarmTime: document.getElementById('inputAlarmTime'),
    inputAlarmLabel: document.getElementById('inputAlarmLabel'),
    voiceAskForm: document.getElementById('voiceAskForm'),
    inputVoiceText: document.getElementById('inputVoiceText'),
    voiceReplyBox: document.getElementById('voiceReplyBox'),
    btnAiReport: document.getElementById('btnAiReport'),
    aiReportBox: document.getElementById('aiReportBox'),
    eventLogList: document.getElementById('eventLogList'),
    toast: document.getElementById('toast')
  };

  let toastTimer = null;
  function showToast(msg) {
    els.toast.textContent = msg;
    els.toast.classList.remove('hidden');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => els.toast.classList.add('hidden'), 2600);
  }

  function fmtTime(ts) {
    if (!ts) return '--:--:--';
    const d = new Date(ts);
    return d.toTimeString().slice(0, 8);
  }

  async function apiPost(url, body) {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body || {})
    });
    const data = await res.json();
    if (!res.ok || data.ok === false) {
      throw new Error(data.error || `请求失败 (${res.status})`);
    }
    return data;
  }

  function renderTopology(topo) {
    if (!topo) return;

    els.nodeC3.classList.toggle('online', Boolean(topo.c3Band?.online));
    els.topoC3Meta.textContent = topo.c3Band?.online
      ? `已连接 · 电量 ${topo.c3Band.bat ?? '--'}%`
      : '未连接手环';

    els.nodeWatch.classList.toggle('online', Boolean(topo.tWatch?.online));
    els.topoWatchMeta.textContent = topo.tWatch?.online
      ? `在线 · 电量 ${topo.tWatch.bat ?? '--'}% · ${topo.tWatch.rssi ?? '--'} dBm`
      : '离线等待接入';

    els.nodeStation.classList.toggle('online', Boolean(topo.desktopStation?.online));
    els.nodeStation.classList.toggle('alerting', Boolean(topo.desktopStation?.alerting));
    els.topoStationMeta.textContent = topo.desktopStation?.alerting
      ? '声光告警中!'
      : (topo.desktopStation?.online ? `在线守望 · 室温 ${topo.desktopStation.roomTemp ?? '--'}℃` : '等待基站上线');

    els.nodeWeb.classList.toggle('online', Boolean(topo.webClients?.online));
    els.topoWebMeta.textContent = `${topo.webClients?.count || 0} 个页面实时同步`;
  }

  function renderTelemetry(row) {
    if (!row) return;
    els.valBpm.textContent = row.bpm !== null && row.bpm !== undefined ? Math.round(row.bpm) : '--';
    els.valSpo2.textContent = row.spo2 !== null && row.spo2 !== undefined ? Math.round(row.spo2) : '--';
    els.valTemp.textContent = row.temp !== null && row.temp !== undefined ? Number(row.temp).toFixed(1) : '--';
    els.valHum.textContent = row.hum !== null && row.hum !== undefined ? Math.round(row.hum) : '--';
    els.valPress.textContent = row.press !== null && row.press !== undefined ? Math.round(row.press) : '--';
    els.valUv.textContent = row.uv !== null && row.uv !== undefined ? Number(row.uv).toFixed(1) : '--';
    els.lastUpdateText.textContent = `最近同步：${fmtTime(row.ts)} (${row.source || 'watch'})`;
  }

  function renderSport(sport) {
    if (!sport) return;
    const summary = sport.todaySummary || { steps: 0, dist: 0, cal: 0 };
    els.valSteps.textContent = summary.steps ?? 0;
    els.valDist.textContent = Number(summary.dist || 0).toFixed(1);
    els.valCal.textContent = Number(summary.cal || 0).toFixed(1);
    const pct = Math.min(100, Math.round(((summary.steps || 0) / 2000) * 100));
    els.sportPctText.textContent = `${pct}%`;
    els.sportProgressBar.style.width = `${pct}%`;

    if (Array.isArray(sport.hourlySteps)) {
      state.hourlySteps = sport.hourlySteps;
      drawStepsChart();
    }
  }

  function renderAlerts(activeAlerts) {
    if (!activeAlerts || activeAlerts.length === 0) {
      els.alertBanner.classList.add('hidden');
      return;
    }
    const top = activeAlerts[0];
    const typeTitles = {
      fall_sos: '紧急：检测到意外跌倒动作！',
      spo2_low: '危险：血氧饱和度低于安全阈值！',
      hr_high: '预警：监测到心率过高！',
      hr_low: '预警：监测到心率过低！',
      vital_alarm: '预警：穿戴端触发体征异常！'
    };
    els.alertBannerTitle.textContent = typeTitles[top.type] || '紧急体征告警';
    els.alertBannerDetail.textContent = `${top.detail}（触发时间 ${fmtTime(top.ts)}）`;
    els.alertBanner.classList.remove('hidden');
  }

  function renderSettings(settings) {
    if (!settings) return;
    if (settings.thresholds) {
      state.thresholds = settings.thresholds;
      els.inputHrHigh.value = settings.thresholds.hr_high;
      els.inputHrLow.value = settings.thresholds.hr_low;
      els.inputSpo2Low.value = settings.thresholds.spo2_low;
      els.inputFallDetect.checked = settings.thresholds.fall_detect !== false;
      els.subBpm.textContent = `正常参考 ${settings.thresholds.hr_low}~${settings.thresholds.hr_high} bpm`;
      els.subSpo2.textContent = `预警下限 ≥ ${settings.thresholds.spo2_low} %`;
      drawVitalsChart();
    }
    if (Array.isArray(settings.alarms)) {
      state.alarms = settings.alarms;
      renderAlarms();
    }
  }

  function renderAlarms() {
    els.alarmList.innerHTML = '';
    if (state.alarms.length === 0) {
      const empty = document.createElement('li');
      empty.className = 'alarm-item';
      empty.textContent = '暂无闹钟，可在下方添加并同步至手表';
      els.alarmList.appendChild(empty);
      return;
    }

    state.alarms.forEach((alarm, index) => {
      const li = document.createElement('li');
      li.className = 'alarm-item';

      const left = document.createElement('div');
      left.className = 'alarm-item-left';
      const timeSpan = document.createElement('span');
      timeSpan.className = 'alarm-time';
      timeSpan.textContent = alarm.time;
      const labelSpan = document.createElement('span');
      labelSpan.textContent = alarm.label;
      left.append(timeSpan, labelSpan);

      const actions = document.createElement('div');
      actions.className = 'alarm-actions';

      const toggleBtn = document.createElement('button');
      toggleBtn.type = 'button';
      toggleBtn.className = `btn ${alarm.enabled ? 'success' : 'outline'}`;
      toggleBtn.textContent = alarm.enabled ? '已开启' : '已关闭';
      toggleBtn.onclick = async () => {
        const next = state.alarms.map((a, i) => (i === index ? { ...a, enabled: !a.enabled } : a));
        await saveAlarms(next);
      };

      const delBtn = document.createElement('button');
      delBtn.type = 'button';
      delBtn.className = 'btn danger';
      delBtn.textContent = '删除';
      delBtn.onclick = async () => {
        const next = state.alarms.filter((_, i) => i !== index);
        await saveAlarms(next);
      };

      actions.append(toggleBtn, delBtn);
      li.append(left, actions);
      els.alarmList.appendChild(li);
    });
  }

  async function saveAlarms(nextAlarms) {
    try {
      const res = await apiPost('/api/alarms', { alarms: nextAlarms });
      state.alarms = res.alarms;
      renderAlarms();
      showToast('闹钟列表已同步至手表');
    } catch (err) {
      showToast(err.message);
    }
  }

  function renderSim(sim) {
    if (!sim || !sim.enabled) {
      els.simStateText.textContent = '虚拟设备未启用（等待真机接入）';
      els.btnToggleSim.disabled = true;
      return;
    }
    els.btnToggleSim.disabled = false;
    const scenarioNames = {
      normal: '日常平稳佩戴',
      hr_high: '心率异常飙升',
      spo2_low: '血氧偏低告警',
      fall_sos: '跌倒紧急呼救'
    };
    els.simStateText.textContent = sim.paused
      ? '虚拟设备：已暂停（可接入真机对比）'
      : `虚拟设备运行中 · 场景：${scenarioNames[sim.scenario] || sim.scenario}`;
    els.btnToggleSim.textContent = sim.paused ? '恢复虚拟设备' : '暂停虚拟设备';

    document.querySelectorAll('.sim-btn[data-scenario]').forEach((btn) => {
      btn.classList.toggle('active-scenario', !sim.paused && btn.dataset.scenario === sim.scenario);
    });
  }

  function appendLogItem(entry, prepend = true) {
    const li = document.createElement('li');
    li.className = `log-item ${entry.direction || 'info'}`;
    const timeEl = document.createElement('span');
    timeEl.className = 'log-time';
    timeEl.textContent = fmtTime(entry.ts);
    const msgEl = document.createElement('span');
    msgEl.textContent = entry.summary;
    li.append(timeEl, msgEl);

    if (prepend) {
      els.eventLogList.prepend(li);
      while (els.eventLogList.children.length > 40) {
        els.eventLogList.removeChild(els.eventLogList.lastChild);
      }
    } else {
      els.eventLogList.appendChild(li);
    }
  }

  function renderLogs(logs) {
    els.eventLogList.innerHTML = '';
    (logs || []).forEach((item) => appendLogItem(item, false));
  }

  function prepareCanvas(canvas) {
    const rect = canvas.parentElement.getBoundingClientRect();
    const dpr = window.devicePixelRatio || 1;
    const width = Math.max(280, Math.floor(rect.width));
    const height = Math.max(150, Math.floor(rect.height));
    canvas.width = width * dpr;
    canvas.height = height * dpr;
    const ctx = canvas.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    return { ctx, width, height };
  }

  function drawVitalsChart() {
    const { ctx, width, height } = prepareCanvas(els.vitalsChart);
    ctx.clearRect(0, 0, width, height);

    const pad = { top: 18, right: 20, bottom: 26, left: 38 };
    const cw = width - pad.left - pad.right;
    const ch = height - pad.top - pad.bottom;

    const minY = 40;
    const maxY = 190;
    const toY = (v) => pad.top + ch - ((Math.max(minY, Math.min(maxY, v)) - minY) / (maxY - minY)) * ch;

    ctx.strokeStyle = 'rgba(148, 163, 184, 0.14)';
    ctx.lineWidth = 1;
    ctx.fillStyle = '#94a3b8';
    ctx.font = '11px sans-serif';
    [50, 80, 110, 140, 170].forEach((val) => {
      const y = toY(val);
      ctx.beginPath();
      ctx.moveTo(pad.left, y);
      ctx.lineTo(width - pad.right, y);
      ctx.stroke();
      ctx.fillText(String(val), 6, y + 4);
    });

    // 心率上限阈值虚线
    const hrHigh = Number(state.thresholds.hr_high || 150);
    const threshY = toY(hrHigh);
    ctx.save();
    ctx.setLineDash([5, 5]);
    ctx.strokeStyle = 'rgba(245, 158, 11, 0.75)';
    ctx.beginPath();
    ctx.moveTo(pad.left, threshY);
    ctx.lineTo(width - pad.right, threshY);
    ctx.stroke();
    ctx.restore();

    const points = state.history.slice(-60);
    if (points.length === 0) {
      ctx.fillStyle = '#94a3b8';
      ctx.fillText('等待采集心率与血氧历史波形...', pad.left + 12, pad.top + ch / 2);
      return;
    }

    const toX = (i) => pad.left + (points.length === 1 ? cw / 2 : (i / (points.length - 1)) * cw);

    // 心率曲线
    ctx.strokeStyle = '#f43f5e';
    ctx.lineWidth = 2.2;
    ctx.beginPath();
    let startedHr = false;
    points.forEach((pt, idx) => {
      if (pt.bpm === null || pt.bpm === undefined) return;
      const x = toX(idx);
      const y = toY(Number(pt.bpm));
      if (!startedHr) { ctx.moveTo(x, y); startedHr = true; }
      else ctx.lineTo(x, y);
    });
    ctx.stroke();

    // 血氧曲线
    ctx.strokeStyle = '#22d3ee';
    ctx.lineWidth = 2.2;
    ctx.beginPath();
    let startedSpo2 = false;
    points.forEach((pt, idx) => {
      if (pt.spo2 === null || pt.spo2 === undefined) return;
      const x = toX(idx);
      const y = toY(Number(pt.spo2));
      if (!startedSpo2) { ctx.moveTo(x, y); startedSpo2 = true; }
      else ctx.lineTo(x, y);
    });
    ctx.stroke();

    // 首尾时间戳
    ctx.fillStyle = '#94a3b8';
    ctx.fillText(fmtTime(points[0].ts), pad.left, height - 6);
    const lastStr = fmtTime(points[points.length - 1].ts);
    ctx.fillText(lastStr, width - pad.right - ctx.measureText(lastStr).width, height - 6);
  }

  function drawStepsChart() {
    const { ctx, width, height } = prepareCanvas(els.stepsChart);
    ctx.clearRect(0, 0, width, height);

    const pad = { top: 18, right: 14, bottom: 26, left: 42 };
    const cw = width - pad.left - pad.right;
    const ch = height - pad.top - pad.bottom;

    const hours = state.hourlySteps;
    const maxVal = Math.max(100, ...hours);
    const currentHour = new Date().getHours();

    ctx.strokeStyle = 'rgba(148, 163, 184, 0.14)';
    ctx.fillStyle = '#94a3b8';
    ctx.font = '11px sans-serif';

    [0, Math.round(maxVal / 2), maxVal].forEach((tick) => {
      const y = pad.top + ch - (tick / maxVal) * ch;
      ctx.beginPath();
      ctx.moveTo(pad.left, y);
      ctx.lineTo(width - pad.right, y);
      ctx.stroke();
      ctx.fillText(String(tick), 6, y + 4);
    });

    const slotW = cw / 24;
    const barW = Math.max(5, slotW * 0.56);

    hours.forEach((val, h) => {
      const x = pad.left + h * slotW + (slotW - barW) / 2;
      const barH = Math.max(2, (val / maxVal) * ch);
      const y = pad.top + ch - barH;
      ctx.fillStyle = h === currentHour ? '#38bdf8' : 'rgba(16, 185, 129, 0.72)';
      ctx.fillRect(x, y, barW, barH);

      if (h % 3 === 0) {
        ctx.fillStyle = '#94a3b8';
        ctx.fillText(`${h}h`, x - 2, height - 6);
      }
    });
  }

  function applyOverview(overview) {
    if (!overview) return;
    state.overview = overview;
    renderTopology(overview.topology);
    if (overview.latest) renderTelemetry(overview.latest);
    renderAlerts(overview.activeAlerts);
    renderSettings(overview.settings);
    renderSport(overview.sport);
    renderSim(overview.sim);
    if (overview.logs) renderLogs(overview.logs);

    if (overview.serverInfo) {
      const ipText = overview.serverInfo.lanIps?.[0]?.address || 'localhost';
      els.lanIpPill.textContent = `手表接入地址: ${ipText}:${overview.serverInfo.mqttPort}`;
    }
  }

  async function loadInitialData() {
    const [overviewRes, historyRes] = await Promise.all([
      fetch('/api/overview').then((r) => r.json()),
      fetch('/api/history?hours=24&limit=80').then((r) => r.json())
    ]);
    state.history = historyRes.records || [];
    applyOverview(overviewRes);
    drawVitalsChart();
    drawStepsChart();
  }

  function connectWebSocket() {
    const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
    const ws = new WebSocket(`${proto}//${location.host}/ws`);

    ws.onopen = () => {
      els.wsStatusPill.textContent = 'WebSocket 实时同步中';
      els.wsStatusPill.className = 'status-chip online';
    };

    ws.onclose = () => {
      els.wsStatusPill.textContent = 'WebSocket 断开，重连中...';
      els.wsStatusPill.className = 'status-chip offline';
      setTimeout(connectWebSocket, 2000);
    };

    ws.onmessage = (ev) => {
      let msg;
      try { msg = JSON.parse(ev.data); } catch { return; }

      if (msg.event === 'init') {
        applyOverview(msg.overview);
      } else if (msg.event === 'telemetry') {
        renderTelemetry(msg.telemetry);
        state.history.push(msg.telemetry);
        if (state.history.length > 120) state.history.shift();
        drawVitalsChart();
        if (msg.sport) renderSport(msg.sport);
        if (msg.topology) renderTopology(msg.topology);
      } else if (msg.event === 'presence') {
        renderTopology(msg.topology);
      } else if (msg.event === 'alert' || msg.event === 'alert_acked' || msg.event === 'alert_cleared') {
        renderAlerts(msg.activeAlerts);
        if (msg.topology) renderTopology(msg.topology);
      } else if (msg.event === 'settings') {
        renderSettings(msg.settings);
      } else if (msg.event === 'sim') {
        renderSim(msg.sim);
      } else if (msg.event === 'log' && msg.entry) {
        appendLogItem(msg.entry, true);
      }
    };
  }

  // 事件绑定
  document.querySelectorAll('.sim-btn[data-scenario]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      try {
        const res = await apiPost('/api/sim', { action: 'scenario', mode: btn.dataset.scenario });
        renderSim(res.sim);
      } catch (err) {
        showToast(err.message);
      }
    });
  });

  els.btnToggleSim.addEventListener('click', async () => {
    try {
      const res = await apiPost('/api/sim', { action: 'toggle' });
      renderSim(res.sim);
    } catch (err) {
      showToast(err.message);
    }
  });

  els.btnAckAlert.addEventListener('click', async () => {
    try {
      await apiPost('/api/alerts/ack', { ackBy: 'PC监护大屏' });
      showToast('已确认接警并回传通知至手表');
    } catch (err) {
      showToast(err.message);
    }
  });

  els.thresholdForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      await apiPost('/api/thresholds', {
        hr_high: Number(els.inputHrHigh.value),
        hr_low: Number(els.inputHrLow.value),
        spo2_low: Number(els.inputSpo2Low.value),
        fall_detect: els.inputFallDetect.checked
      });
      showToast('新阈值已保存并下发至穿戴端');
    } catch (err) {
      showToast(err.message);
    }
  });

  els.notifyForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      await apiPost('/api/notify', {
        src: els.inputNotifySrc.value.trim() || '监护台',
        from: els.inputNotifyFrom.value.trim() || '消息',
        text: els.inputNotifyText.value.trim()
      });
      els.inputNotifyText.value = '';
      showToast('通知已推送到手表屏幕');
    } catch (err) {
      showToast(err.message);
    }
  });

  els.btnCmdBeep.addEventListener('click', async () => {
    try {
      await apiPost('/api/command', { cmd: 'beep' });
      showToast('已向手表发送震动找表指令');
    } catch (err) {
      showToast(err.message);
    }
  });

  els.btnCmdIrAc.addEventListener('click', async () => {
    try {
      await apiPost('/api/command', { cmd: 'ir_send', target: 'ac_on' });
      showToast('已触发手表红外发射：打开空调');
    } catch (err) {
      showToast(err.message);
    }
  });

  els.alarmAddForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    const time = els.inputAlarmTime.value;
    const label = els.inputAlarmLabel.value.trim();
    if (!time || !label) return;
    const nextId = state.alarms.reduce((m, a) => Math.max(m, Number(a.id || 0)), 0) + 1;
    const next = [...state.alarms, { id: nextId, time, label, enabled: true }];
    await saveAlarms(next);
    els.inputAlarmLabel.value = '';
  });

  async function runVoicePrompt(text) {
    try {
      const res = await apiPost('/api/voice/ask', { text });
      els.voiceReplyBox.textContent = `AI 回复：${res.reply}`;
      showToast('AI 语音指令已协同下发');
    } catch (err) {
      showToast(err.message);
    }
  }

  els.voiceAskForm?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const txt = els.inputVoiceText.value.trim();
    if (!txt) return;
    await runVoicePrompt(txt);
    els.inputVoiceText.value = '';
  });

  document.querySelectorAll('.voice-chip[data-prompt]').forEach((btn) => {
    btn.addEventListener('click', () => runVoicePrompt(btn.dataset.prompt));
  });

  els.btnAiReport?.addEventListener('click', async () => {
    try {
      const report = await fetch('/api/ai/health-report').then((r) => r.json());
      els.aiReportBox.classList.remove('hidden');
      const tips = (report.suggestions || []).map((s) => `• ${s}`).join('\n');
      els.aiReportBox.innerHTML = `<div class="ai-score-line">7日健康评分：${report.score} 分（${report.levelLabel}）</div>` +
        `<div>${report.summary}</div>` +
        `<div style="margin-top:4px;white-space:pre-line;color:#94a3b8;">${tips}</div>`;
    } catch (err) {
      showToast(`生成健康评估失败: ${err.message}`);
    }
  });

  window.addEventListener('resize', () => {
    drawVitalsChart();
    drawStepsChart();
  });

  loadInitialData()
    .then(connectWebSocket)
    .catch((err) => {
      showToast(`初始化失败: ${err.message}`);
    });
})();
