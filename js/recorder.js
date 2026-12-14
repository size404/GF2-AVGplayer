/**
 * recorder.js — 录制剧情视频（GF2 剧情模拟器）
 *
 * 管线（与 yuntu-avg 的 editor/recorder.js 同构）：
 *   requestTabCapture（getDisplayMedia + ideal 约束 + preferCurrentTab 预选本页）
 *     → startTabRecording（MediaRecorder，优先直录 MP4，webm 兜底）
 *     → 直录 MP4 零转码落盘 / webm 用 ffmpeg.wasm 转 MP4（可中途取消，退回导原始 webm）
 *
 * 分层：纯函数 + AutoDriver + 采集监测都可单测；openRecorder 是唯一的浏览器会话层。
 * 采集的是**整个标签页视口**，所以录制时要把舞台搬进全屏黑底宿主
 * （recorderStageView），工具栏 / 分镜栏不能入镜。录制期间页内零指示，Esc 结束，
 * 标题栏 ● 兜底。
 *
 * 与 yuntu 版的三处差异（都是我们这边的既有结构决定的）：
 *   1. 我们按书（plotId）播，不是按 shot 数组 —— 开录前用重启回调把游标归零；
 *   2. 自动推进走 UtageStage.next()，遇到 Selection 由驱动先选再继续；
 *   3. 舞台是 #stage-box（16:9，内含 #stage），出画时只搬它，transport/hint 留在外面。
 */
(function (global) {
  'use strict';

  /* ================= 纯函数层 ================= */

  const RECORDER_MIME_CANDIDATES = [
    'video/mp4;codecs=avc1.640028,mp4a.40.2',
    'video/mp4',
    'video/webm;codecs=vp9,opus',
    'video/webm;codecs=vp8,opus',
    'video/webm',
  ];

  const isNativeMp4 = (mime) => String(mime || '').split(';')[0] === 'video/mp4';

  function pickRecorderMimeType(supports, candidates = RECORDER_MIME_CANDIDATES) {
    for (const mime of candidates) {
      try { if (supports(mime)) return mime; } catch (_) { /* 探测函数可能缺席 */ }
    }
    return '';
  }

  /* 16:9 且宽向上取偶：480→854、720→1280、1080→1920、2160→3840 */
  const resolutionWidth = (h) => Math.ceil((h * 16) / 9 / 2) * 2;

  const RESOLUTION_HEIGHTS = [2160, 1440, 1080, 720, 480];
  const FRAME_RATES = [60, 30, 24, 15];
  const PLAYBACK_RATES = [1, 2, 4, 8];
  const COUNTDOWN_CHOICES = [0, 3, 5, 10];
  const AUDIO_BITRATE = 192000;
  const BITRATE_MAX = 80000000;

  const DEFAULT_SETTINGS = {
    resolutionHeight: 1080,
    frameRate: 30,
    videoBitrate: 8000000,
    playbackRate: 1,
    dwellMs: 2000,
    countdownSec: 3,
    captureAudio: true,
  };

  const clamp = (v, a, b) => Math.min(b, Math.max(a, v));

  function sanitizeSettings(raw = {}) {
    const num = (v) => Number(v);
    const pick = (v, list, fb) => (list.includes(num(v)) ? num(v) : fb);
    const inRange = (v, fb, min, max) => {
      const n = num(v);
      return Number.isFinite(n) ? clamp(n, min, max) : fb;
    };
    return {
      resolutionHeight: pick(raw.resolutionHeight, RESOLUTION_HEIGHTS, DEFAULT_SETTINGS.resolutionHeight),
      frameRate: pick(raw.frameRate, FRAME_RATES, DEFAULT_SETTINGS.frameRate),
      videoBitrate: Math.round(inRange(raw.videoBitrate, DEFAULT_SETTINGS.videoBitrate, 1000000, BITRATE_MAX)),
      playbackRate: pick(raw.playbackRate, PLAYBACK_RATES, DEFAULT_SETTINGS.playbackRate),
      dwellMs: Math.round(inRange(raw.dwellMs, DEFAULT_SETTINGS.dwellMs, 500, 10000)),
      countdownSec: pick(raw.countdownSec, COUNTDOWN_CHOICES, DEFAULT_SETTINGS.countdownSec),
      captureAudio: raw.captureAudio === undefined ? DEFAULT_SETTINGS.captureAudio : !!raw.captureAudio,
    };
  }

  const STORAGE_KEY = 'gf2-recorder-settings';
  const readStored = () => {
    try { return JSON.parse(localStorage.getItem(STORAGE_KEY) || '{}'); } catch (_) { return {}; }
  };
  const storeSettings = (s) => {
    try { localStorage.setItem(STORAGE_KEY, JSON.stringify(s)); } catch (_) { /* 隐私模式 */ }
  };

  function recordingFilename(id, mime, at = new Date()) {
    const ext = isNativeMp4(mime) ? 'mp4' : String(mime || '').startsWith('video/webm') ? 'webm' : 'mp4';
    const p = (n) => String(n).padStart(2, '0');
    const stamp = `${at.getFullYear()}${p(at.getMonth() + 1)}${p(at.getDate())}`
      + `-${p(at.getHours())}${p(at.getMinutes())}${p(at.getSeconds())}`;
    const safe = String(id || 'story').replace(/[^\w.-]+/g, '_');
    return `gf2-${safe}-${stamp}.${ext}`;
  }

  function formatDuration(ms) {
    if (!Number.isFinite(ms) || ms <= 0) return '0秒';
    const total = Math.round(ms / 100) / 10;
    const m = Math.floor(total / 60);
    return m ? `${m}分${(total - m * 60).toFixed(1)}秒` : `${total.toFixed(1)}秒`;
  }

  function formatBytes(bytes) {
    if (!Number.isFinite(bytes) || bytes <= 0) return '0B';
    if (bytes >= 1048576) return `${(bytes / 1048576).toFixed(1)}MB`;
    return `${Math.round(bytes / 1024)}KB`;
  }

  const LONG_RECORDING_MS = 15 * 60 * 1000;
  const TRANSCODE_MAX_DIM = 854;
  const TRANSCODE_IDLE_TIMEOUT_MS = 120000;

  function buildMp4Args(input, output, maxDim = 1920) {
    return ['-i', input,
      '-c:v', 'libx264', '-preset', 'veryfast',
      '-vf', `scale=min(${maxDim}\\,trunc(iw/2)*2):-2`,
      '-pix_fmt', 'yuv420p',
      '-c:a', 'aac', '-b:a', '192k',
      '-movflags', '+faststart',
      output];
  }

  class TranscodeAborted extends Error {
    constructor() { super('转码已取消'); this.name = 'TranscodeAborted'; }
  }

  /* ================= 自动播放驱动 =================
   * 录制会话的「手」：轮询最小接口，遇选项停留 dwellMs 再选第一项，播完回调。
   * 计时器可注入（便于单测）。
   * 注意顺序：choices 必须先于 ended 判 —— 末镜是分支镜时 playEnd 已置真但选项还等人选。 */
  class AutoDriver {
    constructor(target, {
      dwellMs = 2000, pollMs = 150, now = Date.now,
      setTimer = (fn, ms) => setTimeout(fn, ms),
      clearTimer = (id) => clearTimeout(id),
      onChoice = null, onFinish = null,
    } = {}) {
      this.target = target;
      this.dwellMs = dwellMs;
      this.pollMs = pollMs;
      this.now = now;
      this.setTimer = setTimer;
      this.clearTimer = clearTimer;
      this.onChoice = onChoice;
      this.onFinish = onFinish;
      this.timer = null;
      this.stopped = true;
      this.startedAt = 0;
      this.shots = 0;
      this.choices = 0;
    }

    start() {
      this.stopped = false;
      this.startedAt = this.now();
      this.tick();
    }

    stop() {
      this.stopped = true;
      if (this.timer != null) this.clearTimer(this.timer);
      this.timer = null;
    }

    tick() {
      if (this.stopped) return;
      const t = this.target;
      let wait = this.pollMs;
      try {
        const nChoices = t.choiceCount?.() || 0;
        if (nChoices > 0) {
          this.choices += 1;
          this.onChoice?.(nChoices);
          t.chooseFirst?.();
          wait = this.dwellMs;      // 选项刚选完，给演出留点时间
        } else if (t.ended?.()) {
          this.stop();
          this.onFinish?.({shots: this.shots, choices: this.choices, ms: this.now() - this.startedAt});
          return;
        } else if (t.shotEnd?.()) {
          this.shots += 1;
          t.advance?.();
          wait = 90;
        }
      } catch (_) { /* 单次轮询异常不该终止整段录制 */ }
      this.timer = this.setTimer(() => this.tick(), wait);
    }
  }

  /* ================= 采集质量监测 =================
   * 隐形 video 吃采集流，requestVideoFrameCallback 逐帧计数得真实帧率；1s 窗口取最低值。
   * 不能用 display:none —— 那会停掉渲染管线，rVFC 不再逐帧来。 */
  function createCaptureMonitor(media, { now = () => performance.now() } = {}) {
    const startedAt = now();
    let frames = 0;
    let minFps = Infinity;
    let windowStart = startedAt;
    let windowFrames = 0;
    let stopped = false;
    let handle = null;
    const loop = (ts) => {
      if (stopped) return;
      frames += 1;
      windowFrames += 1;
      if (ts - windowStart >= 1000) {
        minFps = Math.min(minFps, (windowFrames * 1000) / (ts - windowStart));
        windowStart = ts;
        windowFrames = 0;
      }
      handle = media.requestVideoFrameCallback?.(loop) ?? null;
    };
    handle = media.requestVideoFrameCallback?.(loop) ?? null;
    media.play?.();
    const shape = () => ({
      frames,
      avgFps: frames > 0 ? (frames * 1000) / Math.max(1, now() - startedAt) : null,
      minFps: minFps === Infinity ? null : minFps,
      width: media.videoWidth ?? null,
      height: media.videoHeight ?? null,
      durationMs: now() - startedAt,
    });
    return {
      live: shape,
      stop: () => {
        stopped = true;
        if (handle != null && media.cancelVideoFrameCallback) media.cancelVideoFrameCallback(handle);
        return shape();
      },
    };
  }

  function startCaptureMonitor(stream) {
    const video = document.createElement('video');
    video.muted = true;
    video.playsInline = true;
    video.className = 'recorder-probe';
    video.srcObject = stream;
    document.body.append(video);
    const m = createCaptureMonitor(video);
    return {
      live: m.live,
      stop: () => {
        const report = m.stop();
        video.srcObject = null;
        video.remove();
        report.hasAudio = stream.getAudioTracks().length > 0;
        return report;
      },
    };
  }

  /* ================= 浏览器管线 ================= */

  async function requestTabCapture({ audio = true, resolutionHeight = 1080, frameRate = 30 } = {}) {
    if (!global.navigator?.mediaDevices?.getDisplayMedia) {
      throw new Error('此浏览器不支持屏幕/标签页采集（getDisplayMedia）');
    }
    return navigator.mediaDevices.getDisplayMedia({
      video: {
        width: { ideal: resolutionWidth(resolutionHeight) },
        height: { ideal: resolutionHeight },
        frameRate: { ideal: frameRate },
      },
      audio: audio
        ? { echoCancellation: false, noiseSuppression: false, autoGainControl: false }
        : false,
      // Chromium 里 preferCurrentTab 与 selfBrowserSurface:'exclude' 互斥，只给前者
      preferCurrentTab: true,
    });
  }

  function startTabRecording(stream, settings, { Recorder = global.MediaRecorder, now = Date.now } = {}) {
    if (!Recorder) throw new Error('此浏览器不支持 MediaRecorder');
    const mime = pickRecorderMimeType((t) => Recorder.isTypeSupported?.(t) === true);
    const recorder = new Recorder(stream, {
      mimeType: mime || undefined,
      videoBitsPerSecond: settings.videoBitrate,
      audioBitsPerSecond: AUDIO_BITRATE,
    });
    const chunks = [];
    recorder.ondataavailable = (e) => { if (e.data && e.data.size) chunks.push(e.data); };
    recorder.start();
    const startedAt = now();
    const result = () => ({
      blob: new Blob(chunks, { type: mime || 'video/webm' }),
      mime: mime || 'video/webm',
      durationMs: now() - startedAt,
    });
    const stop = () => new Promise((resolve) => {
      let done = false;
      const finish = () => { if (done) return; done = true; resolve(result()); };
      recorder.onstop = finish;
      recorder.onerror = finish;
      if (recorder.state === 'inactive') finish();
      else recorder.stop();
    });
    return { recorder, mime: mime || 'video/webm', stop };
  }

  /* —— ffmpeg.wasm（仅 webm→mp4 兜底路径才用）——
   * 本地优先：assets/ffmpeg/ 需同时提供 UMD 脚本、同目录 worker 及 wasm 内核；
   * 缺任何一件则整组退回 unpkg CDN —— 这是本项目仅剩的外网依赖。断网时 CDN 会失败，
   * 但只影响「转 mp4」这一步（会明确报「转码失败：…」，可重试），录好的 webm 不受影响。 */
  const FFMPEG_LOCAL = {
    lib: 'assets/ffmpeg/ffmpeg.js',
    worker: 'assets/ffmpeg/814.ffmpeg.js',
    util: 'assets/ffmpeg/util.js',
    coreJs: 'assets/ffmpeg/ffmpeg-core.js',
    coreWasm: 'assets/ffmpeg/ffmpeg-core.wasm',
  };
  const FFMPEG_CDN = {
    lib: 'https://unpkg.com/@ffmpeg/ffmpeg@0.12.10/dist/umd/ffmpeg.js',
    util: 'https://unpkg.com/@ffmpeg/util@0.12.1/dist/umd/index.js',
    coreJs: 'https://unpkg.com/@ffmpeg/core@0.12.6/dist/umd/ffmpeg-core.js',
    coreWasm: 'https://unpkg.com/@ffmpeg/core@0.12.6/dist/umd/ffmpeg-core.wasm',
  };
  let ffmpegSrc = null;

  async function pickFFmpegSrc() {
    if (ffmpegSrc) return ffmpegSrc;
    try {
      const files = await Promise.all(Object.values(FFMPEG_LOCAL).map((url) => fetch(url, { method: 'HEAD' })));
      if (files.every((response) => response.ok)) return (ffmpegSrc = FFMPEG_LOCAL);
    } catch (_) { /* 本地没有 → CDN */ }
    return (ffmpegSrc = FFMPEG_CDN);
  }

  function loadScript(src) {
    return new Promise((resolve, reject) => {
      const el = document.createElement('script');
      el.src = src;
      el.onload = () => resolve();
      el.onerror = () => reject(new Error(`脚本加载失败：${src}`));
      document.head.append(el);
    });
  }

  let ffmpegPromise = null;
  let ffmpegProgressSink = null;
  let ffmpegLogSink = null;

  async function loadFFmpeg() {
    ffmpegPromise = ffmpegPromise || (async () => {
      const U = await pickFFmpegSrc();
      await loadScript(U.lib);
      await loadScript(U.util);
      const { FFmpeg } = global.FFmpegWASM || {};
      const { toBlobURL } = global.FFmpegUtil || {};
      if (!FFmpeg || !toBlobURL) throw new Error('ffmpeg UMD 加载失败');
      const inst = new FFmpeg();
      inst.on('progress', (e) => ffmpegProgressSink && ffmpegProgressSink(e));
      inst.on('log', (e) => ffmpegLogSink && ffmpegLogSink(e));
      await inst.load({
        coreURL: await toBlobURL(U.coreJs, 'text/javascript'),
        wasmURL: await toBlobURL(U.coreWasm, 'application/wasm'),
      });
      return inst;
    })();
    try {
      return await ffmpegPromise;
    } catch (err) {
      ffmpegPromise = null;   // 失败可重试（网络抖动）
      throw err;
    }
  }

  async function webmToMp4(blob, { durationMs = 0, maxDim = 1920, onStage = null, onProgress = null, abort = null } = {}) {
    let lastBeat = Date.now();
    let ffmpeg = null;
    try {
      onStage?.('加载 ffmpeg 内核（约 31MB，仅首次）…');
      ffmpeg = await loadFFmpeg();
      if (abort?.()) throw new TranscodeAborted();
      lastBeat = Date.now();
      ffmpegProgressSink = (e) => {
        lastBeat = Date.now();
        const p = Number(e && e.progress);
        if (Number.isFinite(p) && p > 0) onProgress?.(clamp(p, 0, 1));
      };
      ffmpegLogSink = ({ message }) => {
        const m = /time=(\d+):(\d+):(\d+(?:\.\d+)?)/.exec(String(message));
        if (m && durationMs > 0) {
          lastBeat = Date.now();
          const t = (+m[1] * 3600 + +m[2] * 60 + +m[3]) * 1000;
          onProgress?.(clamp(t / durationMs, 0, 1));
        }
      };
      onStage?.('写入样本…');
      await ffmpeg.writeFile('in.webm', new Uint8Array(await blob.arrayBuffer()));
      if (abort?.()) throw new TranscodeAborted();
      onStage?.('转码 H.264/AAC…');
      let idle = null;
      const watchdog = new Promise((_, reject) => {
        idle = setInterval(() => {
          if (Date.now() - lastBeat > TRANSCODE_IDLE_TIMEOUT_MS) reject(new Error('转码超时（内核无响应）'));
          else if (abort?.()) reject(new TranscodeAborted());
        }, 500);
      });
      try {
        await Promise.race([ffmpeg.exec(buildMp4Args('in.webm', 'out.mp4', maxDim)), watchdog]);
      } finally {
        clearInterval(idle);
      }
      if (abort?.()) throw new TranscodeAborted();
      const data = await ffmpeg.readFile('out.mp4');
      onProgress?.(1);
      return new Blob([data], { type: 'video/mp4' });
    } catch (err) {
      await ffmpeg?.terminate?.().catch?.(() => {});
      if (err instanceof TranscodeAborted) throw err;
      throw new Error(`转码失败：${(err && err.message) || err}`);
    } finally {
      ffmpegProgressSink = null;
      ffmpegLogSink = null;
      try { await ffmpeg?.deleteFile?.('in.webm'); await ffmpeg?.deleteFile?.('out.mp4'); } catch (_) { /* 样本可能没写进去 */ }
    }
  }

  function saveVideo(blob, name) {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = name;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 10000);
  }

  /* ================= 舞台出画（编辑器形态） =================
   * 采集的是整个视口，所以录制期间要把 #stage-box 搬进全屏黑底宿主，
   * 工具栏 / transport / 分镜栏都留在外面。尺寸交给 CSS 做 16:9 内接，
   * 不用 transform —— 舞台内部全是 cq 单位，容器多大它自己就多大。 */
  function recorderStageView(stageBox, { onEnter = null, onExit = null } = {}) {
    let host = null;
    let prevParent = null;
    return {
      enterRecordView() {
        prevParent = stageBox.parentNode;
        host = document.createElement('div');
        host.className = 'rec-stage-host';
        document.body.append(host);
        host.append(stageBox);
        onEnter?.(host);
        return host;
      },
      exitRecordView() {
        if (!host) return;
        onExit?.();
        if (prevParent) prevParent.append(stageBox); else stageBox.remove();
        host.remove();
        host = null;
        prevParent = null;
      },
    };
  }

  /* ================= 会话层 ================= */

  const TAIL_MS = 1500;   // 播完后让末帧在视频里站一会儿再停机

  /* 驱动器替用户点的「选项」。它与真人点击走同一条 DOM click 通道，但必须可区分：
   * 录制期间 swallow 会吞掉舞台里的一切点击（防误触毁掉整段录像），
   * 不标记的话，驱动器自己点的第一项也会被吞 —— 选项就永远停在那里，
   * 整段录制冻死在选项这一拍（实测踩过）。 */
  function autoClick(el) {
    if (!el) return false;
    const ev = new MouseEvent('click', { bubbles: true, cancelable: true });
    ev.recorderAuto = true;
    el.dispatchEvent(ev);
    return true;
  }

  /* 宿主需要注入：
   *   getStory()       → {plotId, title, category, group}
   *   restart()        → Promise，把当前剧本游标归零并渲染第一镜
   *   target           → AutoDriver 目标；**函数**（官方页传 recTarget）或现成对象皆可，
   *   setRate(r)       → 设定播放倍速
   *   stageBox         → 要出画的元素
   *   enterRecordView/exitRecordView（可选，缺省用 recorderStageView）
   */
  function openRecorder(opts) {
    const {
      getStory, restart, target, setRate = () => {}, stageBox,
      enterRecordView = null, exitRecordView = null,
      afterRestore = () => {}, stopPreviewPlay = () => {}, onPhase = () => {},
      h = defaultH, // 允许宿主注入自己的元素工厂
    } = opts;

    if (document.querySelector('.rec-stage-host')) return null;   // 会话进行中

    const overlay = h('div', 'rec-overlay');
    const box = h('div', 'rec-box');
    const body = h('div', 'rec-body');
    const bar = h('div', 'rec-bar');
    bar.append(h('b', { text: '录制剧情视频' }), h('span', { spacer: true }));
    bar.append(h('button', { className: 'tiny', text: '关闭', onclick: () => {
      if (phase === 'processing') transcodeAbort = true;
      overlay.remove();
    } }));
    box.append(bar, body);
    overlay.append(box);
    document.body.append(overlay);
    overlay.addEventListener('click', (e) => {
      if (e.target === overlay) {
        if (phase === 'processing') transcodeAbort = true;
        overlay.remove();
      }
    });

    let phase = 'idle';
    let transcodeAbort = false;
    const settings = sanitizeSettings(readStored());
    const setPhase = (p) => { phase = p; onPhase(p); };
    const view = (enterRecordView && exitRecordView)
      ? { enterRecordView, exitRecordView }
      : recorderStageView(stageBox);

    const capability = probeCapability();
    if (!capability.capture) {
      body.append(h('div', { className: 'rec-tip bad',
        text: '此浏览器不支持标签页采集（getDisplayMedia），无法录制。请用桌面版 Chrome / Edge / Firefox。' }));
      return overlay;
    }
    showSettings();

    function probeCapability() {
      const capture = !!global.navigator?.mediaDevices?.getDisplayMedia;
      const canRecord = typeof global.MediaRecorder === 'function';
      const mime = canRecord ? pickRecorderMimeType((t) => global.MediaRecorder.isTypeSupported(t)) : '';
      return { capture, canRecord, mime, nativeMp4: isNativeMp4(mime) };
    }

    /* —— 设置面板 —— */
    function showSettings(note) {
      setPhase('idle');
      body.replaceChildren();
      if (note) body.append(h('div', { className: 'rec-tip bad', text: note }));
      body.append(h('div', { className: 'rec-tip',
        text: '录制走浏览器标签页采集：点「开始录制」后在弹窗里选「本标签页」'
            + '（Chrome/Edge 会自动预选）。确认后舞台全屏出画、剧情从头自动播放，'
            + '遇选项停留片刻自动选第一项；播放结束或按 Esc 停止并导出。' }));

      const sel = (list, fmt, cur, on) => {
        const s = h('select', { className: 'rec-select' });
        for (const v of list) {
          const o = document.createElement('option');
          o.value = String(v); o.textContent = fmt(v);
          if (String(v) === String(cur)) o.selected = true;
          s.append(o);
        }
        s.onchange = () => on(Number(s.value));
        return s;
      };
      const range = (min, max, step, cur, fmt, on) => {
        const out = h('span', { className: 'rec-inline', text: fmt(cur) });
        const inp = h('input', { type: 'range', min: String(min), max: String(max), step: String(step), value: String(cur) });
        inp.oninput = () => { const v = Number(inp.value); out.textContent = fmt(v); on(v); };
        return [inp, out];
      };
      const row = (label, ...ctl) => {
        const r = h('div', { className: 'rec-row' });
        r.append(h('label', { text: label }), ...ctl);
        return r;
      };

      body.append(
        row('分辨率', sel(RESOLUTION_HEIGHTS,
          (v) => (v >= 2160 ? `4K（${resolutionWidth(v)}×${v}）` : `${v}p（${resolutionWidth(v)}×${v}）`),
          settings.resolutionHeight, (v) => { settings.resolutionHeight = v; })),
        row('帧率', sel(FRAME_RATES, (v) => `${v} fps`, settings.frameRate, (v) => { settings.frameRate = v; })),
        row('码率', ...range(1, BITRATE_MAX / 1e6, 1, settings.videoBitrate / 1e6,
          (v) => `${Number(v).toFixed(1)} Mbps`, (v) => { settings.videoBitrate = Math.round(v * 1e6); })),
        row('播放倍速', sel(PLAYBACK_RATES, (v) => `${v}×`, settings.playbackRate, (v) => { settings.playbackRate = v; })),
        row('选项停留', ...range(0.5, 10, 0.5, settings.dwellMs / 1000,
          (v) => `${Number(v).toFixed(1)} 秒`, (v) => { settings.dwellMs = Math.round(v * 1000); })),
        row('开录倒计时', sel(COUNTDOWN_CHOICES, (v) => (v ? `${v} 秒` : '不倒计时'), settings.countdownSec, (v) => { settings.countdownSec = v; })),
      );
      const audioCheck = h('input', { type: 'checkbox' });
      audioCheck.checked = settings.captureAudio;
      audioCheck.onchange = () => { settings.captureAudio = audioCheck.checked; };
      const audioRow = h('label', { className: 'rec-row', style: { cursor: 'pointer' } });
      audioRow.append(audioCheck, h('span', { text: '采集标签页音频（BGM / CV 语音，需在共享弹窗里勾选音频）' }));
      body.append(audioRow);

      body.append(h('div', { className: 'rec-cap',
        text: capability.nativeMp4
          ? '本浏览器支持直录 MP4（H.264+AAC），录完即得文件。'
          : capability.canRecord
            ? '本浏览器先录 WebM，停止后用 ffmpeg.wasm 转 MP4（首次需从 CDN 拉约 31MB 内核，可取消并直接导 WebM）。'
            : '此浏览器不支持 MediaRecorder，无法录制。' }));

      const start = h('button', { text: '开始录制', disabled: capability.canRecord ? null : 'disabled' });
      start.onclick = () => {
        storeSettings(settings);
        overlay.remove();
        runSession(sanitizeSettings(settings));
      };
      const foot = h('div', { className: 'rec-row' });
      foot.append(h('span', { spacer: true }), start);
      body.append(foot);
    }

    /* —— 过程 / 结果 —— */
    function showProcessing(stage, progress) {
      setPhase('processing');
      body.replaceChildren();
      body.append(h('div', { className: 'rec-tip', text: stage || '转码中…' }));
      const bar2 = h('div', { className: 'rec-progress' });
      bar2.append(h('div', { className: 'rec-progress-fill',
        style: { width: progress == null ? '30%' : `${Math.round(progress * 100)}%` } }));
      body.append(bar2);
      body.append(h('div', { className: 'rec-cap',
        text: progress == null ? '进度未知（WebM 缺时长元数据，按画面时间推算）' : `${Math.round(progress * 100)}%` }));
      const cancel = h('button', { className: 'tiny', text: '取消转码，直接导 WebM' });
      cancel.onclick = () => { transcodeAbort = true; };
      const foot = h('div', { className: 'rec-row' });
      foot.append(h('span', { spacer: true }), cancel);
      body.append(foot);
      if (!overlay.isConnected) document.body.append(overlay);
    }

    function showDone(info) {
      setPhase('done');
      body.replaceChildren();
      const cap = info.monitorReport || {};
      const fpsText = cap.avgFps != null
        ? `平均 ${cap.avgFps.toFixed(1)} fps` + (cap.minFps != null ? `（最低 ${cap.minFps.toFixed(1)}）` : '')
        : '帧率未知（浏览器不支持逐帧回调）';
      const rows = [
        ['文件', `${info.name}（${formatBytes(info.size)}）`],
        ['时长', formatDuration(info.durationMs)],
        ['画面', `请求 ${resolutionWidth(settings.resolutionHeight)}×${settings.resolutionHeight} @ ${settings.frameRate}fps，`
              + `实测 ${cap.width ?? '?'}×${cap.height ?? '?'}，${fpsText}`],
        ['音轨', cap.hasAudio ? '已采集标签页音频' : '无音轨（未共享音频或浏览器不支持）'],
        ['编码', info.path === 'native' ? '浏览器直录 MP4（H.264+AAC）'
          : info.path === 'transcoded' ? `WebM → MP4（ffmpeg.wasm 转码 ${formatDuration(info.transcodeMs)}）`
            : `导出原始 WebM${info.reason ? `：${info.reason}` : ''}`],
      ];
      const grid = h('div', { className: 'rec-report' });
      for (const [k, v] of rows) grid.append(h('b', { text: k }), h('span', { text: v }));
      body.append(grid);
      const under = cap.avgFps != null && cap.avgFps < settings.frameRate * 0.8;
      if (under) {
        body.append(h('div', { className: 'rec-tip bad',
          text: '实测帧率明显低于目标：建议把分辨率或帧率调低一档再录（采集跟不上多发生在 1080p 高码率下）。' }));
      }
      body.append(h('div', { className: 'rec-tip', text: '文件已触发下载（浏览器下载栏可见）。' }));
      const foot = h('div', { className: 'rec-row' });
      const done = h('button', { text: '完成', onclick: () => overlay.remove() });
      foot.append(h('span', { spacer: true }), done);
      body.append(foot);
      if (!overlay.isConnected) document.body.append(overlay);
    }

    /* —— 会话编排 —— */
    async function runSession(s) {
      const story = getStory?.();
      if (!story || !story.plotId) {
        document.body.append(overlay);
        showSettings('当前没有可录制的剧本（先从剧本库装载一本）');
        return;
      }
      stopPreviewPlay();
      const savedTitle = document.title;
      let driver = null;
      let monitor = null;
      let rec = null;
      let stream = null;
      let countdownAborted = false;
      let lastError = null;

      const onKey = (e) => {
        if (e.key !== 'Escape') return;
        if (phase === 'recording') void finish();
        else if (phase === 'countdown') countdownAborted = true;
      };
      addEventListener('keydown', onKey, true);
      /* 录制期间吞掉舞台内的点击，防误触推进毁掉整段录像；
       * 驱动器标记过的 autoClick（自动选项）要放行。 */
      const swallow = (e) => {
        if (e.recorderAuto) return;
        if (stageBox.contains(e.target) && phase === 'recording') e.stopPropagation();
      };
      document.addEventListener('click', swallow, true);

      /* 分享等待卡片要挂到 cancelSession 够得着的地方：任何失败路径都先摘掉它 */
      let waitCard = null;
      const cancelSession = (note) => {
        waitCard?.remove();
        removeEventListener('keydown', onKey, true);
        document.removeEventListener('click', swallow, true);
        document.title = savedTitle;
        setRate(1);
        view.exitRecordView();
        monitor?.stop();
        stream?.getTracks().forEach((t) => t.stop());
        if (!overlay.isConnected) document.body.append(overlay);
        showSettings(note);
      };

      /* 主流程：分享弹窗 → 出画 → 倒计时 → 复位 → 开机。
       * 整段兜一层：任何一步意外抛错都必须还原页面、把错误亮出来 ——
       * 否则就是一次「全屏黑底 + 空舞台」的永久黑屏（工坊曾把 target 传成
       * 已调用的对象，AutoDriver 前一行抛 TypeError，就是这幅景象）。 */
      try {
        setPhase('requesting');
        /* 先弹浏览器分享框，确认后再出画 ——
         * 旧顺序（先出画再 getDisplayMedia）会让用户在黑屏上等弹窗，
         * 弹窗被挡住/没弹出就永远卡在黑屏。 */
        waitCard = h('div', { className: 'rec-card', style: { position: 'fixed', zIndex: '9600' } });
        waitCard.append(h('div', { className: 'rec-count', text: '…' }),
          h('div', { className: 'rec-card-info', text: '请在浏览器弹窗中选择「本标签页」并确认' }));
        document.body.append(waitCard);
        try {
          stream = await requestTabCapture(s);
        } catch (err) {
          cancelSession(`未开始录制：${(err && err.message) || err}`);
          return;
        }
        waitCard.remove();
        const viewHost = view.enterRecordView();
        stream.getVideoTracks().forEach((t) => t.addEventListener('ended', () => {
          if (phase === 'recording') void finish();
          else if (phase === 'countdown') countdownAborted = true;
        }));

        monitor = startCaptureMonitor(stream);
        setPhase('countdown');
        const card = h('div', { className: 'rec-card' });
        const countEl = h('div', { className: 'rec-count', text: String(Math.max(1, s.countdownSec)) });
        const infoEl = h('div', { className: 'rec-card-info', text: '等待采集流…' });
        card.append(countEl, infoEl,
          h('div', { className: 'rec-tip', text: '开始后剧情从头自动播放，本页全屏出画；Esc 结束录制并导出。' }));
        const cancelBtn = h('button', { className: 'tiny', text: '取消' });
        cancelBtn.onclick = () => { countdownAborted = true; };
        card.append(cancelBtn);
        (viewHost || document.body).append(card);
        const infoTimer = setInterval(() => {
          const cap = monitor.live();
          infoEl.textContent = cap.width
            ? `实际采集 ${cap.width}×${cap.height} @ ${cap.avgFps != null ? cap.avgFps.toFixed(1) : '?'} fps`
            : '等待采集流…';
        }, 300);
        for (let left = s.countdownSec; left > 0 && !countdownAborted; left--) {
          countEl.textContent = String(left);
          await new Promise((r) => setTimeout(r, 1000));
        }
        clearInterval(infoTimer);
        card.remove();
        if (countdownAborted) { cancelSession('已取消录制'); return; }

        /* 倒计时**之后**、开机**之前**把故事复位 —— 这样视频第一帧就是全剧第一镜 */
        setPhase('countdown');
        try {
          await restart();
        } catch (err) {
          cancelSession(`复位剧本失败：${(err && err.message) || err}`);
          return;
        }
        await new Promise((r) => setTimeout(r, 350));

        setPhase('recording');
        rec = startTabRecording(stream, s);
        document.title = `● ${savedTitle}`;
        setRate(Math.max(1, s.playbackRate));
        /* target 官方页传函数、工坊可能传现成对象 —— 两种都吃 */
        const driverTarget = typeof target === 'function' ? target() : target;
        driver = new AutoDriver(driverTarget, {
          dwellMs: s.dwellMs,
          pollMs: Math.max(30, Math.round(150 / s.playbackRate)),
          onFinish: () => setTimeout(() => void finish(), TAIL_MS),
        });
        driver.start();
      } catch (err) {
        cancelSession(`录制启动失败：${(err && err.message) || err}`);
        return;
      }

      async function finish() {
        if (phase !== 'recording') return;
        setPhase('stopping');
        driver?.stop();
        const monitorReport = monitor ? monitor.stop() : null;
        document.title = savedTitle;
        let recorded = null;
        try {
          recorded = await rec.stop();
        } catch (err) {
          lastError = (err && err.message) || String(err);
        }
        stream.getTracks().forEach((t) => t.stop());
        removeEventListener('keydown', onKey, true);
        document.removeEventListener('click', swallow, true);
        view.exitRecordView();
        setRate(1);
        try { afterRestore(); } catch (_) { /* 宿主复原失败不挡导出 */ }
        if (!recorded || !recorded.blob.size) {
          if (!overlay.isConnected) document.body.append(overlay);
          showSettings(`录制失败：${lastError || '没有采集到任何画面'}`);
          return;
        }
        await exportRecorded(recorded, s, monitorReport);
      }

      async function exportRecorded(recorded, s2, monitorReport) {
        const id = (getStory?.() || {}).plotId || 'story';
        if (isNativeMp4(recorded.mime)) {
          const name = recordingFilename(id, recorded.mime);
          saveVideo(recorded.blob, name);
          showDone({ name, size: recorded.blob.size, durationMs: recorded.durationMs, monitorReport, path: 'native' });
          return;
        }
        transcodeAbort = false;
        const maxDim = recorded.durationMs > LONG_RECORDING_MS
          ? TRANSCODE_MAX_DIM : resolutionWidth(s2.resolutionHeight);
        const startedAt = Date.now();
        try {
          const mp4 = await webmToMp4(recorded.blob, {
            durationMs: recorded.durationMs,
            maxDim,
            onStage: (stage) => showProcessing(stage, null),
            onProgress: (p) => showProcessing(null, p),
            abort: () => transcodeAbort,
          });
          const name = recordingFilename(id, 'video/mp4');
          saveVideo(mp4, name);
          showDone({ name, size: mp4.size, durationMs: recorded.durationMs, monitorReport,
            path: 'transcoded', transcodeMs: Date.now() - startedAt });
        } catch (err) {
          const reason = err instanceof TranscodeAborted ? '已取消转码' : ((err && err.message) || String(err));
          const name = recordingFilename(id, recorded.mime);
          saveVideo(recorded.blob, name);
          showDone({ name, size: recorded.blob.size, durationMs: recorded.durationMs,
            monitorReport, path: 'raw', reason });
        }
      }
    }

    return overlay;
  }

  /* 极简元素工厂：recorder.js 不想依赖宿主的 el()。
   * 第二种写法是 `h('div', 'class-a class-b')` —— 字符串即类名（宿主 el() 的口径），
   * 对象即属性表。两种都得吃，否则类名根本设不上、选择器全查不到。 */
  function defaultH(tag, attrs = {}, ...children) {
    const parts = String(tag).split('.');
    const el = document.createElement(parts[0] || 'div');
    if (parts.length > 1) el.className = parts.slice(1).join(' ');
    let a = attrs;
    if (typeof a === 'string') {
      el.className = el.className ? `${el.className} ${a}` : a;
      a = {};
    }
    for (const [k, v] of Object.entries(a || {})) {
      if (v === null || v === undefined) continue;
      if (k === 'text') el.textContent = String(v);
      else if (k === 'className') el.className = String(v);
      else if (k === 'spacer') el.classList.add('spacer');
      else if (k === 'style' && typeof v === 'object') Object.assign(el.style, v);
      else if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2), v);
      else el.setAttribute(k, String(v));
    }
    for (const c of children.flat()) {
      if (c === null || c === undefined) continue;
      el.append(typeof c === 'string' || typeof c === 'number' ? document.createTextNode(String(c)) : c);
    }
    return el;
  }

  global.GF2Recorder = {
    openRecorder, recorderStageView, AutoDriver, createCaptureMonitor,
    requestTabCapture, startTabRecording, webmToMp4, sanitizeSettings,
    pickRecorderMimeType, isNativeMp4, resolutionWidth, recordingFilename,
    formatDuration, formatBytes, DEFAULT_SETTINGS, autoClick,
    RESOLUTION_HEIGHTS, FRAME_RATES, PLAYBACK_RATES, COUNTDOWN_CHOICES,
  };
})(typeof window !== 'undefined' ? window : globalThis);
