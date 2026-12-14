/**
 * postfx.js — `Unlit/Utage-RenderTextureExt` 后处理的**精确 DOM 实现**（2026-11-16）
 *
 * 为什么要有这个文件：`js/utage-shader.js` 已经把片元程序逐行还原了，但它只落地在
 * 两处 —— Live2D 角色走 PIXI 片元程序（逐像素真值）、背景暗角走垂直黑幕渐变。
 * 中间那一档「DOM 元素（背景 / 静态立绘 / 精灵）上的颜色调整」一直退化成 CSS
 * `filter: brightness() saturate() hue-rotate()`，而这三条**语义都不一样**：
 *
 *   | uniform      | 官方（DXBC）                        | CSS 近似                | 误差来源 |
 *   |--------------|-------------------------------------|-------------------------|----------|
 *   | `_Brightness`| `c += v`（**加法**，行 93）          | `brightness(1+v)`（乘）  | 暗部差最多 `v·(1-x)` |
 *   | `_Saturation`| `mix(luma601, c, s)`（行 94-96）     | `saturate(s)` 用 **Rec.709** | 饱和色差 ~0.13 |
 *   | `_Hue`       | 绕 `(1,1,1)/√3` 的 Rodrigues 旋转    | `hue-rotate()` 的 YIQ 近似 | 相位/幅度都不同 |
 *   | `_Contrast`  | `(c-0.5)·k+0.5`                      | `contrast(k)`            | 一致（这条本来就对） |
 *
 * 本模块把**整条颜色链**（hue → contrast → brightness → saturation，顺序与 DXBC
 * 行 77-96 一致）编译成一个 SVG `<filter>`，交给浏览器 GPU 执行：
 *
 *   · `feColorMatrix`       —— Rodrigues 旋转矩阵 / Rec.601 去饱和矩阵，3×3 精确；
 *   · `feComponentTransfer` —— `type="linear" slope intercept` = `x·slope+intercept`，
 *                              对比度与**加法**亮度都是精确的一次函数；
 *   · `color-interpolation-filters="sRGB"` —— 必须显式写：SVG filter 缺省工作在
 *                              linearRGB，而 DXBC 直接在采样值（sRGB 编码）空间算。
 *
 * 三条不变量（改代码前先读）：
 *   1. 顺序固定 `_Color → _Hue → _Contrast → _Brightness → _Saturation → 暗角`，
 *      写在 `primitives()` 里（DXBC 行 77→78-90→91-92→93→94-96→100）；
 *   2. `_Color` 仍由 `.chara-tint` / `.bg-tint` 的 `mix-blend-mode: multiply`
 *      子层表达（乘色是精确的，且它按官方顺序在颜色链之前）；
 *   3. D10（2026-11-21）：`_DarkRampMask`/`_MaskHeight` 已并进本 filter 链
 *      **末尾**（feImage 纵向 t⁵ 灰度掩膜 + feComposite 乘法）。官方暗角是
 *      材质自己的片元操作；23 个 (剧本,目标) 对的暗角目标全是 `BG_*` 全屏背景
 *      （见 probe_postfx.js 白名单），元素 bbox≈屏幕 ⇒ 元素归一化 y 与官方
 *      屏幕 y 等价。DOM 8bit 逐原语钳制 vs HDR 缓冲**未改**（D10③ 只记录口径）。
 */
(function (global) {
  'use strict';

  const DEG = Math.PI / 180;

  /* DXBC 行 94-96 的 luma 权重：Rec.601，**不是** CSS 的 Rec.709。 */
  const LUMA601 = [0.299, 0.587, 0.114];

  const clamp01 = (v) => (v < 0 ? 0 : v > 1 ? 1 : v);
  const srgbToLin = (c) => {
    const x = num(c, 0);
    return x <= 0.04045 ? x / 12.92 : Math.pow((x + 0.055) / 1.055, 2.4);
  };
  const linToSrgb = (c) => {
    const x = Math.max(0, num(c, 0));
    return x <= 0.0031308 ? 12.92 * x : 1.055 * Math.pow(x, 1 / 2.4) - 0.055;
  };
  const num = (v, d) => {
    if (v === null || v === undefined || v === '') return d;
    const n = Number(v);
    return Number.isFinite(n) ? n : d;
  };
  const f6 = (v) => {
    const n = Math.round(v * 1e6) / 1e6;
    return Number.isInteger(n) ? String(n) : String(n);
  };

  /* ------------------------------------------------------------------ *
   * 1. 三个可精确表达为 3×3 线性变换的算子
   * ------------------------------------------------------------------ */

  /** DXBC 行 78-90：绕 (1,1,1)/√3 的 Rodrigues 旋转。
   *  R = cosθ·I + sinθ·[k]× + (1-cosθ)·k kᵀ，k=(1,1,1)/√3
   *  展开后每行都是 `c+t3, ±s3+t3, ∓s3+t3` 的组合。 */
  function hueMatrix(deg) {
    const th = num(deg, 0) * DEG;
    const c = Math.cos(th);
    const s3 = Math.sin(th) / Math.sqrt(3);
    const t3 = (1 - c) / 3;
    return [
      c + t3, -s3 + t3, s3 + t3,
      s3 + t3, c + t3, -s3 + t3,
      -s3 + t3, s3 + t3, c + t3,
    ];
  }

  /** DXBC 行 94-96：`mix(luma601(c), c, s)` → `s·c + (1-s)·luma`。
   *  M[i][j] = s·δij + (1-s)·LUMA601[j] */
  function satMatrix(s) {
    const t = num(s, 1);
    const w = 1 - t;
    return [
      t + w * LUMA601[0], w * LUMA601[1], w * LUMA601[2],
      w * LUMA601[0], t + w * LUMA601[1], w * LUMA601[2],
      w * LUMA601[0], w * LUMA601[1], t + w * LUMA601[2],
    ];
  }

  /** 只用于测试/Old-CSS 对账：CSS `saturate()` 用的是 Rec.709。 */
  function satMatrixCss709(s) {
    const L = [0.213, 0.715, 0.072];
    const t = num(s, 1);
    const w = 1 - t;
    return [
      t + w * L[0], w * L[1], w * L[2],
      w * L[0], t + w * L[1], w * L[2],
      w * L[0], w * L[1], t + w * L[2],
    ];
  }

  /** 只用于测试/Old-CSS 对账：CSS `hue-rotate()` 的矩阵（Filter Effects §）。 */
  function hueMatrixCss(deg) {
    const th = num(deg, 0) * DEG;
    const c = Math.cos(th);
    const s = Math.sin(th);
    return [
      0.213 + c * 0.787 - s * 0.213, 0.715 - c * 0.715 - s * 0.715, 0.072 - c * 0.072 + s * 0.928,
      0.213 - c * 0.213 + s * 0.143, 0.715 + c * 0.285 + s * 0.140, 0.072 - c * 0.072 - s * 0.283,
      0.213 - c * 0.213 - s * 0.787, 0.715 - c * 0.715 + s * 0.715, 0.072 + c * 0.928 + s * 0.072,
    ];
  }

  function mul3(m, r, g, b) {
    return [
      m[0] * r + m[1] * g + m[2] * b,
      m[3] * r + m[4] * g + m[5] * b,
      m[6] * r + m[7] * g + m[8] * b,
    ];
  }

  /* ------------------------------------------------------------------ *
   * 2. uniform 集合 → 规格（spec）
   * ------------------------------------------------------------------ */

  /**
   * @param {{_Hue?:number,_Contrast?:number,_Brightness?:number,_Saturation?:number}} st
   * @returns {{hue:?number, contrast:?{slope:number,intercept:number},
   *            brightness:?number, saturation:?number, identity:boolean}}
   */
  /**
   * @param {{_Hue?:number,_Contrast?:number,_Brightness?:number,_Saturation?:number,
   *          _Color?:number[],_DarkRampMask?:number,_MaskHeight?:number}} st
   * @param {{vignette?:boolean}} [opts] `vignette:true` 才把暗角编进链里 ——
   *   暗角是**位置相关**原语（feImage 掩膜按元素 bbox 纵向映射），只有落地到
   *   已知几何的元素（背景层）时才成立；默认关闭，避免「spec 只看颜色」的
   *   既有调用方（单测/参考实现对账）被位置语义污染。
   * @returns {{hue:?number, contrast:?{slope:number,intercept:number},
   *            brightness:?number, saturation:?number, vignette:?object, identity:boolean}}
   */
  function spec(st, opts) {
    const s = st || {};
    const hue = num(s._Hue, 0);
    const contrast = num(s._Contrast, 1);
    const brightness = num(s._Brightness, 0);
    const saturation = num(s._Saturation, 1);
    const color = s._Color?.slice(0, 3);
    const out = {
      hue: null,
      contrast: null,
      brightness: null,
      saturation: null,
      vignette: null,
      identity: true,
    };
    /* θ%360===0 → 恒等（语料里 _Hue=360 有 6 行，就是「复位」写法） */
    if (hue % 360 !== 0) out.hue = hue;
    /* (x-0.5)·k+0.5 ≡ x·k + 0.5(1-k) —— 一次函数，feComponentTransfer 精确 */
    if (contrast !== 1) out.contrast = { slope: contrast, intercept: 0.5 * (1 - contrast) };
    if (brightness !== 0) out.brightness = brightness;
    if (saturation !== 1) out.saturation = saturation;
    /* D10（2026-11-21）：暗角 `_DarkRampMask`/`_MaskHeight` 并进同一条 filter 链，
     * 位置 = DXBC 行 100，颜色链之后（模糊→_Color→hue/contrast/brightness/
     * saturation→暗角）。`_DarkRampMask=0` 时官方恒等，不发原语。 */
    const drm = (opts && opts.vignette) ? clamp01(num(s._DarkRampMask, 0)) : 0;
    if (drm > 0) {
      const y0 = opts && Number.isFinite(Number(opts.y0)) ? Number(opts.y0) : 0;
      const y1 = opts && Number.isFinite(Number(opts.y1)) ? Number(opts.y1) : 1;
      out.vignette = { strength: drm, height: num(s._MaskHeight, 0), y0, y1 };
    }
    out.identity = out.hue === null && out.contrast === null
      && out.brightness === null && out.saturation === null && out.vignette === null;
    if (color?.some((channel) => channel !== 1)) {
      out.color = color;
      out.identity = false;
    }
    return out;
  }

  /* ------------------------------------------------------------------ *
   * 2b. 暗角（_DarkRampMask/_MaskHeight）= DXBC 行 100
   *
   * 官方片元（`Unlit/Utage-RenderTextureExt`，见 docs/立绘交替切换对账-
   * 黑口与渐隐-20261118.md §4 / docs/立绘雾中渐隐-录屏对账与官方真值-20261119.md）：
   *   float yTop = screenY / screenHeight;                  // 0 = 屏幕顶
   *   float t    = clamp(yTop - _MaskHeight, 0, 1);
   *   rgb *= 1.0 - _DarkRampMask * (1.0 - t*t*t*t*t);
   * 即「纵向 t⁵ 压暗」，不是径向暗角。
   *
   * SVG 没有径向/位置相关原语，用 **feImage（不透明纵向灰度渐变 = factor(y)）
   * + feComposite operator="arithmetic" k1=1** 做逐通道乘法：
   *   out = k1·(src × mask)；mask.alpha=1 ⇒ out.alpha = src.alpha 不变。
   *
   * 与官方的已知差异（D10③：HDR/8bit 口径只记录，不改 canvas 架构）：
   *   · 官方在 RGBA16F 缓冲里乘完 factor 才钳 [0,1]；本链是 8bit sRGB，
   *     **每个颜色原语后都会被钳制**（_Brightness 在暗角之前就可能饱和）；
   *   · 背景暗角沿屏幕 Y 生成，再投影到元素的局部坐标。
   *     其他元素使用组装滤镜时提供的屏幕 Y 范围。
   * ------------------------------------------------------------------ */

  /** factor(y) = 1 - drm·(1-t⁵)，t=clamp(y-mh,0,1)；yTop 按屏幕归一化 Y。 */
  function vignetteFactor(y, drm, mh) {
    const d = clamp01(num(drm, 0));
    const t = clamp01(num(y, 0) - num(mh, 0));
    return clamp01(1 - d * (1 - Math.pow(t, 5)));
  }

  /** 暗角掩膜图（data URI SVG，纵向灰度渐变、alpha 全 1）。
   *  filter 工作在 linearRGB 时，feImage 的 stop-color 会从 sRGB 解码到线性光，
   *  所以这里用 linToSrgb(factor) 编码，保证进入 feComposite 的线性乘法因子精确 = factor(yTop)。 */
  function vignetteImage(drm, mh, y0 = 0, y1 = 1) {
    const N = 32;
    const stops = [];
    const span = y1 - y0;
    for (let i = 0; i <= N; i++) {
      const u = i / N;
      const yTop = y0 + u * span;
      const c = Math.round(clamp01(linToSrgb(vignetteFactor(yTop, drm, mh))) * 255);
      stops.push(`<stop offset="${(u * 100).toFixed(2)}%" stop-color="rgb(${c},${c},${c})"/>`);
    }
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="4" height="256" preserveAspectRatio="none">`
      + `<defs><linearGradient id="g" x1="0" y1="0" x2="0" y2="1">${stops.join('')}</linearGradient></defs>`
      + '<rect width="4" height="256" fill="url(#g)"/></svg>';
    return 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg);
  }

  // The mask extends beyond both screen edges to cover rasterization at the boundary.
  const PROJECTED_RAMP_PADDING = 1 / 16;

  /** 暗角原语：feImage(mask) + feComposite(arithmetic) 乘到颜色链末尾。 */
  function vignettePrimitives(v, bounds) {
    if (!v || !(v.strength > 0)) return [];
    const y0 = Number.isFinite(v.y0) ? v.y0 : 0;
    const y1 = Number.isFinite(v.y1) ? v.y1 : 1;
    const { x, y, width, height } = bounds || { x: 0, y: 0, width: 1, height: 1 };
    const span = y1 - y0;
    // Projected backgrounds reposition this image instead of regenerating it.
    const mask = v.projected
      ? vignetteImage(v.strength, v.height, -PROJECTED_RAMP_PADDING, 1 + PROJECTED_RAMP_PADDING)
      : vignetteImage(v.strength, v.height, y0 + y * span, y0 + (y + height) * span);
    return [
      {
        tag: 'feImage',
        attrs: {
          result: 'utage-darkramp',
          href: mask, 'xlink:href': mask,
          x: percent(x), y: percent(y), width: percent(width), height: percent(height),
          preserveAspectRatio: 'none',
        },
      },
      {
        tag: 'feComposite',
        attrs: {
          in2: 'utage-darkramp',
          operator: 'arithmetic', k1: '1', k2: '0', k3: '0', k4: '0',
        },
      },
    ];
  }

  /* ------------------------------------------------------------------ *
   * 3. 规格 → 合并线性光仿射 feColorMatrix + 暗角 SVG filter 原语
   * ------------------------------------------------------------------ */

  function mul3x3(A, B) {
    const out = new Array(9).fill(0);
    for (let r = 0; r < 3; r++) {
      for (let c = 0; c < 3; c++) {
        out[r * 3 + c] = A[r * 3] * B[c] + A[r * 3 + 1] * B[3 + c] + A[r * 3 + 2] * B[6 + c];
      }
    }
    return out;
  }

  /** 把 `_Color → _Hue → _Contrast → _Brightness → _Saturation` 合并成单个线性光 3×3+T 仿射变换，
   *  避免多条 SVG 原语间逐次 8-bit 钳制（对应官方 A35010_418_PS.asm 在线性缓冲连续求值）。 */
  function composedAffine(sp) {
    let M = sp.color
      ? [srgbToLin(sp.color[0]), 0, 0, 0, srgbToLin(sp.color[1]), 0, 0, 0, srgbToLin(sp.color[2])]
      : [1, 0, 0, 0, 1, 0, 0, 0, 1];
    let T = [0, 0, 0];
    if (sp.hue !== null) {
      const H = hueMatrix(sp.hue);
      M = mul3x3(H, M);
      T = mul3(H, T[0], T[1], T[2]);
    }
    if (sp.contrast) {
      const k = sp.contrast.slope;
      const b = sp.contrast.intercept;
      M = M.map((v) => v * k);
      T = T.map((v) => v * k + b);
    }
    if (sp.brightness !== null) {
      T = T.map((v) => v + sp.brightness);
    }
    if (sp.saturation !== null) {
      const S = satMatrix(sp.saturation);
      M = mul3x3(S, M);
      T = mul3(S, T[0], T[1], T[2]);
    }
    return { M, T };
  }

  function affineMat20(M, T) {
    return [
      M[0], M[1], M[2], 0, T[0],
      M[3], M[4], M[5], 0, T[1],
      M[6], M[7], M[8], 0, T[2],
      0, 0, 0, 1, 0,
    ].map(f6).join(' ');
  }

  /** @returns {Array<{tag:string,attrs:object,children?:Array}>} */
  function primitives(sp, bounds) {
    const out = [];
    const hasColorChain = !!(sp.color || sp.hue !== null || sp.contrast
      || sp.brightness !== null || sp.saturation !== null);
    if (hasColorChain) {
      const { M, T } = composedAffine(sp);
      out.push({ tag: 'feColorMatrix', attrs: { type: 'matrix', values: affineMat20(M, T) } });
    }
    if (sp.vignette) {
      const vig = vignettePrimitives(sp.vignette, bounds);
      const baseName = 'utage-color';
      if (out.length) {
        const last = out[out.length - 1];
        last.attrs = Object.assign({}, last.attrs, { result: baseName });
      } else {
        out.push({ tag: 'feOffset', attrs: { dx: '0', dy: '0', result: baseName } });
      }
      vig[1].attrs.in = baseName;
      out.push(...vig);
    }
    return out;
  }

  const ESC = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;');

  function nodeXml(n) {
    const a = Object.keys(n.attrs || {}).map((k) => ` ${k}="${ESC(n.attrs[k])}"`).join('');
    if (!n.children || !n.children.length) return `<${n.tag}${a}/>`;
    return `<${n.tag}${a}>${n.children.map(nodeXml).join('')}</${n.tag}>`;
  }

  /** SVG `<filter>` 的内部标记（不含 filter 标签本身）。 */
  function markup(sp, bounds) {
    return primitives(sp, bounds).map(nodeXml).join('');
  }

  const percent = fraction => `${fraction * 100}%`;

  /* ------------------------------------------------------------------ *
   * 4. 参考实现（逐像素，与浏览器滤镜链应逐通道相等）
   *    —— 测试与对账用；生产环境不跑这条路径。
   * ------------------------------------------------------------------ */

  /**
   * @param {[number,number,number]} rgb 0..1（sRGB 编码空间）
   * @param {object} sp spec() 产物
   * @param {{y?:number}} [opts] 暗角取样的归一化 y（0=元素顶，1=底；缺省 0.5）
   * @returns {[number,number,number]}
   */
  function referencePixel(rgb, sp, opts) {
    let r = srgbToLin(rgb[0]);
    let g = srgbToLin(rgb[1]);
    let b = srgbToLin(rgb[2]);
    const { M, T } = composedAffine(sp);
    const o = mul3(M, r, g, b);
    r = clamp01(o[0] + T[0]);
    g = clamp01(o[1] + T[1]);
    b = clamp01(o[2] + T[2]);
    if (sp.vignette) {
      const u = opts && Number.isFinite(opts.y) ? opts.y : 0.5;
      const y0 = Number.isFinite(sp.vignette.y0) ? sp.vignette.y0 : 0;
      const y1 = Number.isFinite(sp.vignette.y1) ? sp.vignette.y1 : 1;
      const f = vignetteFactor(y0 + u * (y1 - y0), sp.vignette.strength, sp.vignette.height);
      r = clamp01(r * f); g = clamp01(g * f); b = clamp01(b * f);
    }
    return [clamp01(linToSrgb(r)), clamp01(linToSrgb(g)), clamp01(linToSrgb(b))];
  }

  /** 旧 CSS 近似的等价实现，只用于量化「改了多少」。 */
  function legacyPixel(rgb, st) {
    const s = st || {};
    let r = rgb[0];
    let g = rgb[1];
    let b = rgb[2];
    const hue = num(s._Hue, 0);
    if (hue % 360 !== 0) {
      const o = mul3(hueMatrixCss(hue), r, g, b);
      r = clamp01(o[0]); g = clamp01(o[1]); b = clamp01(o[2]);
    }
    const contrast = num(s._Contrast, 1);
    if (contrast !== 1) {
      r = clamp01((r - 0.5) * contrast + 0.5);
      g = clamp01((g - 0.5) * contrast + 0.5);
      b = clamp01((b - 0.5) * contrast + 0.5);
    }
    const brightness = num(s._Brightness, 0);
    if (brightness !== 0) {
      const k = 1 + brightness;          // CSS brightness() 是**乘**
      r = clamp01(r * k); g = clamp01(g * k); b = clamp01(b * k);
    }
    const saturation = num(s._Saturation, 1);
    if (saturation !== 1) {
      const o = mul3(satMatrixCss709(saturation), r, g, b);
      r = clamp01(o[0]); g = clamp01(o[1]); b = clamp01(o[2]);
    }
    return [r, g, b];
  }

  /* ------------------------------------------------------------------ *
   * 5. DOM 落地：一条 SVG defs + 每元素一个 filter
   * ------------------------------------------------------------------ */

  const SVGNS = 'http://www.w3.org/2000/svg';
  const XLINKNS = 'http://www.w3.org/1999/xlink';
  const FILTER_ID_PREFIX = 'utage-fx-';

  let svgRoot = null;
  let defsRoot = null;
  let seq = 0;
  let capable = false;          // 自检通过后才启用
  let selfTested = false;
  let selfTestInfo = 'not-run'; // 自检结论/失败原因（探针与 debug 用）
  const readyCbs = [];
  const elFilter = new WeakMap();   // el -> {id, filterEl, cache}
  const allFilters = new Set();

  function ensureRoot() {
    if (defsRoot && defsRoot.isConnected) return defsRoot;
    let host = document.getElementById('utage-fx-defs');
    if (!host) {
      host = document.createElementNS(SVGNS, 'svg');
      host.setAttribute('id', 'utage-fx-defs');
      host.setAttribute('aria-hidden', 'true');
      host.setAttribute('focusable', 'false');
      /* 0 尺寸但不能 display:none —— 某些实现会跳过 display:none 子树里的滤镜 */
      host.setAttribute('style', 'position:absolute;width:0;height:0;overflow:hidden;pointer-events:none');
      (document.body || document.documentElement).appendChild(host);
    }
    svgRoot = host;
    defsRoot = host.querySelector('defs');
    if (!defsRoot) {
      defsRoot = document.createElementNS(SVGNS, 'defs');
      host.appendChild(defsRoot);
    }
    return defsRoot;
  }

  /** 让 `<filter>` 元素与 spec 同步；返回 filter id。 */
  function cssFor(el, sp, bounds) {
    if (!el || !sp || sp.identity) return null;
    if (!el.isConnected) return null;
    let rec = elFilter.get(el);
    if (!rec) {
      const id = FILTER_ID_PREFIX + (++seq);
      rec = { id, filterEl: null, cache: '' };
      elFilter.set(el, rec);
    }
    const body = markup(sp, bounds);
    if (!rec.filterEl || !rec.filterEl.isConnected) {
      const d = ensureRoot();
      const f = document.createElementNS(SVGNS, 'filter');
      f.setAttribute('id', rec.id);
      /* 官方 Unlit/Utage-RenderTextureExt 在线性光空间计算后写入 R8G8B8A8_SRGB，
       * 使用 SVG 默认的 linearRGB（禁止退回 sRGB 空间算亮度/色彩矩阵）。 */
      f.setAttribute('color-interpolation-filters', 'linearRGB');
      d.appendChild(f);
      rec.filterEl = f;
    }
    // Expanded background paint bounds still use the element's local coordinates.
    const margin = sp.vignette ? 0 : 0.1;
    const region = bounds || { x: -margin, y: -margin, width: 1 + 2 * margin, height: 1 + 2 * margin };
    if (sp.vignette && (bounds || sp.vignette.projected)) rec.filterEl.setAttribute('primitiveUnits', 'objectBoundingBox');
    else rec.filterEl.removeAttribute('primitiveUnits');
    for (const [k, v] of Object.entries(region)) rec.filterEl.setAttribute(k, percent(v));
    if (rec.cache !== body) {
      rec.filterEl.innerHTML = body;   // 与原语串比较，避免每帧重建
      rec.cache = body;
      rec.projectedMask = sp.vignette?.projected ? rec.filterEl.querySelector('feImage') : null;
      rec.projection = null;
      allFilters.add(rec.filterEl);
    }
    return `url("#${rec.id}")`;
  }

  function projectVignette(el, top, height, resolution) {
    const rec = elFilter.get(el);
    if (!rec?.projectedMask || !(height > 0)) return;
    const y = (-PROJECTED_RAMP_PADDING - top) / height;
    const size = (1 + 2 * PROJECTED_RAMP_PADDING) / height;
    // Skip movement below a quarter CSS pixel at both projected image boundaries.
    const step = 0.25 / resolution;
    if (rec.projection && Math.abs(rec.projection.y - y) <= step
        && Math.abs(rec.projection.y + rec.projection.size - y - size) <= step) return;
    rec.projectedMask.setAttribute('y', percent(y));
    rec.projectedMask.setAttribute('height', percent(size));
    rec.projection = { y, size };
  }

  /** 元素不再需要滤镜时调用（回收 filter 元素以免 defs 无限膨胀）。 */
  function release(el) {
    const rec = el && elFilter.get(el);
    if (!rec) return;
    if (rec.filterEl) {
      allFilters.delete(rec.filterEl);
      try { rec.filterEl.remove(); } catch (_) { /* ignore */ }
    }
    elFilter.delete(el);
  }

  function onReady(fn) {
    if (typeof fn !== 'function') return;
    if (capable) { try { fn(); } catch (_) { /* ignore */ } return; }
    readyCbs.push(fn);
    runSelfTest();
  }

  /**
   * 自检：把一条「已知应把 #000000 抬到 #404040」的滤镜序列化成 SVG data URI，
   * 经 `<img>` → `<canvas>` 读回像素。读回值 ≈ 0.25 就说明这条链路
   * （filter 解析 + color-interpolation-filters + 读回）在本机可用。
   * 失败则永久退回 CSS 近似，绝不让元素因为引用不存在的 filter 而画不出来。
   */
  function runSelfTest() {
    if (selfTested) return;
    selfTested = true;
    selfTestInfo = 'running';
    if (typeof document === 'undefined' || typeof Image === 'undefined') { selfTestInfo = 'no-dom'; return finish(false); }
    let url;
    try {
      const probeSpec = { color: null, hue: null, contrast: null, brightness: 0.25, saturation: null, vignette: null, identity: false };
      const inner = `<filter id="t" color-interpolation-filters="linearRGB">${markup(probeSpec)}</filter>`;
      const svg = `<svg xmlns="${SVGNS}" width="4" height="4"><defs>${inner}</defs>`
        + '<rect width="4" height="4" fill="#000000" filter="url(#t)"/></svg>';
      url = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg);
    } catch (e) { selfTestInfo = 'build:' + e; return finish(false); }
    const img = new Image();
    let done = false;
    const bail = (why) => { if (!done) { done = true; selfTestInfo = why; finish(false); } };
    img.onload = () => {
      if (done) return;
      done = true;
      try {
        const cv = document.createElement('canvas');
        cv.width = 4; cv.height = 4;
        const ctx = cv.getContext('2d', { willReadFrequently: true });
        ctx.drawImage(img, 0, 0);
        const px = ctx.getImageData(1, 1, 1, 1).data;
        /* linear +0.25 → linearToSrgb(0.25)*255 ≈ 137；容忍 ±12 */
        const ok = Math.abs(px[0] - 137) <= 12 && px[3] > 200;
        selfTestInfo = 'px=' + [px[0], px[1], px[2], px[3]].join(',');
        finish(ok);
      } catch (e) { selfTestInfo = 'read:' + e; finish(false); }
    };
    img.onerror = () => bail('img.onerror');
    setTimeout(() => bail('timeout'), 1500);
    img.src = url;
  }

  function finish(ok) {
    capable = !!ok;
    if (ok) selfTestInfo = 'ok';
    const cbs = readyCbs.splice(0);
    for (const fn of cbs) { try { fn(); } catch (_) { /* ignore */ } }
  }

  /** 已展开的 filter 数量（探针用）。 */
  function stats() {
    return { capable, tested: selfTested, filters: allFilters.size, info: selfTestInfo };
  }

  function blurSpec(mode, radius, kawase, iteration) {
    if (mode === 1 && radius > 0) {
      return { mode, radius, iteration: Math.max(1, Math.min(128, num(iteration, 16))), lod: 0 };
    }
    if (mode === 2) {
      const radius = Math.max(0, num(kawase, 0));
      return { mode, radius, iteration: 4, lod: radius * 0.5 };
    }
    return null;
  }

  let blurRenderer;
  function createBlurRenderer() {
    const canvas = document.createElement('canvas');
    const gl = canvas.getContext('webgl2', { antialias: false, premultipliedAlpha: false });
    if (!gl) return null;
    const vs = `#version 300 es
      in vec2 position;
      out vec2 uv;
      void main() { uv = vec2(position.x, -position.y) * 0.5 + 0.5; gl_Position = vec4(position, 0, 1); }`;
    // Unlit/Utage-RenderTextureExt DXBC, instructions 33–74.
    const fs = `#version 300 es
      precision highp float;
      in vec2 uv;
      uniform sampler2D source;
      uniform vec2 texel;
      uniform float mode, radius, iteration, lod;
      uniform bool decodeSrgb;
      out vec4 color;
      vec3 srgbToLin(vec3 c) {
        return mix(c / 12.92, pow((c + 0.055) / 1.055, vec3(2.4)), step(vec3(0.04045), c));
      }
      vec3 linToSrgb(vec3 c) {
        c = clamp(c, 0.0, 1.0);
        return mix(12.92 * c, 1.055 * pow(c, vec3(1.0 / 2.4)) - 0.055, step(vec3(0.0031308), c));
      }
      vec4 sampleLin(vec2 p, float l) {
        vec4 t = textureLod(source, p, l);
        return vec4(decodeSrgb ? srgbToLin(t.rgb) : t.rgb, t.a);
      }
      void main() {
        if (mode == 2.0) {
          vec2 d = (radius + 0.5) * texel;
          vec2 e = vec2(d.x, -d.y);
          vec4 outLin = 0.25 * (sampleLin(uv + d, lod) + sampleLin(uv - d, lod)
                        + sampleLin(uv + e, lod) + sampleLin(uv - e, lod));
          color = vec4(linToSrgb(outLin.rgb), clamp(outLin.a, 0.0, 1.0));
          return;
        }
        vec2 direction = vec2(0.0, radius);
        float r = 1.0;
        vec4 sum = vec4(0.0), weights = vec4(0.00001);
        for (int i = 0; i < 128; i++) {
          if (float(i) >= iteration) break;
          r += 1.0 / r;
          direction = vec2(dot(vec2(-0.737369, 0.675490), direction),
                           dot(vec2(-0.675490, -0.737369), direction));
          vec4 s = sampleLin(uv + (r - 1.0) * direction * texel, 0.0);
          sum += s * s;
          weights += s;
        }
        vec4 outLin = sum / weights;
        color = vec4(linToSrgb(outLin.rgb), clamp(outLin.a, 0.0, 1.0));
      }`;
    const program = gl.createProgram();
    for (const [type, source] of [[gl.VERTEX_SHADER, vs], [gl.FRAGMENT_SHADER, fs]]) {
      const shader = gl.createShader(type);
      gl.shaderSource(shader, source);
      gl.compileShader(shader);
      gl.attachShader(program, shader);
      gl.deleteShader(shader);
    }
    gl.linkProgram(program);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) return null;
    gl.useProgram(program);
    const vertices = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, vertices);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
    const position = gl.getAttribLocation(program, 'position');
    gl.enableVertexAttribArray(position);
    gl.vertexAttribPointer(position, 2, gl.FLOAT, false, 0, 0);
    const uniforms = Object.fromEntries(['texel', 'mode', 'radius', 'iteration', 'lod', 'decodeSrgb']
      .map((name) => [name, gl.getUniformLocation(program, name)]));
    return { canvas, gl, uniforms, textures: new Map() };
  }

  // The output is shared; callers must consume it before rendering another image.
  function renderBlur(img, width, height, spec, sampling) {
    if (!img?.naturalWidth || !spec || !(width > 0) || !(height > 0)) return null;
    if (blurRenderer?.gl.isContextLost()) return null;
    if (blurRenderer === undefined) blurRenderer = createBlurRenderer();
    if (!blurRenderer) return null;
    const { gl, canvas, uniforms, textures } = blurRenderer;
    const maxSize = gl.getParameter(gl.MAX_TEXTURE_SIZE);
    const nw = img.naturalWidth, nh = img.naturalHeight;
    if (nw > maxSize || nh > maxSize) return null;
    const scale = Math.min(1, nw / width, nh / height, 2048 / Math.max(width, height));
    const w = Math.max(1, Math.round(width * scale));
    const h = Math.max(1, Math.round(height * scale));
    if (canvas.width !== w) canvas.width = w;
    if (canvas.height !== h) canvas.height = h;

    const mipImages = sampling?.images || [];
    const colorSpace = sampling?.colorSpace || '';
    const point = sampling?.filterMode === 0;
    const filter = mipImages.length
      ? (point ? gl.NEAREST_MIPMAP_NEAREST
        : sampling?.filterMode === 2 ? gl.LINEAR_MIPMAP_LINEAR : gl.LINEAR_MIPMAP_NEAREST)
      : (point ? gl.NEAREST : gl.LINEAR);
    const wrapFor = (mode) => mode === 0 ? gl.REPEAT : mode === 2 ? gl.MIRRORED_REPEAT : gl.CLAMP_TO_EDGE;
    const wrapU = wrapFor(sampling?.wrapU), wrapV = wrapFor(sampling?.wrapV);
    const key = JSON.stringify([img.currentSrc || img.src, colorSpace, filter, wrapU, wrapV,
      ...mipImages.map((image) => image.currentSrc || image.src)]);
    let texture = textures.get(key);
    if (texture) textures.delete(key);
    else {
      texture = gl.createTexture();
      gl.bindTexture(gl.TEXTURE_2D, texture);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, wrapU);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, wrapV);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, filter);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, point ? gl.NEAREST : gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAX_LEVEL, mipImages.length);
      gl.pixelStorei(gl.UNPACK_COLORSPACE_CONVERSION_WEBGL, gl.NONE);
      try {
        const format = colorSpace === 'srgb' ? gl.SRGB8_ALPHA8 : gl.RGBA8;
        [img, ...mipImages].forEach((image, level) => {
          gl.texImage2D(gl.TEXTURE_2D, level, format, gl.RGBA, gl.UNSIGNED_BYTE, image);
        });
      } catch (_) {
        gl.deleteTexture(texture);
        return null;
      }
    }
    textures.set(key, texture);
    if (textures.size > 4) {
      const oldest = textures.keys().next().value;
      gl.deleteTexture(textures.get(oldest));
      textures.delete(oldest);
    }
    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.viewport(0, 0, w, h);
    gl.uniform2f(uniforms.texel, 1 / nw, 1 / nh);
    gl.uniform1f(uniforms.mode, spec.mode);
    gl.uniform1f(uniforms.radius, spec.radius);
    gl.uniform1f(uniforms.iteration, spec.iteration);
    const lod = Math.max(0, Math.min(mipImages.length, spec.lod));
    gl.uniform1f(uniforms.lod, lod);
    gl.uniform1i(uniforms.decodeSrgb, colorSpace ? 0 : 1);
    canvas.__blurSampling = { lod, requestedLod: spec.lod, mipCount: mipImages.length + 1, colorSpace };
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    return canvas;
  }

  const API = {
    srgbToLin, linToSrgb, composedAffine,
    hueMatrix, satMatrix, satMatrixCss709, hueMatrixCss, mul3,
    spec, primitives, markup, nodeXml,
    referencePixel, legacyPixel,
    vignetteFactor, vignetteImage,
    cssFor, projectVignette, release, onReady, stats, LUMA601, blurSpec, renderBlur,
    isReady() { return capable; },
    reset() {                 // 测试用
      capable = false; selfTested = false; seq = 0; allFilters.clear();
    },
    get ready() { return capable; },
  };

  global.UtagePostFX = API;
  if (typeof module !== 'undefined' && module.exports) module.exports = API;
})(typeof window !== 'undefined' ? window : globalThis);
