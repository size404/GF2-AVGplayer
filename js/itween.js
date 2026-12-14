/**
 * itween.js — GF2 内嵌 iTween 的 JS 移植（rAF 补间引擎）
 *
 * 全部公式逐方法反编译自 Assembly-CSharp.dec.dll（HybridCLR IL 已解密），
 * 证据存档 _analyze/il_20260929/：
 *   · iTween_eases.il.txt          —— 32 个缓动函数体
 *   · iTween_punch_elastic.il.txt  —— punch 曲线（AHBJPODPCBA）
 *   · iTween_full.il.txt           —— TweenStart(GBDPMGEFCOM)/loop(GLJIKHEEENO)/
 *                                     KinematicUpdate(MDDEEBAODEA)
 *
 * 关键语义（IL 实证）：
 *   · easeType 枚举（iTween.EaseType 原始顺序，punch=32）：easeInQuad=0、
 *     easeOutExpo=16 … easeInOutElastic=31、punch=32。**缺省（未写 easeType）不是 0**：
 *     iTween 静态构造函数显式 `ldc.i4.s 16` 写默认字段（`_analyze/recon/il_itween_default_ease.txt`
 *     iTween 静态 ctor + 参数解析（MBPJCFAHEMK）「hashtable 无 easetype → 取该字段」分支），
 *     enum 第 16 项 = **easeOutExpo**。（2026-11-18 订正：旧注释按「静态零初始化」
 *     推成 easeInQuad 是错的 —— 那个字段有显式初值。）
 *   · loopType：none/loop/pingPong。Utage.AdvITweenPlayer.OnCompleteTween 每段计数，
 *     正数播指定段数，非正数持续循环（iTweenData.IsEndlessLoop）。
 *   · time 缺省 1s；speed 模式：duration = 距离/speed（此处近似按参数绝对值/1）。
 *   · start 与 delay 参与起播等待，delay 也用于循环间隔。
 *   · Punch/Shake：每帧 offset = f(amp, t)，基址固定，结束回原位（t=0/1 punch=0）。
 *     Shake 每帧随机（GHKJMOJJECK: Random.Range(-amp*(1-t), +amp*(1-t)) 线性收敛）。
 *   · x/y 单位是 Utage 设计像素（pixelsToUnits 除算在引擎侧，网页端由调用方给 px）。
 */
(function (global) {
  'use strict';

  const PI2 = Math.PI * 2;

  /* 33 条缓动曲线，逐 IL 比对过与原版 iTween 形状一致。
   * **统一签名 `(start, delta, t)`，delta = 端点 − 起点，曲线只做归一化形状**：
   * 返回值 = start + delta·shape(t)，shape(0)=0、shape(1)=1（bounce/elastic/back 的
   * 过程形状保留官方回弹）。
   * ⚠ 2026-11-22 订正（A10003 r46）：旧实现混用两种约定 —— 一半函数按原版 iTween 的
   * `(start, end绝对, t)` 写法保留 `e -= s`（调用方却已传入差值），于是
   * ScaleTo 1→1.3 在 25% 处得到 0.9125（应为 1.0375），整段 CG 推近变成拉远。
   * 现在全部函数只吃差值；调用方 `_apply` 传 `x1-x0` 等端差。 */
  const EASE = {
    easeInQuad: (s, e, t) => e * t * t + s,
    easeOutQuad: (s, e, t) => -e * t * (t - 2) + s,
    easeInOutQuad: (s, e, t) => {
      t /= 0.5;
      if (t < 1) return e * 0.5 * t * t + s;
      t -= 1; return -e * 0.5 * (t * (t - 2) - 1) + s;
    },
    easeInCubic: (s, e, t) => e * t * t * t + s,
    easeOutCubic: (s, e, t) => { t -= 1; return e * (t * t * t + 1) + s; },
    easeInOutCubic: (s, e, t) => {
      t /= 0.5;
      if (t < 1) return e * 0.5 * t * t * t + s;
      t -= 2; return e * 0.5 * (t * t * t + 2) + s;
    },
    easeInQuart: (s, e, t) => e * t * t * t * t + s,
    easeOutQuart: (s, e, t) => { t -= 1; return -e * (t * t * t * t - 1) + s; },
    easeInOutQuart: (s, e, t) => {
      t /= 0.5;
      if (t < 1) return e * 0.5 * t * t * t * t + s;
      t -= 2; return -e * 0.5 * (t * t * t * t - 2) + s;
    },
    easeInQuint: (s, e, t) => e * t * t * t * t * t + s,
    easeOutQuint: (s, e, t) => { t -= 1; return e * (t * t * t * t * t + 1) + s; },
    easeInOutQuint: (s, e, t) => {
      t /= 0.5;
      if (t < 1) return e * 0.5 * t * t * t * t * t + s;
      t -= 2; return e * 0.5 * (t * t * t * t * t + 2) + s;
    },
    easeInSine: (s, e, t) => -e * Math.cos(t * (Math.PI / 2)) + e + s,
    easeOutSine: (s, e, t) => e * Math.sin(t * (Math.PI / 2)) + s,
    easeInOutSine: (s, e, t) => -e * 0.5 * (Math.cos(Math.PI * t) - 1) + s,
    easeInExpo: (s, e, t) => e * Math.pow(2, 10 * (t - 1)) + s,
    easeOutExpo: (s, e, t) => e * (-Math.pow(2, -10 * t) + 1) + s,
    easeInOutExpo: (s, e, t) => {
      t /= 0.5;
      if (t < 1) return e * 0.5 * Math.pow(2, 10 * (t - 1)) + s;
      t -= 1; return e * 0.5 * (-Math.pow(2, -10 * t) + 2) + s;
    },
    easeInCirc: (s, e, t) => -e * (Math.sqrt(1 - t * t) - 1) + s,
    easeOutCirc: (s, e, t) => { t -= 1; return e * Math.sqrt(1 - t * t) + s; },
    easeInOutCirc: (s, e, t) => {
      t /= 0.5;
      if (t < 1) return -e * 0.5 * (Math.sqrt(1 - t * t) - 1) + s;
      t -= 2; return e * 0.5 * (Math.sqrt(1 - t * t) + 1) + s;
    },
    linear: (s, e, t) => s + e * t,
    spring: (s, e, t) => {
      t = Math.min(1, Math.max(0, t));
      const v = (Math.sin(t * Math.PI * (0.2 + 2.5 * t * t * t)) *
                 (1 - Math.pow(2, -10 * t)) + t) * (1 + (1.2 * (1 - t)));
      return s + e * v;
    },
    easeInBounce: (s, e, t) => e - EASE.easeOutBounce(0, e, 1 - t) + s,
    easeOutBounce: (s, e, t) => {
      t /= 1;
      if (t < 1 / 2.75) return e * (7.5625 * t * t) + s;
      if (t < 2 / 2.75) { t -= 1.5 / 2.75; return e * (7.5625 * t * t + 0.75) + s; }
      if (t < 2.5 / 2.75) { t -= 2.25 / 2.75; return e * (7.5625 * t * t + 0.9375) + s; }
      t -= 2.625 / 2.75; return e * (7.5625 * t * t + 0.984375) + s;
    },
    easeInOutBounce: (s, e, t) => {
      if (t < 0.5) return EASE.easeInBounce(0, e, t * 2) * 0.5 + s;
      return (EASE.easeOutBounce(0, e, t * 2 - 1) * 0.5 + e * 0.5) + s;
    },
    easeInBack: (s, e, t) => {
      t /= 1;
      return e * t * t * ((1.70158 + 1) * t - 1.70158) + s;
    },
    easeOutBack: (s, e, t) => {
      const k = 1.70158; t -= 1;
      return e * (t * t * ((k + 1) * t + k) + 1) + s;
    },
    easeInOutBack: (s, e, t) => {
      let k = 1.70158; t /= 0.5;
      if (t < 1) { k *= 1.525; return e * 0.5 * (t * t * ((k + 1) * t - k)) + s; }
      t -= 2; k *= 1.525;
      return e * 0.5 * (t * t * ((k + 1) * t + k) + 2) + s;
    },
    easeInElastic: (s, e, t) => {
      const d = e;
      if (t === 0) return s;
      if (t === 1) return s + d;
      const p = 0.3, a = 1;
      const s0 = a < Math.abs(d) ? p / 4 : p / PI2 * Math.asin(Math.min(1, Math.max(-1, d / a)));
      return -(a * Math.pow(2, 10 * (t - 1)) * Math.sin((t - s0) * PI2 / p)) + s;
    },
    easeOutElastic: (s, e, t) => {
      const d = e;
      if (t === 0) return s;
      if (t === 1) return s + d;
      const p = 0.3, a = 1;
      const s0 = a < Math.abs(d) ? p / 4 : p / PI2 * Math.asin(Math.min(1, Math.max(-1, d / a)));
      return a * Math.pow(2, -10 * t) * Math.sin((t - s0) * PI2 / p) + d + s;
    },
    easeInOutElastic: (s, e, t) => {
      const d = e;
      if (t === 0) return s;
      t /= 0.5;
      if (t === 2) return s + d;
      const p = 0.3 * 1.5, a = 1;
      const s0 = a < Math.abs(d) ? p / 4 : p / PI2 * Math.asin(Math.min(1, Math.max(-1, d / a)));
      if (t < 1) {
        return -0.5 * (a * Math.pow(2, 10 * (t - 1)) * Math.sin((t - s0) * PI2 / p)) + s;
      }
      t -= 1;
      return a * Math.pow(2, -10 * t) * Math.sin((t - s0) * PI2 / p) * 0.5 + d + s;
    },
  };

  /* punch 曲线（AHBJPODPCBA 逐 IL）：amp·2^(-10t)·sin(2πt/0.3)，t=0/1 → 0 */
  function punchCurve(amp, t) {
    if (t === 0 || t === 1) return 0;
    const period = 0.3;
    const s = period / PI2 * Math.asin(0);
    return amp * Math.pow(2, -10 * t) * Math.sin((t * 1 - s) * PI2 / period);
  }

  /* 数据里的 ease 名归一：GF2 混用 PascalCase/camelCase（EaseInOutQuad / easeInOutQuad）。
   * 缺省 ease 走 iTween 库的静态默认字段 = EaseType 16 = **easeOutExpo**
   * （IL：iTween 静态 ctor `ldc.i4.s 16`；iTween 参数解析（MBPJCFAHEMK）在 hashtable 没有 "easetype"
   *  时直接读该字段 —— `_analyze/recon/il_itween_default_ease.txt`）。语料 12,370 条 Tween 里
   *  4,957 条 ease 列为空（MoveTo 2,090 / Scale* 636 / Color* 789 …），这条缺省值
   *  直接决定它们的曲线形状。 */
  const DEFAULT_EASE = 'easeOutExpo';
  function easeFn(name) {
    if (!name) return EASE[DEFAULT_EASE];
    const key = String(name).replace(/^[A-Z]/, (c) => c.toLowerCase());
    return EASE[key] || EASE[DEFAULT_EASE];
  }

  const running = new Set();

  class Tween {
    /**
     * cfg：{
     *   target,                    // 任意对象：apply(offset {x,y,scale,alpha,...}) 回调落地
     *   op: 'MoveTo'|'PunchPosition'|…,
     *   x, y,                      // Utage 设计像素（调用方已换算）
     *   time (s), speed, start (s), delay (s),
     *   ease (名), loop ('none'|'loop'|'pingPong'|'loop=N'|'pingPong=N'), rate,
     *   apply(fn), oncomplete(fn)
     * }
     */
    constructor(cfg) {
      this.cfg = cfg;
      this.dead = false;
      this.elapsed = 0;           // 不含首次起播等待
      this.delay = Math.max(0, Number(cfg.delay) || 0) * 1000;
      this.wait = Math.max(this.delay, (Number(cfg.start) || 0) * 1000);
      this.rate = Number.isFinite(cfg.rate) && cfg.rate > 0 ? cfg.rate : 1;
      /* speed 模式的时长 = **端点距离 / speed**（官方 iTween 语义；time=0.5 会被
       * speed 覆盖，A16003 r253 `time=0.5 speed=3 x=1.5 y=1.5` 官方 ≈235.7ms）。
       * 旧实现按 CSS 像素 |x1-x0| 算，而 x/y 已乘过「容器宽/1280」的舞台系数 ——
       * 同一行在 1280 宽 / 640 宽舞台得到 500 / 250 ms，官方与舞台尺寸无关。
       * 调用方现在按补间类型算好**设计空间**端点距离放进 cfg.dist：
       *   缩放 = 缩放向量距离 √(Δsx²+Δsy²)、位移 = 设计像素距离、颜色/alpha = Δ。
       * 缺省退回旧口径（手工 Tween 只给 x/y 的调用）。 */
      const hasSpeed = Number.isFinite(Number(cfg.speed)) && Number(cfg.speed) > 0;
      const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : null);
      let dist = num(cfg.dist);
      if (dist == null) {
        /* 手工 Tween 只给 x/y 时退回旧口径：按端点差算（x1-x0），再退 |y|、1。 */
        const x1 = num(cfg.x1 ?? cfg.x) ?? 0, x0 = num(cfg.x0) ?? 0;
        const y1 = num(cfg.y1 ?? cfg.y) ?? 0, y0 = num(cfg.y0) ?? 0;
        dist = Math.abs(x1 - x0) || Math.abs(y1 - y0) || 1;
      }
      dist = Math.abs(dist);
      /* time **写了 0** 就是 0ms（官方 `time=0 alpha=1` 是瞬时写法，Color 系 200+ 条）；
       * 只有 time 没写才缺省 1s（AdvITweenPlayer.Init IL 实证）。
       * 旧代码 `|| 1` 把 0 也吞成 1s —— 所有 time=0 的瞬时演出都多演了 1 秒。 */
      const tNum = Number(cfg.time);
      const hasTime = cfg.time !== undefined && cfg.time !== null && cfg.time !== ''
        && Number.isFinite(tNum);
      /* speed 模式的时长 = 距离/speed（距离口径见上：cfg.dist 优先，否则端点差）。 */
      this.dur = hasSpeed ? dist / Math.abs(Number(cfg.speed)) * 1000
                          : hasTime ? Math.max(0, tNum) * 1000
                          : 1000; // 缺省 1s（IL 实证）
      if (!Number.isFinite(this.dur) || this.dur < 0) this.dur = 1000;
      this.ease = easeFn(cfg.ease);
      const [, mode, count] = /^(loop|pingpong)(?:\s*=\s*([+-]?\d+))?$/i.exec(String(cfg.loop || '').trim()) || [];
      this.loopType = mode?.toLowerCase() === 'pingpong' ? 'pingPong' : mode ? 'loop' : 'none';
      this.loopCount = !mode || this.dur === 0 ? 1 : Number(count) > 0 ? Number(count) : Infinity;
      this.totalDuration = Number.isFinite(this.loopCount)
        ? this.wait + this.dur * this.loopCount + this.delay * (this.loopCount - 1) : Infinity;
      this._activeDuration = this.totalDuration - this.wait;
      this._transient = /^(Punch|Shake)/.test(cfg.op || '');
      this.name = cfg.name || '';
      this._raf = this._tick.bind(this);
      running.add(this);
      this._t0 = null;
      requestAnimationFrame(this._raf);
    }

    _tick(ts) {
      if (this.dead) return;
      if (this._t0 === null) this._t0 = ts;
      let dt = (ts - this._t0) * this.rate;
      this._t0 = ts;
      if (this.wait > 0) {
        this.wait -= dt;
        if (this.wait > 0) { requestAnimationFrame(this._raf); return; }
        dt = -this.wait; this.wait = 0;
      }
      this.elapsed += dt;
      const pingPong = this.loopType === 'pingPong';
      if (this.elapsed >= this._activeDuration) {
        const reverseEnd = pingPong && this.loopCount % 2 === 0 && !this._transient;
        this._apply(reverseEnd ? 0 : 1);
        this.kill();
        if (this.cfg.oncomplete) try { this.cfg.oncomplete(); } catch (_) {}
        return;
      }

      const period = this.dur + this.delay;
      const leg = Math.floor(this.elapsed / period);
      const legTime = this.elapsed - leg * period;
      let progress = legTime / this.dur;
      if (progress >= 1) {
        // Keep the shake offset at zero between cycles.
        progress = this._transient || pingPong ? 1 : 0;
      }
      if (pingPong && !this._transient && leg % 2 === 1) progress = 1 - progress;
      this._apply(progress);
      requestAnimationFrame(this._raf);
    }

    _apply(p) {
      const { op, x = 0, y = 0 } = this.cfg;
      const A = this.cfg.apply || (() => {});
      const num = (v, d) => (Number.isFinite(Number(v)) ? Number(v) : d);
      if (op === 'PunchPosition' || op === 'PunchRotation' || op === 'PunchScale') {
        // IL HKGFFHCEEOJ：offset = punchCurve(amp, t)，基址不变，结束归零
        A({ x: punchCurve(x, p), y: punchCurve(y, p) });
      } else if (op === 'ShakePosition') {
        // IL GHKJMOJJECK：offset = Random.Range(-amp·(1-t), +amp·(1-t))
        const k = 1 - p;
        A({
          x: (x ? (Math.random() * 2 - 1) * x * k : 0),
          y: (y ? (Math.random() * 2 - 1) * y * k : 0),
        });
      } else if (op === 'MoveTo' || op === 'MoveBy' || op === 'MoveAdd' || op === 'MoveFrom') {
        /* 端点由调用方按 iTween 语义算好：MoveTo 是**绝对** localPosition（从当前
         * 偏移出发），MoveBy/MoveAdd 相对，MoveFrom 从参数值回到当前。缺省
         * x0=0 / x1=x 兼容「只给位移量」的老用法。
         * 旧实现恒从 0 起算：连续两次 MoveTo 会先瞬跳回基址。 */
        const x0 = num(this.cfg.x0, 0), x1 = num(this.cfg.x1, x);
        const y0 = num(this.cfg.y0, 0), y1 = num(this.cfg.y1, y);
        A({ x: this.ease(x0, x1 - x0, p), y: this.ease(y0, y1 - y0, p) });
      } else if (op === 'ScaleTo' || op === 'ScaleBy' || op === 'ScaleAdd' || op === 'ScaleFrom') {
        const sx = num(this.cfg.sx, 1);
        const sy = num(this.cfg.sy, sx);
        const sx0 = num(this.cfg.sx0, 1), sx1 = num(this.cfg.sx1, sx);
        const sy0 = num(this.cfg.sy0, 1), sy1 = num(this.cfg.sy1, sy);
        A({
          scale: this.ease(sx0, sx1 - sx0, p),
          scaleY: this.ease(sy0, sy1 - sy0, p),
        });
      } else if (op === 'ColorTo' || op === 'ColorFrom' || op === 'AlphaTo') {
        /* 官方的 alpha 淡入淡出全走 Color 系（全量 656 条 params 清一色 alpha=，无
         * rgb/color 键）：ColorTo alpha=A = 当前 → A；ColorFrom alpha=A = A → 当前。
         * 两端由调用方算好放进 alpha0/alpha1，这里只做插值；没带端点时退化为常 1。 */
        const f0 = Number(this.cfg.alpha0);
        const f1 = Number(this.cfg.alpha1);
        const from = Number.isFinite(f0) ? f0 : 1;
        const to = Number.isFinite(f1) ? f1 : from;
        A({ alpha: this.ease(from, to - from, p) });
      } else {
        A({ x: this.ease(0, x, p), y: this.ease(0, y, p) });
      }
    }

    finish() {
      if (this.dead) return;
      this._apply(1);
      this.kill();
      if (this.cfg.oncomplete) this.cfg.oncomplete();
    }

    kill() {
      if (this.dead) return;
      this.dead = true;
      running.delete(this);
      /* 官方 iTween 的「跑完」与「Stop」**都不回基址**（`iTween.Stop` 只停补间；
       * MoveTo 的终点就是新位置）。只有 Punch/Shake 的 t=1 天然归零 —— 把它们
       * 各自那一路偏移清掉是必要的收尾。
       * 旧实现无条件 restore，把 MoveTo/ScaleTo 的终点也抹回基址：全量 4,449 行
       * MoveTo（角色 1,337 行里 725 行 time=0 **完全无效**）+ 2,498 行 ScaleTo
       * 演完弹回，CG 推近整段作废。
       * onKill：调用方用来做「补间生命周期」收尾（例如 Live2D 逐帧跟随要停）。 */
      const op = String(this.cfg.op || '');
      if (this.cfg.restore && /^(Punch|Shake)/.test(op)) {
        try { this.cfg.restore(); } catch (_) {}
      }
      if (this.cfg.onKill) { try { this.cfg.onKill(); } catch (_) {} }
    }
  }

  /** 按目标名停（TweenOff → iTween.StopByName） */
  function stopByName(name) {
    for (const t of [...running]) {
      if (t.cfg.targetName === name) t.kill();
    }
  }

  function stopAll() {
    for (const t of [...running]) t.kill();
  }

  global.ITween = { Tween, stopByName, stopAll, easeFn, punchCurve, EASE };
})(typeof window !== 'undefined' ? window : globalThis);
