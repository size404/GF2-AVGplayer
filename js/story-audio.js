/**
 * story-audio.js — 剧情模拟器三轨音频管线（BGM / SE / Voice）
 *
 * 预铺设目标：
 *  1. 与 data/audio/ 清单对齐的解析（AudioData id / Sheet/Cue / 中文曲名）
 *  2. 三条总线：bgm（循环+淡入淡出）、se（可 loop、可 stop）、voice（单发，打断旧声）
 *  3. 资源未导出时静默降级，不打断剧情播放
 *  4. 暴露 StoryAudio 全局，Player.renderShot / 编辑器检视面板直接调用
 *
 * 资源约定：assets/audio/<sheet>/<cue>.wav
 *  由 tools/export_story_audio.py 从官方 ACB/AWB 经 vgmstream 导出。
 */
(function (global) {
  'use strict';

  const DEFAULT_VOL = { bgm: 0.55, se: 0.8, voice: 1.0, video: 1.0, master: 1.0 };
  const SOUND_GROUPS = ['bgm', 'ambience', 'se', 'voice'];
  // CN 1214807, 885eea9fcca73bdadde4ecd6a3af1312.bundle, pathIDs 1094 and 1179.
  const CN_DUCKING = Object.freeze({ bypass: true, volume: 0.5, smoothTime: 0.1 });
  const CATALOG_URL = 'data/audio/audio_catalog.json';
  const STAGES_DIR = 'data/audio/stages';

  class StoryAudio {
    constructor({ ducking = CN_DUCKING } = {}) {
      this.ctx = null;
      this.master = null;
      this.buses = { bgm: null, se: null, voice: null };
      this.vol = { ...DEFAULT_VOL };
      this.groupGains = {};
      this._groupVolumes = Object.fromEntries(SOUND_GROUPS.map((group) => [group, 1]));
      this._duckGains = {};
      this._ducking = ducking;
      this._duckMotion = null;
      this.enabled = true;
      this.muted = false;
      /* 播放倍速。录制时统一设置（StoryAudio.rate = v 或 setRate(v)），
       * 音源创建/换速时按它写 playbackRate，保证画面（打字机 / Wait）与声音同一个速度。 */

      this.catalog = {};       // audioId → {sheet,cue,kind,path}
      this.bgmNames = {};      // 中文曲名 → 解析结果
      this.bgmLoops = {};
      /* SE 循环点（第 6 项）：path → {rate,start,end,frames,source,sourceStart,…}。
       * 与 bgmLoops 同形，但生成域是舞台清单里 loop=true 的 se_play 事件。
       * 旧实现 playSe 从不写 loopStart/loopEnd —— 循环 SE 每次回绕都重放前奏。 */
      this.seLoops = {};
      this.seSequences = {};
      this.seSelectorDefaults = {};
      this.seSelectorLabels = new Map();
      this._seTrackHistory = new Map();
      this._seSequenceLoad = null;
      /* 配音语言命名空间（第 7 项）：lang → { "sheet/cue": {url,frames,rate,…} }。
       * CN 主库仍在 assets/audio/<sheet>/<cue>.wav（62k 文件不搬）；JP 等在
       * assets/audio/<LANG>/<sheet>/<cue>.wav。解析一律 (语言,sheet,cue)。 */
      this.voiceLanguages = {};
      this.voiceLangMeta = null;
      this.soundAliases = {};
      this.stageCache = {};    // book → 当前书音频清单，用于探针与编辑器
      this._stageCues = new Map(); // raw book → row → exported event
      this._buffers = new Map(); // key → AudioBuffer | null
      this._bgm = null;        // {src, gain, cue, sheet, label, ref, path}
      this._bgmSources = new Set();
      this._se = new Set();    // 每次 cue 播放登记一个实例，含它的所有子音源
      this._pendingSe = new Set();
      this._voice = null;
      /* 解码中的语音（官方 SoundManager.IsPreparingVoice 的落点）：playVoice 入队
       * 即登记，起播/失败/被新请求作废/停止时清。Auto 放页靠它判断「语音还没出声」。 */
      this._pendingVoice = null;
      this._previewVoice = null;
      this._fadingVoices = new Set();
      this._previewVoiceInfo = null;
      this._previewVoiceSeq = 0;
      /* 并发令牌：playBgm 里 await _buffer() 期间 this._bgm 还是旧值，
       * 这期间若又来一条 Bgm，它会把同一条旧曲当成 prev —— 于是两条各起一个音源、
       * 只有一条被 fadeStop，另一条永远循环下去（实测切 3 首后会留下 2 个在响）。
       * 自增令牌让先到的请求作废，后到的赢。 */
      this._bgmSeq = 0;
      /* 配音/音效的同款“请求代次”：旧 voice 的 decodeAudioData 慢一步回来时，
       * 新句已经开播；没有令牌的话旧句会反过来 fadeStop 新句（实测“旧 voice 迟到抢占新句”）。
       * 停声、换本（stopAll）也必须让在途解码失效。 */
      this._voiceSeq = 0;
      /* 玩家设置：女指挥官配音（Text.Voice1）与语言。默认男性/简体中文。
       * 主代理在设置切换时调 setGender/setLanguage 即可，无需改 utage-stage 的音频分支。 */
      this.gender = 'male';
      this.language = 'CN';
      /* 调试/探针读数：BGM 定向变音量的匹配结果、播放事件流水（有上限，不影响性能） */
      this._volumeLog = [];
      /* C-04：晚到 / 先行到达的 ChangeSoundVolume（label 定向，音源还没起播） */
      this._volumePending = [];
      this._debugLog = [];
      /* 倍速是访问器：既有代码 `StoryAudio.rate = v`（index-boot.js:49）直接生效，
       * 并且会把正在播的音源一起换速、按分段累计已播采样（见 voiceRemaining）。 */
      this._rate = 1;
      Object.defineProperty(this, 'rate', {
        get: () => this._rate,
        set: (v) => this.setRate(v),
        configurable: true,
        enumerable: true,
      });
      this._loadPromise = null;
      this.lastStatus = 'idle';
      /* 缺音四类降级（C-05 + 第 7 项）：missing-file（有映射无文件/坏文件）、unmapped（没有
       * 映射）、gender-fallback（女指挥语音缺列退回男声）、lang-fallback（该条缺所选语言
       * 的独立音轨，按条回退 CN）。旧实现只有 lastStatus 一个字符串，界面上分不清是哪一类。 */
      this._lastMiss = null;
      this._missLog = [];
    }

    /* ---------- 倍速（剧情时钟 / 音源 / 剩余时长共用） ---------- */

    setRate(v) {
      const r = Number(v);
      if (!Number.isFinite(r) || r <= 0) return;
      const old = this._rate;
      this._rate = r;
      if (r === old) return;
      const ctx = this.ctx;
      if (!ctx) return;
      const t = ctx.currentTime;
      const handles = [];
      for (const h of this._bgmSources) handles.push(h);
      for (const h of this._se) handles.push(...h.sources);
      if (this._voice && this._voice.src) handles.push(this._voice);
      for (const h of handles) {
        try {
          h.src.playbackRate.cancelScheduledValues?.(t);
          h.src.playbackRate.setValueAtTime(r, t);
        } catch (_) {
          try { h.src.playbackRate.value = r; } catch (_) { /* 已停 */ }
        }
        /* 分段记录（voiceRemaining 要用）：每次换速都从当前时刻切一段新的累计 */
        if (Array.isArray(h.segments)) h.segments.push({ start: t, rate: r });
        h.rate = r;
      }
      this._log('rate', { rate: r, sources: handles.length });
    }

    _log(op, detail) {
      this._debugLog.push({ t: this.ctx ? this.ctx.currentTime : 0, op, ...(detail || {}) });
      if (this._debugLog.length > 300) this._debugLog.splice(0, this._debugLog.length - 300);
    }

    /** 记一次降级事件（缺音四类）。kind: missing-file | unmapped | gender-fallback | lang-fallback。
     *  lang-fallback = 该条在所选语言命名空间里没有独立音轨，本条回退 CN（第 7 项）。 */
    _recordMiss(kind, ref, extra) {
      const now = (global.performance && performance.now) ? performance.now() : Date.now();
      const rec = { kind, ref: String(ref || ''), at: now, ...(extra || {}) };
      this._lastMiss = rec;
      this._missLog.push(rec);
      if (this._missLog.length > 40) this._missLog.splice(0, this._missLog.length - 40);
      return rec;
    }


    /* ---------- 初始化 / 清单 ---------- */

    async init() {
      if (this._loadPromise) return this._loadPromise;
      this._seSequenceLoad = this._loadSeSequences().finally(() => { this._seSequenceLoad = null; });
      this._loadPromise = this._loadManifests();
      return this._loadPromise;
    }

    async _loadSeSequences() {
      try {
        const response = await fetch('data/audio/se_sequences.json');
        if (!response.ok) return;
        const data = await response.json();
        this.seSequences = data.items || {};
        this.seSelectorDefaults = data.selectors || {};
      } catch { /* 部署可以沿用旧音频资产 */ }
    }

    async _loadManifests() {
      try {
        const [cat, bgm, aliases, loops, seLoops, langDoc, sourceGaps] = await Promise.all([
          fetch(CATALOG_URL).then((r) => (r.ok ? r.json() : null)),
          fetch('data/audio/bgm_names.json').then((r) => (r.ok ? r.json() : null)),
          fetch('data/audio/bgm_aliases.json').then((r) => (r.ok ? r.json() : null)).catch(() => null),
          fetch('data/audio/bgm_loops.json').then((r) => (r.ok ? r.json() : null)).catch(() => null),
          fetch('data/audio/se_loops.json').then((r) => (r.ok ? r.json() : null)).catch(() => null),
          fetch('data/audio/voice_languages.json').then((r) => (r.ok ? r.json() : null)).catch(() => null),
          fetch('data/audio/voice_source_gaps.json').then((r) => (r.ok ? r.json() : null)).catch(() => null),
        ]);
        if (cat && cat.items) this.catalog = cat.items;
        if (bgm) this.bgmNames = bgm;
        if (aliases) this.soundAliases = aliases;
        if (loops?.items) this.bgmLoops = loops.items;
        if (seLoops?.items) this.seLoops = seLoops.items;
        this.voiceSourceGaps = sourceGaps;
        if (langDoc) {
          this.voiceLanguageDoc = langDoc;
          this.voiceLanguages = langDoc.items || {};
          this.voiceLangCoverage = langDoc.coverage || {};
        }
        const seActive = Object.keys(this.seLoops).length;
        const langs = Object.keys(this.voiceLanguages).join(',') || 'CN';
        this.lastStatus = `catalog=${Object.keys(this.catalog).length} bgm=${Object.keys(this.bgmNames).length}`
          + ` seLoops=${seActive} voiceLangs=${langs}`;
      } catch (e) {
        this.lastStatus = 'manifest-miss';
      }
    }

    async loadStage(book) {
      if (this.stageCache[book]) return this.stageCache[book];
      try {
        const r = await fetch(`${STAGES_DIR}/${encodeURIComponent(book)}.audio.json`);
        if (!r.ok) return null;
        const data = await r.json();
        this.stageCache[book] = data;
        return data;
      } catch {
        return null;
      }
    }

    async prepareStage(book) {
      const [, manifest] = await Promise.all([this.init(), this.loadStage(book)]);
      if (manifest?.book !== book || !Array.isArray(manifest.events)) return;
      this._stageCues.set(book, new Map(manifest.events.map((ev) => [ev.row, ev])));
    }

    resolveStageCue(book, row, op, ref) {
      const ev = this._stageCues.get(book)?.get(row);
      if (ev?.op === op && String(ev.ref) === String(ref) && ev.target?.resolved) {
        return ev.target;
      }
      return this.resolve(ref, op === 'bgm_play' ? 'bgm' : 'se');
    }

    _ensureCtx() {
      if (this.ctx) {
        if (this.ctx.state === 'suspended') this.ctx.resume();
        return this.ctx;
      }
      const AC = global.AudioContext || global.webkitAudioContext;
      if (!AC) return null;
      this.ctx = new AC();
      this.master = this.ctx.createGain();
      this.master.gain.value = this.muted ? 0 : this.vol.master;
      this.master.connect(this.ctx.destination);
      /* video 总线：官方视频音轨与 BGM/SE/Voice 同受 SoundManager 音量管理
       * （C 域审查 C-09；Video 命令本身没有独立音量列，这里只提供设置项）。 */
      for (const k of ['bgm', 'se', 'voice', 'video']) {
        const g = this.ctx.createGain();
        g.gain.value = this.vol[k];
        this.buses[k] = g;
      }
      const ambience = this.ctx.createGain();
      ambience.gain.value = this.vol.se;
      this.buses.ambience = ambience;
      for (const group of SOUND_GROUPS) {
        const gain = this.ctx.createGain();
        gain.gain.value = this._groupVolumes[group];
        this.groupGains[group] = gain;
        this.buses[group].connect(gain);
        if (group === 'bgm' || group === 'ambience') {
          const duck = this.ctx.createGain();
          this._duckGains[group] = duck;
          gain.connect(duck).connect(this.master);
        } else {
          gain.connect(this.master);
        }
      }
      this.buses.video.connect(this.master);
      this._previewVoiceBus = this.ctx.createGain();
      this._previewVoiceBus.gain.value = this.vol.voice;
      this._previewVoiceBus.connect(this.groupGains.voice);
      /* 语音总线分析器用于窗口声波和音声通讯频谱。 */
      try {
        const an = this.ctx.createAnalyser();
        an.fftSize = 512;
        an.smoothingTimeConstant = 0.45;
        this.buses.voice.connect(an);
        this._voiceAnalyser = an;
        this._voiceBuf = new Uint8Array(an.fftSize);
      } catch (_) {
        this._voiceAnalyser = null;
        this._voiceBuf = null;
      }
      return this.ctx;
    }

    /** 语音是否正在播（窗口声波动效的开关）。 */
    isVoicePlaying() { return !!this._voice; }

    _sampleDucking(now) {
      const motion = this._duckMotion;
      if (!motion) return { value: 1, velocity: 0 };
      const { start, value, velocity, target } = motion;
      if (this._ducking.smoothTime <= 0) return { value: target, velocity: 0 };
      const dt = now - start;
      const omega = 2 / this._ducking.smoothTime;
      const delta = value - target;
      const speed = velocity + omega * delta;
      const decay = Math.exp(-omega * dt);
      const offset = (delta + speed * dt) * decay;
      if (Math.abs(offset) < 0.001 || offset * delta < 0) return { value: target, velocity: 0 };
      return { value: target + offset, velocity: (velocity - omega * speed * dt) * decay };
    }

    _updateDucking(reset = false) {
      if (!this.ctx || this._ducking.bypass) return;
      const { volume, smoothTime } = this._ducking;
      const now = this.ctx.currentTime;
      const voicePlaying = this._voice || this._previewVoice;
      const target = voicePlaying && !reset ? volume : 1;
      if (!reset && (this._duckMotion?.target ?? 1) === target) return;
      const state = reset || smoothTime <= 0 ? { value: target, velocity: 0 } : this._sampleDucking(now);
      this._duckMotion = { start: now, target, ...state };
      const gains = Object.values(this._duckGains).map((node) => node.gain);
      for (const gain of gains) {
        gain.cancelScheduledValues(now);
        gain.setValueAtTime(state.value, now);
      }
      if (reset || smoothTime <= 0) return;
      // Sample the continuous critically damped response on the audio clock.
      // The client runs SmoothDamp per Unity frame and snaps inside 0.001.
      for (let step = 1; step <= 120; step++) {
        const time = now + step * smoothTime / 10;
        const sample = this._sampleDucking(time);
        for (const gain of gains) gain.linearRampToValueAtTime(sample.value, time);
        if (sample.value === target) break;
      }
    }

    voiceSourceToken() { return this._voice?.token || 0; }

    /** Spectrum of the current story voice. A stale source or log preview returns null. */
    voiceSpectrum(token) {
      const an = this._voiceAnalyser;
      if (!token || token !== this.voiceSourceToken() || !an) return null;
      this._voiceSpectrum ||= new Uint8Array(an.frequencyBinCount);
      an.getByteFrequencyData(this._voiceSpectrum);
      return this._voiceSpectrum;
    }

    /** 当前语音总线响度 0..1（时域 RMS），用于窗口声波。 */
    voiceLevel() {
      const an = this._voiceAnalyser, buf = this._voiceBuf;
      if (!an || !buf || !this._voice) return 0;
      try {
        an.getByteTimeDomainData(buf);
      } catch (_) {
        return 0;
      }
      let sum = 0;
      for (let i = 0; i < buf.length; i++) {
        const v = (buf[i] - 128) / 128;
        sum += v * v;
      }
      const rms = Math.sqrt(sum / buf.length);
      /* 语音的 RMS 通常很小（0.02~0.15），先线性放大再夹到 0..1 */
      return Math.min(1, rms * 4);
    }

    /** 当前语音在播放位置附近的 RMS，只取这条音源的 PCM。 */
    voiceLipLevel(token) {
      const voice = this._voice;
      const buffer = voice?.src?.buffer;
      if (!token || token !== voice?.token || !buffer || this.ctx?.state !== 'running') return null;
      const center = this._playedSourceSeconds(voice, this.ctx.currentTime) * buffer.sampleRate;
      const halfWindow = buffer.sampleRate * 0.016 * voice.rate;
      const start = Math.max(0, Math.floor(center - halfWindow));
      const end = Math.min(buffer.length, Math.ceil(center + halfWindow));
      if (end <= start) return 0;

      let energy = 0;
      for (let channel = 0; channel < buffer.numberOfChannels; channel++) {
        const samples = buffer.getChannelData(channel);
        for (let i = start; i < end; i++) energy += samples[i] * samples[i];
      }
      const gain = voice.gain.gain.value * this.buses.voice.gain.value;
      return Math.sqrt(energy / ((end - start) * buffer.numberOfChannels)) * Math.abs(gain);
    }

    /* ---------- 音量 / 开关 ---------- */

    setMaster(v) {
      this.vol.master = clamp01(v);
      if (this.master) this.master.gain.value = this.muted ? 0 : this.vol.master;
    }

    /** fade>0 时用线性斜坡过渡（ChangeSoundVolume 的 fadeTime）。 */
    setBusVolume(bus, v, fade) {
      if (!(bus in this.vol)) return;
      this.vol[bus] = clamp01(v);
      const f = Number(fade) || 0;
      const nodes = bus === 'voice' ? [this.buses.voice, this._previewVoiceBus]
        : bus === 'se' ? [this.buses.se, this.buses.ambience] : [this.buses[bus]];
      for (const node of nodes) {
        if (node) this._rampGain({ gain: node }, this.vol[bus], f);
      }
    }

    /* ---------- ChangeSoundVolume ---------- */

    /** 一条音源的名字串（官方匹配用的是 `gameObject.name.Contains(label)`，
     *  所以这里把能标识别的所有字段拼起来做子串匹配）。 */
    _nameOf(h) {
      if (!h) return '';
      return String([h.label, h.ref, h.cue, h.path, h.sheet].filter(Boolean).join('|'));
    }

    /** 把某条音源的 gain 斜坡到 v（fade=0 即瞬间）。不改 vol 总线，只动这一条。 */
    _rampGain(h, v, fade) {
      if (!h || !h.gain) return false;
      const target = Number(v);
      if (!Number.isFinite(target)) return false;
      const f = Number(fade) || 0;
      try {
        const g = h.gain.gain;
        const t = this.ctx ? this.ctx.currentTime : 0;
        if (f > 0 && this.ctx) {
          g.cancelScheduledValues(t);
          g.setValueAtTime(g.value, t);
          g.linearRampToValueAtTime(Math.max(0, target), t + f);
        } else {
          /* 立即档必须清掉已排程的淡入/淡出曲线（playBgm/playSe 起播时有
           * linearRamp；只写 .value 会被旧 automation 覆盖）。 */
          if (this.ctx) {
            g.cancelScheduledValues(t);
            g.setValueAtTime(Math.max(0, target), t);
          }
          g.value = Math.max(0, target);
        }
        h.vol = target;
        return true;
      } catch (_) { return false; }
    }

    /** ChangeSoundVolume（IL: AdvCommandChangeSoundVolume.DoCommand rva=0x3BE268）。
     *  三条路径，与官方一致：
     *    ① groups==["All"] → Bgm/Ambience/Se/Voice 四条总线一起改
     *    ② **label 非空 → 名字里包含 label 的那条音源**（官方 name.Contains）
     *    ③ label 空 → 按 groups 里列出的总线改
     *  全库 455/455 行走的是 ②（groups=Se/Bgm 且 label 恒非空），
     *  而前端以前写成 `!label` 才动 —— 正好把整条命令变成 no-op。
     *  C-04 修正：② 现在按 groups 过滤轨道（Bgm 只查 BGM 句柄、Se 只查 SE，
     *  旧实现三轨全查，108 个 label 一旦跨轨同名就会误伤）；命中 0 时记短 TTL
     *  pending，等音源起播补应用（命令常比音源早一帧到达）。
     *  delay 由调用方（UtageStage）挂起，换本能掐掉。 */
    changeSoundVolume({ groups = [], label = '', vol = 1, fade = 0 } = {}) {
      const raw = Array.isArray(groups) ? groups : String(groups || '').split(/[,|]/);
      const gl = raw.map((s) => String(s || '').trim()).filter(Boolean);
      const v = Number(vol);
      if (!Number.isFinite(v)) return false;
      const f = Number(fade) || 0;
      const setGroup = (g) => {
        this._groupVolumes[g] = v;
        this._rampGain({ gain: this.groupGains[g] }, v, f);
      };
      if (gl.length === 1 && /^All$/i.test(gl[0])) {
        for (const g of SOUND_GROUPS) setGroup(g);
        return true;
      }
      const allowTrack = (t) => !gl.length || gl.some((g) => {
        const k = String(g).toLowerCase();
        return k === 'all' || k === t;
      });
      const needle = String(label || '');
      if (needle) {
        let hit = 0;
        const detail = [];
        /* 按 groups 过滤轨道：旧实现无条件三轨全查（C-04 ①）。 */
        for (const h of this._se) {
          if (allowTrack(h.group) && h.stopAt == null && this._nameOf(h).includes(needle) && this._rampGain(h, v, f)) {
            hit += 1;
            detail.push({ track: h.group, key: h.path, ref: h.ref, cue: h.cue, label: h.label, gain: h.gain.gain.value });
          }
        }
        if (allowTrack('bgm') && this._bgm && this._nameOf(this._bgm).includes(needle) && this._rampGain(this._bgm, v, f)) {
          hit += 1;
          detail.push({ track: 'bgm', ref: this._bgm.ref, cue: this._bgm.cue, label: this._bgm.label, gain: this._bgm.gain.gain.value });
        }
        if (allowTrack('voice') && this._voice && this._nameOf(this._voice).includes(needle) && this._rampGain(this._voice, v, f)) {
          hit += 1;
          detail.push({ track: 'voice', ref: this._voice.ref, cue: this._voice.cue, label: this._voice.label, gain: this._voice.gain.gain.value });
        }
        if (!hit) this._recordVolumePending(needle, gl, v, f);
        /* 记录匹配结果：84 条 BGM 定向变音量（27 个中文 label）以前全落空，
         * 探针/日志靠这条流水核对「label → 实际音源」。 */
        this._volumeLog.push({
          t: this.ctx ? this.ctx.currentTime : 0,
          label: needle, groups: gl, vol: v, fade: f, hits: hit,
          pending: hit === 0,
          tracks: detail.map((d) => d.track), detail,
        });
        if (this._volumeLog.length > 200) this._volumeLog.shift();
        this._log('volume', { label: needle, vol: v, fade: f, hits: hit, pending: hit === 0 });
        return hit > 0;
      }
      for (const g of gl) {
        const k = String(g).toLowerCase();
        if (SOUND_GROUPS.includes(k)) setGroup(k);
      }
      return true;
    }

    /** 记一条「音源还没起播」的定向变音量（C-04 ②）。TTL 5s、最多 8 条，
     *  音源起播时由 _applyPendingVolume 补应用。 */
    _recordVolumePending(label, groups, vol, fade) {
      const now = (global.performance && performance.now) ? performance.now() : Date.now();
      this._volumePending = (this._volumePending || []).filter((p) => now - p.at < 5000);
      this._volumePending.push({ label: String(label), groups: groups.slice(), vol, fade, at: now });
      if (this._volumePending.length > 8) this._volumePending.shift();
    }

    /** 新音源起播时补应用晚到的 ChangeSoundVolume（label 子串匹配 + groups 过滤）。 */
    _applyPendingVolume(track, handle) {
      const list = this._volumePending;
      if (!list || !list.length || !handle) return 0;
      const now = (global.performance && performance.now) ? performance.now() : Date.now();
      const name = this._nameOf(handle);
      let hit = 0;
      for (let i = list.length - 1; i >= 0; i -= 1) {
        const p = list[i];
        if (now - p.at > 5000) { list.splice(i, 1); continue; }
        if (!p.label || !name.includes(p.label)) continue;
        const allowed = !p.groups.length || p.groups.some((g) => {
          const k = String(g).toLowerCase();
          return k === 'all' || k === track;
        });
        if (!allowed) continue;
        if (this._rampGain(handle, p.vol, p.fade)) {
          hit += 1;
          list.splice(i, 1);
          this._log('volume-late', { track, label: p.label, vol: p.vol, fade: p.fade });
        }
      }
      return hit;
    }

    /** 当前 pending 的定向变音量（探针/检视用）。 */
    volumePending() {
      return (this._volumePending || []).map((p) => ({ ...p }));
    }

    setMuted(on) {
      this.muted = !!on;
      if (this.master) this.master.gain.value = this.muted ? 0 : this.vol.master;
    }

    setEnabled(on) {
      this.enabled = !!on;
      if (!this.enabled) this.stopAll();
    }

    /* ---------- 解析 ---------- */

    /** 统一解析：数字 id / Sheet/Cue / cue 名 / 中文曲名 */
    resolve(ref, kindHint) {
      if (ref == null || ref === '') return null;
      const s = String(ref).trim();
      if (/^\d+$/.test(s)) {
        const row = this.catalog[s];
        if (row) {
          return {
            resolved: true, kind: row.kind || kindHint, audioId: Number(s),
            sheet: row.sheet, cue: row.cue, path: row.path,
            url: `assets/audio/${row.sheet}/${row.cue}.wav`,
          };
        }
        return { resolved: false, ref: s, reason: 'catalog-miss', kind: kindHint };
      }
      if (s.includes('/')) {
        const [sheet, cue] = s.split('/', 2);
        return {
          resolved: true, kind: kindHint || 'path', sheet, cue, path: s,
          url: `assets/audio/${sheet}/${cue}.wav`,
        };
      }
      const named = this.bgmNames[s];
      if (named && named.resolved) {
        return {
          resolved: true, kind: named.kind || kindHint || 'bgm',
          sheet: named.sheet, cue: named.cue, path: named.path,
          url: `assets/audio/${named.sheet}/${named.cue}.wav`,
          label: s,
        };
      }
      const alias = this.soundAliases[s];
      if (typeof alias === 'string' && alias.includes('/')) {
        return { ...this.resolve(alias, kindHint), ref: s, label: s };
      }
      // 未映射中文曲名 —— 仍返回 label 供 UI 显示
      return {
        resolved: false, ref: s, label: s, reason: 'unmapped', kind: kindHint || 'bgm',
      };
    }

    /* ---------- 玩家设置：女指挥官配音 / 语言 ---------- */

    /** 设置玩家性别（'male'|'female'|'男'|'女'|'m'|'f'）；对下一条配音生效。 */
    setGender(g) {
      this.gender = normalizeGender(g);
      return this.gender;
    }

    /** 设置语言（'CN'|'JP'…）。对**下一条**配音生效，不打断当前句（身份/语言切换
     *  保留已播那句的轨，见播放句柄里的 language）。选择持久化到 localStorage
     *  `gf2-audio-language`，项目初始化由 restoreLanguage() 读回，不再硬写 CN。 */
    setLanguage(lang, opts) {
      const next = global.document?.documentElement.dataset.deploy === 'cn-2d'
        ? 'CN' : String(lang || 'CN').trim().toUpperCase() || 'CN';
      const changed = next !== this.language;
      this.language = next;
      if (!opts || opts.persist !== false) {
        try { if (global.localStorage) localStorage.setItem('gf2-audio-language', next); } catch (_) { /* 隐私模式 */ }
      }
      if (changed) this._log('language', { language: next });
      return this.language;
    }

    /** 启动时恢复语言：设置（localStorage）> URL `?lang=` > 当前值（默认 CN）。
     *  无任何设置时保持构造默认 CN，但**不覆盖**外部已经设过的值 —— 修复
     *  index-boot 每次刷新身份都 setLanguage('CN') 把用户的 JP 选择打回 CN。 */
    restoreLanguage(fallback = 'CN') {
      let lang = this.language || fallback;
      try {
        const saved = global.localStorage && localStorage.getItem('gf2-audio-language');
        if (saved) lang = saved;
      } catch (_) { /* 隐私模式 */ }
      try {
        const q = new URLSearchParams(global.location.search).get('lang');
        if (q) lang = q;
      } catch (_) { /* 非浏览器 */ }
      return this.setLanguage(lang);
    }

    /**
     * 按性别/语言选择配音 cue（女指挥官配音 P1）。
     *
     * 数据来源（build_audio_manifest 的 voice_play 事件）：
     *   voice / target   —— Text.Voice  第一列（主 Voice）
     *   voice1 / target1 —— Text.Voice1 第二列（女指挥官配音，AudioData 里是 female_ cue）
     * 主列与第二列相同/为空时只用主列。导出侧两份 WAV 都会导出，这里只做选择与回退。
     *
     * 用法：
     *   StoryAudio.resolveVoice({ voice: item.voice, voice1: item.voice1,
     *                             target, target1 }, { gender: 'female' })
     *   StoryAudio.resolveVoice('8120001', '8121001', { gender: 'female' })
     *
     * @returns 选中的 target（附 picked / gender / lang / genderFallback 字段）；
     *          两列都解析不到时返回原 target（resolved:false）。
     */
    resolveVoice(ev, opts = {}, maybeOpts = undefined) {
      // 兼容 resolveVoice('8120001', '8121001', {gender:'female'})
      if (typeof ev !== 'object') {
        ev = { voice: String(ev), voice1: opts && opts.voice1 };
        opts = maybeOpts || {};
      }
      ev = ev || {};
      const gender = normalizeGender(opts.gender ?? ev.gender ?? this.gender);
      const lang = global.document?.documentElement.dataset.deploy === 'cn-2d'
        ? 'CN' : String(opts.lang ?? ev.lang ?? this.language ?? 'CN').toUpperCase();
      const female = gender === 'female';
      const pickFemale = female && !!(ev.voice1 || ev.target1);
      const primaryRef = ev.voice || ev.voice1;
      const primaryT = pickFemale
        ? (ev.target1 || (ev.voice1 ? this.resolve(ev.voice1, 'story_voice') : null))
        : (ev.target || (primaryRef ? this.resolve(primaryRef, 'story_voice') : null));
      const fallbackT = pickFemale
        ? (ev.target || (ev.voice ? this.resolve(ev.voice, 'story_voice') : null))
        : null;
      let picked = primaryT;
      let genderFallback = false;
      if (picked && !picked.resolved && fallbackT && fallbackT.resolved) {
        picked = fallbackT;
        genderFallback = true;
      }
      if (!picked) return null;
      if (!picked.resolved) return picked;
      let out = this._playable({
        ...picked,
        picked: pickFemale && !genderFallback ? 'voice1' : 'voice',
        gender, lang,
        requestedVoice: ev.voice,
        requestedVoice1: ev.voice1,
      });
      if (genderFallback) {
        out.genderFallback = true;
        this._recordMiss('gender-fallback', out.ref || picked.ref || '',
          { bus: 'voice', gender, requested: ev.voice1 || '', cue: out.cue || '' });
      }
      /* 第 7 项：性别选列之后再做语言定位 —— 身份与语言互不覆盖。
       * 目标 (sheet,cue) 在所选语言命名空间里有 → 换成该语言 url；没有 → 本条回退 CN
       * 并记 lang-fallback（不影响其它条，也不改全局语言选择）。 */
      out = this._localizeVoice(out, lang);
      /* 句柄要能报出原始 ref（主列/第二列）与解析后 cue —— 与 BGM/SE 的
       * ChangeSoundVolume 名字匹配保持同一套字段。 */
      out.ref = out.ref || ev.voice || ev.voice1 || '';
      out.label = out.label || out.ref;
      return out;
    }

    /** 把 CN 解析结果映射到目标语言命名空间（第 7 项）。
     *  - CN：主库 assets/audio/<sheet>/<cue>.wav（62k 文件原地不动）
     *  - 其它语言：assets/audio/<LANG>/<sheet>/<cue>.wav（voice_languages.json 索引）
     *  - 该条在本语言缺条目：**本条**回退 CN 并记 miss（kind=lang-fallback） */
    _localizeVoice(target, lang) {
      const L = String(lang || 'CN').trim().toUpperCase() || 'CN';
      if (!target || !target.resolved) return target;
      const path = target.path
        || (target.sheet && target.cue ? `${target.sheet}/${target.cue}` : '');
      if (!path) return { ...target, language: L, lang: L };
      if (L === 'CN') {
        /* 单测/探针可能预置了 language 字段；以本次选择为准 */
        return { ...target, language: 'CN', lang: 'CN', langFallback: undefined };
      }
      const entry = (this.voiceLanguages[L] || {})[path];
      if (entry && entry.url) {
        return {
          ...target,
          language: L, lang: L, localized: true,
          sheet: entry.sheet || target.sheet,
          cue: entry.cue || target.cue,
          path,
          url: entry.url,
          frames: entry.frames,
          rate: entry.rate,
          channels: entry.channels,
          duration: entry.duration,
        };
      }
      this._recordMiss('lang-fallback', path, {
        bus: 'voice', requestedLang: L, cue: target.cue || '',
        url: target.url || '', reason: 'cue-not-exported',
      });
      return {
        ...target, language: 'CN', lang: 'CN',
        langFallback: L, requestedLanguage: L,
      };
    }

    /** 目标句在指定语言是否有独立音轨（探针/日志用）。 */
    hasVoiceLanguage(path, lang) {
      const L = String(lang || 'CN').trim().toUpperCase();
      if (L === 'CN') return true;
      return !!(this.voiceLanguages[L] && this.voiceLanguages[L][path]?.url);
    }

    /* ---------- 缓冲加载 ---------- */

    /** 把清单/事件里的 target 补成可 fetch 的播放目标。
     *  manifest 的 target 只有 sheet/cue/path（没有 url），applyEvent 里会现场拼；
     *  但 resolveVoice / 编辑器路径可能直接传裸 target —— 统一在这里兜底。 */
    _playable(target) {
      if (!target || !target.resolved) return target;
      const url = target.url
        || (target.sheet && target.cue ? `assets/audio/${target.sheet}/${target.cue}.wav` : '');
      const path = target.path
        || (target.sheet && target.cue ? `${target.sheet}/${target.cue}` : target.ref || '');
      return { ...target, url, path };
    }

    async _buffer(target) {
      target = this._playable(target);
      if (!target || !target.resolved || !target.url) return null;
      /* 缓存键必须含语言（第 7 项）：CN/JP 同名 cue 的 path 相同，只看 path 会让
       * JP 命中 CN 的解码缓冲（听起来就是「选了 JP 还是 CN」）。BGM/SE 无 language
       * 字段，键仍是 path → 行为不变。
       * CN 额外镜像一份裸 path 键：旧探针/检视面板按 target.path 读 _buffers（CN 主库
       * 的唯一命名空间），镜像不参与任何语言的命中判断，只作只读兼容视图。 */
      const baseKey = target.path || target.url;
      const key = (target.language ? `${target.language}::` : '') + baseKey;
      if (this._buffers.has(key)) return this._buffers.get(key);
      const ctx = this._ensureCtx();
      if (!ctx) return null;
      const mirror = () => {
        if (target.language === 'CN' && key !== baseKey) {
          const hit = this._buffers.get(key);
          this._buffers.set(baseKey, hit);
        }
      };
      try {
        const resp = await fetch(target.url);
        if (!resp.ok) {
          this._buffers.set(key, null);
          mirror();
          return null;
        }
        const buf = await ctx.decodeAudioData(await resp.arrayBuffer());
        this._buffers.set(key, buf);
        mirror();
        return buf;
      } catch {
        this._buffers.set(key, null);
        mirror();
        return null;
      }
    }

    /* ---------- 播放原语 ---------- */

    /* BGM 换曲必须是**交叉淡入**（旧曲淡出与新曲淡入同时进行），不能串行。
     *
     * 以前这里 `await this._fadeStop(prev, fadeOut)` —— 等旧曲淡完才起新曲，
     * 于是换曲中间有一段等于 fadeOut 的**静音空档**。以前 fadeOut 被写死成 1s 还
     * 不太刺眼；接上官方真值（Bgm col24 fadeOutTime）就炸了：全库 5309 行里
     * 正确答案是 2s×208 / 1.5s×444 / 4s×10 / 5s×6 —— 换首曲子黑屏几秒谁都受不了。
     * _fadeStop 会直接安排旧曲的淡出和 stop。 */
    async playBgm(target, { fadeIn = 1, fadeOut = 1, loop = true, vol = 1 } = {}) {
      if (!this.enabled || !target) return false;
      target = this._playable(target);
      const token = ++this._bgmSeq;
      // 同 cue 不重复切
      if (this._bgm?.playing && this._bgm.path === (target.path || target.ref)) return true;

      const prev = this._bgm;
      const ctx = this._ensureCtx();
      if (!ctx) return false;
      const buffer = await this._buffer(target);
      if (token !== this._bgmSeq) return false;   // 已被更新的请求取代，本次作废
      if (!buffer) {
        this.lastStatus = `bgm-miss:${target.path || target.ref || target.label || ''}`;
        this._recordMiss(target.url ? 'missing-file' : 'unmapped',
          target.path || target.ref || target.label, { bus: 'bgm', cue: target.cue || '' });
        /* 宁可静音，不可错播：新曲拿不到就停掉旧曲，
         * 否则上一场的音乐一直响，听起来就是「背景音乐不对」。 */
        if (prev) this._fadeStop(prev, fadeOut);
        this._bgm = {
          path: target.path || target.ref, sheet: target.sheet, cue: target.cue || target.label,
          label: target.label || target.ref || '', ref: target.ref || '',
          src: null, gain: null, playing: false, missing: true,
        };
        return false;
      }

      if (prev) this._fadeStop(prev, fadeOut);
      const src = ctx.createBufferSource();
      src.buffer = buffer;
      src.loop = loop !== false;
      const markers = this.bgmLoops[target.path];
      if (src.loop && markers?.rate > 0) {
        const start = markers.start / markers.rate;
        const end = Math.min(buffer.duration, markers.end / markers.rate);
        if (start >= 0 && start < end) {
          src.loopStart = start;
          src.loopEnd = end;
        }
      }
      if (this._rate && this._rate !== 1) src.playbackRate.value = this._rate;
      const gain = ctx.createGain();
      const g0 = 0.0001;
      const g1 = (vol == null ? 1 : Number(vol)) * 1;
      /* 显式 fadeIn=0（全库 86 行/73 本）在调度点直接设目标增益：官方 Bgm 命令把参数原值
       * 交给声音管理器，网页旧实现 `Math.max(0.05, fadeIn)` 会把它拖成 50ms 淡入。
       * 省略该列（undefined/null/空串）仍按原有 1s 默认；其余按原时长渐变，延迟由调用方管。 */
      const hasFadeIn = fadeIn !== undefined && fadeIn !== null && String(fadeIn).trim() !== '';
      const fadeSec = hasFadeIn ? Math.max(0, Number(fadeIn) || 0) : 1;
      const t0 = ctx.currentTime;
      if (fadeSec <= 0) {
        gain.gain.setValueAtTime(Math.max(g0, g1), t0);
      } else {
        gain.gain.setValueAtTime(g0, t0);
        gain.gain.linearRampToValueAtTime(Math.max(g0, g1), t0 + Math.max(0.05, fadeSec));
      }
      src.connect(gain);
      gain.connect(this.buses.bgm);
      const handle = {
        path: target.path || target.ref, sheet: target.sheet, cue: target.cue || target.label,
        /* ChangeSoundVolume 可能拿中文曲名点名这一条 BGM（84 条 Bgm 里有这种）。
         * 句柄必须同时保留**原始 ref（中文曲名）**和解析后的 cue ——
         * 以前只留 cue=BGM_Funny，label=积极诙谐 的定向音量 27/27 匹配不到。 */
        label: target.label || target.ref || target.cue || '',
        ref: target.ref || target.label || '',
        src, gain, playing: true, missing: false,
        rate: this._rate || 1, vol: g1,
      };
      src.onended = () => {
        this._bgmSources.delete(handle);
        if (this._bgm === handle) this._bgm = null;
        src.disconnect();
        gain.disconnect();
      };
      src.start();
      this._bgm = handle;
      this._bgmSources.add(handle);
      this._applyPendingVolume('bgm', handle);
      this._log('bgm', { ref: this._bgm.ref, cue: this._bgm.cue, label: this._bgm.label, vol: g1, fadeIn });
      return true;
    }

    async stopBgm(fadeOut = 1) {
      this._bgmSeq++;   // 作废仍在 await 的 playBgm，否则停完它又会把音乐拉起来
      this._bgm = null;
      for (const h of this._bgmSources) this._fadeStop(h, fadeOut);
    }

    _fadeStop(handle, fadeOut = 0.5) {
      if (!handle || !handle.src) return;
      try {
        const t = this.ctx.currentTime;
        const d = Math.max(0, numberOr(fadeOut, 0.5));
        const stopAt = d === 0 ? t : t + d + 0.02;
        if (handle.stopAt != null && handle.stopAt <= stopAt) return;
        const gain = handle.gain.gain;
        gain.cancelScheduledValues(t);
        if (d === 0) {
          gain.setValueAtTime(0, t);
        } else {
          gain.setValueAtTime(gain.value, t);
          gain.linearRampToValueAtTime(0.0001, t + d);
        }
        handle.stopAt = stopAt;
        if (handle.sources) {
          for (const source of handle.sources) {
            try { source.src.stop(source.startAt > t ? t : stopAt); } catch { /* 已停止 */ }
          }
        } else {
          handle.src.stop(stopAt);
        }
      } catch { /* already stopped */ }
    }

    setSeSelector(name, label) {
      const key = String(name).toLowerCase();
      if (label == null) this.seSelectorLabels.delete(key);
      else this.seSelectorLabels.set(key, String(label));
    }

    _pickSeTracks(node, bank, random) {
      const tracks = node.tracks;
      if (node.type === 0 || !tracks.length) return tracks;
      if (node.type === 7) {
        const selected = tracks.find(({ selector }) => selector)?.selector;
        if (!selected) return [];
        const override = this.seSelectorLabels.get(selected.toLowerCase());
        const defaultLabel = this.seSelectorDefaults[selected];
        const matches = (label) => label
          ? tracks.filter((track) => track.label?.toLowerCase() === label.toLowerCase())
          : [];
        const chosen = matches(override ?? defaultLabel);
        if (override != null || chosen.length) return chosen;
        return matches(node.selectorDefault?.[1]);
      }
      const key = `${bank}/${node.kind}/${node.id}`;
      const previous = this._seTrackHistory.get(key);
      if (node.type === 1 || node.type === 6) {
        const index = ((previous ?? -1) + 1) % tracks.length;
        this._seTrackHistory.set(key, index);
        return [tracks[index]];
      }
      if (node.type === 2) {
        const remaining = Array.isArray(previous) && previous.length
          ? previous : [...tracks.keys()];
        const [index] = remaining.splice(Math.floor(random() * remaining.length), 1);
        this._seTrackHistory.set(key, remaining);
        return [tracks[index]];
      }
      if (node.type === 3 || node.type === 4) {
        const choices = tracks.map((track, i) => (
          node.type === 4 && tracks.length > 1 && i === previous ? 0 : track.weight
        ));
        const total = choices.reduce((sum, weight) => sum + weight, 0);
        if (total <= 0) return [];
        let draw = random() * total;
        const index = choices.findIndex((weight) => (draw -= weight) < 0);
        if (index === -1) return [];
        if (node.type === 4) this._seTrackHistory.set(key, index);
        return [tracks[index]];
      }
      return [];
    }

    _seWavePlan(sequence, random) {
      const waves = [];
      const walk = (node, delay) => {
        if (node.wave != null) {
          waves.push({ waveform: node.wave, delay, ...sequence.waves[node.wave] });
          return;
        }
        for (const track of this._pickSeTracks(node, sequence.bank, random)) {
          for (const event of track.events) walk(event.source, delay + event.atMs / 1000);
        }
      };
      walk(sequence.root, 0);
      return waves;
    }

    /* Se 的 Arg5 = fadeOutTime（全库 22225/22225 行都写了）。它决定这条音效**将来被停掉
     * 时**淡出多久，所以存进 handle；StopSe 没给自己的 fade 时就用它，而不是写死的 0.2。 */
    async playSe(target, {
      loop = false, vol = 1, fadeIn = 0, fadeOut = 0.3, ref = null, random = Math.random, group = 'se',
    } = {}) {
      if (!this.enabled || !target) return false;
      group = group === 'ambience' ? 'ambience' : 'se';
      target = this._playable(target);
      const ctx = this._ensureCtx();
      if (!ctx) return false;
      const path = target.path || target.ref;
      const label = String(ref || target.label || target.ref || path || '').trim();
      const g1 = vol == null ? 1 : Number(vol);
      const handle = {
        path, ref: label, label, cue: target.cue, group,
        loop: !!loop, fadeOut, vol: g1,
      };
      /* 同名循环 SE 的实例语义（C-10 定案）：官方 Adx2LeSoundManagerSystem
       * GetGroupOrCreateIfMissing（IL #23725）对 "Se"/"Ambience" 组显式
       * `set_MultiPlay(1)`（Bgm/Voice 不设）——CriWare 组允许**同一 cue 并发叠加**，
       * 所以同名循环重播**不替换**旧实例（旧实现 `_fadeStop(old,0.05)` 会把第二次
       * 起播变成替换，音量与相位都不对）。StopSe 仍按 ref/path/cue 停全部实例；
       * 在途解码的同名 SE 也保留（不再 delete pending）。 */
      this._pendingSe.add(handle);
      if (this._seSequenceLoad) {
        await this._seSequenceLoad;
        if (!this._pendingSe.has(handle)) return false;
      }
      const sequence = this.seSequences[path];
      const plan = sequence ? this._seWavePlan(sequence, random) : [{ delay: 0 }];
      const buffers = await Promise.all(plan.map((track) => {
        if (!track.url) return this._buffer(target);
        const waveTarget = { resolved: true, path: track.url, url: track.url };
        return this._buffer(waveTarget);
      }));
      if (!this._pendingSe.delete(handle)) return false;
      if (buffers.some((buffer) => !buffer)) {
        this.lastStatus = `se-miss:${path}`;
        this._recordMiss(target?.url ? 'missing-file' : 'unmapped', path, { bus: 'se', cue: target?.cue || '' });
        return false;
      }
      if (!plan.length) {
        this._log('se-silent', { ref: handle.ref, cue: handle.cue });
        return true;
      }
      if (sequence) {
        // 旧检视工具从 cue 路径读取首波形的解码结果。
        const legacy = plan.findIndex((track) => track.waveform === sequence.legacyWave);
        if (legacy >= 0) this._buffers.set(path, buffers[legacy]);
      }
      const gain = ctx.createGain();
      const t0 = ctx.currentTime;
      const rate = this._rate || 1;
      gain.gain.setValueAtTime(fadeIn ? 0.0001 : g1, t0);
      if (fadeIn) gain.gain.linearRampToValueAtTime(g1, t0 + Number(fadeIn));
      gain.connect(this.buses[group]);
      const authoredLoop = plan.some((track) => track.loop || track.loopFlag === 2);
      const sources = plan.map((track, index) => {
        const buffer = buffers[index];
        const src = ctx.createBufferSource();
        src.buffer = buffer;
        src.loop = !!loop && (!authoredLoop || !!track.loop || track.loopFlag === 2);
        const markers = sequence ? track.loop : this.seLoops[path];
        let loopSource = null;
        if (src.loop && markers?.source === 'loop_marker' && markers.rate > 0) {
          const start = markers.start / markers.rate;
          const end = Math.min(buffer.duration, markers.end / markers.rate);
          if (start >= 0 && start < end) {
            src.loopStart = start;
            src.loopEnd = end;
            loopSource = 'loop_marker';
          }
        }
        src.playbackRate.value = rate;
        src.connect(gain);
        return { src, startAt: t0 + track.delay / rate, loopSource, waveform: track.waveform };
      });
      const first = sources[0];
      Object.assign(handle, {
        src: first.src, sources, gain, rate,
        duration: Math.max(...plan.map((track, i) => track.delay + buffers[i].duration)),
        loopStart: first.src.loopStart, loopEnd: first.src.loopEnd, loopSource: first.loopSource,
        sampleRate: Number(first.src.buffer.sampleRate) || 0,
      });
      this._se.add(handle);
      let active = sources.length;
      for (const { src, startAt } of sources) {
        src.onended = () => {
          src.disconnect();
          if (--active === 0) {
            this._se.delete(handle);
            gain.disconnect();
          }
        };
        src.start(startAt);
      }
      this._applyPendingVolume(group, handle);
      this._log('se', {
        ref: handle.ref, cue: handle.cue, label: handle.label, loop: handle.loop,
        loopStart: handle.loopStart, loopEnd: handle.loopEnd, vol: g1,
        waveforms: sequence ? sources.map(({ waveform }) => waveform) : undefined,
      });
      return true;
    }

    /* `fadeOut` 省略时不再是一律 0.2 —— 优先用这条 SE 起播时记下的 Arg5。
     * 真值（全库 6324 条 StopSe 的 Arg6）：0=1324 / 2=2272 / 0.2=836 / 1=708 /
     * 0.5=396 / 0.3=322 / 3=130 … 写死 0.2 会把大部分延音（2s 是众数）掐成短促一点点。
     * 兜底 0.2 只在完全没有出处时用（工坊/手写事件）。 */
    stopSe(ref, fadeOut, group = 'se') {
      const key = String(ref ?? '').trim();
      if (!key) return this.stopAllSe(fadeOut, group);
      const target = this.resolve(key, 'se');
      const matches = (h) => h.group === group && (h.ref === key || h.path === key || h.cue === key
        || (target?.resolved && h.path === target.path));
      let found = false;
      for (const h of this._pendingSe) {
        if (matches(h)) found = this._pendingSe.delete(h) || found;
      }
      for (const h of this._se) {
        if (matches(h)) {
          this._fadeStop(h, numberOr(fadeOut, numberOr(h.fadeOut, 0.2)));
          found = true;
        }
      }
      return found;
    }

    stopAllSe(fadeOut = 0.15, group = 'se') {
      let found = false;
      for (const h of this._pendingSe) {
        if (group == null || h.group === group) found = this._pendingSe.delete(h) || found;
      }
      for (const h of this._se) {
        if (group == null || h.group === group) {
          this._fadeStop(h, fadeOut);
          found = true;
        }
      }
      return found;
    }

    /* 语音淡出真值（IL：AdvCommandText.ctor col26 → FadeOutTime，**缺省 0.5**；
     * col27 的 TextFadeTime 还等于 FadeOutTime − 0.2 —— 文本自己另有一条更短的尾巴）。
     * 以前 playVoice 只接受 vol，换句时旧配音一律 0.08s 硬切，全库 50,311 行
     * 带语音的对白全受影响：长句被下一句掐断时会有明显的"啪"一声。 */
    async playVoice(target, { vol = 1, fadeOut = 0.5 } = {}) {
      if (!this.enabled || !target) return false;
      /* 请求代次：旧句的 decodeAudioData 慢一步回来时，新句可能已经开播；
       * 没有令牌的话「旧 voice 迟到」会把新句 fadeStop 掉并自己接管。
       * stopVoice / stopAll / 换本同样靠递增这一代次让在途解码失效。 */
      const token = ++this._voiceSeq;
      /* 入队即登记「准备中」：解码/网络在途期间 Auto 不应放页（C-06）。 */
      const pending = {
        token, ref: target.ref || target.label || '', cue: target.cue || '',
        path: target.path || '', since: (global.performance && performance.now) ? performance.now() : Date.now(),
      };
      this._pendingVoice = pending;
      // 配音打断旧配音：用它**自己**那条 fadeOutTime 淡出，不是写死的 0.08
      this._retireVoice();
      const ctx = this._ensureCtx();
      if (!ctx) { if (this._pendingVoice === pending) this._pendingVoice = null; return false; }
      let buffer;
      try {
        buffer = await this._buffer(target);
      } catch {
        buffer = null;
      }
      if (token !== this._voiceSeq) return false;   // 迟到的旧解码：作废，不许抢新句
      this._pendingVoice = null;
      if (!buffer) {
        this.lastStatus = `voice-miss:${target.path || target.ref}`;
        this._recordMiss(target.url ? 'missing-file' : 'unmapped',
          target.path || target.ref, { bus: 'voice', cue: target.cue || '' });
        return false;
      }
      const src = ctx.createBufferSource();
      src.buffer = buffer;
      const rate = this._rate || 1;
      if (rate !== 1) src.playbackRate.value = rate;
      const gain = ctx.createGain();
      const g1 = vol == null ? 1 : Number(vol);
      gain.gain.value = g1;
      src.connect(gain);
      gain.connect(this.buses.voice);
      src.start();
      this._voice = {
        path: target.path || target.ref, src, gain,
        cue: target.cue, sheet: target.sheet,
        label: target.label || target.ref || '', ref: target.ref || target.label || '',
        /* 第 7 项：这一句实际用的语言与文件（身份/语言切换不换已播轨） */
        language: target.language || 'CN',
        langFallback: target.langFallback || null,
        url: target.url || '',
        /* 起播时刻/时长/倍速 —— Auto 连播要按它算"语音还剩多久"（见 voiceRemaining）。
         * segments 是「播放倍速分段」：每次 setRate 从当前时刻切一段，
         * 剩余墙钟 = (源时长 − Σ 段长×段倍速) / 当前倍速。 */
        startedAt: ctx.currentTime, duration: Number(buffer && buffer.duration) || 0,
        segments: [{ start: ctx.currentTime, rate }],
        rate,
        vol: g1,
        token,
        fadeOut: Number.isFinite(Number(fadeOut)) ? Number(fadeOut) : 0.5,
      };
      this._log('voice', {
        ref: this._voice.ref, cue: this._voice.cue, rate, duration: this._voice.duration,
        language: this._voice.language, url: this._voice.url,
        langFallback: this._voice.langFallback || undefined,
      });
      this._applyPendingVolume('voice', this._voice);
      const handle = this._voice;
      src.onended = () => {
        this._fadingVoices.delete(handle);
        if (this._voice === handle) {
          this._voice = null;
          this._updateDucking();
        }
        src.disconnect();
        gain.disconnect();
      };
      this._updateDucking();
      return true;
    }

    /** 请求在加载或解码完成、报错或取消前保持准备状态。 */
    isPreparingVoice() {
      return this._pendingVoice !== null;
    }

    /** 当前准备中的语音信息（无则 null）。 */
    preparingVoice() {
      return this._pendingVoice;
    }

    /** 已播的“源采样秒数”（音频时间轴；把每段墙钟×倍速累加，与换速历史一致）。 */
    _playedSourceSeconds(v, now) {
      let played = 0;
      const segs = v.segments || [];
      for (let i = 0; i < segs.length; i++) {
        const s = segs[i];
        const end = i + 1 < segs.length ? segs[i + 1].start : now;
        if (end > s.start) played += (end - s.start) * (s.rate || 1);
      }
      return played;
    }

    /** 当前语音还剩几秒**墙钟**（0 = 没在播 / 算不出来）。
     *  官方 `AdvCommandText.Wait`（IL）：IsAutoBrPage 时
     *  `return IsPlayingVoice(characterLabel) || IsWaitTextCommand()` ——
     *  配音没播完就不翻页。以前 scheduleAuto 用固定 1800ms，长句会被切。
     *
     *  2× 下 6 秒音频过 1 秒墙钟：源已播 = 1s×2 = 2s，剩 4s 源 → 墙钟 4/2 = **2s**。
     *  旧实现用 elapsed=(墙钟)/rate 再减源时长，会得到 5.5s（错的）。 */
    voiceRemaining() {
      const v = this._voice;
      if (!v || !v.src || !this.ctx) return 0;
      const now = this.ctx.currentTime;
      const played = this._playedSourceSeconds(v, now);
      const leftSource = (Number(v.duration) || 0) - played;
      if (leftSource <= 0) return 0;
      const rate = Number(v.rate) || 1;
      return leftSource / rate;
    }

    /** 不传 fadeOut 时用这条语音自己的 FadeOutTime（IL 缺省 0.5）。 */
    stopVoice(fadeOut) {
      this._voiceSeq++;   // 在途解码作废（换句/停声后不能再补响）
      this._pendingVoice = null;
      this._retireVoice(fadeOut);
    }

    _retireVoice(fadeOut) {
      const handle = this._voice;
      if (!handle) return;
      this._voice = null;
      this._fadingVoices.add(handle);
      const fade = Number.isFinite(Number(fadeOut)) ? Number(fadeOut) : handle.fadeOut;
      this._fadeStop(handle, fade);
      // Adx2Audio.IsPlaying excludes voices once their fade-out starts.
      this._updateDucking();
    }

    async previewVoice(target) {
      this.stopPreviewVoice();
      if (!this.enabled || !target?.resolved) return false;
      const token = this._previewVoiceSeq;
      const ctx = this._ensureCtx();
      if (!ctx) return false;
      const buffer = await this._buffer(target);
      if (!buffer || token !== this._previewVoiceSeq) return false;
      const src = ctx.createBufferSource();
      src.buffer = buffer;
      src.connect(this._previewVoiceBus);
      src.onended = () => {
        if (this._previewVoice === src) {
          this._previewVoice = null;
          this._previewVoiceInfo = null;
          this._updateDucking();
        }
        src.disconnect();
      };
      src.start();
      this._previewVoice = src;
      // AdvUguiBacklog.CoPlayVoice also enters SoundManager.PlayVoice.
      this._updateDucking();
      /* 试听轨的解析结果留一份给 UI/探针（试听不走 _voice，见 index-player.js:640-653）：
       * cue/sheet 用来在日志里回显「正在试听哪句」，ref 是原始引用。 */
      this._previewVoiceInfo = {
        cue: target.cue || '', sheet: target.sheet || '',
        label: target.label || '', ref: target.ref || '',
        path: target.path || '',
        language: target.language || 'CN',
        langFallback: target.langFallback || null,
        url: target.url || '',
      };
      return true;
    }

    /** 试听轨是否在响（日志独立试听的公开判据；与正文 voice 的 isVoicePlaying 分开）。 */
    isPreviewVoicePlaying() {
      return !!this._previewVoice;
    }

    /** 当前试听解析结果（无则 null）。 */
    previewVoiceInfo() {
      return this._previewVoiceInfo;
    }

    stopPreviewVoice() {
      this._previewVoiceSeq++;
      const src = this._previewVoice;
      this._previewVoice = null;
      this._previewVoiceInfo = null;
      if (src) {
        src.stop();
        this._updateDucking();
      }
    }

    stopAll() {
      this.stopBgm(0.1);
      this.stopAllSe(0.05, null);
      for (const handle of this._fadingVoices) this._fadeStop(handle, 0.05);
      this.stopVoice(0.05);
      this._updateDucking(true);
      this.stopPreviewVoice();
    }

    /* ---------- 分镜 / 时间线应用 ---------- */

    /**
     * 应用 shot.audio / shot.voice（编辑器 shot 模型）
     *  audio.bgm: {sheet, cue, label, fadeIn, fadeOut, stop, vol}
     *  audio.se:  {ref|cue|sheet, loop, vol, fade, stop}
     *  voice:     {heroId, voiceId, ref, cue}
     */
    async applyShot(shot) {
      if (!shot || !this.enabled) return;
      const audio = shot.audio || {};

      // BGM
      if (audio.bgm && audio.bgm.stop) {
        await this.stopBgm(numberOr(audio.bgm.fadeOut, 1));
      } else if (audio.bgm && (audio.bgm.cue || audio.bgm.label || audio.bgm.sheet)) {
        const target = this.resolve(
          audio.bgm.path || (audio.bgm.sheet && audio.bgm.cue
            ? `${audio.bgm.sheet}/${audio.bgm.cue}`
            : (audio.bgm.cue || audio.bgm.label || audio.bgm.sheet)),
          'bgm'
        );
        if (target) {
          /* ChangeSoundVolume 的 label 是中文曲名：把原始 label/ref 留在句柄上 */
          target.label = target.label || audio.bgm.label || '';
          target.ref = audio.bgm.ref || audio.bgm.label || target.ref || '';
          await this.playBgm(target, {
            fadeIn: audio.bgm.fadeIn ?? 1,
            fadeOut: audio.bgm.fadeOut ?? 1,
            vol: audio.bgm.vol ?? 1,
          });
        }
      }

      // SE
      const se = audio.se;
      if (se) {
        if (se.stop) {
          this.stopSe(se.ref || se.cue || se.name, se.fadeOut);
        } else {
          const target = this.resolve(se.ref || se.cue || se.name || se.sheet, 'se');
          if (target) {
            await this.playSe(target, {
              loop: !!(se.loop === true || se.loop === 'True' || se.loop === 'true'),
              vol: se.vol ?? 1,
              ref: se.ref || se.name || se.cue,
              fadeIn: se.fadeIn ?? 0,
              fadeOut: se.fadeOut ?? 0.3,
            });
          }
        }
      }

      // Voice（女指挥官配音：voice1/第二列 + 性别选择）
      const voice = shot.voice;
      if (voice) {
        if (voice.stop) {
          this.stopVoice();
        } else {
          const target = this.resolveVoice({
            voice: voice.voice ?? voice.ref ?? voice.cue ?? voice.path,
            voice1: voice.voice1,
            target: voice.target || null,
            target1: voice.target1 || null,
            gender: voice.gender,
            lang: voice.lang,
          }, { gender: voice.gender, lang: voice.lang });
          if (target) {
            /* fadeOut = Text 的 Arg7（IL col26，缺省 0.5）；对白里那 5,804 行显式写的
             * 就是它，其余走 0.5 默认 —— 与官方一致，别再退回 0.08 的硬切。 */
            await this.playVoice(target, { vol: voice.vol ?? 1, fadeOut: voice.fadeOut ?? 0.5 });
          }
        }
      }
    }

    /**
     * 应用 stages 时间线折叠后的单条事件（build_audio_manifest 产物）
     */
    async applyEvent(ev) {
      if (!ev || !this.enabled) return;
      const t = ev.target || {};
      switch (ev.op) {
        case 'bgm_play': {
          const target = t.resolved
            ? {
                resolved: true, path: t.path, sheet: t.sheet, cue: t.cue,
                url: `assets/audio/${t.sheet}/${t.cue}.wav`, kind: t.kind,
                /* 保留原始 ref（中文曲名）与解析后 cue —— ChangeSoundVolume 按中文名定向
                 * 匹配句柄；以前这里丢 label，84 条 BGM 变音量 27/27 匹配不到。 */
                label: t.label || ev.ref || '', ref: ev.ref || t.ref || '',
                audioId: t.audioId,
              }
            : this.resolve(ev.ref, 'bgm');
          /* fadeOut = Bgm 的 Arg5(col24)。全库 5309/5309 行都写了它，
           * 以前这里硬编码 1 —— 而真值里 **0 占 75%**（3992 条换曲是直接切，
           * 不是交叉），另外 2s×208 / 1.5s×444 / 4s×10 / 5s×6。
           * undefined 时退回原来的 1s 默认（工坊手写事件没有这一列）。 */
          await this.playBgm(target, {
            fadeIn: ev.fade ?? 1,
            fadeOut: numberOr(ev.fadeOut, 1),
            vol: ev.vol ?? 1,
          });
          break;
        }
        case 'bgm_stop':
          await this.stopBgm(numberOr(ev.fade, 1));
          break;
        case 'se_play': {
          const target = t.resolved
            ? {
                resolved: true, path: t.path, sheet: t.sheet, cue: t.cue,
                url: `assets/audio/${t.sheet}/${t.cue}.wav`, kind: t.kind, ref: ev.ref,
                label: t.label || ev.ref || '',
              }
            : this.resolve(ev.ref, 'se');
          await this.playSe(target, {
            loop: String(ev.loop).toLowerCase() === 'true',
            vol: ev.vol ?? 1,
            ref: ev.ref,
            fadeIn: ev.fade ?? 0,
            /* Se 的 Arg5，存进 handle 供 StopSe 兜底用（同上，写死 0.3 是错的） */
            fadeOut: numberOr(ev.fadeOut, 0.3),
          });
          break;
        }
        case 'volume':
          /* ChangeSoundVolume：groups 是 Bgm/Se/All，label 是中文曲名或 Se 数字 id。
           * 事件里的 target 只用于核对解析（label→音源），真正改的是当前活着的句柄。 */
          this.changeSoundVolume({
            groups: ev.groups || [], label: ev.label || '',
            vol: Number.isFinite(Number(ev.vol)) ? Number(ev.vol) : 1,
            fade: Number.isFinite(Number(ev.fade)) ? Number(ev.fade) : 0,
          });
          break;
        case 'se_stop':
          /* 不再写死 0.2：空 → 让 story-audio 用这条 SE 起播时记的 Arg5 */
          this.stopSe(ev.ref, numberOr(ev.fade));
          break;
        case 'voice_play': {
          const mk = (x, ref) => (x && x.resolved)
            ? {
                resolved: true, path: x.path, sheet: x.sheet, cue: x.cue,
                url: `assets/audio/${x.sheet}/${x.cue}.wav`, kind: x.kind,
                label: x.label || ref || '', ref: ref || x.ref || '',
              }
            : null;
          const target = mk(t, ev.ref);
          const target1 = mk(ev.target1, ev.voice1);
          const picked = this.resolveVoice({
            voice: ev.voice ?? ev.ref, voice1: ev.voice1,
            target, target1,
          });
          if (picked) {
            this._log('voice-pick', {
              picked: picked.picked, gender: picked.gender, cue: picked.cue,
              genderFallback: !!picked.genderFallback, langFallback: picked.langFallback,
            });
            await this.playVoice(picked, { fadeOut: 0.5 });
          }
          break;
        }
        case 'voice_stop':
          /* StopVoice（全库 0 条，与 StopSe 同构）。空 → 用 0.08 的老默认 */
          this.stopVoice(Number.isFinite(Number(ev.fade)) ? Number(ev.fade) : 0.08);
          break;
        default:
          break;
      }
    }

    /** 检视面板 / HUD 用状态快照（探针也读这里：label/ref/rate/最近定向音量） */
    status() {
      return {
        enabled: this.enabled,
        muted: this.muted,
        vol: { ...this.vol },
        groupVolumes: { ...this._groupVolumes },
        ducking: { ...this._ducking, gain: this._duckGains.bgm?.gain.value ?? 1 },
        rate: this._rate,
        gender: this.gender,
        language: this.language,
        bgm: this._bgm
          ? {
              cue: this._bgm.cue, sheet: this._bgm.sheet, label: this._bgm.label,
              ref: this._bgm.ref, missing: !!this._bgm.missing,
              gain: this._bgm.gain ? this._bgm.gain.gain.value : null,
            }
          : null,
        se: [...this._se].filter((h) => h.stopAt == null).map((h) => ({
          ref: h.ref, loop: h.loop, label: h.label, cue: h.cue, path: h.path,
          gain: h.gain ? h.gain.gain.value : null,
          /* 第 6 项：实际写进 BufferSource 的环点（探针读这里对账 se_loops.json） */
          loopStart: h.loopStart, loopEnd: h.loopEnd, loopSource: h.loopSource,
          duration: h.duration, sampleRate: h.sampleRate,
        })),
        voice: this._voice
          ? {
              cue: this._voice.cue, sheet: this._voice.sheet, path: this._voice.path,
              ref: this._voice.ref, label: this._voice.label,
              /* 第 7 项：这句实际用的语言/文件；语言切换只影响下一条 */
              language: this._voice.language, url: this._voice.url,
              langFallback: this._voice.langFallback || null,
              duration: this._voice.duration,
              rate: this._voice.rate, remaining: this.voiceRemaining(),
            }
          : null,
        lastVolume: this._volumeLog.length ? this._volumeLog[this._volumeLog.length - 1] : null,
        volumeLog: this._volumeLog.slice(-8),
        volumePending: this.volumePending(),
        last: this.lastStatus,
        /* 缺音四类（C-05 + 第 7 项）：missing-file / unmapped / gender-fallback / lang-fallback */
        lastMiss: this._lastMiss,
        missLog: this._missLog.slice(-10),
        preparingVoice: this._pendingVoice
          ? { ref: this._pendingVoice.ref, cue: this._pendingVoice.cue, path: this._pendingVoice.path }
          : null,
        catalog: Object.keys(this.catalog).length,
        seLoops: Object.keys(this.seLoops).length,
        voiceLanguages: Object.keys(this.voiceLanguages),
        voiceLangCoverage: this.voiceLangCoverage || null,
        debugTail: this._debugLog.slice(-12),
      };
    }
  }

  function clamp01(v) {
    const n = Number(v);
    if (!isFinite(n)) return 0;
    return Math.min(1, Math.max(0, n));
  }

  function numberOr(value, fallback) {
    return value != null && String(value).trim() !== '' && Number.isFinite(Number(value))
      ? Number(value) : fallback;
  }

  /** 性别归一化：'female'|'女'|'f'|'F'|1|true → 'female'，其余 → 'male'。 */
  function normalizeGender(g) {
    if (g === true || g === 1) return 'female';
    const s = String(g == null ? '' : g).trim().toLowerCase();
    if (s === 'female' || s === 'f' || s === '女' || s === '女性' || s === '女指挥官' || s === 'female_commander') {
      return 'female';
    }
    return 'male';
  }

  const instance = new StoryAudio();
  global.StoryAudio = instance;
  global.StoryAudioClass = StoryAudio;
})(typeof window !== 'undefined' ? window : globalThis);
