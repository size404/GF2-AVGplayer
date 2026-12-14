/**
 * story-fx.js — AVG 剧情特效引擎（速度线 / 爆炸 / 受击 …）
 *
 * 官方 Utage 粒子表有 67 个名字（data/utage_setting.json 的 particles），
 * 原工程只有 6 个 CSS 近似。本模块把官方名映射到一套 CSS + Canvas 演出：
 *   · 循环型（速度线 / 烟雾 / 战火 …）—— 覆盖层持续播放，ParticleOff 移除
 *   · 爆发型（爆炸 / 受击 / 枪击 / 刀光 …）—— 一次性，播完自清
 *
 * 两个页面共用：index.html（UtageStage.applyParticle）与 create.html（工坊）。
 *
 * 真值引擎（2026-09-25 加入）：data/fx/utage_fx.json 由 tools/build_fx_manifest.py
 * 从本地游戏 bundle 解出（ParticleSystem 参数 + 贴图 + 材质 panner，混合模式按贴图
 * alpha 结构判定）。命中清单的名字（速度线/爆炸）走 `_playUtage` 真值渲染，
 * 未命中的保持 CSS 近似。速度线按原 shader 的 DXBC、顶点色和原生 mip 渲染；
 * 其他特效的校准段在 `_web`，生成源在 build_fx_manifest.py 的 WEB_CALIBRATION。
 *
 * stop(name, {fade})：官方 ParticleOff Arg6 的淡出秒数（E99024 row43 = 0.5），
 * 淡出期间继续渲染、alpha 按剩余时间归零；不传 fade = 立即移除（旧行为）。
 */
(function (global) {
  'use strict';

  /* ---- 3D Perlin 噪声场（Unity NoiseModule 的近似实现） ----
   * 旧实现是 `sin(t*freq + scroll*t)` 的逐粒子时间正弦对：没有任何**空间**变化，
   * 所有粒子同相位地来回抖，且 scroll 被当成额外时间频率。Unity NoiseModule
   * 是三维 Perlin 场（position + scroll*t 采样），这里按标准 Perlin 梯度噪声
   * 实现 x/y/z 三个分量，供 59 层 / 26 个特效使用。
   *
   * D8（2026-11-21）补真值后：采样点 = **世界坐标**（见 StoryFX._noiseToWorld，
   * 屏高/720×pixelsToUnits 口径，与 D6 重力同源）；`damping` 随年龄线性衰减
   * 幅度（59/59 层实测 true）；`separateAxes` 决定 strength 是否逐轴（实测
   * 59/59 false，Unity 噪声本身是向量场，三轴分量始终不同）；`quality`
   * （Low/Medium/High）只记录真值，不改变本实现的固定 Perlin。 */
  const _GRAD3 = [
    [1, 1, 0], [-1, 1, 0], [1, -1, 0], [-1, -1, 0],
    [1, 0, 1], [-1, 0, 1], [1, 0, -1], [-1, 0, -1],
    [0, 1, 1], [0, -1, 1], [0, 1, -1], [0, -1, -1],
  ];
  function _nHash(ix, iy, iz) {
    let h = (Math.imul(ix, 374761393) + Math.imul(iy, 668265263) + Math.imul(iz, 1442695041)) | 0;
    h = (h ^ (h >>> 13)) | 0;
    h = Math.imul(h, 1274126177);
    return (h ^ (h >>> 16)) >>> 0;
  }
  function _perlin3(x, y, z) {
    const X = Math.floor(x), Y = Math.floor(y), Z = Math.floor(z);
    const xf = x - X, yf = y - Y, zf = z - Z;
    const u = xf * xf * xf * (xf * (xf * 6 - 15) + 10);
    const v = yf * yf * yf * (yf * (yf * 6 - 15) + 10);
    const w = zf * zf * zf * (zf * (zf * 6 - 15) + 10);
    const dot = (hx, hy, hz, dx, dy, dz) => {
      const g = _GRAD3[_nHash(hx, hy, hz) % 12];
      return g[0] * dx + g[1] * dy + g[2] * dz;
    };
    const n000 = dot(X, Y, Z, xf, yf, zf);
    const n100 = dot(X + 1, Y, Z, xf - 1, yf, zf);
    const n010 = dot(X, Y + 1, Z, xf, yf - 1, zf);
    const n110 = dot(X + 1, Y + 1, Z, xf - 1, yf - 1, zf);
    const n001 = dot(X, Y, Z + 1, xf, yf, zf - 1);
    const n101 = dot(X + 1, Y, Z + 1, xf - 1, yf, zf - 1);
    const n011 = dot(X, Y + 1, Z + 1, xf, yf - 1, zf - 1);
    const n111 = dot(X + 1, Y + 1, Z + 1, xf - 1, yf - 1, zf - 1);
    const nx00 = n000 + u * (n100 - n000);
    const nx10 = n010 + u * (n110 - n010);
    const nx01 = n001 + u * (n101 - n001);
    const nx11 = n011 + u * (n111 - n011);
    const nxy0 = nx00 + v * (nx10 - nx00);
    const nxy1 = nx01 + v * (nx11 - nx01);
    return nxy0 + w * (nxy1 - nxy0);
  }
  function _fbm3(x, y, z, octaves) {
    let amp = 0.5, freq = 1, sum = 0, norm = 0;
    const n = Math.max(1, Math.min(4, octaves | 0));
    for (let i = 0; i < n; i++) {
      sum += amp * _perlin3(x * freq, y * freq, z * freq);
      norm += amp;
      amp *= 0.5;
      freq *= 2;
    }
    return norm ? sum / norm : 0;
  }

  /* 官方名 → 视觉类型。顺序即优先级，先命中先算。 */
  const NAME_MAP = [
    [/速度线|SpeedLine/i, 'speed'],
    [/爆炸/i, 'explode'],
    [/子弹受击[23]?|受击/i, 'hit'],
    [/枪击|muzzle/i, 'muzzle'],
    [/火花/i, 'spark'],
    [/右刀/i, 'slashR'],
    [/左刀/i, 'slashL'],
    [/刀割|刀光/i, 'slashL'],
    [/警报/i, 'alarm'],
    [/全屏闪光|照相闪光|闪光/i, 'flash'],
    [/烟雾弹|烟雾|通用雾气|雾气|冷却塔/i, 'smoke'],
    [/受伤出血|血液|出血/i, 'blood'],
    [/战火|火星|火焰/i, 'ember'],
    [/电子流|红电子|半红/i, 'bolt'],
    [/通讯/i, 'comm'],
    [/玻璃/i, 'glass'],
    [/崩塌|落石/i, 'rubble'],
    [/大雨|暴雨|小雨/i, 'rain'],
    [/花瓣/i, 'petal'],
    [/蝴蝶/i, 'butterfly'],
    [/泡泡/i, 'bubble'],
    [/夜视仪/i, 'nightvis'],
    [/马赛克/i, 'mosaic'],
    [/坍塌风暴|风暴|黑屏坍塌/i, 'storm'],
    [/白色光束|光束/i, 'beam'],
    [/二级平层|卢米/i, 'cyber'],
    [/屏幕/i, 'screen'],
    [/监牢/i, 'cage'],
    [/黑雾/i, 'fogdark'],
    [/眨眼|闭眼|睁眼|醒来/i, 'eye'],
  ];

  /** 爆发型默认存活 ms；循环型返回 0（直到 stop） */
  const ONESHOT_MS = {
    explode: 1000,
    hit: 520,
    muzzle: 360,
    spark: 750,
    slashL: 480,
    slashR: 480,
    flash: 420,
    blood: 900,
    glass: 900,
    rubble: 1200,
    mosaic: 700,
    eye: 550,
  };

  function kindOf(name) {
    const s = String(name || '');
    for (const [re, kind] of NAME_MAP) {
      if (re.test(s)) return kind;
    }
    return 'generic';
  }

  /* 渐变关键点线性插值（alphaOL：[[t,a],…]） */
  function randomFromSeed(seed) {
    let state = seed >>> 0;
    return () => {
      state = (state + 0x6d2b79f5) >>> 0;
      let bits = Math.imul(state ^ (state >>> 15), state | 1);
      bits ^= bits + Math.imul(bits ^ (bits >>> 7), bits | 61);
      return ((bits ^ (bits >>> 14)) >>> 0) / 4294967296;
    };
  }

  function _interp(pts, t) {
    if (t <= pts[0][0]) return pts[0][1];
    for (let i = 1; i < pts.length; i++) {
      if (t <= pts[i][0]) {
        const [t0, a0] = pts[i - 1];
        const [t1, a1] = pts[i];
        return t1 === t0 ? a1 : a0 + (a1 - a0) * ((t - t0) / (t1 - t0));
      }
    }
    return pts[pts.length - 1][1];
  }

  function gradientSample(points, time, fixed, fallback, channel = 1) {
    if (!points?.length) return fallback;
    for (let i = 1; i < points.length; i++) {
      if (time >= points[i][0]) continue;
      const a = points[i - 1], b = points[i];
      if (fixed || time <= a[0] || b[0] === a[0]) return a[channel];
      return a[channel] + (b[channel] - a[channel]) * (time - a[0]) / (b[0] - a[0]);
    }
    return points.at(-1)[channel];
  }

  function gradientColor(gradient, time, fallbackAlpha = 1) {
    const fixed = gradient?.mode === 1;
    return [1, 2, 3].map(channel => gradientSample(gradient?.keys, time, fixed, 1, channel))
      .concat(gradientSample(gradient?.alpha, time, fixed, fallbackAlpha));
  }

  function minMaxGradient(value, time, random) {
    if (value.m === 0) return value.c[1];
    if (value.m === 1 || value.m === 4) return gradientColor(value.max, value.m === 4 ? random : time);
    const [a, b] = value.m === 2 ? value.c
      : [gradientColor(value.min, time), gradientColor(value.max, time)];
    return a.map((x, i) => x + (b[i] - x) * random);
  }

  class StoryFX {
    constructor() {
      this.host = null;
      this.live = new Map();     // name → { el, kind, canvas, raf, timer }
      this.enabled = true;
      /* 真值引擎：data/fx/utage_fx.json（tools/build_fx_manifest.py 产物）。
       * 页面加载即取，命中清单的官方名走 bundle 真值渲染，未命中走 CSS 近似。 */
      this.manifest = null;
      this._imgs = new Map();    // 贴图名 → Image
      this._boosted = new Map(); // 其他遮罩精灵的亮度→alpha 转换缓存
      this._tinted = new Map();  // key=tex|rgb|frame → 着色缓存 canvas（P17：上限 64 张，超限逐出最旧）
      this._CACHE_CAP = { tinted: 64, boost: 32 };
      this._meshFiles = new Map();    // mesh JSON 文件 → 顶点/UV/索引（速度线真值几何）
      this._alphaOK = new Map(); // 贴图名 → 有无真 alpha（决定亮度→alpha 转换）
      this._pixels = new Map();
      /* D6 回退开关：true 时重力退回旧 `gravity×9.81×scaleChain×(h/1080)` 口径
       * （rec.gravitySrc 记 'legacy'）。默认 false = 世界单位语义；只用于回滚对照，
       * 正式播放不要打开。 */
      this.gravityLegacy = false;
      /* D18 HDR A/B 探针状态（默认 null = 关闭；setHdrProbe 打开，见 _hdrProbeSample） */
      this._hdrProbe = null;
      /* D21 性能降级开关（默认 false = 原分辨率光栅）：true 时 mesh 层（速度线）
       * 的离屏光栅缓冲按半分辨率（宽高各 ÷2，面积 1/4）渲染再 upscale 回原尺寸。
       * 速度线是全语料第一高频特效（668 行/305 本）且 `_utageMesh` 是唯一走
       * WebGL/CPU 逐三角光栅的层；高 DPR/低端机下由 probe_speedline_perf 判定
       * 是否开启（探针在 DPR>1.25 且 p95 超 16.7ms 时置 true）。
       * 2026-11-22（D21 残余）：降级阈值从探针常量提升为引擎可读门限，探针按
       * 同一组数判 60Hz 预算（p95≥16.7ms）与审查目标（p50≥8ms）→ 触发 meshHalfRes；
       * 自动降级未开（避免在无实测设备上抖动），阈值只用于门禁/人工开关判定。 */
      this.meshHalfRes = false;
      this.MESH_HALF_RES_BUDGET_MS = 16.7;   // 60Hz 单帧渲染预算（验收线）
      this.MESH_HALF_RES_TARGET_MS = 8;      // 审查目标（降级后 p95 目标）
      /* D19 浏览器 CPU 兜底（非真值）：单次 spawn 调用最多生成 512 颗粒子
       * （层的 maxParticles/particleCap 仍是第一道真值上限，本常量只防「一帧
       * 补几千颗」的合成/极端 dt 场景把主线程卡死）。真实 63 族的发射量都远低
       * 于该值（合成探针用 rate=99999 验证 clamp 生效，真实族 spawnClamped=0）。 */
      this.maxSpawnPerCall = 512;
      this.ready = this._loadManifest();
    }

    _loadManifest() {
      try {
        return fetch('data/fx/utage_fx.json')
          .then((r) => (r.ok ? r.json() : null))
          .then((j) => { this.manifest = j; if (j) this._preload(); })
          .catch(() => {});
      } catch (_) { /* file:// 下 fetch 不可用，走 CSS 近似 */ }
    }

    /* 页面加载即预载全部粒子贴图：play 首跑才开始拉图的话，
     * 特效头一秒是空的（E99018 探针实测 300ms 时 canvas 全黑）。 */
    _preload() {
      for (const name of Object.keys(this.manifest.textures || {})) this._img(name);
      for (const entries of [this.manifest.effects, this.manifest.backgroundEffects]) {
        for (const effect of Object.values(entries || {})) {
          for (const layer of effect.layers) if (layer.mesh) this._sourceMesh(layer.mesh);
        }
      }
    }

    _img(name) {
      let rec = this._imgs.get(name);
      if (rec) return rec.img.complete && rec.img.naturalWidth ? rec.img : null;
      const src = this.manifest && this.manifest.textures[name];
      if (!src) return null;
      const img = new Image();
      img.src = src;
      this._imgs.set(name, { img });
      return null;
    }

    /* 宿主必须是 **Sprite 图层容器**（`UTAGE.world()` → `#stage-world`），不是 `#stage`：
     * 粒子属于图形层，ZoomCamera（官方打 SpriteCamera）推镜头时要跟着一起缩放，
     * 挂在 #stage 上就不动了；反过来 UI 也不能被粒子盖住。 */
    attach(host) {
      this.host = host && host.nodeType
        ? host
        : (globalThis.UTAGE && globalThis.UTAGE.world) ? globalThis.UTAGE.world() : document.getElementById('stage');
      return this.host;
    }

    /** 播放一个官方粒子名。opts: { x, y, intensity, layer }
     * 键控（IL 2026-10-25，_analyze/il_avgplay_round/Utage_AdvGraphicGroup.il.txt）：
     * 官方按 **(层, 名)** 建对象（layer.GetObjeceCreateIfMissing），同名不同层
     * 是不同对象可并存（通讯家族挂物品左/中/右，语料 36 行）—— 旧实现按名合并
     * 只剩最后一个锚点。live 键 = 名@@层；按名 stop 会命中所有层（官方
     * FadeOutParticle 对每个 Group 逐一停）。 */
    play(name, opts = {}) {
      if (!this.enabled) return null;
      const pureName = String(name || 'fx');
      const key = opts.layer ? `${pureName}@@${opts.layer}` : pureName;
      opts._fxName = pureName;
      if (opts.backgroundPrefab) {
        const effect = this.manifest?.backgroundEffects?.[pureName];
        return effect ? this._playUtage(key, effect, opts) : null;
      }
      /* 真值引擎优先：清单命中且 _web.enabled ≠ false → bundle 真值渲染。
       * 贴图未就绪时层先不画（rAF 里逐层就逐层画），绝不退回 CSS 近似糊弄。
       * enabled=false = 真值已提取但未做目测校准（尺寸换算缺相机系数），
       * 继续 CSS 近似；校准一个在 build_fx_manifest.py 的 WEB_CALIBRATION 开一个。 */
      const def = this.manifest && this.manifest.effects && this.manifest.effects[pureName];
      if (def && (!def._web || def._web.enabled !== false)) return this._playUtage(key, def, opts);
      const stage = this.attach(opts.host) || this.host;
      if (!stage) return null;
      const kind = kindOf(name);
      // 同名先清，避免叠多层
      this.stop(key, { silent: true, exact: true });

      const el = document.createElement('div');
      el.className = `fx-particle fx-${kind}`;
      /* data-name 保持纯名（=官方对象名，探针/DOM 查询都按它找）；复合键单放 fxKey */
      el.dataset.name = pureName;
      el.dataset.fxKey = key;
      el.dataset.kind = kind;
      if (opts.x != null || opts.y != null) {
        el.style.setProperty('--fx-x', `${opts.x ?? 50}%`);
        el.style.setProperty('--fx-y', `${opts.y ?? 50}%`);
        el.classList.add('fx-at');
      }
      stage.append(el);

      const rec = { el, kind, name: pureName, key, layer: opts.layer, canvas: null, raf: 0, timer: 0 };
      this.live.set(key, rec);

      // 需要粒子云的类型挂一块 canvas
      if (['explode', 'hit', 'spark', 'blood', 'glass', 'rubble', 'muzzle'].includes(kind)) {
        this._mountCanvas(rec, opts);
      }

      const ms = ONESHOT_MS[kind];
      if (ms) {
        rec.timer = setTimeout(() => this._tear(rec), ms);
      }
      return rec;
    }

    /** 停一个官方粒子名。opts.fade：官方 ParticleOff Arg6 的淡出秒数
     * （E99024 row43 = 0.5）—— 淡出期间渲染继续、alpha 按剩余时间压到 0，
     * 到点摘元素；fade 缺省 = 立即移除（旧行为，剧本里没写 fade 的 ParticleOff）。
     * 名字可以命中多个层（官方 FadeOutParticle 逐 Group 停同名对象）；
     * 传 `名@@层` 复合键则只停那一层。stopType 见 AdvParticleStopType
     * {Default=0, Clear=1, StopEmitting=2}（对象级 Stop 的两条分支最终都走
     * ParentObject.FadeOut —— 淡出对全部 stopType 生效）。 */
    stop(name, { silent = false, fade = 0, stopType = '', exact = false } = {}) {
      const key = String(name || '');
      const recs = [];
      if (this.live.has(key)) recs.push(this.live.get(key));
      if (!exact) {
        for (const [k, r] of this.live) {
          if (k !== key && r.name === key) recs.push(r);
        }
      }
      if (!recs.length) return false;
      const fadeMs = (Number(fade) || 0) * 1000;
      for (const rec of recs) {
        if (fadeMs > 0 && rec.el && rec.el.isConnected) {
          clearTimeout(rec.timer);
          rec.stopping = true;
          rec.stopEmitting = /^(StopEmitting|2)$/i.test(String(stopType));
          rec.stopT = (performance.now() - rec.t0) / 1000;
          rec.fadeDur = fadeMs;
          rec.fadeEnd = performance.now() + fadeMs;
          if (rec.def) {
            if (!rec.raf) rec.raf = requestAnimationFrame(() => this._utageFrame(rec));
          } else {
            rec.el.style.transition = `opacity ${fadeMs}ms linear`;
            rec.el.style.opacity = '0';
          }
          rec.timer = setTimeout(() => this._tear(rec), fadeMs + 30);
        } else {
          this._tear(rec);
        }
      }
      return true;
    }

    stopAll() {
      for (const rec of this.live.values()) this._tear(rec);
      this.live.clear();
    }

    _tear(rec) {
      clearTimeout(rec.timer);
      if (rec.raf) cancelAnimationFrame(rec.raf);
      rec.raf = 0;
      if (rec.key && this.live.get(rec.key) === rec) this.live.delete(rec.key);
      try { rec.el.remove(); } catch (_) {}
    }

    _mountCanvas(rec, opts) {
      const cv = document.createElement('canvas');
      cv.className = 'fx-canvas';
      rec.el.append(cv);
      rec.canvas = cv;
      const dpr = Math.min(2, global.devicePixelRatio || 1);
      const w = rec.el.clientWidth || 640;
      const h = rec.el.clientHeight || 360;
      cv.width = Math.round(w * dpr);
      cv.height = Math.round(h * dpr);
      cv.style.width = '100%';
      cv.style.height = '100%';
      const ctx = cv.getContext('2d');
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      const cx = (opts.x != null ? opts.x / 100 : 0.5) * w;
      const cy = (opts.y != null ? opts.y / 100 : (rec.kind === 'muzzle' ? 0.48 : 0.52)) * h;
      this._runParticles(rec, ctx, w, h, cx, cy);
    }

    /** 轻量 2D 粒子：按 kind 发射不同粒子群 */
    _runParticles(rec, ctx, w, h, cx, cy) {
      const kind = rec.kind;
      const t0 = performance.now();
      const parts = [];
      const rand = (a, b) => a + Math.random() * (b - a);

      const emit = () => {
        if (kind === 'explode') {
          for (let i = 0; i < 36; i++) {
            const a = rand(0, Math.PI * 2);
            const sp = rand(3, 11);
            parts.push({
              x: cx, y: cy,
              vx: Math.cos(a) * sp, vy: Math.sin(a) * sp - rand(0, 2),
              life: 1, decay: rand(0.018, 0.035),
              r: rand(3, 10),
              col: ['#ffd27a', '#ff9a3c', '#ff5a28', '#ffe9b0', '#c44'][i % 5],
            });
          }
          // 冲击环由 CSS 画，这里只补碎屑
          for (let i = 0; i < 10; i++) {
            const a = rand(0, Math.PI * 2);
            parts.push({
              x: cx, y: cy,
              vx: Math.cos(a) * rand(6, 14), vy: Math.sin(a) * rand(4, 10) - 3,
              life: 1, decay: rand(0.012, 0.02),
              r: rand(2, 5), rect: true,
              col: ['#5a4a3a', '#3a3028', '#8a7060'][i % 3],
            });
          }
        } else if (kind === 'hit' || kind === 'muzzle') {
          const n = kind === 'muzzle' ? 18 : 24;
          for (let i = 0; i < n; i++) {
            const a = rand(-0.6, 0.6) + (kind === 'muzzle' ? -0.4 : 0);
            const sp = rand(4, 12);
            parts.push({
              x: cx, y: cy,
              vx: Math.cos(a) * sp * (kind === 'muzzle' ? 1 : Math.cos(i)),
              vy: Math.sin(a) * sp - (kind === 'hit' ? rand(0, 3) : 0),
              life: 1, decay: rand(0.03, 0.055),
              r: rand(1.5, 4),
              col: ['#fff6c8', '#ffd27a', '#ff8a3c', '#ffffff'][i % 4],
            });
          }
        } else if (kind === 'spark') {
          for (let i = 0; i < 28; i++) {
            const a = rand(0, Math.PI * 2);
            const sp = rand(2, 9);
            parts.push({
              x: cx, y: cy,
              vx: Math.cos(a) * sp, vy: Math.sin(a) * sp - 1,
              life: 1, decay: rand(0.02, 0.04),
              r: rand(1, 2.5),
              col: ['#fff', '#ffe08a', '#ffb040'][i % 3],
              streak: true,
            });
          }
        } else if (kind === 'blood') {
          for (let i = 0; i < 22; i++) {
            const a = rand(-Math.PI, 0) * 0.9 + rand(-0.4, 0.4);
            const sp = rand(3, 10);
            parts.push({
              x: cx, y: cy,
              vx: Math.cos(a) * sp, vy: Math.sin(a) * sp,
              life: 1, decay: rand(0.015, 0.03),
              r: rand(2, 6),
              col: ['#a01820', '#d02030', '#601018'][i % 3],
            });
          }
        } else if (kind === 'glass') {
          for (let i = 0; i < 26; i++) {
            const a = rand(0, Math.PI * 2);
            const sp = rand(2, 8);
            parts.push({
              x: cx + rand(-20, 20), y: cy + rand(-20, 20),
              vx: Math.cos(a) * sp, vy: Math.sin(a) * sp + 1,
              life: 1, decay: rand(0.012, 0.022),
              r: rand(3, 9), tri: true,
              col: 'rgba(200,230,255,.75)',
            });
          }
        } else if (kind === 'rubble') {
          for (let i = 0; i < 18; i++) {
            parts.push({
              x: rand(w * 0.2, w * 0.8), y: rand(-40, 0),
              vx: rand(-1, 1), vy: rand(3, 8),
              life: 1, decay: rand(0.008, 0.014),
              r: rand(4, 12), rect: true,
              col: ['#6a5a4a', '#4a4038', '#8a7a68'][i % 3],
            });
          }
        }
      };
      emit();

      const step = () => {
        const el = rec.el;
        if (!el.isConnected) return;
        ctx.clearRect(0, 0, w, h);
        for (const p of parts) {
          p.x += p.vx; p.y += p.vy;
          if (kind === 'explode' || kind === 'blood') p.vy += 0.12;
          if (kind === 'spark') p.vy += 0.05;
          p.life -= p.decay;
          if (p.life <= 0) continue;
          ctx.globalAlpha = Math.max(0, p.life);
          ctx.fillStyle = p.col;
          if (p.streak) {
            ctx.beginPath();
            ctx.moveTo(p.x, p.y);
            ctx.lineTo(p.x - p.vx * 2.2, p.y - p.vy * 2.2);
            ctx.strokeStyle = p.col;
            ctx.lineWidth = p.r;
            ctx.stroke();
          } else if (p.rect) {
            ctx.save();
            ctx.translate(p.x, p.y);
            ctx.rotate(p.life * 6);
            ctx.fillRect(-p.r, -p.r * 0.6, p.r * 2, p.r * 1.2);
            ctx.restore();
          } else if (p.tri) {
            ctx.beginPath();
            ctx.moveTo(p.x, p.y - p.r);
            ctx.lineTo(p.x + p.r, p.y + p.r * 0.6);
            ctx.lineTo(p.x - p.r * 0.7, p.y + p.r);
            ctx.closePath();
            ctx.fill();
          } else {
            ctx.beginPath();
            ctx.arc(p.x, p.y, p.r * Math.max(0.3, p.life), 0, Math.PI * 2);
            ctx.fill();
          }
        }
        ctx.globalAlpha = 1;
        if (performance.now() - t0 < (ONESHOT_MS[kind] || 800) + 50) {
          rec.raf = requestAnimationFrame(step);
        }
      };
      rec.raf = requestAnimationFrame(step);
    }

    /* =========================================================
     * 真值引擎（data/fx/utage_fx.json）
     * 层类型由数据决定：
     *   loop + 材质 panner → UV 滚动覆盖层（速度线：单 quad 平铺 10×、每秒滚 5 格）
     *   speed=0 + count≤1  → 翻书/单帧精灵（爆炸的火球/闪光/烟）
     *   count>1 或 rate>0  → 径向爆点（火星/碎石/拖尾）
     * 混合模式来自清单（贴图不透明→add，有 alpha→普通），尺寸用 _web.sizeH 校准段。
     * ========================================================= */
    _playUtage(key, def, opts) {
      this.stop(key, { silent: true, exact: true });
      const stage = opts.backgroundPrefab ? opts.host : (this.attach(opts.host) || this.host);
      if (!stage) return null;
      const el = document.createElement('div');
      el.className = 'fx-particle fx-utage';
      el.dataset.name = (opts._fxName || key);
      el.dataset.fxKey = key;
      stage.append(el);
      const cv = document.createElement('canvas');
      cv.className = 'fx-canvas';
      el.append(cv);
      const dpr = Math.min(2, global.devicePixelRatio || 1);
      const w = el.clientWidth || 640;
      const h = el.clientHeight || 360;
      cv.width = Math.round(w * dpr);
      cv.height = Math.round(h * dpr);
      const ctx = cv.getContext('2d');
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

      const web = def._web || {};
      // Sub-emitters receive particles from their parents and do not spawn independently.
      const subTargets = new Set();
      for (const L of def.layers) {
        for (const s of L.subEmitters || []) subTargets.add(s.id || s.node);
      }
      let stagePlanes = null;
      if (web.stageBlend) {
        // Keep the tween/lifecycle handle while compositing each ordered pass in the stage.
        el.style.display = 'contents';
        stagePlanes = { canvases: [], layers: new Map(), trails: new Map() };
        const capturedOrder = Array.isArray(web.stageDrawOrder) ? web.stageDrawOrder : null;
        if (capturedOrder) {
          // Capture-backed equal-order draws can alternate alpha and additive blends.
          const ranks = new Map(capturedOrder.map((id, rank) => [id, rank]));
          stagePlanes.drawLayers = def.layers
            .filter(L => L.goActive !== false && (L.emission !== false
              || ranks.has(L.id) || subTargets.has(this._layerKey(L)) || L.subEmitters?.length))
            .sort((a, b) => (a.renderer?.order || 0) - (b.renderer?.order || 0)
              || (ranks.get(a.id) ?? ranks.size) - (ranks.get(b.id) ?? ranks.size));
        }
        let plane;
        const modeOfMat = (mat) => {
          const blend = mat?.raw?.blend;
          return blend?.destBlend === 1 && (blend.srcBlend === 1 || blend.srcBlend === 5) ? 'add' : 'alpha';
        };
        const items = [];
        for (const L of stagePlanes.drawLayers || def.layers) {
          if (L.goActive === false || (L.renderer && L.renderer.enabled === false)) continue;
          const order = L.renderer?.order || 0;
          if (L.trails?.material?.raw) items.push({ L, isTrail: true, order, mode: modeOfMat(L.trails.material) });
          if (L.renderer?.mode !== 5) items.push({ L, isTrail: false, order, mode: modeOfMat(L.material) });
        }
        if (!capturedOrder) {
          items.sort((a, b) => a.order - b.order
            || (a.mode === b.mode ? 0 : a.mode === 'alpha' ? -1 : 1));
        }
        for (const it of items) {
          if (plane?.mode !== it.mode) {
            const canvas = plane ? cv.cloneNode(false) : cv;
            if (plane) el.append(canvas);
            canvas.style.cssText = 'z-index:inherit;transform:inherit;transform-origin:inherit;opacity:inherit';
            if (it.mode === 'add') {
              canvas.style.mixBlendMode = global.CSS?.supports?.('mix-blend-mode', 'plus-lighter')
                ? 'plus-lighter' : 'screen';
            }
            const context = canvas.getContext('2d');
            context.setTransform(dpr, 0, 0, dpr, 0, 0);
            plane = { canvas, context, mode: it.mode };
            stagePlanes.canvases.push(plane);
          }
          (it.isTrail ? stagePlanes.trails : stagePlanes.layers).set(it.L, plane);
        }
      }
      /* mesh 层（速度线）的三角面硬边软化：官方光柱是软边，逐三角形平色会显出
       * 直边；按画布高比例给 canvas 加高斯模糊（web.mesh.blur，估 0.008）。 */
      const loop = def.layers.some((L) => L.loop);
      const total = web.total ||
        Math.max(...def.layers.map((L) => (L.delay || 0) + Math.max(...(L.life || [1])))) + 0.15;
      const rec = {
        el, kind: 'utage', name: (opts._fxName || key), key, layer: opts.layer,
        canvas: cv, stagePlanes, raf: 0, timer: 0, _subTargets: subTargets,
        def, web, t0: performance.now(), w, h, total, loop,
        /* 爆点层在首帧展开成实例，之后逐帧推进 */
        parts: new Map(),
        /* D6 重力换算法分支记录（层名 → 'world'|'calibrated'|'legacy'）与
         * 该层实际重力加速度 px/s²；供探针断言与回退定位。 */
        gravitySrc: Object.create(null),
        gravityPx: Object.create(null),
        /* D6 残余单位链记录（2026-11-22，探针用）：层 → { route, unit, chanUnit,
         * chanScale }。unit 是几何/旧通道基准，chanUnit 是速度/forceOL/noise/
         * trails/rotBySpeed 的**真值单位**（prefab2D=设计 px h/720、designPx=h/720、
         * worldUnits=h/10、sizeH 回退=旧 1/1080）。 */
        unitTrace: Object.create(null),
        /* D8 记录：层 → noise 采样坐标换算系数（px→世界单位）。真值 =
         * 设计 px 路由 720/(h×pixelsToUnits)、worldUnits 路由 10/h。 */
        noiseWorld: Object.create(null),
        /* D19 记录：旧「固定 8 颗」一次性分支的命中次数（D16 真值路由后应为 0）与
         * spawn 兜底 clamp 次数。 */
        legacyOneShotHits: 0,
        spawnClamped: 0,
        /* 剧本 Particle Arg3 挂点（applyParticle 传 opts.anchor 或 opts.x/y，0~100）：
         * 通讯家族锚到消息窗口物品区，别糊在全屏正中 */
        commandScale: Number.isFinite(parseFloat(opts.scale)) ? parseFloat(opts.scale) : 1,
        anchor: (() => {
          /* `_web.anchor`（0~1 屏幕比例）优先：通讯族的官方挂点是「层 canvas 原点」，
           * 不是消息窗口物品区（官方层表 Y=300 → canvas 中心在舞台中心上方 300
           * 设计 px ⇒ 8.33% 自顶，见 docs/通讯开始-官方实现取证.md §5）。
           * 旧口径按「Y 自底向上」算成 58.3%，会让整个特效落在中屏。 */
          if (web.anchor && Number.isFinite(Number(web.anchor.x)) && Number.isFinite(Number(web.anchor.y))) {
            return { x: Number(web.anchor.x), y: Number(web.anchor.y) };
          }
          const a = opts.anchor
            || (opts.x != null || opts.y != null
              ? { x: opts.x != null ? opts.x : 50, y: opts.y != null ? opts.y : 50 }
              : null);
          return a ? { x: a.x / 100, y: a.y / 100 } : null;
        })(),
      };
      /* `_web.domComposite`：跨 DOM 层的合成算子。通讯/全息的 HDR 光要「加」到舞台
       * 上（官方粒子直接画进相机缓冲），普通 source-over 会把舞台盖掉；CSS
       * mix-blend-mode: plus-lighter 才是加光语义（Chrome 111+，不支持时退回 screen）。 */
      if (typeof web.domComposite === 'string' && web.domComposite) {
        const plus = web.domComposite === 'plus-lighter';
        el.style.mixBlendMode = plus && !(global.CSS?.supports?.('mix-blend-mode', 'plus-lighter'))
          ? 'screen' : web.domComposite;
      }
      this.live.set(key, rec);
      if (!loop) {
        rec.timer = setTimeout(() => this._tear(rec), total * 1000);
      }
      rec.raf = requestAnimationFrame(() => this._utageFrame(rec));
      return rec;
    }

    _utageFrame(rec) {
      rec.raf = 0;
      if (!rec.el.isConnected) return;
      /* 淡出中（官方 ParticleOff fade）：按剩余时间压 alpha，归零即摘 */
      if (rec.fadeEnd != null) {
        const left = rec.fadeEnd - performance.now();
        if (left <= 0) { this._tear(rec); return; }
        rec.fadeK = Math.max(0, left / rec.fadeDur);
      }
      let ctx = rec.canvas.getContext('2d');
      const w = rec.w, h = rec.h;
      const t = (performance.now() - rec.t0) / 1000;
      const stagePlanes = rec.stagePlanes;
      if (stagePlanes) {
        for (const { context } of stagePlanes.canvases) context.clearRect(0, 0, w, h);
      } else ctx.clearRect(0, 0, w, h);
      const skip = rec.web && rec.web.skip;
      const hasRaw=rec.def.layers.some(L=>L.material?.raw) && !rec.web.mesh;
      if(hasRaw && global.FXMaterial){
        const useDXBC=global.FXDXBC?.registry?.programs;
        const material=useDXBC
          ? this._compiledMaterials || (this._compiledMaterials=new FXDXBC(name=>this._img(name),path=>this._sourceMesh(path)))
          : this._legacyMaterials || (this._legacyMaterials=new FXMaterial(name=>this._img(name)));
        this._rawMaterials=material;
        /* 逐特效渲染档（FXDXBC 的 scene 覆写）：
         *  - `_web.worldOrtho`：相机换成官方 AVGCamera（正交 size=5、pixelsToUnits=72、
         *    HDR）——bundle a14052c0312b41f76ce453e1dbaa8155 实测 m_HDR=true、
         *    orthographic size=5、cullingMask=32(layer5)。原 scene.json 那台 3.6
         *    的 FX 测试相机是误提取。
         *  - `_web.hdrSum`：官方 HDR 相机是加色直接累加到 RGBA16F，输出端只做
         *    linear→sRGB（resolveMode 1/2），**没有**按累计 alpha 取平均的旧 hack。
         *  - `_web.colorLinear`：粒子顶点色 startColor/ColorOverLifetime 是 sRGB
         *    编辑值，进顶点流前转 linear。
         *  - `_web.exposure`：合成端单参数亮度标定（找不到官方后处理配置时用）。 */
        if (material.scene) {
          const w = rec.web || {};
          const ortho = Number(w.worldOrtho);
          material.scene.camera = (Number.isFinite(ortho) && ortho > 0)
            ? { orthoSize: ortho, pixelsToUnits: 720 / (2 * ortho), hdr: !!w.hdrSum || w.hdr === true }
            : null;
          /* D18b（2026-11-21）：resolveMode 支持可读名 `'ldr-saturate'`（=4）。
           * 4 = 官方 LDR RT 饱和模型：HDR 在 RGBA16F 里累加后，写回显示端时
           * 逐像素 clamp 到 [0,1]（线性空间）→ 8bit 线性量化 → sRGB 输出
           * （官方 AVG 相机 m_HDR=1 渲染进 m_ColorFormat=8 / m_SRGB=0 的 LDR RT，
           * 显示端无 tonemap/exposure，见 _analyze/audit_20261120/
           * D18-tonemap-evidence.md §6）。缺省 0 = 旧口径，其它数值语义不变。 */
          const rm = w.resolveMode === 'ldr-saturate'
            ? 4 : (Number.isFinite(Number(w.resolveMode)) ? Number(w.resolveMode) : 0);
          material.scene.resolveMode = rm;
          material.scene.exposure = Number.isFinite(Number(w.exposure)) ? Number(w.exposure) : 1;
          material.scene.vertexColorLinear = !!w.colorLinear;
          material.scene.unityStreams = !!w.unityStreams;
          material.scene.uv2z = Number.isFinite(Number(w.uv2z)) ? Number(w.uv2z) : 0;
          material.scene.uv2w = Number.isFinite(Number(w.uv2w)) ? Number(w.uv2w) : 0;
          /* 通讯/全息族（2026-11-20 修复）：这三项让 HDR 光效按官方「HDR 相机 →
           * tonemap → 直接加光」的语义出图，见 docs/通讯开始-还原对照与修复方案.md：
           *  - `hdr`：强制 RGBA16F 目标（lizi_line 的 rgb 上限≈(369,510,633)，
           *    LDR 缓冲逐次混合就被钳到 1，数据线会消失/失真）；
           *  - `tonemap`：resolve 端 Reinhard，避免 HDR 直接钳成死白；
           *  - `compositeMode`：canvas 内部合成算子（'lighter'）+ 同名的
           *    `domComposite`（'plus-lighter'）让 fx-canvas 在 DOM 层对舞台加光。 */
          /* D18b：官方 LDR 饱和模型必须先在 RGBA16F 里累加（否则 >1 能量在 8bit
           * 缓冲里逐次混合就被钳死），`resolveMode:4` 隐含强制 HDR 目标。 */
          material.scene.hdr = !!w.hdr || rm === 4;
          material.scene.stageBlend = !!w.stageBlend;
          material.scene.addPedestal = Number.isFinite(Number(w.addPedestal)) ? Number(w.addPedestal) : 0;
          material.scene.sfxScale = Number.isFinite(Number(w.sfxScale)) ? Number(w.sfxScale) : 1;
          material.scene.tonemap = Number(w.tonemap) || 0;
          material.scene.compositeMode = typeof w.compositeMode === 'string' ? w.compositeMode : '';
        }
        rec.rawMaterialFrame=material.begin(rec);
      }else rec.rawMaterialFrame=false;
      const layers = stagePlanes?.drawLayers || (rec.web.prefab2D || hasRaw || stagePlanes
        ? [...rec.def.layers].sort((a, b) => (a.renderer?.order || 0) - (b.renderer?.order || 0))
        : rec.def.layers);
      rec._frameCtx = ctx;
      rec._rawPlane = null;
      for (const L of layers) {
        if (skip?.includes(L.node) || L.goActive === false) continue;
        const nextPlane = stagePlanes?.layers.get(L) || stagePlanes?.trails.get(L);
        const layerCtx = nextPlane ? nextPlane.context : ctx;
        /* renderer.m_Enabled=false：官方不渲染这层（电子流 node1 的 ParticlesLit
         * 层就是关掉的）。旧清单没有这个字段，会把关掉的层画出来。
         * D16 第四批（2026-11-21 W10）：renderer.m_Enabled 只关**绘制**，ParticleSystem
         * 本身仍在跑 —— 它的 SubModule birth/death 事件仍要驱动目标层。蓝蝴蝶全屏的
         * 2_Hudie (1)/(2) 是两个「子发射器总闸」（hudie(2..9)/glow(1) 全挂在它们下面），
         * 只关绘制不跑发射会让 8 层蝴蝶全灭。⇒ 有 subEmitters 的关闭层走 emitOnly 通道
         * （发射/寿命/事件照跑，跳过全部绘制）。 */
        if (L.renderer && L.renderer.enabled === false) {
          if ((L.subEmitters || []).length) {
            const imgS = this._img(L.tex);
            if (imgS) this._utageEmitter(rec, layerCtx, L, imgS, t, w, h, true);
          }
          continue;
        }
        const img = this._img(L.tex);
        if (!img) continue; // 贴图未就绪的层先不画
        if (rec.rawMaterialFrame && !L.material?.raw && !L.trails?.material?.raw) this._flushRawPlane(rec, ctx);
        if (rec.web.mesh && L.loop && L.material) this._utageMesh(rec, layerCtx, L, img, t, w, h);
        else if (this._isEmitter(L, rec)) this._utageEmitter(rec, layerCtx, L, img, t, w, h);
        else this._utageSprite(rec, layerCtx, L, img, t, w, h);
      }
      /* D18b（2026-11-21）：参考帧捕获必须在 resolve/flush **之前** —— 16F 合成
       * 缓冲在 flush 末尾会被清空。仅探针 captureHdr 时执行，正常路径零开销。 */
      if (rec.rawMaterialFrame && this._hdrProbe && this._hdrProbe.name === rec.name)
        this._hdrProbeCaptureHdr(rec);
      if (rec.rawMaterialFrame) this._flushRawPlane(rec, ctx);
      this._utageBloom(rec, ctx, w, h);
      /* D18（2026-11-20）：HDR A/B 采样钩子。只有探针显式 setHdrProbe 时才执行，
       * 正常播放路径 `_hdrProbe` 恒为 null —— 不改变任何渲染语义/时序。 */
      if (this._hdrProbe && this._hdrProbe.name === rec.name) this._hdrProbeSample(rec);
      if (rec.loop || t<rec.total || rec.fadeEnd!=null) rec.raf=requestAnimationFrame(()=>this._utageFrame(rec));
    }

    /* =====================================================================
     * D18 / D18b：实例级 HDR 探针钩子（2026-11-20，2026-11-21 扩展；探针专用）
     *
     * 背景：通讯 2 + 电子流 5 走 RGBA16F，其余族原本在 8bit 缓冲里把 >1 的线性能量
     * 逐通道钳白。D18b 按官方 LDR RT 饱和模型（_analyze/audit_20261120/
     * D18-tonemap-evidence.md §6）给 HDR 设计值族开 resolveMode 4：16F 累加 →
     * 写回时 clamp[0,1] + 8bit 线性量化 + sRGB。
     *
     * `setHdrProbe(名字)`：只对该名字的 rec 在**每帧渲染结束后**采样特效合成结果。
     * 非透明像素（alpha≥16）里 maxChannel≥250 的占比 = 钳白比例，
     * 另记黑底合成后的白像素数和非透明像素数／平均通道。`hdrProbe.samples` 供探针读取。
     * 采样步长 stride 可调（软件 WebGL 下控制 getImageData 开销）。
     *
     * `opts.captureHdr: [帧序号...]`（D18b）：在指定帧的 resolve **之前**把 RGBA16F
     * 合成缓冲整帧 readPixels 后按 `hdrCapStride` 抽样，flush 后再读同一帧的
     * resolve 输出（WebGL canvas RGBA8）。探针可在页内用 JS 独立重算官方模型
     * （clamp→8bit 线性量化→sRGB）并与 GPU 结果逐像素/白像素比例对账。
     * 默认不捕获 ⇒ 不读 16F 缓冲、不改变任何渲染语义。
     * ===================================================================== */
    setHdrProbe(name, opts = {}) {
      const cap = opts.captureHdr;
      const captureAt = Array.isArray(cap) ? cap.map(Number).filter((n, i, a) =>
        Number.isFinite(n) && n >= 0 && a.indexOf(n) === i) : [];
      this._hdrProbe = name ? {
        name: String(name),
        stride: Math.max(1, Math.round(Number(opts.stride) || 2)),
        visibleAlpha: Number.isFinite(Number(opts.visibleAlpha)) ? Number(opts.visibleAlpha) : 16,
        whiteLevel: Number.isFinite(Number(opts.whiteLevel)) ? Number(opts.whiteLevel) : 250,
        captureAt,
        hdrCapStride: Math.max(1, Math.round(Number(opts.hdrCapStride) || 8)),
        captures: [],
        samples: [],
      } : null;
      return !!this._hdrProbe;
    }
    clearHdrProbe() { this._hdrProbe = null; }
    /* 16F 合成缓冲整帧 readPixels → 按 hdrCapStride 抽样；flush 前的参考快照。 */
    _hdrProbeCaptureHdr(rec) {
      const p = this._hdrProbe, m = this._rawMaterials;
      const gl = m && m.gl, fr = m && m.frame;
      if (!p || !gl || !fr || !fr.colorFbo) return;
      const want = p.captureAt;
      if (!want.length || p.captures.length >= want.length) return;
      const frameNo = p.samples.length;   // 本帧 = 第 frameNo 次采样（resolve 前的计数）
      if (frameNo < want[p.captures.length]) return;
      const w = fr.width, h = fr.height, s = p.hdrCapStride;
      let buf;
      try {
        buf = new Float32Array(w * h * 4);
        gl.bindFramebuffer(gl.FRAMEBUFFER, fr.colorFbo);
        gl.readPixels(0, 0, w, h, gl.RGBA, gl.FLOAT, buf);
      } catch (e) {
        gl.bindFramebuffer(gl.FRAMEBUFFER, null);
        return;
      }
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      const cw = Math.floor(w / s), chh = Math.floor(h / s), np = cw * chh;
      const out = new Float32Array(np * 4);
      for (let y = 0; y < chh; y++) {
        for (let x = 0; x < cw; x++) {
          const si = ((y * s) * w + x * s) * 4, di = (y * cw + x) * 4;
          out[di] = buf[si]; out[di + 1] = buf[si + 1];
          out[di + 2] = buf[si + 2]; out[di + 3] = buf[si + 3];
        }
      }
      p.captures.push({
        t: +(((typeof performance !== 'undefined' ? performance.now() : Date.now()) - rec.t0) / 1000).toFixed(3),
        w, h, stride: s, cw, ch: chh, hdr: out, gl: null,
        /* 本帧 resolve 前实际画了几笔：0 = flush 提前返回（画布保留上一帧内容），
         * 这时 resolve 输出/2D canvas 读数不可用于对账。 */
        draws: m.draws,
      });
      p._capCanvas = rec._rawPlane?.context.canvas || rec._frameCtx?.canvas || rec.canvas;
    }
    _hdrProbeSample(rec) {
      const p = this._hdrProbe;
      const cv = rec.canvas;
      if (!cv || !cv.width || !cv.height || typeof cv.getContext !== 'function') return;
      const planes = rec.stagePlanes?.canvases;
      let sampleCtx = cv.getContext('2d');
      if (planes?.length > 1) {
        const ctx = p.compositeCtx ||= document.createElement('canvas').getContext('2d', { willReadFrequently: true });
        if (ctx.canvas.width !== cv.width) ctx.canvas.width = cv.width;
        if (ctx.canvas.height !== cv.height) ctx.canvas.height = cv.height;
        ctx.clearRect(0, 0, cv.width, cv.height);
        for (const { canvas } of planes) {
          const blend = canvas.style.mixBlendMode;
          ctx.globalCompositeOperation = blend === 'plus-lighter' ? 'lighter' : blend === 'screen' ? 'screen' : 'source-over';
          ctx.drawImage(canvas, 0, 0);
        }
        sampleCtx = ctx;
      }
      const d = sampleCtx.getImageData(0, 0, cv.width, cv.height).data;
      let n = 0, white = 0, blackBackdropWhite = 0, whiteOpaque = 0, sum = 0, lit = 0;
      const stride = p.stride;
      for (let i = 0; i < d.length; i += 4 * stride) {
        const alpha = d[i + 3];
        if (alpha < p.visibleAlpha) continue;
        lit++;
        n++;
        const m = d[i] > d[i + 1] ? (d[i] > d[i + 2] ? d[i] : d[i + 2]) : (d[i + 1] > d[i + 2] ? d[i + 1] : d[i + 2]);
        sum += m;
        /* getImageData 返回直通道 RGB。乘回 alpha 得到合成至黑底时的亮度。
         * 加色层的 RGB 可能接近 255，实际贡献取决于 alpha。 */
        if (Math.round(m * alpha / 255) >= p.whiteLevel) blackBackdropWhite++;
        if (m >= p.whiteLevel) {
          white++;
          /* D16 第四批收口：区分「不透明白」与「低 alpha 白色高光」。泡泡的大尺寸
           * 皂泡高光是纹理白色 × 低 alpha（实测白像素均值 alpha≈50~56、α≥128 只占
           * 整画布 0.5~0.66%），与「整屏白爆」不是一回事；hdr_ab ④ 用该字段给
           * 真值高光基线族一个独立的实心白上限。 */
          if (d[i + 3] >= 128) whiteOpaque++;
        }
      }
      /* D18b：同一帧的 resolve 输出（WebGL canvas RGBA8）按同一抽样网格补读，
       * 供「16F 累加 + clamp」参考模型逐像素对账。 */
      const captureCanvas = p._capCanvas;
      if (captureCanvas) {
        p._capCanvas = null;
        const cap = p.captures[p.captures.length - 1], m = this._rawMaterials;
        if (cap && m && m.gl && cap.draws) {   // 本帧没画 ⇒ resolve 输出是残留，跳过
          const gl = m.gl, w = cap.w, h = cap.h, s = cap.stride;
          try {
            const raw = new Uint8Array(w * h * 4);
            gl.bindFramebuffer(gl.FRAMEBUFFER, null);
            gl.readPixels(0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, raw);
            const out = new Uint8Array(cap.cw * cap.ch * 4);
            for (let y = 0; y < cap.ch; y++) {
              for (let x = 0; x < cap.cw; x++) {
                const si = ((y * s) * w + x * s) * 4, di = (y * cap.cw + x) * 4;
                out[di] = raw[si]; out[di + 1] = raw[si + 1];
                out[di + 2] = raw[si + 2]; out[di + 3] = raw[si + 3];
              }
            }
            cap.gl = out;
            /* 按同一抽样网格存档本次 resolve 写入的 2D 平面。
             * ⚠ y 轴翻转：WebGL readPixels 原点在左下、2D getImageData 在左上。 */
            if (captureCanvas.width === w && captureCanvas.height === h) {
              const target = captureCanvas === sampleCtx.canvas
                ? d : captureCanvas.getContext('2d').getImageData(0, 0, w, h).data;
              const out2 = new Uint8Array(cap.cw * cap.ch * 4);
              for (let y = 0; y < cap.ch; y++) {
                for (let x = 0; x < cap.cw; x++) {
                  const si = ((h - 1 - y * s) * w + x * s) * 4, di = (y * cap.cw + x) * 4;
                  out2[di] = target[si]; out2[di + 1] = target[si + 1];
                  out2[di + 2] = target[si + 2]; out2[di + 3] = target[si + 3];
                }
              }
              cap.cv2 = out2;
            }
          } catch (_) { /* Keep a successful WebGL read when Canvas2D readback fails. */ }
        }
      }
      p.samples.push({
        t: +(((typeof performance !== 'undefined' ? performance.now() : Date.now()) - rec.t0) / 1000).toFixed(3),
        n, white, blackBackdropWhite, whiteOpaque,
        ratio: n ? white / n : null,
        mean: n ? sum / n : null,
      });
      /* 采样有上限：避免循环剧/长演出时无限攒数据（每帧 getImageData 本来就慢）。 */
      if (p.samples.length > 600) p.samples.splice(0, p.samples.length - 600);
    }

    /* `_web.bloom`：官方合成端的柔辉光近似（本仓没有 URP 后处理链）。
     * 证据：官方 A16009 的蓝场在画面 31%~74% 高度仍有 (5,25,42)/(2,17,31)，
     * 而 HDR 加色光幕本身只压在上半场——单帧反解必须再加一层大半径 bloom
     * 才能同时满足上下两段亮度；官方「竖线下半段有柔和辉光」也是同一现象。
     * 做法：画布缩到 1/scale → ctx.filter 高斯模糊 → 放大回屏 → 'lighter'
     * 叠回（纯近似，参数按官方实拍标定，不是管线真值）。 */
    _utageBloom(rec, ctx, w, h) {
      const b = rec.web && rec.web.bloom;
      if (!b) return;
      const scale = Math.max(2, Number(b.scale) || 8);
      const strength = Number.isFinite(Number(b.strength)) ? Number(b.strength) : 1.2;
      const blur = Number.isFinite(Number(b.blur)) ? Number(b.blur) : 10;
      if (strength <= 0) return;
      const cw = rec.canvas.width, ch = rec.canvas.height;
      const bw = Math.max(2, Math.round(cw / scale)), bh = Math.max(2, Math.round(ch / scale));
      let cv = rec._bloomCv;
      if (!cv) cv = rec._bloomCv = document.createElement('canvas');
      if (cv.width !== bw || cv.height !== bh) { cv.width = bw; cv.height = bh; }
      const bc = cv.getContext('2d');
      bc.clearRect(0, 0, bw, bh);
      try { bc.filter = `blur(${blur}px)`; } catch (_) { /* 老浏览器没有 filter */ }
      bc.drawImage(rec.canvas, 0, 0, bw, bh);
      bc.filter = 'none';
      ctx.save();
      ctx.globalCompositeOperation = 'lighter';
      ctx.globalAlpha = Math.min(1, strength);
      ctx.drawImage(cv, 0, 0, w, h);
      ctx.restore();
    }

    /* `_web.layerUnits`（D16 第二批，2026-11-21）：同一特效内 `ParticleSystem.scalingMode`
     * 混合时的**逐层变换单位覆盖**。bundle 取证：scalingMode=0(Hierarchy) 的层 1 prefab
     * 单位 = 1 设计 px（h/720，与 prefab2D/designPx 同口径）；scalingMode=1(Local) 的层
     * 1 单位 = 舞台高/10（worldUnits，与电子流/二级平层同口径）。族级 `_web.worldUnits/
     * prefab2D/designPx` 只能表达单一模式，混合族（火星飘落 的 lizi）用本表逐层覆盖。
     * renderer.mode=4（Mesh 粒子）的层不写覆盖：startSize 不是其可见尺寸。
     *
     * schema：`_web.layerUnits = { "<官方层名>": "world" | "design" }`
     *   · 与 `_web.sizeH` 同键口径：官方层名 `L.node`，同名层共享同一值；
     *   · 读取顺序：layerUnits[node] → 族模式（worldUnits/prefab2D/designPx）→
     *     兜底 `_web.sizeH` 屏高目测（本批后目标族已无 sizeH）；
     *   · 'world' = scalingMode=1：quad=startSize×|chain|×h/10，位置=prefab
     *     position×h/720；'design' = scalingMode=0：quad=startSize×|chain|×h/720，
     *     位置同上（见 tools/build_fx_manifest.py 的 D16 取证注释）。
     * 由 builder 按 bundle 真值（每层 scalingMode）自动写，勿手改。
     * ===================================================================== */
    _layerUnits(rec, L) {
      const map = rec && rec.web && rec.web.layerUnits;
      if (!map || !L) return null;
      const v = map[L.node];
      return v === 'world' || v === 'design' ? v : null;
    }
    /* D16 第四批（2026-11-21 W10）：节点**自身** localScale —— scalingMode=1(Local)
     * 的尺寸口径真值。Unity 的 ParticleSystemScalingMode.Local 只按粒子系统节点自身
     * 的 localScale 缩放粒子的尺寸/发射体积，父级链不参与；AVG 2D prefab 的链里常混
     * 着画布归一（`2_Hudie` 节点 scale=100、链 100），旧 world 分支按 chain 乘会把
     * 蓝蝴蝶/卢米 star 放大 100 倍（1u→9500px）。
     * manifest 层字段 `nodeScale`（builder 从 bundle 的 m_LocalScale 导出，x/y 取绝对值）；
     * 缺字段（旧清单/非本批重建族）回退 `scaleChain`，行为不变。
     * 与 `_worldUnitK` 的 h/10 口径一致：quad = startSize × nodeScale × h/10。 */
    _nodeScale(L) {
      const s = L && L.nodeScale;
      if (Array.isArray(s) && s.length >= 2 && Number.isFinite(Number(s[0]))
          && Number.isFinite(Number(s[1]))) {
        return [Math.abs(Number(s[0])), Math.abs(Number(s[1]))];
      }
      const c = (L && L.scaleChain) || [1, 1];
      return [Math.abs(Number(c[0]) || 1), Math.abs(Number(c[1]) || 1)];
    }
    _isEmitter(L,rec) {
      const web=rec?.web;
      if(web?.prefab2D)return true;
      if(L.mesh && rec?.rawMaterialFrame)return true;
      if(web?.spriteNodes?.includes(L.node))return false;
      if(rec?._subTargets?.has(this._layerKey(L)))return true;
      if(L.prewarm || L.gravityCurve)return true;
      if(L.maxParticles>0 && L.maxParticles<=2)return false;
      return (L.rate?.[0] || 0)>0 || !!L.rateCurve || (L.count || 0)>1;
    }

    /* 旧「设计像素 → 屏幕像素」系数（×屏高）：1/1080 与官方设计 720 口径差 1.5×。
     * 2026-11-22（D6 残余收口）复核：D16 批 1~4 把 63 族 emitter 层全部切到
     * prefab2D/designPx/worldUnits 真值路由后，**速度/尺寸/forceOL/noise/trails/
     * rotBySpeed 都不再走本系数**（路由真值单位见 `_utageEmitter` 的 chanUnit/
     * chanScale，prefab2D/designPx=h/720、worldUnits=h/10）；本函数只剩两处：
     *   ① `_layerSizeH` 的兜底（sizeH 回退族；实测只有 4 族眼睑且都带 `_web.cover`
     *      或 `_web.sizeH` 点名，兜底不命中）；
     *   ② `_gravityPx` 的 legacy 回退开关（`StoryFX.gravityLegacy=true`，默认关）。
     * 探针 `probe_fx_residual_20261122` 逐层断言「真值路由层的通道单位 = 路由真值」
     * 与「legacy 口径命中数 = 0」。 */
    _unitK() { return 1/1080; }
    /* AVG 3D 粒子（`_web.worldUnits`）的世界单位 → 屏幕像素：
     * AVGPanelV2 的 AVGCamera 是正交 size=5（bundle a14052c0312b41f76ce453e1dbaa8155），
     * 屏高 10 世界单位 → **1 单位 = h/10**。旧口径拿 data/fx/scene.json 里那台
     * 3.6 的 FX 测试场景相机当 SpriteCamera（1 单位 = h/7.2），电子流的大光幕/
     * 竖线尺寸与速度都按错误基准算（竖线 -1~-3 单位/s 只走 1px/s）。 */
    _worldUnitK(rec) {
      const o = Number(rec.web && rec.web.worldOrtho);
      return rec.h / (2 * (Number.isFinite(o) && o > 0 ? o : 5));
    }
    /* D8③（2026-11-21）：noise 采样点的「屏幕 px → 世界单位」系数。
     * Unity NoiseModule 采样的是**世界坐标**（position×frequency + scroll×t）。
     * 官方世界单位口径与 D6 重力收敛同源：
     *   · SpriteCamera pixelsToUnits=100（data/fx/scene.json）；
     *   · 设计 px = 屏高/720（`UTAGE.DESIGN_H`；prefab2D/designPx/mesh 的
     *     prefab 单位就是设计 px）⇒ 1 世界单位 = (h/720)×100 屏幕 px。
     * 旧实现 `toWorld = 0.01/_unitK() = 10.8/h` 把 1/1080 口径混进来，比真值
     * 大 1.5×（噪声空间频率偏高）；统一成 `720/(h×ptu)` 后 59 层的采样尺度
     * 与 D6 一致，raw/prefab 路径（原本 0.01/(h/720)=7.2/h）零变化。
     * AVG 3D（`_web.worldUnits`）的相机不同：AVGCamera 正交 10 单位屏高
     * ⇒ 1 世界单位 = h/10（与 `_worldUnitK` 同口径）。
     * 2026-11-22（D6 残余收口）：noise 的**幅度**（strength，世界单位/s→px）也已
     * 从 `_unitK` 收敛到路由真值单位（`_utageEmitter` 的 chanUnit×chanScale），
     * 设计 px 路由 = h/720×chain、worldUnits = h/10×nodeScale；本记录
     * `rec.noiseWorld` 供探针逐层对账两档系数。 */
    _noiseToWorld(rec) {
      const h = rec.h || 1;
      if (rec.web && rec.web.worldUnits && !rec.web.prefab2D) return 10 / h;
      const scene = global.FXDXBC?.registry?.scene;
      const ptu = Number(scene?.spriteCamera?.pixelsToUnits) || 100;
      const designH = (globalThis.UTAGE && UTAGE.DESIGN_H) || 720;
      return designH / (h * ptu);
    }
    /* D8②：`separateAxes=true` 时 Unity 的 NoiseModule.Strength 拆成逐轴
     * Strength X/Y/Z（manifest 里是 `strength` / `strengthY` / `strengthZ`，
     * 紧凑结构与 strength 相同：{c:[min,max]} 或 {k,mul}）。返回该轴的
     * 幅度（px/s，尚未乘年龄衰减），缺字段返回 null 让调用方回退 X 轴幅度。
     * 实测语料 59/59 层 separateAxes=false，此分支目前是「真值支持」而
     * 非实际生效路径；常量的每粒子随机沿用发射时的 p.sd。 */
    _noiseAxisAmp(noi, ax, k, p, noiUnit) {
      const rec = ax === 'y' ? noi.strengthY : noi.strengthZ;
      if (!rec) return null;
      let v;
      if (rec.k) v = _interp(rec.k, k) * (rec.mul != null ? rec.mul : 1);
      else if (rec.c) {
        const c = rec.c;
        v = Number(c[0]) + (p.sd != null ? p.sd : 0.5) * (Number(c[1]) - Number(c[0]));
      } else return null;
      return Number.isFinite(v) ? v * noiUnit : null;
    }
    _layerKey(L) { return L.id || L.node; }
    _pick(range, fallback = 0, random = Math.random) {
      if(!range?.length)return fallback;
      return Number(range[0])+random()*(Number(range[1] ?? range[0])-Number(range[0]));
    }

    _particleLook(L, time, random) {
      const duration = L.dur || 1;
      const phase = Math.min(1, Math.max(0, (L.loop ? time % duration : time) / duration));
      return {
        startColor: L.startColor ? minMaxGradient(L.startColor, phase, random()) : L.color,
        colorRandom: L.colorOverLifetime ? random() : 0.5,
        sizeRandom: L.sizeOverLifetime?.axes.map(() => random()),
        gravityRandom: L.gravityCurve ? random() : 0.5,
      };
    }

    _particleColor(L, look, age, fallbackAlpha = 1) {
      if (!L.startColor && !L.colorOverLifetime) return null;
      const start = look?.startColor || L.color || [1, 1, 1, 1];
      const overLife = L.colorOverLifetime
        ? minMaxGradient(L.colorOverLifetime, age, look?.colorRandom ?? 0.5)
        : gradientColor({ ...L.colorOL, alpha: L.alphaOL }, age, fallbackAlpha);
      return start.map((channel, i) => channel * overLife[i]);
    }

    _particleSize(L, look, age) {
      const axes = L.sizeOverLifetime?.axes;
      if (!axes?.length) {
        const size = L.scaleOL?.length >= 2 ? _interp(L.scaleOL, age) : 1;
        return [size, size, size];
      }
      const scale = axes.map((curve, i) => FXMaterial.evaluateCurve(curve, age, look?.sizeRandom?.[i]));
      return scale.length === 1 ? [scale[0], scale[0], scale[0]] : scale;
    }
    /* `_web.layerGain`：逐层有效增益（HDR→显示域压缩的合成端标定）。
     * 官方 AVG 合成链把 RGBA16F 加色压到 8bit 显示时，亮层被压得更多（类
     * tonemap），所以「同一曝光系数」压不平各层。这里用官方 A16009 实拍的
     * 背景场反解每层增益（_analyze/fit_eflow_gains.py），只用于电子流族。
     * 重复层（"X (1)"）继承 X 的增益。 */
    _layerGain(rec, L) {
      const g = rec.web && rec.web.layerGain;
      if (!g) return 1;
      const v = g[L.node] ?? g[String(L.node).replace(/ \(1\)$/, '')];
      return Number.isFinite(Number(v)) ? Math.max(0, Number(v)) : 1;
    }

    _switchRawPlane(rec, targetPlane, fallbackCtx) {
      const next = targetPlane || (fallbackCtx ? { context: fallbackCtx, mode: undefined } : null);
      if (rec._rawPlane && next && (rec._rawPlane.context !== next.context || rec._rawPlane.mode !== next.mode)) {
        if (rec.rawMaterialFrame && this._rawMaterials?.draws) {
          this._rawMaterials.flush(rec._rawPlane.context, rec._rawPlane.mode);
        }
      }
      if (next) rec._rawPlane = next;
    }

    _flushRawPlane(rec, fallbackCtx) {
      const plane = rec._rawPlane;
      if (rec.rawMaterialFrame && this._rawMaterials?.draws) {
        this._rawMaterials.flush(plane ? plane.context : (rec._frameCtx || fallbackCtx), plane?.mode);
      }
      rec._rawPlane = null;
    }

    _clampMaxSize(L, dw, dh, w, h) {
      const rm = L.renderer?.mode ?? 0;
      const maxSize = L.renderer?.maxSize;
      if ((rm === 0 || rm === 2 || rm === 3) && Number.isFinite(maxSize) && maxSize >= 0) {
        const maxPx = maxSize * Math.max(w, h);
        if (maxPx > 0) return [Math.min(dw, maxPx), Math.min(dh, maxPx)];
      }
      return [dw, dh];
    }

    _rawDraw(rec,L,q) {
      if(!rec.rawMaterialFrame || !L.material?.raw)return false;
      if(L.renderer?.mode===5)return true;
      this._switchRawPlane(rec, rec.stagePlanes?.layers.get(L), rec._frameCtx);
      const z = (q.z || 0) - (rec.web.depthOrigin || 0);
      const drew=this._rawMaterials.draw(L,{...q,z,time:(rec.shaderEpoch ?? rec.t0/1000)+q.time});
      if(drew)rec.rawMaterialDraws=(rec.rawMaterialDraws || 0)+1;
      return true;
    }

    _rawDrawTrail(rec,L,q) {
      const mat=L.trails?.material || L.material;
      if(!rec.rawMaterialFrame || !mat?.raw || typeof this._rawMaterials.drawTrail!=='function')return false;
      const targetPlane = rec.stagePlanes?.trails.get(L) || rec.stagePlanes?.layers.get(L);
      this._switchRawPlane(rec, targetPlane, rec._frameCtx);
      const drew=this._rawMaterials.drawTrail(L,{...q,time:(rec.shaderEpoch ?? rec.t0/1000)+q.time});
      if(drew)rec.rawMaterialDraws=(rec.rawMaterialDraws || 0)+1;
      return drew;
    }

    _sourceMesh(path) {
      this._sourceMeshFiles ||= new Map();
      if(this._sourceMeshFiles.has(path))return this._sourceMeshFiles.get(path);
      this._sourceMeshFiles.set(path,null);
      fetch(path).then(r=>{if(!r.ok)throw new Error('Mesh not found: '+path);return r.json();})
        .then(mesh=>this._sourceMeshFiles.set(path,mesh)).catch(e=>console.error(e));
      return null;
    }

    _effectAlpha(rec,L) {
      if(L.material?.raw)return 1;
      return this._webAlpha(rec)*(rec.web?.layerAlpha?.[L.node] ?? 1);
    }

    _sourceGravity(L, height, modifier = L.gravity || 0, pixelsPerUnit) {
      const scene = global.FXDXBC?.registry?.scene;
      const [x, y, z] = scene?.physics?.gravity ?? [0, -9.81, 0];
      // Physics.gravity is measured in world units. Canvas Y points down.
      const unit = (pixelsPerUnit ?? height / 720 * (scene?.spriteCamera?.pixelsToUnits ?? 100)) * modifier;
      return [x * unit, -y * unit, z * unit];
    }

    /* Return world acceleration as canvas pixels/s². MinMaxCurve supplies its
     * own modifier. A camera override applies to every emitter in that view. */
    _gravityPx(rec, L, modifier = Number(L.gravity) || 0) {
      const web = rec.web || {};
      const h = rec.h;
      const rawLike = !!(web.rawUnits || web.prefab2D || L.mesh);
      const legacy = web.gravityLegacy === true || this.gravityLegacy === true;
      const named = web.gravityH?.[L.node];
      if (named != null && Number.isFinite(Number(named))
        && (legacy || !L.gravityCurve) && (!legacy || !rawLike)) {
        const px = Number(named) * h;
        return { v: [0, px, 0], px, src: 'calibrated' };
      }
      if (legacy && !rawLike) {
        const px = modifier * 9.81 * Math.max(...(L.scaleChain || [1, 1])) * (h * this._unitK());
        return { v: [0, px, 0], px, src: 'legacy' };
      }
      const ortho = Number(web.worldOrtho);
      const worldCamera = (Number.isFinite(ortho) && ortho > 0) || (web.worldUnits && !web.prefab2D);
      const unit = !legacy && worldCamera ? this._worldUnitK(rec) : undefined;
      const v = this._sourceGravity(L, h, modifier, unit);
      return { v, px: v[1], src: legacy ? 'legacy' : 'world' };
    }

    _textureData(name) {
      const hit=this._pixels.get(name);
      if(hit)return hit;
      const img=this._img(name);
      if(!img)return null;
      const c=document.createElement('canvas');c.width=img.naturalWidth;c.height=img.naturalHeight;
      const ctx=c.getContext('2d');ctx.drawImage(img,0,0);
      const data=ctx.getImageData(0,0,c.width,c.height);
      this._cachePut(this._pixels,16,name,data);
      return data;
    }

    /** The recovered combat materials require a separate mask, UV transforms
     * and alpha-channel selection; drawing the main texture alone loses shape. */
    _materialSprite(L,img,frame,t,additive,particleColor) {
      const m=L.material || {},mask=m.mask && this._textureData(m.mask.tex);
      if(m.mask && !mask)return null;
      const moving=m._MainPannerX || m._MainPannerY || m._MaskPannerX || m._MaskPannerY;
      const tick=moving?Math.floor(t*30):0;
      const tint = particleColor ? '|' + particleColor.slice(0, 3).map(v => Math.round(v * 255)).join(',') : '';
      const key='material|'+this._layerKey(L)+'|'+frame+'|'+tick+tint;
      const hit=this._tinted.get(key);if(hit)return hit;
      const source=this._textureData(L.tex);if(!source)return null;
      const cols=L.cols||1,rows=L.rows||1;
      const w=Math.max(1,Math.round(source.width/cols)),h=Math.max(1,Math.round(source.height/rows));
      const cv=document.createElement('canvas');cv.width=w;cv.height=h;
      const ctx=cv.getContext('2d'),out=ctx.createImageData(w,h),data=out.data;
      const sample=(tex,u,v,channel)=>{
        const fx=((u%1)+1)%1*tex.width-.5,fy=(((1-v)%1)+1)%1*tex.height-.5;
        const x=Math.floor(fx),y=Math.floor(fy),a=fx-x,b=fy-y;
        const at=(px,py)=>tex.data[((((py%tex.height)+tex.height)%tex.height)*tex.width
          +((px%tex.width)+tex.width)%tex.width)*4+channel]/255;
        return (at(x,y)*(1-a)+at(x+1,y)*a)*(1-b)+(at(x,y+1)*(1-a)+at(x+1,y+1)*a)*b;
      };
      const rgb=particleColor || L.color || [1,1,1,1],color=m.mainColor || [1,1,1,1];
      const alphaR=m._AlphaR>0 || m.keywords?.some(k=>k==='_ALPHAR_ON' || k==='_ALPHA_IS_R');
      const brightness=m._Brightness ?? 1,alpha=m._Alpha ?? 1;
      const seconds=tick/30,st=m.texScale || {},offset=m.texOffset || {};
      for(let y=0;y<h;y++)for(let x=0;x<w;x++) {
        const u=(x+.5)/w,v=1-(y+.5)/h;
        const tu=((frame%cols+u)/cols)*(st.x ?? 1)+(offset.x||0)+(m._MainPannerX||0)*seconds;
        const tv=(1-(Math.floor(frame/cols)+1-v)/rows)*(st.y ?? 1)+(offset.y||0)+(m._MainPannerY||0)*seconds;
        const i=(y*w+x)*4;
        let a=sample(source,tu,tv,alphaR?0:3)*alpha*color[3];
        if(mask) {
          const ms=m.mask.scale || {},mo=m.mask.offset || {};
          a*=sample(mask,u*(ms.x??1)+(mo.x||0)+(m._MaskPannerX||0)*seconds,
            v*(ms.y??1)+(mo.y||0)+(m._MaskPannerY||0)*seconds,0);
        }
        for(let j=0;j<3;j++)data[i+j]=Math.min(255,sample(source,tu,tv,j)*rgb[j]*color[j]*brightness*255);
        if(additive) {
          const peak=Math.max(data[i],data[i+1],data[i+2])/255;
          if(peak>0)for(let j=0;j<3;j++)data[i+j]/=peak;
          a*=peak;
        }
        data[i+3]=Math.max(0,Math.min(1,a))*255;
      }
      ctx.putImageData(out,0,0);this._cachePut(this._tinted,this._CACHE_CAP.tinted,key,cv);
      return cv;
    }

    /** 发射速率：常量取 rate[0]；曲线按 Unity `rateOverTime` 语义取
     *  `scalar × curve(t / duration)`（循环层相位回绕）。 */
    _rateAt(L, t) {
      const rc = L.rateCurve;
      if (!rc || !Array.isArray(rc.pts) || !rc.pts.length) return (L.rate && L.rate[0]) || 0;
      const dur = L.dur || Math.max(...(L.life || [1])) || 1;
      const phase = dur > 0 ? (((t % dur) + dur) % dur) / dur : 0;
      const pts = rc.pts, mul = Number(rc.mul) || 1;
      if (phase <= pts[0][0]) return Math.max(0, pts[0][1] * mul);
      for (let i = 1; i < pts.length; i += 1) {
        const [t0, v0] = pts[i - 1], [t1, v1] = pts[i];
        if (phase <= t1) {
          const k = t1 > t0 ? (phase - t0) / (t1 - t0) : 0;
          return Math.max(0, (v0 + (v1 - v0) * k) * mul);
        }
      }
      return Math.max(0, pts.at(-1)[1] * mul);
    }

    _layerSizeH(rec,L) {
      const web=rec.web || {},named=web.sizeH && web.sizeH[L.node];
      if(named!=null)return named;
      const chain=L.scaleChain || [1,1];
      return Math.max(...(L.size || [1]))*Math.max(chain[0],chain[1])*(web.unitK ?? this._unitK());
    }

    /* The actual DXBC variant is documented in fx_dump/speedline_dxbc. Mesh
     * vertex COLOR, particle COLOR and normal alpha blending are all required.
     * The former white, boosted, clipped and blurred light bands were incorrect. */
    _meshBirthTimes(rec, L, t) {
      const age = t - (L.delay || 0), life = Math.max(...L.life), duration = L.dur || life;
      const births = [];
      if (age < 0) return births;
      const first = L.loop ? Math.max(0, Math.floor((age-life)/duration)) : 0;
      const last = L.loop ? Math.floor(age/duration) : 0;
      const keep = born => born <= age && age-born < life
        && (!rec.stopEmitting || born + (L.delay || 0) <= rec.stopT);
      for (const burst of L.bursts || []) {
        for (let cycle=first; cycle<=last; cycle++) {
          for (let repeat=0; repeat<(burst.cycles || 1); repeat++) {
            const born=cycle*duration+(burst.time || 0)+repeat*(burst.interval || 0);
            if (keep(born)) for (let n=0; n<(burst.count?.[0] || 0); n++) births.push(born);
          }
        }
      }
      const rate=L.rate?.[0] || 0, end=L.loop ? age : Math.min(age,duration);
      if (rate>0) for (let n=Math.max(1,Math.floor((age-life)*rate)+1); n<=Math.floor(end*rate); n++) {
        if (keep(n/rate)) births.push(n/rate);
      }
      return births.slice(-(L.maxParticles || 1000));
    }

    _meshFrameState(rec, L, t, width, height) {
      const material=L.material || {}, main=material.mainColor || [1,1,1,1];
      const life=Math.max(...L.life), age=t-(L.delay || 0);
      const births=this._meshBirthTimes(rec,L,t);
      rec.meshBirths=births;
      // Layer.ResetCanvasRectTransform divides by pixelsToUnits, while
      // LetterBoxCamera uses 720/(2*pixelsToUnits): the factor cancels to H/720.
      const unit=height/((globalThis.UTAGE && UTAGE.DESIGN_H) || 720);
      const size=[L.size[0],L.sizeY?.[0] ?? L.size[0]];
      const scale=Number.isFinite(Number(rec.commandScale)) ? Number(rec.commandScale) : 1;
      const basis=L.transform?.basis || [[1,0,0],[0,1,0],[0,0,1]];
      const pos=L.transform?.position || [0,0,0];
      return { width,height,unit,size:size.map(v=>v*scale),basis,position:pos.map(v=>v*scale),
        rotation:L.rotation?.[0] || 0,
        st:[material.texScale?.x ?? 1,material.texScale?.y ?? 1,material.texOffset?.x || 0,material.texOffset?.y || 0],
        // _Time.y is the shared shader clock, independent of particle age.
        time:(rec.shaderEpoch ?? rec.t0/1000)+t,
        panner:[material._MainPannerX || 0,material._MainPannerY || 0],
        main,brightness:material._Brightness ?? 1,contrast:Math.max(.01,material._Contrast ?? 1),
        sfxScale:Number.isFinite(Number(rec.web?.sfxScale)) ? Number(rec.web.sfxScale) : 1,
        alpha:(material._Alpha ?? 1)*(material._AdditionalAlpha ?? 1)*(rec.fadeK ?? 1)*main[3],
        color:L.color || [1,1,1,1],
        particles:births.map(born=>({born,alpha:this._layerAlpha(L,(age-born)/life)})) };
    }

    _meshRenderer(mesh) {
      if (this._meshGL?.mesh===mesh) return this._meshGL;
      if (this._meshGLUnavailable) return null;
      const canvas=document.createElement('canvas');
      const gl=canvas.getContext('webgl',{alpha:true,premultipliedAlpha:true,antialias:true,
        depth:false,stencil:false,preserveDrawingBuffer:true});
      if (!gl) { this._meshGLUnavailable=true; return null; }
      const vertex=`attribute vec3 aPosition; attribute vec2 aUv; attribute vec4 aColor;
        uniform vec2 uViewport,uSize,uPanner; uniform vec3 uBasisX,uBasisY,uPosition;
        uniform vec4 uST,uColor; uniform float uUnit,uRotation,uTime;
        varying vec2 vUv; varying vec4 vColor;
        void main(){
          vec2 p=aPosition.xy*uSize;
          float c=cos(uRotation),s=sin(uRotation);
          p=mat2(c,s,-s,c)*p;
          vec3 world=uBasisX*p.x+uBasisY*p.y+uPosition;
          gl_Position=vec4(world.xy*uUnit*2.0/uViewport,0.0,1.0);
          vUv=aUv*uST.xy+uST.zw+uPanner*uTime;
          vColor=aColor*uColor;
        }`;
      const fragment=`precision highp float;
        uniform sampler2D uTexture; uniform vec4 uMain;
        uniform float uBrightness,uContrast,uAlpha,uSfxScale;
        varying vec2 vUv; varying vec4 vColor;
        void main(){
          vec4 tex=texture2D(uTexture,vUv);
          vec3 rgb=pow(max(tex.rgb,vec3(0.0)),vec3(uContrast))*uMain.rgb*vColor.rgb*uBrightness*uSfxScale;
          float a=clamp(tex.r*vColor.a*uAlpha,0.0,1.0);
          gl_FragColor=vec4(rgb,a);
        }`;
      try {
        const compile=(kind,source)=>{
          const shader=gl.createShader(kind);gl.shaderSource(shader,source);gl.compileShader(shader);
          if(!gl.getShaderParameter(shader,gl.COMPILE_STATUS))throw new Error(gl.getShaderInfoLog(shader));
          return shader;
        };
        const program=gl.createProgram();
        gl.attachShader(program,compile(gl.VERTEX_SHADER,vertex));
        gl.attachShader(program,compile(gl.FRAGMENT_SHADER,fragment));gl.linkProgram(program);
        if(!gl.getProgramParameter(program,gl.LINK_STATUS))throw new Error(gl.getProgramInfoLog(program));
        const data=new Float32Array(mesh.positions.length/3*9);
        for(let i=0;i<mesh.positions.length/3;i++){
          data.set(mesh.positions.subarray(i*3,i*3+3),i*9);
          data.set(mesh.uv.subarray(i*2,i*2+2),i*9+3);
          data.set(mesh.colors.subarray(i*4,i*4+4),i*9+5);
        }
        gl.useProgram(program);
        const buffer=gl.createBuffer();gl.bindBuffer(gl.ARRAY_BUFFER,buffer);gl.bufferData(gl.ARRAY_BUFFER,data,gl.STATIC_DRAW);
        for(const [name,size,offset] of [['aPosition',3,0],['aUv',2,12],['aColor',4,20]]){
          const at=gl.getAttribLocation(program,name);gl.enableVertexAttribArray(at);gl.vertexAttribPointer(at,size,gl.FLOAT,false,36,offset);
        }
        const index=gl.createBuffer();gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER,index);
        gl.bufferData(gl.ELEMENT_ARRAY_BUFFER,new Uint16Array(mesh.indices),gl.STATIC_DRAW);
        const names=['uViewport','uSize','uPanner','uBasisX','uBasisY','uPosition','uST','uColor','uUnit','uRotation','uTime',
          'uTexture','uMain','uBrightness','uContrast','uAlpha','uSfxScale'];
        const uniforms=Object.fromEntries(names.map(n=>[n,gl.getUniformLocation(program,n)]));
        return this._meshGL={mesh,canvas,gl,program,uniforms,textures:new Map(),srgb:gl.getExtension('EXT_sRGB')};
      } catch(error) {
        this._meshGLUnavailable=true;this._meshGLError=String(error);
        return null;
      }
    }

    _utageMesh(rec, ctx, L, img, t, w, h) {
      const mesh=this._speedMesh(rec.web.mesh.file);
      if(!mesh)return;
      /* D21（2026-11-21）：半分辨率光栅降级开关。mesh 层的几何/UV/位置在
       * `_meshFrameState` 里都按 `height/720` 归一化到视口，所以把离屏缓冲
       * 宽高各 ÷2 后渲染再 drawImage 放大，画面构图与全分辨率完全一致，
       * 只是光栅填充量降到 1/4（速度线 1764 三角形 × 高 DPR 时是热点）。
       * 默认 false；probe_speedline_perf 在 DPR>1.25 且 p95 超预算时置
       * `StoryFX.meshHalfRes=true` 验证降级后的帧时长。 */
      const halfRes = this.meshHalfRes === true;
      const width=halfRes?Math.max(1,Math.round(rec.canvas.width/2)):rec.canvas.width;
      const height=halfRes?Math.max(1,Math.round(rec.canvas.height/2)):rec.canvas.height;
      rec.meshResScale = halfRes ? 0.5 : 1;
      const state=this._meshFrameState(rec,L,t,width,height),renderer=this._meshRenderer(mesh);
      if (!renderer) {
        const pixels=this._meshReference(mesh,L,img,state);
        const cv=rec.meshReference || (rec.meshReference=document.createElement('canvas'));
        cv.width=width;cv.height=height;cv.getContext('2d').putImageData(pixels,0,0);
        ctx.drawImage(cv,0,0,w,h);return;
      }
      const {canvas,gl,program,uniforms:u}=renderer;
      if(L.material?.colorSpace===1 && !renderer.srgb){
        const pixels=this._meshReference(mesh,L,img,state);
        const cv=rec.meshReference || (rec.meshReference=document.createElement('canvas'));
        cv.width=width;cv.height=height;cv.getContext('2d').putImageData(pixels,0,0);
        ctx.drawImage(cv,0,0,w,h);rec.meshRenderer='cpu';return;
      }
      const mips=(L.material?.mips || []).map(name=>this._img(name));
      if(mips.some(mip=>!mip))return;
      if(canvas.width!==width)canvas.width=width;if(canvas.height!==height)canvas.height=height;
      gl.useProgram(program);gl.viewport(0,0,width,height);gl.clearColor(0,0,0,0);gl.clear(gl.COLOR_BUFFER_BIT);
      gl.disable(gl.DEPTH_TEST);gl.disable(gl.CULL_FACE);gl.enable(gl.BLEND);
      gl.blendFuncSeparate(gl.SRC_ALPHA,gl.ONE_MINUS_SRC_ALPHA,gl.ONE,gl.ONE_MINUS_SRC_ALPHA);
      gl.activeTexture(gl.TEXTURE0);
      let texture=renderer.textures.get(L.tex);
      if(!texture){
        texture=gl.createTexture();gl.bindTexture(gl.TEXTURE_2D,texture);
        gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL,true);gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL,false);
        const format=L.material?.colorSpace===1?renderer.srgb.SRGB_ALPHA_EXT:gl.RGBA;
        gl.texImage2D(gl.TEXTURE_2D,0,format,format,gl.UNSIGNED_BYTE,img);
        // Texture m_FilterMode=1 (bilinear), Repeat U/V; use full original pixels.
        for(let level=0;level<mips.length;level++){
          gl.texImage2D(gl.TEXTURE_2D,level+1,format,format,gl.UNSIGNED_BYTE,mips[level]);
        }
        gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_MIN_FILTER,mips.length?gl.LINEAR_MIPMAP_NEAREST:gl.LINEAR);
        gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_MAG_FILTER,gl.LINEAR);
        gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_WRAP_S,gl.REPEAT);
        gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_WRAP_T,gl.REPEAT);
        renderer.textures.set(L.tex,texture);
      } else gl.bindTexture(gl.TEXTURE_2D,texture);
      gl.uniform1i(u.uTexture,0);gl.uniform2f(u.uViewport,width,height);gl.uniform2fv(u.uSize,state.size);
      gl.uniform2fv(u.uPanner,state.panner);gl.uniform4fv(u.uST,state.st);
      gl.uniform3fv(u.uBasisX,state.basis.map(r=>r[0]));gl.uniform3fv(u.uBasisY,state.basis.map(r=>r[1]));
      gl.uniform3fv(u.uPosition,state.position);gl.uniform1f(u.uUnit,state.unit);gl.uniform1f(u.uRotation,state.rotation);
      gl.uniform1f(u.uTime,state.time);gl.uniform4fv(u.uMain,state.main);
      gl.uniform1f(u.uBrightness,state.brightness);gl.uniform1f(u.uContrast,state.contrast);gl.uniform1f(u.uAlpha,state.alpha);
      gl.uniform1f(u.uSfxScale,state.sfxScale ?? 1);
      for(const particle of state.particles){
        gl.uniform4f(u.uColor,state.color[0],state.color[1],state.color[2],particle.alpha);
        gl.drawElements(gl.TRIANGLES,mesh.indices.length,gl.UNSIGNED_SHORT,0);
      }
      rec.meshRenderer='webgl';
      ctx.save();ctx.globalCompositeOperation='source-over';ctx.drawImage(canvas,0,0,w,h);ctx.restore();
    }

    /** CPU reference and fallback: the same vertex attributes and shader equation,
     * independently rasterized for checking the WebGL path against source data. */
    _meshReference(mesh,L,img,state) {
      const width=state.width,height=state.height,source=this._textureData(L.tex);
      const out=new ImageData(width,height),acc=new Float32Array(width*height*4);
      if(!source)return out;
      const points=[],c=Math.cos(state.rotation),s=Math.sin(state.rotation);
      const linear=value=>L.material?.colorSpace===1 && value>.04045 ? Math.pow((value+.055)/1.055,2.4)
        : L.material?.colorSpace===1 ? value/12.92 : value;
      for(let i=0;i<mesh.positions.length/3;i++){
        const x=mesh.positions[i*3]*state.size[0],y=mesh.positions[i*3+1]*state.size[1];
        const rx=x*c-y*s,ry=x*s+y*c;
        points.push([width/2+(state.basis[0][0]*rx+state.basis[0][1]*ry+state.position[0])*state.unit,
          height/2-(state.basis[1][0]*rx+state.basis[1][1]*ry+state.position[1])*state.unit]);
      }
      const sample=(texture,u,v,channel)=>{
        const x=(((u%1)+1)%1)*texture.width-.5,y=((((1-v)%1)+1)%1)*texture.height-.5;
        const ix=Math.floor(x),iy=Math.floor(y),fx=x-ix,fy=y-iy;
        const at=(a,b)=>linear(texture.data[((((b%texture.height)+texture.height)%texture.height)*texture.width
          +((a%texture.width)+texture.width)%texture.width)*4+channel]/255);
        return (at(ix,iy)*(1-fx)+at(ix+1,iy)*fx)*(1-fy)+(at(ix,iy+1)*(1-fx)+at(ix+1,iy+1)*fx)*fy;
      };
      for(const particle of state.particles)for(let i=0;i<mesh.indices.length;i+=3){
        const ids=[mesh.indices[i],mesh.indices[i+1],mesh.indices[i+2]],p=ids.map(id=>points[id]);
        const [a,b,c]=p,det=(b[1]-c[1])*(a[0]-c[0])+(c[0]-b[0])*(a[1]-c[1]);
        if(Math.abs(det)<1e-8)continue;
        const uv0=ids.map(id=>[mesh.uv[id*2],mesh.uv[id*2+1]]);
        const du1=uv0[0][0]-uv0[2][0],du2=uv0[1][0]-uv0[2][0];
        const dv1=uv0[0][1]-uv0[2][1],dv2=uv0[1][1]-uv0[2][1];
        const dudx=(du1*(b[1]-c[1])+du2*(c[1]-a[1]))/det*state.st[0];
        const dudy=(du1*(c[0]-b[0])+du2*(a[0]-c[0]))/det*state.st[0];
        const dvdx=(dv1*(b[1]-c[1])+dv2*(c[1]-a[1]))/det*state.st[1];
        const dvdy=(dv1*(c[0]-b[0])+dv2*(a[0]-c[0]))/det*state.st[1];
        const rho=Math.max(Math.hypot(dudx*source.width,dvdx*source.height),Math.hypot(dudy*source.width,dvdy*source.height));
        const level=Math.max(0,Math.min(L.material?.mips?.length || 0,Math.floor(Math.log2(Math.max(1,rho))+.5)));
        const texture=level>0?this._textureData(L.material.mips[level-1]) || source:source;
        const x0=Math.max(0,Math.floor(Math.min(...p.map(v=>v[0])))),x1=Math.min(width-1,Math.ceil(Math.max(...p.map(v=>v[0]))));
        const y0=Math.max(0,Math.floor(Math.min(...p.map(v=>v[1])))),y1=Math.min(height-1,Math.ceil(Math.max(...p.map(v=>v[1]))));
        for(let y=y0;y<=y1;y++)for(let x=x0;x<=x1;x++){
          const u=((b[1]-c[1])*(x+.5-c[0])+(c[0]-b[0])*(y+.5-c[1]))/det;
          const v=((c[1]-a[1])*(x+.5-c[0])+(a[0]-c[0])*(y+.5-c[1]))/det;
          if(u<0 || v<0 || u+v>1)continue;
          const weights=[u,v,1-u-v];
          const uv=[0,1].map(j=>ids.reduce((n,id,k)=>n+mesh.uv[id*2+j]*weights[k],0)*state.st[j]
            +state.st[j+2]+state.panner[j]*state.time);
          const color=[0,1,2,3].map(j=>ids.reduce((n,id,k)=>n+mesh.colors[id*4+j]*weights[k],0));
          const alpha=Math.min(1,Math.max(0,sample(texture,uv[0],uv[1],0)*color[3]*particle.alpha*state.alpha));
          if(alpha<=0)continue;
          const index=(y*width+x)*4;
          for(let j=0;j<3;j++){
            const rgb=Math.pow(sample(texture,uv[0],uv[1],j),state.contrast)*state.main[j]*state.color[j]*color[j]*state.brightness*(state.sfxScale ?? 1);
            acc[index+j]=Math.min(1,rgb*alpha+acc[index+j]*(1-alpha));
          }
          acc[index+3]=alpha+acc[index+3]*(1-alpha);
        }
      }
      for(let i=0;i<acc.length;i+=4){
        const alpha=acc[i+3];
        if(alpha>0)for(let j=0;j<3;j++)out.data[i+j]=acc[i+j]/alpha*255;
        out.data[i+3]=alpha*255;
      }
      return out;
    }

    /* mesh JSON 惰性加载（fetch 一次，未就绪返回 null 让当帧跳过）。 */
    _speedMesh(file) {
      if (!file) return null;
      let rec = this._meshFiles.get(file);
      if (rec) return rec.data || null;
      if (rec === undefined) {
        this._meshFiles.set(file, { data: null });
        fetch(file)
          .then((r) => (r.ok ? r.json() : null))
          .then((j) => {
            if (!j || !j.positions || !j.uv || !j.indices) return;
            this._meshFiles.set(file, {
              data: {
                positions: new Float32Array(j.positions.flat()),
                uv: new Float32Array(j.uv.flat()),
                indices: new Uint32Array(j.indices),
                colors: new Float32Array((j.colors || j.positions.map(()=>[1,1,1,1])).flat()),
              },
            });
          })
          .catch(() => {});
      }
      return null;
    }

    /* 材质 UV 滚动（_MainPannerX/Y）：Repeat wrap 语义 —— 把偏移后的贴图按
     * 2×2 平铺画进目标矩形（clip 住），等效 Unity 里 panner 平移 UV。
     * 只给大 quad 用（速度线以外的滚动层都是全屏/大半屏覆盖层）；
     * 发射器小粒子不做（生命短、尺寸小，滚动不可感，clip 开销不划算）。 */
    _drawUVScrolled(ctx, spr, sx, sy, sw, sh, dx, dy, dw, dh, panX, panY, t) {
      const offX = (((panX || 0) * t) % 1 + 1) % 1 * dw;
      const offY = (((panY || 0) * t) % 1 + 1) % 1 * dh;
      ctx.save();
      ctx.beginPath();
      ctx.rect(dx, dy, dw, dh);
      ctx.clip();
      for (let iy = 0; iy <= 1; iy++) {
        for (let ix = 0; ix <= 1; ix++) {
          ctx.drawImage(spr, sx, sy, sw, sh,
            dx + ix * dw - offX, dy + iy * dh - offY, dw, dh);
        }
      }
      ctx.restore();
    }

    /* 翻书/单帧精灵：count≤1 且无初速 —— 爆炸的火球/闪光/烟本体、睁眼眼睑、血液泼洒。
     * 循环单帧（警报 Glow / 火星飘落底光）按生命期取模闪烁。
     * 材质 _MainPannerX/Y 的循环层在 quad 内做 UV 滚动（录制界面 wenli 纹理漂移、
     * 崩塌落石烟翻涌）；_web.cover 点名的层拉伸铺满舞台（夜视仪噪声/眼睑/录制 UI，
     * 否则 1.1~1.5 屏高的方形 quad 在 16:9 舞台上留硬边）。 */
    _utageSprite(rec, ctx, L, img, t, w, h) {
      const delay = L.delay || 0;
      const life = Math.max(...(L.life || [1])) || 1;
      if (t < delay) return;
      if (rec.stopEmitting && t >= rec.stopT + life) return;
      const loopP = L.loop || life > 60;          // life 99999 的底光当常亮处理
      if (!loopP && t >= delay + life) return;
      const web = rec.web || {};
      /* _web.fullTex：贴图整体是一张布局图（录制 HUD 的 REC/电量/HD/计数分布在
       * 四个象限），cols/rows 是 prefab 四个节点各取一角的历史写法 —— web 侧没有
       * 节点坐标，整图一次画全才是完整 HUD；按翻书取格会把 1/4 张图拉满全屏。 */
      const fullTex = !!(web.fullTex && web.fullTex.includes(L.node));
      const cols = fullTex ? 1 : (L.cols || 1);
      const rows = fullTex ? 1 : (L.rows || 1);
      const warmTime = L.prewarm ? L.dur || 1 : 0;
      const elapsed = t - delay + warmTime;
      const birth = rec.stopEmitting && loopP
        ? Math.floor(Math.max(0, rec.stopT - delay + warmTime) / Math.min(life, 8)) * Math.min(life, 8) : null;
      const p = birth !== null ? Math.min(1, (elapsed - birth) / Math.min(life, 8))
        : loopP ? ((elapsed % Math.min(life, 8)) / Math.min(life, 8)) : Math.min(1, elapsed / life);
      const frames = cols * rows;
      const cycleDuration = Math.max(0.0001, Math.min(life, 8));
      const cycle = Math.max(0, Math.floor((birth ?? elapsed) / cycleDuration));
      const key = '#' + this._layerKey(L);
      let holder = rec.parts.get(key);
      if (!holder || holder.cyc !== cycle) {
        const random = holder?.random || (Number.isInteger(L.randomSeed) ? randomFromSeed(L.randomSeed) : Math.random);
        holder = { cyc: cycle, random, frame0: null, look: this._particleLook(L, cycle * cycleDuration, random) };
        rec.parts.set(key, holder);
      }
      /* 翻页真值优先（frames.k / frames.rand）；没有就退回旧的「按生命进度取格」。
       * sprite 路径是**一颗粒子**占一个 quad，`rand` 类的"每粒子各随机一格"在
       * 这里无法表达 —— 按「每个 burst 周期重掷一次」近似（观感等价于图集在跳帧）。 */
      let idx;
      if (L.frames) {
        idx = this._frameIndex(L, p, holder, holder.random);
      } else {
        idx = Math.min(frames - 1, Math.floor(p * frames));
      }
      const sizeH = this._layerSizeH(rec, L);
      const [scaleX, scaleY] = this._particleSize(L, holder.look, p);
      const tw = img.width / cols;
      const th = img.height / rows;
      /* `_web.worldUnits`：3D 公告板层（mode=0、非 prefab/mesh）的 startSize/
       * startSizeY 是**世界单位**（AVGCamera 正交 5 → 1 单位 = h/10），层偏移是
       * 1280×720 画布像素（× h/720）。电子流的 GLow/GLow02/GLow03_1/GLow04/BJ
       * 是 13/20/50 单位的大光幕（1.3~5 屏高）——旧 `_web.sizeH`=0.15/0.5 把它们
       * 缩成中央 15%/50% 方块。官方画面里没有这个中心方块，只有整屏蓝光。 */
      const luSprite = this._layerUnits(rec, L);
      /* D16 第四批：`_web.worldUnits` 的判定不再排除 Mesh 层（蓝蝴蝶全屏的 hudie(4/6/8/9)
       * 是 mode=4 Mesh 粒子，但 scalingMode=1、真值尺寸仍是世界单位；旧 `!L.mesh` 会把它
       * 退到 sizeH 屏高口径）。raw 材质也不是世界单位的前提（canvas 路径同样按真值换算）。 */
      const wu3D = luSprite === 'world' ? true : luSprite === 'design' ? false
        : !!(web.worldUnits && !web.prefab2D);
      /* `_web.designPx`（2026-11-20 通讯家族修复）：prefab 单位 = 设计 px
       * （1280×720 空间，舞台高/720；与官方层 canvas 的 pixelsToUnits=100 /
       * orthoSize=3.6 换算一致，见 docs/通讯开始-官方实现取证.md §1.3）。
       * 真值 sizeX/sizeY 是**双轴**的：flash 1300×600，旧路径只认单轴 `_web.sizeH`
       * 且宽度按贴图比例反推 → 1:1 方框。位置 = 层 canvas 原点（`_web.anchor`）
       * + prefab 节点偏移（`L.transform.position`，+y 向上）。 */
      const designPx = luSprite === 'design' ? true : luSprite === 'world' ? false
        : !!(web.designPx && !wu3D && !L.mesh);
      const designUnit = h / ((globalThis.UTAGE && UTAGE.DESIGN_H) || 720);
      let dh = sizeH * h * scaleY;
      let dw = sizeH * h * (tw / th) * scaleX;
      let wuPos = null;
      let dpPos = null;
      if (designPx) {
        const chain = L.scaleChain || [1, 1];
        dw = Math.max(...(L.size || [1])) * Math.abs(chain[0]) * designUnit * scaleX;
        dh = (L.sizeY ? Math.max(...L.sizeY) : Math.max(...(L.size || [1])))
          * Math.abs(chain[1]) * designUnit * scaleY;
        const pos = L.transform?.position || [0, 0, 0];
        dpPos = { x: pos[0] * designUnit, y: -pos[1] * designUnit };
      } else if (wu3D) {
        const uw = this._worldUnitK(rec), chain = this._nodeScale(L);
        /* D16 第四批：world 分支尺寸乘 **节点自身 nodeScale**（scalingMode=1 Local），
         * 不再乘整条 scaleChain —— 蓝蝴蝶族的链 100 是画布归一，乘进去会放大 100×。 */
        /* `_web.sizeScale`：mode0 世界单位尺寸的标定系数（默认 1=相机真值）。
         * 官方蓝场从屏幕最顶端就开始变暗、没有「亮带上边」的硬边——按 1.0 画时
         * GLow 的 8 单位高光幕上沿落在屏内 y≈56px（纹理亮端正好在边上）→ 一条
         * 硬边亮带。标定 <1 会留角，>1 把上沿推出屏外（官方观感）；数值由 A16009
         * 同帧 5 带中位标定，见 docs/电子流官方对照-20261110.md。 */
        const ss = Number.isFinite(Number(web.sizeScale)) && Number(web.sizeScale) > 0
          ? Number(web.sizeScale) : 1;
        dw = Math.max(...(L.size || [1])) * Math.abs(chain[0]) * uw * scaleX * ss;
        dh = (L.sizeY ? Math.max(...L.sizeY) : Math.max(...(L.size || [1])))
          * Math.abs(chain[1]) * uw * scaleY * ss;
        const pos = L.transform?.position || [0, 0, 0];
        /* D4 残余（2026-11-22）：worldUnits sprite 层同样吃剧本挂点（层 canvas 原点
         * = anchor），与 emitter/designPx 路径一致；无 anchor 时保持画布中心。 */
        wuPos = {
          x: (rec.anchor ? rec.anchor.x * w : w / 2) + pos[0] * h / 720,
          y: (rec.anchor ? rec.anchor.y * h : h / 2) - pos[1] * h / 720,
        };
      }
      [dw, dh] = this._clampMaxSize(L, dw, dh, w, h);
      const particleColor = this._particleColor(L, holder.look, p);
      const a = (particleColor?.[3] ?? this._layerAlpha(L, p)) * (rec.fadeK != null ? rec.fadeK : 1)
        * this._effectAlpha(rec,L) * this._layerGain(rec, L);
      if (a <= 0.003) return;
      const cover = !!(web.cover && web.cover.includes(L.node));
      /* `_web.layerSoften`：逐层「分层 bloom」——只对指定层做垂直方向的多次偏移叠加，
       * 等价一个 1D 柔化（权重和 × gain 可补偿峰值损失）。为什么需要：电子流 BJ 点层
       * （单粒子 14×14 世界单位 quad + MaskTex 5×2 平铺 + 主贴图 1.8u 乌纹）的可见点
       * 在官方后处理里被拉长到 5.12 design px 高（official_A16009 同分辨率实测），本仓
       * 只有 3.84（task-16 取证）；task-12 后全局 bloom 只剩一层 strength=0.09 且已按
       * 5 带亮度定稿，不能全局加大，故只给该层补小半径垂直柔化。
       * 字段：{节点: {count(2..9), spreadYH(画布高比例,全展宽), spreadXW, spreadY/spreadX(px),
       *        gain(默认 1), flat(均权), scaleY(quad 垂直拉伸,备选)}}
       * 实现：N 份相同 raw draw 按 y 偏移 ±spreadY/2、alpha=a*weight*gain（权重和=1）。
       * FXDXBC 是 RGBA16F + SrcAlpha/One 加色缓冲，alpha>1 不被裁 ⇒ 叠加是线性的、总量守恒。 */
      if(rec.rawMaterialFrame && L.material?.raw){
        const cw=cover?w:dw,ch=cover?h:dh;
        const centered = designPx
          ? { x: (rec.anchor ? rec.anchor.x : 0.5) * w + (dpPos?.x || 0),
              y: (rec.anchor ? rec.anchor.y : 0.5) * h + (dpPos?.y || 0) }
          : null;
        const anchored=!designPx && !wu3D && rec.anchor && !cover && Math.max(cw/w,ch/h)<=1.02;
        const args={
          x:cover?w/2:(centered?centered.x:(anchored?rec.anchor.x*w:(wu3D?wuPos.x:w/2))),
          y:cover?h/2:(centered?centered.y:(anchored?rec.anchor.y*h:(wu3D?wuPos.y:h/2))),
          w:web.flipX?-cw:cw,h:ch,z:L.transform?.position?.[2] || 0,
          rotation:wu3D?(L.rotation?.[0] || 0):0,frame:idx,alpha:a,particleColor,time:t,age:p};
        const soft = web.layerSoften && web.layerSoften[L.node];
        if (soft) {
          const n = Math.max(1, Math.min(9, Math.round(Number(soft.count) || 3)));
          /* spreadYH/spreadXW：以画布高/宽的比例给出的全展宽（分辨率无关）；
           * spreadY/spreadX 是画布像素（调试用，不随画布缩放）。 */
          const sy = Number.isFinite(Number(soft.spreadYH)) ? Number(soft.spreadYH) * h
            : (Number(soft.spreadY) || 0);
          const sx = Number.isFinite(Number(soft.spreadXW)) ? Number(soft.spreadXW) * w
            : (Number(soft.spreadX) || 0);
          /* scaleY：点层 quad 垂直拉伸（"等价单层柔化"的备选；官方后处理把点晕得更长，
           * 1.33× 即把 3.84 design px 拉到 5.12。会同步拉伸点阵纵向间距，属近似）。 */
          const sclY = Number.isFinite(Number(soft.scaleY)) && Number(soft.scaleY) > 0
            ? Number(soft.scaleY) : 1;
          const inner = Object.assign({}, args, { h: args.h * sclY });
          const gain = Number.isFinite(Number(soft.gain)) && Number(soft.gain) > 0
            ? Number(soft.gain) : 1;
          const ws = []; let sum = 0;
          for (let i = 0; i < n; i++) {
            const u = n > 1 ? i / (n - 1) - 0.5 : 0;
            /* flat=true 用均权（更接近 box blur）；默认 gaussian 更柔 */
            const wgt = soft.flat ? 1 : Math.exp(-2.5 * 4 * u * u);
            ws.push(wgt); sum += wgt;
          }
          let drew = false;
          for (let i = 0; i < n; i++) {
            const u = n > 1 ? i / (n - 1) - 0.5 : 0;
            const q = Object.assign({}, inner, {
              x: inner.x + u * sx, y: inner.y + u * sy,
              alpha: inner.alpha * (ws[i] / sum) * gain,
            });
            if (this._rawDraw(rec, L, q)) drew = true;
          }
          if (drew) return;
        } else if(this._rawDraw(rec,L,args))return;
      }
      /* mask 流程 shader 的层（血/Dissolve/Turbulence，_MainTex 为空）：贴图是
       * **亮度遮罩**（黑底白形状）。导出贴图里还有一大批 mask_/line_/glow_ 家族
       * alpha 通道是死的（254~255 全不透明），形状只存在于亮度里 —— 直接画是
       * 一块黑底/白底方块（崩塌落石白屏、电子流硬边矩形、录制框碎块，fx63 实测）。
       * 规则：alpha 常数（无真 alpha）或 texProp≠_MainTex → 亮度→alpha 再乘
       * startColor；混合按颜色亮度定：亮色加法发亮，暗色普通 alpha 盖上去。 */
      const texProp = L.material && L.material.texProp;
      const isMask = !!texProp && texProp !== '_MainTex';
      const conv = isMask || !this._hasAlpha(L.tex, img);
      const tint = particleColor || L.color;
      const rgb = tint || [1, 1, 1];
      /* P8（2026-10-25）：材质带 _BlendMode 的层（304/436）混合按真值走 ——
       * 判定收敛在 _blendAdd（证据见其注释）。 */
      const add = this._blendAdd(L, conv, rgb);
      /* P7：材质 _Brightness 乘进着色（sprite 路径） */
      const bright = Math.max(0, L.material?._Brightness ?? 1);
      const spr = conv
        ? this._maskSprite(L.tex, img, tint, cols, rows, idx, bright)
        : this._tintedSprite(L.tex, img, tint, cols, rows, idx, add, bright);
      /* 着色版返回的是**已裁好的单帧**（尺寸 = 一个 tile），只有白色贴图才原样返回整张。 */
      const single = spr !== img;
      const dw2 = cover ? w : dw;
      const dh2 = cover ? h : dh;
      /* _web.layerAlpha：按层点名压 alpha（sprite/emitter 路径不吃 web.alpha ——
       * 那是 radial 专属；全屏盖层的降档要用这个） */
      const namedA = web.layerAlpha && web.layerAlpha[L.node];
      const a2 = namedA != null ? a * namedA : a;
      let cx = (w - dw2) / 2, cy = (h - dh2) / 2;
      /* 剧本 Particle Arg3 挂点（通讯开始→物品中/物品右）：小精灵吸附到挂点，
       * 全屏覆盖层保持居中；`_web.designPx` 走层 canvas 原点 + prefab 偏移，
       * 且不受 quad 大小影响（旧 `<=1.02` 阈值会让 flash 长大后跳到画布中心）。 */
      const anch = rec.anchor;
      if (designPx) {
        cx = (anch ? anch.x : 0.5) * w + (dpPos?.x || 0) - dw2 / 2;
        cy = (anch ? anch.y : 0.5) * h + (dpPos?.y || 0) - dh2 / 2;
      } else if (anch && !cover && Math.max(dw2 / w, dh2 / h) <= 1.02) {
        cx = anch.x * w - dw2 / 2;
        cy = anch.y * h - dh2 / 2;
      }
      ctx.save();
      ctx.globalCompositeOperation = add ? 'lighter' : 'source-over';
      ctx.globalAlpha = Math.max(0, Math.min(1, a2));
      /* _web.flipX：镜像家族（右刀光 = 左刀光的镜像 prefab） */
      if (web.flipX) {
        ctx.translate(w, 0);
        ctx.scale(-1, 1);
      }
      const mat = L.material || {};
      const sx = single ? 0 : (idx % cols) * tw;
      const sy = single ? 0 : Math.floor(idx / cols) * th;
      if (loopP && single && (mat._MainPannerX || mat._MainPannerY)) {
        this._drawUVScrolled(ctx, spr, 0, 0, spr.width, spr.height,
          cx, cy, dw2, dh2, mat._MainPannerX, mat._MainPannerY, t);
      } else {
        ctx.drawImage(spr, sx, sy, single ? spr.width : tw, single ? spr.height : th,
          cx, cy, dw2, dh2);
      }
      ctx.restore();
    }

    /* mask 遮罩精灵：亮度→alpha（复用 _boostTex）+ multiply 上色 + destination-in
     * 恢复 alpha。血液泼洒 / 睁眼 / 警报这类流程 shader 层的共用路径。 */
    _maskSprite(name, img, color, cols, rows, idx, brightness = 1) {
      const boost = this._boostTex(name, img, 1);
      if (!boost) return img;
      const rgb = (color && color.slice(0, 3)) || [1, 1, 1];
      const key = `mask|${name}|${rgb.map((v) => Math.round(v * 255)).join(',')}|${cols}x${rows}|${idx}|${brightness}`;
      const hit = this._tinted.get(key);
      if (hit) return hit;
      const tw = boost.width / cols, th = boost.height / rows;
      const cv = document.createElement('canvas');
      cv.width = Math.max(1, Math.round(tw));
      cv.height = Math.max(1, Math.round(th));
      const c = cv.getContext('2d');
      c.drawImage(boost, (idx % cols) * tw, Math.floor(idx / cols) * th, tw, th, 0, 0, cv.width, cv.height);
      const d=c.getImageData(0,0,cv.width,cv.height);
      for(let i=0;i<d.data.length;i+=4)for(let j=0;j<3;j++)d.data[i+j]*=Math.max(0,rgb[j])*brightness;
      c.putImageData(d,0,0);
      this._cachePut(this._tinted, this._CACHE_CAP.tinted, key, cv);
      return cv;
    }

    /* 粒子发射器：火星 / 碎石 / 拖尾 / 受击爆点 —— 以及**持续发射型**（雾 / 雨 / 水汽 /
     * 火星飘落 / 崩塌烟柱）：循环层按 rate 逐帧补给粒子 + 每 dur 一轮 burst，
     * 粒子各自走生命期。出生点：循环层全屏散布（ShapeModule 真值未取，标「估」），
     * 一次性层保持中心爆点 —— _web.spread 给了就按 [宽占比, 高占比] 散布
     * （通讯开始的数据线要横扫窗口带，堆在中心 3% 内就成了一坨）。
     *
     * ---- 运动模块 backlog（2026-10-10 接入；清单字段 = bundle 静态真值）----
     * forceOL（ForceModule，13 层）：加速度逐帧积分，与 gravity 同一积分点；
     *   两常数发射时定值、曲线随生命求值（与 velOL 同一套 {c}/{k,mul} 紧凑结构）。
     * noise（NoiseModule，59 层/26 特效）：速度扰动，采样 3D Perlin 场
     *   （位置×frequency + scroll×t，P15）。D8（2026-11-21）按 bundle 真值补：
     *   `damping=true`（59/59 层）→ 幅度随年龄线性衰减 amp *= 1-age/lifetime；
     *   `separateAxes`（59/59 false）→ 仅决定 strength 是否逐轴（X/Y/Z），
     *   三轴采样偏移始终不同（Unity 的 noise 是向量场，单标量强度≠三轴同相位）；
     *   `quality`（59/59 = 2 High）只记录，不改变固定 Perlin；
     *   采样点换算见 `_noiseToWorld`（统一到 D6 的 h/720×pixelsToUnits 口径）。
     * limitVel（ClampVelocityModule，27 层）：每步 |v_total| 超限按 dampen 收敛
     *   （Unity 逐帧 lerp(1, limit/|v|, dampen)，软收敛不是硬夹断）；对含 velOL
     *   的合速度判。drag 实测全 0，留了字段。
     * rotBySpeed（6 层）：角速度 = 曲线按速度份额取值（range 实测全 {0,1} 单位/s，
     *   粒子普遍超速 → 基本恒满档）；两常数模式速度无关（平曲线），发射时定值。
     * trails（TrailModule，4 层）：ratio 份额的粒子带拖尾；宽度=width 走单位链，
     *   粒子死后线段按自身 life 衰减（dieWithParticles=false；mode1 ribbon 按
     *   逐粒子近似）。
     * subEmitters（SubModule，13 层）：出生/死亡在事件点 burst 兄弟层；目标层
     *   的自主发射被压掉（Unity 子发射器系统不被根节点播放）。经 _subEmit 出生
     *   的粒子不再触发目标层自己的 birth 子发射器（链式场景语料里没有，先不做）。 */
    _utageEmitter(rec, ctx, L, img, t, w, h, emitOnly = false) {
      const key = this._layerKey(L);
      const delay = L.delay || 0;
      if (t < delay) return;
      let st = rec.parts.get(key);
      if (!st) {
        st = { born: [], acc: 0, lastT: t, lastFrameT: delay, cycle: -1, oneShot: false, deadTrails: [] };
        if (Number.isInteger(L.randomSeed)) st.random = randomFromSeed(L.randomSeed);
        rec.parts.set(key, st);
      }
      const frameTime = t;
      if (L.prewarm && !st.prewarmTime && !st.prewarming && !rec.stopEmitting && !rec._subTargets?.has(key) && L.emission !== false) {
        const duration = L.dur || 1;
        const steps = Math.ceil(duration * 30);
        st.prewarming = true;
        st.lastT = st.lastFrameT = delay;
        for (let i = 0; i <= steps; i++) {
          this._utageEmitter(rec, ctx, L, img, delay + duration * i / steps, w, h, true);
        }
        st.prewarming = false;
        st.prewarmTime = duration;
      }
      t += st.prewarmTime || 0;
      const random = st.random || Math.random;
      const pick = (range, fallback) => this._pick(range, fallback, random);
      const fk = rec.fadeK != null ? rec.fadeK : 1;
      const webDrift = (rec.web && rec.web.drift) || {};
      const spread = rec.web && rec.web.spread && rec.web.spread[L.node];
      const anch = rec.anchor;
      /* 真值 maxParticles 封顶（录制界面 rate 9999/maxP 1、Sparks maxP 100 …）。
       * 上限从 500 提到 2000：真值里 **316 层**的 maxParticles > 500（多数是 prefab
       * 的保守上限档），写死 500 等于替官方改小了粒子预算 —— 全屏天气/风暴类的
       * 密度靠它。2000 是浏览器侧的**性能兜底**，不是真值（CPU 逐粒子绘制，
       * 再高没有实测支撑；真要放开先把渲染搬 WebGL）。
       * D16 第七轮补 `_web.particleCap`（浏览器 fill 预算）：worldUnits 的雾/蒸汽族
       * 真值 rate×life 会长出数百张 300~500px 全屏 quad（实测 1s rAF 9~12 < D19 的
       * 30 门限）；几何/位置/速度仍走真值，只限**同层存活数**，官方帧误差留给后续
       * GPU 粒子方案（同 D19 烟雾密度回退的处置口径）。 */
      const fillCap = rec.web && rec.web.particleCap
        && (rec.web.particleCap[L.node] || rec.web.particleCap['*']);
      const cap = Math.min(L.maxParticles > 0 ? L.maxParticles : 500, 2000,
        fillCap > 0 ? fillCap : 2000);
      const unit = h*((rec.web.rawUnits || L.mesh) ? 1/720 : this._unitK());
      /* D16 第二批：`_web.layerUnits` 逐层覆盖族级变换模式（混合 scalingMode 族）。
       * prefab=false 的 world 覆盖层仍走真值世界单位（1 单位=h/10）与画布像素位置。 */
      const luEmitter = this._layerUnits(rec, L);
      /* D16 第四批：worldUnits 族里的 Mesh 层（蓝蝴蝶全屏 hudie(4/6/8/9)）不再被
       * `!L.mesh` 排除——它们是 mode=4 但 scalingMode=1，真值尺寸仍是世界单位；
       * prefab2D 族里的 Mesh 层维持族级设计 px 近似（战火02/大雨 smoke_uv 口径）。 */
      const wuFamily = !!(rec.web.worldUnits && !rec.web.prefab2D);
      const prefab = luEmitter ? false : (!!rec.web.prefab2D || (!!L.mesh && !wuFamily));
      const stretched = L.renderer?.mode === 1;
      const widthScale = stretched ? (rec.web.layerWidth?.[L.node] ?? 1) : 1;
      /* `_web.worldUnits`：AVG 3D 粒子（电子流族）按 AVGPanelV2 的 AVGCamera
       * （正交 5 → 屏高 10 世界单位）换算：1 单位 = h/10。速度/box/层偏移/
       * startSize 都是世界单位。旧 1/1080 口径把 -1~-3 单位/s 的竖线算成 1px/s
       * （看着静止），18×8 单位的 shape Box 也没按真值采点。 */
      const wu3 = luEmitter === 'world' ? true : luEmitter === 'design' ? false
        : wuFamily;
      const u3 = wu3 ? this._worldUnitK(rec) : 0;
      /* D16 第四批：world 尺寸口径用节点自身 nodeScale（见 `_nodeScale` 注释）。 */
      const nsc = this._nodeScale(L);
      /* D16 第四批：`_web.coverEmitter` —— cover 语义（整屏覆盖层）在 emitter 路径的
       * 等价实现：命中层出生点固定画布中心，quad 绘制时等比拉伸到铺满舞台
       * （k = max(1, w/dw, h/dh)），四边不露硬边；尺寸/位置真值仍可从 rec 读到。 */
      const coverEmit = !!(rec.web.coverEmitter
        && (rec.web.coverEmitter === true
            || (Array.isArray(rec.web.coverEmitter) && rec.web.coverEmitter.includes(L.node))));
      const lp = L.transform?.position || [0, 0, 0];
      const lpX = wu3 ? lp[0] * h / 720 : 0;      // 画布像素 → 屏幕像素
      const lpY = wu3 ? lp[1] * h / 720 : 0;      // Unity y 上 → 屏幕 y 下
      /* `_web.designPx`（2026-11-20 通讯家族修复）：emitter 也按官方 prefab 单位
       * （= 设计 px = 舞台高/720）出图。lizi_line 真值是 110~420 宽 × 8~25 高的
       * **水平细条**，旧路径把 `_web.sizeH.lizi_line` 同时当宽高画成 165px 方块。
       * 节点位置 = 层 canvas 原点（`_web.anchor`）+ prefab 偏移（+y 向上）；
       * 出生点按 `_web.spreadDesignPx`（设计 px 半宽/半高，取官方 Sphere 壳
       * radius×scale = x±153 / y±326 的等价量）。 */
      const designPx = luEmitter === 'design' ? true : luEmitter === 'world' ? false
        : !!(rec.web.designPx && !rec.web.prefab2D && !L.mesh);
      const designUnit = h / ((globalThis.UTAGE && UTAGE.DESIGN_H) || 720);
      /* D6 残余单位链（2026-11-22）：速度/forceOL/noise/trails/rotBySpeed 的通道
       * 换算系数按**路由真值单位**取，不再一律用 `unit`：
       *   prefab2D/designPx：1 prefab 单位 = 设计 px ⇒ h/720（几何再乘 scaleChain）
       *   worldUnits：1 世界单位 = h/10（`_worldUnitK`；几何乘节点 nodeScale）
       *   sizeH 回退族（眼睑 4 族 cover）：保留旧 1/1080（`_unitK` 专用回退档）
       * 旧代码这些通道用的是 `unit`（designPx/worldUnits 都 = h/1080）：
       *   · 蓝色蝴蝶全屏/hudie02 拖尾宽 0.02×h/1080=0.0104px → 真值 0.02×h/10=1.124px（108×）
       *   · 通讯开始/flash startSpeed 0.01×h/1080（真值 ×h/720，1.5×慢）
       * 记录进 rec.unitTrace 供探针逐层对账。 */
      const chanUnit = designPx ? designUnit : wu3 ? u3 : unit;
      const chanScale = wu3 ? Math.max(...nsc) : Math.max(...(L.scaleChain || [1, 1]));
      rec.unitTrace[this._layerKey(L)] = {
        route: designPx ? 'designPx' : wu3 ? 'worldUnits'
          : prefab ? 'prefab2D' : (L.mesh ? 'mesh' : 'sizeH'),
        unit, chanUnit, chanScale, stretched,
      };
      const dpAnchor = designPx
        ? { x: (rec.anchor ? rec.anchor.x : 0.5) * w, y: (rec.anchor ? rec.anchor.y : 0.5) * h }
        : null;
      const dpNode = designPx
        ? { x: (lp[0] || 0) * designUnit, y: -(lp[1] || 0) * designUnit }
        : null;
      const dpSpread = designPx && rec.web.spreadDesignPx && rec.web.spreadDesignPx[L.node];
      const basis = L.transform?.basis;
      const project = (x, y, z = 0) => prefab && basis
        ? { x: (basis[0][0]*x+basis[0][1]*y+basis[0][2]*z)*unit,
            y: -(basis[1][0]*x+basis[1][1]*y+basis[1][2]*z)*unit,
            z: (basis[2][0]*x+basis[2][1]*y+basis[2][2]*z)*unit }
        /* 非 prefab 路径（旧 _unitK 屏高口径 / worldUnits AVGCamera）：
         * velocityOL/forceOL 是 **Unity 世界矢量**（+y 向上），画布 y 向下 ⇒ y 必须取反。
         * 证据：bundle VelocityModule inWorldSpace=false 但矢量仍是 Unity 坐标
         * （_analyze/ogas/assets/EFF_RepPlot_EFlow_01.json emitter line：y=-3~-1，
         * lengthScale 拉伸方向随速度）；官方 A16009 时间序列（official_A16009_t00..t07）
         * 分块互相关实测竖线向下平移（dy>0，_analyze/_fx_p2_off_flow.py）。
         * prefab2D/mesh 两条路径本来就经基向量/相机矩阵做了这步翻转，只有本分支漏了。 */
        : { x: x*volUnit, y:-y*volUnit, z:z*volUnit };
      /* velocityOverLifetime 真值（2026-10-07 接入）：随生命时间的速度偏移。
       * mode0 常量 / mode3 两常数（每粒子发射时掷一次）/ mode1·2 曲线逐帧求值
       * （maxCurve×mul，TwoCurves 简化取 max）。Local space 按 World 处理（2D 发射器
       * 没有 3D 朝向，131 层里 122 层 Local、多数为纯竖直流，不旋转近似更稳）。 */
      const vol = L.velocityOL || null;
      /* D6 残余（2026-11-22）：单位链一律走 chanUnit×chanScale（见上）；旧实现用
       * `unit×scaleChain`，designPx/worldUnits 两族的速度/力/噪声/拖尾全部错 1.5×/108×。 */
      const volUnit = vol ? chanUnit * chanScale : 0;
      /* `world` 空间速度矢量：1 世界单位 = SpriteCamera pixelsToUnits=100 设计 px
       * （prefab2D/designPx）或 AVGCamera h/10（worldUnits）。 */
      const velU = wu3 ? u3 : (designPx ? designUnit : unit) * 100;
      const worldVector=(x,y,z)=>({x:x*velU,y:-y*velU,z:z*velU});
      const volPick = (r) => r && r.c ? r.c[0] + random() * (r.c[1] - r.c[0]) : 0;
      const fol = L.forceOL || null;
      const folUnit = fol ? chanUnit * chanScale : 0;
      const noi = L.noise || null;
      const noiUnit = noi ? chanUnit * chanScale : 0;
      const lim = L.limitVel || null;
      const rbs = L.rotBySpeed || null;
      const trl = L.trails || null;
      /* 拖尾宽：worldSpace=true 按世界单位（prefab2D/designPx = 100×h/720 = velU，
       * worldUnits = h/10 = velU）；worldSpace=false（如 火花 L[4]）按发射器局部尺度
       * chanUnit×chanScale。 */
      const unitTrail = trl ? (trl.worldSpace === false ? chanUnit * chanScale : velU) : 0;
      const trailW = trl ? Math.max(0.5, (trl.width || 1) * unitTrail) : 0;
      const minVtxDist = trl ? Math.max(0.25, (trl.minVertexDistance || 0) * unitTrail) : 1.5;
      const subs = (L.subEmitters || []).filter((s) => s.on === 'birth' || s.on === 'death');
      const fireSubs = (when, x, y, z = 0) => {
        for (const s of subs) {
          if (s.on !== when) continue;
          if (s.prob != null && s.prob < 1 && random() > s.prob) continue;
          this._subEmit(rec, s.id || s.node, x, y, z, t);
        }
      };
      const spawn = (n, burstLike) => {
        /* D19 浏览器 CPU 兜底（非真值）：单次 spawn 调用最多 `maxSpawnPerCall` 颗
         * （默认 512）。层的真值上限仍由 cap = min(maxParticles, 2000, particleCap)
         * 在循环条件里夹；本兜底只防「极端 dt / 合成 def」一次补几千颗卡死主线程。
         * 真实 63 族实测 spawnClamped=0（探针逐族断言），合成 rate=99999 场景验证生效。 */
        const spawnBudget = Number(this.maxSpawnPerCall) || 0;
        if (spawnBudget > 0 && n > spawnBudget) {
          rec.spawnClamped = (rec.spawnClamped || 0) + (n - spawnBudget);
          n = spawnBudget;
        }
        const chain = L.scaleChain || [1, 1];
        /* _web.speedH 沿用历史口径（舞台高/秒，爆炸家族的旧校准值）；
         * 默认换算 = 真值 speed × scaleChain × 1px/单位（受击火花能量吻合）。 */
        const namedSpeed = !rec.web.rawUnits && rec.web.speedH && rec.web.speedH[L.node];
        /* D6 残余（2026-11-22）：designPx 族（通讯开始/结束、全屏闪光）的 startSpeed
         * 是**设计 px/s**，乘 h/720（chain 双轴与几何同口径）；旧实现落到 `unit`
         * (h/1080) 分支 ⇒ 慢 1.5×（通讯 flash startSpeed=0.01 → 0.0052px/s vs 真值 0.0078）。 */
        const speedH = namedSpeed
          ? [namedSpeed[0] * h, namedSpeed[1] * h]
          : wu3
            ? [Math.min(...L.speed) * Math.abs(nsc[0]) * u3,
               Math.max(...L.speed) * Math.abs(nsc[1]) * u3]
            : designPx
              ? [Math.min(...L.speed) * Math.abs(chain[0]) * designUnit,
                 Math.max(...L.speed) * Math.abs(chain[1]) * designUnit]
              : [Math.min(...L.speed) * Math.max(chain[0], chain[1]) * unit,
                 Math.max(...L.speed) * Math.max(chain[0], chain[1]) * unit];
        const sw = spread ? spread[0] * w : w * 0.06;
        const sh = spread ? spread[1] * h : h * 0.06;
        for (let i = 0; i < n && st.born.length < cap; i++) {
          const a = random() * Math.PI * 2;
          const sp = speedH[0] + random() * Math.max(0, speedH[1] - speedH[0]);
          const life = pick(L.life, 1);
          const sampleSize = pick(L.size, 1);
          const sourceSize=[sampleSize,L.sizeY?pick(L.sizeY,sampleSize):sampleSize,
            L.sizeY?pick(L.sizeXYZ?.[2],sampleSize):sampleSize];
          /* 3D 拉伸公告板（renderer.mode===1）：size/sizeY 是 **世界单位**，不是
           * `_web.sizeH` 的屏高百分比。电子流/line 家族就是这条路径；旧代码只在
           * prefab2D/mesh 时认 mode 1，把 3-5 单位的竖线压成 0.008~0.025 屏高，
           * 官方满屏电子流在播放器里只剩中心一团光。 */
          const world3D = (stretched || wu3) && !prefab;
          const unitW = wu3 ? u3 : h / 7.2;  // 非 worldUnits 的旧口径：SpriteCamera 7.2 单位高
          /* D16 第四批：world 层的尺寸乘节点自身 nodeScale（scalingMode=1），
           * 不再乘整条 chain（蓝蝴蝶族链 100 会放大 100×）。 */
          const sizeH = designPx ? sampleSize * Math.abs(chain[0]) * designUnit
            : world3D ? sampleSize * Math.abs(wu3 ? nsc[0] : chain[0]) * unitW
            : prefab ? sampleSize * Math.abs(chain[0]) * unit
            : this._layerSizeH(rec, L) * h * (0.6 + random() * 0.8);
          const height = designPx ? pick(L.sizeY, sampleSize) * Math.abs(chain[1]) * designUnit
            : world3D ? pick(L.sizeY, sampleSize) * Math.abs(wu3 ? nsc[1] : chain[1]) * unitW
            : prefab ? pick(L.sizeY, sampleSize) * Math.abs(chain[1]) * unit
            : sizeH;
          /* velOL/forceOL：常量/两常数在发射时定值；曲线层保留引用由推进循环逐帧求值 */
          const volx0 = vol ? volPick(vol.x) : 0;
          const voly0 = vol ? volPick(vol.y) : 0;
          const volz0 = vol ? volPick(vol.z) : 0;
          const volxC = vol && vol.x && vol.x.k ? vol.x : null;
          const volyC = vol && vol.y && vol.y.k ? vol.y : null;
          const volzC = vol && vol.z && vol.z.k ? vol.z : null;
          const fx0 = fol ? volPick(fol.x) : 0;
          const fy0 = fol ? volPick(fol.y) : 0;
          const fz0 = fol ? volPick(fol.z) : 0;
          const fxC = fol && fol.x && fol.x.k ? fol.x : null;
          const fyC = fol && fol.y && fol.y.k ? fol.y : null;
          const fzC = fol && fol.z && fol.z.k ? fol.z : null;
          /* 各模块的发射时定值（噪声幅度/限速档/转速基值/拖尾命中） */
          const sd = random();
          const noi0 = noi ? (noi.strength ? noi.strength[0] + random() * (noi.strength[1] - noi.strength[0]) : 1) : 0;
          const noiC = noi && noi.strengthK ? noi : null;
          const lim0 = lim && lim.limit ? lim.limit[0] + random() * (lim.limit[1] - lim.limit[0]) : null;
          const lx0 = lim && lim.separateAxis && lim.x && lim.x.c
            ? lim.x.c[0] + random() * (lim.x.c[1] - lim.x.c[0]) : null;
          const ly0 = lim && lim.separateAxis && lim.y && lim.y.c
            ? lim.y.c[0] + random() * (lim.y.c[1] - lim.y.c[0]) : null;
          const vr0 = rbs && rbs.rot ? rbs.rot[0] + random() * (rbs.rot[1] - rbs.rot[0]) : null;
          const hasTrail = !!trl && random() < (trl.ratio != null ? trl.ratio : 1);
          const base = {
            volx0, voly0, volz0, volxC, volyC, volzC,
            fx0, fy0, fz0, fxC, fyC, fzC,
            sd, noi0, noiC, lim0, lx0, ly0, vr0,
            tr: hasTrail ? [] : null,
            trailLife: hasTrail ? (trl.lifeMin != null ? trl.lifeMin + random() * ((trl.life || trl.lifeMin) - trl.lifeMin) : (trl.life || 0.5)) : 0,
            trailRand: hasTrail ? random() : 0.5,
            trailColRand1: hasTrail ? random() : 0.5,
            trailColRand2: hasTrail ? random() : 0.5,
            life, age: 0, sizeH, height,
            rotation3:L.rotationXYZ?.map(c=>FXMaterial.evaluateCurve(c,0,random())),
            sourceSize,
            sizeZ:sourceSize[2]*Math.hypot(...(L.transform?.basis?.map(r=>r[2]) || [0,0,1])),
            rot: designPx ? 0 : prefab ? -pick(L.rotation) : random() * Math.PI * 2,
            /* 转速：RotationModule 真值优先（_spinVR），没有真值才退回旧的 ±3 rad/s 抖动 */
            vr: (this._spinVR(L, random) ?? ((random() - 0.5) * 6)),
            /* 翻页起始帧（frames.rand 两常数随机时用；frames.k 走逐帧曲线不要它） */
            frame0: null,
          };
          const dir = prefab ? null : this._shapeUnitVector(L, random);
          /* worldUnits：ShapeModule 的 Box/Sphere 体积是真值（电子流 text/line 层
           * box m_Scale=(18,8,0)/(15,8,0) 世界单位 → 全屏散布），旧非 prefab 路径
           * 只按 6% 屏宽散布，几十颗全叠中心。 */
          const shapeSample = wu3 ? this._shapeSample3D(L, random) : null;
          /* D4 残余（2026-11-22）：worldUnits 分支此前固定「画布中心 + prefab 偏移」，
           * 不消费剧本 Particle Arg3 挂点 ⇒ 二级平层通讯（剧本挂「物品中/左/右-二级」）
           * 整团特效落在全屏正中而不是物品区。与 prefab2D/designPx 两条路径同口径：
           * 层 canvas 原点 = rec.anchor（0~1 舞台比例），再叠加 prefab position 偏移。 */
          const bx = (anch ? anch.x * w : w / 2) + lpX;
          const by = (anch ? anch.y * h : h / 2) - lpY;
          if (designPx) {
            /* 官方 ShapeModule：type=0 Sphere、radius 36.22、scale(4.22,9,1)、
             * radiusThickness 0.2 → 出生点在扁椭球壳上（x±153 / y±326 设计 px）。
             * 这里用「半径 80%~100% 的椭圆环」近似壳，保持顶部一条窄带的观感。 */
            const rx = dpSpread ? dpSpread[0] * designUnit : w * 0.05;
            const ry = dpSpread ? dpSpread[1] * designUnit : h * 0.05;
            const th = random() * Math.PI * 2;
            const rr = 0.8 + 0.2 * random();
            st.born.push(Object.assign(base, {
              x: dpAnchor.x + dpNode.x + Math.cos(th) * rx * rr,
              y: dpAnchor.y + dpNode.y + Math.sin(th) * ry * rr,
              vx: dir.ax * sp * dir.mag, vy: dir.ay * sp * dir.mag,
            }));
          } else if (prefab) {
            const position = L.transform?.position || [0,0,0];
            const sample=this._shapeSample3D(L, random);
            const sourceSpeed=sp/(unit*Math.max(...chain) || 1);
            const motion=project(...sample.direction.map(v=>v*sourceSpeed));
            const offset=project(...sample.position);
            st.born.push(Object.assign(base, {
              /* D16 第四批 coverEmitter：整屏覆盖层出生点固定在画布中心（位置真值
               * 只在 probe 的层中心断言里用；cover 语义=居中铺满）。 */
              x: coverEmit ? w/2 : (anch ? anch.x*w : w/2)+position[0]*unit+offset.x,
              y: coverEmit ? h/2 : (anch ? anch.y*h : h/2)-position[1]*unit+offset.y,
              vx:motion.x,vy:motion.y,
              z:position[2]*unit+offset.z,vz:motion.z,
            }));
          } else if (wu3) {
            st.born.push(Object.assign(base, {
              x: coverEmit ? w/2 : bx + shapeSample.position[0] * u3,
              y: coverEmit ? h/2 : by - shapeSample.position[1] * u3,
              vx: dir.ax * sp * dir.mag, vy: dir.ay * sp * dir.mag,
              z: shapeSample.position[2] * u3,
            }));
          } else if (burstLike) {
            const abx = anch ? anch.x * w : w / 2;
            const aby = anch ? anch.y * h : h / 2;
            st.born.push(Object.assign(base, {
              x: abx + (random() - 0.5) * sw,
              y: aby + (random() - 0.5) * sh,
              vx: dir.ax * sp * dir.mag, vy: dir.ay * sp * dir.mag,
            }));
          } else {
            /* 持续型：全屏散布（雾/雨/火星落点在画面任意处）。
             * 雨/水滴类（_web.streak）：速度真值是 0（游戏里靠 VelocityModule 滚动，
             * 未提取），给一个下落速度（估）—— 静止的雨丝比没有雨更假。 */
            const isStreak = !!(rec.web && rec.web.streak && rec.web.streak[L.node]);
            const fall = isStreak ? h * 0.85 : 0;
            const dv = webDrift[L.node];   // _web.drift：环境流向（蒸汽上升/花瓣飘落…）
            /* worldUnits：按层 shape Box 采点（电子流竖线/字形在 18×8 / 15×8 单位
             * 的 box 里出生），不再全屏均匀随机。 */
            const sx0 = wu3 ? bx + shapeSample.position[0] * u3 : random() * w;
            const sy0 = wu3 ? by - shapeSample.position[1] * u3 : random() * h;
            st.born.push(Object.assign(base, {
              x: sx0, y: sy0,
              z: wu3 ? shapeSample.position[2] * u3 : 0,
              vx: dir.ax * sp * dir.mag + (dv ? dv[0] * w : 0),
              vy: dir.ay * sp * dir.mag + fall + (dv ? dv[1] * h : 0),
              rot: 0, vr: isStreak ? 0 : (this._spinVR(L, random) ?? ((random() - 0.5) * 6)),
            }));
          }
          /* 出生子发射器（Unity type=0）：粒子落地即在出生点 burst 兄弟层 */
          const born = st.born[st.born.length - 1];
          born.look = this._particleLook(L, t - delay, random);
          if (subs.length) fireSubs('birth', born.x, born.y, (born.z || 0) / chanUnit);
        }
      };
      const isSubTarget = rec._subTargets && rec._subTargets.has(key);
      const canEmit = !rec.stopEmitting && !isSubTarget && L.emission !== false;
      /* 层 delay（bundle `ps.startDelay`）：sprite 与 mesh 两条路径早就吃它，
       * emitter 路径一直漏 —— 层没到点就别发射（旧代码只在 cycle/age 偏移里用到，
       * 表现为「延迟层提前开火」）。⚠️ 提取端用 `mm()[1]` 取 startDelay，曲线模式
       * 会被读成 0；真值里带 delay 的层要等提取口径修正后再谈完全还原。 */
      if ((prefab || designPx) && canEmit) {
        const localT=t-(L.delay || 0), previous=st.emissionT ?? -1e-8;
        const duration=L.dur || 1;
        for (const b of L.bursts || []) {
          const first=L.loop ? Math.max(0,Math.floor(previous/duration)) : 0;
          const last=L.loop ? Math.floor(localT/duration) : 0;
          for(let cycle=first;cycle<=last;cycle++) for(let repeat=0;repeat<(b.cycles || 1);repeat++) {
            const when=cycle*duration+(b.time || 0)+repeat*(b.interval || 0);
            if(when>previous && when<=localT && random()<(b.probability ?? 1)) spawn(Math.round(pick(b.count)),true);
          }
        }
        const elapsed=Math.max(0,Math.min(localT,L.loop?localT:duration)-Math.max(0,previous));
        if (L.rateCurve) {
          /* 曲线速率：按 50ms 步长积分 ∫ rate(t) dt（电子流 text 层是 scalar×curve）。 */
          const steps = Math.max(1, Math.ceil(elapsed / 0.05));
          const start = Math.max(0, previous);
          for (let i = 0; i < steps; i += 1) {
            const a = start + (i / steps) * elapsed;
            const b = start + ((i + 1) / steps) * elapsed;
            st.acc += this._rateAt(L, (a + b) / 2) * (b - a);
          }
        } else {
          st.acc += (L.rate?.[0] || 0) * elapsed;
        }
        const n=Math.floor(st.acc);st.acc-=n;if(n)spawn(n,true);
        st.emissionT=localT;
      } else if (L.loop && canEmit) {
        /* 连续补给：dt×rate 个/帧（累积取整）+ 循环 burst（每 dur 一轮 count 个） */
        const dt = Math.min(0.12, Math.max(0, t - st.lastT));
        st.lastT = t;
        st.acc += this._rateAt(L, t - (L.delay || 0)) * dt;
        const count = Math.floor(st.acc + 1e-9);
        st.acc = Math.max(0, st.acc - count);
        if (count) spawn(Math.min(count, cap - st.born.length), false);
        const dur = (L.dur || Math.max(...L.life)) || 1;
        const cyc = Math.floor((t - (L.delay || 0)) / dur);
        if (cyc !== st.cycle) { st.cycle = cyc; spawn(L.count || 0, false); }
      } else if (!prefab && !designPx && !L.loop && canEmit) {
        /* Unity 一次性发射语义：burst(count) 在 t=0 一次性出，rateOverTime 则从 0
         * **持续到系统 duration**（不是"瞬间丢 8 颗"）。旧实现对非 prefab 一次性层
         * 固定 spawn 8，与真值 rate/duration 无关。
         * 只对 worldUnits（AVG 3D 粒子）走连续发射：电子流入场/结束层 rate=30/s、
         * duration=0.5、life 12~20（bundle truth），应为 15+burst 而不是 8。
         * 普通 2D 特效族的大尺寸 sprite 是 CPU 逐粒子画，Unity 密度（雾气 smoke
         * 260/s×1.6s≈416 颗近全屏 quad）浏览器跑不动 —— 该族维持既有目测标定，
         * 密度缺口按「待取证（性能受限）」记录，不在本轮偷换口径。 */
        if (!st.oneShot) {
          st.oneShot = true;
          const hasRate = (L.rate?.[0] || 0) > 0 || !!(L.rateCurve && this._rateAt(L, 0) > 0);
          if (wu3) {
            if (L.count) spawn(L.count, true);
            st.emitT2 = 0;
            st.emitEnd = Math.min(Math.max(0, t - (L.delay || 0)),
              L.dur || Math.max(...(L.life || [1]), 1));
          } else {
            /* D19：旧「一次性固定 8 颗」密度分支（2026-11-20 W4 加 `_web.density`）。
             * 2026-11-22 复核：D16 批 1~4 把 63 族 emitter 层全部切到
             * prefab2D/designPx/worldUnits 真值路由（每族发射量走上面的
             * rate×elapsed 积分 / wu3 分支），本分支在**真实清单上已 0 命中**，
             * `_web.density` 键也随 D16 收口清零；仅作为未来 sizeH 回退族的兜底。
             * 命中时记 rec.legacyOneShotHits 供探针断言「真实 63 族 = 0」。
             * 公式（合成 def 仍可测）：
             *   amount = min(max(count, 8 × density), cap)，density 缺省 1（=旧行为）。 */
            rec.legacyOneShotHits = (rec.legacyOneShotHits || 0) + 1;
            const density = Number(
              (rec.web && rec.web.density && rec.web.density[L.node]) || 0);
            const k = density > 0 ? density : 1;
            spawn(hasRate
              ? Math.min(Math.max(L.count || 0, Math.round(8 * k)), cap)
              : (L.count || 0), true);
          }
        } else if (wu3 && st.emitT2 != null && canEmit) {
          const endT = Math.min(Math.max(0, t - (L.delay || 0)),
            L.dur || Math.max(...(L.life || [1]), 1));
          if (endT > st.emitT2) {
            const dtE = Math.min(0.12, endT - st.emitT2);
            st.acc += this._rateAt(L, t) * dtE;
            while (st.acc >= 1) { st.acc -= 1; spawn(1, true); }
            st.emitT2 = endT;
          }
        }
      }
      /* 重力（D6，2026-11-20，2026-11-22 补 worldUnits 分支）：统一走 `_gravityPx`
       * —— 设计 px 路由 = Physics.gravity × pixelsToUnits × h/720（与 `_sourceGravity`
       * 同量纲）、worldUnits 路由 = ×h/10（AVGCamera 正交 5）；
       * `_web.gravityH` 对 rawUnits/mesh 也生效（此前在 rawUnits 路径是死配置）；
       * 旧 `gravity×9.81×scaleChain×(h/1080)` 只在回退开关下保留（src='legacy'）。
       * 速度/尺寸/forceOL/noise/trails 已改走上面的 chanUnit×chanScale（路由真值单位）。 */
      const sampledGravity = L.gravityCurve && !this.gravityLegacy && !rec.web.gravityLegacy;
      const gcal = this._gravityPx(rec, L, sampledGravity ? 1 : undefined);
      const gravity = gcal.v;
      /* 层记录：探针按 rec.gravitySrc / rec.gravityPx 断言（等价于层上的
       * data-gravity-source / data-gravity-px）；分支与数值都能从记录里看出来，
       * 也写一份到宿主元素的 data-gravity-sources 供 DOM 侧排查。
       * 键用官方层名 L.node（同名层重复时后者覆盖；清单里同名层重力一致）。 */
      const gName = L.node || this._layerKey(L);
      rec.gravitySrc[gName] = gcal.src;
      rec.gravityPx[gName] = gcal.px * (sampledGravity ? FXMaterial.evaluateCurve(L.gravityCurve, 0) : 1);
      if (!emitOnly && rec.el && rec.el.dataset) {
        rec.el.dataset.gravitySources = Object.keys(rec.gravitySrc)
          .map((k) => k + ':' + rec.gravitySrc[k]).join(',');
      }
      const age0 = t - (L.delay || 0);
      /* mask 流程层 / 无真 alpha 贴图（mask_/line_/glow_ 家族导出 alpha 全不透明，
       * 形状只在亮度里）按 startColor 亮度定混合：亮色加法、暗色普通；
       * 粒子贴图同样走亮度→alpha 转换 —— 直接画原图会把每个粒子画成黑/白方块。 */
      const texProp = L.material && L.material.texProp;
      const isMask = !!texProp && texProp !== '_MainTex';
      const conv = !emitOnly && (isMask || !this._hasAlpha(L.tex, img));
      const rgbL = (L.color && L.color.slice(0, 3)) || [1, 1, 1];
      /* P8：同 sprite 路径 —— 材质 _BlendMode 真值优先（304 层受益），见 _blendAdd。
       * P7：emitter 普通层的 _Brightness（color 传 null 只提亮不染色，
       * 保持「粒子不做 startColor 染色」的既有口径）。 */
      const add = this._blendAdd(L, conv, rgbL);
      const brightE = Math.max(0, L.material?._Brightness ?? 1);
      if (!emitOnly) {
        ctx.save();
        ctx.globalCompositeOperation = add ? 'lighter' : 'source-over';
      }
      const tw = img.width / (L.cols || 1);
      const th = img.height / (L.rows || 1);
      /* 雨/瀑布类：水滴贴图拉成竖向细条（_web.streak 按层名开关，估） */
      const streakW = (rec.web && rec.web.streak && rec.web.streak[L.node]) ? 0.18 : 1;
      const rgb255 = rgbL.map((v) => Math.round(Math.max(0, Math.min(1, v)) * 255));
      /* 拖尾画在粒子下面：按 TrailModule.material 走 DXBC 渲染（降级才走 2D 线条）；
       * 死亡粒子且 dieWithParticles=false 的尾线由 deadTrails 继续画到过期。 */
      const rawTrail = rec.rawMaterialFrame && trl && !!(trl.material?.raw || L.material?.raw)
        && typeof this._rawMaterials?.drawTrail === 'function';
      const evalTrailColor = (grad, timeVal, rnd) => {
        if (!grad || grad.m == null) return [1, 1, 1, 1];
        return minMaxGradient(grad, Math.max(0, Math.min(1, timeVal)), rnd ?? 0.5);
      };
      const drawTrail = (pts, meta) => {
        if (!pts || pts.length < 2) return;
        const life = meta.trailLife || trl.life || 0.5;
        const cutoff = t - life;
        let startIdx = 0;
        while (startIdx < pts.length - 1 && pts[startIdx + 1].t < cutoff) startIdx++;
        const slice = [];
        if (startIdx < pts.length - 1 && pts[startIdx].t < cutoff) {
          const p0 = pts[startIdx], p1 = pts[startIdx + 1];
          const f = p1.t > p0.t ? Math.max(0, Math.min(1, (cutoff - p0.t) / (p1.t - p0.t))) : 1;
          slice.push({ x: p0.x + (p1.x - p0.x) * f, y: p0.y + (p1.y - p0.y) * f, t: cutoff });
          for (let i = startIdx + 1; i < pts.length; i++) slice.push(pts[i]);
        } else {
          for (let i = startIdx; i < pts.length; i++) slice.push(pts[i]);
        }
        if (meta.head && Math.hypot(meta.head.x - slice[slice.length - 1].x, meta.head.y - slice[slice.length - 1].y) > 0.1) {
          slice.push({ x: meta.head.x, y: meta.head.y, t });
        }
        if (slice.length < 2) return;
        if (rawTrail) {
          // arcDist from newest head (slice[last] => u=0) to oldest tail (slice[0] => u=1)
          const dists = new Array(slice.length).fill(0);
          for (let i = slice.length - 2; i >= 0; i--) {
            dists[i] = dists[i + 1] + Math.hypot(slice[i + 1].x - slice[i].x, slice[i + 1].y - slice[i].y);
          }
          const totalLen = dists[0];
          if (totalLen <= 0.1) return;
          const inh = trl.inheritParticleColor ? (meta.pColor || L.color || [1, 1, 1, 1]) : [1, 1, 1, 1];
          const lifeCol = evalTrailColor(trl.colorOverLifetime, meta.k ?? 0, meta.colRand1);
          const mulW = unitTrail * (trl.sizeAffectsWidth ? (meta.sizeScale ?? 1) : 1);
          const vertPts = [];
          for (let i = 0; i < slice.length; i++) {
            const u = dists[i] / totalLen;
            const posCol = evalTrailColor(trl.colorOverTrail, u, meta.colRand2);
            const segFade = meta.dead ? Math.max(0, 1 - Math.max(0, t - slice[i].t) / life) : 1;
            const wPt = trl.widthCurve
              ? FXMaterial.evaluateCurve(trl.widthCurve, u, meta.widthRand) * mulW
              : trailW * (trl.sizeAffectsWidth ? (meta.sizeScale ?? 1) : 1);
            vertPts.push({
              x: slice[i].x, y: slice[i].y, u, w: Math.max(0.5, wPt),
              color: [
                inh[0] * lifeCol[0] * posCol[0],
                inh[1] * lifeCol[1] * posCol[1],
                inh[2] * lifeCol[2] * posCol[2],
                (trl.inheritParticleColor ? meta.a : (lifeCol[3] * fk * this._effectAlpha(rec, L) * this._layerGain(rec, L)))
                  * posCol[3] * segFade,
              ],
            });
          }
          if (this._rawDrawTrail(rec, L, {
            pts: vertPts, z: (meta.z || 0) / chanUnit, time: frameTime,
            age: meta.k ?? 0, random: meta.sd ?? 0.5,
          })) return;
        }
        for (let i = 1; i < slice.length; i++) {
          const segAge = t - slice[i].t;
          if (segAge > life) continue;
          ctx.strokeStyle = `rgba(${rgb255[0]},${rgb255[1]},${rgb255[2]},`
            + (Math.max(0, meta.a * (1 - segAge / life))).toFixed(3) + ')';
          ctx.lineWidth = trailW;
          ctx.beginPath();
          ctx.moveTo(slice[i - 1].x, slice[i - 1].y);
          ctx.lineTo(slice[i].x, slice[i].y);
          ctx.stroke();
        }
      };
      if (trl && st.deadTrails.length) {
        if (!emitOnly) for (const d of st.deadTrails) drawTrail(d.pts, d);
        st.deadTrails = st.deadTrails.filter((d) =>
          d.pts.length > 1 && t - d.pts[d.pts.length - 1].t < (d.trailLife || trl.life || 0.5));
      }
      /* 逐帧步长：用**真实** dt（前一帧到这一帧的秒数），与发射量口径一致。
       * 旧代码写死 `1/60`，于是 120Hz 屏上粒子的寿命按真实秒算只剩一半
       * （life 0.35s → 0.175s）、30Hz 屏上翻一倍 —— 而同一段代码里的发射量
       * 用的是真实 dt（`:1038` 的 `Math.min(0.12, t - st.lastT)`），
       * 寿命与补给率口径不一致时，粒子数 ∝ life × rate 也会跟着错。
       * 逐**层**记账（不是逐特效）：同一特效的多个层在同一帧里各画各的，
       * 共用一份 lastFrameT 会让第一层把 delta 吃掉、其余层拿到 0。
       * clamp 到 [0, 0.12]：切后台回来的一帧可能隔着几秒，不许把粒子一次性跳死。 */
      const dtFrame = Math.min(0.12, Math.max(0, t - (st.lastFrameT != null ? st.lastFrameT : t - 1 / 60)));
      st.lastFrameT = t;
      st.lastDt = dtFrame;      // 供探针读「这一步用了多大的 dt」（证明不是写死的 1/60）
      for (const p of st.born) {
        if (age0 < 0) continue;
        const dt = dtFrame;
        p.age += dt;
        const k = p.age / p.life;
        if (k >= 1) {
          /* 死亡子发射器（Unity type=1）：只触发一次，死后线段移交 deadTrails */
          if (!p.dead) {
            p.dead = true;
            if (subs.length) fireSubs('death', p.x, p.y, (p.z || 0)/chanUnit);
            if (p.tr && p.tr.length > 1 && trl && trl.dieWithParticles === false) {
              st.deadTrails.push({
                pts: p.tr, a: p.lastA || 0.5, k: 1, z: p.z || 0,
                trailLife: p.trailLife || trl.life || 0.5,
                widthRand: p.trailRand, colRand1: p.trailColRand1, colRand2: p.trailColRand2,
                sd: p.sd, pColor: p.lastPColor, dead: true,
              });
            }
          }
          continue;
        }
        /* 逐帧积分：重力 + forceOL 加速度 + noise 扰动 → velOL 随生命求值 →
         * limitVel 对合速度软收敛 → 位置推进 → rotBySpeed 定转速 */
        const gravityStep = dt * (sampledGravity
          ? FXMaterial.evaluateCurve(L.gravityCurve, k, p.look?.gravityRandom)
          : 1);
        p.vx += gravity[0] * gravityStep;
        p.vy += gravity[1] * gravityStep;
        p.vz = (p.vz || 0) + gravity[2] * gravityStep;
        if (fol) {
          const fxv = (p.fxC ? _interp(p.fxC.k, k) * p.fxC.mul : p.fx0) * folUnit;
          const fyv = (p.fyC ? _interp(p.fyC.k, k) * p.fyC.mul : p.fy0) * folUnit;
          if(prefab){
            const fz=p.fzC?_interp(p.fzC.k,k)*p.fzC.mul:p.fz0 || 0;
            const force=(fol.world?worldVector:project)(fxv/(folUnit || 1),fyv/(folUnit || 1),fz);
            p.vx+=force.x*dt;p.vy+=force.y*dt;p.vz=(p.vz || 0)+force.z*dt;
          }else{
            const fz=p.fzC?_interp(p.fzC.k,k)*p.fzC.mul:p.fz0 || 0;
            p.vx += fxv * dt;p.vy += fyv * dt;
            /* P13：2D 非 prefab 路径此前丢掉 forceOL.z；补上（2D 舞台多数不可见，
             * 但数据链完整，3D/深度排序路径不再被截断）。 */
            p.vz = (p.vz || 0) + fz * folUnit * dt;
          }
        }
        if (noi) {
          const rawAmp = (p.noiC ? _interp(p.noiC.strengthK, k) * (p.noiC.mul != null ? p.noiC.mul : 1) : p.noi0) * noiUnit;
          /* D8②：damping=true（59/59 层）→ Unity 语义：噪声幅度随粒子年龄线性
           * 衰减 amp *= 1-age/lifetime（k 已是 age/life 归一化）。非 damping 层
           * damp 恒 1（旧行为），探针两档都断言。 */
          const damp = noi.damping === true ? Math.max(0, 1 - k) : 1;
          /* D8②：separateAxes=true 时 strength 逐轴（X/Y/Z），否则三轴同幅。
           * 注意采样偏移仍逐轴不同——Unity noise 是 3D 向量场，separateAxes
           * 只切强度分量，不代表三轴同相位（59/59 层为 false）。 */
          const sep = noi.separateAxes === true;
          const ampX = rawAmp * damp;
          const ampY = (sep ? (this._noiseAxisAmp(noi, 'y', k, p, noiUnit) ?? rawAmp) : rawAmp) * damp;
          const ampZ = (sep ? (this._noiseAxisAmp(noi, 'z', k, p, noiUnit) ?? rawAmp) : rawAmp) * damp;
          /* Unity NoiseModule = 3D Perlin 场，采样点 = 粒子位置（世界单位）
           * × frequency + scroll×t；octaves 叠加。旧实现只看时间，粒子同相位抖。
           * D8③：坐标换算统一到 D6 的 h/720×pixelsToUnits 口径（_noiseToWorld），
           * 不再用 `0.01/unit` 把 1/1080 混进噪声空间频率。
           * octaves 实测全 1 → _fbm3 单倍频退化，不人为造多倍频。 */
          const freq = Math.max(0.0001, Number(noi.freq) || 0.5);
          const scroll = Number(noi.scroll) || 0;
          const oct = Math.max(1, Math.min(4, Number(noi.octaves) || 1));
          const toWorld = this._noiseToWorld(rec);
          /* D8 记录（探针用）：该层 noise 采样坐标换算系数。真值两档：
           * 设计 px 路由 = 720/(h×pixelsToUnits)（=7.2/h）、worldUnits = 10/h；
           * 旧实现 10.8/h（1.5×）已随 D8③ 收敛。 */
          rec.noiseWorld[this._layerKey(L)] = toWorld;
          const wx = (p.x || 0) * toWorld + scroll * t;
          const wy = (p.y || 0) * toWorld;
          const wz = (p.z || 0) * toWorld;
          const nx = _fbm3(wx * freq, wy * freq, wz * freq, oct);
          const ny = _fbm3(wx * freq + 31.7, wy * freq + 11.3, wz * freq + 7.1, oct);
          const nz = _fbm3(wx * freq - 17.9, wy * freq + 23.1, wz * freq - 5.3, oct);
          p.vx += nx * ampX * dt;
          p.vy += ny * ampY * dt;
          /* P13：noise.z 不再按 prefab 截断；2D 路径也写进 p.vz。 */
          p.vz = (p.vz || 0) + nz * ampZ * dt;
        }
        const velocity = (prefab && vol?.world?worldVector:project)(p.volxC ? _interp(p.volxC.k,k)*p.volxC.mul : p.volx0,
          p.volyC ? _interp(p.volyC.k,k)*p.volyC.mul : p.voly0,
          p.volzC ? _interp(p.volzC.k,k)*p.volzC.mul : p.volz0 || 0);
        const volx=velocity.x, voly=velocity.y;
        if (lim) {
          if (lim.separateAxis) {
            if (p.lx0 != null && Math.abs(p.vx + volx) > p.lx0) {
              p.vx *= 1 + (p.lx0 / Math.abs(p.vx + volx) - 1) * (lim.dampen != null ? lim.dampen : 1);
            }
            if (p.ly0 != null && Math.abs(p.vy + voly) > p.ly0) {
              p.vy *= 1 + (p.ly0 / Math.abs(p.vy + voly) - 1) * (lim.dampen != null ? lim.dampen : 1);
            }
          } else {
            const limv = lim.limitK
              ? _interp(lim.limitK, k) * (lim.mul != null ? lim.mul : 1) : p.lim0;
            if (limv != null && limv > 0) {
              const sp2 = Math.hypot(p.vx + volx, p.vy + voly);
              if (sp2 > limv) {
                const kk = 1 + (limv / sp2 - 1) * (lim.dampen != null ? lim.dampen : 1);
                p.vx *= kk;
                p.vy *= kk;
              }
            }
          }
          if (lim.drag) {
            const d = Math.max(0, 1 - lim.drag * dt);
            p.vx *= d;
            p.vy *= d;
          }
        }
        p.x += (p.vx + volx) * dt;
        p.y += (p.vy + voly) * dt;
        p.z=(p.z || 0)+((p.vz || 0)+(velocity.z || 0))*dt;
        let vrEff = p.vr;
        if (rbs) {
          const spdW = Math.hypot(p.vx, p.vy) / (chanUnit * chanScale);
          const lo = (rbs.rng || [0, 1])[0], hi = (rbs.rng || [0, 1])[1];
          const f = hi > lo ? Math.min(1, Math.max(0, (spdW - lo) / (hi - lo))) : 1;
          vrEff = rbs.rotK
            ? _interp(rbs.rotK, f) * (rbs.mul != null ? rbs.mul : 1)
            : (p.vr0 != null ? p.vr0 : p.vr);
        }
        p.rot += vrEff * dt;
        if(p.rotation3)p.rotation3[2]+=vrEff*dt;
        const x = p.x, y = p.y;
        /* 非 prefab 的粒子 shader 同样乘材质 `_MainColor`；旧 sprite 路径只乘
         * `L.color`，电子流的 line 层白色顶点色会把蓝线画成白线。 */
        if (emitOnly && !p.tr) continue;
        const fallbackAlpha = prefab || L.material?.raw ? 1 : 1 - k;
        const particleColor = this._particleColor(L, p.look, k, fallbackAlpha);
        const tintColor = prefab ? particleColor || L.color : this._matColor(L, particleColor || undefined);
        const rawParticle = rec.rawMaterialFrame && L.material?.raw;
        const alpha = particleColor
          ? (rawParticle ? particleColor[3] : tintColor[3])
          : (L.alphaOL?.length >= 2 ? _interp(L.alphaOL, k) : fallbackAlpha) * (tintColor?.[3] ?? 1);
        const a = alpha * fk * this._effectAlpha(rec,L) * this._layerGain(rec, L);
        p.lastA = a;
        p.lastPColor = particleColor || L.color;
        if (p.tr && trailW > 0) {
          const last = p.tr[p.tr.length - 1];
          if (!last || Math.hypot(x - last.x, y - last.y) >= minVtxDist) {
            p.tr.push({ x, y, t });
            const cut = t - (p.trailLife || trl.life || 0.5);
            while (p.tr.length > 2 && p.tr[1].t < cut) p.tr.shift();
            if (p.tr.length > 512) p.tr.shift();
          }
        }
        if (emitOnly) continue;
        const scales = this._particleSize(L, p.look, k);
        const [scaleX, scaleY, scaleZ] = scales;
        const world3D = (stretched || wu3) && !prefab;
        let dh = ((designPx || world3D || prefab) ? p.height : p.sizeH) * scaleY;
        let dw = p.sizeH * scaleX * widthScale
          * (designPx || world3D ? 1 : (prefab ? 1 : (tw / th) * streakW));
        [dw, dh] = this._clampMaxSize(L, dw, dh, w, h);
        /* D16 第四批修复（2026-11-21 夜视仪 mask 暗角回归）：coverEmitter 族（监牢等）
         * 仍保留精确铺满舞台，夜视仪等按 m_MaxParticleSize 真值钳制走上面统一分支。 */
        if (coverEmit) {
          dw = w; dh = h;
        }
        if (trl && p.tr) {
          drawTrail(p.tr, {
            a, k, z: p.z || 0, head: { x, y }, trailLife: p.trailLife || trl.life || 0.5,
            widthRand: p.trailRand, colRand1: p.trailColRand1, colRand2: p.trailColRand2,
            sd: p.sd, pColor: particleColor || L.color, sizeScale: Math.max(scaleX, scaleY), dead: false,
          });
        }
        if (L.renderer?.mode === 5 || a <= 0.003 || dw < 0.5 || (!stretched && dh < 0.5)) continue;
        ctx.globalAlpha = Math.max(0, Math.min(1, a));
        /* 翻页：emitter 路径是**逐粒子**的，按每颗粒子自己的生命进度求真值帧
         * （frames.rand 的两常数随机也是逐粒子各掷一次，见 _frameIndex）。 */
        const fidx = this._frameIndex(L, Math.max(0, Math.min(1, k)), p, random);
        if(rawParticle){
          let rotation=p.rot;
          if(stretched){
            const vx=p.vx+volx,vy=p.vy+voly;
            if(Math.hypot(vx,vy)>1e-5)rotation=Math.atan2(vy,vx)-Math.PI/2;
            dh=dh*Math.abs(L.renderer.lengthScale || 1)+Math.hypot(vx,vy)*Math.abs(L.renderer.velocityScale || 0);
          }
          if(this._rawDraw(rec,L,{x,y,w:dw,h:dh,z:(p.z || 0)/chanUnit,rotation,rotationXYZ:p.rotation3,
            uvRotate:stretched && !!rec.web.unityStreams,
            meshSize:p.sourceSize?.map((v,i)=>v*scales[i]),sizeZ:(p.sizeZ || 1)*scaleZ,
            frame:fidx,alpha:a,particleColor,time:frameTime,age:k,random:p.sd}))continue;
        }
        const spr = prefab ? this._materialSprite(L,img,fidx,frameTime,add,particleColor) : conv
          ? this._maskSprite(L.tex, img, tintColor, L.cols || 1, L.rows || 1, fidx, brightE)
          : this._tintedSprite(L.tex,img,tintColor,L.cols||1,L.rows||1,fidx,add,brightE);
        if(!spr)continue;
        const single = spr !== img;               // mask 版已是裁好的单帧
        const sx = single ? 0 : (fidx % (L.cols || 1)) * tw;
        const sy = single ? 0 : Math.floor(fidx / (L.cols || 1)) * th;
        const sw = single ? spr.width : tw, sh = single ? spr.height : th;
        let angle=p.rot;
        if(stretched) {
          // Stretched billboard follows velocity; lengthScale is signed in these
          // prefabs. Its magnitude controls length, sign flips the UV direction.
          const vx=p.vx+volx,vy=p.vy+voly;
          if(Math.hypot(vx,vy)>1e-5)angle=Math.atan2(vy,vx)-Math.PI/2;
          dh=Math.abs(dh*(L.renderer.lengthScale || 1))
            +Math.hypot(vx,vy)*Math.abs(L.renderer.velocityScale || 0);
        }
        if (angle || stretched) {
          ctx.save();
          ctx.translate(x, y);
          ctx.rotate(angle);
          if(stretched && L.renderer?.lengthScale<0)ctx.scale(1,-1);
          ctx.drawImage(spr, sx, sy, sw, sh, -dw / 2, -dh / 2, dw, dh);
          ctx.restore();
        } else {
          ctx.drawImage(spr, sx, sy, sw, sh, x - dw / 2, y - dh / 2, dw, dh);
        }
      }
      if (!emitOnly) ctx.restore();
      if (st.born.some(p => p.dead)) st.born = st.born.filter(p => !p.dead);
    }

    /* 子发射器事件（2026-10-10）：在出生/死亡事件点 burst 目标层 ——
     * 速度/尺寸/生命用目标层自己的真值，方向径向随机（burst 语义）。
     * 目标层的自主发射已在 _utageEmitter 压掉，这里就是它唯一的粒子来源。
     * 经此路径出生的粒子带 velOL 发射时定值；不再触发链式 birth（见方法头注释）。 */
    _subEmit(rec, node, x, y, z = 0, time = 0) {
      const S = rec.def.layers.find((l) => this._layerKey(l) === node);
      if (!S) return;
      let stS = rec.parts.get(this._layerKey(S));
      if (!stS) {
        stS = { born: [], acc: 0, lastT: 0, cycle: -1, oneShot: true, deadTrails: [] };
        rec.parts.set(this._layerKey(S), stS);
      }
      const h = rec.h;
      /* D16 第四批：子发射器目标层同样吃 `_web.particleCap` fill 预算（蓝蝴蝶全屏
       * hudie02/2_Hudie 的 birth 事件会在 2.5s 内叠出数百张 200~475px 蝴蝶 quad，
       * 实测峰值 1s rAF 5~19；命中 cap 后几何/位置/速度仍是真值，只限同层存活数）。 */
      const fillCapS = rec.web && rec.web.particleCap
        && (rec.web.particleCap[S.node] || rec.web.particleCap['*']);
      const cap = Math.min(S.maxParticles > 0 ? S.maxParticles : 500, 2000,
        fillCapS > 0 ? fillCapS : 2000);
      const unit = h*((rec.web.rawUnits || S.mesh) ? 1/720 : this._unitK());
      const chain = S.scaleChain || [1, 1];
      /* D16 第四批：子发射器目标层也按**族/层真值路由**换算尺寸（此前只认
       * prefab2D/mesh，worldUnits/designPx 族的目标层会得到 height=0 与 sizeH 屏高口径）。
       * 蓝蝴蝶全屏 hudie02 的 birth 子发射器 → lizi_H×2（scalingMode=0 链 503 ⇒ 设计 px）。 */
      const luS = this._layerUnits(rec, S);
      const wuFamS = !!(rec.web.worldUnits && !rec.web.prefab2D);
      const prefab = luS ? false : (!!rec.web.prefab2D || (!!S.mesh && !wuFamS));
      const designPxS = luS === 'design' ? true : luS === 'world' ? false
        : !!(rec.web.designPx && !rec.web.prefab2D && !S.mesh);
      const wu3S = luS === 'world' ? true : luS === 'design' ? false : wuFamS;
      const nscS = this._nodeScale(S);
      const u3S = wu3S ? this._worldUnitK(rec) : 0;
      const designUnitS = h / ((globalThis.UTAGE && UTAGE.DESIGN_H) || 720);
      /* D6 残余（2026-11-22）：子发射器速度/坐标同样按路由真值单位换算（与
       * `_utageEmitter` 的 chanUnit 同口径）。蓝色蝴蝶全屏 hudie02 → lizi_H×2
       * 是 designPx 目标层：旧实现速度落 `unit`(h/1080)×chain ⇒ 慢 1.5×
       * （chain=503.182 时 261.9→392.8 px/s @h=562）。 */
      const chanUnitS = designPxS ? designUnitS : wu3S ? u3S : unit;
      const chanScaleS = wu3S ? Math.max(...nscS) : Math.max(chain[0], chain[1]);
      const namedSpeed = !rec.web.rawUnits && rec.web.speedH && rec.web.speedH[S.node];
      const speedH = namedSpeed
        ? [namedSpeed[0] * h, namedSpeed[1] * h]
        : wu3S
          ? [Math.min(...S.speed) * Math.abs(nscS[0]) * u3S,
             Math.max(...S.speed) * Math.abs(nscS[1]) * u3S]
          : designPxS
            ? [Math.min(...S.speed) * Math.abs(chain[0]) * designUnitS,
               Math.max(...S.speed) * Math.abs(chain[1]) * designUnitS]
            : [Math.min(...S.speed) * Math.max(chain[0], chain[1]) * unit,
               Math.max(...S.speed) * Math.max(chain[0], chain[1]) * unit];
      const volS = S.velocityOL || null;
      const volPick = (r) => r && r.c
        ? (r.c[0] + Math.random() * (r.c[1] - r.c[0])) : 0;
      const n = Math.max(1, Math.min(S.count || 0, 24));
      for (let i = 0; i < n && stS.born.length < cap; i++) {
        const a = Math.random() * Math.PI * 2;
        const sp = speedH[0] + Math.random() * Math.max(0, speedH[1] - speedH[0]);
        const life = this._pick(S.life,1);
        const size=this._pick(S.size,1);
        const sourceSize=[size,S.sizeY?this._pick(S.sizeY,size):size,S.sizeY?this._pick(S.sizeXYZ?.[2],size):size];
        const sizeH = designPxS ? size * Math.abs(chain[0]) * designUnitS
          : wu3S ? size * Math.abs(nscS[0]) * u3S
          : prefab ? size * Math.abs(chain[0]) * unit
          : this._layerSizeH(rec, S) * h * (0.6 + Math.random() * 0.8);
        const height = designPxS ? this._pick(S.sizeY, size) * Math.abs(chain[1]) * designUnitS
          : wu3S ? this._pick(S.sizeY, size) * Math.abs(nscS[1]) * u3S
          : prefab ? this._pick(S.sizeY, size) * Math.abs(chain[1]) * unit
          : sizeH;
        stS.born.push({
          x, y,z:z*chanUnitS,vz:0,
          vx: Math.cos(a) * sp, vy: Math.sin(a) * sp,
          volx0: volS ? volPick(volS.x) : 0, voly0: volS ? volPick(volS.y) : 0, volz0:volS ? volPick(volS.z):0,
          volxC: null, volyC: null,
          fx0: 0, fy0: 0, fxC: null, fyC: null,
          sd: Math.random(), noi0: 0, noiC: null, lim0: null, lx0: null, ly0: null, vr0: null,
          tr: null,
          life, age: 0, sizeH, height,
          look: this._particleLook(S, time - (S.delay || 0), Math.random),
          rotation3:S.rotationXYZ?.map(c=>FXMaterial.evaluateCurve(c,0,Math.random())),sourceSize,
          sizeZ:sourceSize[2]*Math.hypot(...(S.transform?.basis?.map(r=>r[2]) || [0,0,1])),
          rot: (designPxS || wu3S) ? 0 : prefab ? -this._pick(S.rotation) : Math.random()*Math.PI*2,
          vr:this._spinVR(S) ?? 0,
          frame: (S.cols || 1) * (S.rows || 1) > 1
            ? Math.floor(Math.random() * (S.cols || 1) * (S.rows || 1)) : 0,
        });
      }
    }

    /* `_web.alpha`：整个特效的**全局亮度档**（build_fx_manifest.py 的 WEB_CALIBRATION
     * 逐名字给，63 个里 62 个带）。它此前**只有速度线 mesh 路径读**（:588），sprite 与
     * emitter 两条路径都写死 `: 1` —— 也就是 62 个特效 / 434 层的校准档位全部被丢弃
     * （全屏覆盖类吃这个档：崩塌落石 0.3、雾气 0.5、坍塌风暴 0.8…）。
     * 逐层点名压 alpha 的 `_web.layerAlpha` 是另一个键，作用在同一条 alpha 上。 */
    _webAlpha(rec, fallback = 1) {
      const w = rec.web || {};
      const v = Number(w.alpha);
      return Number.isFinite(v) ? Math.max(0, Math.min(1, v)) : fallback;
    }

    /* Serialized RotationModule curves are already radians/second, just like
     * InitialModule.startRotation and RotationBySpeedModule. Disabled modules
     * retain editor defaults in the bundle and must not rotate particles. */
    _spinVR(L, random = Math.random) {
      if (L.spinEnabled === false) return 0;
      const sp = L.spin;
      if (!sp || sp.length < 2) return null;
      const lo = Number(sp[0]) || 0;
      const hi = Number(sp[1]);
      const radians=Number.isFinite(hi) ? lo + random() * (hi - lo) : lo;
      // Older manifest entries lack the enable flag. Keep their previous visual
      // calibration until that family is regenerated from its prefab.
      return L.spinEnabled === undefined ? radians*Math.PI/180 : radians;
    }

    /** Original 3D shape dimensions and local axes. */
    _shapeSample3D(L, random = Math.random) {
      const s=L.shape3D;
      if(!s?.enabled)return {position:[0,0,0],direction:[0,0,1]};
      const type=s.type,r=s.radius?.value ?? 1,thickness=s.radiusThickness ?? 1;
      const phi=random()*Math.PI*2,z=random()*2-1,side=Math.sqrt(Math.max(0,1-z*z));
      const unit=[side*Math.cos(phi),side*Math.sin(phi),z];
      let position=[0,0,0],direction=[0,0,1];
      if(type<=3){
        const inner=1-thickness,rad=r*Math.cbrt(inner**3+random()*(1-inner**3));
        if(type===2 || type===3)unit[2]=Math.abs(unit[2]);
        const radius=type===1 || type===3?r:rad;
        position=unit.map(v=>v*radius);direction=unit;
      }else if([4,7,8,9].includes(type)){
        const angle=(s.angle || 0)*Math.PI/180,depth=type>=8?random()*(s.length || 0):0;
        const radius=(r+depth*Math.tan(angle))*Math.sqrt((1-thickness)**2+random()*(1-(1-thickness)**2));
        position=[radius*Math.cos(phi),radius*Math.sin(phi),depth];
        const tilt=Math.atan2(radius,r/Math.max(1e-8,Math.tan(angle)));
        direction=[Math.sin(tilt)*Math.cos(phi),Math.sin(tilt)*Math.sin(phi),Math.cos(tilt)];
      }else if([5,15,16].includes(type)){
        position=[random()-.5,random()-.5,random()-.5];
        if(type>=15){const axis=Math.floor(random()*3);position[axis]=random()<.5?-.5:.5;
          if(type===16)position[(axis+1+Math.floor(random()*2))%3]=random()<.5?-.5:.5;}
      }else if(type===10 || type===11){
        const radius=type===11?r:r*Math.sqrt(random());position=[radius*Math.cos(phi),radius*Math.sin(phi),0];
        direction=[Math.cos(phi),Math.sin(phi),0];
      }else if(type===12)position=[(random()*2-1)*r,0,0];
      else if(type===18)position=[random()-.5,random()-.5,0];
      const rotation=s.m_Rotation || {},scale=s.m_Scale || {},offset=s.m_Position || {};
      const rotate=v=>{
        let [x,y,z]=v;const rx=(rotation.x || 0)*Math.PI/180,ry=(rotation.y || 0)*Math.PI/180,rz=(rotation.z || 0)*Math.PI/180;
        let a=x*Math.cos(rz)-y*Math.sin(rz),b=x*Math.sin(rz)+y*Math.cos(rz);x=a;y=b;
        a=y*Math.cos(rx)-z*Math.sin(rx);b=y*Math.sin(rx)+z*Math.cos(rx);y=a;z=b;
        return [x*Math.cos(ry)+z*Math.sin(ry),y,-x*Math.sin(ry)+z*Math.cos(ry)];
      };
      position=rotate(position.map((v,i)=>v*(scale['xyz'[i]] ?? 1))).map((v,i)=>v+(offset['xyz'[i]] || 0));
      direction=rotate(direction);
      const spread=s.randomDirectionAmount || 0;
      direction=direction.map((v,i)=>v*(1-spread)+unit[i]*spread);
      const norm=Math.hypot(...direction) || 1;
      return {position,direction:direction.map(v=>v/norm)};
    }

    /* ShapeModule 的**有向发射**（bundle 真值，219 层启用）。旧代码从没读过它：
     * 一次性层一律 `angle = random()*2π`（全向圆盘），持续层一律全屏均匀散布 ——
     * 锥形/盒形/球形的发射体积全部丢失。
     * 这里做保守接入：只改**发射方向**，发射**位置**仍用 `_web.spread` 的屏幕占比
     * （那本是目测校准，但它与 bundle 的 shape 分布吻合 —— smoke_uv / 火花 / 电子流
     * 都住方形盒里，所以 spread 不是"补偿"而是同一件事的另一种表达）。
     *   真值分布：Box 89 层 / Sphere 59 / Cone 34 / Circle 13 / ConeVolume 11 /
     *   SingleSidedEdge 8 / BoxShell 5；cone angle 众数 25°（131 层）。
     *   Unity 的 `angle` 是**半角**：方向落在以轴向为轴、半角 angle 的锥内。
     *   2D 平面没有"轴向"可取（发射器在 prefab 里的朝向没有导出），按
     *   「强度落在 cone 内 + 方向在与 cone 相交的平面扇区里均匀」处理：
     *   `mag = speed * cos(θ)`，θ ∈ [-angle, angle]。 */
    _shapeUnitVector(L, random = Math.random) {
      const a = random() * Math.PI * 2;
      const sh = L.shape;
      if (!sh || !sh.enabled) return { ax: Math.cos(a), ay: Math.sin(a), mag: 1 };
      const t = Number(sh.type);
      if (t === 4 || t === 7 || t === 8 || t === 9) {          // Cone / ConeShell / ConeVolume
        const half = Math.max(0, Math.min(90, Number(sh.angle) || 0)) * Math.PI / 180;
        const th = (random() * 2 - 1) * half;
        return { ax: Math.cos(a) * Math.cos(th), ay: Math.sin(a) * Math.cos(th),
                 mag: Math.max(0, Math.cos(th)) };
      }
      if (t === 10) {                                          // Circle：盘内均匀方向
        return { ax: Math.cos(a), ay: Math.sin(a), mag: Math.sqrt(random()) };
      }
      if (t === 12) {                                          // SingleSidedEdge：单侧线
        const th = (random() * 2 - 1) * Math.PI / 2;
        return { ax: Math.cos(th), ay: Math.sin(th), mag: 1 };
      }
      return { ax: Math.cos(a), ay: Math.sin(a), mag: 1 };     // Box / Sphere 族：位置已表达
    }

    /* 贴图翻页（UVModule / TextureSheetAnimation）真值（2026-10-10 接入）。
     * Unity `mode=0` WholeSheet 的语义：`normTime = age/life × curves`，
     * 第 idx 帧 = floor(normTime × frames)，共 `tilesX×tilesY` 帧；
     * `startFrame` 是**归一化**起始帧（× frames 才是帧号）。
     * `frames.rand` = `minMaxState=3` 两常数随机 —— 每颗粒子发射时掷一个**固定**
     * 帧进度（随机起始帧之后不再推进），不是一条时间曲线。
     * 旧实现只取了 tiles，「翻页」整个没做：`frame` 每颗粒子随机一次就冻住，
     * 82 层里 56 层是 `count≤1` 的单发层 ⇒ 整段演出只显示图集里随机一格
     * （爆炸 boom 6×6 只演 1/36）。 */
    _frameIndex(L, p, particle, random = Math.random) {
      const fr = L.frames;
      const total = Math.max(1, (L.cols || 1) * (L.rows || 1));
      if (!fr || total <= 1) {
        return total > 1 ? Math.min(total - 1, Math.floor(p * total)) : 0;
      }
      const frames = Math.max(1, fr.frames || total);
      let t;
      if (fr.rand) {
        // 每颗粒子发射时定值（挂在 tween 对象上，第一次进来时掷）
        if (particle) {
          if (particle.frame0 == null) {
            const [lo, hi] = fr.rand;
            particle.frame0 = lo + random() * (hi - lo);
          }
          t = particle.frame0;
        } else {
          t = (fr.rand[0] + fr.rand[1]) / 2;
        }
      } else if (fr.k && fr.k.length >= 1) {
        const cyc = fr.cycles > 0 ? fr.cycles : 1;
        const u=p*cyc;
        t = _interp(fr.k, u>=1 && Math.abs(u-Math.round(u))<1e-7 ? 1 : ((u%1)+1)%1);
      } else {
        t = p;
      }
      const idx = Math.floor(((fr.start || 0) + t) * frames);
      return Math.max(0, Math.min(total - 1, idx));
    }

    _layerAlpha(L, p) {      let a = (L.color && L.color[3] != null) ? L.color[3] : 1;
      if (L.alphaOL && L.alphaOL.length >= 2) {
        a *= _interp(L.alphaOL, p);
      }
      return a;
    }

    /* 提亮版贴图（速度线）：原始纹理很暗，游戏里 _Brightness=50 推到过曝白。
     * 同时把亮度转成 alpha —— line_080 是**全不透明**的黑底白线，游戏里靠加法混合让黑底
     * 不可见；而 canvas 内部用 'lighter' 只解决层间叠加，canvas 元素本身仍不透明，
     * 黑底会实打实盖住立绘（E99018 实测：整屏立绘被抹掉）。转成 alpha 后黑底才真正透明。
     * 有真 alpha 的贴图（glow_001b 等）保留原 alpha，只提亮 RGB —— 一刀切转亮度会把
     * 软边光斑变成硬边。缓存 key 带上 boost（速度线 radial=2、旧滚动路径=3，各要各的）。 */
    _boostTex(name, img, boost) {
      const key = `${name}|${boost}`;
      const hit = this._boosted.get(key);
      if (hit) return hit;
      if (!img.complete || !img.naturalWidth) return null;
      const cv = document.createElement('canvas');
      cv.width = img.naturalWidth;
      cv.height = img.naturalHeight;
      const c = cv.getContext('2d');
      c.drawImage(img, 0, 0);
      const d = c.getImageData(0, 0, cv.width, cv.height);
      let aMin = 255, aMax = 0;
      for (let i = 3; i < d.data.length; i += 4) {
        const a = d.data[i];
        if (a < aMin) aMin = a;
        if (a > aMax) aMax = a;
      }
      /* 与 _hasAlpha 同判据：下限 ≤128 才算真 alpha（[231,255] 这种实际不透明的
       * 羽化边不算，否则黑底又回来了） */
      const hasAlpha = (aMax - aMin) > 8 && aMin <= 128;
      for (let i = 0; i < d.data.length; i += 4) {
        const r = Math.min(255, d.data[i] * boost);
        const g = Math.min(255, d.data[i + 1] * boost);
        const b = Math.min(255, d.data[i + 2] * boost);
        d.data[i] = r; d.data[i + 1] = g; d.data[i + 2] = b;
        d.data[i + 3] = hasAlpha ? d.data[i + 3] : Math.max(r, g, b);   // 亮度 → alpha
      }
      c.putImageData(d, 0, 0);
      this._boosted.set(key, cv);
      return cv;
    }

    /* 贴图有没有真 alpha（下采样 48×48 看 alpha 分布，缓存）。
     * 导出的 mask_/line_/glow_ 家族一大半 alpha 全 254~255（形状只在亮度里），
     * 这类必须走亮度→alpha，否则就是一块不透明方块。
     * 判据 = 极差 >8 且下限 ≤128：glow_003_a 这类 [231,255] 只是边缘羽化的
     * 「实际不透明」贴图也算无 alpha（它拿真 alpha 路径画出来是深色方块，fx63 左刀光实测）。 */
    _hasAlpha(name, img) {
      const hit = this._alphaOK.get(name);
      if (hit != null) return hit;
      if (!img.complete || !img.naturalWidth) return false; // 未就绪先按「要转换」处理
      const cv = document.createElement('canvas');
      cv.width = 48; cv.height = 48;
      const c = cv.getContext('2d');
      c.drawImage(img, 0, 0, 48, 48);
      const d = c.getImageData(0, 0, 48, 48).data;
      let lo = 255, hi = 0;
      for (let i = 3; i < d.length; i += 4) {
        if (d[i] < lo) lo = d[i];
        if (d[i] > hi) hi = d[i];
      }
      const ok = (hi - lo) > 8 && lo <= 128;
      this._alphaOK.set(name, ok);
      return ok;
    }

    /* 着色 + 翻书帧缓存：multiply 上色后 destination-in 恢复 alpha。
     * additive=true 时再做一步「暗像素归零」：canvas 的 'lighter' 合成会把
     * **alpha 也累加**（plus-lighter），着色后接近黑的像素（mask_20 纯黑着色、
     * 深色 tint 的辉光）颜色没加进画面、alpha 却把整块加满 → 页面上是一块
     * 不透明黑方块（fx63 左刀光实拍）。游戏里加法混合的黑本来就不可见，
     * 亮度低于阈值的像素直接 alpha=0。 */
    /* 非 prefab 的粒子着色 = startColor（顶点色）× 材质 _MainColor；line/电子流
     * 的蓝来自 _MainColor，不能只乘 startColor。 */
    _matColor(L, base = L.color || [1, 1, 1, 1]) {
      const m = L.material || {};
      const mc = m.mainColor || (m.raw && m.raw.values && m.raw.values._MainColor) || [1, 1, 1, 1];
      return [base[0] * mc[0], base[1] * mc[1], base[2] * mc[2],
        base[3] * (mc[3] != null ? mc[3] : 1)];
    }

    _tintedSprite(name, img, color, cols, rows, idx, additive, brightness = 1) {
      const rgb = (color && color.slice(0, 3)) || [1, 1, 1];
      const isWhite = rgb[0] >= 0.99 && rgb[1] >= 0.99 && rgb[2] >= 0.99;
      if (isWhite && !additive && brightness === 1) return img;
      const key = `${name}|${rgb.map((v) => Math.round(v * 255)).join(',')}|${cols}x${rows}|${idx}`
        + `${additive ? '|add' : ''}${brightness !== 1 ? `|b${brightness.toFixed(3)}` : ''}`;
      const hit = this._tinted.get(key);
      if (hit) return hit;
      const tw = img.naturalWidth / cols;
      const th = img.naturalHeight / rows;
      const cv = document.createElement('canvas');
      cv.width = Math.max(1, Math.round(tw));
      cv.height = Math.max(1, Math.round(th));
      const c = cv.getContext('2d');
      c.drawImage(img, (idx % cols) * tw, Math.floor(idx / cols) * th, tw, th, 0, 0, cv.width, cv.height);
      // Multiply unassociated RGB directly. Canvas multiply+destination-in
      // squares soft alpha and fills transparent pixels with the tint color.
      const d=c.getImageData(0,0,cv.width,cv.height);
      for(let i=0;i<d.data.length;i+=4) {
        for(let j=0;j<3;j++)d.data[i+j]*=Math.max(0,rgb[j])*brightness;
        if(additive && Math.max(d.data[i],d.data[i+1],d.data[i+2])<12)d.data[i+3]=0;
      }
      c.putImageData(d,0,0);
      this._cachePut(this._tinted, this._CACHE_CAP.tinted, key, cv);
      return cv;
    }

    /** P17：缓存上限（Map 按插入序逐出最旧；命中会刷新吗 —— Map 没有 touch，
     * 简单 FIFO 对翻书帧缓存足够，别让长本连播攒出几百张 canvas）。 */
    _cachePut(map, cap, key, val) {
      map.set(key, val);
      if (map.size > cap) {
        const oldest = map.keys().next().value;
        map.delete(oldest);
      }
    }

    /** P8（2026-10-25）：层混合模式判定 —— 材质 _BlendMode 真值优先。
     * shader 真值 `Blend SrcAlpha [_BlendMode]`：1=One 加法 → 'lighter'、
     * 10=OneMinusSrcAlpha 普通 → 'source-over'（证据 parsedform_UVAll2.json）。
     * **只对 texProp=_MainTex 的层生效**（UV_Effect 家族 295 层）：流程 shader 层
     * （Mask/Turbulence/Dissolve，9 层）的 shader 不在可验证范围（catalog 无
     * _BlendMode 声明），维持已过目测审计的亮度启发式，不冒险。 */
    _blendAdd(L, conv, rgb) {
      if(L.material?.raw)return L.material.raw.blend.destBlend===1;
      const isMain = !(L.material && L.material.texProp) || L.material.texProp === '_MainTex';
      if (isMain && L.blendSource === 'material') return L.blend === 'add';
      if (conv) return Math.max(rgb[0], rgb[1], rgb[2]) >= 0.5;
      return L.blend === 'add';
    }

    status() {
      return {
        enabled: this.enabled,
        live: [...this.live.keys()],
        kinds: [...new Set([...this.live.values()].map((r) => r.kind))],
      };
    }
  }

  const instance = new StoryFX();
  global.StoryFX = instance;
  global.StoryFXKind = kindOf;
})(typeof globalThis !== 'undefined' ? globalThis : window);
