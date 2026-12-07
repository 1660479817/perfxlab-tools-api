/* RTC Demo：会议记录（纯 ASR）+ 实时转翻（ASR → LLM → 可选 TTS）
 * 协议：ws(s)://<同源或 config.js 的 backendBaseUrl>/v1/tools/rtc?codec=pcm&rate=16000
 * 鉴权：WebSocket 子协议 bearer.<key>
 */
(() => {
  'use strict';

  const $ = (sel, root = document) => root.querySelector(sel);
  const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));

  // 运行时配置：由 web/config.js 注入，部署方直接改配置文件即可
  const CFG = window.RTC_DEMO_CONFIG || {};
  const LS_KEY = 'rtc-demo-api-key';
  const store = { apiKey: localStorage.getItem(LS_KEY) || CFG.apiKey || '' };

  // RTC 服务地址：优先用 config.js 的 backendBaseUrl，否则走页面同源反代
  function rtcBaseUrl() {
    const raw = String(CFG.backendBaseUrl || '').trim().replace(/\/+$/, '');
    if (/^https:\/\//i.test(raw)) return raw.replace(/^https/i, 'wss');
    if (/^http:\/\//i.test(raw)) return raw.replace(/^http/i, 'ws');
    if (raw) return raw;
    const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
    return `${proto}//${location.host}`;
  }

  const RTC_PATH = String(CFG.rtcPath || '/v1/tools/rtc');

  // 上行参数：16 kHz、s16le、单声道。100 ms 一包，比 200 ms 少一半缓冲延迟。
  const PCM_RATE = 16000;
  const PCM_CHUNK = 1600;
  const VAD_THRESHOLD = 0.015;
  // 实时转翻：静音 0.5s 或说到 4s 就先切一段，尽量贴近同传
  const TRANSLATE_SILENCE_MS = 500;
  const TRANSLATE_MAX_MS = 4000;
  const MAX_PENDING_CHUNKS = 80; // 翻译期间最多缓存 8s 语音，回来再补发

  /* ---------------- 通用工具 ---------------- */
  const pad2 = (n) => String(n).padStart(2, '0');
  const clockStr = (d = new Date()) => `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
  const minuteKey = (d = new Date()) => `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  function joinSpeech(parts) {
    let out = '';
    for (const raw of parts || []) {
      const text = String(raw || '').trim();
      if (!text) continue;
      if (out && /[A-Za-z0-9.,!?;:'")\]]$/.test(out) && /^[A-Za-z0-9(\[]/.test(text)) out += ' ';
      out += text;
    }
    return out;
  }

  function setConn(text, cls = '') {
    $('#connText').textContent = text;
    const badge = $('#connBadge');
    badge.classList.remove('ok', 'err');
    if (cls) badge.classList.add(cls);
  }

  function setMeter(el, level) {
    el.style.width = `${Math.min(100, Math.round(level * 600))}%`;
  }

  // 始终把容器滚到最底部，让最新内容保持可见；
  // 用户手动向上翻时暂停跟随，滚回底部后自动恢复
  function autoScroll(el) {
    if (!el) return;
    if (el.dataset.follow === 'off') return;
    el.scrollTop = el.scrollHeight;
  }

  function bindFollow(el) {
    if (!el || el.dataset.followBound) return;
    el.dataset.followBound = '1';
    el.dataset.follow = 'on';
    const stop = () => { el.dataset.follow = 'off'; };
    el.addEventListener('wheel', (e) => { if (e.deltaY < 0) stop(); }, { passive: true });
    el.addEventListener('touchmove', stop, { passive: true });
    el.addEventListener('scroll', () => {
      if (el.scrollHeight - el.scrollTop - el.clientHeight < 24) el.dataset.follow = 'on';
    }, { passive: true });
  }

  // 'on' | 'bypass' | 'off'
  function setPipeline(asr, llm, tts) {
    const map = { asr, llm, tts };
    $$('#pipeline .chip').forEach((chip) => {
      const value = map[chip.dataset.leg] || 'off';
      chip.classList.remove('on', 'bypass', 'off');
      chip.classList.add(value);
      chip.title = value === 'on' ? '启用' : value === 'bypass' ? '已绕过' : '关闭';
    });
  }

  /* ---------------- 音频工具 ---------------- */
  function resample(input, from, to = 16000) {
    if (!input || !input.length) return new Float32Array(0);
    if (from === to) return input;
    const ratio = from / to;
    const outLen = Math.floor(input.length / ratio);
    const out = new Float32Array(outLen);
    for (let i = 0; i < outLen; i++) {
      const pos = i * ratio;
      const i0 = Math.floor(pos);
      const i1 = Math.min(i0 + 1, input.length - 1);
      const frac = pos - i0;
      out[i] = input[i0] * (1 - frac) + input[i1] * frac;
    }
    return out;
  }

  function floatToInt16(f32) {
    const out = new Int16Array(f32.length);
    for (let i = 0; i < f32.length; i++) {
      const s = Math.max(-1, Math.min(1, f32[i]));
      out[i] = s < 0 ? s * 0x8000 : s * 0x7fff;
    }
    return out;
  }

  function rmsOf(f32) {
    let sum = 0;
    for (let i = 0; i < f32.length; i++) sum += f32[i] * f32[i];
    return Math.sqrt(sum / (f32.length || 1));
  }

  /* ---------------- 发送端静音门控 ----------------
   * 静音时持续上传底噪会让流式 ASR 幻觉出「嗯/啊」等语气词。
   * 这里按自适应底噪判断：非语音片段不上传；恢复说话时补发前 400ms 防截字；
   * 句尾保留 600ms 帮 ASR 收尾；长时间静音每 20s 补一帧静音，避免服务端空闲超时。
   */
  const GATE_PREROLL_CHUNKS = 4;
  const GATE_HOLD_MS = 600;
  const GATE_KEEPALIVE_MS = 20000;
  const GATE_MIN_RMS = 0.012;

  class SilenceGate {
    reset() {
      this.speech = false;
      this.lastVoice = 0;
      this.noise = 0.006;
      this.preroll = [];
      this.lastSent = performance.now();
    }

    push(buf, rms) {
      const now = performance.now();
      const out = [];
      const threshold = Math.max(GATE_MIN_RMS, this.noise * 3);
      if (rms > threshold) {
        if (!this.speech) {
          out.push.apply(out, this.preroll);
          this.preroll = [];
          this.speech = true;
        }
        this.lastVoice = now;
        out.push(buf);
      } else if (this.speech && now - this.lastVoice <= GATE_HOLD_MS) {
        // 句尾静音窗：继续上传，让 ASR 有时间判停收尾
        out.push(buf);
      } else {
        this.speech = false;
        this.noise = this.noise * 0.95 + rms * 0.05;
        this.preroll.push(buf);
        if (this.preroll.length > GATE_PREROLL_CHUNKS) this.preroll.shift();
      }
      if (out.length) {
        this.lastSent = now;
      } else if (now - this.lastSent > GATE_KEEPALIVE_MS) {
        out.push(new ArrayBuffer(PCM_CHUNK * 2));
        this.lastSent = now;
      }
      return out;
    }
  }

  /* ---------------- 视频区频谱：跟随真实音量跳动 ---------------- */
  const viz = { level: 0 };
  function pushVizLevel(v) {
    if (!Number.isFinite(v) || v <= 0) return;
    const scaled = Math.min(1, v * 8); // 麦克风/TTS 的 RMS → 0~1
    if (scaled > viz.level) viz.level = scaled;
  }

  function concatF32(a, b) {
    if (!a || !a.length) return b;
    const out = new Float32Array(a.length + b.length);
    out.set(a, 0);
    out.set(b, a.length);
    return out;
  }

  class PcmPlayer {
    constructor() {
      this.ctx = null;
      this.nextAt = 0;
      this.sources = [];
    }

    ensure() {
      if (!this.ctx) {
        const AC = window.AudioContext || window.webkitAudioContext;
        this.ctx = new AC();
        this.nextAt = this.ctx.currentTime;
      }
      if (this.ctx.state === 'suspended') this.ctx.resume();
    }

    push(buffer) {
      this.ensure();
      const i16 = new Int16Array(buffer);
      if (!i16.length) return;
      const f32 = new Float32Array(i16.length);
      let sum = 0;
      for (let i = 0; i < i16.length; i++) {
        f32[i] = i16[i] / 32768;
        sum += f32[i] * f32[i];
      }
      pushVizLevel(Math.sqrt(sum / (i16.length || 1)));
      const audioBuf = this.ctx.createBuffer(1, f32.length, 24000);
      audioBuf.copyToChannel(f32, 0);
      const src = this.ctx.createBufferSource();
      src.buffer = audioBuf;
      src.connect(this.ctx.destination);
      const at = Math.max(this.ctx.currentTime + 0.03, this.nextAt);
      src.start(at);
      this.nextAt = at + audioBuf.duration;
      this.sources.push(src);
      src.onended = () => {
        const i = this.sources.indexOf(src);
        if (i >= 0) this.sources.splice(i, 1);
      };
    }

    clear() {
      for (const src of this.sources) {
        try { src.stop(); } catch (_) { /* ignore */ }
      }
      this.sources = [];
      if (this.ctx) this.nextAt = this.ctx.currentTime;
    }

    stop() {
      if (this.ctx) {
        try { this.ctx.close(); } catch (_) { /* ignore */ }
        this.ctx = null;
        this.nextAt = 0;
      }
    }
  }

  class MicRecorder {
    constructor({ onChunk, onLevel }) {
      this.onChunk = onChunk;
      this.onLevel = onLevel;
      this.active = false;
    }

    async start() {
      if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
        throw new Error('当前页面无法使用麦克风（需 HTTPS 或 localhost）');
      }
      this.stream = await navigator.mediaDevices.getUserMedia({
        audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true },
      });
      const AC = window.AudioContext || window.webkitAudioContext;
      this.ctx = new AC();
      await this.ctx.resume();
      this.source = this.ctx.createMediaStreamSource(this.stream);
      this.proc = this.ctx.createScriptProcessor(2048, 1, 1);
      this.pending = new Float32Array(0);
      this.proc.onaudioprocess = (ev) => {
        if (!this.active) return;
        const input = ev.inputBuffer.getChannelData(0);
        const mono = resample(input, this.ctx.sampleRate, 16000);
        this.pending = concatF32(this.pending, mono);
        while (this.pending.length >= PCM_CHUNK) {
          const chunk = this.pending.slice(0, PCM_CHUNK);
          this.pending = this.pending.slice(PCM_CHUNK);
          this.onChunk(floatToInt16(chunk).buffer, rmsOf(chunk));
        }
        if (this.onLevel) this.onLevel(rmsOf(input));
        pushVizLevel(rmsOf(input));
      };
      this.source.connect(this.proc);
      this.proc.connect(this.ctx.destination);
      this.active = true;
    }

    stop() {
      this.active = false;
      try { this.proc && this.proc.disconnect(); } catch (_) { /* ignore */ }
      try { this.source && this.source.disconnect(); } catch (_) { /* ignore */ }
      try { this.stream && this.stream.getTracks().forEach((t) => t.stop()); } catch (_) { /* ignore */ }
      try { this.ctx && this.ctx.close(); } catch (_) { /* ignore */ }
      this.proc = null;
      this.source = null;
      this.stream = null;
      this.ctx = null;
      if (this.onLevel) this.onLevel(0);
    }
  }

  /* ---------------- RTC WebSocket 客户端 ---------------- */
  class RtcClient {
    constructor({ language = 'auto', onEvent, onAudio, onClose } = {}) {
      this.language = language;
      this.onEvent = onEvent;
      this.onAudio = onAudio;
      this.onClose = onClose;
      this.ws = null;
      this.opened = false;
      this.closedByUs = false;
    }

    connect() {
      let url = `${rtcBaseUrl()}${RTC_PATH}?codec=pcm&rate=16000`;
      if (this.language && this.language !== 'auto') {
        url += `&language=${encodeURIComponent(this.language)}`;
      }
      this.url = url;
      return new Promise((resolve, reject) => {
        let settled = false;
        const ws = new WebSocket(url, [`bearer.${store.apiKey}`]);
        ws.binaryType = 'arraybuffer';
        this.ws = ws;
        const timer = setTimeout(() => {
          if (settled) return;
          settled = true;
          try { ws.close(); } catch (_) { /* ignore */ }
          reject(new Error('连接超时（8s）'));
        }, 8000);

        ws.onopen = () => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          this.opened = true;
          resolve(ws);
        };
        ws.onerror = () => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          reject(new Error('WebSocket 连接失败'));
        };
        ws.onclose = (ev) => {
          this.opened = false;
          if (this.onClose) this.onClose(ev);
        };
        ws.onmessage = (ev) => {
          if (typeof ev.data === 'string') {
            let msg;
            try { msg = JSON.parse(ev.data); } catch (_) { return; }
            if (this.onEvent) this.onEvent(msg);
          } else if (this.onAudio) {
            this.onAudio(ev.data);
          }
        };
      });
    }

    get ready() {
      return !!this.ws && this.ws.readyState === WebSocket.OPEN;
    }

    send(obj) {
      if (this.ready) this.ws.send(JSON.stringify(obj));
    }

    sendPcm(buffer) {
      if (this.ready) this.ws.send(buffer);
    }

    close(graceful = true) {
      this.closedByUs = true;
      if (graceful && this.ready) {
        try { this.ws.send(JSON.stringify({ event: 'finish' })); } catch (_) { /* ignore */ }
      }
      try { this.ws && this.ws.close(); } catch (_) { /* ignore */ }
      this.opened = false;
    }
  }

  /* ---------------- 示例音频 ---------------- */
  const wavCache = new Map();
  async function loadWav16k(url) {
    if (wavCache.has(url)) return wavCache.get(url);
    const res = await fetch(url, { cache: 'no-store' });
    if (!res.ok) throw new Error('示例音频不可用');
    const ab = await res.arrayBuffer();
    const AC = window.AudioContext || window.webkitAudioContext;
    const ctx = new AC();
    const decoded = await ctx.decodeAudioData(ab.slice(0));
    const f32 = resample(decoded.getChannelData(0), decoded.sampleRate, 16000);
    await ctx.close();
    wavCache.set(url, f32);
    return f32;
  }

  async function streamWav(url, onChunk, intervalMs = 50) {
    const f32 = await loadWav16k(url);
    for (let i = 0; i < f32.length; i += PCM_CHUNK) {
      const chunk = f32.subarray(i, i + PCM_CHUNK);
      onChunk(floatToInt16(chunk).buffer, rmsOf(chunk));
      await sleep(intervalMs);
    }
  }

  async function streamSample(onChunk, intervalMs = 50) {
    return streamWav('sample.wav', onChunk, intervalMs);
  }

  /* =========================================================
   *  会议记录
   * ========================================================= */
  const meeting = {
    client: null,
    mic: null,
    running: false,
    reconnecting: false,
    gate: null,
    segments: [],
    partial: '',
    partialLine: null,
    startedAt: 0,
    timer: null,
    commitAwaiting: false,
    commitTimer: null,
    speechSeen: false,
    speechStart: 0,
    lastVoice: 0,
    els: {},

    init() {
      this.els = {
        start: $('#meetStart'),
        stop: $('#meetStop'),
        sample: $('#meetSample'),
        lowLatency: $('#meetLowLatency'),
        clearBtn: $('#meetClear'),
        exportBtn: $('#meetExport'),
        timer: $('#meetTimer'),
        state: $('#meetState'),
        meter: $('#meetMeter'),
        transcript: $('#meetTranscript'),
        count: $('#meetCount'),
        hint: $('#meetSecureHint'),
      };
      this.els.start.addEventListener('click', () => this.start());
      this.els.stop.addEventListener('click', () => this.stop());
      this.els.sample.addEventListener('click', () => this.sample());
      this.els.clearBtn.addEventListener('click', () => this.clearScreen());
      this.els.exportBtn.addEventListener('click', () => this.exportMd());
      bindFollow(this.els.transcript);
    },

    // 清屏：清空已显示的转写和计数，不影响正在进行的录音/连接
    clearScreen() {
      this.segments = [];
      this.partial = '';
      this.els.count.textContent = '0 段';
      this.els.exportBtn.disabled = true;
      this.resetTranscript();
    },

    async start() {
      if (this.running) return;
      this.running = true;
      this.segments = [];
      this.partial = '';
      this.commitAwaiting = false;
      this.speechSeen = false;
      this.gate = new SilenceGate();
      this.clearCommitTimer();
      this.els.count.textContent = '0 段';
      this.els.exportBtn.disabled = true;
      this.resetTranscript();
      this.els.start.disabled = true;
      this.els.stop.disabled = false;
      this.els.state.textContent = '正在连接…';
      setPipeline('on', 'bypass', 'off');

      try {
        await this.openSession();
        setConn('已连接', 'ok');
        this.mic = new MicRecorder({
          onChunk: (buf, rms) => this.onChunk(buf, rms),
          onLevel: (v) => setMeter(this.els.meter, v),
        });
        try {
          await this.mic.start();
          this.els.state.textContent = '聆听中（纯 ASR）';
        } catch (err) {
          this.mic = null;
          this.els.state.textContent = '已连接（麦克风不可用）';
          this.els.hint.textContent = `${err.message}。可点「用示例音频测试」，或改用 HTTPS 访问。`;
        }
        this.startedAt = Date.now();
        this.timer = setInterval(() => {
          const total = Math.floor((Date.now() - this.startedAt) / 1000);
          this.els.timer.textContent = `${pad2(Math.floor(total / 60))}:${pad2(total % 60)}`;
        }, 500);
      } catch (err) {
        this.running = false;
        this.els.start.disabled = false;
        this.els.stop.disabled = true;
        this.els.state.textContent = `连接失败：${err.message}`;
        setConn('连接失败', 'err');
        setPipeline('off', 'off', 'off');
      }
    },

    async openSession() {
      if (this.gate) this.gate.reset();
      const client = new RtcClient({
        language: 'auto',
        onEvent: (msg) => this.onEvent(msg),
        onClose: (ev) => this.onClose(ev),
      });
      this.client = client;
      await client.connect();
      // 纯 ASR：bypass LLM，且不输出音频（v4：首次配置用 session.configure）
      client.send({
        event: 'session.configure',
        input: 'audio',
        output: 'text',
        bypass_llm: true,
        history: false,
        memory: false,
        agent: false,
        auto_deep: false,
      });
    },

    onEvent(msg) {
      if (msg.event === 'session.created') {
        this.els.state.textContent = this.mic ? '聆听中（纯 ASR）' : '已连接（无麦克风）';
        return;
      }
      if (msg.event === 'text') {
        this.partial = msg.text || '';
        this.setPartial(this.partial);
        return;
      }
      if (msg.event === 'finish_text') {
        const text = (msg.text || '').trim();
        this.partial = '';
        this.setPartial('');
        if (text) {
          const seg = { t: new Date(), text };
          this.segments.push(seg);
          this.appendSegment(seg);
          this.els.count.textContent = `${this.segments.length} 段`;
          this.els.exportBtn.disabled = false;
        }
        return;
      }
      if (msg.event === 'response.done' || msg.event === 'response.canceled') {
        this.commitAwaiting = false;
        this.clearCommitTimer();
        if (this.running) {
          this.els.state.textContent = this.mic ? '聆听中（纯 ASR）' : '已连接（无麦克风）';
        }
        return;
      }
      if (msg.event === 'finish' && this.running) {
        this.reconnect();
      }
    },

    onChunk(buf, rms) {
      if (this.client && this.gate) {
        const out = this.gate.push(buf, rms);
        for (let i = 0; i < out.length; i += 1) this.client.sendPcm(out[i]);
      }
      if (!this.mic || !this.els.lowLatency.checked || this.commitAwaiting) return;
      const now = performance.now();
      if (rms > VAD_THRESHOLD) {
        if (!this.speechSeen) this.speechStart = now;
        this.speechSeen = true;
        this.lastVoice = now;
        return;
      }
      if (!this.speechSeen) return;
      const silentFor = now - this.lastVoice;
      const longEnough = now - this.speechStart > 400;
      if (silentFor > 800 && longEnough) {
        this.commit();
      } else if (now - this.speechStart > 10000) {
        this.commit();
      }
    },

    commit() {
      if (!this.running || !this.client || this.commitAwaiting) return;
      this.commitAwaiting = true;
      this.speechSeen = false;
      this.client.send({ event: 'finish_audio' });
      this.els.state.textContent = '整理本句…';
      this.clearCommitTimer();
      this.commitTimer = setTimeout(() => {
        if (this.commitAwaiting) {
          this.commitAwaiting = false;
          if (this.running) this.els.state.textContent = this.mic ? '聆听中（纯 ASR）' : '已连接（无麦克风）';
        }
      }, 3000);
    },

    clearCommitTimer() {
      if (this.commitTimer) {
        clearTimeout(this.commitTimer);
        this.commitTimer = null;
      }
    },

    onClose(ev) {
      if (!this.running) return;
      if (this.client && this.client.closedByUs) return;
      if (ev && ev.code === 4401) {
        this.running = false;
        this.clearCommitTimer();
        if (this.mic) { this.mic.stop(); this.mic = null; }
        this.els.state.textContent = '鉴权失败：请检查 API Key';
        this.els.start.disabled = false;
        this.els.stop.disabled = true;
        setConn('鉴权失败', 'err');
        setPipeline('off', 'off', 'off');
        return;
      }
      this.els.state.textContent = '连接断开，准备重连…';
      setTimeout(() => { if (this.running) this.reconnect(); }, 400);
    },

    async reconnect() {
      if (!this.running || this.reconnecting) return;
      this.reconnecting = true;
      try {
        try { this.client && this.client.close(false); } catch (_) { /* ignore */ }
        await sleep(300);
        await this.openSession();
        this.els.state.textContent = this.mic ? '聆听中（纯 ASR）' : '已连接（无麦克风）';
      } catch (err) {
        this.els.state.textContent = `重连失败：${err.message}`;
        setTimeout(() => { if (this.running) this.reconnect(); }, 2000);
      } finally {
        this.reconnecting = false;
      }
    },

    async stop() {
      if (!this.running) return;
      this.running = false;
      this.clearCommitTimer();
      this.commitAwaiting = false;
      this.speechSeen = false;
      if (this.timer) clearInterval(this.timer);
      this.timer = null;
      if (this.mic) { this.mic.stop(); this.mic = null; }
      const client = this.client;
      this.client = null;
      if (client) {
        client.send({ event: 'finish_audio' });
        await sleep(1200);
        client.close(true);
      }
      this.els.state.textContent = '已结束';
      this.els.start.disabled = false;
      this.els.stop.disabled = true;
      setMeter(this.els.meter, 0);
      setConn('未连接');
      setPipeline('off', 'off', 'off');
    },

    async sample() {
      try {
        if (!this.running) await this.start();
        if (!this.running) return;
        this.els.state.textContent = '正在推送示例音频…';
        await streamSample((buf) => this.client && this.client.sendPcm(buf), 50);
        this.commit();
      } catch (err) {
        this.els.state.textContent = `示例音频失败：${err.message}`;
      }
    },

    resetTranscript() {
      this.els.transcript.innerHTML = '<div class="empty">点击「开始记录」，说话内容会实时出现在这里。</div>';
      this.els.transcript.dataset.follow = 'on';
      this.els.transcript.scrollTop = 0;
      this.partialLine = null;
    },

    appendSegment(seg) {
      const box = this.els.transcript;
      const empty = box.querySelector('.empty');
      if (empty) empty.remove();
      const line = document.createElement('div');
      line.className = 'line';
      line.innerHTML = `<span class="time">${clockStr(seg.t)}</span><p></p>`;
      line.querySelector('p').textContent = seg.text;
      box.appendChild(line);
      autoScroll(box);
    },

    setPartial(text) {
      const box = this.els.transcript;
      if (!text) {
        box.querySelectorAll('.live-line').forEach((el) => el.remove());
        this.partialLine = null;
        return;
      }
      const empty = box.querySelector('.empty');
      if (empty) empty.remove();
      if (!this.partialLine || !this.partialLine.isConnected) {
        const block = document.createElement('div');
        block.className = 'live-line';
        block.innerHTML = '<div class="live-tag">正在识别</div><p></p>';
        box.appendChild(block);
        this.partialLine = block;
      }
      this.partialLine.querySelector('p').textContent = text;
      autoScroll(box);
    },

    exportMd() {
      const now = new Date();
      const stamp = `${now.getFullYear()}${pad2(now.getMonth() + 1)}${pad2(now.getDate())}-${pad2(now.getHours())}${pad2(now.getMinutes())}`;
      const transcript = this.segments.map((s) => `- [${clockStr(s.t)}] ${s.text}`).join('\n');
      const md = [
        '# 会议记录',
        '',
        `- 生成时间：${now.toLocaleString('zh-CN')}`,
        `- 转写段落：${this.segments.length}`,
        '',
        '## 完整转写',
        '',
        transcript,
        '',
      ].join('\n');
      const blob = new Blob([md], { type: 'text/markdown;charset=utf-8' });
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = `会议记录-${stamp}.md`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 1500);
    },
  };

  /* =========================================================
   *  实时转翻
   * ========================================================= */
  const LANG_NAMES = { auto: '自动识别', zh: '中文', en: 'English', ja: '日本語', ko: '한국어' };

  const trans = {
    client: null,
    mic: null,
    running: false,
    reconnecting: false,
    awaiting: false,
    gate: null,
    awaitingTimer: null,
    speechSeen: false,
    speechStart: 0,
    lastVoice: 0,
    noiseFloor: 0.004,
    pendingPcm: [],
    flushTimer: null,
    partial: '',
    pairCount: 0,
    pendingSource: '',
    pendingBlock: null,
    curSub: null,
    partialBlock: null,
    partialDst: null,
    previewClient: null,
    previewBusy: false,
    previewQueued: false,
    previewTimer: null,
    previewLastAt: 0,
    previewText: '',
    previewTarget: null,
    previewGen: 0,
    player: new PcmPlayer(),
    els: {},

    init() {
      this.els = {
        start: $('#trStart'),
        stop: $('#trStop'),
        commit: $('#trCommit'),
        sample: $('#trSample'),
        clearBtn: $('#trClear'),
        state: $('#trState'),
        meter: $('#trMeter'),
        source: $('#trSubs'),
        pairCount: $('#trPairCount'),
        text: $('#trText'),
        send: $('#trSend'),
        hint: $('#trSecureHint'),
      };
      this.els.start.addEventListener('click', () => this.start());
      this.els.stop.addEventListener('click', () => this.stop());
      this.els.commit.addEventListener('click', () => this.commit());
      this.els.sample.addEventListener('click', () => this.sample());
      this.els.clearBtn.addEventListener('click', () => this.resetViews());
      this.els.send.addEventListener('click', () => this.sendText());
      bindFollow(this.els.source);
      this.els.text.addEventListener('keydown', (ev) => {
        if (ev.key === 'Enter') { ev.preventDefault(); this.sendText(); }
      });
      $('#speakOut').addEventListener('change', () => {
        if (this.client && this.running) {
          this.client.send({
            event: 'session.config.patch',
            output: $('#speakOut').checked ? 'audio+text' : 'text',
          });
        }
        setPipeline('on', 'on', $('#speakOut').checked ? 'on' : 'off');
      });
      ['srcLang', 'dstLang'].forEach((id) => {
        $(`#${id}`).addEventListener('change', () => {
          if (this.client && this.running) {
            const src = $('#srcLang').value;
            this.client.send({
              event: 'session.config.patch',
              prompt: buildTranslatePrompt(),
              language: src === 'auto' ? 'auto' : src,
            });
          }
        });
      });
      this.resetViews();
    },

    resetViews() {
      this.closePreview();
      this.pairCount = 0;
      this.partial = '';
      this.pendingSource = '';
      this.pendingBlock = null;
      this.curSub = null;
      this.partialBlock = null;
      this.partialDst = null;
      this.previewTarget = null;
      this.previewText = '';
      this.els.source.innerHTML = '<div class="empty">说话后，这里会显示中文和对应译文。</div>';
      this.els.source.dataset.follow = 'on';
      this.els.source.scrollTop = 0;
      this.els.pairCount.textContent = '0 句';
    },

    async start() {
      if (this.running) return;
      this.running = true;
      this.awaiting = false;
      this.speechSeen = false;
      this.noiseFloor = 0.004;
      this.gate = new SilenceGate();
      this.pendingPcm = [];
      if (this.flushTimer) { clearTimeout(this.flushTimer); this.flushTimer = null; }
      this.clearAwaitTimer();
      this.els.start.disabled = true;
      this.els.stop.disabled = false;
      this.els.commit.disabled = false;
      this.els.state.textContent = '正在连接…';
      this.player.ensure();
      setPipeline('on', 'on', $('#speakOut').checked ? 'on' : 'off');

      try {
        await this.openSession();
        setConn('已连接', 'ok');
        this.mic = new MicRecorder({
          onChunk: (buf, rms) => this.onChunk(buf, rms),
          onLevel: (v) => setMeter(this.els.meter, v),
        });
        try {
          await this.mic.start();
          this.els.state.textContent = '聆听中';
        } catch (err) {
          this.mic = null;
          this.els.state.textContent = '已连接（文本模式）';
          this.els.hint.textContent = `${err.message}。可直接在下方输入文本翻译，或点「用示例音频测试」。`;
        }
      } catch (err) {
        this.running = false;
        this.els.start.disabled = false;
        this.els.stop.disabled = true;
        this.els.commit.disabled = true;
        this.els.state.textContent = `连接失败：${err.message}`;
        setConn('连接失败', 'err');
        setPipeline('off', 'off', 'off');
      }
    },

    async openSession() {
      if (this.gate) this.gate.reset();
      const src = $('#srcLang').value;
      const speak = $('#speakOut').checked;
      const client = new RtcClient({
        language: src,
        onEvent: (msg) => this.onEvent(msg),
        onAudio: (buf) => { if ($('#speakOut').checked) this.player.push(buf); },
        onClose: (ev) => this.onClose(ev),
      });
      this.client = client;
      await client.connect();
      client.send({
        event: 'session.configure',
        input: 'both',
        output: speak ? 'audio+text' : 'text',
        bypass_llm: false,
        history: false,
        memory: false,
        agent: false,
        auto_deep: false,
        enable_thinking: false,
        send_reasoning: false,
        prompt: buildTranslatePrompt(),
        language: src,
      });
    },

    onClose(ev) {
      if (!this.running) return;
      if (this.client && this.client.closedByUs) return;
      if (ev && ev.code === 4401) {
        this.running = false;
        this.clearAwaitTimer();
        if (this.mic) { this.mic.stop(); this.mic = null; }
        this.els.state.textContent = '鉴权失败：请检查 API Key';
        this.els.start.disabled = false;
        this.els.stop.disabled = true;
        this.els.commit.disabled = true;
        setConn('鉴权失败', 'err');
        setPipeline('off', 'off', 'off');
        return;
      }
      this.els.state.textContent = '连接断开，准备重连…';
      setTimeout(() => { if (this.running) this.reconnect(); }, 400);
    },

    async reconnect() {
      if (!this.running || this.reconnecting) return;
      this.reconnecting = true;
      try {
        this.pendingPcm = [];
        this.awaiting = false;
        this.clearAwaitTimer();
        if (this.flushTimer) { clearTimeout(this.flushTimer); this.flushTimer = null; }
        try { this.client && this.client.close(false); } catch (_) { /* ignore */ }
        await sleep(300);
        await this.openSession();
        this.els.state.textContent = this.mic ? '聆听中' : '已连接（文本模式）';
      } catch (err) {
        this.els.state.textContent = `重连失败：${err.message}`;
        setTimeout(() => { if (this.running) this.reconnect(); }, 2000);
      } finally {
        this.reconnecting = false;
      }
    },

    async stop() {
      if (!this.running) return;
      this.running = false;
      this.clearAwaitTimer();
      if (this.flushTimer) { clearTimeout(this.flushTimer); this.flushTimer = null; }
      this.pendingPcm = [];
      if (this.mic) { this.mic.stop(); this.mic = null; }
      this.closePreview();
      const client = this.client;
      this.client = null;
      if (client) client.close(true);
      this.player.stop();
      this.els.start.disabled = false;
      this.els.stop.disabled = true;
      this.els.commit.disabled = true;
      this.els.state.textContent = '已停止';
      setMeter(this.els.meter, 0);
      setConn('未连接');
      setPipeline('off', 'off', 'off');
    },

    onChunk(buf, rms) {
      if (!this.running || !this.client) return;
      const gated = this.gate ? this.gate.push(buf, rms) : [buf];
      if (this.awaiting) {
        // 翻译期间不丢音：先缓存，response.done 后再补发
        for (let i = 0; i < gated.length; i += 1) {
          this.pendingPcm.push(gated[i]);
          if (this.pendingPcm.length > MAX_PENDING_CHUNKS) this.pendingPcm.shift();
        }
        return;
      }
      for (let i = 0; i < gated.length; i += 1) this.client.sendPcm(gated[i]);
      if (!$('#autoCommit').checked) return;
      const now = performance.now();
      // 自适应噪声阈值：安静时持续估计底噪，嘈杂环境不会一直被当成“有人在说”
      const threshold = Math.max(VAD_THRESHOLD, this.noiseFloor * 3);
      if (rms > threshold) {
        if (!this.speechSeen) this.speechStart = now;
        this.speechSeen = true;
        this.lastVoice = now;
        return;
      }
      if (!this.speechSeen) {
        this.noiseFloor = this.noiseFloor * 0.95 + rms * 0.05;
        return;
      }
      const silentFor = now - this.lastVoice;
      const longEnough = now - this.speechStart > 400;
      if (silentFor > TRANSLATE_SILENCE_MS && longEnough) {
        this.commit();
      } else if (now - this.speechStart > TRANSLATE_MAX_MS) {
        this.commit();
      }
    },

    commit() {
      if (!this.running || !this.client || this.awaiting) return;
      this.awaiting = true;
      this.speechSeen = false;
      this.client.send({ event: 'finish_audio' });
      this.els.state.textContent = '翻译中…';
      this.startAwaitTimer();
    },

    resumeAfterResponse() {
      this.clearAwaitTimer();
      if (this.flushTimer) clearTimeout(this.flushTimer);
      this.previewText = '';
      // 等新聆听轮就绪后再补发缓存，避免刚好卡在服务端切换的空档
      this.flushTimer = setTimeout(() => {
        this.flushTimer = null;
        if (!this.running) { this.pendingPcm = []; return; }
        this.awaiting = false;
        const list = this.pendingPcm;
        this.pendingPcm = [];
        for (const buf of list) {
          if (this.client) this.client.sendPcm(buf);
        }
        this.els.state.textContent = this.mic ? '聆听中' : '已连接（文本模式）';
      }, 50);
    },

    startAwaitTimer() {
      this.clearAwaitTimer();
      this.awaitingTimer = setTimeout(() => {
        if (this.awaiting) this.resumeAfterResponse();
      }, 6000);
    },

    clearAwaitTimer() {
      if (this.awaitingTimer) {
        clearTimeout(this.awaitingTimer);
        this.awaitingTimer = null;
      }
    },

    async sample() {
      try {
        if (!this.running) await this.start();
        if (!this.running) return;
        this.els.state.textContent = '正在推送示例音频…';
        await streamSample((buf, rms) => this.onChunk(buf, rms), 50);
        // 等可能正在进行的翻译结束，再补一次提交，确保尾部也翻译
        const waitUntil = Date.now() + 8000;
        while (this.running && this.awaiting && Date.now() < waitUntil) await sleep(100);
        this.commit();
      } catch (err) {
        this.els.state.textContent = `示例音频失败：${err.message}`;
      }
    },

    async sendText() {
      const input = this.els.text;
      const text = input.value.trim();
      if (!text) return;
      if (!this.running) await this.start();
      if (!this.running || !this.client || !this.client.ready) return;
      input.value = '';
      this.addSource(text, '输入');
      this.awaiting = true;
      this.els.state.textContent = '翻译中…';
      this.startAwaitTimer();
      this.client.send({ event: 'text', text });
      this.client.send({ event: 'finish_text' });
    },

    onEvent(msg) {
      switch (msg.event) {
        case 'session.created':
          this.els.state.textContent = this.mic ? '聆听中' : '已连接（文本模式）';
          break;
        case 'text':
          this.partial = msg.text || '';
          this.renderPartial();
          this.schedulePreview();
          break;
        case 'finish_text': {
          const text = (msg.text || '').trim();
          this.partial = '';
          if (text) this.addSource(text, 'ASR');
          else this.removePartial();
          this.schedulePreview();
          break;
        }
        case 'response.created':
          this.clearAwaitTimer();
          this.awaiting = true;
          this.beginSubtitle();
          this.els.state.textContent = '翻译中…';
          break;
        case 'llm.delta': {
          if (!this.curSub) this.beginSubtitle();
          this.curSub.dst.textContent += msg.text || '';
          autoScroll(this.els.source);
          break;
        }
        case 'response.done':
        case 'response.canceled': {
          if (this.curSub) {
            const dst = this.curSub.dst;
            if (!dst.textContent.trim()) dst.textContent = '（无译文）';
            dst.classList.remove('streaming');
            this.curSub = null;
          }
          this.resumeAfterResponse();
          break;
        }
        case 'finish':
          if (this.running) this.reconnect();
          break;
        default:
          break;
      }
    },

    clearEmpty() {
      this.els.source.querySelectorAll('.empty').forEach((el) => el.remove());
    },

    createSubBlock(text, pending = false) {
      this.clearEmpty();
      const block = document.createElement('div');
      block.className = `sub-block${pending ? ' pending' : ''}`;
      block.innerHTML = `<div class="sub-time">${minuteKey(new Date())}</div><div class="sub-src"></div>`;
      block.querySelector('.sub-src').textContent = text || '';
      this.els.source.appendChild(block);
      return block;
    },

    addSource(text) {
      const clean = (text || '').trim();
      if (!clean) return;
      if (this.pendingSource) this.pendingSource += ' ';
      this.pendingSource += clean;
      // 没有已存在的待翻译块时，直接把正在预览的草稿块升级为待翻译块，
      // 保留它下面的预览译文，避免中文块闪一下重建。
      if (!this.pendingBlock && this.partialBlock && this.partialBlock.isConnected) {
        const block = this.partialBlock;
        block.querySelectorAll('.live-tag').forEach((el) => el.remove());
        block.classList.remove('partial-block');
        block.classList.add('pending');
        block.querySelector('.sub-src').textContent = this.pendingSource;
        this.pendingBlock = block;
        this.partialBlock = null;
        autoScroll(this.els.source);
        return;
      }
      this.renderPending();
    },

    renderPending() {
      if (!this.pendingBlock) {
        this.pendingBlock = this.createSubBlock(this.pendingSource, true);
      } else {
        this.clearEmpty();
        this.pendingBlock.querySelector('.sub-src').textContent = this.pendingSource;
      }
      autoScroll(this.els.source);
    },

    beginSubtitle() {
      this.clearEmpty();
      let block = this.pendingBlock;
      if (!block) block = this.createSubBlock(this.pendingSource || '（未识别到文字）', false);
      block.classList.remove('pending');
      const src = block.querySelector('.sub-src');
      if (!src.textContent.trim()) src.textContent = '（未识别到文字）';
      // 正式译文接管：丢弃预览会话的在途结果，复用同一行英文
      this.dropPreviewTarget();
      let dst = block.querySelector('.sub-dst');
      if (!dst) {
        dst = document.createElement('div');
        block.appendChild(dst);
      }
      dst.textContent = '';
      dst.className = 'sub-dst streaming';
      this.curSub = { block, dst };
      this.pendingBlock = null;
      this.pendingSource = '';
      this.pairCount += 1;
      this.els.pairCount.textContent = `${this.pairCount} 句`;
      autoScroll(this.els.source);
      return dst;
    },

    renderPartial() {
      if (!this.partial) { this.removePartial(); return; }
      this.clearEmpty();
      if (!this.partialBlock || !this.partialBlock.isConnected) {
        const block = document.createElement('div');
        block.className = 'sub-block partial-block';
        block.innerHTML = '<div class="live-tag">正在识别</div><div class="sub-src"></div>';
        const dst = document.createElement('div');
        dst.className = 'sub-dst preview';
        block.appendChild(dst);
        this.els.source.appendChild(block);
        this.partialBlock = block;
        this.partialDst = dst;
      }
      this.partialBlock.querySelector('.sub-src').textContent = this.partial;
      autoScroll(this.els.source);
    },

    removePartial() {
      this.els.source.querySelectorAll('.partial-block').forEach((el) => el.remove());
      this.partialBlock = null;
      this.partialDst = null;
    },

    /* ---------- 实时预览翻译（独立轻量文本会话） ---------- */
    schedulePreview() {
      if (!this.running) return;
      const text = (this.partial || '').trim();
      if (text.length < 2 || text === this.previewText) return;
      if (this.previewTimer) clearTimeout(this.previewTimer);
      // 防抖 + 最小间隔，避免每来一个草稿包就打一次模型
      const wait = Math.max(320, this.previewLastAt + 900 - Date.now());
      this.previewTimer = setTimeout(() => {
        this.previewTimer = null;
        this.runPreview();
      }, wait);
    },

    async ensurePreviewSession() {
      if (this.previewClient && this.previewClient.ready) return this.previewClient;
      const src = $('#srcLang').value;
      let self = this;
      const c = new RtcClient({
        language: src,
        onEvent: (msg) => self.onPreviewEvent(msg, c),
        onClose: () => {
          if (self.previewClient !== c) return;
          self.previewClient = null;
          self.previewBusy = false;
        },
      });
      this.previewClient = c;
      await c.connect();
      c.send({
        event: 'session.configure',
        input: 'text',
        output: 'text',
        bypass_llm: false,
        history: false,
        memory: false,
        agent: false,
        auto_deep: false,
        enable_thinking: false,
        send_reasoning: false,
        fast_max_tokens: 180,
        prompt: buildTranslatePrompt(),
      });
      return c;
    },

    async runPreview() {
      if (!this.running) return;
      const raw = (this.partial || '').trim();
      if (raw.length < 2) return;
      this.previewText = raw;
      const target = this.partialDst && this.partialDst.isConnected ? this.partialDst : null;
      if (!target) return;
      if (this.previewBusy) { this.previewQueued = true; return; }
      let c;
      try { c = await this.ensurePreviewSession(); } catch (_) { return; }
      if (!this.running) return;
      this.previewBusy = true;
      this.previewQueued = false;
      this.previewLastAt = Date.now();
      this.previewGen += 1;
      this.previewTarget = target;
      target.textContent = '';
      target.classList.add('streaming');
      try {
        c.send({ event: 'text', text: raw.slice(0, 200) });
        c.send({ event: 'finish_text' });
      } catch (_) {
        this.previewBusy = false;
      }
    },

    onPreviewEvent(msg, c) {
      if (this.previewClient !== c) return;
      const ev = msg.event;
      if (ev === 'response.created') {
        if (this.previewTarget) this.previewTarget.textContent = '';
      } else if (ev === 'llm.delta') {
        if (!this.previewTarget) return;
        this.previewTarget.textContent += msg.text || '';
        autoScroll(this.els.source);
      } else if (ev === 'response.done' || ev === 'response.canceled') {
        if (this.previewTarget) this.previewTarget.classList.remove('streaming');
        this.previewBusy = false;
        const queued = this.previewQueued;
        this.previewQueued = false;
        if (queued && this.running) this.runPreview();
      } else if (ev === 'finish') {
        try { c.close(false); } catch (_) { /* ignore */ }
        if (this.previewClient === c) this.previewClient = null;
        this.previewBusy = false;
      }
    },

    dropPreviewTarget() {
      this.previewTarget = null;
      this.previewGen += 1;
      if (this.previewBusy && this.previewClient) {
        try { this.previewClient.send({ event: 'cancel' }); } catch (_) { /* ignore */ }
      }
    },

    closePreview() {
      if (this.previewTimer) { clearTimeout(this.previewTimer); this.previewTimer = null; }
      this.previewTarget = null;
      this.previewBusy = false;
      this.previewQueued = false;
      this.previewText = '';
      const c = this.previewClient;
      this.previewClient = null;
      if (c) { try { c.close(false); } catch (_) { /* ignore */ } }
    },
  };

  function buildTranslatePrompt() {
    const src = $('#srcLang').value;
    const dst = $('#dstLang').value;
    const srcName = LANG_NAMES[src] || src;
    const dstName = LANG_NAMES[dst] || dst;
    if (src === dst) {
      return `你是实时同声传译引擎。请把用户输入的${dstName}润色得更自然、口语化，只输出润色后的${dstName}文本，不要解释。`;
    }
    return `你是实时同声传译引擎。把用户输入的${src === 'auto' ? '语音内容' : srcName}翻译成${dstName}。只输出${dstName}译文，不要解释、不要加引号、不要重复原文、不要输出多余内容。保持口语化、简洁。`;
  }

  /* =========================================================
   *  快问快答
   * ========================================================= */
  const DEFAULT_QA_KNOWLEDGE = `【澎峰科技】
- 成立于 2016 年，总部在北京，核心团队来自中科院。
- 一直致力于算力基础软件和 AI 解决方案，为算力芯片和算力软件提供计算加速服务。
- 合作客户包括海光、中科院、沐曦、燧原等。
- 使命：用算力基础软件提升算力效率，让国产异构算力从"可用"做到"好用、高效使用"。

【企业 AI 平台】
- 随着企业 AI 应用深入，算力设备、模型服务和运维需求持续增长；分散资源的统一管理与运行问题的及时发现处理，成为企业建设 AI 能力的重要课题。
- 平台把企业内的算力资源、模型部署、运行状态统一呈现与管理，帮助运维团队在统一控制面掌握资源使用和运行情况。
- 链路：资源统一纳管（多厂商、多架构，节点和加速卡一屏掌握）→ 模型服务编排（登记部署、调度、弹性恢复、路由）→ Agent 智能运维（智能体授权接入、查询诊断执行、全程留痕），形成从卡到模型再到运维的全链路闭环。

【核心优势】
- 异构兼容：海光、沐曦、燧原、寒武纪、华为、平头哥。
- 私有化：全内网、数据不出域、权限审批审计一体。

【FlagOS】
- 澎峰参与共建的开源软件栈，统一编译器、算子库、训练推理框架，覆盖 21 家厂商 32 款芯片，是"让国产卡好用"的具体工作。
- FlagOS 由北京智源人工智能研究院牵头研发，面向多种 AI 芯片，实现"一次开发、跨芯迁移"。

【实测】
- DeepSeek-V4.1 在国产卡上 Prefill 峰值 6.9 万 tokens/s，Decode 单 token 延迟比基线低 8.3%。

【Token 工厂（按以上资料理解）】
- 以 FlagOS 和算力基础软件为底座，把多厂商、多架构算力统一纳管，再通过模型服务编排和 Agent 运维，把异构算力持续、稳定地转化为大模型推理的 token 产出。
- 关注吞吐、单 token 延迟和运行状态可观测，让国产卡从"可用"走向"好用、高效使用"。

【名称校准】
- 公司正确名称是"澎峰科技"；语音识别可能误写成"鹏丰、鹏峰、彭峰、彭丰、澎丰、蓬峰、朋峰"等，遇到时先说明正确名称，再回答。`;

  const COMPANY_ALIAS_RE = /(鹏丰|鹏峰|彭峰|彭丰|澎丰|蓬峰|蓬丰|朋峰|朋丰)/;

  function calibrateQuestion(text) {
    const match = text.match(COMPANY_ALIAS_RE);
    if (!match) return { text, changed: false, from: '' };
    return {
      text: text.replace(new RegExp(match[1], 'g'), '澎峰'),
      changed: true,
      from: match[1],
    };
  }

  function parseTargetChars(text) {
    const m = text.match(/(\d{2,4})\s*(?:个)?字/);
    if (m) return parseInt(m[1], 10);
    const cn = {
      一百: 100, 二百: 200, 三百: 300, 四百: 400, 五百: 500,
      六百: 600, 七百: 700, 八百: 800, 九百: 900, 一千: 1000,
    };
    for (const [key, value] of Object.entries(cn)) {
      if (text.includes(`${key}字`) || text.includes(`${key}个字`)) return value;
    }
    return 0;
  }

  function qaMaxTokens(level) {
    return level === 'brief' ? 160 : level === 'detail' ? 640 : 320;
  }

  function buildQaPrompt(level, knowledge = '', useKnowledge = false) {
    const style = level === 'brief'
      ? '回答要简短，1 到 3 句话，控制在 80 字以内。'
      : level === 'detail'
        ? '先用一句话给结论，再用编号列出要点；每个要点一句话，不要 Markdown 标题，不要展开细节，确保覆盖问题的每个部分，总字数控制在 290 字以内。'
        : '先给结论，再补充关键点，3 到 4 句话，控制在 160 字以内。';
    let prompt = `你是快问快答助手。${style}
天气、气温等数据类问题直接给结论，1 到 2 句话即可，不要展开。
如果用户消息里包含「[实时天气数据]」，必须严格依据这些数据回答，不要说无法获取天气，也不要编造数据。
如果没有实时数据而问题又依赖实时信息（天气、股价、新闻、比分等），直接说明你拿不到实时数据，不要猜测。`;
    if (useKnowledge && knowledge.trim()) {
      prompt += `\n\n[预置知识]\n${knowledge.trim()}\n\n回答公司/产品相关问题时，优先依据以上资料，用你自己的话概括，不要逐字照读；先给一句定位，再列 2 到 4 个要点。介绍公司/产品时可分点，长度可放宽到 290 字以内。介绍澎峰科技时，优先包含成立时间、总部、团队背景和主营业务；介绍 Token 工厂或平台时，说明"资源纳管→模型服务编排→Agent 运维"的闭环，并可引用实测数据（Prefill 峰值 6.9 万 tokens/s，Decode 单 token 延迟比基线低 8.3%）。资料没有提到的具体数字、客户或产品名不要编造；资料不足时直接说明资料没有提到。`;
    }
    return prompt;
  }

  const WMO_TEXT = {
    0: '晴', 1: '大部晴朗', 2: '多云', 3: '阴', 45: '雾', 48: '雾凇',
    51: '小毛毛雨', 53: '毛毛雨', 55: '大毛毛雨', 56: '冻毛毛雨', 57: '强冻毛毛雨',
    61: '小雨', 63: '中雨', 65: '大雨', 66: '冻雨', 67: '强冻雨',
    71: '小雪', 73: '中雪', 75: '大雪', 77: '雪粒',
    80: '阵雨', 81: '强阵雨', 82: '暴雨', 85: '阵雪', 86: '强阵雪',
    95: '雷暴', 96: '雷暴伴小冰雹', 99: '雷暴伴大冰雹',
  };

  const WEATHER_RE = /天气|气温|温度|下雨|降雨|下雪|降水|冷不冷|热不热|穿什么|风力|湿度/;

  async function fetchJson(url, timeout = 8000) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeout);
    try {
      const res = await fetch(url, { signal: ctrl.signal, cache: 'no-store' });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return await res.json();
    } finally {
      clearTimeout(timer);
    }
  }

  async function geocodeCity(city) {
    const names = /[市县区]$/.test(city) ? [city] : [`${city}市`, city];
    for (const name of names) {
      try {
        const data = await fetchJson(
          `https://geocoding-api.open-meteo.com/v1/search?name=${encodeURIComponent(name)}&count=1&language=zh&format=json&countryCode=CN`,
        );
        const hit = data && data.results && data.results[0];
        if (hit) return hit;
      } catch (_) { /* 尝试下一个写法 */ }
    }
    // 保底：长沙市中心
    if (city === '长沙') return { name: '长沙', latitude: 28.19874, longitude: 112.97087 };
    return null;
  }

  function weatherDayOffset(question) {
    if (/后天/.test(question)) return 2;
    if (/今天|今日|现在|当前/.test(question)) return 0;
    return 1;
  }

  // 常见城市名：问题里点名了城市就用问题里的，避免城市框固定导致答错城市
  const CITY_HINTS = [
    '长沙', '北京', '上海', '广州', '深圳', '杭州', '成都', '武汉', '西安', '南京',
    '天津', '重庆', '苏州', '郑州', '合肥', '济南', '青岛', '大连', '厦门', '福州',
    '昆明', '贵阳', '南宁', '海口', '南昌', '太原', '石家庄', '沈阳', '长春', '哈尔滨',
    '兰州', '西宁', '银川', '乌鲁木齐', '拉萨', '呼和浩特', '珠海', '东莞', '佛山', '无锡',
    '宁波', '温州', '三亚', '桂林', '洛阳', '徐州', '常州', '烟台', '泉州', '嘉兴',
  ];

  function cityFromQuestion(question, fallback) {
    for (const city of CITY_HINTS) {
      if (question.includes(city)) return city;
    }
    return fallback;
  }

  async function weatherText(city, question) {
    const geo = await geocodeCity(city);
    if (!geo) return '';
    const data = await fetchJson(
      `https://api.open-meteo.com/v1/forecast?latitude=${geo.latitude}&longitude=${geo.longitude}` +
      '&current=temperature_2m,apparent_temperature,weather_code,wind_speed_10m,relative_humidity_2m' +
      '&daily=weather_code,temperature_2m_max,temperature_2m_min,precipitation_probability_max' +
      '&timezone=auto&forecast_days=3',
      9000,
    );
    const d = data && data.daily;
    if (!d || !Array.isArray(d.time) || !d.time.length) return '';
    const all = /未来|三天|这几天|几天/.test(question);
    const indexes = all ? [0, 1, 2] : [weatherDayOffset(question)];
    const label = geo.name || city;
    const parts = [];
    // 问今天/现在时，附一条实时观测值，比只看日预报更贴近体感
    const cur = data.current;
    if (indexes.includes(0) && cur && cur.temperature_2m != null) {
      const cdesc = WMO_TEXT[cur.weather_code] || '天气未知';
      const app = cur.apparent_temperature != null ? `，体感 ${cur.apparent_temperature}°C` : '';
      const wind = cur.wind_speed_10m != null ? `，风速 ${cur.wind_speed_10m}km/h` : '';
      parts.push(`${label} 当前实况：${cdesc}，${cur.temperature_2m}°C${app}${wind}`);
    }
    for (const i of indexes) {
      if (i >= d.time.length) continue;
      const dayName = i === 0 ? '今天' : i === 1 ? '明天' : i === 2 ? '后天' : `第 ${i + 1} 天`;
      const desc = WMO_TEXT[d.weather_code && d.weather_code[i]] || '天气未知';
      const max = d.temperature_2m_max && d.temperature_2m_max[i];
      const min = d.temperature_2m_min && d.temperature_2m_min[i];
      const pp = d.precipitation_probability_max && d.precipitation_probability_max[i];
      const temp = (min != null && max != null) ? `${min}~${max}°C` : '气温未知';
      const rain = pp != null ? `降水概率 ${pp}%` : '降水概率未知';
      parts.push(`${label} ${dayName}（${d.time[i]}）：${desc}，${temp}，${rain}`);
    }
    return parts.join('；');
  }

  const qa = {
    client: null,
    asrClient: null,
    gate: null,
    mic: null,
    player: new PcmPlayer(),
    busy: false,
    turns: 0,
    cur: null,
    timer: null,
    kbTimer: null,
    targetChars: 0,
    continueCount: 0,
    lastContinueLen: 0,
    continueTail: '',
    continuePromptActive: false,
    voiceState: 'idle',
    voiceBubble: null,
    voiceParts: [],
    voiceTimer: null,
    ttsClient: null,
    ttsQueue: [],
    ttsText: '',
    ttsBusy: false,
    ttsMuted: false,
    voiceSpeechSeen: false,
    voiceStart: 0,
    voiceLastVoice: 0,
    voiceNoise: 0.004,
    els: {},

    init() {
      this.els = {
        city: $('#qaCity'),
        length: $('#qaLength'),
        speak: $('#qaSpeak'),
        clear: $('#qaClear'),
        state: $('#qaState'),
        meta: $('#qaMeta'),
        messages: $('#qaMessages'),
        input: $('#qaInput'),
        send: $('#qaSend'),
        mic: $('#qaMic'),
        voiceSample: $('#qaVoiceSample'),
        stop: $('#qaStop'),
        secureHint: $('#qaSecureHint'),
        useKb: $('#qaUseKb'),
        knowledge: $('#qaKnowledge'),
        kbReset: $('#qaKbReset'),
        ttsStop: $('#qaTtsStop'),
      };
      let savedKb = null;
      let savedKbOn = null;
      try {
        savedKb = localStorage.getItem('rtcDemoQaKb');
        savedKbOn = localStorage.getItem('rtcDemoQaKbEnabled');
      } catch (_) { /* ignore */ }
      this.els.knowledge.value = savedKb !== null ? savedKb : DEFAULT_QA_KNOWLEDGE;
      this.els.useKb.checked = savedKbOn !== '0';
      this.els.send.addEventListener('click', () => this.ask());
      this.els.input.addEventListener('keydown', (ev) => {
        if (ev.key === 'Enter') { ev.preventDefault(); this.ask(); }
      });
      this.els.mic.addEventListener('click', () => this.toggleVoice());
      this.els.voiceSample.addEventListener('click', () => this.sampleVoice());
      this.els.stop.addEventListener('click', () => this.stop());
      this.els.clear.addEventListener('click', () => this.clear());
      this.els.speak.addEventListener('change', () => {
        if (!this.els.speak.checked) this.stopTts();
      });
      this.els.length.addEventListener('change', () => {
        this.refreshPrompt();
      });
      this.els.useKb.addEventListener('change', () => {
        this.saveKb();
        this.refreshPrompt();
      });
      this.els.knowledge.addEventListener('input', () => {
        clearTimeout(this.kbTimer);
        this.kbTimer = setTimeout(() => {
          this.saveKb();
          this.refreshPrompt();
        }, 400);
      });
      this.els.kbReset.addEventListener('click', () => {
        this.els.knowledge.value = DEFAULT_QA_KNOWLEDGE;
        this.els.useKb.checked = true;
        this.saveKb();
        this.refreshPrompt();
      });
      this.els.ttsStop.addEventListener('click', () => this.stopTtsPlayback());
    },

    saveKb() {
      try {
        localStorage.setItem('rtcDemoQaKb', this.els.knowledge.value);
        localStorage.setItem('rtcDemoQaKbEnabled', this.els.useKb.checked ? '1' : '0');
      } catch (_) { /* ignore */ }
    },

    refreshPrompt() {
      if (!this.client || !this.client.ready) return;
      const level = this.els.length.value;
      this.client.send({
        event: 'session.config.patch',
        prompt: buildQaPrompt(level, this.els.knowledge.value, this.els.useKb.checked),
        fast_max_tokens: this.targetChars > 300 ? 640 : qaMaxTokens(level),
      });
    },

    setState(text) { this.els.state.textContent = text; },

    dropSession(graceful = true) {
      if (this.client) {
        try { this.client.close(graceful); } catch (_) { /* ignore */ }
      }
      this.client = null;
    },

    stopTts() {
      this.ttsQueue = [];
      this.ttsText = '';
      this.ttsBusy = false;
      this.dropTts();
      this.player.clear();
      this.refreshTtsStop();
    },

    stopTtsPlayback() {
      this.ttsMuted = true;
      this.stopTts();
      if (!this.busy) this.setState('待提问');
      if (activeTab() === 'qa') setPipeline('off', this.busy ? 'on' : 'off', 'off');
    },

    refreshTtsStop() {
      if (!this.els.ttsStop) return;
      const active = this.ttsActive()
        || this.ttsBusy
        || this.ttsQueue.length > 0
        || !!this.ttsText;
      this.els.ttsStop.disabled = !active;
    },

    dropTts() {
      if (this.ttsClient) {
        try { this.ttsClient.close(false); } catch (_) { /* ignore */ }
      }
      this.ttsClient = null;
    },

    // 整轮回答攒成一段再合成：TTS 的音色是按「每次合成」重新采样的，
    // 同一轮拆成多段送进去就会一段一个音色，所以这里不再按句切分。
    ttsFeed(text) {
      if (this.ttsMuted || !this.els.speak.checked || !text) return;
      this.ttsText += text;
      this.refreshTtsStop();
    },

    ttsFlush() {
      if (this.ttsMuted || !this.els.speak.checked) {
        this.ttsText = '';
        this.refreshTtsStop();
        return;
      }
      const text = this.ttsText.replace(/[*#`]/g, '').trim();
      this.ttsText = '';
      if (text) this.ttsQueue.push(text);
      this.ttsPump();
      this.refreshTtsStop();
    },

    ttsPump() {
      if (this.ttsBusy) return;
      const chunk = this.ttsQueue.shift();
      if (!chunk) return;
      this.speakChunk(chunk);
    },

    ttsActive() {
      return this.els.speak.checked && (this.ttsBusy || this.ttsQueue.length > 0 || !!this.ttsText);
    },

    ttsMaybeDone() {
      if (this.ttsBusy || this.ttsQueue.length || this.ttsText) {
        this.refreshTtsStop();
        return;
      }
      this.refreshTtsStop();
      if (this.els.state.textContent === '朗读中…') {
        this.setState('待提问');
        if (activeTab() === 'qa') setPipeline('off', 'off', 'off');
      }
    },

    async speakChunk(text) {
      this.ttsBusy = true;
      this.refreshTtsStop();
      let c = null;
      let done = false;
      let idleTimer = null;
      let totalTimer = null;
      const stopTimers = () => {
        if (idleTimer) { clearTimeout(idleTimer); idleTimer = null; }
        if (totalTimer) { clearTimeout(totalTimer); totalTimer = null; }
      };
      const finish = (ok) => {
        if (done) return;
        done = true;
        stopTimers();
        if (this.ttsClient === c) this.ttsClient = null;
        try { c && c.close(!ok); } catch (_) { /* ignore */ }
        this.ttsBusy = false;
        this.ttsPump();
        this.ttsMaybeDone();
      };
      // 后端偶发卡住/长时间不出声：空闲超时或总时长超预算就跳过本段，继续后面的
      const armIdle = () => {
        if (idleTimer) clearTimeout(idleTimer);
        idleTimer = setTimeout(() => finish(false), 10000);
      };
      try {
        c = new RtcClient({
          language: 'zh',
          onEvent: (msg) => {
            const name = msg && msg.event;
            armIdle();
            if (name === 'response.done' || name === 'response.canceled' || name === 'finish') finish(true);
          },
          onAudio: (buf) => {
            armIdle();
            this.player.push(buf);
          },
          onClose: () => finish(true),
        });
        this.ttsClient = c;
        await c.connect();
        armIdle();
        // 音频时长约 0.25~0.4s/字，留足余量后强制收尾，避免整轮卡死
        totalTimer = setTimeout(() => finish(false), 20000 + text.length * 600);
        c.send({
          event: 'session.configure',
          input: 'text',
          output: 'audio',
          bypass_llm: true,
          voice_id: CFG.voiceId || 'vivian',
          language: 'zh',
          history: false,
          memory: false,
          agent: false,
          auto_deep: false,
          enable_thinking: false,
          send_reasoning: false,
        });
        c.send({ event: 'text', text });
        c.send({ event: 'finish_text' });
      } catch (_) {
        finish(false);
      }
    },

    async ensureSession() {
      if (this.client && this.client.ready) return;
      this.dropSession(false);
      const c = new RtcClient({
        language: 'zh',
        onEvent: (msg) => this.onEvent(msg),
        onAudio: (buf) => { this.player.push(buf); this.touchTimer(); },
        onClose: () => {
          if (this.client === c) this.client = null;
          if (this.cur && !c.closedByUs) this.fail('连接已断开');
        },
      });
      await c.connect();
      this.client = c;
      const level = this.els.length.value;
      c.send({
        event: 'session.configure',
        input: 'text',
        output: 'text',
        bypass_llm: false,
        prompt: buildQaPrompt(level, this.els.knowledge.value, this.els.useKb.checked),
        fast_max_tokens: this.targetChars > 300 ? 640 : qaMaxTokens(level),
        language: 'zh',
        history: true,
        memory: false,
        agent: false,
        auto_deep: false,
        enable_thinking: false,
        send_reasoning: false,
      });
    },

    addMsg(role, text, streaming = false) {
      const box = this.els.messages;
      const empty = box.querySelector('.empty');
      if (empty) empty.remove();
      const el = document.createElement('div');
      el.className = `qa-msg ${role}${streaming ? ' streaming' : ''}`;
      el.innerHTML = '<div class="qa-role"></div><div class="qa-bubble-text"></div><div class="qa-note" hidden></div>';
      el.querySelector('.qa-role').textContent = role === 'user' ? '你' : '助手';
      el.querySelector('.qa-bubble-text').textContent = text || '';
      box.appendChild(el);
      autoScroll(box);
      return el;
    },

    setNote(bubble, text) {
      const note = bubble && bubble.querySelector('.qa-note');
      if (!note) return;
      note.hidden = false;
      note.textContent = text;
    },

    startTimer() {
      this.clearTimer();
      this.timer = setTimeout(() => this.fail('回答超时'), 60000);
    },

    touchTimer() {
      if (!this.busy) return;
      this.clearTimer();
      this.timer = setTimeout(() => this.fail('回答超时'), 30000);
    },

    clearTimer() {
      if (this.timer) { clearTimeout(this.timer); this.timer = null; }
    },

    startVoiceTimer() {
      this.clearVoiceTimer();
      this.voiceTimer = setTimeout(() => this.fail('没有听清，请再说一次'), 12000);
    },

    clearVoiceTimer() {
      if (this.voiceTimer) { clearTimeout(this.voiceTimer); this.voiceTimer = null; }
    },

    setBusyUI(on) {
      this.els.send.disabled = on;
      this.els.stop.disabled = !on;
      this.els.input.disabled = on;
      this.els.speak.disabled = on;
      this.els.length.disabled = on;
      this.els.mic.disabled = on;
      this.els.voiceSample.disabled = on;
      this.els.useKb.disabled = on;
      this.els.knowledge.disabled = on;
      this.els.kbReset.disabled = on;
      if (!on) {
        this.els.mic.classList.remove('recording');
        this.els.mic.textContent = '语音提问';
        this.els.input.focus();
      }
    },

    resetBusy() {
      this.busy = false;
      this.stopVoiceHard();
      this.setBusyUI(false);
    },

    dropAsrSession(graceful = true) {
      if (this.asrClient) {
        try { this.asrClient.close(graceful); } catch (_) { /* ignore */ }
      }
      this.asrClient = null;
    },

    stopVoiceHard() {
      this.voiceState = 'idle';
      if (this.mic) { this.mic.stop(); this.mic = null; }
      this.clearVoiceTimer();
      this.dropAsrSession();
      if (this.voiceBubble) {
        const text = this.voiceBubble.querySelector('.qa-bubble-text').textContent.trim();
        this.voiceBubble.classList.remove('streaming');
        if (!text) this.voiceBubble.remove();
        this.voiceBubble = null;
      }
      this.els.mic.classList.remove('recording');
      this.els.mic.textContent = '语音提问';
      this.els.mic.disabled = false;
      this.voiceParts = [];
    },

    async toggleVoice() {
      if (this.voiceState === 'recording') { this.stopVoice(); return; }
      if (this.busy) return;
      await this.startVoice();
    },

    async startVoice() {
      if (!window.isSecureContext) {
        this.fail('语音输入需要 HTTPS 页面');
        return;
      }
      this.stopTts();
      this.busy = true;
      this.setBusyUI(true);
      this.els.mic.disabled = false;
      this.els.mic.classList.add('recording');
      this.els.mic.textContent = '结束并提问';
      this.voiceState = 'connecting';
      this.voiceSpeechSeen = false;
      this.voiceStart = 0;
      this.voiceLastVoice = 0;
      this.voiceNoise = 0.004;
      this.gate = new SilenceGate();
      this.voiceParts = [];
      this.voiceBubble = this.addMsg('user', '', true);
      this.cur = null;
      this.setState('正在连接…');
      setPipeline('on', 'off', 'off');
      if (this.els.speak.checked) this.player.ensure();

      try {
        await this.openAsrSession();
        this.mic = new MicRecorder({
          onChunk: (buf, rms) => this.onVoiceChunk(buf, rms),
        });
        await this.mic.start();
        this.voiceState = 'recording';
        this.setState('请说话…');
      } catch (err) {
        this.fail(err.message || '麦克风不可用');
      }
    },

    async openAsrSession() {
      this.dropAsrSession();
      const c = new RtcClient({
        language: 'zh',
        onEvent: (msg) => this.onAsrEvent(msg),
        onClose: () => {
          if (this.asrClient === c) this.asrClient = null;
          if ((this.voiceState === 'recording' || this.voiceState === 'recognizing') && !c.closedByUs) {
            this.fail('识别连接已断开');
          }
        },
      });
      await c.connect();
      this.asrClient = c;
      c.send({
        event: 'session.configure',
        input: 'audio',
        output: 'text',
        bypass_llm: true,
        language: 'zh',
        history: false,
        memory: false,
        agent: false,
        auto_deep: false,
        enable_thinking: false,
        send_reasoning: false,
      });
    },

    async sampleVoice() {
      if (this.busy) return;
      this.stopTts();
      this.busy = true;
      this.setBusyUI(true);
      this.voiceState = 'connecting';
      this.voiceParts = [];
      this.voiceBubble = this.addMsg('user', '', true);
      this.cur = null;
      this.setState('正在识别示例…');
      setPipeline('on', 'off', 'off');
      if (this.els.speak.checked) this.player.ensure();
      try {
        await this.openAsrSession();
        this.voiceState = 'recording';
        await streamWav('qa-sample.wav', (buf) => {
          if (this.asrClient) this.asrClient.sendPcm(buf);
        }, 50);
        this.stopVoice();
      } catch (err) {
        this.fail(err.message || '示例语音不可用');
      }
    },

    onVoiceChunk(buf, rms) {
      if (this.voiceState !== 'recording' || !this.asrClient) return;
      const gated = this.gate ? this.gate.push(buf, rms) : [buf];
      for (let i = 0; i < gated.length; i += 1) this.asrClient.sendPcm(gated[i]);
      const now = performance.now();
      const threshold = Math.max(0.014, this.voiceNoise * 3);
      if (rms > threshold) {
        if (!this.voiceSpeechSeen) this.voiceStart = now;
        this.voiceSpeechSeen = true;
        this.voiceLastVoice = now;
      } else if (!this.voiceSpeechSeen) {
        this.voiceNoise = this.voiceNoise * 0.95 + rms * 0.05;
      } else if (now - this.voiceLastVoice > 900 && now - this.voiceStart > 400) {
        this.stopVoice();
      }
      if (this.voiceSpeechSeen && now - this.voiceStart > 20000) this.stopVoice();
    },

    stopVoice() {
      if (this.voiceState !== 'recording') return;
      this.voiceState = 'recognizing';
      if (this.mic) { this.mic.stop(); this.mic = null; }
      this.els.mic.classList.remove('recording');
      this.els.mic.textContent = '识别中…';
      this.els.mic.disabled = true;
      this.setState('识别中…');
      setPipeline('on', 'off', 'off');
      if (this.asrClient) this.asrClient.send({ event: 'finish_audio' });
      this.startVoiceTimer();
    },

    renderVoice(partial = '') {
      if (!this.voiceBubble) return;
      const parts = this.voiceParts.slice();
      if (partial) parts.push(partial);
      this.voiceBubble.querySelector('.qa-bubble-text').textContent = joinSpeech(parts);
      autoScroll(this.els.messages);
    },

    finishVoiceTurn() {
      if (this.voiceState === 'idle') return;
      this.clearVoiceTimer();
      this.voiceState = 'idle';
      const bubble = this.voiceBubble;
      this.voiceBubble = null;
      let text = joinSpeech(this.voiceParts).trim();
      if (!text && bubble) text = bubble.querySelector('.qa-bubble-text').textContent.trim();
      this.voiceParts = [];
      if (bubble) {
        bubble.classList.remove('streaming');
        bubble.querySelector('.qa-bubble-text').textContent = text || '（没有听清）';
      }
      this.dropAsrSession();
      if (!text) {
        if (bubble) bubble.remove();
        this.fail('没有听清，请再说一次');
        return;
      }
      this.askQuestion(text, bubble);
    },

    onAsrEvent(msg) {
      const name = msg && msg.event;
      if (name === 'text') {
        this.renderVoice(msg.text || '');
        return;
      }
      if (name === 'finish_text') {
        const text = (msg.text || '').trim();
        if (text) this.voiceParts.push(text);
        this.renderVoice('');
        return;
      }
      if (name === 'response.done' || name === 'response.canceled') {
        this.finishVoiceTurn();
        return;
      }
      if (name === 'finish') {
        if (this.voiceState === 'idle') this.dropAsrSession();
        else this.finishVoiceTurn();
      }
    },

    async ask() {
      if (this.busy) return;
      const question = this.els.input.value.trim();
      if (!question) return;
      this.els.input.value = '';
      const bubble = this.addMsg('user', question);
      await this.askQuestion(question, bubble);
    },

    async askQuestion(question, userBubble) {
      this.stopTts();
      this.ttsMuted = false;
      const cal = calibrateQuestion(question);
      this.targetChars = parseTargetChars(question);
      this.continueCount = 0;
      this.lastContinueLen = 0;
      this.continueTail = '';
      this.continuePromptActive = false;
      if (cal.changed && userBubble) {
        this.setNote(userBubble, `已校准：${cal.from} → 澎峰科技`);
      }
      const assistant = this.addMsg('assistant', '', true);
      this.cur = { text: '', bubble: assistant };
      this.busy = true;
      this.setBusyUI(true);
      this.setState('思考中…');
      const useTts = this.els.speak.checked;
      setPipeline('off', 'on', useTts ? 'on' : 'off');
      if (useTts) this.player.ensure();
      this.startTimer();

      try {
        await this.ensureSession();
        this.refreshPrompt();
        let content = cal.text;
        if (cal.changed) {
          content = `（用户原话是「${question}」，其中「${cal.from}」是语音识别或输入误差，正确名称是「澎峰科技」。回答时请先用一句话说明“你说的应该是澎峰科技”，再依据资料回答。）\n\n${cal.text}`;
        }
        if (this.targetChars > 300) {
          content = `（本条要求优先：用户希望约 ${this.targetChars} 字，请尽量详细；如果本轮因长度限制被截断，我会让你继续，不要重复已写内容。）\n\n${content}`;
        }
        if (WEATHER_RE.test(cal.text)) {
          this.setState('获取天气…');
          const city = cityFromQuestion(cal.text, this.els.city.value.trim() || '长沙');
          let data = '';
          try {
            data = await weatherText(city, cal.text);
          } catch (_) { data = ''; }
          if (data) {
            content = `${cal.text}\n\n[实时天气数据]\n${data}\n请严格依据以上实时数据回答。`;
            this.setNote(assistant, `已参考实时天气：${data}`);
          } else {
            content = `${cal.text}\n\n（实时天气数据获取失败，请直接说明无法获取实时天气，不要编造。）`;
            this.setNote(assistant, '天气数据获取失败，已按普通问题回答');
          }
        }
        this.setState('回答中…');
        this.client.send({ event: 'text', text: content });
        this.client.send({ event: 'finish_text' });
      } catch (err) {
        this.fail(err.message || '请求失败');
      }
    },

    stop() {
      if (this.voiceState === 'recording') { this.fail('已取消'); return; }
      if (this.voiceState === 'recognizing') { this.fail('已取消'); return; }
      if (!this.busy || !this.client) return;
      this.client.send({ event: 'cancel' });
      this.setState('正在停止…');
    },

    clear() {
      if (this.client) this.client.send({ event: 'cancel' });
      this.stopVoiceHard();
      this.stopTts();
      this.dropSession();
      this.clearTimer();
      this.cur = null;
      this.busy = false;
      this.turns = 0;
      this.els.messages.innerHTML = '<div class="empty">问点什么吧，比如「明天天气怎么样？」</div>';
      this.els.meta.textContent = '0 轮';
      this.setState('待提问');
      this.setBusyUI(false);
      setPipeline('off', 'off', 'off');
    },

    onEvent(msg) {
      const name = msg && msg.event;
      if (name === 'llm.delta') {
        if (!this.cur) return;
        this.touchTimer();
        let delta = msg.text || '';
        if (this.continueTail && delta) {
          // 续写接缝去重：把「已有文本结尾」与「新片段开头」的最长重叠裁掉，最多 80 字
          const prev = this.cur.text;
          const max = Math.min(80, delta.length, prev.length);
          let cut = 0;
          for (let n = max; n >= 4; n -= 1) {
            if (prev.endsWith(delta.slice(0, n))) { cut = n; break; }
          }
          if (cut) {
            delta = delta.slice(cut);
            if (delta) this.continueTail = '';
          } else if (delta.length >= 8) {
            this.continueTail = '';
          }
        }
        if (!delta) return;
        this.cur.text += delta;
        this.cur.bubble.querySelector('.qa-bubble-text').textContent = this.cur.text;
        this.ttsFeed(delta);
        autoScroll(this.els.messages);
        return;
      }
      if (name === 'response.created') {
        this.setState('回答中…');
        return;
      }
      if (name === 'response.done' || name === 'response.canceled') {
        // 每轮回答先整段交给 TTS（一次合成 = 一个音色），再决定是否续写
        this.ttsFlush();
        if (name === 'response.done' && this.tryContinue()) return;
        this.finishTurn(name === 'response.canceled');
        return;
      }
      if (name === 'finish') {
        const code = msg.code || '';
        this.dropSession(false);
        if (!this.busy) return;
        if (code === 'service_error' && this.cur && this.cur.text.trim()) {
          this.finishTurn(false, '服务端语音收尾中断，文字已保留');
          return;
        }
        this.fail(code === 'input_timeout' ? '会话空闲超时，请再问一次' : `会话结束：${code || '未知'}`);
      }
    },

    tryContinue() {
      if (!this.cur || !this.client) return false;
      const text = this.cur.text.trim();
      if (!text) return false;
      const ends = /[。！？!?…”」』；;]$/.test(text);
      const target = this.targetChars;
      const targetMet = target > 300 && text.length >= target * 0.9;
      const needMore = target > 300
        ? (!targetMet || !ends)
        : (text.length >= 290 && !ends);
      if (!needMore) return false;
      const maxParts = target > 300 ? Math.min(4, Math.ceil(target / 300) + 1) : 3;
      if (this.continueCount >= maxParts) return false;
      if (this.lastContinueLen && text.length <= this.lastContinueLen + 10) return false;
      this.continueCount += 1;
      this.lastContinueLen = text.length;
      if (!this.cur.continueNoted) {
        this.setNote(this.cur.bubble, '服务端单次回答上限 300 字，已自动续写');
        this.cur.continueNoted = true;
      }
      this.setState('续写中…');
      const tail = text.slice(-30);
      this.continueTail = tail;
      const remaining = target > 300 ? Math.max(0, target - text.length) : 300;
      const maxTokens = remaining > 150 ? 260 : remaining > 60 ? 160 : 100;
      // 保留原来的问答人设和预置知识，只在末尾追加续写要求，避免续写跑题或失去资料
      const basePrompt = buildQaPrompt(this.els.length.value, this.els.knowledge.value, this.els.useKb.checked);
      this.client.send({
        event: 'session.config.patch',
        prompt: `${basePrompt}\n\n你已经输出了一部分回答，因单次长度限制被截断。请直接从断点继续补充剩余内容：不要重复已写内容，不要重新开头，不要解释，不要输出思考过程；写完剩余要点后自然收尾。`,
        fast_max_tokens: maxTokens,
        enable_thinking: false,
        send_reasoning: false,
      });
      this.continuePromptActive = true;
      this.client.send({ event: 'text', text: '继续' });
      this.client.send({ event: 'finish_text' });
      return true;
    },

    finishTurn(canceled, note = '') {
      this.clearTimer();
      if (!this.cur) { this.resetBusy(); return; }
      const { text, bubble } = this.cur;
      bubble.classList.remove('streaming');
      if (!text.trim()) {
        bubble.querySelector('.qa-bubble-text').textContent = canceled ? '（已停止）' : '（没有回答）';
      }
      if (note) this.setNote(bubble, note);
      this.cur = null;
      this.turns += 1;
      this.els.meta.textContent = `${this.turns} 轮`;
      this.resetBusy();
      const tts = this.ttsActive();
      this.setState(canceled ? '已停止' : (tts ? '朗读中…' : '待提问'));
      setPipeline('off', 'off', tts ? 'on' : 'off');
      this.refreshTtsStop();
      if (this.continuePromptActive) {
        this.continuePromptActive = false;
        this.refreshPrompt();
      }
    },

    fail(message) {
      this.stopVoiceHard();
      this.stopTts();
      this.clearTimer();
      if (this.busy && this.client) {
        try { this.client.send({ event: 'cancel' }); } catch (_) { /* ignore */ }
      }
      const bubble = this.cur && this.cur.bubble;
      if (bubble) {
        bubble.classList.remove('streaming');
        const textEl = bubble.querySelector('.qa-bubble-text');
        if (!textEl.textContent.trim()) textEl.textContent = `（${message}）`;
        this.setNote(bubble, message);
        this.cur = null;
      } else {
        this.addMsg('assistant', `（${message}）`);
      }
      this.resetBusy();
      this.setState('出错');
      setPipeline('off', 'off', 'off');
    },
  };

  function activeTab() {
    const tab = document.querySelector('.tab.active');
    return tab ? tab.dataset.tab : '';
  }

  /* ---------------- 标签页与设置 ---------------- */
  function initTabs() {
    $$('.tab').forEach((tab) => {
      tab.addEventListener('click', () => {
        $$('.tab').forEach((t) => t.classList.remove('active'));
        tab.classList.add('active');
        $$('.panel').forEach((p) => p.classList.remove('active'));
        $(`#panel-${tab.dataset.tab}`).classList.add('active');
        if (tab.dataset.tab !== 'qa' && qa.voiceState === 'recording') qa.stopVoice();
        if (!meeting.running && !trans.running && !qa.busy) setPipeline('off', 'off', 'off');
      });
    });
  }

  function initSettings() {
    const dlg = $('#settingsDialog');
    const input = $('#apiKeyInput');
    $('#settingsBtn').addEventListener('click', () => {
      input.value = store.apiKey;
      $('#wsPreview').textContent = `${rtcBaseUrl()}${RTC_PATH}`;
      dlg.showModal();
    });
    $('#saveSettings').addEventListener('click', (ev) => {
      ev.preventDefault();
      const value = input.value.trim();
      if (value) {
        store.apiKey = value;
        localStorage.setItem(LS_KEY, value);
      }
      dlg.close();
    });
  }

  function updateSecureHints() {
    if (window.isSecureContext) return;
    const tip = `当前为 HTTP 页面，浏览器会禁用麦克风。请改用 https://${location.hostname}:8443/ 访问（自签证书选择继续），或直接使用文本输入 / 示例音频。`;
    $('#meetSecureHint').textContent = tip;
    $('#trSecureHint').textContent = tip;
    const qaHint = $('#qaSecureHint');
    if (qaHint) qaHint.textContent = '语音提问需要 HTTPS；文本问答不受影响。';
  }

  /* ---------------- 舞台：控制台显隐 / 录屏模式 ---------------- */
  function initStage() {
    const body = document.body;
    const dockBtn = $('#dockToggle');
    const cinemaBtn = $('#cinemaBtn');
    const exitBtn = $('#cinemaExit');

    // 底部控制台是 fixed 覆盖层：按其实际高度设置主区域底部留白，避免遮住卡片底部内容
    const syncDockSpace = () => {
      const active = document.querySelector('.dock.show');
      const hidden = body.classList.contains('clean') || body.classList.contains('cinema');
      const space = active && !hidden ? active.getBoundingClientRect().height + 34 : 20;
      document.documentElement.style.setProperty('--dock-space', `${Math.round(space)}px`);
    };

    const setDock = (clean) => {
      body.classList.toggle('clean', clean);
      dockBtn.innerHTML = `${clean ? '显示控制' : '隐藏控制'} <kbd>H</kbd>`;
      dockBtn.classList.toggle('is-off', clean);
      syncDockSpace();
    };
    const setCinema = (on) => {
      body.classList.toggle('cinema', on);
      if (on) setDock(true);
      cinemaBtn.classList.toggle('is-off', on);
      syncDockSpace();
    };

    dockBtn.addEventListener('click', () => setDock(!body.classList.contains('clean')));
    cinemaBtn.addEventListener('click', () => setCinema(!body.classList.contains('cinema')));
    exitBtn.addEventListener('click', () => setCinema(false));

    // 底部控制台跟随当前标签切换（控制台挂在 body 上，避免被面板动画影响定位）
    const docks = $$('.dock[data-dock]');
    const syncDocks = (tab) => {
      docks.forEach((d) => d.classList.toggle('show', d.dataset.dock === tab));
      syncDockSpace();
    };
    $$('.tab').forEach((t) => t.addEventListener('click', () => syncDocks(t.dataset.tab)));
    syncDocks('meeting');

    // 控制台换行、提示出现等导致高度变化时，实时重算留白
    if (window.ResizeObserver) {
      const ro = new ResizeObserver(syncDockSpace);
      docks.forEach((d) => ro.observe(d));
    }
    window.addEventListener('resize', syncDockSpace);
    syncDockSpace();

    document.addEventListener('keydown', (ev) => {
      if (ev.metaKey || ev.ctrlKey || ev.altKey) return;
      const tag = (ev.target && ev.target.tagName) || '';
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
      if (ev.key === 'h' || ev.key === 'H') setDock(!body.classList.contains('clean'));
      else if (ev.key === 'c' || ev.key === 'C') setCinema(!body.classList.contains('cinema'));
      else if (ev.key === 'Escape') setCinema(false);
    });

    const langLabel = (v) => LANG_NAMES[v] || v;
    const syncLang = () => {
      $('#srcBadge').textContent = langLabel($('#srcLang').value);
      $('#dstBadge').textContent = langLabel($('#dstLang').value);
    };
    $('#srcLang').addEventListener('change', syncLang);
    $('#dstLang').addEventListener('change', syncLang);
    syncLang();
  }

  /* ---------------- 视频区播放器动画（全宽频谱 + 倒影，跟随音量跳动） ---------------- */
  function initVideoAnim() {
    $$('.pa-spec').forEach((spec) => {
      if (spec.childElementCount) return;
      for (let i = 0; i < 56; i += 1) {
        const bar = document.createElement('i');
        const hue = 158 + Math.round((i / 56) * 72); // 青绿 → 蓝紫
        bar.style.background = `linear-gradient(180deg, hsl(${hue} 85% 68%), hsl(${hue} 85% 55% / .16))`;
        bar.style.setProperty('--h', '5%');
        spec.appendChild(bar);
      }
    });
    startVizLoop();
  }

  // 每帧按当前音量重排柱高：声音越大跳动越高，安静时只保留极轻微起伏
  function startVizLoop() {
    const lists = Array.from(document.querySelectorAll('.pa-spec')).map(
      (spec) => Array.from(spec.querySelectorAll('i')),
    );
    let smooth = 0;
    let t = 0;
    const tick = () => {
      smooth += (viz.level - smooth) * 0.35;
      viz.level *= 0.86;
      t += 0.06;
      for (const bars of lists) {
        const n = Math.max(1, bars.length - 1);
        for (let i = 0; i < bars.length; i += 1) {
          const env = 0.28 + 0.72 * Math.sin((Math.PI * i) / n); // 中间高、两侧低
          const wobble = 0.55 + 0.45 * Math.sin(t * 3.4 + i * 0.85);
          const idle = 4 + 1.6 * Math.sin(t * 1.1 + i * 0.6);
          const h = idle + smooth * 92 * env * wobble;
          bars[i].style.setProperty('--h', `${Math.min(97, Math.max(3, h)).toFixed(1)}%`);
        }
      }
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  }

  /* ---------------- 启动 ---------------- */
  document.addEventListener('DOMContentLoaded', () => {
    meeting.init();
    trans.init();
    qa.init();
    initTabs();
    initSettings();
    initStage();
    initVideoAnim();
    updateSecureHints();
    setPipeline('off', 'off', 'off');
    setConn('未连接');
  });
})();
