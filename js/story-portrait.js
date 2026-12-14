/**
 * story-portrait.js — 剧情模拟器 Live2D 立绘管线
 *
 * 预铺设：
 *  1. 解析剧本角色名（幼熙SSR）→ Live2D 模型（cha_yoohee_ssr_01）/ Avatar 回退
 *  2. 表情 token（Smile,0|Idle,0.5）→ exp3 切换或标签回退
 *  3. 三档渲染：
 *     - Live2D 运行时（若 window.Live2DCubismCore + 本地 model 就绪）
 *     - texture_00 静态立绘（导出的贴图）
 *     - Avatar_Bust/Whole PNG 回退 → 色块占位
 *  4. 站位 左/中/右 + 暗置（说话人高亮）
 *
 * 数据：data/portrait/{models,characters,aliases,stages/*}.json
 * 资源：assets/live2d/<stem>/…  、 assets/portrait/<Avatar>.png
 */
(function (global) {
  'use strict';

  const POS_CLASS = { 1: 'pos-1', 2: 'pos-2', 3: 'pos-3' };

  /* ===== 官方立绘定位标定（2026-11-19 用 prefab + moc3 导出数据补全）=====
   * 2026-11-18 已按官方 runtime 捕获定准「尺寸」；本轮把 `CHA_*.prefab` 与
   * moc3 canvasInfo 导出来（tools/dump_char_prefabs.py / tools/dump_moc_canvas.py），
   * 补上「画布内的横向/竖向偏移」，两轴位置也变成官方公式。
   *
   * 官方链路（`D:\code\GF2-asset\_analyze\live\official-*.json` 实机捕获 + prefab 反序列化）：
   *   ① RT 画布（RawImage）= `RenderRect × grayoutScale`，中心 =
   *      (640 + Layer.X, 360 + Layer.Y + Character.Y × grayoutScale)（设计像素，原点屏幕中心）。
   *   ② RT space：相机正交尺寸 3.6（世界高 7.2），模型预制体根 **localScale = (1300,1300,1)**、
   *      **localPosition = 0**（全量 434 个角色里 432 个如此；例外只有 2 个 SoundOnly 声道讯息）。
   *   ③ 运行时给模型父节点挂 `Character.Scale / pixelsToUnits(100)` 的缩放
   *      ⇒ mesh world 缩放 = 1300 × Scale/100 = Scale×13（实机 lossyScale 实测吻合）。
   *   ④ 模型局部坐标 = moc 画布像素（moc3 canvasInfo：原点画布中心、PPU≈3796、画布高 8000）。
   *   ⇒ 设计像素 / moc 像素 = **1300 × (Scale/100) × RenderRect.h / (7.2 × PPU)**
   *   ⇒ 画布中心在 RT 画布里的偏移 = `(-RenderRect.x/100, -RenderRect.y/100)` 世界单位
   *      （实测：RenderRect.y=-30 的角色模型世界 y 比 0 高 0.3；x 全库为 0）。
   *
   * 旧实现只标定了「尺寸」，横向把艺术居中、竖向靠「脚底贴底/头顶钳位」猜 ——
   * 实测头顶差 −0.09~+0.01 屏高（建筑师/干扰者偏低）。现在直接用官方公式落位。 */
  const OFFICIAL_RT_WORLD_H = 7.2;        // RT 相机世界高（orthographicSize 3.6 × 2）
  const OFFICIAL_DESIGN_W = 1280;
  const OFFICIAL_DESIGN_H = 720;
  const OFFICIAL_PIXELS_TO_UNITS = 100;   // AdvGraphicManager.PixelsToUnits（IL）
  const OFFICIAL_GRAYOUT_SCALE = 0.99;    // 非说话人 localScale（GrayOutController）
  /* B-06 官方 GrayOutController 真值（_analyze/ogas/engine.beauty.js:301-311）：
   *   `_e(characterLabel, noGrayOutLabels)` 每次 Text 时对每个在场 Character 算
   *   `customColor = scriptColor ? (isLight ? white : disableCommColor)
   *                             : (isLight ? mainColor : subColor)`，
   *   `tintCharacter(id, scriptColor × customColor)`，
   *   `setLayerOrderOffset(layer, isLight ? 100 : 0)`，
   *   `highlightCharacter(id, color, isLight ? 1 : .99, .2)`。
   *   isLight = 本对象在「说话人 label ∪ noGrayOutLabels」里。
   * 即：单人站场同样参与 —— 说话人 #FFFFFF（乘 1）、旁人 #7F7F7F（乘 .5）、
   * 旁人缩放 .99、说话人 order+100。旧实现只在 >=2 人时压暗（multi 门）。 */
  const OFFICIAL_MAIN_COLOR = [1, 1, 1, 1];
  const OFFICIAL_SUB_COLOR = [0.5, 0.5, 0.5, 1];
  const OFFICIAL_ORDER_OFFSET = 100;
  /* D2 官方 AddEffect 的入场瞬态 scriptColor（bundle 序列化值，
   * _analyze/ogas/engine.beauty.js:167）：#6CC9FF α.78431374。只在 AddEffect →
   * 首次 Text/翻页之间生效；之后由 GrayOutController 归一为稳态矩阵。 */
  const COMM_COLOR = [0.42352942, 0.7882353, 1, 0.78431374];
  const COMM_COLOR_HEX = '#6CC9FF';
  const OFFICIAL_DEFAULT_PPU = 3796;      // moc3 canvasInfo 众数（缺 moc3 时兜底）
  const OFFICIAL_DEFAULT_CANVAS = { w: 8000, h: 8000 };

  /** 说话人 ↔ 台上立绘名对齐：幼熙SSR ↔ 幼熙、妮特A ↔ 妮特、
   *  显示名「秘书」↔ 立绘 label「白区工作人员男」也要能对上（传 label 进来）。
   *  先走 UTAGE.displayName（NameText 覆盖 97%），再做宽松包含匹配。 */
  function namesMatchSpeaker(a, b) {
    const norm = (s) => {
      let t = String(s == null ? '' : s).trim();
      if (!t) return '';
      const U = globalThis.UTAGE;
      const hit = U && U.displayName ? U.displayName(t) : '';
      if (hit) t = hit;
      return t.replace(/(SSR|SR|SP|UR)$/i, '').replace(/(投放|演出)$/, '').toLowerCase();
    };
    const na = norm(a);
    const nb = norm(b);
    if (!na || !nb) return false;
    return na === nb || na.includes(nb) || nb.includes(na);
  }

  /* ===== B-08 表情 token 归一化 / 别名（官方 expressionList 命名规则）=====
   * 真相（tools/dump_live2d_expressions.py 文件头 + 全库实测）：
   *   官方 prefab expressionList 的 CubismExpressionData.Name = `EMO_<角色>_<token>_<nn>`，
   *   剧情 token 取倒数第二段（Smile / Angry …；官方资源里有已核实的拼写错误
   *   `Suprised`→Surprised、`Angery`→Angry）。pixi-live2d-display 的命中规则是
   *   `expressionManager.getExpressionIndex(t) = definitions.findIndex(e => e.Name === t)`
   *   —— **精确、区分大小写**。旧导出的 model3 里 Expressions[].Name 仍是整条资源名
   *   （EMO_Destroyer_02_Angry_01），于是剧情 token `Angry` 全部静默 miss
   *   （全库 6,679 个关键帧）。本文件按同一套官方规则做归一 + 别名候选，
   *   与 playMotion 的 namesMatch/别名策略（见 _findAliasMotionModel/_motionNames）对齐。
   *   「表存在但代码漏」（④）的情形走 expressionFiles → def File 映射或运行时注入 def。 */
  const EXPR_TOKEN_FIXES = { suprised: 'Surprised', angery: 'Angry' };
  /** NFKC + 空白归一 + 小写（②类：全半角/大小写/空格）。 */
  function exprNormKey(s) {
    let t = String(s == null ? '' : s);
    try { t = t.normalize('NFKC'); } catch (_) {}
    return t.replace(/\s+/g, ' ').trim().toLowerCase();
  }
  /** 再吃掉下划线/连字符/空格（③类宽松别名）。 */
  function exprLooseKey(s) {
    return exprNormKey(s).replace(/[\s_\-]+/g, '');
  }
  /** 官方资源名 → 剧情 token：EMO_Commander1_02_Smile_01 → Smile（含已核实拼写修正）。 */
  function exprTokenOfName(name) {
    let t = String(name == null ? '' : name).split('/').pop();
    t = t.replace(/\.(exp3\.json|exp3|json)$/i, '');
    const parts = t.split('_');
    const raw = parts.length >= 2 ? parts[parts.length - 2] : t;
    if (!raw) return '';
    const fixed = EXPR_TOKEN_FIXES[raw.toLowerCase()];
    return fixed || raw;
  }
  /** 编辑距离恰 1（官方拼写错误：Surprise→Surprised、Angry→Angery 已在表里，
   *  这里只做长度 ≥4 且唯一命中的兜底，避免误配）。 */
  function exprEditDist1(a, b) {
    const la = a.length, lb = b.length;
    if (la === lb) {
      if (a === b) return false;
      let d = 0;
      for (let i = 0; i < la; i++) if (a[i] !== b[i] && ++d > 1) return false;
      return d === 1;
    }
    if (Math.abs(la - lb) !== 1) return false;
    let x = a, y = b;
    if (la > lb) { x = b; y = a; }
    let i = 0, j = 0, skipped = false;
    while (i < x.length && j < y.length) {
      if (x[i] === y[j]) { i++; j++; continue; }
      if (skipped) return false;
      skipped = true;
      j++;
    }
    return true;
  }

  /** 表情索引：模型 defs（运行时真值）+ 官方 expressionFiles（④查询路径）。
   *  defList: [{Name, File}]；expressionFiles: {token|EMO资源名: exp3相对路径}。
   *  alias 映射的 value 统一为「可传给 model.expression() 的 def Name」；
   *  若 expressionFiles 的 token 在 defs 里没有同名 def，则由 File basename 反查 def；
   *  反查不到时保留 {name: token, file} 交给调用方注入（④）。 */
  function buildExprIndex(defList, expressionFiles, spellingFixes) {
    const fixes = Object.assign({}, EXPR_TOKEN_FIXES, spellingFixes || {});
    const idx = {
      defs: [], names: new Set(), basic: new Map(), loose: new Map(),
      alias: new Map(), aliasVia: new Map(), aliasLoose: new Map(),
      fileToName: new Map(), efFiles: new Map(), efRaw: {},
    };
    const derive = (raw) => {
      const t = exprTokenOfName(raw);
      return t && fixes[t.toLowerCase()] ? fixes[t.toLowerCase()] : t;
    };
    const addAlias = (token, name, via, file) => {
      const k = exprNormKey(token);
      if (!k) return;
      if (!idx.alias.has(k)) {
        idx.alias.set(k, name);
        idx.aliasVia.set(k, via);
        if (file) idx.efFiles.set(k, { name, file });
      }
      const lk = exprLooseKey(token);
      if (lk && !idx.aliasLoose.has(lk)) idx.aliasLoose.set(lk, name);
    };
    for (const d of defList || []) {
      const name = String((d && (d.Name || d.name)) || '');
      if (!name) continue;
      const file = String((d && (d.File || d.file)) || '');
      idx.defs.push({ Name: name, File: file });
      idx.names.add(name);
      idx.basic.set(exprNormKey(name), name);
      idx.loose.set(exprLooseKey(name), name);
      if (file) idx.fileToName.set(file.split('/').pop().toLowerCase(), name);
      addAlias(name, name, 'def-name');
      const t1 = derive(name);
      if (t1) addAlias(t1, name, 'def-name-emo', file);
      const t2 = derive(file);
      if (t2) addAlias(t2, name, 'def-file-emo', file);
    }
    for (const [key, rawFile] of Object.entries(expressionFiles || {})) {
      const file = String(rawFile || '');
      // token 可能是剧情 token（Commander），也可能是 EMO 资源名（旧导出）
      const t0 = String(key);
      const t1 = derive(t0);
      const t2 = derive(file);
      const fb = file.split('/').pop().toLowerCase();
      const byFile = idx.fileToName.get(fb);
      let defName;
      if (byFile) defName = byFile;
      else if (idx.names.has(t0)) defName = t0;
      else if (t1 && idx.names.has(t1)) defName = t1;
      else defName = t0;
      idx.efRaw[t0] = file;
      // 有同名 def / 能把 file 对到 def → 直接映射；否则登记可注入的 {token, file}
      addAlias(t0, defName, 'exprfiles-key', file);
      addAlias(t1, defName, 'exprfiles-key-emo', file);
      if (t2) addAlias(t2, defName, 'exprfiles-file-emo', file);
      idx.efFiles.set(exprNormKey(t0), { name: defName, file });
    }
    return idx;
  }

  /** 单 token 解析（纯函数；运行时 _applyLive2dExpr 与探针 classifyExprToken 共用）。
   *  返回 {cls, name, via, file, fallback}：
   *    cls: ok / normalize / alias / table-only / no-such-expression
   *    fallback: ①类里的「编号变体」基名（Idle02→Idle），只做可见兜底、仍记 miss。 */
  function resolveExprWithIndex(idx, token) {
    const raw = String(token == null ? '' : token);
    const out = (cls, name, via, extra) => Object.assign(
      { cls, name: name || '', via: via || '', file: '', fallback: '' }, extra || {});
    if (!raw || !idx) return out('no-such-expression', '', '');
    if (idx.names.has(raw)) {
      const d = idx.defs.find((x) => x.Name === raw);
      return out('ok', raw, 'def-name', { file: d ? d.File : '' });
    }
    const nb = exprNormKey(raw);
    if (idx.basic.has(nb)) {
      const name = idx.basic.get(nb);
      const d = idx.defs.find((x) => x.Name === name);
      return out('normalize', name, 'case/fullwidth/space', { file: d ? d.File : '' });
    }
    if (idx.alias.has(nb)) {
      const e = idx.efFiles.get(nb);
      const name = idx.alias.get(nb);
      const d = idx.defs.find((x) => x.Name === name);
      // expressionFiles 命中但模型 def 没有同名项 → table-only（运行时注入 def）
      if (!d && e && e.file) return out('table-only', e.name || name, 'exprfiles-inject', { file: e.file });
      return out('alias', name, idx.aliasVia.get(nb) || 'alias', { file: d ? d.File : (e ? e.file : '') });
    }
    const lk = exprLooseKey(raw);
    if (idx.aliasLoose.has(lk)) {
      const name = idx.aliasLoose.get(lk);
      const d = idx.defs.find((x) => x.Name === name);
      return out('alias', name, 'loose', { file: d ? d.File : '' });
    }
    // `_on/_off` 后缀（motion/表情共用的一套别名策略）
    const suf = /^(.*?)(_on|_off|-on|-off)$/i.exec(raw);
    if (suf && suf[1]) {
      const r = resolveExprWithIndex(idx, suf[1]);
      if (r.cls === 'ok' || r.cls === 'normalize' || r.cls === 'alias') {
        return Object.assign({}, r, { cls: 'alias', via: 'strip-suffix' + suf[2].toLowerCase() });
      }
    }
    // 官方拼写错误：长度 ≥4、唯一候选、编辑距离 1
    if (nb.length >= 4) {
      const cands = [];
      for (const [k, name] of idx.alias) {
        if (k.length >= 4 && exprEditDist1(nb, k) && !cands.includes(name)) cands.push(name);
      }
      if (cands.length === 1) {
        const d = idx.defs.find((x) => x.Name === cands[0]);
        return out('alias', cands[0], 'spelling-1', { file: d ? d.File : '' });
      }
    }
    // ④ 官方 expressionFiles 里能直接查到（defs 缺）→ 注入路径
    const ef = idx.efRaw[raw];
    if (ef) return out('table-only', raw, 'exprfiles-token', { file: ef });
    // ① 真缺资源：编号变体（Idle02/Smile02…）登记基名做可见兜底（仍记 miss）
    const fem = /^(.+?)(\d{2,})$/.exec(raw);
    if (fem && fem[1]) {
      const rb = resolveExprWithIndex(idx, fem[1]);
      if (rb.cls === 'ok' || rb.cls === 'normalize' || rb.cls === 'alias') {
        return out('no-such-expression', '', 'near-variant', { fallback: rb.name || fem[1] });
      }
    }
    return out('no-such-expression', '', '');
  }


  const CATALOG_URL = 'data/portrait/characters.json';
  const MODELS_URL = 'data/portrait/models.json';
  const ASSETS_URL = 'data/portrait/assets.json';
  /* 立绘 alpha 包围盒 / 半身裁切（_analyze/measure_frames.js 生成） */
  const FRAMES_URL = 'data/portrait/frames.json';
  /* 官方定位真值（2026-11-19 导出）：角色预制体根变换 / moc3 画布参数 */
  const PREFAB_URL = 'data/portrait/prefab_xform.json';
  const MOC_URL = 'data/portrait/moc_canvas.json';

  /** 这个名字**不可能是角色**：纯数字，或是串了位的资源名。
   *  实测动机：characters.json 里 `0` 被挂到过 `cha_soppo_02`，全量 2224 本里有 67 处
   *  说话人字段就是 `0` —— 会把索普的脸画到一句没有名字的行上。
   *  只挡这两种形状，不挡「映射是猜的」：`src=live2d/live2d-pin` 那 40 条真实出场
   *  39,054 次 / 726 本（玛希雅 9206、薇普拉SR 6221、寇尔芙SR 3214…），
   *  多数是同一角色的形态变体、脸是对的，一律降级反而把正确的立绘抹掉。 */
  const NON_CHAR_NAME = /^\d+$|^(BG|BGM|BGE|SE|SFX|SoundOnly|ITEM)[_A-Z]/i;
  const MATERIAL_DEFAULTS = {
    _Hue: 0, _Contrast: 1, _Brightness: 0, _Saturation: 1,
    _BlurMode: 0, _Radius: 0, _KawaseBlurRadius: 0, _Iteration: 16,
  };
  const MATERIAL_WHITE = [1, 1, 1, 1];

  /* AddEffect 两种通讯 holo 材质的台侧参数表（官方 `GetCharacterMeterial` 按规则
   * 贴图名给角色换同名材质）。参数全部 2026-11-21 从 bundle 实读，dump 见
   * `_analyze/audit_20261120/d03_holo_b_material.json`：
   *   a = SenCharEff_CommunStart_holo_01（pathId 6770088123607418160）
   *       shader `gf_shader/vfx/UV_Effect_Base_Mask_Fast`；
   *       _MaskTex=SenCharEff_CommunStart_holo_02（32×128 噪声条带）、
   *       _MaskTexPannerY=.03（×5 tile = .15 tile/s）；**无 glitch 组**。
   *   b = SenCharEff_Plot_CommunStart_holo_02（pathId -7003943866522960850）
   *       shader `gf_shader/vfx/UV_Effect_Base_Fast`；
   *       _MaskTex=mask_011x（256×256 细亮线）、_MaskTexPannerY=.008（×40 = .32 tile/s）；
   *       材质序列化里另有 glitch/RGB 分离组：_GlitchNumbers=10、_GlitchOffset=.182、
   *       _GlitchXOffset=.523、_GlitchYOffset=.424、_RGBOffset=.131、_Speed=5、
   *       _Saturation=.605。
   *
   * ⚠️ 取证口径（勿删）：b 的**活跃 shader**（UV_Effect_Base_Fast）属性表里没有
   *    _Glitch* 这组 uniform —— 它们是上一个 shader 留存的序列化值；真正声明 glitch
   *    的 `gf_shader/vfx/gf_vfx_rgb_Glitch_Noise_Fast` 只被语料未使用的 holo_02g 变体
   *    与粒子族（二级平层通讯开始等）引用（material_index + shader m_ParsedForm 实读）。
   *    本表按专项审查 D3 的计划把序列化真值接进屏上 glitch 通道（可观测、可一键关掉）；
   *    若后续官方实机帧判定 b 无 glitch，把 b.glitch 置 null 即回退纯 mask 扫描线。
   *
   * glitch 字段映射 = 官方 `gf_vfx_rgb_Glitch_Noise_Fast` 片元
   * （_analyze/ogas/nodes3.pretty.js:4567-4616，Jh/HORIZONTAL 变体）：
   *   numbers → _GlitchNumbers（抖动块条数，shader 循环上限 10）
   *   x/y     → _GlitchXOffset/_GlitchYOffset（每块 UV 位移幅度，×slide 横向扫掠）
   *   rgb     → _RGBOffset（通道偏移：每 seed 在 ±0.15×RGBOffset 内偏移红/蓝）
   *   speed   → _Speed（每秒跳变次数；seed=floor(speed·t)）。 */
  /* ===== 官方立绘通讯染色 + 材质扫描线真值（A35010 / A35026 RenderDoc 核实）===== */
  const _srgbToLin = (c) => (c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4));
  const OFFICIAL_COMM_COLOR_LIN = [_srgbToLin(108 / 255), _srgbToLin(201 / 255), 1, 200 / 255];
  // 2.rdc EID 943 PS cb0[2]: exact linear RGBA for dimmed non-speaking comm portraits.
  const OFFICIAL_COMM_DIM_COLOR_LIN = [0.006743, 0.045048, 0.135633, (200 / 255) * (210 / 255)];
  const OFFICIAL_HOLO_MAIN_COLOR_LIN = [0.09, 0.46, 0.74, 0.78].map((v) => v * Math.pow(2, 2.2));

  /* 全息材质参数（SenCharEff_CommunStart_holo_01 / SenCharEff_Plot_CommunStart_holo_02）：
   *   a = UV_Effect_Base_Mask_Fast（1.rdc / 13b.rdc EID 776）：Noise=holo_02(scale=1,pan=[0,-0.15],distort=0.06),
   *       Mask=holo_02(ST=[1,5,0,0],pan=0.03), sfxScale=0.25, brightness=1, contrast=1
   *   b = UV_Effect_Base_Fast（A35026 / 13a.rdc EID 813）：Noise=mask_021_4x(scale=7,pan=[0.006,0],distort=0.16),
   *       Mask=mask_011x(ST=[0,40,0.37,0],pan=0.008), sfxScale=0.25, brightness=0.5, contrast=0.6
   *   glitch 字段保留 flavor-b 块状错位/RGB 分离真值，默认由 HOLO_GLITCH_ENABLED 开关控制。 */
  const HOLO_MATERIALS = {
    a: {
      ruleImage: 'SenCharEff_CommunStart_holo_01',
      mask: 'assets/fx/rules/SenCharEff_CommunStart_holo_02.png',
      noise: 'assets/fx/rules/SenCharEff_CommunStart_holo_02.png',
      maskST: [1, 5, 0, 0], maskPan: 0.03,
      noiseScale: 1, noisePan: [0, -0.15],
      distortion: 0.06, brightness: 1.0, sfxScale: 0.25, contrast: 1.0,
      plot: false,
      tiles: 5, tilesX: 1, pan: 0.15, gain: 1.2,
      glitch: null,
    },
    b: {
      ruleImage: 'SenCharEff_Plot_CommunStart_holo_02',
      mask: 'assets/fx/png/mask_011x.png',
      noise: 'assets/fx/png/mask_021_4x.png',
      maskST: [0, 40, 0.37, 0], maskPan: 0.008,
      noiseScale: 7, noisePan: [0.006, 0],
      distortion: 0.16, brightness: 0.5, sfxScale: 0.25, contrast: 0.6,
      plot: true,
      tiles: 40, tilesX: 0, pan: 0.32, gain: 0.6,
      glitch: {
        numbers: 10, offset: 0.182,
        x: 0.523, y: 0.424, rgb: 0.131, speed: 5, saturation: 0.605,
        source: 'material_serialized',
      },
    },
  };
  /* 眨眼曲线：0.08s 闭合 + 0.08s 张开（共 0.16s），与常见 Live2D 眨眼时长一致。 */
  const BLINK_CLOSE_MS = 80;
  const BLINK_OPEN_MS = 80;

  class StoryPortrait {
    constructor() {
      this.characters = {};
      this.models = {};
      this.assets = {};
      this.frames = {};
      this.prefabs = {};      // 角色预制体根变换（data/portrait/prefab_xform.json）
      this.mocCanvas = {};    // moc3 canvasInfo（data/portrait/moc_canvas.json）
      this.enabled = true;
      /* Live2D 运行时（js/vendor 三件套：live2dcubismcore + pixi + cubism4 桥）。
       * 剧情里 282 个角色在游戏内本来就是 Live2D 实时渲染，本地只有图集页
       * （直接用会没脸），所以能加载 model3 就优先用模型。
       * 注意：全页只能有「一个」WebGL 上下文给 Live2D 用，见 _ensureApp 注释。 */
      this.live2dEnabled = true;
      this._pixiOk = null;
      this.app = null;            // 共享 PIXI.Application
      this.l2dLayer = null;       // 共享画布宿主（铺在 .stage-charas 上）
      this._layerRO = null;
      this.layerOrders = {};
      this._layerCanvases = new Map();
      this._compositing = false;
      this._darkFx = null;
      /* D2 瞬态 commColor 的对外常量/可观测值（探针/检查器读取）： */
      this.commColorHex = COMM_COLOR_HEX;
      this.commColorRgb = COMM_COLOR.slice(0, 3);
      this._holoFx = null;        // 全息滤镜（惰性建）
      this._scanFilters = [];     // [{slot, f}] Live2D 扫描线（每槽独立，带 alpha 淡入）
      this._scanMasks = {};       // flavor → PIXI.Texture（材质真 _MaskTex）
      /* D3：flavor-b 的 glitch/RGB 分离组**默认关闭**（证据一致性）。
       * b 材质（SenCharEff_Plot_CommunStart_holo_02）序列化里确有 `_GlitchNumbers=10` /
       * `_GlitchXOffset=.523` / `_GlitchYOffset=.424` / `_RGBOffset=.131` / `_Speed=5`
       * （dump：_analyze/audit_20261120/d03_holo_b_material.json），但**活跃 shader
       * `gf_shader/vfx/UV_Effect_Base_Fast` 的属性表里没有这组 uniform —— 不消费**；
       * 真正声明 glitch 的 `gf_shader/vfx/gf_vfx_rgb_Glitch_Noise_Fast` 只被语料未使用
       * 的 02g 变体与粒子族（二级平层通讯开始等）引用。因此在拿到官方帧/实机取证
       * 证明 b 确实出 glitch 之前，不允许它默认生效：屏上保持纯 _MaskTex 扫描线
       * （与旧基线逐像素一致）。真值字段留在 HOLO_MATERIALS.b.glitch，需要时用
       * setHoloGlitch(true) 打开（探针据此做开/关 A-B）。 */
      this.HOLO_GLITCH_ENABLED = false;
      this._lipStarted = false;   // 口型/眨眼 ticker 只挂一次
      /* adv_setting 的 LipSynch / EyeBlink 配置表：utage-setting.js 的 load() 只搬
       * layers/characters/textures/particles/params，这两张表要本文件按 UTAGE.url
       * 自己补一次（见 _hydrateSettingExtras），拿到后写回 UTAGE.lipSynch / .eyeBlink。 */
      this._settingExtrasP = null;
      this._lipSample = null;
      this._lipVoicedShot = null;
      this.playerRef = null;      // 由 index.html 注入，口型需要读 player.typing
      this._speaker = '';         // 当前说话人（多立绘压暗用）
      this._noGrayOut = [];
      this._speakerSet = false;   // 宿主是否接入了说话人语义（未接入时口型不过滤）
      /* 多段表情序列：槽位是异步建的（Character 之后才 create），命令先到先暂存；
       * 序列本身按角色实例挂在 slot._exprSeq 上，见 setExpression。 */
      this._pendingExpr = new Map();   // name → 命令原始参数（槽位未建时）
      this._pendingSwapOut = new Map();
      /* B-08：表情 token miss 不再静默 —— 槽位级 `_lastExprMiss` + 实例级滚动日志。
       * 旧实现 `m.expression(token)` 找不到就返回 false，没有任何记录；全库 7.75% 的
       * 表情关键帧因此静默不生效。现在①真缺资源记 {token, reason}，②③归一/别名命中后
       * 记录 `_lastExprResolved`（探针据此断言「命中了、参数有变化」）。 */
      this._exprMissLog = [];
      this._exprMissCounts = new Map();   // `${reason}|${token}` → 次数
      this._exprMissTotal = 0;
      this._exprInjectTotal = 0;          // ④ 官方表有、model3 没有 → 运行时注入 def 次数
      /* B-05：无静态后备的慢载换人（42 角色没有 assets.json staticPng）。
       * 旧实现一律 4s 兜底：模型超过 4s 才就绪时，定时器先把旧人放走，台上只剩
       * 「新人还在加载 / 只有剪影」的空窗。这类槽位把旧人让位上限放宽到 14s，
       * 且只有新槽真的画出可见内容（模型/静态图/占位）后才放行（见 _armHandoffHold /
       * _flushSwapOut / _markVisualReady）。有 staticPng 的仍是 4s 语义不变。
       * 两个上限都放在实例上：探针可注入更短的窗口做压缩测试。 */
      this.visualFallbackMs = 4000;        // 首次可见占位兜底（所有槽位）
      this.handoffWaitMs = 4000;           // 有静态后备：旧人让位等待上限
      this.handoffWaitNoStaticMs = 14000;  // 无静态后备：旧人让位等待上限（B-05）
      this._charMaterials = new Map();
      /* B-07：AllCharacterLayers 逗号批量材质 = 官方逐对象写材质。槽位是异步建的
       * （Character → SetShader 同批时命令先到），此时 UTAGE 已登记的在场角色先记
       * 在这里，_ensureSlot 建槽时补应用；对象销毁（离场/换本）即失效。 */
      this._pendingCharShader = new Map();   // prop → { names:Set, value, useDefault }
      this._lastCharShaderAll = null;        // 最近一次 All 批量材质（探针/检查器读数）
      /* data/fx/rules.json（D17：holo 风味别再硬编码单条路径；_map 是规则贴图→
       * 规则档名的官方映射表），init 时随其它清单一起拉取。 */
      this._fxRules = null;
      /* 命名背景/贴图对象的材质暗角：背景层元素 → {target, drm, mh, ov}。
       * 官方 SetShader 的 FindObject 落在这类对象上时，材质挂在**该实例**；
       * 旧实现落空后写 #stage（全屏黑纱），见 _applyNamedBgRamp。 */
      this._bgRamp = new Map();
      /* 指挥官性别立绘（7.3）：『指挥官』『指挥官一代』各登记两份资源，
       * FileName=男 / FileName1=女（IL：Video 里同一 boolean ==0 → _Male.usm，
       * !=0 → _Female.usm；BootInit 为 true 且 FileName1 非空时选 FileName1）。
       * 这里按角色记两套候选 + 盘上可用性（从 assets.json 内存清单判断，不发网络探测），
       * resolve() 时按玩家性别选；缺模型/贴图时**显式回退 FileName(_01)** 并记内部日志，
       * 不伪造、也不制造 404 控制台错误。 */
      this._genderVariants = new Map();   // label → { male:{...}, female:{...} }
      this._genderFallback = [];          // [{name, requested, wanted, used, reason}]
      this._genderOverride = null;         // 探针/宿主 setGender() 显式指定
      /* 冷加载动作（PlayCharAnim）：命令常早于 Character 的模型挂载（M09011 r9→r10），
       * 旧实现直接返回 false 丢掉首个动作。这里按角色名暂存「最后一次请求」，
       * 模型就绪时重放；换人/离场/换本清掉，迟到完成不会串到别的实例。 */
      this._pendingMotion = new Map();     // name → { state, at }
      this._motionHistory = [];            // 诊断/探针：[{name,state,t,phase,reason,...}]
      this._motionHistSeq = 0;
      /* B-04 运行时动作权威优先（2026-11-21 全量导出后收口）
       * 真值：官方播放走预制体 `Live2DMotions.animationData`（clip），
       * `tools/dump_live2d_motions.py` 已把全部 50 个 stem / 99 个 state（91 权威
       * motion3 + 8 历史 generic）导到 `assets/portrait/<STEM>/motions/`，manifest 的
       * `authoritative` 标记来源。model3 的 `FileReferences.Motions` 只是同名文件兜底，
       * 同名 state 的内容可能与 animationData 不一致（库里 off/on/ntp 各有多份不同版本）。
       * 已核对的角色先按国服动作表查找，再使用权威 motion3 或同角色 model3。
       * `motionPriority='model3-first'` 可一键回到旧顺序（旧口径的回归对照）。
       * 权威文件缺失/坏时**不静默**：回退 model3 并在 `_lastMotion.fallbackFrom`
       * 与 `_motionFallbackLog` 留下 {from:'authoritative', reason, file}。 */
      this.motionPriority = (StoryPortrait.motionPriority === 'model3-first')
        ? 'model3-first' : 'authoritative';
      this._motionFallbackLog = [];        // 权威 → 兜底的回退记录（诊断/探针）
      this._authoritativeMotionFiles = new Map();  // 权威 motion3 url → 校验结果缓存
      /* 立绘取景/落位（2026-11-19：官方 prefab + moc3 导出后两轴都按官方公式）：
       *   · 尺寸 = artBox(moc 像素) × 官方系数 K（见文件头与 _officialGeom）；
       *     不按 RenderRect 画框 / 舞台槽位 / 同台人数 contain 或缩放。
       *   · 槽位盒 = 官方 RT 画布 = RenderRect × grayout(0.99)，中心 =
       *     (640+Layer.X, 720-(360+Layer.Y+Character.Y×grayout))。
       *   · 画内偏移：模型原点 = moc 画布中心；预制体根 scale=1300、运行时父节点
       *     再乘 Scale/100，prefab 实例位置 = -RenderRect.xy/pixelsToUnits。
       *     见 `_officialGeom` / `_artRectDesign` / `_place`；数据在
       *     data/portrait/{prefab_xform,moc_canvas}.json（tools/dump_char_prefabs.py、
       *     tools/dump_moc_canvas.py 生成）。 */
      this.slots = new Map(); // name → {el, target, expr}
      /* 只应用最新舞台快照，资源加载各自跟随槽位。 */
      this._stageGen = 0;
      this._stageQueue = Promise.resolve();
      this.host = null;
      this._ready = null;
      this.lastStatus = 'idle';
    }

    _live2dReady() {
      if (this._pixiOk !== null) return this._pixiOk;
      this._pixiOk = !!(this.live2dEnabled
        && typeof window !== 'undefined'
        && window.PIXI && window.PIXI.live2d && window.PIXI.live2d.Live2DModel
        && window.Live2DCubismCore);
      return this._pixiOk;
    }

    /**
     * 全页共用一个 PIXI.Application（一个 WebGL 上下文）。
     * 为什么不能一个角色一个 Application：
     * cubism4 桥的 internalModel.updateWebGLContext() 里有
     *     CubismShader_WebGL.getInstance()._shaderSets = []
     * ——shader 缓存是「进程级单例」而不是按上下文分桶，所以多开上下文时，
     * 后挂载的模型会把先挂载那份的 program 作废，画的时候 drawElements 直接
     * GL_INVALID_OPERATION，人物整块画不出来（而且谁活下来取决于挂载顺序，
     * 表现就是三个人只有一个人有脸）。共享一个上下文后彻底没有这个问题。
     */
    _ensureApp() {
      if (!this._live2dReady()) return null;
      if (!this.host) this.attach();
      if (!this.host) return null;
      let layer = this.l2dLayer;
      let changedLayer = false;
      // UtageStage.load 会 replaceChildren() 清空 #stage-charas，
      // 共享画布被摘掉时要重新挂回去（Application 本身不重建，上下文才保得住）
      if (!layer || !layer.isConnected || !this.host.contains(layer)) {
        layer = document.createElement('div');
        layer.className = 'l2d-layer';
        this.host.append(layer);
        this.l2dLayer = layer;
        changedLayer = true;
      }
      if (!this.app) {
        const app = new PIXI.Application({
          backgroundAlpha: 0, antialias: true, autoDensity: true,
          resolution: Math.min(2, (window.devicePixelRatio || 1)),
          resizeTo: layer,
        });
        layer.appendChild(app.view);
        this.app = app;
        /* 浏览器缩放（Ctrl+滚轮）/ 拖到另一块屏后 devicePixelRatio 会变，而 PIXI 的
         * resolution 是建 app 时定死的：不跟着改就继续拿旧分辨率的后备缓冲，再被浏览器
         * 放大 —— 立绘糊成一片（2026-11-21 实测：100% 打开后缩放到 150%，canvas 覆盖
         * 只有 0.667，即 2/3 的有效像素）。窗口 resize 时校正一次。 */
        this._syncDpr();
        if (!this._onWinResize) {
          this._onWinResize = () => { if (this._syncDpr()) this._refitAll(); };
          try { window.addEventListener('resize', this._onWinResize); } catch (_) {}
        }
        app.stage.sortableChildren = true;
        app.renderer.on('postrender', () => this._presentLayers());
        this._startLipSync();
        if (typeof ResizeObserver !== 'undefined') {
          this._layerRO = new ResizeObserver(() => this._refitAll());
          this._layerRO.observe(layer);
        }
      } else if (!this.app.view.isConnected) {
        layer.appendChild(this.app.view);
      }
      if (changedLayer && this.app.resizeTo !== layer) {
        this.app.resizeTo = layer;
        this._layerRO?.disconnect();
        this._layerRO?.observe(layer);
      }
      return this.app;
    }

    /** One Cubism WebGL context, with separate presentation canvases when portraits
     * straddle background/Sprite layers. Only mixed orders need the extra passes.
     * The final full render keeps extract.pixels() and art-box measurement usable.
     * Cubism consumes deltaTime once, so these passes do not advance animations. */
    _presentLayers() {
      if (this._compositing || this._measuring || !this.app || !this.l2dLayer) return;
      const groups = new Map();
      for (const slot of this.slots.values()) {
        if (!slot.model || !slot.el.isConnected) continue;
        const order = this._portraitOrder(slot);
        if (!groups.has(order)) groups.set(order, new Set());
        groups.get(order).add(slot.model);
      }
      for (const [order, canvas] of this._layerCanvases) {
        if (groups.size < 2 || !groups.has(order)) {
          canvas.remove();
          this._layerCanvases.delete(order);
        }
      }
      this.l2dLayer.style.zIndex = String(groups.keys().next().value ?? 190);
      this.app.view.style.visibility = groups.size > 1 ? 'hidden' : '';
      /* 单角色时原本直接渲染到主画布；但材质暗角（_DarkRampMask）需要对**单个角色**
       * 做纵向遮罩，而 CSS mask 只能加在按 order 分离的 presentation canvas 上
       * （主画布是所有角色共享的，遮罩会误伤别人）。所以「有角色带暗角」时也走分离层。 */
      if (groups.size < 2) return;
      const app = this.app;
      const models = [...groups.values()].flatMap(group => [...group]);
      const saved = models.map(model => [model, model.renderable]);
      this._compositing = true;
      try {
        for (const [order, group] of groups) {
          let canvas = this._layerCanvases.get(order);
          if (!canvas) {
            canvas = document.createElement('canvas');
            canvas.className = 'l2d-presentation';
            canvas.dataset.order = String(order);
            this._layerCanvases.set(order, canvas);
          }
          if (canvas.parentNode !== this.host) this.host.append(canvas);
          canvas.style.zIndex = String(order);
          if (canvas.width !== app.view.width) canvas.width = app.view.width;
          if (canvas.height !== app.view.height) canvas.height = app.view.height;
          for (const [model, renderable] of saved) model.renderable = renderable && group.has(model);
          app.renderer.render(app.stage);
          const ctx = canvas.getContext('2d');
          ctx.clearRect(0, 0, canvas.width, canvas.height);
          ctx.drawImage(app.view, 0, 0);
        }
      } finally {
        for (const [model, renderable] of saved) model.renderable = renderable;
        try { app.renderer.render(app.stage); }
        finally { this._compositing = false; }
      }
    }

    _portraitOrder(slot) {
      /* 官方的排序**带**（Layer.Order）：presentation canvas 分组、与背景/特效的
       * 前后关系都按它算。注意这里**不含** B-06 的说话人 order+100 —— 那是同一
       * 排序上下文内部的提层（官方 setLayerOrderOffset 改的是层内 offset），
       * 只落到 DOM/PIXI 的显示 zIndex（见 _layoutSlot 的 displayOrder），
       * 不改「排序带」本身（否则背景/特效的插层关系也会被 +100 打乱）。 */
      return this.layerOrders[slot.layer] ?? slot.order
        ?? globalThis.UTAGE?.layerOrder(slot.layer, 190) ?? 190;
    }

    /** 显示 zIndex = 排序带 + 官方说话人偏移（B-06：说话人 +100，旁人 +0）。 */
    _displayOrder(slot) {
      return (Number(this._portraitOrder(slot)) || 0) + (Number(slot._orderOffset) || 0);
    }

    setLayerOrders(orders = {}) {
      this.layerOrders = { ...orders };
      for (const slot of this.slots.values()) this._layoutSlot(slot);
    }

    /** CSS moves the slot; the shared WebGL model follows every moving frame.
     *  （独立 rAF 句柄 `_trackRaf`：`_moveRaf` 归换层移动 relocate 用，别互相取消。） */
    trackLayout(slot, seconds) {
      cancelAnimationFrame(slot._trackRaf);
      const until = performance.now() + seconds * 1000;
      const step = () => {
        if (!slot.el.isConnected || this.slots.get(slot.name) !== slot) return;
        if (slot.model) this._fitLive2d(slot);
        if (performance.now() < until) slot._trackRaf = requestAnimationFrame(step);
        else { slot.el.style.transition = ''; slot._trackRaf = null; }
      };
      slot._trackRaf = requestAnimationFrame(step);
    }

    /* ---- 官方 MoveToTarget（AdvGraphicObject.MoveToTarget, RVA 0x5BBEF0）----
     * begin = 当前 localPosition；end = (targetPosition.x, targetPosition.y)；
     * Timer 线性推进，**不动 alpha**；起播前先 FadeTimer.SkipToEnd（打断旧移动
     * 直接落到旧终点，而不是从半路岔出去）。这里用 rAF 逐帧改槽位 localX/localY，
     * 每帧重排并重投影 Live2D 模型 —— 共享画布上的模型不吃 CSS transform。 */

    /** 官方 MoveToTarget 起播前会对 `FadeTimer` 调 `SkipToEnd`：正在播的**入场**淡入
     *  直接跳到终值 alpha=1（退场用的是独立的 `FadeOutTimer`，官方**不**动它 ——
     *  IL 见 `_analyze/il_portrait/graphic.txt:5596-5602` 与
     *  docs/立绘演出差距-淡入淡出与位移-20261117.md §9 的订正）。
     *  网页端入场是 `.enter` 的 CSS 动画 + Live2D 的 `_fadeModel` rAF，这里一起按到终值。
     *  用**内联** `animation: none` 而不是摘 `.enter`：`_applyState` 每次重排都会重新
     *  `cl.add('enter')`，摘掉再挂回会让动画从头重播（等于又淡入一遍），内联属性盖得住。 */
    _skipFadeIn(slot) {
      if (!slot) return;
      if (slot._exiting) return;              // 退场中：官方不碰 FadeOutTimer
      if (slot.el) {
        slot.el.style.animation = 'none';
        slot.el.style.opacity = '1';
      }
      /* 模型可能还没挂上（加载中）：此时只按 DOM 侧，_alphaTo 不要提前置 1 ——
       * 否则模型挂上后 _applyLive2dLook 会因为「_alphaTo === 目标」直接 return，
       * 模型的 alpha 永远停在 0（A02003 r140 实测漏画一个角色）。 */
      if (slot.model) {
        if (slot._fadeRaf) { cancelAnimationFrame(slot._fadeRaf); slot._fadeRaf = 0; }
        if (slot._fadeHold) { clearTimeout(slot._fadeHold); slot._fadeHold = 0; }
        this._setSlotAlpha(slot, 1);
        slot._alphaTo = 1;
      }
    }

    /** 换层移动：旧层的「全局位置」→ 新层中心，按 seconds 线性滑过去。
     *  返回是否真的开始了移动（槽位不在台上 / 同层返回 false）。 */
    relocate(name, layerName, { seconds = 0.2, delay = 0, onUpdate = null } = {}) {
      const slot = this.slots.get(name);
      if (!slot || !layerName) return false;
      const oldLayer = slot.layer || '中';
      if (oldLayer === layerName) return false;
      this._finishMove(slot);                 // 官方先 SkipToEnd
      this._skipFadeIn(slot);                 // 官方 MoveToTarget 也 SkipToEnd 入场淡入
      const U = globalThis.UTAGE;
      const centerX = (n) => (U && U.layerCenterX ? U.layerCenterX(n)
        : (n === '左' ? 0.266 : n === '右' ? 0.734 : 0.5));
      const yOf = (n) => Number((U && U.layers && U.layers[n] && U.layers[n].Y) || 0);
      /* 换层瞬间「世界坐标不变」（ChangeLayer case 2 sets SetParent worldPositionStays）：
       * 旧层中心与 Y 的差值就是新层坐标系里的起点。 */
      const dx = (centerX(oldLayer) - centerX(layerName)) * ((U && U.DESIGN_W) || 1280);
      const dy = yOf(oldLayer) - yOf(layerName);
      const from = { x: (Number(slot.localX) || 0) + dx, y: (Number(slot.localY) || 0) + dy };
      slot.layer = layerName;
      slot.pos = POS_MAP[layerName] || slot.pos || 2;
      slot.localX = from.x;
      slot.localY = from.y;
      this._layoutSlot(slot);
      if (slot.model) this._fitLive2d(slot);
      return this.moveLocal(name, { x: 0, y: 0 }, { seconds, delay, from, onUpdate });
    }

    /** 把槽位从 from（缺省 = 当前 local）线性滑到 to；seconds=0 即瞬时落位。 */
    moveLocal(name, to, { seconds = 0.2, delay = 0, from = null, onUpdate = null } = {}) {
      const slot = this.slots.get(name);
      if (!slot) return false;
      const dur = Math.max(0, Number(seconds) || 0) * 1000;
      const wait = Math.max(0, Number(delay) || 0) * 1000;
      this._finishMove(slot);
      const fromX = from && Number.isFinite(Number(from.x)) ? Number(from.x) : (Number(slot.localX) || 0);
      const fromY = from && Number.isFinite(Number(from.y)) ? Number(from.y) : (Number(slot.localY) || 0);
      const toX = Number(to && to.x) || 0;
      const toY = Number(to && to.y) || 0;
      const step0 = () => {
        slot.localX = fromX; slot.localY = fromY;
        this._layoutSlot(slot);
        if (slot.model) this._fitLive2d(slot);
      };
      if (dur <= 0) {                      // 官方 time=0：瞬时
        slot.localX = toX; slot.localY = toY;
        this._layoutSlot(slot);
        if (slot.model) this._fitLive2d(slot);
        if (onUpdate) { try { onUpdate(toX, toY); } catch (_) {} }
        return true;
      }
      const token = {};
      slot._move = { token, toX, toY, onUpdate, fromX, fromY };
      const t0 = performance.now() + wait;
      /* 逐帧步进：到点前停在起点（官方 Timer 的 delay 语义），之后线性插值。 */
      const step = () => {
        if (!slot.el || !slot.el.isConnected || this.slots.get(name) !== slot) return;
        if (!slot._move || slot._move.token !== token) return;
        if (performance.now() < t0) { slot._moveRaf = requestAnimationFrame(step); return; }
        const k = Math.max(0, Math.min(1, (performance.now() - t0) / dur));
        const x = fromX + (toX - fromX) * k;
        const y = fromY + (toY - fromY) * k;
        slot.localX = x; slot.localY = y;
        this._layoutSlot(slot);
        if (slot.model) this._fitLive2d(slot);
        if (onUpdate) { try { onUpdate(x, y); } catch (_) {} }
        if (k < 1) slot._moveRaf = requestAnimationFrame(step);
        else { slot._move = null; slot._moveRaf = 0; }
      };
      step0();                              // 延迟期间停在起点
      slot._moveRaf = requestAnimationFrame(step);
      return true;
    }

    /** 立刻落到进行中移动的终点（官方 MoveToTarget 起播前的 FadeTimer.SkipToEnd）。 */
    _finishMove(slot) {
      const m = slot && slot._move;
      if (!m) return false;
      cancelAnimationFrame(slot._moveRaf);
      slot._moveRaf = 0;
      slot._move = null;
      slot.localX = m.toX;
      slot.localY = m.toY;
      this._layoutSlot(slot);
      if (slot.model) this._fitLive2d(slot);
      if (m.onUpdate) { try { m.onUpdate(m.toX, m.toY); } catch (_) {} }
      return true;
    }

    /* ---- 补间期间的 Live2D 重投影 ----
     * `Tween MoveTo/ScaleTo` 改的是槽位 el 的 CSS transform；模型在共享画布上，
     * 只有 _fitLive2d 重新读 getBoundingClientRect 才会跟过去。补间存续期间把槽位
     * 加进 _followers，用一个 rAF 循环逐帧重投影（引用计数，同目标多条补间互不干扰）。 */
    follow(slot) {
      if (!slot) return;
      slot._follows = (slot._follows || 0) + 1;
      if (!this._followers) this._followers = new Set();
      this._followers.add(slot);
      this._ensureFollowLoop();
    }

    unfollow(slot) {
      if (!slot) return;
      slot._follows = Math.max(0, (slot._follows || 0) - 1);
      if (slot._follows > 0) return;
      if (this._followers) this._followers.delete(slot);
      if (slot.model) this._fitLive2d(slot);
      if (this._followers && !this._followers.size && this._followRaf) {
        cancelAnimationFrame(this._followRaf);
        this._followRaf = 0;
      }
    }

    _ensureFollowLoop() {
      if (this._followRaf) return;
      const step = () => {
        this._followRaf = 0;
        if (!this._followers || !this._followers.size) return;
        for (const s of this._followers) {
          if (!s.model || !s.el || !s.el.isConnected) continue;
          this._fitLive2d(s);
        }
        this._followRaf = requestAnimationFrame(step);
      };
      this._followRaf = requestAnimationFrame(step);
    }

    /** 把当前 devicePixelRatio（上限 2）同步到 PIXI 的 renderer.resolution。
     *  resolution 只决定后备缓冲像素；改完必须 resize 才生效。共享画布的分层展示
     *  画布（_presentLayers）与 `_bgApp` 都按 app.view 尺寸重建，跟着一起更新。
     *  返回是否变过（调用方据此决定要不要重排模型/重测 artBox）。 */
    _syncDpr() {
      const dpr = Math.min(2, (window.devicePixelRatio || 1));
      if (!(dpr > 0)) return false;
      let changed = false;
      for (const app of [this.app, this._bgApp]) {
        if (!app || !app.renderer) continue;
        if (Math.abs((app.renderer.resolution || 1) - dpr) > 1e-3) {
          app.renderer.resolution = dpr;
          try { app.resize(); } catch (_) {}
          changed = true;
        }
      }
      return changed;
    }

    _refitAll() {
      this._syncDpr();
      this.app?.resize?.();
      for (const s of this.slots.values()) if (s.model) this._fitLive2d(s);
    }

    /** 槽位在共享画布坐标系里的矩形（px） */
    _slotRect(slot) {
      const layer = this.l2dLayer || this.host;
      const r = (slot.el || layer).getBoundingClientRect();
      const lr = layer.getBoundingClientRect();
      return {
        x: r.left - lr.left, y: r.top - lr.top,
        w: r.width || 420, h: r.height || 560,
      };
    }

    /** 槽位当前 CSS transform 的缩放系数（Tween ScaleTo/ScaleFrom 写进去的）。
     *  读 inline transform 而不是 computed matrix：补间每帧写它，取到的就是当帧值。 */
    _cssScale(el) {
      const m = /scale\(\s*(-?[\d.]+)\s*(?:,\s*(-?[\d.]+)\s*)?\)/.exec(String((el && el.style && el.style.transform) || ''));
      if (!m) return 1;
      const s = parseFloat(m[1]);
      return Number.isFinite(s) && s > 0.01 ? s : 1;
    }

    async _mountLive2d(slot, url) {
      const app = this._ensureApp();
      if (!app || !url) return false;
      try {
        const model = await PIXI.live2d.Live2DModel.from(url, { autoInteract: false });
        /* 换页/换本清理后迟到的加载完成：只能影响自己的实例。槽位已从台面
         * 移除（或已被同名新实例取代）时，丢弃这次加载结果，绝不能挂到新舞台上。 */
        if (!this.app || this.slots.get(slot.name) !== slot || (slot._visualReady && slot._exiting)) {
          try { model.destroy(); } catch (_) {}
          return false;
        }
        this.app.stage.addChild(model);
        if (slot._charaHolo) {
          slot._charaHolo.destroy();
          slot._charaHolo = null;
          slot._charaHoloSrc = '';
          slot._charaHoloFlavor = '';
        }
        slot.model = model;
        slot.app = this.app;
        slot.live2d = true;
        slot.staticImg = false;
        /* vendor（pixi-live2d-display）在 model3.json Groups 声明了 EyeBlink 参数时
         * 会自动建 internalModel.eyeBlink，但间隔是写死的 4~11s 默认值、且不看官方
         * EyeBlink 表（None 角色也照眨）。官方语义见 _driveEyeBlink 注释：这里停用
         * vendor 自带眨眼，改由 adv_setting.EyeBlink 表驱动。 */
        try {
          const im0 = model.internalModel;
          if (im0 && im0.eyeBlink) im0.eyeBlink = null;
        } catch (_) {}
        this._bindLipSync(slot);
        this._initSlotBlink(slot);
        this._fitLive2d(slot);
        /* 首帧就挂上合成层 AlphaFilter 并置 0：Cubism 不用 model.alpha 混合，
         * 只写 model.alpha=0 会让入场第一帧实心闪一下（8.1）。 */
        const mountFade = this._alphaFilter(slot);
        if (mountFade) {
          mountFade.alpha = 0;
          model.filters = this._composeFilters(slot);
        }
        /* 入场淡入：CSS 的 .chara.enter 动画管不到共享画布，这里自己做。
         * 时长/延迟/线性曲线的官方真值见 _applyLive2dLook 注释。
         * 正常路径 _applyState 紧跟着就会调 _applyLive2dLook；这个 rAF 只是
         * 「没人来调」时的兜底（工坊 show() 之外的路径）。 */
        model.alpha = 0;
        slot._shown = false;
        slot._alphaTo = null;
        requestAnimationFrame(() => {
          /* _exiting：模型加载完成前槽位已进入退场淡出 —— 不能再拉回来淡入 */
          if (slot.model === model && !slot._shown && !slot._exiting) this._applyLive2dLook(slot, { alpha: 1 });
        });
        /* 首帧常在 internalModel.update 之前，量不到人物像素：补几次重试，量到即停 */
        let tries = 0;
        const retry = () => {
          if (slot.model !== model || tries++ > 10) return;
          if (slot.model._artBox && !slot.model._artBox.whole) return;
          this._fitLive2d(slot);
          setTimeout(retry, 120);
        };
        setTimeout(retry, 120);
        return true;
      } catch (e) {
        this._teardownLive2d(slot);
        return false;
      }
    }

    _fitLive2d(slot) {
      const app = this.app, model = slot.model;
      if (!app || !model) return;
      if (model.parent !== app.stage) app.stage.addChild(model);
      /* 兜底：Cubism 的 renderer 还绑在别的 WebGL 上下文上（上下文丢失重建过、
       * 或将来有人多开了 Application）就会静默画成空白，这里强制它重绑一次。 */
      const cr = model.internalModel && model.internalModel.renderer;
      if (cr && cr.gl && cr.gl !== app.renderer.gl) model.glContextID = -1;
      const hostEl = this.host || document.getElementById('stage-charas');
      /* 量 artBox 时用整块舞台当测量区：槽位（RT 画布）可能有一部分在画面外
       * （官方画布比屏幕大，如建筑师 1450px），按槽位扫会把艺术截掉。 */
      const rect = {
        x: 0, y: 0,
        w: (hostEl && hostEl.clientWidth) || 1600,
        h: (hostEl && hostEl.clientHeight) || 900,
      };
      const im = model.internalModel;
      const iw = (im && im.width) || 1024, ih = (im && im.height) || 1024;

      /* Cubism 画布常是 8000x8000，人物只占其中一小块，getBounds() 量到的也是画布框。
       * 所以先按「画布刚好装进槽位」的比例试渲染一次，读像素 alpha 包围盒，
       * 得到人物在模型坐标系里的真实矩形，之后再按实机半身取景定标。
       * 量之前要把同台的其它模型藏起来，否则包围盒会把邻居也算进去。
       * 注意：量不到（首帧还没 update）时不能缓存失败结果，否则整场都是「看不见的人」。 */
      if (!model._artBox || model._artBox.whole) {
        const hidden = [];
        for (const o of app.stage.children) {
          if (o !== model && o.visible) { o.visible = false; hidden.push(o); }
        }
        try { im && im.update && im.update(0.016, null, {}); } catch (_) {}
        const s0 = Math.min(rect.w / iw, rect.h / ih) * 0.9;
        model.scale.set(s0);
        model.x = rect.x + (rect.w - iw * s0) / 2;
        model.y = rect.y + (rect.h - ih * s0) / 2;
        try {
          /* 量 artBox 时临时把「合成层 alpha」拉回 1：入场淡入期间 fade 滤镜
           * alpha≈0 时 PIXI 直接跳过绘制，量出来会是空的（冷加载首帧常见）。
           * 暗角滤镜只乘 rgb 不动 alpha，不影响 alpha 包围盒与 luma 主体阈值。 */
          const savedAlpha = model.alpha;
          const savedFade = slot._fadeFx ? Number(slot._fadeFx.alpha) : null;
          /* 滤镜会把渲染区裁到 getBounds()（vendor 只算 0..画布宽高，见
           * _patchFilterBounds）：重测时若还挂着滤镜，画在画布外的部件会被切掉、
           * artBox 量小。测量期间摘掉滤镜，量完原样还原。 */
          const savedFilters = model.filters;
          model.filters = null;
          model.alpha = 1;
          if (slot._fadeFx) slot._fadeFx.alpha = 1;
          this._measuring = true;
          try {
            app.render();
            const box = this._alphaBox(app, rect);
            if (box && box.w > 4 && box.h > 4) {
              /* 全身 alpha 外接框（含脚底黑影，仅用于给滤镜 bounds 留足范围；
               * 画在 moc 画布外的枪口/裙摆/发丝靠它才不会被滤镜裁掉）。 */
              model._artBounds = {
                x: (box.x - model.x) / s0, y: (box.y - model.y) / s0,
                w: box.w / s0, h: box.h / s0,
              };
              /* 只保留「有亮度」的主体：脚底黑影/留白会把盒底撑大。
               * luma:18 滤掉深色阴影后，再取上部 ~72% 高 = 实机「头到大腿」取景。
               * 不能砍到 60%：砍完高度却保留全身横宽，frameAspect 会涨到 1.7~1.9，
               * 槽位顶到宽度上限，双人同框横向重合近七成。
               * 也不能不砍：全高当取景的话单人只有 ~22% 屏宽，比实机 ~30% 偏瘦。 */
              const tight = this._alphaBox(app, rect, 40, { luma: 18 }) || box;
              const bustH = tight.h * 0.72;
              /* 在上半身带内重测宽度：地面黑影/展开裙摆不在带内，横宽回到本体 */
              const bust = this._alphaBox(app, {
                x: tight.x, y: tight.y, w: tight.w, h: bustH,
              }, 40) || { x: tight.x + tight.w * 0.1, y: tight.y, w: tight.w * 0.8, h: bustH };
              model._artBox = {
                x: (bust.x - model.x) / s0, y: (bust.y - model.y) / s0,
                w: bust.w / s0, h: (Math.min(bust.h, bustH) || bustH) / s0,
              };
            } else {
              model._artBox = { x: 0, y: 0, w: iw, h: ih, whole: true };
              slot._fitTries = (slot._fitTries || 0) + 1;
            }
          } finally {
            this._measuring = false;
            model.alpha = savedAlpha;
            if (slot._fadeFx && savedFade != null) slot._fadeFx.alpha = savedFade;
            model.filters = savedFilters;
          }
        } catch (_) {
          model._artBox = { x: 0, y: 0, w: iw, h: ih, whole: true };
        } finally {
          this._measuring = false;
        }
        for (const o of hidden) o.visible = true;
      }
      this._patchFilterBounds(model);
      const ab = model._artBox;
      const asp = ab.w / ab.h;
      if (Math.abs((slot.frameAspect || 0) - asp) > 0.05) slot.frameAspect = asp;
      slot.artBox = { x: ab.x, y: ab.y, w: ab.w, h: ab.h };
      slot.bustUnits = ab.h;
      this._layoutSlot(slot);
      this._place(model, this._slotRect(slot), ab, slot);
      if (slot._materialFx) this._syncRampScreenH(slot);
    }

    /** PIXI 的滤镜把对象渲染进一张按 `getBounds()` 定尺的离屏纹理，**超出 bounds 的像素
     *  直接丢失**（pixi FilterSystem：`sourceFrame.copyFrom(target.filterArea || target.getBounds(true))`）。
     *  vendor 的 `Live2DModel._calculateBounds` 只报 moc 画布框 `0..画布宽高`，而 Cubism 的
     *  mesh 可以画在画布外：干扰者（`CHA_Intruder_01`）的枪口在 x = −250 moc 像素，art 实际
     *  比 bounds 左出 250（≈41 CSS px @1080p）。于是一旦模型挂上滤镜（入退场 AlphaFilter /
     *  暗置 ColorMatrix / 通讯染色 / 材质滤镜），左侧就被切成一条竖线 —— 用户 2026-11-21 报
     *  「干扰者这张立绘左边被边界截断，官方里不是这样的」就是它。
     *
     *  修法：把 bounds 扩到「全身 alpha 外接框 ∪ 画布框 + 余量」（moc 像素，和 vendor 同坐标系）。
     *  只对真有部件画到画布外的模型打补丁（其余保持 vendor 默认，不给滤镜加无谓开销）。 */
    _patchFilterBounds(model) {
      const b = model && model._artBounds;
      const im = model && model.internalModel;
      if (!b || !im) return;
      const iw = im.width || 0, ih = im.height || 0;
      if (!(iw > 0 && ih > 0)) return;
      const pad = 240;                      // moc px ≈ 26 设计像素（发丝/物理摆动余量）
      const outside = b.x < 0 || b.y < 0 || b.x + b.w > iw || b.y + b.h > ih;
      if (!outside || model.__filterBoundsPatched) return;
      model.__filterBoundsPatched = true;
      model._calculateBounds = function _calculateBoundsWithArt() {
        const a = this._artBounds || { x: 0, y: 0, w: iw, h: ih };
        const x = Math.min(0, a.x) - pad;
        const y = Math.min(0, a.y) - pad;
        const w = Math.max(iw, a.x + a.w) - x + pad;
        const h = Math.max(ih, a.y + a.h) - y + pad;
        this._bounds.addFrame(this.transform, x, y, w, h);
      };
      try { model.updateTransform && model.updateTransform(); } catch (_) {}
    }

    /** 官方落位（2026-11-19）：用 prefab + moc3 + runtime 捕获推出的公式把模型
     *  直接放到「艺术框」的屏幕矩形上，横向/竖向都不再猜。
     *
     *  Live2D 模型画在全页共享画布上，吃不到槽位 CSS；槽位（=官方 RT 画布）只负责
     *  裁切与 tween 变换。补间（MoveTo/ScaleTo）改的是槽位 `transform`，所以每次
     *  重投影要把「实时盒」相对「布局盒」的平移/缩放补进来。 */
    _place(model, rect, ab, slot) {
      const host = this.host || document.getElementById('stage-charas');
      const stageH = (host && host.clientHeight) || 720;
      const cs = stageH / OFFICIAL_DESIGN_H;       // CSS px / 设计 px
      const g = this._officialGeom(slot);
      if (!g || !ab) {                             // 缺表数据：退回旧版居中兜底
        const s = (0.88 * stageH) / Math.max(1, ab ? ab.h : 720);
        model.scale.set(s);
        model.x = rect.x + (rect.w - (ab ? ab.w : 0) * s) / 2 - (ab ? ab.x : 0) * s;
        model.y = rect.y - (ab ? ab.y : 0) * s;
        this._clipToSlot(model, rect, stageH, 1.0);
        return;
      }
      const art = this._artRectDesign(g, ab, slot.localX, slot.localY);
      /* tween 变换：布局盒（offset*）→ 实时盒（getBoundingClientRect，含 CSS transform） */
      const el = slot.el || null;
      const lr = el
        ? { x: el.offsetLeft, y: el.offsetTop, w: el.offsetWidth || 1, h: el.offsetHeight || 1 }
        : { x: rect.x, y: rect.y, w: rect.w, h: rect.h };
      const k = rect.w / Math.max(1e-3, lr.w);     // 补间缩放
      const layCx = lr.x + lr.w / 2, layCy = lr.y + lr.h / 2;
      const liveCx = rect.x + rect.w / 2, liveCy = rect.y + rect.h / 2;
      const artLeftCss = liveCx + (art.left * cs - layCx) * k;
      const artTopCss = liveCy + (art.top * cs - layCy) * k;
      const sMoc = g.K * g.gs * cs * k;            // CSS px / moc 像素
      model.scale.set(sMoc);
      model.x = artLeftCss - ab.x * sMoc;
      model.y = artTopCss - ab.y * sMoc;
      /* RT 画布即槽位盒（含 tween 变换）：模型只在纹理范围内可见 */
      this._clipToSlot(model, rect, stageH, 1.0);
    }

    /** 给模型挂矩形遮罩，裁到槽位（=官方 RT 画布）范围。
     *  官方就是把角色渲染进 `RenderTextureSize = RenderRect × RTScale` 的纹理再贴出，
     *  所以裁切边界就是 RT 画布；`wFactor` 仅留少量余量给实测阈值误差。 */
    _clipToSlot(model, rect, stageH, wFactor = 1.45) {
      const app = this.app;
      if (!app || !model) return;
      let gfx = model.__clipGfx;
      if (!gfx || gfx.destroyed) {
        gfx = new PIXI.Graphics();
        app.stage.addChild(gfx);
        model.__clipGfx = gfx;
      }
      const half = (rect.w * wFactor - rect.w) / 2;
      gfx.clear();
      gfx.visible = true;
      gfx.beginFill(0xffffff);
      gfx.drawRect(rect.x - half - rect.w * 0.08, rect.y - stageH * 1.2,
        rect.w * wFactor + rect.w * 0.16, stageH * 3);
      gfx.endFill();
      model.mask = gfx;
    }

    /** 读共享画布的 alpha 包围盒；rect 给定时只扫该槽位区域（降采样扫描，够快也够准）。
     *  alphaMin：实心笔画阈值，默认 40；传 100 可再收一圈去掉半透明阴影。
     *  opts.luma：>0 时还要求像素亮度超过该值 —— 否则脚底黑影（a=255 但接近纯黑）
     *  会把盒底撑到画面底，半身立绘的裁切线反而落在人物腰上。 */
    _alphaBox(app, rect, alphaMin = 40, opts = {}) {
      const lumaMin = opts.luma || 0;
      const ren = app.renderer;
      let px = null;
      try {
        if (ren.extract && typeof ren.extract.pixels === 'function') px = ren.extract.pixels();
      } catch (_) { px = null; }
      if (!px || !px.length) return null;
      const res = ren.resolution || 1;
      /* 行步长必须是**后备缓冲**的宽高。autoDensity:true 时 `renderer.width`
       * 返回的就是后备缓冲宽度（= 逻辑宽 × resolution），**不能再乘一次 res**
       * —— 否则 dpr≠1 时 row 步长错位，扫出来的 alpha 包围盒是垃圾。
       * 实测 dpr=1.25：canvas 后备缓冲 914x513，旧式 `width*res` 得 1143，
       * 量出的 artBox 变成 w11686/h5377（真值 4734/6739）→ frameAspect 0.70→2.17
       * → 槽位宽度被 66% 上限截断 → 立绘一路沉到画面底部。
       * 优先读 canvas 自身的 width/height，它一定等于后备缓冲尺寸。 */
      const cv = app.view;
      const pw = (cv && cv.width) ? Math.round(cv.width) : Math.round(ren.width * res);
      const ph = (cv && cv.height) ? Math.round(cv.height) : Math.round(ren.height * res);
      const x0r = rect ? Math.max(0, Math.floor(rect.x * res)) : 0;
      const y0r = rect ? Math.max(0, Math.floor(rect.y * res)) : 0;
      const x1r = rect ? Math.min(pw, Math.ceil((rect.x + rect.w) * res)) : pw;
      const y1r = rect ? Math.min(ph, Math.ceil((rect.y + rect.h) * res)) : ph;
      const step = 2;
      let x0 = 1e9, y0 = 1e9, x1 = -1, y1 = -1;
      const A = alphaMin;
      for (let y = y0r; y < y1r; y += step) {
        const row = y * pw * 4;
        for (let x = x0r; x < x1r; x += step) {
          const i = row + x * 4;
          if (px[i + 3] <= A) continue;
          if (lumaMin > 0) {
            const L = (px[i] * 0.3 + px[i + 1] * 0.6 + px[i + 2] * 0.1);
            if (L < lumaMin) continue;
          }
          if (x < x0) x0 = x;
          if (x > x1) x1 = x;
          if (y < y0) y0 = y;
          if (y > y1) y1 = y;
        }
      }
      if (x1 < 0) return null;
      return { x: x0 / res, y: y0 / res, w: (x1 - x0 + step) / res, h: (y1 - y0 + step) / res };
    }

    /** 说话人高亮：CSS 的 filter 管不到共享画布，改在模型上做压暗。
     *  B-06：官方 GrayOutController 非说话人 customColor = subColor [.5,.5,.5,1]，
     *  是 **RGB 乘算**（#7F7F7F），与静态 .chara.dark 的 CSS 同色域；旧实现
     *  brightness(.55) 既非官方值也不与静态路径一致。 */
    _darkFilter() {
      if (!this._darkFx && window.PIXI && PIXI.ColorMatrixFilter) {
        const f = new PIXI.ColorMatrixFilter();
        const [r, g, b] = OFFICIAL_SUB_COLOR;
        f.matrix = [
          r, 0, 0, 0, 0,
          0, g, 0, 0, 0,
          0, 0, b, 0, 0,
          0, 0, 0, 1, 0,
        ];
        this._darkFx = f;
      }
      return this._darkFx || null;
    }

    /* ---------- 通讯染色（Utage AddEffect / SenCharEff_*_holo_*） ----------
     * 2026-09-30 二次取证重写（docs/特效演出真值.md 第一节）：
     *   · 入场瞬态 commColor #6CC9FF 只撑到第一次翻页；稳态由 GrayOutController
     *     归一 —— 说话人 white（整体轻青来自 holo 材质 _MainColor），非说话人
     *     disableCommColor #2E4C67 α.8235（此前误判"无读取点"，实为 ChangeColor
     *     的通讯分支）。
     *   · 材质 _MainColor=(0.09,0.46,0.74)·2^2.2（线性）→ sRGB 乘法 ≈ (0.667,1,1)。
     * 两个矩阵与 index.html 的 #fx-comm-tint / #fx-comm-dim 同值 —— 两处必须同改。 */
    _commTintMatrix(dark) {
      return dark
        ? [0.1204, 0, 0, 0, 0,   0, 0.2980, 0, 0, 0,   0, 0, 0.4039, 0, 0,   0, 0, 0, 0.8235, 0]
        : [0.667, 0, 0, 0, 0,    0, 1, 0, 0, 0,        0, 0, 1, 0, 0,         0, 0, 0, 1, 0];
    }

    _commTintFilter(dark) {
      if (!window.PIXI || !PIXI.ColorMatrixFilter) return null;
      const f = new PIXI.ColorMatrixFilter();
      f.matrix = this._commTintMatrix(dark);
      return f;
    }

    /** 通讯扫描线启用时的 Filter-1 元数据占位器：向探针暴露 `.matrix` 真值，
     *  自身以单位片元透传未染色的原始像素，把两趟线性合成留给 `_scanFilter`。 */
    _commPassthroughFilter(matrix) {
      if (!window.PIXI || !PIXI.Filter) return null;
      const f = new PIXI.Filter();
      f.matrix = matrix;
      return f;
    }

    /* ---------- D2：AddEffect 入场瞬态 commColor ----------
     * 官方 `AdvCommandAddEffect`：`t.scriptColor = commColor`（#6CC9FF α.784）→
     * `tintCharacter(scriptColor × customColor)`；**下一次 Text** 时
     * `AdvCharacterGrayOutController` 才用 customColor（white / disableCommColor）
     * 归一 —— 所以 commColor 只存在于 AddEffect → 首次翻页之间（通常 <1 页）。
     * 本仓原先 AddEffect 当场就套稳态 holo 矩阵（#fx-comm-tint/#fx-comm-dim），
     * 缺了这段入场偏色。实现两条渲染路径：
     *   · Live2D：PIXI.ColorMatrixFilter(commColor) 插进模型滤镜链；
     *   · 静态槽：动态建 SVG `#fx-comm-comm`（与 index.html 的 tint/dim 同值域）
     *     挂到 .chara-visual 的内联 filter 上，清除时还原。
     * 可观测：slot.commTransient / slot.commColor / slot.commDirty +
     * 元素 data-comm-color（探针与检查器读）。 */
    _commTransientMatrix() {
      const [r, g, b, a] = COMM_COLOR;
      return [
        r, 0, 0, 0, 0,
        0, g, 0, 0, 0,
        0, 0, b, 0, 0,
        0, 0, 0, a, 0,
      ];
    }

    /** 瞬态矩阵（20 位，row-major 4×5）：探针/检查器读数用。 */
    commTransientMatrix() {
      return this._commTransientMatrix();
    }

    _commTransientFilter() {
      if (!window.PIXI || !PIXI.ColorMatrixFilter) return null;
      const f = new PIXI.ColorMatrixFilter();
      f.matrix = this._commTransientMatrix();
      return f;
    }

    /** 静态槽的 SVG 矩阵（真值同 COMM_COLOR；只建一次）。 */
    _ensureCommTransientSvg() {
      if (typeof document === 'undefined' || document.getElementById('fx-comm-comm')) return;
      const NS = 'http://www.w3.org/2000/svg';
      const svg = document.createElementNS(NS, 'svg');
      svg.setAttribute('width', '0');
      svg.setAttribute('height', '0');
      svg.setAttribute('aria-hidden', 'true');
      svg.style.position = 'absolute';
      const filter = document.createElementNS(NS, 'filter');
      filter.setAttribute('id', 'fx-comm-comm');
      filter.setAttribute('color-interpolation-filters', 'sRGB');
      const m = document.createElementNS(NS, 'feColorMatrix');
      m.setAttribute('type', 'matrix');
      /* 4×5 矩阵摊平：RGB 行 = commColor 三通道，alpha 行 = α.784。 */
      const v = this._commTransientMatrix().map((x) => String(+Number(x).toFixed(6))).join(' ');
      m.setAttribute('values', v);
      filter.appendChild(m);
      svg.appendChild(filter);
      (document.body || document.documentElement).appendChild(svg);
    }

    _applyCommTransientDom(slot) {
      if (!slot) return;
      if (slot.model || slot._charaHolo) {
        /* Live2D 与 WebGL2 静态全息各自在线性片元里直接乘 uCommColor；
         * 不能把 SVG #fx-comm-comm 再叠到 slot.visual 上（否则双乘 + sRGB 失真）。 */
        if (slot._commTransientPrevFilter !== undefined && slot.visual) {
          slot.visual.style.filter = slot._commTransientPrevFilter;
          slot._commTransientPrevFilter = undefined;
        }
        return;
      }
      if (!slot.visual) return;
      const on = !!slot.commTransient;
      if (on) {
        this._ensureCommTransientSvg();
        if (slot._commTransientPrevFilter === undefined) {
          slot._commTransientPrevFilter = slot.visual.style.filter || '';
        }
        const prev = slot._commTransientPrevFilter;
        slot.visual.style.filter = `${prev ? prev + ' ' : ''}url("#fx-comm-comm")`;
      } else if (slot._commTransientPrevFilter !== undefined) {
        slot.visual.style.filter = slot._commTransientPrevFilter;
        slot._commTransientPrevFilter = undefined;
      }
    }

    /** 开关某槽的 AddEffect 入场瞬态（js/utage-stage.js 的 applyEffect /
     *  _clearCommTransient 调）。首次 Text 渲染时清除 → 回稳态矩阵。 */
    setCommTransient(slot, on) {
      if (!slot) return;
      const want = !!on;
      if (!!slot.commTransient === want) return;
      slot.commTransient = want;
      slot.commColor = want ? COMM_COLOR_HEX : null;
      slot.commDirty = true;
      if (slot.el) {
        if (want) slot.el.dataset.commColor = COMM_COLOR_HEX;
        else delete slot.el.dataset.commColor;
      }
      if (!want) slot._commTransientFx = null;
      else slot._commTransientFx = this._commTransientFilter();
      if (slot.model) slot.model.filters = this._composeFilters(slot);
      this._applyCommTransientDom(slot);
      slot.commDirty = false;
    }

    /** 清掉所有槽位的瞬态（返回清掉的槽数）。 */
    clearCommTransient() {
      let n = 0;
      for (const slot of this.slots.values()) {
        if (!slot.commTransient) continue;
        this.setCommTransient(slot, false);
        n += 1;
      }
      return n;
    }

    /* 常驻扫描线（官方 holo 材质的 _MaskTex 平铺滚动）—— pixi 滤镜版。
     * 滤镜作用在模型容器上，天然按 alpha 裁剪（官方按 UV 裁剪的等价物）。
     * 两个风味的参数都是材质实测：
     *   a（SenCharEff_CommunStart_holo_01，511 本）：tiling (1,5)、pan .15 tile/s、
     *     _MaskTex=SenCharEff_CommunStart_holo_02.png（32×128，逐带亮度不同）；
     *   b（SenCharEff_Plot_CommunStart_holo_02，98 本）：tiling (0,40)、pan .32 tile/s、
     *     _MaskTex=mask_011x.png（256×256，每 37 行一对亮线）。
     * 2026-11-08：此前用"占空比 + 随机亮度"程序化近似，把 128 行噪声条带压成
     * 5 条、把 6 对/256 行的细线压成 1 条/256 行 —— 屏上线条数量少一个数量级，
     * 这是"立绘遮罩和官方差别大"的主因。现在直接采样真 _MaskTex，按材质 tiling
     * 与 panner 滚动；静态槽的 .fx-scan 本来就是真贴图，两路终于同源。 */
    /** 加载全息材质贴图（REPEAT + MIPMAP_MODES.ON，匹配官方 Anisotropic+Mip 采样）。 */
    _scanTex(url) {
      if (!this._scanTextures) this._scanTextures = {};
      if (this._scanTextures[url]) return this._scanTextures[url];
      let tex = null;
      try {
        tex = PIXI.Texture.from(url);
        if (tex && tex.baseTexture) {
          tex.baseTexture.wrapMode = PIXI.WRAP_MODES.REPEAT;
          if (PIXI.MIPMAP_MODES) tex.baseTexture.mipmap = PIXI.MIPMAP_MODES.ON;
          tex.baseTexture.anisotropicLevel = 16;
        }
      } catch (_) { /* 纹理加载失败时退回白色，不阻塞画面 */ }
      if (!tex && PIXI.Texture.WHITE) tex = PIXI.Texture.WHITE;
      this._scanTextures[url] = tex;
      return tex;
    }

    _scanMask(key) {
      const prof = HOLO_MATERIALS[key === 'b' ? 'b' : 'a'];
      const tex = this._scanTex(prof.mask);
      if (!this._scanMasks) this._scanMasks = {};
      this._scanMasks[key] = tex;
      return tex;
    }

    _scanNoise(key) {
      const prof = HOLO_MATERIALS[key === 'b' ? 'b' : 'a'];
      return this._scanTex(prof.noise || prof.mask);
    }

    /** AddEffect 规则材质名 → holo 风味（'a'|'b'）。D17 建议：不再硬编码单条
     * 路径 —— 先查材质表（HOLO_MATERIALS.ruleImage），再查 `data/fx/rules.json`
     * 的 `_map`（官方规则贴图 → 规则档名）；语料未使用的变体（holo_03/04…）按
     * 审查 D17 结论不实现，未知一律回落到 a（= 现状行为）。 */
    holoFlavorFor(ruleImage) {
      const name = String(ruleImage || '');
      if (name === 'a' || name === 'b') return name;
      for (const key of Object.keys(HOLO_MATERIALS)) {
        if (HOLO_MATERIALS[key].ruleImage === name) return key;
      }
      const map = (this._fxRules && this._fxRules._map) || null;
      const mapped = map && map[name];
      if (mapped) {
        for (const key of Object.keys(HOLO_MATERIALS)) {
          if (HOLO_MATERIALS[key].ruleImage === mapped) return key;
        }
      }
      return 'a';
    }

    /* 一个槽一份滤镜：官方效果对象的 CanvasGroup 是**每个角色一个**，
     * 淡入起点也各自独立（AddPrefabEffect 里 alpha 0 → StartTimer），
     * 所以不能按 flavor 共享一个滤镜，否则多人同时通讯会互相带节奏。
     *
     * D3（2026-11-21）：flavor-b 把材质序列化里的 glitch/RGB 分离组接进片元
     * （uGlitch/uGlitchX/uGlitchY/uRGB/uSpeed，真值见 HOLO_MATERIALS.b.glitch 与
     * _analyze/audit_20261120/d03_holo_b_material.json）。flavor-a 的这些 uniform
     * 恒 0，片元里整段空转 ⇒ 与旧行为逐像素一致（原 17 条探针断言不受影响）。 */
    _scanFilter(slot, flavor) {
      if (!window.PIXI || !PIXI.Filter) return null;
      const key = flavor === 'b' ? 'b' : 'a';
      if (slot._scanFx && slot._scanFxKey === key) return slot._scanFx;
      this._dropScanFilter(slot);
      const prof = HOLO_MATERIALS[key];
      const maskTex = this._scanMask(key);
      const noiseTex = this._scanNoise(key);
      const frag = `
        precision mediump float;
        varying vec2 vTextureCoord;
        uniform sampler2D uSampler;
        uniform sampler2D uMask;
        uniform sampler2D uNoise;
        uniform highp vec4 inputSize;
        uniform highp vec4 outputFrame;
        uniform vec4 inputClamp;
        uniform vec4 uSlotRect;
        uniform vec4 uMaskST;
        uniform vec2 uNoisePan;
        uniform vec4 uCommColor;
        uniform vec4 uMainColor;
        uniform float uTime;
        uniform float uFade;
        uniform float uMaskPan;
        uniform float uNoiseScale;
        uniform float uDistortion;
        uniform float uBrightness;
        uniform float uSfxScale;
        uniform float uContrast;
        uniform float uPlot;
        uniform float uGlitch;
        uniform float uGlitchX;
        uniform float uGlitchY;
        uniform float uRGB;
        uniform float uSpeed;
        vec3 srgbToLinear(vec3 c) {
          vec3 lo = c / 12.92;
          vec3 hi = pow((c + 0.055) / 1.055, vec3(2.4));
          return mix(lo, hi, step(vec3(0.04045), c));
        }
        vec3 linearToSrgb(vec3 c) {
          vec3 lo = c * 12.92;
          vec3 hi = 1.055 * pow(max(c, vec3(0.0)), vec3(1.0 / 2.4)) - 0.055;
          return mix(lo, hi, step(vec3(0.0031308), c));
        }
        float srgbChan(float v) {
          return v <= 0.04045 ? v / 12.92 : pow((v + 0.055) / 1.055, 2.4);
        }
        vec4 sampleLinear(vec2 uv) {
          vec4 c = texture2D(uSampler, clamp(uv, inputClamp.xy, inputClamp.zw));
          return vec4(c.a > 0.0001 ? srgbToLinear(clamp(c.rgb / c.a, 0.0, 1.0)) : vec3(0.0), c.a);
        }
        /* 官方 gf_vfx_rgb_Glitch_Noise_Fast 的 hash/块位移（Jh 变体） */
        float holoHash(float seed, float n) {
          vec2 p = fract(vec2(seed, n) * 0.1031);
          p += dot(p.xyx, p.yxx + 33.33);
          return fract((p.x + p.y) * p.x);
        }
        void main() {
          vec2 rectSize = max(uSlotRect.zw, vec2(1.0));
          vec2 screenPos = outputFrame.xy + vTextureCoord * inputSize.xy;
          vec2 uv = vec2(
            (screenPos.x - uSlotRect.x) / rectSize.x,
            1.0 - (screenPos.y - uSlotRect.y) / rectSize.y
          );
          vec2 uvGlitch = uv;
          float g = uGlitch * uFade;
          if (g > 0.5) {
            float t = uSpeed * uTime;
            float seed = floor(t);
            float slide = fract(t);
            for (int i = 0; i < 10; i++) {
              float n = float(i);
              if (n >= g) break;
              float startV = holoHash(seed, 2345.0 + n);
              float endV = min(1.0, startV + holoHash(seed, 9035.0 + n) * 0.5);
              float startU = holoHash(seed, 4251.0 + n);
              float endU = min(1.0, startU + holoHash(seed, 6853.0 + n) * 0.5);
              float gx = holoHash(seed, 9625.0 + n) * uGlitchX - 0.5 * uGlitchX;
              float gy = holoHash(seed, 8477.0 + n) * uGlitchY - 0.5 * uGlitchY;
              if (uv.y >= startV && uv.y < endV && uv.x >= startU && uv.x < endU) {
                uvGlitch += vec2(gx * slide, gy);
              }
            }
          }
          vec2 pxPerUv = rectSize / max(inputSize.xy, vec2(1.0));
          vec2 sampleCoord = vTextureCoord + vec2(uvGlitch.x - uv.x, -(uvGlitch.y - uv.y)) * pxPerUv;
          vec4 rawBase = sampleLinear(sampleCoord);
          if (g > 0.5 && uRGB > 0.0001) {
            float seed = floor(uSpeed * uTime);
            vec2 roff = (vec2(holoHash(seed, 7205.0), holoHash(seed, 9545.0)) * 0.3 - 0.15) * uRGB;
            vec2 offUv = vec2(roff.x, -roff.y) * pxPerUv;
            rawBase.r = sampleLinear(sampleCoord + offUv).r;
            rawBase.b = sampleLinear(sampleCoord - offUv).b;
          }
          vec4 base = rawBase * uCommColor;
          vec3 cloneRgb = vec3(0.0);
          float cloneA = 0.0;
          if (uFade > 0.001) {
            vec2 noiseUV = (uvGlitch + uNoisePan * uTime) * uNoiseScale;
            noiseUV.y = 1.0 - noiseUV.y;
            float noise = srgbChan(texture2D(uNoise, noiseUV).r);
            vec2 distCoord = sampleCoord + vec2(noise * uDistortion, -(noise * uDistortion)) * pxPerUv;
            vec4 mainTex = sampleLinear(distCoord);
            vec2 maskUV = (uvGlitch + vec2(0.0, uMaskPan * uTime)) * uMaskST.xy + uMaskST.zw;
            maskUV.y = 1.0 - maskUV.y;
            float maskVal = srgbChan(texture2D(uMask, maskUV).r);
            float coverage = ((uPlot > 0.5) ? mainTex.r : mainTex.a) * maskVal;
            vec3 lit = max(mainTex.rgb * uBrightness * uSfxScale, vec3(0.0));
            vec3 graded = mix(vec3(0.0), pow(max(lit, vec3(1e-6)), vec3(uContrast)), step(vec3(1e-6), lit));
            /* 13a.rdc EID 813 (PS 13556) / 13b.rdc EID 776 (PS 8933): uMainColor 为 HDR 线性值
             * （例如 b=(0.414,2.114,3.400)），片元输出不提前钳 [0,1]，按 cloneA 混合后再钳。 */
            cloneRgb = max(graded * uMainColor.rgb, vec3(0.0));
            float covOut = (uPlot > 0.5) ? pow(max(coverage, 0.0), uContrast) : coverage;
            cloneA = clamp(covOut * uMainColor.a, 0.0, 1.0) * uFade;
          }
          if (base.a < 0.001 && cloneA < 0.001) { gl_FragColor = vec4(0.0); return; }
          float alpha = clamp(cloneA + base.a * (1.0 - cloneA), 0.0, 1.0);
          if (alpha < 0.0001) { gl_FragColor = vec4(0.0); return; }
          vec3 premul = cloneRgb * cloneA + base.rgb * base.a * (1.0 - cloneA);
          vec3 straight = linearToSrgb(clamp(premul / alpha, 0.0, 1.0));
          float luma = dot(straight, vec3(0.2126, 0.7152, 0.0722));
          float aSrgb = clamp(mix(1.0 - linearToSrgb(vec3(1.0 - alpha)).r, linearToSrgb(vec3(alpha)).r, luma), 0.0, 1.0);
          gl_FragColor = vec4(straight * aSrgb, aSrgb);
        }`;
      const f = new PIXI.Filter(null, frag, {
        uMask: maskTex,
        uNoise: noiseTex,
        uSlotRect: new Float32Array([0, 0, 800, 800]),
        uMaskST: new Float32Array(prof.maskST),
        uNoisePan: new Float32Array(prof.noisePan),
        uCommColor: new Float32Array(OFFICIAL_COMM_COLOR_LIN),
        uMainColor: new Float32Array(OFFICIAL_HOLO_MAIN_COLOR_LIN),
        uTime: 0,
        uFade: 0,
        uMaskPan: prof.maskPan,
        uNoiseScale: prof.noiseScale,
        uDistortion: prof.distortion,
        uBrightness: prof.brightness,
        uSfxScale: prof.sfxScale ?? 1,
        uContrast: prof.contrast,
        uPlot: prof.plot ? 1 : 0,
        uGlitch: 0,
        uGlitchX: 0,
        uGlitchY: 0,
        uRGB: 0,
        uSpeed: 1,
      });
      slot._scanFx = f;
      slot._scanFxKey = key;
      this._syncScanFilterState(slot, f);
      this._applyHoloGlitchUniforms(f, key);
      this._stampHoloFlavor(slot, key);
      if (!this._scanFilters) this._scanFilters = [];
      this._scanFilters.push({ slot, f });
      this._startScanClock();
      return f;
    }

    /** 同步 _scanFilter 的 uCommColor 与 uSlotRect（与 UI 状态 / RT 矩形保持一致）。 */
    _syncScanFilterState(slot, f) {
      if (!slot || !f || !f.uniforms) return;
      const u = f.uniforms;
      const col = slot.dark ? OFFICIAL_COMM_DIM_COLOR_LIN : OFFICIAL_COMM_COLOR_LIN;
      if (u.uCommColor && u.uCommColor.length >= 4) {
        u.uCommColor[0] = col[0]; u.uCommColor[1] = col[1];
        u.uCommColor[2] = col[2]; u.uCommColor[3] = col[3];
      }
      if (slot.el && slot.el.isConnected && u.uSlotRect && u.uSlotRect.length >= 4) {
        const r = this._slotRect(slot);
        if (r && r.w > 1 && r.h > 1) {
          u.uSlotRect[0] = r.x; u.uSlotRect[1] = r.y;
          u.uSlotRect[2] = r.w; u.uSlotRect[3] = r.h;
        }
      }
    }

    /** D3 开关：flavor-b glitch/RGB 分离组（默认关，理由见 constructor 的
     *  `HOLO_GLITCH_ENABLED` 注释）。改开关后刷新**所有在场槽**：
     *   · Live2D：PIXI 滤镜 uniform = enabled ? 材质真值 : 0；
     *   · 静态槽：挂/摘 `#fx-holo-glitch-b`（SVG feOffset 红蓝分离）；
     *   · `slot.el.dataset.holoGlitch` 同步 '1'/'0'，`slot._holoGlitchEnabled` 同步。
     *  返回当前开关值。探针/工坊/未来官方取证后可用来做开/关 A-B。 */
    setHoloGlitch(on) {
      const want = !!on;
      this.HOLO_GLITCH_ENABLED = want;
      for (const slot of this.slots.values()) {
        if (!slot.scanFlavor) continue;
        if (slot._scanFx && slot._scanFx.uniforms) {
          this._applyHoloGlitchUniforms(slot._scanFx, slot.scanFlavor);
        }
        if (slot._scanEl) this._applyHoloGlitchToScanEl(slot, slot._scanEl);
        if (slot._charaHolo) {
          slot._charaHolo.setGlitch(HOLO_MATERIALS.b.glitch, slot.scanFlavor === 'b' && want);
        }
        this._stampHoloFlavor(slot, slot.scanFlavor);
      }
      return want;
    }

    /** glitch uniform = enabled ? HOLO_MATERIALS.b.glitch 真值 : 0（a 恒 0）。 */
    _applyHoloGlitchUniforms(f, key) {
      if (!f || !f.uniforms) return;
      const gl = key === 'b' ? HOLO_MATERIALS.b.glitch : null;
      const on = !!(this.HOLO_GLITCH_ENABLED && gl);
      const u = f.uniforms;
      u.uGlitch = on ? Math.max(0, Math.min(10, Number(gl.numbers) || 0)) : 0;
      u.uGlitchX = on ? Number(gl.x) || 0 : 0;
      u.uGlitchY = on ? Number(gl.y) || 0 : 0;
      u.uRGB = on ? Number(gl.rgb) || 0 : 0;
      u.uSpeed = on ? (Number(gl.speed) || 1) : 1;
    }

    /** 静态槽 .fx-scan 的 glitch：enabled 时把亮青剪影链 + RGB 分离 SVG 串联，
     *  关闭时清回空（= 旧基线：只有 CSS 里的 mask 扫描线）。 */
    _applyHoloGlitchToScanEl(slot, scan) {
      if (!slot || !scan) return;
      const gl = slot.scanFlavor === 'b' ? HOLO_MATERIALS.b.glitch : null;
      if (this.HOLO_GLITCH_ENABLED && gl) {
        this._ensureHoloGlitchSvg();
        scan.style.filter = 'brightness(0) invert(1) sepia(1) hue-rotate(174deg) saturate(2.6) url("#fx-holo-glitch-b")';
        scan.dataset.holoGlitchPx = (0.15 * Number(gl.rgb || 0)).toFixed(4);
      } else {
        scan.style.filter = '';
        delete scan.dataset.holoGlitchPx;
      }
    }

    /** 可观测：`slot.el.dataset.holoFlavor`（a/b）+ `holoGlitch`（'1'=启用 / '0'=不用）。
     *  b 的材质真值始终留在 `slot._holoGlitch`（取证用）；屏上是否生效看
     *  `slot._holoGlitchEnabled` / dataset.holoGlitch。 */
    _stampHoloFlavor(slot, key) {
      if (!slot || !slot.el) return;
      if (key !== 'a' && key !== 'b') {
        slot._holoGlitch = null;
        slot._holoGlitchEnabled = false;
        delete slot.el.dataset.holoFlavor;
        delete slot.el.dataset.holoGlitch;
        delete slot.el.dataset.holoGlitchSource;
        return;
      }
      slot.el.dataset.holoFlavor = key;
      const gl = key === 'b' ? HOLO_MATERIALS.b.glitch : null;
      slot._holoGlitch = gl ? { ...gl } : null;
      slot._holoGlitchEnabled = !!(gl && this.HOLO_GLITCH_ENABLED);
      if (gl) {
        slot.el.dataset.holoGlitch = slot._holoGlitchEnabled ? '1' : '0';
        slot.el.dataset.holoGlitchSource = gl.source || 'material';
      } else {
        delete slot.el.dataset.holoGlitch;
        delete slot.el.dataset.holoGlitchSource;
      }
    }

    _dropScanFilter(slot) {
      if (!slot || !slot._scanFx) return;
      const list = this._scanFilters || [];
      const i = list.findIndex((r) => r.slot === slot && r.f === slot._scanFx);
      if (i >= 0) list.splice(i, 1);
      slot._scanFx = null;
      slot._scanFxKey = '';
    }

    /* 扫描线需要连续时间：挂在共享 Ticker 上（挂一次，所有滤镜共用 uTime）。
     * 用墙钟而不是累加 dt —— shared 与 app 两个 ticker 都挂时回调会一帧双发，
     * 累加会把时间推两倍；墙钟天然幂等。uFade 按各槽自己的 _scanStart 算。 */
    _startScanClock() {
      if (this._scanClockOn || !window.PIXI || !PIXI.Ticker) return;
      this._scanClockOn = true;
      const t0 = performance.now();
      const cb = () => {
        const now = performance.now();
        const t = (now - t0) / 1000;
        const list = this._scanFilters || [];
        for (const rec of list) {
          const f = rec.f;
          if (!f || !f.uniforms) continue;
          f.uniforms.uTime = t;
          const s = rec.slot && rec.slot._scanStart;
          f.uniforms.uFade = s
            ? Math.max(0, Math.min(1, ((now - s.at) / 1000 - s.delay) / s.time))
            : 1;
          if (rec.slot) this._syncScanFilterState(rec.slot, f);
        }
      };
      try { PIXI.Ticker.shared.add(cb); } catch (_) {}
      try { if (this.app && this.app.ticker) this.app.ticker.add(cb); } catch (_) {}
    }

    _commFilter() {
      /* 兼容垫片：老调用点只剩文档引用；矩阵真值已拆到 _commTintFilter(dark)。 */
      return this._commTintFilter(false);
    }

    /** 暗置 + 通讯染色 + 扫描线，合成 LIVE2D 模型的滤镜链。
     * 通讯期：压暗不再走 brightness(.55)（那会去饱和），改 disableCommColor 矩阵；
     * 扫描线滤镜只看 scanFlavor（说话/非说话都常驻，官方材质挂在效果对象上）。
     * D2：AddEffect 刚挂上的那一小段走瞬态 commColor 矩阵（#6CC9FF α.784），
     * 首次 Text 后由 setCommTransient(false) 切回稳态 tint/dim。 */
    _composeFilters(slot) {
      const out = [];
      if (slot && slot.comm) {
        if (slot.scanFlavor) {
          const mat = slot.commTransient
            ? this._commTransientMatrix()
            : this._commTintMatrix(!!slot.dark);
          const meta = slot._commMetaFx || (slot._commMetaFx = this._commPassthroughFilter(mat));
          if (meta) {
            meta.matrix = mat;
            out.push(meta);
          }
          const s = this._scanFilter(slot, slot.scanFlavor);
          if (s) {
            this._syncScanFilterState(slot, s);
            out.push(s);
          }
        } else if (slot.commTransient) {
          const tf = slot._commTransientFx
            || (slot._commTransientFx = this._commTransientFilter());
          if (tf) out.push(tf);
        } else {
          const f = this._commTintFilter(!!slot.dark);
          if (f) out.push(f);
        }
      } else if (slot && slot.dark) {
        const f = this._darkFilter();
        if (f) out.push(f);
      }
      if (slot?._materialFx) out.push(slot._materialFx);
      /* 入退场/Tween 的透明度：Cubism 桥绘制人物网格时**不把 model.alpha
       * 用于最终混合**（8.1 实测：alpha 1/0.75/0.5/0.25 四帧画布逐字节相等）。
       * 官方做法是在包裹人物的外层容器创建独立 AlphaFilter，入退场操作它；
       * 这里给每个槽一份 AlphaFilter 放在滤镜链最外层（在暗角/通讯压暗之后），
       * 半透明头发等边缘由 PIXI 正常 alpha 混合，不会出现硬切。 */
      const fade = this._alphaFilter(slot);
      if (fade) out.push(fade);
      /* Pixi 7 默认按 1× 渲染滤镜。整条链继承目标像素比，避免高 DPI 下
       * 立绘先被降采样再放大。0 让 FilterSystem 使用当前渲染目标的分辨率。 */
      for (const filter of out) filter.resolution = 0;
      return out.length ? out : null;
    }

    /* ---- B-07：per-object 材质（官方 SetShader* 的 AllObjects 语义）----
     * IL（_analyze/mech/out/Utage.AdvCommandSetShaderFloat.il.txt IL_010A /
     * AdvCommandSetShaderColor 同构）：target=`AllCharacterLayers` 走
     * `SetShaderFloatAllObjects(gm, ldc.i4.1, …)` / `SetShaderColorAllObjects(…, 1, …)`
     * —— 遍历**当时已存在的每个角色对象**，各自往自己的材质写一份。
     * 旧实现把 target 当 `#stage-charas` 整层、把结果写成一条 `--portrait-shader`
     * CSS 变量套在 `.l2d-layer/.l2d-presentation/.chara` 上：等于「先合成再调色」，
     * 且已读层/未上屏对象一起被波及。这里改成逐槽写材质（Live2D 走
     * _refreshRampFilter 的 PIXI 材质 uniform，静态图走 _syncCharMaterial 的
     * SVG/CSS），舞台级 CSS 变量不再被该命令写入（背景/单对象 target 路径不变）。 */

    /** 角色材质值归一：_Color 接受 rgba 数组 / '#rrggbb[aa]' / 'r,g,b[,a]'。
     * 返回 null 表示不是合法颜色。 */
    _normShaderColor(value) {
      if (Array.isArray(value)) {
        return [0, 1, 2, 3].map((i) => {
          const v = Number(value[i]);
          if (!Number.isFinite(v)) return i === 3 ? 1 : 0;
          return Math.max(0, Math.min(1, v));
        });
      }
      if (typeof value === 'number' && Number.isFinite(value)) {
        const v = Math.max(0, Math.min(1, value));
        return [v, v, v, 1];
      }
      const s = String(value == null ? '' : value).trim();
      if (/^#[0-9a-f]{6}([0-9a-f]{2})?$/i.test(s)) {
        const hex = s.slice(1);
        const out = [0, 2, 4].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255);
        out.push(hex.length === 8 ? parseInt(hex.slice(6, 8), 16) / 255 : 1);
        return out;
      }
      const parts = s.split(/[,\s]+/).map(Number).filter((n) => Number.isFinite(n));
      if (parts.length >= 3) {
        return parts.slice(0, 3).map((v) => Math.max(0, Math.min(1, v)))
          .concat(Math.max(0, Math.min(1, parts.length > 3 ? parts[3] : 1)));
      }
      return null;
    }

    /** 可观测：每槽材质状态（探针/检查器读取）。
     *  slot._charShader = {prop, value}（最近一条）、slot._charShaders[prop]（全部）、
     *  slot.el.dataset.charShader = 'prop=#RRGGBB' / 'prop=数值'。 */
    _recordCharShader(slot, prop, value) {
      if (!slot) return;
      const v = Array.isArray(value) ? value.slice() : value;
      slot._charShader = { prop, value: v };
      if (!slot._charShaders) slot._charShaders = Object.create(null);
      slot._charShaders[prop] = v;
      if (!slot.el) return;
      let label;
      if (Array.isArray(v)) {
        const hx = (n) => Math.round(
          Math.max(0, Math.min(1, Number(n) || 0)) * 255).toString(16).padStart(2, '0').toUpperCase();
        label = '#' + hx(v[0]) + hx(v[1]) + hx(v[2]) + (v.length > 3 ? hx(v[3]) : '');
      } else label = String(Number(v));
      slot.el.dataset.charShader = `${prop}=${label}`;
    }

    charShaderValue(name, prop) {
      const material = this._charMaterials.get(name);
      if (prop === '_Color') return material?._Color || MATERIAL_WHITE;
      if (prop === '_DarkRampMask') return this.charRamp(name)?.drm ?? 0;
      if (prop === '_MaskHeight') {
        const slot = this.slots.get(name);
        return slot?.rampMaskHeight ?? this._rampPrefs?.get(name)?.mh
          ?? (Number(globalThis.UTAGE?.characters?.[name]?.MaskHeight) || 0);
      }
      return material?.[prop] ?? MATERIAL_DEFAULTS[prop];
    }

    /** 写一个角色的材质（官方 per-object material）。
     *  target 可以是 slot 对象，也可以是角色名（兼容旧调用点 `setCharShader(name,…)`）。
     *  prop：
     *    `_Color`        → 颜色材质（rgba 数组 / #hex / 'r,g,b[,a]'）
     *    材质 float 属性 → _Hue/_Contrast/_Brightness/_Saturation/_BlurMode/_Radius/
     *                      _KawaseBlurRadius/_Iteration（MATERIAL_DEFAULTS）
     *    暗角族          → _DarkRampMask/_MaskHeight 走 setCharRamp（同一条
     *                      _refreshRampFilter 管线，写每槽 ramp 状态而非舞台 CSS）
     *  opts.useDefault（IL useDefaultValue）：0=写值；1=_MaskHeight 复位成角色表
     *  MaskHeight（硬编码属性名，语料 27 行全为此用法）；>1=什么都不写只完成。
     *  返回值：true = 已记录/已写（槽位未建时暂存在 _charMaterials，建槽补应用）。 */
    setCharShader(target, prop, value, opts = {}) {
      const slot = target && typeof target === 'object' ? target : this.slots.get(String(target || ''));
      const name = (slot && slot.name) || (typeof target === 'string' ? target : '');
      if (!name) return false;
      prop = String(prop || '');
      const useDefault = Math.max(0, parseInt(opts.useDefault, 10) || 0);
      if (useDefault > 1) return true;               // 官方 >1：不写材质，只走 OnComplete
      if (/DarkRamp|MaskHeight/i.test(prop)) {
        if (useDefault === 1) {
          const mh = Number((globalThis.UTAGE?.characters?.[name] || {}).MaskHeight);
          if (Number.isFinite(mh)) this.setCharRamp(name, { mh, mhExplicit: false });
          return true;
        }
        const v = parseFloat(value);
        if (!Number.isFinite(v)) return false;
        this.setCharRamp(name, /MaskHeight/i.test(prop) ? { mh: v } : { drm: v });
        if (slot) this._recordCharShader(slot, prop, v);
        return true;
      }
      let v;
      if (prop === '_Color') {
        v = this._normShaderColor(value);
        if (!v) return false;
      } else if (Object.hasOwn(MATERIAL_DEFAULTS, prop)) {
        v = parseFloat(value);
        if (!Number.isFinite(v)) return false;
      } else return false;
      let material = this._charMaterials.get(name);
      if (!material) this._charMaterials.set(name, (material = {}));
      material[prop] = v;
      if (slot) {
        this._recordCharShader(slot, prop, v);
        this._syncCharMaterial(slot);
      }
      return true;
    }

    /** AllCharacterLayers 批量材质：**逐槽**写材质（官方 SetShader*AllObjects）。
     *  官方作用于「当时已存在的对象」；本仓槽位是异步建的（Character → SetShader
     *  同批时命令先到），此时 UTAGE 已登记的在场角色记进 _pendingCharShader，
     *  _ensureSlot 建槽时补一次（对象销毁即从 pending 移除）。
     *  返回本轮直接写到的槽位数。 */
    setCharShaderAll(prop, value, opts = {}) {
      prop = String(prop || '');
      const useDefault = Math.max(0, parseInt(opts.useDefault, 10) || 0);
      let n = 0;
      for (const slot of this.slots.values()) {
        this.setCharShader(slot, prop, value, { useDefault });
        n += 1;
      }
      const stage = globalThis._utage;
      const onstage = stage && stage.charas && typeof stage.charas.keys === 'function'
        ? [...stage.charas.keys()] : [];
      const missing = onstage.filter((name) => !this.slots.has(name));
      const pend = this._pendingCharShader || (this._pendingCharShader = new Map());
      if (missing.length) {
        const rec = pend.get(prop) || { names: new Set(), value: null, useDefault: 0 };
        rec.value = Array.isArray(value) ? value.slice() : value;
        rec.useDefault = useDefault;
        for (const name of missing) rec.names.add(name);
        pend.set(prop, rec);
      }
      this._lastCharShaderAll = {
        prop, value: Array.isArray(value) ? value.slice() : value, useDefault,
        slots: n, pending: missing.slice(), at: Date.now(),
      };
      return n;
    }

    /** 建槽时补应用「命令早于槽位」的 AllCharacterLayers 材质（一次性）。 */
    _applyPendingCharShader(slot) {
      const pend = this._pendingCharShader;
      if (!slot || !pend || !pend.size) return;
      for (const [prop, rec] of [...pend]) {
        if (!rec.names || !rec.names.has(slot.name)) continue;
        rec.names.delete(slot.name);
        if (!rec.names.size) pend.delete(prop);
        this.setCharShader(slot, prop, rec.value, { useDefault: rec.useDefault });
      }
    }

    _syncCharMaterial(slot) {
      const material = this._charMaterials.get(slot.name) || {};
      const color = material._Color || MATERIAL_WHITE;
      const props = { ...MATERIAL_DEFAULTS, ...material };
      if (slot.model) {
        this._refreshRampFilter(slot, slot.rampDrm || 0, slot.rampMaskHeight);
        return;
      }
      const PF = globalThis.UtagePostFX;
      const spec = PF?.spec(props);
      const domColor = spec && !spec.identity ? PF.cssFor(slot.visual, spec) : '';
      if (!domColor) PF?.release(slot.visual);
      const filters = [];
      if (slot._rampCpuFailed) {
        const blur = this._staticBlurSpec(slot);
        const px = blur ? blur.radius * (blur.mode === 1 ? 6 : 2.2) : 0;
        if (px > 0) filters.push(`blur(${Math.min(18, px)}px)`);
      }
      if (domColor) filters.push(domColor);
      if (color[3] !== 1) filters.push(`opacity(${color[3]})`);
      slot.visual.style.filter = filters.join(' ');
      this._syncRampOverlay(slot);
    }

    _staticBlurSpec(slot) {
      const p = this._charMaterials.get(slot.name);
      return p && globalThis.UtagePostFX?.blurSpec(p._BlurMode, p._Radius, p._KawaseBlurRadius, p._Iteration);
    }

    /** 每个槽一份的合成层 AlphaFilter（惰性建；无 PIXI 时返回 null）。 */
    _alphaFilter(slot) {
      if (!slot) return null;
      if (slot._fadeFx) return slot._fadeFx;
      const PIXI = globalThis.PIXI;
      const AF = PIXI && (PIXI.AlphaFilter || (PIXI.filters && PIXI.filters.AlphaFilter));
      if (!AF) return null;
      try {
        slot._fadeFx = new AF(1);
      } catch (_) {
        return null;
      }
      return slot._fadeFx;
    }

    /** 该槽当前生效的合成层透明度（新实现读 AlphaFilter；旧槽在模型挂载前读 model.alpha）。 */
    _fadeAlphaOf(slot) {
      if (!slot) return 1;
      if (slot._fadeFx) {
        const a = Number(slot._fadeFx.alpha);
        if (Number.isFinite(a)) return a;
      }
      if (slot.model) {
        const a = Number(slot.model.alpha);
        if (Number.isFinite(a)) return a;
      }
      return 1;
    }

    /** 写「合成层透明度」：AlphaFilter 是真正影响像素的那个；model.alpha 一并写，
     *  只为兼容既有探针/读取方（Cubism 混合不用它，见 8.1）。 */
    _setSlotAlpha(slot, v) {
      if (!slot || !slot.model) return;
      let a = Number(v);
      if (!Number.isFinite(a)) return;
      a = Math.max(0, Math.min(1, a));
      const fx = this._alphaFilter(slot);
      if (fx) {
        if (!slot.model.filters || slot.model.filters.indexOf(fx) < 0) {
          slot.model.filters = this._composeFilters(slot);
        }
        fx.alpha = a;
      }
      try { slot.model.alpha = a; } catch (_) {}
    }

    /** 外部（js/utage-stage.js 的 applyEffect）开关通讯染色。
     * 官方没有复位指令（全量 AddEffect 行都带贴图名，走不到 set_ScriptColor(white) 那条分支），
     * 所以清除时机由舞台侧决定：角色离场 / 换本。 */
    setHolo(slot, on) {
      if (!slot) return;
      slot.comm = !!on;
      if (slot.holo !== undefined) slot.holo = slot.comm;   // 兼容旧字段名
      if (!on) {
        slot.scanFlavor = '';
        slot._holoGlitch = null;
        this._stampHoloFlavor(slot, '');
      }
      if (slot.model) slot.model.filters = this._composeFilters(slot);
      if (!on) this._removeScanEl(slot);
    }

    /** 通讯扫描线开关（js/utage-stage.js 的 applyEffect / _clearComm 调）。
     * flavor: 'a'=SenCharEff_CommunStart_holo_01（511 本），'b'=Plot_holo_02（98 本），
     * ''=关；也接受规则贴图全名（D3/D17：经 holoFlavorFor 查材质表 + rules.json `_map`）。
     * time/delay = 官方效果对象 CanvasGroup alpha 的淡入时长/起播延迟。
     * 静态槽克隆一份 .chara-img（同源同 object-view-box，轮廓天然对齐），
     * CSS 里用真贴图当 mask 切细横条（css/avg-stage.css 的 .fx-scan）；
     * Live2D 槽走 _scanFilter 的 PIXI 滤镜（uFade 同一条 alpha 曲线）。 */
    setScan(slot, flavor, time, delay) {
      if (!slot || !slot.el) return;
      const want = flavor ? this.holoFlavorFor(flavor) : '';
      slot.scanFlavor = want;
      /* 风味/开关状态（含 _holoGlitch 真值、_holoGlitchEnabled、dataset.holoGlitch
       * 0/1）统一由 _stampHoloFlavor 写；屏上取值再按开关落到 uniform/SVG。 */
      this._stampHoloFlavor(slot, want);
      slot._scanStart = slot.scanFlavor
        ? {
          at: performance.now(),
          time: Math.max(0.05, Number(time) || 0.2),
          delay: Math.max(0, Number(delay) || 0),
        }
        : null;
      if (slot.model) {
        this._removeScanEl(slot);
        slot.model.filters = this._composeFilters(slot);
        return;
      }
      this._removeScanEl(slot);
      if (!slot.scanFlavor) return;
      /* 静态图可能还没加载完：交给 onload 后的 _applyFrame 补挂 */
      const img = slot.visual && slot.visual.querySelector('.chara-img:not(.fx-scan)');
      if (!img || !img.getAttribute('src')) return;
      this._addScanEl(slot, img);
    }

    /* flavor-b 静态槽的 RGB 分离近似（官方 glitch 片元的 channelOffset 等价物）：
     * 用 SVG feOffset 把红/蓝通道各偏移 ±0.15×_RGBOffset（objectBoundingBox 单位，
     * 真值 0.131 → ±1.97% 框宽），screen 合回。块状错位对静态 DOM 没有逐帧等价
     * 原语，只保留可观测的 RGB 分离这一组（Live2D 槽走完整片元）。 */
    _ensureHoloGlitchSvg() {
      if (typeof document === 'undefined' || document.getElementById('fx-holo-glitch-b')) return;
      const NS = 'http://www.w3.org/2000/svg';
      const svg = document.createElementNS(NS, 'svg');
      svg.setAttribute('width', '0');
      svg.setAttribute('height', '0');
      svg.setAttribute('aria-hidden', 'true');
      svg.style.position = 'absolute';
      const gl = HOLO_MATERIALS.b.glitch || { rgb: 0.131 };
      const dx = (0.15 * Number(gl.rgb || 0)).toFixed(4);
      const filter = document.createElementNS(NS, 'filter');
      filter.setAttribute('id', 'fx-holo-glitch-b');
      filter.setAttribute('color-interpolation-filters', 'sRGB');
      filter.setAttribute('primitiveUnits', 'objectBoundingBox');
      filter.setAttribute('x', '-0.06'); filter.setAttribute('y', '-0.06');
      filter.setAttribute('width', '1.12'); filter.setAttribute('height', '1.12');
      const mk = (tag, attrs, children) => {
        const el = document.createElementNS(NS, tag);
        for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
        for (const c of children || []) el.appendChild(c);
        return el;
      };
      /* 红通道右移、蓝通道左移、绿保持原相；三路 screen 合回 */
      const red = mk('feColorMatrix', {
        in: 'redOff', type: 'matrix',
        values: '1 0 0 0 0  0 0 0 0 0  0 0 0 0 0  0 0 0 1 0',
      });
      const blue = mk('feColorMatrix', {
        in: 'blueOff', type: 'matrix',
        values: '0 0 0 0 0  0 0 0 0 0  0 0 1 0 0  0 0 0 1 0',
      });
      filter.appendChild(mk('feOffset', { in: 'SourceGraphic', dx, dy: '0', result: 'redOff' }));
      filter.appendChild(red);
      filter.appendChild(mk('feOffset', { in: 'SourceGraphic', dx: `-${dx}`, dy: '0', result: 'blueOff' }));
      filter.appendChild(blue);
      filter.appendChild(mk('feBlend', { in: 'red', in2: 'blue', mode: 'screen', result: 'rb' }));
      filter.appendChild(mk('feBlend', { in: 'SourceGraphic', in2: 'rb', mode: 'screen' }));
      svg.appendChild(filter);
      (document.body || document.documentElement).appendChild(svg);
    }

    /** 从 frames 表按 stem（大小写不敏感）+ frameIndex 解析静态立绘 bust 裁切比例 [0..1]。 */
    _bustCropFor(slot, img) {
      if (!img) return { L: 0, R: 0, T: 0, B: 0, f: null, stem: '' };
      let stem = decodeURIComponent(String(img.getAttribute('src') || img.src || '').split('/').pop() || '')
        .replace(/\.png$/i, '');
      let f = this.frames && this.frames[stem];
      if (!f && this._framesLower) f = this._framesLower.get(stem.toLowerCase()) || null;
      if ((!f || !f.bust) && slot && slot.target) {
        for (const cand of [slot.target.live2dStem, slot.target.modelKey]) {
          if (!cand) continue;
          const alt = String(cand);
          const af = (this.frames && this.frames[alt]) || (this._framesLower && this._framesLower.get(alt.toLowerCase())) || null;
          if (af && af.bust) { stem = alt; f = af; break; }
        }
      }
      if (!f || !f.bust) return { L: 0, R: 0, T: 0, B: 0, f: null, stem };
      const fc = (Array.isArray(f.frames) && f.frames.length) ? f.frames.length : 1;
      const fi = Math.max(0, Math.min(fc - 1, Number(slot && slot.frameIndex) || 0));
      if (fc > 1 && f.frames[fi]) f = Object.assign({}, f, f.frames[fi]);
      const clampPct = (v) => Math.max(0, Math.min(90, Number(v) || 0)) / 100;
      return {
        L: clampPct(f.bust.left), R: clampPct(f.bust.right),
        T: clampPct(f.bust.top), B: clampPct(f.bust.bottom),
        f, stem,
      };
    }

    /** 静态槽 WebGL2 全息画布（复用 mountGraphicHolo 线性两趟着色，替代 CSS tint+screen 近似）。 */
    _syncCharaHolo(slot, img) {
      if (!slot || slot.model || !slot.visual || !slot.comm || !slot.scanFlavor) return;
      if (typeof globalThis.mountGraphicHolo !== 'function') return;
      const src = img && img.getAttribute('src');
      if (!src) return;
      const prof = HOLO_MATERIALS[slot.scanFlavor === 'b' ? 'b' : 'a'];
      const s = slot._scanStart;
      const fadeMs = Math.max(50, Math.round((s ? s.time : 0.2) * 1000));
      const delaySec = s ? (Number(s.delay) || 0) : 0;
      const getFrame = () => {
        if (!slot.visual || !img || !img.isConnected) return null;
        const vr = slot.visual.getBoundingClientRect();
        const ir = img.getBoundingClientRect();
        if (!(vr.width > 1 && vr.height > 1 && ir.width > 1 && ir.height > 1)) return null;
        const c = this._bustCropFor(slot, img);
        return {
          rect: [
            (ir.left - vr.left) / vr.width,
            1 - (ir.bottom - vr.top) / vr.height,
            ir.width / vr.width,
            ir.height / vr.height,
          ],
          crop: [c.L, c.B, Math.max(0.01, 1 - c.L - c.R), Math.max(0.01, 1 - c.T - c.B)],
        };
      };
      const glOn = !!(slot.scanFlavor === 'b' && this.HOLO_GLITCH_ENABLED && HOLO_MATERIALS.b.glitch);
      if (slot._charaHolo && slot._charaHoloSrc === src && slot._charaHoloFlavor === slot.scanFlavor) {
        slot._charaHolo.updateFrame(getFrame);
        slot._charaHolo.setDark(!!slot.dark);
        slot._charaHolo.setGlitch(HOLO_MATERIALS.b.glitch, glOn);
        return;
      }
      if (slot._charaHolo) { slot._charaHolo.destroy(); slot._charaHolo = null; }
      const fx = globalThis.mountGraphicHolo(
        slot.visual, slot.name, prof.ruleImage, src, getFrame, delaySec, {
          canvasClass: 'fx-bg-holo fx-chara-holo',
          readyClass: 'fx-chara-holo-ready',
          allowBleed: true,
          fadeMs,
          dark: !!slot.dark,
          glitch: { spec: HOLO_MATERIALS.b.glitch, enabled: glOn },
        }
      );
      if (fx) {
        slot._charaHolo = fx;
        slot._charaHoloSrc = src;
        slot._charaHoloFlavor = slot.scanFlavor;
        this._applyCommTransientDom(slot);
      }
    }

    _addScanEl(slot, img) {
      if (!slot.visual) return;
      const scan = document.createElement('img');
      scan.className = `chara-img fx-scan flavor-${slot.scanFlavor}`;
      scan.alt = '';
      scan.draggable = false;
      scan.src = img.getAttribute('src');
      /* 与本体完全同框：object-view-box（半身裁切）也要拷贝，_applyFrame 会持续同步 */
      if (img.style.objectViewBox) scan.style.objectViewBox = img.style.objectViewBox;
      /* 保留 DOM .fx-scan 属性供探针检查，同时挂真值 WebGL2 线性全息画布取代视觉输出。 */
      this._applyHoloGlitchToScanEl(slot, scan);
      const s = slot._scanStart;
      const ms = Math.max(50, Math.round((s ? s.time : 0.2) * 1000));
      const dl = Math.max(0, Math.round((s ? s.delay : 0) * 1000));
      scan.style.opacity = '0';
      scan.style.transition = `opacity ${ms}ms linear ${dl}ms`;
      slot.visual.append(scan);
      slot._scanEl = scan;
      this._syncCharaHolo(slot, img);
      requestAnimationFrame(() => {
        if (scan.isConnected) scan.style.opacity = '.85';
      });
    }

    _removeScanEl(slot) {
      if (slot._charaHolo) {
        slot._charaHolo.destroy();
        slot._charaHolo = null;
        slot._charaHoloSrc = '';
        slot._charaHoloFlavor = '';
      }
      if (slot._scanEl) { slot._scanEl.remove(); slot._scanEl = null; }
      this._dropScanFilter(slot);
    }

    /* ---------- Live2D 口型（lip sync） + 眨眼（eye blink）----------
     * 两张表都在 adv_setting 里（build_utage_setting.py 已导到 data/utage_setting.json
     * 顶层的 `lipSynch` / `eyeBlink`）：
     *   LipSynch.Live2DLipSynch = { Type:"TextAndVoice", Interval:0.2, Tag:"lip",
     *                               ScaleVoiceVolume:4.5, Name0:"*_m0", Duration0:0.2 }
     *   EyeBlink.Live2DEyeBlink  = { IntervalMin:6, IntervalMax:1, RandomDouble:10, ... }
     *   EyeBlink.Live2DEyeNoBlink= { IntervalMin:999999, IntervalMax:999999, ... }
     * 全量语料里**没有** LipSync / EyeBlink 指令（0 条），两者都是随语音/时间隐式驱动。
     *
     * ⚠️ `js/utage-setting.js` 的 UTAGE.load() 只搬 layers/characters/textures/
     * particles/params，不会把这两张表带进 UTAGE。本文件不改那个共享模块，而是按
     * `UTAGE.url` 把同一份 JSON 再取一次，只补这两个 key（见 _hydrateSettingExtras）。
     * 这样将来 utage-setting.js 若把这两张表也加进 load()，这里自然复用、不会打架。
     *
     * 应用 ticker 每帧取一次语音包络。Cubism 自身在渲染时更新动作和表情，
     * 用 beforeModelUpdate 在网格变形前混入口型。 */
    _startLipSync() {
      if (this._lipStarted || !window.PIXI || !PIXI.Ticker) return;
      this._lipStarted = true;
      this._hydrateSettingExtras();
      const prio = (PIXI.UPDATE_PRIORITY && PIXI.UPDATE_PRIORITY.LOW != null)
        ? PIXI.UPDATE_PRIORITY.LOW : -25;
      this.app.ticker.add(() => {
        this._driveLipSync();
        this._driveEyeBlink();
      }, undefined, prio);
    }

    /** 取 data/utage_setting.json 的 lipSynch / eyeBlink 两张表并挂回 UTAGE。
     *  只补缺、不覆盖（UTAGE 若已从别处加载过就用现成的）。返回 Promise 供探针等。 */
    _hydrateSettingExtras() {
      const U = globalThis.UTAGE;
      if (U && U.lipSynch && U.eyeBlink) return Promise.resolve(true);
      if (this._settingExtrasP) return this._settingExtrasP;
      this._settingExtrasP = (async () => {
        try {
          const url = (U && U.url) || 'data/utage_setting.json';
          const r = await fetch(url);
          if (!r.ok) return false;
          const j = await r.json();
          const U2 = globalThis.UTAGE;
          if (!U2) return false;
          if (!U2.lipSynch && j.lipSynch && typeof j.lipSynch === 'object') U2.lipSynch = j.lipSynch;
          if (!U2.eyeBlink && j.eyeBlink && typeof j.eyeBlink === 'object') U2.eyeBlink = j.eyeBlink;
          /* 挂上表后让所有槽位重解析一次（第一条 tick 早于 fetch 完成时会先判成「无配置」） */
          for (const slot of this.slots.values()) slot._blinkCfg = undefined;
          return !!(U2.lipSynch || U2.eyeBlink);
        } catch (_) { return false; }
      })();
      return this._settingExtrasP;
    }

    /** 公开入口：探针/宿主可 await，确保 UTAGE.lipSynch / .eyeBlink 已就绪。 */
    hydrateSettingExtras() {
      return this._hydrateSettingExtras();
    }

    /** 口型配置（UTAGE.lipSynch.Live2DLipSynch）：读不到时回落旧硬编码值并标 fallback。
     *  scale   = ScaleVoiceVolume（默认 4.5）
     *  interval= Interval（秒，默认 0.2）—— 用于打字节奏和口型释放时间
     *  tag     = Tag（默认 'lip'；本仓没有 Tag 动画通道，只做诊断记录） */
    lipConfig() {
      const U = globalThis.UTAGE;
      const c = U && U.lipSynch && U.lipSynch.Live2DLipSynch;
      if (c && c.ScaleVoiceVolume != null) {
        const scale = Number(c.ScaleVoiceVolume);
        const interval = Number(c.Interval);
        return {
          type: c.Type || 'TextAndVoice',
          scale: Number.isFinite(scale) && scale > 0 ? scale : 4.5,
          interval: Number.isFinite(interval) && interval > 0 ? interval : 0.2,
          tag: c.Tag || 'lip',
          source: 'config',
        };
      }
      return { type: 'TextAndVoice', scale: 4.5, interval: 0.2, tag: 'lip', source: 'fallback' };
    }

    _driveLipSync() {
      if (!this.slots.size) return;
      const cfg = this.lipConfig();
      const now = performance.now();
      const A = globalThis.StoryAudio;
      const player = this.playerRef;
      const shot = player?.shotAt?.(player.index);
      const pcm = A?.voiceLipLevel?.(A.voiceSourceToken?.());
      let level = 0;
      let source = 'idle';
      if (pcm != null) {
        this._lipVoicedShot = shot;
        level = Math.max(0, pcm - 0.003);
        source = cfg.source;
      } else if (player?.typing && (!shot || shot !== this._lipVoicedShot)
          && !(A?.ctx?.state === 'running' && A.isPreparingVoice?.())) {
        // 无可用语音时，用打字时间生成张口、闭口相间的包络。
        const phase = (Math.max(0, now - (player._pageShownAt || 0)) / (cfg.interval * 1500)) % 1;
        level = phase < 0.55 ? 0.18 * Math.sin(Math.PI * phase / 0.55) : 0;
        source = 'approx';
      }
      /* 只有当前说话人动嘴。语音总线响度是全局的（谁在播就是谁），不按说话人过滤的话
       * 全场角色会一起张嘴 —— E99018 实测：一人说话时台上另一个也在动。
       * 旁白（说话人为空）→ 全场闭嘴；宿主未接入说话人语义（工坊旧路径）→ 保持原行为。 */
      const parts = this._speakerSet
        ? String(this._speaker || '').split('|').map((s) => s.trim()).filter(Boolean)
        : null;
      this._lipSample = { cfg, now, parts, source, target: Math.min(1, level * cfg.scale) };
    }

    _bindLipSync(slot) {
      const model = slot.model;
      const im = model.internalModel;
      const core = im?.coreModel;
      if (!core || typeof im.on !== 'function') return;
      const ids = im.lipSyncIds?.length ? im.lipSyncIds
        : (im.motionManager?.lipSyncIds?.length ? im.motionManager.lipSyncIds : ['ParamMouthOpenY']);
      const params = ids.filter((id) => {
        const index = core.getParameterIndex(id);
        return index >= 0 && index < core.getParameterCount();
      });
      if (!params.length) return;
      const apply = () => {
        const sample = this._lipSample;
        if (!sample?.cfg || slot.model !== model || this._measuring) return;
        const { cfg, now, parts, source, target } = sample;
        const speaking = !parts || parts.some((p) => namesMatchSpeaker(p, slot.name));
        const prev = slot._lip;
        const from = prev?.value || 0;
        const dt = Math.min(100, Math.max(0, now - (prev?.at ?? now - 16.7)));
        const tau = target > from ? 25 : Math.min(80, cfg.interval * 280);
        const next = speaking ? from + (target - from) * -Math.expm1(-dt / tau) : 0;
        const value = target === 0 && next < 0.005 ? 0 : next;
        slot._lip = {
          value, source: speaking ? source : 'idle', speaking,
          scale: cfg.scale, interval: cfg.interval, tag: cfg.tag, at: now,
        };
        if (slot.el && slot.el.dataset.lipSource !== slot._lip.source) {
          slot.el.dataset.lipSource = slot._lip.source;
        }
        if (value <= 0) return;
        for (const id of params) {
          // 台词可以把嘴张得更开，表情和动作保留各自的嘴形。
          const base = core.getParameterValueById(id);
          if (value > base) core.setParameterValueById(id, value, 1);
        }
      };
      im.on('beforeModelUpdate', apply);
      model.once('destroy', () => im.off('beforeModelUpdate', apply));
    }

    /* ---------- Live2D 眨眼（eye blink） ----------
     * 真值：Character.EyeBlink 是表名（459/472 = `Live2DEyeBlink`，13 = None），
     * 表里 `Live2DEyeBlink = {IntervalMin:6, IntervalMax:1, RandomDouble:10, Tag:null}`、
     * `Live2DEyeNoBlink = {IntervalMin:999999, IntervalMax:999999}`。
     * ⚠️ 6/1 的单位与谁是最小/最大**官方语义未定**，先按「两个端点之间的均匀随机
     * **秒**」实现（排序后取 [1,6]），待实机校验后再改口径。
     *
     * 为什么自己驱动、并停掉 vendor 自带的 CubismEyeBlink：
     *   pixi-live2d-display 在 model3.json 的 `Groups` 里有 EyeBlink 参数时会自动建
     *   `internalModel.eyeBlink`，但它的间隔是**写死的 4~11s 默认值**、且 `None` 角色
     *   也照眨 —— 与官方 EyeBlink 表无关。这里在挂载时把 `internalModel.eyeBlink`
     *   置 null，改由本表驱动（官方语义：停层再播/按配置节拍）。
     *
     * 保护：document.hidden 不推进；模型未就绪跳过；无配置/None 不写任何参数；
     * 换人/离场（_teardownLive2d）清掉计时状态。 */
    _blinkConfig(slot) {
      const U = globalThis.UTAGE;
      const info = this._charInfo(slot && slot.name) || {};
      const type = String(info.EyeBlink || '').trim();
      if (!type) return null;                       // Character.EyeBlink=None / 缺配置 → 不驱动
      if (/NoBlink/i.test(type)) return null;       // Live2DEyeNoBlink
      /* 只认 Live2DEyeBlink（表里目前只有这一种会眨） */
      if (!/Live2DEyeBlink/i.test(type)) return null;
      const spec = U && U.eyeBlink ? U.eyeBlink[type] : null;
      if (!spec) return null;                       // EyeBlink 表没 hydrate / 表里没这条 → 不驱动
      let a = Number(spec.IntervalMin);
      let b = Number(spec.IntervalMax);
      if (!Number.isFinite(a) || !Number.isFinite(b) || a <= 0 || b <= 0) return null;
      /* IntervalMin=6 / IntervalMax=1 字面反序：排序取端点，语义待实机校验 */
      const lo = Math.max(0.2, Math.min(a, b));
      const hi = Math.max(lo, Math.max(a, b));
      return {
        type, min: lo, max: hi,
        randomDouble: Number(spec.RandomDouble) || 0,
        tag: spec.Tag || null, source: 'config',
      };
    }

    /** 一次眨眼的参数曲线：0.08s 闭合（1→0）→ 0.08s 张开（0→1），写成 cos 缓动。 */
    _blinkParamIds(slot, core) {
      const ids = [];
      try {
        const mm = slot && slot.model && slot.model.internalModel
          && slot.model.internalModel.motionManager;
        const fromModel = mm && mm.eyeBlinkIds;
        if (Array.isArray(fromModel)) for (const id of fromModel) if (id) ids.push(id);
      } catch (_) {}
      for (const id of ['ParamEyeLOpen', 'ParamEyeROpen']) {
        if (!ids.includes(id)) ids.push(id);
      }
      return ids.filter((id) => {
        try { return core.getParameterIndex(id) >= 0; } catch (_) { return true; }
      });
    }

    _blinkGapMs(cfg) {
      const lo = cfg.min, hi = cfg.max;
      const k = Math.random();
      return (lo + k * Math.max(0, hi - lo)) * 1000;
    }

    _driveEyeBlink() {
      if (typeof document !== 'undefined' && document.hidden) return;
      const slots = this.slots;
      if (!slots || !slots.size) return;
      const now = (typeof performance !== 'undefined' ? performance.now() : Date.now());
      const CLOSE = BLINK_CLOSE_MS;
      const OPEN = BLINK_OPEN_MS;
      for (const slot of slots.values()) {
        const m = slot.model;
        const im = m && m.internalModel;
        const core = im && im.coreModel;
        if (!core || typeof core.setParameterValueById !== 'function') continue;
        if (slot._blinkCfg === undefined) {
          slot._blinkCfg = this._blinkConfig(slot);
          if (slot._blinkCfg) {
            slot._blinkParams = this._blinkParamIds(slot, core);
            slot._nextBlinkAt = now + this._blinkGapMs(slot._blinkCfg);
          }
        }
        if (!slot._blinkCfg) continue;
        const ids = slot._blinkParams || (slot._blinkParams = this._blinkParamIds(slot, core));
        if (!ids.length) continue;
        if (!slot._blinkStartAt) {
          /* 首次排期由 _blinkCfg 解析时给出；若被外部复位成 0，这里补排一次，
           * 避免「_nextBlinkAt=0 → 永远 continue → 再也不眨」的死状态。 */
          if (!(slot._nextBlinkAt > 0)) {
            slot._nextBlinkAt = now + this._blinkGapMs(slot._blinkCfg);
            continue;
          }
          if (now < slot._nextBlinkAt) continue;
          slot._blinkStartAt = now;
          slot._lastBlinkAt = now;
          (slot._blinkLog || (slot._blinkLog = [])).push(now);
          if (slot._blinkLog.length > 16) slot._blinkLog.shift();
        }
        const el = now - slot._blinkStartAt;
        let v;
        if (el < CLOSE) {
          v = 0.5 + 0.5 * Math.cos(Math.PI * (el / CLOSE));           // 1 → 0
        } else if (el < CLOSE + OPEN) {
          v = 0.5 - 0.5 * Math.cos(Math.PI * ((el - CLOSE) / OPEN));  // 0 → 1
        } else {
          v = 1;
          slot._blinkStartAt = 0;
          slot._blinkCount = (slot._blinkCount || 0) + 1;
          slot._nextBlinkAt = now + this._blinkGapMs(slot._blinkCfg);
        }
        slot._blinkOpen = v;
        for (const id of ids) {
          try { core.setParameterValueById(id, v, 1); } catch (_) {}
        }
      }
    }

    /** 槽位挂上 Live2D 模型时初始化眨眼状态（_blinkCfg 故意留 undefined：
     *  第一帧 tick 才解析 —— 那时 UTAGE.eyeBlink 多半已 hydrate，且换模型会重解析）。 */
    _initSlotBlink(slot) {
      if (!slot) return;
      slot._blinkCfg = undefined;
      slot._blinkParams = null;
      slot._blinkCount = 0;
      slot._blinkStartAt = 0;
      slot._nextBlinkAt = 0;
      slot._lastBlinkAt = 0;
      slot._blinkOpen = 1;
      slot._blinkLog = [];
    }

    /** 换人/离场/换模型：清掉眨眼计时与计数（计数不清会让新角色继承旧读数）。 */
    _resetSlotBlink(slot) {
      if (!slot) return;
      this._initSlotBlink(slot);
    }

    _applyLive2dLook(slot, st) {
      const m = slot.model;
      if (!m) return;
      /* B-07：材质命令可能早于模型挂载（Character/SetShader 同批，或 pending 材质
       * 在建槽瞬间就落上），那时 _syncCharMaterial 只能写 DOM 滤镜；模型上屏时必须
       * 把每槽材质 uniform 补进 PIXI 滤镜链，否则 AllCharacterLayers 的调色丢一层。 */
      if (this._charMaterials.has(slot.name)) {
        this._refreshRampFilter(slot, slot.rampDrm || 0, slot.rampMaskHeight);
      }
      /* dark 由 _applyState / focusSpeaker 决定，这里只同步滤镜与透明度 */
      m.filters = this._composeFilters(slot);
      /* D2：模型晚于瞬态就绪时，摘掉建槽窗口里可能挂过的静态内联滤镜。 */
      this._applyCommTransientDom(slot);
      const to = st.alpha == null ? 1 : st.alpha;
      /* 第一次上屏走入场淡入：时长/延迟 = Character 命令的 fadeTime/delay
       * （缺省 0.2s / 0.04s —— IL：AdvCommandCharacter ctor fadeTime ldc.r4 0.2、
       * OnStart 里 delay≈0 强制 0.04；曲线 Linear = Easing.GetCurve case 0）。
       * 之后不重触发：官方 ChangeResourceOnDraw 里 LastResource 非空就不进
       * FadeIn 分支（换 pattern 不重新淡入）。 */
      const dur = slot._shown ? 0 : Math.round((slot.fadeDur ?? 0.2) * 1000);
      const delay = slot._shown ? 0 : Math.round((slot.fadeDelay ?? 0.04) * 1000);
      slot._shown = true;
      if (slot._alphaTo === to) return;
      slot._alphaTo = to;
      this._fadeModel(slot, to, dur, delay);
    }

    _fadeModel(slot, to, dur, delay = 0) {
      const m = slot.model;
      if (!m) return;
      cancelAnimationFrame(slot._fadeRaf);
      slot._fadeRaf = 0;
      if (slot._fadeHold) { clearTimeout(slot._fadeHold); slot._fadeHold = 0; }
      const from = this._fadeAlphaOf(slot);
      /* 延迟与淡化时长分开处理（官方 WaitTimer：先消费 delay，再处理 duration=0）。
       * 官方 RenderTextureImage 首次绘制遇到正延迟会先清 CanvasGroup.alpha，
       * 所以延迟段是**透明**的，延迟结束那一帧直接写终值。
       * 旧实现 `if (!dur) { m.alpha = to }` 把 delay 整段吞掉：T07404 r11
       * （fade=0,delay=2）117ms 就读到 alpha=1，延迟登场被提前。 */
      if (!(dur > 0)) {
        if (delay > 0) {
          this._setSlotAlpha(slot, 0);
          slot._fadeHold = setTimeout(() => {
            slot._fadeHold = 0;
            if (this.slots.get(slot.name) !== slot || !slot.model) return;
            this._setSlotAlpha(slot, to);
          }, delay);
        } else {
          this._setSlotAlpha(slot, to);
        }
        return;
      }
      if (document.hidden) { this._setSlotAlpha(slot, to); return; }
      const t0 = performance.now();
      const step = () => {
        const el = performance.now() - t0;
        if (!slot.model || this.slots.get(slot.name) !== slot) { slot._fadeRaf = 0; return; }
        /* 延迟段保持起点不动（官方对象 SetActive(false)，alpha 一直是 0）；
         * 之后线性插值 —— 官方 EaseType 缺省 Linear = Mathf.Lerp */
        const k = el <= delay ? 0 : Math.min(1, (el - delay) / dur);
        this._setSlotAlpha(slot, from + (to - from) * k);
        if (k < 1) slot._fadeRaf = requestAnimationFrame(step);
        else slot._fadeRaf = 0;
      };
      step();
    }

    _teardownLive2d(slot) {
      if (!slot) return;
      cancelAnimationFrame(slot._fadeRaf);
      slot._fadeRaf = 0;
      if (slot._fadeHold) { clearTimeout(slot._fadeHold); slot._fadeHold = 0; }
      /* 眨眼是 tick 驱动的，没有 setTimeout 要清；把计时/计数状态复位即可
       * （换人/离场/换模型都走这里）。 */
      this._resetSlotBlink(slot);
      slot._lip = null;
      if (slot.el) delete slot.el.dataset.lipSource;
      /* 只停取景跟随（trackLayout）。换层移动的 `_moveRaf` 不在这里停：模型卸了但
       * 槽位仍在滑，停掉会让 `_applyState` 一直跳过 localX（`slot._move` 没清）。 */
      cancelAnimationFrame(slot._trackRaf);
      slot._trackRaf = null;
      const m = slot.model;
      slot.model = null;
      slot.app = null;
      slot.live2d = false;
      slot._alphaTo = null;
      slot._fadeFx = null;
      if (!m) return;
      try {
        /* 只摘掉、销毁这个模型；共享 Application（和它的 WebGL 上下文）要留着，
         * 销毁再建就会触发上面说的 shader 单例串台。 */
        if (this.app) {
          this.app.stage.removeChild(m);
          if (m.__clipGfx) {
            this.app.stage.removeChild(m.__clipGfx);
            m.__clipGfx.destroy();
            m.__clipGfx = null;
          }
        }
        m.mask = null;
        m.destroy();
      } catch (_) {}
    }

    attach(host) {
      this.host = host || document.getElementById('stage-charas');
      return this;
    }

    async init() {
      if (this._ready) return this._ready;
      /* 命名背景暗角：给 UtageStage 的材质路由挂一层背景分支（见 _applyNamedBgRamp）。
       * 本文件先于 utage-stage.js 加载，所以放到 init() —— 首次 setStage 时全页脚本已就绪。 */
      this._installBgRampPatch();
      /* ⚠️ 不要在 UtageStage.stop() 上挂 StoryPortrait.clear()：stop() 也被编辑器/
       * 探针当「停止当前时间线、随后继续同一舞台」用，停后槽位应保留（收回由
       * CharacterOff 或换本负责）。换本清场已由 UtageStage.load() 里的
       * StoryPortrait.clear() 调用覆盖（_charMaterials/_pendingCharShader/
       * 舞台级 --portrait-shader 一起清）。 */
      this._ready = this._load();
      return this._ready;
    }

    async _load() {
      try {
        const [c, m, a, fr, pf, mc, rules] = await Promise.all([
          fetch(CATALOG_URL).then((r) => (r.ok ? r.json() : null)),
          fetch(MODELS_URL).then((r) => (r.ok ? r.json() : null)),
          fetch(ASSETS_URL).then((r) => (r.ok ? r.json() : null)),
          fetch(FRAMES_URL).then((r) => (r.ok ? r.json() : null)),
          fetch(PREFAB_URL).then((r) => (r.ok ? r.json() : null)),
          fetch(MOC_URL).then((r) => (r.ok ? r.json() : null)),
          /* D17/D3：RuleFade 规则贴图表（含 `_map`）—— holo 风味判定用它，不再
           * 只认写死的两条路径。拿不到时 holoFlavorFor 回落到材质表。 */
          fetch('data/fx/rules.json').then((r) => (r.ok ? r.json() : null)),
        ]);
        if (c && c.items) this.characters = c.items;
        if (m && m.items) this.models = m.items;
        if (a && a.items) this.assets = a.items;
        if (rules) this._fxRules = rules;
        if (fr && fr.items) {
          this.frames = fr.items;
          /* B-10：frames.json 的键是盘上 PNG 的**实际大小写**（CHA_Agent_03），而
           * assets.json 的 staticPng 路径不保证同大小写（cha_agent_03）——实测 75 个
           * staticPng 因此查不到帧表，静态立绘退回保守布局（取景退化）。
           * 建一份小写索引，运行时按 stem 大小写不敏感命中。 */
          this._framesLower = new Map();
          for (const [k, v] of Object.entries(this.frames)) {
            this._framesLower.set(String(k).toLowerCase(), v);
          }
        }
        if (pf && pf.items) this.prefabs = pf.items;
        if (mc && mc.items) this.mocCanvas = mc.items;
        this.lastStatus =
          `chars=${Object.keys(this.characters).length} ` +
          `models=${Object.keys(this.models).length} ` +
          `assets=${Object.keys(this.assets).length} ` +
          `prefabs=${Object.keys(this.prefabs).length} ` +
          `moc=${Object.keys(this.mocCanvas).length} ` +
          `gender=${[...this._genderVariants.keys()].length}`;
        /* 性别立绘候选（指挥官/指挥官一代）：用 assets.json 内存清单判断可用性
         *（不发网络探测，缺 _02 时零 404）；不可用时 resolve() 静默回退 _01。 */
        try { this._loadGenderVariants(); } catch (_) { /* 无 UTAGE 表时跳过 */ }
      } catch (e) {
        this.lastStatus = 'manifest-miss';
      }
    }

    /* ---- 指挥官性别立绘（7.3）---- */

    /** 玩家性别：localStorage `gf2-player-gender` / #player-gender / StoryAudio.gender，
     *  与正文、配音（story-audio `setGender`）、性别 CG 同一项设置。 */
    _portraitGender() {
      if (this._genderOverride === 'male' || this._genderOverride === 'female') {
        return this._genderOverride;
      }
      try {
        const ls = globalThis.localStorage && localStorage.getItem('gf2-player-gender');
        if (ls === 'female' || ls === 'male') return ls;
      } catch (_) {}
      try {
        const el = typeof document !== 'undefined' && document.getElementById('player-gender');
        const v = el && el.value;
        if (v === 'female' || v === 'male') return v;
      } catch (_) {}
      const A = globalThis.StoryAudio;
      const g = A && String(A.gender || '').toLowerCase();
      if (g === 'female' || g === 'male') return g;
      return 'male';
    }

    /** 显式设置性别（工坊/探针用；不影响 localStorage）。 */
    setGender(g) {
      const v = String(g == null ? '' : g).toLowerCase();
      if (v === 'female' || v === 'f' || v === '女') this._genderOverride = 'female';
      else if (v === 'male' || v === 'm' || v === '男') this._genderOverride = 'male';
      else this._genderOverride = null;
      return this._portraitGender();
    }

    /** FileName/FileName1 → 模型 stem（去目录与 .prefab/.asset 后缀）。 */
    _stemOfPrefab(fn) {
      return String(fn || '').split('/').pop().replace(/\.(prefab|asset)$/i, '');
    }

    /** 单个性别资源候选：**只用内存里的立绘清单判断**，绝不 fetch 不存在的 URL
     *  （HEAD 探测缺资源会在控制台留下 404，打穿「控制台零报错」回归）。
     *  可用性依据 assets.json（tools/build_portrait_assets.py 按盘上目录生成）：
     *    · model3Ready = 清单里有指向 <stem>/<stem>.model3.json 的条目
     *    · pngReady   = 清单里有 <stem>.png 的条目
     *  将来 _02 导出并重建清单后，这里自动变成 ready，无需改代码。 */
    _probeVariant(stem) {
      if (!stem) return null;
      const idx = this._portraitPackageIndex();
      const hit = idx.get(String(stem).toLowerCase()) || null;
      return {
        stem,
        model3: (hit && hit.model3) || `assets/portrait/${stem}/${stem}.model3.json`,
        png: (hit && hit.png) || `assets/portrait/${stem}.png`,
        model3Ready: !!(hit && hit.model3),
        pngReady: !!(hit && hit.png),
        expressions: (hit && hit.expressions) || null,
        expressionFiles: (hit && hit.expressionFiles) || null,
        expressionSpellingFixes: (hit && hit.expressionSpellingFixes) || null,
      };
    }

    /** 从 assets.json 建「stem → 盘上包」索引（纯内存，不发网络请求）。 */
    _portraitPackageIndex() {
      if (this._pkgIndex) return this._pkgIndex;
      const idx = new Map();
      const norm = (s) => String(s || '').replace(/\\/g, '/');
      for (const a of Object.values(this.assets || {})) {
        if (!a || typeof a !== 'object') continue;
        const m3 = norm(a.live2dModel3);
        const m = /(?:^|\/)portrait\/([^/]+)\/[^/]+\.model3\.json$/i.exec(m3);
        if (m) {
          idx.set(m[1].toLowerCase(), {
            stem: m[1], model3: a.live2dModel3,
            png: a.staticPng || '', expressions: a.expressions || null,
            expressionFiles: a.expressionFiles || null,
            expressionSpellingFixes: a.expressionSpellingFixes || null,
          });
        }
        const png = norm(a.staticPng);
        const pm = /(?:^|\/)portrait\/([^/]+)\.png$/i.exec(png);
        if (pm && !idx.has(pm[1].toLowerCase())) {
          idx.set(pm[1].toLowerCase(), {
            stem: pm[1], model3: '', png: a.staticPng || '', expressions: a.expressions || null,
            expressionFiles: a.expressionFiles || null,
            expressionSpellingFixes: a.expressionSpellingFixes || null,
          });
        }
      }
      this._pkgIndex = idx;
      return idx;
    }

    /** 从 UTAGE.characters 读 FileName(男)/FileName1(女) 并对照内存清单标可用性。
     *  注意：直接读 UTAGE.characters 而不是 _charInfo()（后者会缓存 null，
     *  若 init 早于 utage-setting.js 就绪会把空结果永久缓存）。 */
    _loadGenderVariants() {
      const U = globalThis.UTAGE;
      const tbl = (U && U.characters) || {};
      const labels = ['指挥官', '指挥官一代'];
      for (const label of labels) {
        const info = tbl[label];
        if (!info) continue;
        const maleStem = this._stemOfPrefab(info.FileName);
        const femaleStem = this._stemOfPrefab(info.FileName1);
        if (!maleStem && !femaleStem) continue;
        this._genderVariants.set(label, {
          male: this._probeVariant(maleStem),
          female: this._probeVariant(femaleStem),
        });
      }
    }

    /** resolve() 的性别覆写：女 → FileName1(_02)；缺资源显式回退 _01 并记日志。 */
    _applyGenderVariant(name, base) {
      const pair = this._genderVariants && this._genderVariants.get(name);
      if (!pair) return base;
      const gender = this._portraitGender();
      const want = pair[gender];
      /* 男 = FileName 列，assets.json 现有的 _01 就是它，无需覆写 */
      if (gender !== 'female') return base;
      if (want && (want.model3Ready || want.pngReady)) {
        return {
          ...base,
          live2dModel3: want.model3Ready ? want.model3 : '',
          staticPng: want.pngReady ? want.png : '',
          live2dTexture: want.pngReady ? want.png : '',
          hasTexture00: false,
          expressions: (want.expressions && want.expressions.length)
            ? want.expressions : base.expressions,
          expressionFiles: want.expressionFiles || base.expressionFiles,
          expressionSpellingFixes: want.expressionSpellingFixes || base.expressionSpellingFixes,
          genderVariant: { requested: gender, stem: want.stem, ready: true },
        };
      }
      /* 缺 _02：显式回退（记录到内部清单，不写控制台 —— 缺资源不是错误，
       * 但要能让检查器/探针看到「要的是哪个文件、实际用了哪个」） */
      const key = `${name}/${gender}`;
      if (!this._genderFallbackKeys) this._genderFallbackKeys = new Set();
      if (!this._genderFallbackKeys.has(key)) {
        this._genderFallbackKeys.add(key);
        const wanted = (want && want.model3) || `assets/portrait/${(want && want.stem) || '?'}/…`;
        const used = base.live2dModel3 || base.staticPng || '(none)';
        this._genderFallback.push({
          name, requested: gender,
          wanted: wanted, wantedStem: (want && want.stem) || '',
          used, reason: 'variant-missing',
        });
      }
      return {
        ...base,
        genderVariant: {
          requested: gender, stem: (want && want.stem) || '',
          ready: false, fallback: true, wanted: want && want.model3,
        },
      };
    }

    /** 性别立绘清单/回退报告（探针与检查器用）。 */
    genderReport() {
      const variants = {};
      for (const [label, pair] of this._genderVariants || []) {
        variants[label] = {};
        for (const g of ['male', 'female']) {
          const v = pair && pair[g];
          variants[label][g] = v
            ? { stem: v.stem, model3: v.model3, model3Ready: v.model3Ready,
                png: v.png, pngReady: v.pngReady, expressions: v.expressions }
            : null;
        }
      }
      return { gender: this._portraitGender(), variants,
               fallback: (this._genderFallback || []).slice() };
    }

    /** 剧本角色名 → 解析结果（合并 assets.json 图源） */
    resolve(name) {
      if (!name) return null;
      /* 非角色名（纯数字 / 资源名串位）不认任何映射，直接走下面的 unmapped 兜底掉色卡。
       * 必须连**兜底模糊匹配**和 assets.json 一起挡：`0` 会被下面的 `k === bare` 自己命中，
       * 只清 hit 挡不住（见 NON_CHAR_NAME 注释）。 */
      const isChar = !NON_CHAR_NAME.test(String(name));
      let hit = isChar ? this.characters[name] : null;
      /* 裸别名命中（剧本 label 无精确 Character/catalog 条目时，如「纳美西丝」）：记下
       * 命中的 catalog 键。只用于「播放动作时选模型」的启发式，不改变全局映射语义。 */
      let aliasMatched = null;
      if (isChar && !hit) {
        const bare = String(name).replace(/(SSR|SR|SP|UR)$/i, '');
        for (const k of Object.keys(this.characters)) {
          if (NON_CHAR_NAME.test(k)) continue;
          if (k === bare || k.replace(/(SSR|SR|SP|UR)$/i, '') === bare) {
            hit = this.characters[k];
            aliasMatched = k;
            break;
          }
        }
      }
      const asset = (isChar && this.assets)
        ? (this.assets[name] || (hit && this.assets[hit.script]) || null)
        : null;
      const base = hit || {
        script: name,
        code: '',
        modelKey: '',
        live2d: false,
        fallbackAvatar: '',
        src: 'unmapped',
        display: String(name).replace(/(SSR|SR|SP|UR)$/i, '') || name,
      };
      const out = {
        ...base,
        display: base.display || base.script || base.code || base.modelKey || name,
        staticPng: (asset && asset.staticPng) || '',
        live2dTexture: (asset && asset.live2dTexture) || '',
        hasTexture00: !!(asset && asset.hasTexture00),
        // assets.json 里的 model3 / live2dStem 要显式透传，否则 Live2D 与去重后 texture_00 静态裁切查不到
        live2dModel3: (asset && asset.live2dModel3) || '',
        live2dStem: (asset && asset.live2dStem) || base.live2dStem || '',
        /* 权威 modelKey 的包不在盘上、退到同角色其他形态时，manifest 会打这个标记 */
        modelApprox: !!(asset && asset.modelApprox),
        /* 表情表：assets.json 优先（它按官方 model3 的 FileReferences.Expressions 生成，
         * 名字和模型注册表严格一致），但**空表不许覆盖有表** ——
         * assets.json 曾被 build_portrait_assets 整份重写抹平成 []，
         * 于是 characters.json 里 173 条的表情全丢、工坊表情面板变空。 */
        expressions: (asset && asset.expressions && asset.expressions.length
          ? asset.expressions
          : (base.expressions || [])),
        /* B-08：官方表情真值表（预制体 expressionList 导出：剧情 token / EMO 资源名 → exp3
         * 相对路径）。_applyLive2dExpr 用它做别名解析与 ④ 注入；旧实现只吃
         * `expressions` 的 Name 列表，等于把官方 token→文件映射整张丢掉。 */
        expressionFiles: (asset && asset.expressionFiles) || base.expressionFiles || null,
        expressionSpellingFixes: (asset && asset.expressionSpellingFixes)
          || base.expressionSpellingFixes || null,
        /* 别名命中信息（仅动作层启发式使用；精确命中为 null） */
        alias: aliasMatched ? { requested: String(name), matched: aliasMatched } : null,
      };
      /* B-10①：assets.json 里有 2 条 staticPng 是坏路径（`assets/portrait/.png`，stem 为空）。
       * 原样塞进 <img> 只是一次注定 404 的请求；按「无 staticPng」处理，走 texture/avatar/
       * fallbackAvatar，且 B-05 的「无静态后备」慢载语义（14s 让位门）也才正确生效。 */
      const pngBase = String(out.staticPng || '').split('/').pop();
      if (!pngBase || pngBase === '.png' || pngBase === '.') {
        if (out.staticPng) out.staticPngBroken = out.staticPng;
        out.staticPng = '';
      }
      /* B-10②：fallbackAvatar（官方缺模型时的后备头像）接线。
       * 注册表字段（characters.json/assets.json 的 fallbackAvatar）优先；历史数据该字段
       * 恒空，就按 candidates 存在性解析 —— frames.json 是 assets/portrait/*.png 全量清单，
       * 能查到的候选 = 盘上真有的 Avatar_*.png（当前 7 张），绝不拼不存在的 URL。 */
      const regFb = out.fallbackAvatar || base.fallbackAvatar
        || (asset && asset.fallbackAvatar) || '';
      out.fallbackAvatar = regFb || this._pickFallbackAvatar(
        (base && base.candidates) || (asset && asset.candidates) || []);
      out.fallbackAvatarUrl = out.fallbackAvatar
        ? `assets/portrait/${out.fallbackAvatar}.png` : '';
      /* 指挥官/指挥官一代：按玩家性别覆盖为 FileName/FileName1 对应资源（缺则回退 _01） */
      return this._applyGenderVariant(String(name), out);
    }

    /** B-10：从官方 candidates（Avatar_Whole_* / Avatar_Bust_*）里挑盘上真有的后备头像。
     *  存在性来自 frames.json（= assets/portrait/*.png 全量清单），不发网络探测。 */
    _pickFallbackAvatar(candidates) {
      if (!candidates || !candidates.length) return '';
      const has = (c) => !!(this.frames && (this.frames[c]
        || (this._framesLower && this._framesLower.has(String(c).toLowerCase()))));
      const whole = [], bust = [], other = [];
      for (const c of candidates) {
        const n = String(c || '');
        if (!n || !has(n)) continue;
        if (n.startsWith('Avatar_Whole_')) whole.push(n);
        else if (n.startsWith('Avatar_Bust_')) bust.push(n);
        else other.push(n);
      }
      return (whole[0] || bust[0] || other[0] || '');
    }

    /** B-10：当前静态槽的取帧/后备状态（检查器/探针）。 */
    visualFallbackReport() {
      const rows = [];
      for (const s of this.slots.values()) {
        rows.push({
          name: s.name,
          visual: s._visualFallback || 'none',
          realVisual: s._realVisual || '',
          staticFrame: Number(s.frameIndex) || 0,
          frameCount: Number(s.frameCount) || (s.model ? 0 : 1),
          frameMissing: s._frameMissing || '',
          fallbackAvatar: s._fallbackAvatarUsed || '',
          fallbackAvatarTarget: (s.target && s.target.fallbackAvatar) || '',
          path: s.visualPath || '',
        });
      }
      return { slots: rows, fallbackAvatarTargets: rows.filter((r) => r.fallbackAvatarTarget).length,
               usedFallbackAvatar: rows.filter((r) => r.visual === 'fallbackAvatar').length,
               frameMissing: rows.filter((r) => r.frameMissing).length };
    }

    displayOf(target) {
      if (!target) return '';
      return (
        target.display ||
        target.script ||
        target.code ||
        target.modelKey ||
        ''
      );
    }

    /** 台上角色全量刷新。合并同批命令的快照，模型加载期间仍可更新舞台。 */
    async setStage(map) {
      if (!this.host) this.attach();
      if (!this.enabled || !this.host) return;
      const gen = ++this._stageGen;
      this._stageQueue = this._applyStage(map, gen).catch(() => {});
      return this._stageQueue;
    }

    async _applyStage(map, gen) {
      await this.init();
      if (gen !== this._stageGen) return;
      const loading = [];
      for (const [name, st] of map.entries()) {
        const slot = this._ensureSlot(name, st);
        this._applyState(name, st);
        loading.push(slot._visualPromise);
      }
      // 移除不在场（只有最新一代能走到这里）。退场淡出中的槽位（_exiting）
      // 必须放过：这里当帧拆掉的话 transition 一帧都播不出来 —— 退场生硬
      // 的直接原因（2026-10-01）。收尾（拆槽+重排）由 fadeOut 自己的定时器做。
      for (const name of [...this.slots.keys()]) {
        if (!map.has(name)) {
          const s = this.slots.get(name);
          if (s && (s._exiting || s._swapWaiter)) continue;
          this._removeSlot(name);
        }
      }
      /* 人数变了要重算说话人高亮：2→1 时留下的人应恢复显式明暗 */
      this._applyFocusDark();
      /* 每次都整场重排：站位和 sizeK（多人同框的缩放系数）都依赖「当前在场人数」。
       * 只比 slots.size 不够 —— 一进一出净变化为 0 时会漏掉重排，表现为
       * 「台上只剩一个人，立绘却还是三人同框时的小尺寸」（M01013 实测 sizeK 残留 0.84）。
       * 单 slot 重排是纯数学（_artBox 有缓存，不重新渲染测量），开销可忽略。 */
      for (const s of this.slots.values()) {
        if (!s.frameAspect) continue;
        this._layoutSlot(s);
        if (s.model) this._fitLive2d(s);
      }
      await Promise.all(loading);
    }

    async show(name, st = {}) {
      if (!this.host) this.attach();
      const gen = this._stageGen;
      await this.init();
      if (gen !== this._stageGen) return;
      const slot = this._ensureSlot(name, st);
      this._applyState(name, st);
      await slot._visualPromise;
    }

    hide(name) {
      this._removeSlot(name);
    }

    /** Tween 的 alpha 通道落到 Live2D 模型上。
     *  官方 Color 补间（ColorTo/ColorFrom、Move/Scale 的 alpha= 收尾）改的是
     *  `AdvEffectColor.FadeAlpha`，2D 立绘走 `AdvGraphicObjectCustom2D.OnEffectColorsChange`
     *  → 模型颜色/alpha 一起变。网页端 DOM 立绘靠 el.style.opacity，但 Live2D 模型画在
     *  共享画布上，CSS opacity 够不着，_applyLive2dLook 又只在重排时写一次 alpha ——
     *  所以补间逐帧写到这里。顺手停掉在跑的入场/退场 alpha rAF，免得两个写入者互抢。 */
    setTweenAlpha(slot, alpha) {
      if (!slot || !slot.model) return;
      const a = Number(alpha);
      if (!Number.isFinite(a)) return;
      if (slot._fadeRaf) { cancelAnimationFrame(slot._fadeRaf); slot._fadeRaf = 0; }
      if (slot._fadeHold) { clearTimeout(slot._fadeHold); slot._fadeHold = 0; }
      this._setSlotAlpha(slot, Math.max(0, Math.min(1, a)));
    }

    /** 退场淡出（官方 CharacterOff / LayerOff / 换名 swap 语义：FadeOut_Internal
     *  线性插值，时长 = 命令的 time/fadeTime、缺省 0.2s，**播完才销毁对象** ——
     *  IL 见 _analyze/il_fade_truth.txt）。Live2D 在共享画布上，CSS opacity
     *  够不着模型，必须走模型 alpha；DOM 立绘走 transition。
     *  槽位挂 _exiting 期间，setStage 的「清理不在场」循环会跳过它，收尾
     *  （拆槽 + 重排）由这里的定时器负责。
     *  返回是否真的在淡出；槽位本就不在台上返回 false（调用方自行兜底 hide）。 */
    fadeOut(name, durSec = 0.2, delaySec = 0) {
      const slot = this.slots.get(name);
      if (!slot || !slot.el) return false;
      const dur = Math.max(0, (Number(durSec) || 0) * 1000);
      const delay = Math.max(0, (Number(delaySec) || 0) * 1000);
      /* 重复退场以后到的为准：换 token，旧定时器由 token 校验作废 */
      const token = {};
      this._cancelExit(name);
      slot._exiting = token;
      const el = slot.el;
      /* 掐掉入场动画：fill backwards 会把 opacity 钉在 from 帧（官方 SkipFade
       * 语义：退场从头接管当前值，见 utage-stage 旧注释引用的 SkipToEnd） */
      el.classList.remove('enter');
      if (slot.model) this._fadeModel(slot, 0, dur, delay);
      el.style.transition = delay > 0
        ? `opacity ${dur / 1000}s linear ${delay / 1000}s`
        : `opacity ${dur / 1000}s linear`;
      el.style.opacity = '0';
      slot._exitTimer = setTimeout(() => {
        if (slot._exiting !== token || this.slots.get(name) !== slot) return;
        slot._exiting = null;
        this._removeSlot(name);
        /* 台上人数变了：多人缩放（sizeK）与说话人明暗要重算 */
        this._relayoutAll();
      }, dur + delay);
      return true;
    }

    /** 撤销进行中的退场淡出（同名角色在淡出完成前被重新 Character）：
     *  清定时器、摘标记与 inline transition；_shown 置回 false，让 Live2D
     *  的模型 alpha（正被退场 rAF 往 0 写）由下一次 _applyLive2dLook 重新
     *  接管淡入；DOM 侧 .enter 会在 _applyState 重挂，入场动画重播。 */
    _cancelExit(name) {
      const slot = this.slots.get(name);
      if (!slot || !slot._exiting) return;
      clearTimeout(slot._exitTimer);
      slot._exitTimer = null;
      slot._exiting = null;
      slot.el.style.transition = '';
      slot._shown = false;
      /* Live2D：退场 rAF 可能已经把模型 alpha 写到 0。_applyLive2dLook 只有在
       * 「_alphaTo !== 目标」时才会重新淡入 —— 不清状态模型就一直停在 0
       * （A02003 r140 实测：退场途中被重新 Character 的角色整场不显示）。 */
      if (slot.model) {
        if (slot._fadeRaf) { cancelAnimationFrame(slot._fadeRaf); slot._fadeRaf = 0; }
        if (slot._fadeHold) { clearTimeout(slot._fadeHold); slot._fadeHold = 0; }
        slot._alphaTo = null;
      }
    }

    /** 官方先 Load 再执行换人。旧立绘等新模型或后备立绘准备完成后再退场。 */
    swapOut(other, durSec = 0.2, delaySec = 0, waitReadyOf = '') {
      const outgoing = this._pendingSwapOut.get(other) || new Set();
      this._pendingSwapOut.delete(other);
      const slot = this.slots.get(other);
      if (slot && slot._visualReady) outgoing.add(slot);
      if (!outgoing.size) return;

      let waiting = this._pendingSwapOut.get(waitReadyOf);
      for (const old of outgoing) {
        if (old.name === waitReadyOf) {
          old._swapWaiter = null;
          continue;
        }
        if (!waiting) this._pendingSwapOut.set(waitReadyOf, (waiting = new Set()));
        old._swapWaiter = { name: waitReadyOf, dur: durSec, delay: delaySec };
        waiting.add(old);
      }
      /* B-05：无静态后备的新槽还没就绪 → 挂上放宽后的让位门（模型/静态图上屏即放行）。 */
      const target = waitReadyOf ? this.slots.get(waitReadyOf) : null;
      if (target && !target._visualReady) this._armHandoffHold(target);
      if (!waitReadyOf || this.slots.get(waitReadyOf)?._visualReady) this._flushSwapOut(waitReadyOf);
    }

    /* ===== 角色材质暗角（_DarkRampMask / _MaskHeight）=====
     *
     * 官方 shader `Unlit/Utage-RenderTextureExt` 的 fragment 末尾（反汇编/复刻见
     * docs/立绘交替切换对账-黑口与渐隐-20261118.md §4）：
     *
     *   vec2 frameUV = vTextureCoord * inputSize.xy / outputFrame.zw;
     *   float yTop = (uFrame.y + frameUV.y * uFrame.w) / uScreenHeight;   // 0 = 框顶
     *   float t    = clamp(yTop - _MaskHeight, 0.0, 1.0);
     *   float t5   = t*t*t*t*t;
     *   rgb *= 1.0 - _DarkRampMask * (1.0 - t5);
     *
     * 即：**在对象自己的渲染框内**从上往下压暗，_MaskHeight 是暗带锚点、过渡是 t^5。
     * `_MaskHeight` 只是材质 float 初值（IL `InitRenderTextureImage`
     * `material.SetFloat("_MaskHeight", graphic.MaskHeight)`），DRM=0 时完全无效果。
     *
     * 网页端等价实现：黑色覆盖层 alpha = 1 - factor = DRM*(1-t^5)
     * （在暗底上 rgb*(1-a) 与官方乘法压暗数值等价）。
     * Live2D 画在共享 canvas 上，CSS 够不着模型 ⇒ 覆盖层必须挂到 host 上、
     * 按槽位矩形定位，zIndex 压在立绘层之上。
     */

    /** 生成与官方 t^5 曲线等价的纵向渐变（alpha = DRM*(1-t^5)）。 */
    _rampGradient(drm, mh) {
      const d = Math.max(0, Math.min(1, Number(drm) || 0));
      const m = Number.isFinite(Number(mh)) ? Number(mh) : 0;
      const N = 24;
      const stops = [];
      for (let i = 0; i <= N; i++) {
        const y = i / N;
        const t = Math.max(0, Math.min(1, y - m));
        const a = Math.max(0, Math.min(1, d * (1 - Math.pow(t, 5))));
        stops.push(`rgba(0,0,0,${a.toFixed(4)}) ${(y * 100).toFixed(1)}%`);
      }
      return `linear-gradient(to bottom, ${stops.join(', ')})`;
    }

    /** 设置角色的材质暗角（官方 SetShader/SetShaderFloat/RuleFade 命中角色时）。
     *  drm / mh 任一为 null 表示不改那一项。返回是否命中在场角色。
     *
     *  **暂存**：Character 命令的槽位是异步建的（paintCharas → setStage → await
     *  _ensureSlot），紧随其后的 SetShader 会在槽位出现前到达（A16009 r25→r26 实测）。
     *  官方命令是 Load 完才执行、对象一定在，所以这里按角色名暂存参数，
     *  _ensureSlot 建槽时再应用，避免「第一条 setshader 丢失」。 */
    setCharRamp(name, opts = {}) {
      const key = String(name || '');
      if (!key) return false;
      const prefs = this._rampPrefs || (this._rampPrefs = new Map());
      const cur = prefs.get(key) || { drm: 0, mh: undefined, mhExplicit: false };
      if (opts.drm != null && Number.isFinite(Number(opts.drm))) cur.drm = Number(opts.drm);
      if (opts.mh != null && Number.isFinite(Number(opts.mh))) {
        cur.mh = Number(opts.mh);
        /* mhExplicit=false = 官方 useDefaultValue==1 的「复位成角色表值」 */
        cur.mhExplicit = opts.mhExplicit === false ? false : true;
      }
      prefs.set(key, cur);
      const slot = this.slots.get(key);
      if (!slot) return false;        // 还没登场：暂存，建槽时应用
      this._applyRampPrefs(slot, cur);
      this._syncRampOverlay(slot);
      return true;
    }

    /** 把暂存的暗角参数落到槽位上。 */
    _applyRampPrefs(slot, prefs) {
      if (!slot || !prefs) return;
      slot.rampDrm = Number(prefs.drm) || 0;
      if (prefs.mh != null && Number.isFinite(Number(prefs.mh))) {
        slot.rampMaskHeight = Number(prefs.mh);
        /* useDefaultValue==1（复位）也写值，但不算「显式覆盖」：
         * 之后 _syncUtageXform 仍按角色表值刷新（两者相等，无副作用）。 */
        slot.rampMhExplicit = !!prefs.mhExplicit;
      }
    }

    /** 读角色当前暗角参数（RuleFade 的插值起点要用）。槽位没建也读暂存值。 */
    charRamp(name) {
      const key = String(name || '');
      const slot = this.slots.get(key);
      const prefs = this._rampPrefs && this._rampPrefs.get(key);
      if (!slot) {
        if (!prefs) return null;
        return { drm: Number(prefs.drm) || 0,
                 mh: Number.isFinite(Number(prefs.mh)) ? Number(prefs.mh) : 0 };
      }
      return {
        drm: Number(slot.rampDrm) || 0,
        mh: Number.isFinite(Number(slot.rampMaskHeight)) ? Number(slot.rampMaskHeight) : 0,
      };
    }

    /** 覆盖层的创建/更新/销毁 + 几何跟随槽位。DRM=0 时整体移除（官方无效果）。 */
    /** 刷新角色的暗角表现。
     *
     * **Live2D 走 PIXI 滤镜**（与官方 shader 逐像素等价）：
     *   `c.rgb *= 1 - DRM*(1-t^5)`，只乘 rgb、不动 alpha ⇒ 立绘轮廓外的透明像素
     *   保持透明，**不会出现一块可见的矩形**。这正是官方 `Unlit/Utage-RenderTextureExt`
     *   的做法（`docs/立绘雾中渐隐-录屏对账与官方真值-20261119.md` §1）。
     *
     * **静态 PNG 无 shader 管线**：退化为给图片本身挂纵向 `mask-image`
     *   （alpha 渐隐）。在暗背景上与 `rgb *= factor` 视觉等价；亮背景时略偏
     *   「透出背景」而不是「压暗」，已在文档记录为已知近似。
     *
     * 曾经的实现是给整块 RT 矩形盖黑色渐变 div —— 立绘只占框内一小部分，
     * 于是画面上出现「一大块正方形压在立绘上」，本轮废弃。
     */
    _syncRampOverlay(slot) {
      if (!slot || !slot.el) return;
      const drm = Number(slot.rampDrm) || 0;
      const mh = Number.isFinite(Number(slot.rampMaskHeight)) ? Number(slot.rampMaskHeight) : 0;

      /* ---- Live2D：PIXI 滤镜 ---- */
      if (slot.model && window.PIXI && PIXI.Filter) {
        slot._rampEl?.remove();
        slot._rampEl = null;
        this._refreshRampFilter(slot, drm, mh);
        return;
      }

      /* ---- 静态图：CPU 逐像素精确复刻（见 _applyStaticRamp 注释） ---- */
      const img = slot.img;
      if (img) {
        const blur = this._staticBlurSpec(slot);
        if (drm > 0 || blur) {
          const done = this._applyStaticRamp(slot, drm, mh, blur);
          if (done) return;
          /* 极端情况（图未解码 / canvas 被安全策略污染）：退回旧的 CSS mask 近似 */
        }
        this._clearStaticRamp(slot);
        if (drm <= 0) return;
        const grad = this._rampMaskCss(drm, mh);
        img.style.webkitMaskImage = grad;
        img.style.maskImage = grad;
        img.style.webkitMaskSize = '100% 100%';
        img.style.maskSize = '100% 100%';
        img.style.webkitMaskRepeat = 'no-repeat';
        img.style.maskRepeat = 'no-repeat';
        return;
      }

      /* ---- 剪影兜底：没有图像可裁，按整框渐变近似 ---- */
      const host = this.host || document.getElementById('stage-charas');
      if (!host || drm <= 0 || !slot.visual.classList.contains('fallback')) {
        if (slot._rampEl) { slot._rampEl.remove(); slot._rampEl = null; }
        return;
      }
      let el = slot._rampEl;
      if (!el) {
        el = document.createElement('div');
        el.className = 'chara-ramp';
        host.append(el);
        slot._rampEl = el;
      }
      el.style.background = this._rampGradient(drm, mh);
      const s = slot.el.style;
      el.style.left = s.left;
      el.style.top = s.top;
      el.style.width = s.width;
      el.style.height = s.height;
      el.style.bottom = s.bottom;
      el.style.right = s.right;
      el.style.zIndex = String((Number(s.zIndex) || 190) + 1);
    }

    /** 静态图用的 mask 渐变（alpha = 形状保留度 = 官方 factor）。 */
    _rampMaskCss(drm, mh) {
      const d = Math.max(0, Math.min(1, Number(drm) || 0));
      const m = Number.isFinite(Number(mh)) ? Number(mh) : 0;
      const N = 24;
      const stops = [];
      for (let i = 0; i <= N; i++) {
        const y = i / N;
        const t = Math.max(0, Math.min(1, y - m));
        const f = Math.max(0, Math.min(1, 1 - d * (1 - Math.pow(t, 5))));
        stops.push(`rgba(0,0,0,${f.toFixed(4)}) ${(y * 100).toFixed(1)}%`);
      }
      return `linear-gradient(to bottom, ${stops.join(', ')})`;
    }

    /** Live2D 暗角：PIXI 滤镜直译官方 shader 公式。
     *
     *  官方（Unlit/Utage-RenderTextureExt；OGAS 复刻见
     *  docs/立绘雾中渐隐-录屏对账与官方真值-20261119.md §1）：
     *    vec2 frameUV = vTextureCoord * inputSize.xy / outputFrame.zw;
     *    float yTop = (uFrame.y + frameUV.y * uFrame.w) / uScreenHeight;   // 屏幕归一化 Y
     *    float t  = clamp(yTop - _MaskHeight, 0.0, 1.0);
     *    float t5 = t*t*t*t*t;
     *    rgb *= 1.0 - _DarkRampMask * (1.0 - t5);
     *  两个关键点（7.1 实测缺一不可）：
     *   1. **yTop 是屏幕 Y**（对象渲染框在屏幕上的位置 + 屏高归一化），不是纹理 UV。
     *      旧实现直接 `vTextureCoord.y`，A16009 r28 同一处读到 0.381（屏幕位置 0.63），
     *      t 偏小 → t^5 几乎为 0 → 花饰灰度 0.00（录像参照 16.79）。
     *      PIXI 的 `outputFrame` 就是本次滤镜帧的屏幕矩形，`outputFrame.y +
     *      vTextureCoord.y*inputSize.y` 即像素的屏幕 Y（与官方 uFrame 换算式等价，
     *      不再依赖某次模型的几何缓存）。`DoubleBg`/主画布各自独立 render，
     *      每帧 uniform 由 PIXI 重填，无需缓存。
     *   2. **在预乘 alpha 上先反预乘 → 线性光乘暗 → 回 sRGB → 恢复预乘**。
     *      只在 sRGB 空间乘暗会把暗部压得过黑（r28 花饰 3.23 vs 录像 16.79）；
     *      两项同时启用后 18.46（同镜三栏对照见手册 §5）。
     *  `_MaskHeight` 保留符号（-1/-0.27 等负值），符号截断在 `yTop - mh` 之后
     *  由 clamp(t,0,1) 完成（官方公式）。
     */
    /** 静态 PNG 的暗角：CPU 逐像素精确复刻官方公式。
     *
     * **为什么不走 PIXI**：静态槽是 DOM/CSS 管线 —— `.chara` 的说话人压暗
     * （brightness/saturate/drop-shadow）、通讯染色、表达式 filter、对象视图裁切
     * （object-view-box）、槽位 transform/Tween 补间、以及 index/工坊页面的静态立绘，
     * 全部依赖 CSS 合成；把这些搬进共享 PIXI 画布要重写整条表现层，且会和 Live2D
     * 的分层呈现（_presentLayers）互相遮挡。所以这里把**同一套官方参数与颜色空间**
     * 搬进一张与 img 完全同几何的 <canvas>：像素处理一次，CSS 照旧管几何/滤镜/淡入淡出。
     *
     * 计算口径与 Live2D 滤镜 `_newRampFilter` 完全一致（任务 15 验收要看两条路径差）：
     *   yTop = 屏幕 Y / 屏高（frame = 屏幕，与 A16009 剖面实测的 Live2D 语义相同）
     *   t=clamp(yTop-MH,0,1); factor=1-DRM*(1-t^5)
     *   rgb = sRGB→线性光 × factor → sRGB（alpha 不动；直通 alpha 与预乘在此等价）
     * 返回 true = 已接管；false = 图未就绪/无法取像素（调用方退回 CSS mask 近似）。 */
    _applyStaticRamp(slot, drm, mh, blur) {
      const img = slot.img;
      if (!img || !img.complete || !img.naturalWidth) return false;
      if (slot._rampCpuFailed) return false;
      const host = this.host || document.getElementById('stage-charas');
      if (!host) return false;
      const hr = host.getBoundingClientRect();
      const ir = img.getBoundingClientRect();
      if (!(ir.width > 2 && ir.height > 2) || !(hr.height > 2)) return false;
      const W = Math.max(2, Math.round(ir.width));
      const H = Math.max(2, Math.round(ir.height));
      const screenTop = ir.top - hr.top;       // 相对舞台顶（PIXI 屏幕 Y 同一原点）
      const dispH = ir.height;
      const screenH = hr.height || host.clientHeight || 720;
      /* 源图裁切区：与 _applyFrame 的 object-view-box 完全一致（frames[bust] 百分比） */
      const stem = decodeURIComponent(String(img.src).split('/').pop() || '')
        .replace(/\.png$/i, '');
      const f = this.frames && this.frames[stem];
      const nw = img.naturalWidth, nh = img.naturalHeight;
      let crop = { x: 0, y: 0, w: nw, h: nh };
      if (f && f.bust) {
        const L = Math.max(0, Math.min(90, Number(f.bust.left) || 0));
        const R = Math.max(0, Math.min(90, Number(f.bust.right) || 0));
        const T = Math.max(0, Math.min(90, Number(f.bust.top) || 0));
        const B = Math.max(0, Math.min(90, Number(f.bust.bottom) || 0));
        crop = {
          x: (L / 100) * nw, y: (T / 100) * nh,
          w: Math.max(1, ((100 - L - R) / 100) * nw),
          h: Math.max(1, ((100 - T - B) / 100) * nh),
        };
      }
      const key = [W, H, screenTop.toFixed(2), dispH.toFixed(2), screenH.toFixed(2),
        img.src, (Number(drm) || 0).toFixed(4), (Number(mh) || 0).toFixed(4),
        crop.x.toFixed(1), crop.y.toFixed(1), crop.w.toFixed(1), crop.h.toFixed(1),
        blur?.mode, blur?.radius, blur?.iteration].join('|');
      if (slot._rampCanvasKey === key && slot._rampCanvas && slot._rampCanvas.isConnected) {
        this._placeStaticRampCanvas(slot);
        return true;
      }
      /* RuleFade/SetShader 可能一帧内多次改参数：合并成下一帧一次重绘 */
      slot._rampCanvasNext = { W, H, screenTop, dispH, screenH, crop, drm, mh, key, img, blur };
      if (slot._rampCpuPending) { this._placeStaticRampCanvas(slot); return true; }
      slot._rampCpuPending = true;
      requestAnimationFrame(() => {
        slot._rampCpuPending = false;
        if (this.slots.get(slot.name) !== slot) return;
        const next = slot._rampCanvasNext;
        slot._rampCanvasNext = null;
        if (!next || slot.img !== next.img || slot.model) return;
        try {
          if (this._buildStaticRampCanvas(slot, next)) return;
        } catch (_) { /* Leave the source image visible on renderer failure. */ }
        slot._rampCpuFailed = true;
        this._syncCharMaterial(slot);
      });
      return true;
    }

    /** 生成/刷新静态立绘的暗角 canvas（像素处理在这里做一次）。 */
    _buildStaticRampCanvas(slot, o) {
      const { W, H, screenTop, dispH, screenH, crop, drm, mh, key, img, blur } = o;
      const filtered = blur && globalThis.UtagePostFX.renderBlur(img,
        W * img.naturalWidth / crop.w, H * img.naturalHeight / crop.h, blur);
      if (blur && !filtered) return false;
      let cv = slot._rampCanvas;
      if (!cv) {
        cv = document.createElement('canvas');
        cv.className = 'chara-img chara-ramp-canvas';
        cv.setAttribute('aria-hidden', 'true');
        cv.style.pointerEvents = 'none';
        slot._rampCanvas = cv;
      }
      if (cv.width !== W) cv.width = W;
      if (cv.height !== H) cv.height = H;
      const g = cv.getContext('2d', { willReadFrequently: true });
      if (!g) return false;
      g.clearRect(0, 0, W, H);
      g.imageSmoothingEnabled = true;
      g.imageSmoothingQuality = 'high';
      const sx = filtered ? filtered.width / img.naturalWidth : 1;
      const sy = filtered ? filtered.height / img.naturalHeight : 1;
      g.drawImage(filtered || img, crop.x * sx, crop.y * sy, crop.w * sx, crop.h * sy, 0, 0, W, H);
      if (!(drm > 0)) {
        slot._rampCanvasKey = key;
        this._placeStaticRampCanvas(slot);
        return true;
      }
      const src = g.getImageData(0, 0, W, H);
      const d = src.data;
      /* sRGB 8bit → 线性光（256 档）；线性光 → sRGB 8bit（4096 档反查） */
      const LIN = this._rampLutLin || (this._rampLutLin = (() => {
        const a = new Float32Array(256);
        for (let i = 0; i < 256; i++) {
          const c = i / 255;
          a[i] = c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
        }
        return a;
      })());
      const SRGB = this._rampLutSrgb || (this._rampLutSrgb = (() => {
        const N = 4096, a = new Uint8Array(N + 1);
        for (let i = 0; i <= N; i++) {
          const c = i / N;
          const s = c <= 0.0031308 ? c * 12.92 : 1.055 * Math.pow(c, 1 / 2.4) - 0.055;
          a[i] = Math.max(0, Math.min(255, Math.round(s * 255)));
        }
        return a;
      })());
      const d0 = Number(drm) || 0;
      const m0 = Number.isFinite(Number(mh)) ? Number(mh) : 0;
      const rowLut = new Uint8Array(256);
      for (let y = 0; y < H; y++) {
        const yTop = (screenTop + ((y + 0.5) / H) * dispH) / screenH;
        const t = Math.max(0, Math.min(1, yTop - m0));
        const factor = Math.max(0, Math.min(1, 1 - d0 * (1 - Math.pow(t, 5))));
        for (let i = 0; i < 256; i++) {
          const lin = LIN[i] * factor;
          rowLut[i] = SRGB[Math.max(0, Math.min(4096, Math.round(lin * 4096)))];
        }
        let i = y * W * 4;
        for (let x = 0; x < W; x++, i += 4) {
          d[i] = rowLut[d[i]];
          d[i + 1] = rowLut[d[i + 1]];
          d[i + 2] = rowLut[d[i + 2]];
        }
      }
      g.putImageData(src, 0, 0);
      slot._rampCanvasKey = key;
      this._placeStaticRampCanvas(slot);
      return true;
    }

    /** 让暗角 canvas 与 img 完全同几何（复制 img 的 inline 布局样式，隐藏 img）。 */
    _placeStaticRampCanvas(slot) {
      const img = slot.img, cv = slot._rampCanvas;
      if (!img || !cv) return;
      if (!cv.isConnected && img.parentNode) img.parentNode.insertBefore(cv, img.nextSibling);
      const PROPS = ['position', 'left', 'top', 'right', 'bottom', 'width', 'height',
        'maxWidth', 'maxHeight', 'objectFit', 'objectPosition', 'transform',
        'transformOrigin', 'margin', 'zIndex', 'display'];
      const dst = cv.style, src = img.style;
      for (const p of PROPS) {
        const v = src[p] || (p === 'display' ? 'block' : '');
        if (v) dst[p] = v;
        else dst.removeProperty(p);
      }
      dst.pointerEvents = 'none';
      dst.visibility = '';
      img.style.visibility = 'hidden';
    }

    /** 摘掉静态暗角 canvas，恢复原 img。 */
    _clearStaticRamp(slot) {
      if (!slot) return;
      if (slot._rampCanvas) {
        try { slot._rampCanvas.remove(); } catch (_) {}
        slot._rampCanvas = null;
      }
      slot._rampCanvasKey = '';
      slot._rampCanvasNext = null;
      if (slot.img) slot.img.style.visibility = '';
    }
    _newRampFilter() {
      if (!window.PIXI || !PIXI.Filter) return null;
      const frag = `
          precision mediump float;
          varying vec2 vTextureCoord;
          uniform sampler2D uSampler;
          /* 顶点 shader（PIXI 滤镜默认顶点）以 highp 声明这两个全局 uniform：
           * fragment 里必须同为 highp，否则 Chrome link 报
           * "Precisions of uniform 'inputSize' differ between VERTEX and FRAGMENT"
           * → PixiJS Error: Could not initialize shader.（2026-11-19 实测踩到） */
          uniform highp vec4 inputSize;
          uniform highp vec4 outputFrame;
          uniform vec4 inputClamp;
          uniform float uDrm;
          uniform float uMaskH;
          uniform float uScreenH;
          uniform float uBlurMode;
          uniform float uRadius;
          uniform float uKawase;
          uniform float uIteration;
          uniform vec2 uBlurScale;
          uniform float uHue;
          uniform float uContrast;
          uniform float uBrightness;
          uniform float uSaturation;
          uniform vec4 uColor;
          vec3 srgbToLinear(vec3 c) {
            vec3 lo = c / 12.92;
            vec3 hi = pow((c + 0.055) / 1.055, vec3(2.4));
            return mix(lo, hi, step(vec3(0.04045), c));
          }
          vec3 linearToSrgb(vec3 c) {
            vec3 lo = c * 12.92;
            vec3 hi = 1.055 * pow(max(c, vec3(0.0)), vec3(1.0 / 2.4)) - 0.055;
            return mix(lo, hi, step(vec3(0.0031308), c));
          }
          vec4 sampleLinear(vec2 uv) {
            vec4 c = texture2D(uSampler, clamp(uv, inputClamp.xy, inputClamp.zw));
            return vec4(c.a > 0.0001 ? srgbToLinear(clamp(c.rgb / c.a, 0.0, 1.0)) : vec3(0.0), c.a);
          }
          void main() {
            vec2 uv = vTextureCoord;
            vec2 delta = uBlurScale / inputSize.xy;
            vec4 c;
            if (uBlurMode == 1.0 && uRadius > 0.0) {
              vec4 sum = vec4(0.0);
              vec4 weights = vec4(0.00001);
              vec2 v = vec2(0.0, uRadius);
              float radius = 1.0;
              for (int i = 0; i < 128; i++) {
                if (float(i) >= uIteration) break;
                radius += 1.0 / radius;
                v = vec2(dot(vec2(-0.737369001, 0.675490201), v),
                         dot(vec2(-0.675490201, -0.737369001), v));
                vec4 tap = sampleLinear(uv + delta * (radius - 1.0) * v);
                sum += tap * tap;
                weights += tap;
              }
              c = sum / weights;
            } else if (uBlurMode == 2.0) {
              vec2 d = (0.5 + uKawase) * delta;
              c = 0.25 * (sampleLinear(uv + d) + sampleLinear(uv - d)
                + sampleLinear(uv + vec2(d.x, -d.y)) + sampleLinear(uv + vec2(-d.x, d.y)));
            } else {
              c = sampleLinear(uv);
            }
            vec3 lin = c.rgb * srgbToLinear(uColor.rgb);
            if (uHue > 0.0) {
              float angle = radians(uHue);
              float co = cos(angle);
              vec3 axis = vec3(0.577350269);
              lin = lin * co + cross(axis, lin) * sin(angle) + axis * dot(axis, lin) * (1.0 - co);
            }
            lin = (lin - 0.5) * uContrast + 0.5 + uBrightness;
            lin = mix(vec3(dot(lin, vec3(0.299, 0.587, 0.114))), lin, uSaturation);
            /* 屏幕 Y：outputFrame 是本次滤镜帧的屏幕矩形（x,y,w,h） */
            float screenY = outputFrame.y + vTextureCoord.y * inputSize.y;
            float yTop = screenY / uScreenH;
            float t = clamp(yTop - uMaskH, 0.0, 1.0);
            float t5 = t * t * t * t * t;
            float factor = clamp(1.0 - uDrm * (1.0 - t5), 0.0, 1.0);
            float a = c.a * uColor.a;
            gl_FragColor = vec4(linearToSrgb(clamp(lin * factor, 0.0, 1.0)) * a, a);
          }`;
      return new PIXI.Filter(null, frag, {
        uDrm: 1, uMaskH: 0, uScreenH: 720,
        uBlurMode: 0, uRadius: 0, uKawase: 0, uIteration: 16, uBlurScale: new Float32Array(2),
        uHue: 0, uContrast: 1, uBrightness: 0, uSaturation: 1, uColor: new Float32Array(MATERIAL_WHITE),
      });
    }

    _refreshRampFilter(slot, drm, mh) {
      if (!slot || !slot.model) return;
      if (!window.PIXI || !PIXI.Filter) return;
      const props = { ...MATERIAL_DEFAULTS, ...this._charMaterials.get(slot.name) };
      const color = props._Color || MATERIAL_WHITE;
      const active = drm > 0 || color.some((v) => v !== 1)
        || Object.keys(MATERIAL_DEFAULTS).some((prop) => MATERIAL_DEFAULTS[prop] !== props[prop]);
      if (!active) {
        if (slot._materialFx) {
          slot._rampFx = slot._materialFx = null;
          slot.model.filters = this._composeFilters(slot);
        }
        return;
      }
      const f = slot._materialFx || (slot._materialFx = this._newRampFilter());
      slot._rampFx = drm > 0 ? f : null;
      const u = f.uniforms;
      u.uDrm = drm;
      /* 有符号：负值 = 暗带锚点上移出框（clamp 在 shader 里 yTop-mh 之后） */
      u.uMaskH = Number.isFinite(Number(mh)) ? Number(mh) : 0;
      u.uBlurMode = props._BlurMode;
      u.uRadius = props._Radius;
      u.uKawase = props._KawaseBlurRadius;
      u.uIteration = Math.max(1, Math.min(128, props._Iteration));
      u.uHue = props._Hue;
      u.uContrast = props._Contrast;
      u.uBrightness = props._Brightness;
      u.uSaturation = props._Saturation;
      u.uColor.set(color);
      this._syncRampScreenH(slot);
      slot.model.filters = this._composeFilters(slot);
    }

    /** 暗角滤镜用的屏高（CSS/逻辑像素，与 outputFrame 同一坐标系）。 */
    _syncRampScreenH(slot) {
      const f = slot && slot._materialFx;
      const app = this.app;
      if (!f || !app) return;
      const h = (app.renderer && app.renderer.screen && app.renderer.screen.height)
        || (app.view && app.view.height) || 720;
      const w = app.renderer?.screen?.width || app.view?.width || 1280;
      const u = f.uniforms;
      u.uScreenH = h;
      u.uBlurScale[0] = w / 2000;
      u.uBlurScale[1] = h / 1000;
      const radius = u.uBlurMode === 1 ? u.uRadius * Math.sqrt(2 * u.uIteration)
        : u.uBlurMode === 2 ? u.uKawase + 0.5 : 0;
      f.padding = radius > 0 ? Math.ceil(radius * Math.max(...u.uBlurScale)) + 1 : 0;
    }

    /** 摘掉暗角。 */
    _dropRampMask(slot) {
      if (!slot) return;
      if (slot._materialFx) {
        slot._rampFx = slot._materialFx = null;
        if (slot.model) slot.model.filters = this._composeFilters(slot);
      }
      slot._rampCanvas = null;
      this._clearStaticRamp(slot);
    }

    /* ===== 命名背景/贴图对象的材质暗角（SetShader 目标 = 背景或 CG 对象）=====
     *
     * 官方 `AdvCommandSetShader.OnStart` 先 `FindObject(targetName)`，再对该对象
     * 的 `Graphic.material` 写 uniform（IL 见手册 §5/§7.1）。语料里暗角族目标
     * 2,947 个是**背景/贴图对象名**（`BG_*` 1,737、`CG_*`、白/黑…），1,423 个是
     * 角色名。旧实现 `_applyCharRamp` 只认角色，其余全部写 `#stage`
     * （`--dark-ramp` 常驻、全屏叠黑纱），影响所有层且永不清除。
     *
     * 本文件不改 utage-stage.js（写作用域只到该文件的 expression 命令块），
     * 因此这里在 `init()` 时给 `UtageStage.prototype._applyCharRamp` 加一层
     * 「命名背景分支」：先让原实现处理角色，落空后再按 `_bgRecByName` 找到
     * 该背景层实例，把 `_DarkRampMask/_MaskHeight` 记在**该实例**上。
     *
     * 任务 15：暗角从 DOM 覆盖层迁到 **PIXI 背景滤镜**（与角色同一个
     * `_newRampFilter` shader：有符号 MaskHeight、屏幕 Y、预乘→线性光→sRGB→预乘）。
     * 背景一旦进入 PIXI 后处理链（模糊/颜色/合成），DOM 覆盖层就够不着、会漏乘；
     * 画进 PIXI 容器后，后续滤镜天然作用于同一张图。
     * 实现：轻量 PIXI Background Layer（`.bg-pixi-layer`，插在 #stage-charas 前），
     * 把当前各背景层画成按官方 Order 排序的 Container/Sprite，目标层挂 ramp 滤镜；
     * DOM 背景层只保留几何（visibility 隐藏）。
     * 不支持/迁移窗口内退回 DOM 覆盖层（mode='dom'，探针与报告可见）：
     *   · 背景正在 crossfade（ov 未 commit）—— 等 commit 后自动迁入 PIXI；
     *   · 层上有额外 CSS filter（SetShaderColor 的 --tint 等）；
     *   · 背景是 CSS 渐变/sceneCss（无法作为 PIXI 纹理）；
     *   · PIXI 不可用。
     * 显式全图目标（All/AllBgLayers 等）与查不到的对象仍走旧的全屏路径（不接管）。 */
    _installBgRampPatch() {
      /* utage-stage.js 的 `class UtageStage` 是经典脚本的**全局词法声明**，不是
       * globalThis 属性 —— 只能按裸名取（直接 globalThis.UtageStage 恒 undefined）。 */
      let S = null;
      try { S = (typeof UtageStage !== 'undefined') ? UtageStage : null; } catch (_) { S = null; }
      const proto = S && S.prototype;
      if (!proto || proto.__bgRampPatched) return;
      if (typeof proto._applyCharRamp !== 'function') return;
      const P = this;
      const origApply = proto._applyCharRamp;
      proto._applyCharRamp = function (target, prop, value, useDefault) {
        let handled = false;
        try { handled = origApply.call(this, target, prop, value, useDefault); } catch (_) { handled = false; }
        if (handled) return true;
        return P._applyNamedBgRamp(this, target, prop, value, useDefault);
      };
      /* 背景层换图 = 官方对象销毁：该实例上的材质暗角复位。
       * 但**同名目标的重绘**不是换对象（M11029 r10 Bg(fade=2) 的转场在
       * r11/r12 SetShader 之后才提交，会再调一次 paintBg 同一张图）—— 只要
       * 新图名 == 暗角记录的目标名就保留，否则旧材质随对象销毁。 */
      if (typeof proto.paintBg === 'function') {
        const origPaint = proto.paintBg;
        proto.paintBg = function (name, layer) {
          const key = layer || 'BgDefault';
          try {
            for (const rec of (this.bgLayers && this.bgLayers.values()) || []) {
              if (!rec || rec.layer !== key || !rec.el) continue;
              P._clearBgRamp(rec.el, name);
            }
          } catch (_) {}
          return origPaint.call(this, name, layer);
        };
      }
      proto.__bgRampPatched = true;
    }

    /** 命名背景目标的暗角分支。返回 true = 已按该实例处理（不再落 #stage）。
     *  ⚠️ 只接管暗角族（`_DarkRampMask` / `_MaskHeight`）。背景目标上的其它
     *  shader uniform（`_BlurMode`/`_Radius`/`_KawaseBlurRadius`/`_Brightness`/
     *  `_Saturation`/`_Contrast`/`_Color`）是**材质后处理**，必须交还
     *  `utage-stage._applyShaderValue` 的 filter 合成路径；否则会被这里当成
     *  drm 吞掉——A16009 r89/r90 的 `_BlurMode=1 + _Radius=3`（背景雨窗模糊）
     *  就是这样消失的（第四轮回归，见 probe_bg_blur.js）。 */
    _applyNamedBgRamp(stage, target, prop, value, useDefault) {
      if (!/DarkRamp|MaskHeight/i.test(String(prop || ''))) return false;
      const name = String(target == null ? '' : target).trim();
      if (!name || !stage) return false;
      /* 显式全图目标：官方对「所有背景层/全屏」的语义，保留旧的全屏路径 */
      if (/^(all|allbglayers|allobjects|alllayers|allgraphics|screen|stage)$/i.test(name)) return false;
      const rec = (typeof stage._bgRecByName === 'function') ? stage._bgRecByName(name) : null;
      const el = rec && rec.el;
      if (!el) return false;         // 对象不在场：官方 FindObject 落空，交给调用方旧行为
      const cur = this._bgRamp.get(el) || {
        drm: 0, mh: 0, ov: null, target: name, mode: 'dom',
      };
      cur.target = name;
      cur.stage = stage;
      const ud = parseInt(useDefault, 10);
      if (ud === 1) {
        /* 贴图对象没有 Character 表 MaskHeight；材质初值就是 0 —— 复位到 0 */
        cur.mh = 0;
      } else if (ud > 1) {
        /* 官方 >1：什么都不写 */
      } else if (/MaskHeight/i.test(prop)) {
        const v = parseFloat(value);
        if (Number.isFinite(v)) cur.mh = Math.max(-1, Math.min(1, v));
      } else {
        const v = parseFloat(value);
        if (Number.isFinite(v)) cur.drm = Math.max(0, Math.min(1, v));
      }
      this._bgRamp.set(el, cur);
      this._bgStage = stage;
      this._syncBgRamp(el);
      return true;
    }

    /** 与官方 t^5 曲线等价的纵向黑色覆盖层（alpha = DRM·(1-t^5)）——旧 DOM 路径，
     *  仅在 PIXI 迁移不可用的窗口里兜底使用。 */
    _bgRampGradient(drm, mh) {
      const d = Math.max(0, Math.min(1, Number(drm) || 0));
      const m = Number.isFinite(Number(mh)) ? Number(mh) : 0;
      const N = 32;
      const stops = [];
      for (let i = 0; i <= N; i++) {
        const y = i / N;
        const t = Math.max(0, Math.min(1, y - m));
        const a = Math.max(0, Math.min(1, d * (1 - Math.pow(t, 5))));
        stops.push(`rgba(0,0,0,${a.toFixed(4)}) ${(y * 100).toFixed(1)}%`);
      }
      return `linear-gradient(to bottom, ${stops.join(', ')})`;
    }

    /** 更新该背景实例的暗角（PIXI 可用时由 tick 迁移；这里先准备/更新 DOM 兜底）。 */
    _syncBgRamp(el) {
      const rec = el && this._bgRamp.get(el);
      if (!el || !rec) return;
      if (!(rec.drm > 0)) {
        this._bgRampDomClear(rec);
        rec.mode = 'off';
        this._bgPixiFrame();
        return;
      }
      /* 先保证 DOM 兜底存在（PIXI 迁移完成时会被摘掉）；迁移判定在 _bgPixiFrame */
      this._bgRampDomSync(el, rec);
      this._startBgPixiLoop();
    }

    _bgRampDomSync(el, rec) {
      let ov = rec.ov;
      if (!ov || !ov.isConnected) {
        ov = document.createElement('div');
        ov.className = 'bg-ramp';
        ov.setAttribute('aria-hidden', 'true');
        ov.style.cssText = 'position:absolute;inset:0;pointer-events:none;z-index:1;';
        el.append(ov);
        rec.ov = ov;
      }
      ov.style.background = this._bgRampGradient(rec.drm, rec.mh);
      rec.mode = rec.mode === 'pixi' ? 'pixi' : 'dom';
    }

    _bgRampDomClear(rec) {
      if (rec && rec.ov) { try { rec.ov.remove(); } catch (_) {} rec.ov = null; }
    }

    /* ---------- 命名背景暗角的 PIXI 层 ---------- */

    _bgPixiEnsure() {
      if (this._bgApp) {
        /* 换本时 utage-stage 可能整体清空 #stage-world（层被摘掉）：重新挂回并保持 canvas */
        const world0 = (globalThis.UTAGE && UTAGE.world && UTAGE.world())
          || document.getElementById('stage-world');
        if (world0 && this._bgLayerEl && !this._bgLayerEl.isConnected) {
          const ch0 = document.getElementById('stage-charas');
          if (ch0 && ch0.parentNode === world0) world0.insertBefore(this._bgLayerEl, ch0);
          else world0.appendChild(this._bgLayerEl);
          try { this._bgLayerEl.appendChild(this._bgApp.view); } catch (_) {}
        }
        return this._bgApp;
      }
      if (!window.PIXI || !PIXI.Application) return null;
      const world = (globalThis.UTAGE && UTAGE.world && UTAGE.world())
        || document.getElementById('stage-world');
      if (!world) return null;
      const layer = document.createElement('div');
      layer.className = 'bg-pixi-layer';
      layer.style.cssText = 'position:absolute;inset:0;z-index:1;pointer-events:none;';
      const ch = document.getElementById('stage-charas');
      if (ch && ch.parentNode === world) world.insertBefore(layer, ch);
      else world.appendChild(layer);
      let app = null;
      try {
        app = new PIXI.Application({
          backgroundAlpha: 0, antialias: true, autoDensity: true,
          resolution: Math.min(2, window.devicePixelRatio || 1),
          resizeTo: world,
        });
      } catch (_) { return null; }
      layer.appendChild(app.view);
      app.stage.sortableChildren = true;
      this._bgApp = app;
      this._bgLayerEl = layer;
      this._bgSprites = new Map();        // layerName → { root, main, maskGfx, specKey, rampFx }
      this._bgPixiHidden = new Map();     // el → 原 inline visibility
      this._bgTexCache = new Map();       // url → PIXI.Texture
      /* 建 app 时若页面已经缩放/换过屏，resolution 用当前 DPR 校正一次 */
      this._syncDpr();
      return app;
    }

    _startBgPixiLoop() {
      if (this._bgPixiRaf) return;
      const step = () => {
        this._bgPixiRaf = 0;
        const recs = this._bgRamp;
        const active = recs && [...recs.values()].some((r) => r && r.drm > 0);
        if (!active) {
          try { this._bgPixiRestore(this._bgStage); } catch (_) {}
          return;                                    // 无暗角：停 rAF，零常驻开销
        }
        try { this._bgPixiFrame(); } catch (_) {}
        this._bgPixiRaf = requestAnimationFrame(step);
      };
      this._bgPixiRaf = requestAnimationFrame(step);
    }

    /** 背景层能否原样画进 PIXI（图片/纯色 + 无额外 CSS filter + 无进行中的 crossfade）。 */
    _bgPixiClassify(el) {
      if (!el || !el.isConnected) return null;
      const cs = getComputedStyle(el);
      if (cs.filter && cs.filter !== 'none') return null;
      const bi = String(cs.backgroundImage || '');
      if (bi && bi !== 'none') {
        const m = /url\(["']?([^"')]+)["']?\)/.exec(bi);
        if (!m) return null;                         // 渐变/multiple 背景
        return { kind: 'image', url: m[1],
          size: String(cs.backgroundSize || 'cover'),
          pos: String(cs.backgroundPosition || '50% 50%') };
      }
      const cm = /rgba?\(([^)]+)\)/.exec(String(cs.backgroundColor || ''));
      if (cm) {
        const p = cm[1].split(',').map((v) => parseFloat(v));
        const a = p.length > 3 ? p[3] : 1;
        if (a > 0.02 && p.length >= 3) {
          return { kind: 'solid', color: [p[0], p[1], p[2], Math.min(1, a)] };
        }
      }
      return null;
    }

    _bgTexFor(url) {
      if (!this._bgTexCache) this._bgTexCache = new Map();
      let t = this._bgTexCache.get(url);
      if (!t) {
        try { t = PIXI.Texture.from(url); } catch (_) { return null; }
        this._bgTexCache.set(url, t);
      }
      return t;
    }

    /** background-size/position → 元素矩形对应的源图 UV 裁切（cover/contain/px/百分比）。 */
    _bgImageCrop(spec, W, H, nw, nh) {
      if (!(nw > 0 && nh > 0 && W > 0 && H > 0)) return null;
      let sw = W, sh = H;                            // CSS background-size 后的绘制尺寸
      const size = String(spec.size || 'cover').toLowerCase();
      if (size === 'cover' || size === 'contain') {
        const s = size === 'cover' ? Math.max(W / nw, H / nh) : Math.min(W / nw, H / nh);
        sw = nw * s; sh = nh * s;
      } else {
        const parts = size.split(' ');
        const px = (v, base) => {
          v = String(v || '').trim();
          if (/^[\d.]+px$/.test(v)) return parseFloat(v);
          if (/%$/.test(v)) return (parseFloat(v) / 100) * base;
          if (v === 'auto' || !v) return NaN;
          return NaN;
        };
        const a = px(parts[0], W), b = px(parts[1] || 'auto', H);
        if (!Number.isFinite(a) && !Number.isFinite(b)) return null;   // auto/auto：不猜
        if (Number.isFinite(a)) sw = a;
        else sw = nw * ((Number.isFinite(b) ? b : H) / nh);
        if (Number.isFinite(b)) sh = b;
        else sh = nh * (sw / nw);
      }
      if (!(sw > 0 && sh > 0)) return null;
      const parts = String(spec.pos || '50% 50%').split(/\s+/);
      const off = (v, free) => {
        v = String(v || '').trim();
        if (v === 'left' || v === 'top') return 0;
        if (v === 'right' || v === 'bottom') return free;
        if (v === 'center') return free / 2;
        if (/%$/.test(v)) return (parseFloat(v) / 100) * free;
        if (/px$/.test(v)) return parseFloat(v);
        return free / 2;
      };
      const ox = off(parts[0], W - sw);
      const oy = off(parts[1] || 'center', H - sh);
      /* 元素矩形 (0,0,W,H) 上可见的源图范围 */
      const sx = -ox / sw * nw;
      const sy = -oy / sh * nh;
      const cw = Math.min(nw, W / sw * nw);
      const ch = Math.min(nh, H / sh * nh);
      const cx = Math.max(0, Math.min(nw - cw, sx));
      const cy = Math.max(0, Math.min(nh - ch, sy));
      return { x: cx, y: cy, w: cw, h: ch };
    }

    /** 用 clip-path: inset(...) 复刻到 PIXI 遮罩（背景层分屏/遮罩转场用）。 */
    _bgApplyClipMask(st, el, W, H, ox, oy) {
      const cp = String((el.style && el.style.clipPath) || '');
      const m = /inset\(([^)]+)\)/.exec(cp);
      let rect = null;
      if (m) {
        const vals = m[1].trim().split(/\s+/);
        const toPx = (v, base) => {
          v = String(v).trim();
          if (/%$/.test(v)) return (parseFloat(v) / 100) * base;
          if (/px$/.test(v)) return parseFloat(v);
          return 0;
        };
        const top = toPx(vals[0], H);
        const right = toPx(vals[1] != null ? vals[1] : vals[0], W);
        const bottom = toPx(vals[2] != null ? vals[2] : vals[0], H);
        const left = toPx(vals[3] != null ? vals[3] : (vals[1] != null ? vals[1] : vals[0]), W);
        rect = { x: left, y: top, w: Math.max(1, W - left - right), h: Math.max(1, H - top - bottom) };
      }
      if (!rect) {
        if (st.maskGfx) { try { st.maskGfx.destroy(); } catch (_) {} st.maskGfx = null; }
        st.root.mask = null;
        return;
      }
      let g = st.maskGfx;
      if (!g || g.destroyed) {
        g = new PIXI.Graphics();
        this._bgApp.stage.addChild(g);
        st.maskGfx = g;
      }
      g.clear();
      g.beginFill(0xffffff);
      g.drawRect(ox + rect.x, oy + rect.y, rect.w, rect.h);
      g.endFill();
      st.root.mask = g;
    }

    /** 每帧：背景层→PIXI Sprites + 目标层 ramp 滤镜；不可迁移时保持 DOM 兜底。 */
    _bgPixiFrame() {
      const recs = this._bgRamp;
      const hasRamp = recs && [...recs.values()].some((r) => r && r.drm > 0);
      const stage = this._bgStage;
      if (!hasRamp) {
        if (stage) this._bgPixiRestore(stage);
        return false;
      }
      const app = this._bgPixiEnsure();
      if (!app || !stage || !stage.bgLayers) return false;
      /* crossfade/退场背景期间不迁移（等 commit 后的 paintBg 再迁；视觉沿用 DOM 兜底） */
      if ((stage._bgTransitions && stage._bgTransitions.size)
        || (stage._retiringBackgrounds && stage._retiringBackgrounds.size)) {
        return false;
      }
      const world = (globalThis.UTAGE && UTAGE.world && UTAGE.world())
        || document.getElementById('stage-world');
      if (!world) return false;
      const wr = world.getBoundingClientRect();
      const cur = new Set();
      const plans = [];
      for (const [layer, lrec] of stage.bgLayers) {
        if (!lrec || !lrec.el || !lrec.el.isConnected || !lrec.name) continue;
        const el = lrec.el;
        const spec = this._bgPixiClassify(el);
        if (!spec) { this._bgPixiRestore(stage); return false; }
        if (spec.kind === 'image') {
          const tex = this._bgTexFor(spec.url);
          const bt = tex && tex.baseTexture;
          if (!bt || !bt.valid) { this._bgPixiRestore(stage); return false; }
        }
        plans.push({ layer, lrec, el, spec });
      }
      if (!plans.length) { this._bgPixiRestore(stage); return false; }
      const appW = app.renderer.screen.width, appH = app.renderer.screen.height;
      for (const { layer, lrec, el, spec } of plans) {
        cur.add(layer);
        const r = el.getBoundingClientRect();
        const ox = r.left - wr.left, oy = r.top - wr.top;
        const W = Math.max(1, r.width), H = Math.max(1, r.height);
        let st = this._bgSprites.get(layer);
        if (!st) {
          const root = new PIXI.Container();
          const main = new PIXI.Sprite(PIXI.Texture.WHITE);
          root.addChild(main);
          app.stage.addChild(root);
          st = { root, main, maskGfx: null, specKey: '', rampFx: null };
          this._bgSprites.set(layer, st);
        }
        const specKey = spec.kind === 'image'
          ? `img|${spec.url}|${spec.size}|${spec.pos}|${Math.round(W)}x${Math.round(H)}`
          : `solid|${(spec.color || []).join(',')}|${Math.round(W)}x${Math.round(H)}`;
        if (st.specKey !== specKey) {
          st.specKey = specKey;
          if (spec.kind === 'image') {
            const tex = this._bgTexFor(spec.url);
            const bt = tex.baseTexture;
            const crop = this._bgImageCrop(spec, W, H, bt.width, bt.height);
            if (crop) {
              st.main.texture = new PIXI.Texture(bt, new PIXI.Rectangle(
                crop.x, crop.y, crop.w, crop.h));
            } else {
              st.main.texture = tex;
            }
            st.main.tint = 0xffffff;
            st.main.alpha = 1;
          } else {
            st.main.texture = PIXI.Texture.WHITE;
            const c = spec.color;
            st.main.tint = ((Math.round(c[0]) << 16) | (Math.round(c[1]) << 8)
              | Math.round(c[2]));
            st.main.alpha = c[3];
          }
        }
        /* 几何/层级/透明度每帧跟随（背景层有 crossfade/淡入淡出/CSS 过渡） */
        st.root.zIndex = Number(lrec.order) || 5;
        st.root.visible = true;
        st.main.x = ox; st.main.y = oy;
        st.main.width = W; st.main.height = H;
        const op = parseFloat(getComputedStyle(el).opacity);
        st.main.alpha = (spec.kind === 'solid' ? (spec.color[3] || 1) : 1)
          * (Number.isFinite(op) ? op : 1);
        this._bgApplyClipMask(st, el, W, H, ox, oy);
        /* 目标实例的材质暗角：与角色同一份 PIXI 滤镜（有符号 MH、屏幕 Y、线性光） */
        const ramp = this._bgRamp.get(el);
        if (ramp && ramp.drm > 0) {
          let f = st.rampFx;
          if (!f) { f = this._newRampFilter(); st.rampFx = f; }
          if (f) {
            f.uniforms.uDrm = Math.max(0, Math.min(1, Number(ramp.drm) || 0));
            f.uniforms.uMaskH = Number.isFinite(Number(ramp.mh)) ? Number(ramp.mh) : 0;
            f.uniforms.uScreenH = appH;
            st.root.filters = [f];
            st.root.filterArea = new PIXI.Rectangle(0, 0, appW, appH);
            st.root.__rampFilter = f;
            ramp.mode = 'pixi';
            this._bgRampDomClear(ramp);
          }
        } else if (st.root.filters) {
          st.root.filters = null;
          st.root.__rampFilter = null;
        }
        /* DOM 背景层只保留几何（供 _bgRecByName/探针读取），像素由 PIXI 画 */
        if (!this._bgPixiHidden.has(el)) {
          this._bgPixiHidden.set(el, el.style.visibility);
          el.style.visibility = 'hidden';
        }
      }
      /* 已移除的背景层 → 销毁 sprite */
      for (const [layer, st] of [...this._bgSprites]) {
        if (cur.has(layer)) continue;
        this._bgPixiDropSprite(st);
        this._bgSprites.delete(layer);
      }
      this._bgPixiActive = true;
      return true;
    }

    _bgPixiDropSprite(st) {
      if (!st) return;
      try { if (st.maskGfx) st.maskGfx.destroy(); } catch (_) {}
      try { if (st.root && st.root.parent) st.root.parent.removeChild(st.root); } catch (_) {}
      try { if (st.root) st.root.destroy({ children: true }); } catch (_) {}
    }

    /** 退出 PIXI 背景层：销毁 sprites、恢复 DOM 背景可见性。 */
    _bgPixiRestore(stage) {
      if (this._bgSprites) {
        for (const st of this._bgSprites.values()) this._bgPixiDropSprite(st);
        this._bgSprites.clear();
      }
      if (this._bgPixiHidden) {
        for (const [el, v] of this._bgPixiHidden) {
          try { el.style.visibility = v || ''; } catch (_) {}
        }
        this._bgPixiHidden.clear();
      }
      this._bgPixiActive = false;
      /* 恢复 DOM 兜底（若目标仍有 drm>0，下一帧可重试迁移） */
      if (this._bgRamp) {
        for (const [el, rec] of this._bgRamp) {
          if (rec && rec.drm > 0) { rec.mode = 'dom'; this._bgRampDomSync(el, rec); }
          else if (rec) { rec.mode = 'off'; this._bgRampDomClear(rec); }
        }
      }
    }

    _clearBgRamp(el, keepName = null) {
      const rec = el && this._bgRamp.get(el);
      if (!rec) return;
      /* keepName 命中 = 同一对象的重绘（转场收尾），材质保留 */
      if (keepName != null && rec.target === keepName) return;
      this._bgRampDomClear(rec);
      this._bgRamp.delete(el);
      if (!this._bgRamp.size) this._bgPixiRestore(this._bgStage);
    }

    _clearAllBgRamps() {
      for (const [el] of this._bgRamp) {
        const rec = this._bgRamp.get(el);
        if (rec) this._bgRampDomClear(rec);
      }
      this._bgRamp.clear();
      this._bgPixiRestore(this._bgStage);
      this._bgStage = null;
    }

    /** 某名字的视觉挂载完成 → 放行所有等它的换人淡出（swapOut 的正面路径）。
     *  B-05：无静态后备的新槽若被 `_handoffHold` 拦住（4s 只画出剪影、模型还在加载），
     *  旧人继续留在台上 —— 只有模型/静态图真上屏（_releaseHandoff）或放宽后的期限到了
     *  才放行（_armHandoffHold 的定时器）。目标槽已被移除（换本/重名）时不拦，保持
     *  原有清理语义（否则旧人会永远卡在 _swapWaiter 上）。 */
    _flushSwapOut(name) {
      const list = this._pendingSwapOut.get(name);
      if (!list) return;
      const targetSlot = this.slots.get(name);
      if (targetSlot && targetSlot._handoffHold) return;
      this._pendingSwapOut.delete(name);
      for (const slot of list) {
        const wait = slot._swapWaiter;
        if (this.slots.get(slot.name) !== slot || wait?.name !== name) continue;
        slot._swapWaiter = null;
        this.fadeOut(slot.name, wait.dur, wait.delay);
      }
    }

    /** 同名被重新点名：这个角色要留在台上，取消所有以它为对象的挂起换人淡出。 */
    _cancelSwapOutFor(slot) {
      const wait = slot._swapWaiter;
      if (!wait) return;
      slot._swapWaiter = null;
      const list = this._pendingSwapOut.get(wait.name);
      list?.delete(slot);
      if (list?.size === 0) this._pendingSwapOut.delete(wait.name);
    }

    /** 视觉挂载完成（Live2D 模型或静态图或兜底剪影）：标记 + 放行挂起的换人淡出。
     *  冷加载时被挂起的 PlayCharAnim 动作也在这里重放（模型就绪 → 真正启动；
     *  静态/后备图 → 记 miss，不伪造动作）。 */
    _markVisualReady(slot) {
      /* 迟到完成（槽位已被清理/被同名新实例取代）：不许放行别人的换人淡出 */
      if (this.slots.get(slot.name) !== slot || slot._visualReady) return;
      clearTimeout(slot._visualTimer);
      slot._visualAt = performance.now();
      slot._visualReady = true;
      slot._resolveVisual();
      /* B-05 可观测：本次「视觉就绪」实际靠什么上屏 ——
       *   model = Live2D 模型；static = 静态图/texture/avatar；none = 只有剪影占位。
       * 绝不让旧人在空白的槽位上退场：没有模型/静态图时先把占位画出来（下面的
       * _flushSwapOut 还会对无静态后备的槽位加 _handoffHold）。 */
      /* B-10：fallbackAvatar 上屏的时刻可能早于/晚于本次「视觉就绪」标记，
       * 这里保留后备头像标记，不要被统一归一成 static。 */
      slot._visualFallback = slot.soundOnly ? 'sound-only' : slot.model ? 'model'
        : (slot._fallbackAvatarUsed ? 'fallbackAvatar'
          : (slot.staticImg || slot.img ? 'static' : 'none'));
      if (slot._visualFallback === 'none' && slot.visual
          && !slot.visual.classList.contains('fallback')) {
        this._paintFallback(slot);
      }
      if (!slot.model && !slot._exiting) slot.el.classList.add('enter');
      if (!slot._loadingPrimary) this._flushPendingMotion(slot);
      this._flushSwapOut(slot.name);
    }

    /** B-05：无静态后备的槽位被旧人等待时，先允许 4s 占位上屏，但**不放行旧人退场**
     *  —— 模型/静态图真上屏时由 _releaseHandoff 立即放行；否则等放宽后的上限
     *  （默认 14s，`handoffWaitNoStaticMs`）到点，用已画好的占位交接。
     *  有 staticPng 的角色不走这里（4s 后静态图可上屏，维持原语义）。 */
    _armHandoffHold(slot) {
      if (!slot || slot._handoffHold) return false;
      const t = slot.target || {};
      if (t.staticPng) return false;           // 有静态后备：4s 语义不变
      if (slot._realVisual) return false;      // 真视觉已上屏：无需再等
      const cap = Math.max(0, Number(this.handoffWaitNoStaticMs) || 14000);
      slot._handoffHold = true;
      slot._handoffWaitS = +(cap / 1000).toFixed(3);
      slot._handoffWaitedS = 0;
      const elapsed = Math.max(0, performance.now() - (slot._mountedAt || performance.now()));
      slot._handoffTimer = setTimeout(() => {
        slot._handoffTimer = 0;
        if (this.slots.get(slot.name) !== slot) return;
        /* 到点：模型/静态图仍没来 → 用现有剪影占位交接（不伪造立绘） */
        if (!slot.model && !slot.img) this._paintFallback(slot);
        slot._visualFallback = 'none';
        slot._handoffHold = false;
        slot._handoffWaitedS = +((performance.now() - (slot._mountedAt || performance.now())) / 1000).toFixed(3);
        this._flushSwapOut(slot.name);
      }, Math.max(0, cap - elapsed));
      return true;
    }

    /** B-05：新槽的模型/静态图真上屏 → 立即放行等它的旧人（记录实际等待秒数）。 */
    _releaseHandoff(slot) {
      if (!slot || !slot._handoffHold) return false;
      if (slot._handoffTimer) { clearTimeout(slot._handoffTimer); slot._handoffTimer = 0; }
      slot._handoffHold = false;
      slot._handoffWaitedS = +((performance.now() - (slot._mountedAt || performance.now())) / 1000).toFixed(3);
      this._flushSwapOut(slot.name);
      return true;
    }

    /** 全场重排（退场收尾用）：等价 _applyStage 尾部的重排循环 */
    _relayoutAll() {
      this._applyFocusDark();
      for (const s of this.slots.values()) {
        if (!s.frameAspect) continue;
        this._layoutSlot(s);
        if (s.model) this._fitLive2d(s);
      }
    }

    clear() {
      ++this._stageGen;
      global.StorySoundOnly?.reset();
      this._pendingSwapOut.clear();
      for (const n of [...this.slots.keys()]) this._removeSlot(n);
      if (this._followRaf) { cancelAnimationFrame(this._followRaf); this._followRaf = 0; }
      this._followers = new Set();
      for (const canvas of this._layerCanvases.values()) canvas.remove();
      this._layerCanvases.clear();
      if (this.app) this.app.view.style.visibility = '';
      this.layerOrders = {};
      this._speaker = '';
      this._noGrayOut = [];
      /* 角色材质暗角覆盖层随槽位一起清（_removeSlot 已逐个摘除，这里兜底残留节点） */
      if (this.host) {
        for (const el of this.host.querySelectorAll('.chara-ramp')) el.remove();
      }
      if (this._rampPrefs) this._rampPrefs.clear();
      this._charMaterials.clear();
      /* B-07：批量材质暂存随换本作废（官方对象全销毁，新本从 prefab 初值起）。 */
      if (this._pendingCharShader) this._pendingCharShader.clear();
      this._lastCharShaderAll = null;
      /* 多段表情的暂存/定时器、命名背景暗角覆盖层、冷加载动作暂存：换本/切景一并清掉 */
      this._pendingExpr.clear();
      this._pendingMotion.clear();
      this._clearAllBgRamps();
    }

    /* ===== 多段表情（Expression 时间线）=====
     *
     * 语料 35,896 条多段表情 / 1,993 本（1,142 条至少三拍，13,488 条首拍时间 > 0）。
     * 官方语义（Client `AdvGraphicObjectLive2D.StartPatternAnimation` 区分首项时间
     * 是否为零；OGAS `nodes3.beauty.js:21235` 按每个关键帧**相对命令开始**的绝对时间
     * 逐次调模型，替换同角色序列时清掉全部旧 timer）：
     *   · 关键帧 at 是**绝对偏移**（秒），不是相邻差；10s 是命令开始后 10s。
     *   · 首拍 at=0 立即生效；at>0 时保持当前表情，到点再切。
     *   · 按角色实例保存完整序列；新命令/离场/换本清掉旧 timer，迟到回调不得串。
     *   · 冷加载（槽位/模型晚到）按当时应显示的关键帧恢复，剩余拍仍按原绝对时钟走。
     *
     * 旧实现（本文件上一版）：立即应用首拍；第二拍起把「相邻差」交给一批**同时创建**
     * 的 timer（都从命令时刻起算），于是 `Smile,0|Cute,6|Smile,10|Happy,17` 的
     * 10s 变 4s、17s 变 7s，且后续回调只改 DOM 标签、模型停在首表情。
     */

    /** 表情时间线归一化 → 按 at 升序的关键帧数组（at 单位秒）。 */
    _normExpr(exprOrTimeline) {
      let raw = null;
      if (Array.isArray(exprOrTimeline)) raw = exprOrTimeline;
      else if (exprOrTimeline && typeof exprOrTimeline === 'object') {
        raw = exprOrTimeline.timeline || null;
        if (!raw) raw = [{ expr: exprOrTimeline.expr || exprOrTimeline.token || 'Idle', at: 0 }];
      } else if (typeof exprOrTimeline === 'string') {
        raw = [{ expr: exprOrTimeline, at: 0 }];
      }
      if (!raw || !raw.length) return null;
      const kfs = [];
      raw.forEach((k, i) => {
        const expr = String((k && (k.expr || k.token)) || 'Idle').trim() || 'Idle';
        const at = Math.max(0, Number(k && k.at) || 0);
        kfs.push({ expr, at, _i: i });
      });
      kfs.sort((a, b) => (a.at - b.at) || (a._i - b._i));
      return kfs;
    }

    /** 剧情时钟速率（页内倍速；剧情时钟 = 墙钟 × rate）。 */
    _exprRate() {
      const U = globalThis._utage;
      const r = Number(U && U.rate);
      return Number.isFinite(r) && r > 0 ? r : 1;
    }

    /** 清掉某角色的整条表情序列（全部 timer + 状态）。 */
    _clearExprSeq(slot) {
      if (!slot) return;
      if (slot._exprTimer) { clearTimeout(slot._exprTimer); slot._exprTimer = 0; }
      slot._exprSeq = null;
    }

    /** 应用一拍：模型表达式 + HTML 标签（同一拍、同一时刻）。 */
    _exprApply(slot, kf) {
      if (!slot || !kf) return;
      slot.expr = kf.expr;
      this._paintExpr(slot, kf.expr);
      if (slot.live2d && slot.model) this._applyLive2dExpr(slot, kf.expr);
    }

    /** 把墙钟增量累进「剧情时钟」（倍速变化按分段常量近似）。 */
    _exprAdvance(seq) {
      if (!seq) return 0;
      const now = (globalThis.performance && typeof performance.now === 'function')
        ? performance.now() : Date.now();
      const wall = Number(seq.lastWall) || now;
      const dt = Math.max(0, now - wall);
      seq.lastWall = now;
      seq.story = (Number(seq.story) || 0) + dt * this._exprRate();
      return seq.story;
    }

    /** 按绝对偏移把到点的关键帧全部应用，并给下一拍排一个绝对时刻 timer。
     *  迟到的回调会一次性补齐（只落在最后到点的那一拍上），不会错位/串序列。 */
    _exprPump(slot, seq) {
      if (!slot || !seq) return;
      /* 迟到回调：序列已被替换 / 角色已离场 → 什么都不做（新的序列归新命令管） */
      if (this.slots.get(slot.name) !== slot || slot._exprSeq !== seq) return;
      const story = this._exprAdvance(seq);
      const next = Number(seq.next) || 0;
      let k = next;
      while (k < seq.kfs.length && seq.kfs[k].at * 1000 <= story + 1e-6) k++;
      if (k > next) this._exprApply(slot, seq.kfs[k - 1]);
      seq.next = k;
      if (slot._exprTimer) { clearTimeout(slot._exprTimer); slot._exprTimer = 0; }
      if (k < seq.kfs.length) {
        const wait = Math.max(0, (seq.kfs[k].at * 1000 - story) / this._exprRate());
        slot._exprTimer = setTimeout(() => this._exprPump(slot, seq), wait + 1);
        this._preloadLive2dExpr(slot, seq.kfs[k].expr);
      } else {
        seq.done = true;
      }
    }

    /** 冷加载恢复：模型挂上时按「当时应显示的关键帧」补一次，再接着走剩余拍。 */
    _restoreExpr(slot) {
      if (!slot) return;
      const seq = slot._exprSeq;
      if (!seq) {
        if (slot.expr) this._applyLive2dExpr(slot, slot.expr);
        return;
      }
      const story = this._exprAdvance(seq);
      let k = 0, cur = null;
      while (k < seq.kfs.length && seq.kfs[k].at * 1000 <= story + 1e-6) { cur = seq.kfs[k]; k++; }
      if (cur) this._exprApply(slot, cur);
      if (k > (Number(seq.next) || 0)) seq.next = k;
      this._exprPump(slot, seq);
    }

    /** 切表情：字符串 = 重绘快照（只恢复当前拍，不重启序列）；
     *  数组/对象 = 完整关键帧序列（绝对偏移，秒）。 */
    async setExpression(name, exprOrTimeline) {
      const key = String(name || '');
      if (!key) return;
      if (global.StorySoundOnly?.prefab(this._charInfo(key))) return;
      const kfs = this._normExpr(exprOrTimeline);
      if (!kfs) return;
      const slot = this.slots.get(key);
      /* 槽位还没建（Character 之后异步建槽）：先暂存，_ensureSlot 建槽时接管。 */
      if (!slot) { this._pendingExpr.set(key, exprOrTimeline); return; }
      /* 场景重绘（_applyState 只传首拍 token）：不重启序列，也不重复调模型，
       * 只把当前拍的标签补一次。否则每次 paintCharas 都会把序列打回首拍。 */
      if (typeof exprOrTimeline === 'string' && slot._exprSeq) {
        this._paintExpr(slot, slot.expr);
        return;
      }
      this._clearExprSeq(slot);
      const seq = {
        kfs,
        next: 0,
        story: 0,
        done: false,
        lastWall: (globalThis.performance && typeof performance.now === 'function')
          ? performance.now() : Date.now(),
        token: {},
      };
      slot._exprSeq = seq;
      slot.exprCmd = kfs[0] ? kfs[0].expr : 'Idle';
      /* 首拍 at=0 → 立即；at>0 → 保持当前表情（官方区分首项时间是否为零） */
      this._exprPump(slot, seq);
    }

    _ensureSlot(name, st) {
      if (this.slots.has(name)) {
        const s = this.slots.get(name);
        /* 退场淡出还没走完又被重新点名：撤销退场（utage-stage 的 chara 分支
         * 只取消得了延迟退场定时器，淡出已在进行的槽位由这里接管）。
         * 挂起中的换人淡出（swapOut）也要一并取消 —— 这个角色要留在台上。 */
        this._cancelExit(name);
        this._cancelSwapOutFor(s);
        /* 显示名以 Utage CharacterSetting.NameText 为准（闪电SR → 闪电） */
        if (st && st.nameText && s.tag) {
          s.displayName = st.nameText;
          this._paintExpr(s, s.expr);
        }
        return s;
      }
      /* 性别立绘候选：init 若早于 utage-setting.js 就绪会没探测到 —— 这里补一次 */
      if (!this._genderVariants.size && !this._genderLoadTried) {
        this._genderLoadTried = true;
        try { this._loadGenderVariants(); } catch (_) {}
      }
      const target = this.resolve(name);
      const el = document.createElement('div');
      el.className = 'chara live2d-slot';
      el.dataset.name = name;
      /* 映射来源挂到 DOM 上：脸是「精确预制体映射」还是「猜的」，观众看不出来，
       * 但检查器/探针必须能一眼查到（src=live2d / live2d-pin 即猜测项） */
      el.dataset.mapSrc = (target && target.src) || 'unmapped';
      /* 用的是同角色的其他形态模型（真值包不在本地）—— 挂出来，别让它冒充精确映射 */
      if (target && target.modelApprox) el.dataset.modelApprox = '1';
      const label = (st && st.nameText) || this.displayOf(target);
      el.innerHTML = `
        <div class="chara-visual"></div>
        <div class="tag">${escapeHtml(label)}</div>
      `;
      this.host.append(el);
      const slot = {
        name,
        el,
        visual: el.querySelector('.chara-visual'),
        tag: el.querySelector('.tag'),
        soundOnlyPrefab: global.StorySoundOnly?.prefab(this._charInfo(name)),
        target,
        displayName: label,
        expr: 'Idle',
        layer: '中',
        pos: 2,
        live2d: false,
        model: null,
        _exprTimer: null,
        /* swapOut 的等待位：_mountVisual 完成前 false（新槽入场要等模型） */
        _visualReady: false,
        /* B-05 可观测字段（探针断言用）：
         *   _visualFallback ∈ {'model','static','none'} 本次视觉就绪靠什么上屏；
         *   _visualTimerMs    首次可见占位的兜底计时（ms）；
         *   _handoffWaitS     旧人给本槽让位的等待上限（秒，4 / 14）；
         *   _handoffWaitedS   旧人实际等了多久（秒，_releaseHandoff / 到点时写）；
         *   _realVisual       已真上屏的视觉来源（'model'/'static'/''）；
         *   _handoffHold      true = 已挂让位门，_flushSwapOut 暂不放行旧人。 */
        _visualFallback: 'none',
        _visualTimerMs: 0,
        _handoffWaitS: 0,
        _handoffWaitedS: 0,
        _mountedAt: 0,
        _realVisual: '',
        _handoffHold: false,
        _handoffTimer: 0,
        /* Utage Scale/Y 先算好：首帧 _fitLive2d 就要吃到，不能等 _applyState */
        scaleK: 1,
        utageYFrac: 0,
        /* B-06：官方 GrayOut 的层序偏移（说话人 +100，旁人 0） */
        _orderOffset: 0,
        /* D2：AddEffect 入场瞬态 commColor */
        commTransient: false,
        commColor: null,
        commDirty: false,
      };
      slot._visualPromise = new Promise((resolve) => { slot._resolveVisual = resolve; });
      this._syncUtageXform(name, slot);
      /* 命令可能早于建槽到达（Character → SetShader 同批）：把暂存的暗角参数落上 */
      const rampPrefs = this._rampPrefs && this._rampPrefs.get(name);
      if (rampPrefs) this._applyRampPrefs(slot, rampPrefs);
      this.slots.set(name, slot);
      if (this._charMaterials.has(name)) this._syncCharMaterial(slot);
      /* B-07：命令早于建槽到达的 AllCharacterLayers 批量材质在这里补一次
       * （官方对象当时已存在，只是本仓槽位异步建）。 */
      this._applyPendingCharShader(slot);
      /* Character 与 Expression 同批时，表达式命令会早于建槽到达：这里接管暂存序列 */
      const pendingExpr = this._pendingExpr.get(name);
      if (pendingExpr !== undefined) {
        this._pendingExpr.delete(name);
        this.setExpression(name, pendingExpr);
      }
      Promise.resolve().then(() => {
        if (this.slots.get(name) === slot) return this._mountVisual(slot);
      }).catch(() => {
        if (this.slots.get(name) !== slot || slot._visualReady) return;
        this._paintFallback(slot);
        this._markVisualReady(slot);
      });
      return slot;
    }

    /** 从 UTAGE.characters 读「官方画布」与 Y，写进 slot。
     *
     * **官方显示画布 = RenderRect（设计像素）**：实机 runtime 捕获的 screenCorners
     * 与 `RenderRect.w/h` 逐帧零误差（`_analyze/_off_canvas.py`）。
     * `RenderTextureScale` 只进 RT 分辨率、展示时抵消；`Scale` 进的是「moc 像素→
     * 设计像素」的恒定比例（见 _officialGeom），**不是**画框大小。 */
    _syncUtageXform(name, slot) {
      const U = globalThis.UTAGE;
      const info = this._charInfo(name) || {};
      const rr = String(info.RenderRect || '').split(',').map(Number);
      slot.frameW = NaN;   // 官方 RT 画布宽（设计像素）
      slot.frameH = NaN;   // 官方 RT 画布高（设计像素）
      if (rr.length === 4 && rr[2] > 0 && rr[3] > 0) {
        slot.frameW = rr[2];
        slot.frameH = rr[3];
      }
      slot.scaleK = 1;     // 旧的人数/画框系数，2026-11-18 起不再参与尺寸
      const uy = Number(info.Y);
      slot.utageYFrac = Number.isFinite(uy) ? (uy - 221) / ((U && U.DESIGN_H) || 720) : 0;
      /* 材质 `_MaskHeight` 初值 = Character 表 MaskHeight（IL `InitRenderTextureImage`
       * `material.SetFloat("_MaskHeight", graphic.MaskHeight)`，461/472 角色有值）。
       * 它只是暗带锚点：_DarkRampMask=0 时不产生任何压暗，所以**不要**单独渲染它。
       * 命令（SetShader/SetShaderFloat/RuleFade）下发过的值优先（rampMhExplicit）。 */
      const mh = Number(info.MaskHeight);
      if (Number.isFinite(mh) && !slot.rampMhExplicit) slot.rampMaskHeight = mh;
    }

    /** Character 表查询：精确 label 优先，其次按「去品质后缀」反查
     *  （表里是 `闪电SR`，剧本/探针偶尔只写 `闪电`）。结果缓存。 */
    _charInfo(name) {
      const tbl = (globalThis.UTAGE && globalThis.UTAGE.characters) || {};
      if (!this._charInfoCache) this._charInfoCache = new Map();
      if (this._charInfoCache.has(name)) return this._charInfoCache.get(name);
      let info = tbl[name] || null;
      if (!info && name) {
        const bare = String(name).replace(/(SSR|SR|SP|UR)$/i, '');
        for (const k of Object.keys(tbl)) {
          if (k.replace(/(SSR|SR|SP|UR)$/i, '') === bare) { info = tbl[k]; break; }
        }
      }
      this._charInfoCache.set(name, info);
      return info;
    }

    /** 角色 label → 预制体 stem（= Character 表 FileName 的文件名去后缀）。 */
    _prefabStem(name) {
      const fn = (this._charInfo(name) || {}).FileName || '';
      return String(fn).split('/').pop().replace(/\.prefab$/i, '');
    }

    /** 该角色的 moc 画布参数 {w,h,ppu}（moc3 canvasInfo；缺数据时按众数兜底）。 */
    _mocInfoFor(name, model) {
      const stem = this._prefabStem(name);
      const hit = stem && this.mocCanvas[stem];
      if (hit && hit.w > 0 && hit.h > 0 && hit.ppu > 0) {
        return { w: Number(hit.w), h: Number(hit.h), ppu: Number(hit.ppu) };
      }
      const im = model && model.internalModel;
      return {
        w: Number(im && im.width) || OFFICIAL_DEFAULT_CANVAS.w,
        h: Number(im && im.height) || OFFICIAL_DEFAULT_CANVAS.h,
        ppu: OFFICIAL_DEFAULT_PPU,
      };
    }

    /** 预制体根 localScale.x（全量 1300；仅 2 个 SoundOnly 例外）。 */
    _prefabScaleOf(name) {
      const stem = this._prefabStem(name);
      const p = stem && this.prefabs[stem];
      const s = p && Array.isArray(p.scale) ? Number(p.scale[0]) : NaN;
      return Number.isFinite(s) && s > 0 ? s : 1300;
    }

    /** 官方定位几何（设计像素、舞台左上原点）：
     *   rtRect   —— 官方 RT 画布（RawImage）矩形；
     *   canvasCx/cy —— moc 画布中心；
     *   K        —— 设计像素 / moc 像素；
     *   gs       —— grayout 缩放（非说话人 0.99）。
     *  返回 null 表示该角色缺 RenderRect/Scale（走 fallback 布局）。 */
    _officialGeom(slot) {
      const U = globalThis.UTAGE;
      if (!slot) return null;
      const info = this._charInfo(slot.name) || {};
      const rr = String(info.RenderRect || '').split(',').map(Number);
      if (!(rr.length === 4 && rr[2] > 0 && rr[3] > 0)) return null;
      const scale = Number(info.Scale);
      if (!(scale > 0)) return null;
      const charY = Number(info.Y) || 0;
      const L = ((U && U.layers && (U.layers[slot.layer] || U.layers['中'])) || {});
      const layerX = Number(L.X) || 0;
      const layerY = Number(L.Y) || 0;
      const gs = slot.dark ? OFFICIAL_GRAYOUT_SCALE : 1;
      const moc = this._mocInfoFor(slot.name, slot.model);
      const prefabScale = this._prefabScaleOf(slot.name);
      /* 设计像素/moc 像素 = 预制体根缩放 × (Scale/pixelsToUnits) × RR.h/世界高 / PPU */
      const K = prefabScale * (scale / OFFICIAL_PIXELS_TO_UNITS)
        * (rr[3] / OFFICIAL_RT_WORLD_H) / moc.ppu;
      const pxPerWorld = (rr[3] * gs) / OFFICIAL_RT_WORLD_H;   // RT 画布内 设计像素/世界单位
      const imgCx = 640 + layerX;
      const imgCy = OFFICIAL_DESIGN_H - (360 + layerY + charY * gs);
      /* 预制体 localPosition = (-RenderRect.x, -RenderRect.y)/pixelsToUnits（世界单位） */
      const canvasCx = imgCx + ((rr[0] || 0) / OFFICIAL_PIXELS_TO_UNITS) * pxPerWorld;
      const canvasCy = imgCy + ((rr[1] || 0) / OFFICIAL_PIXELS_TO_UNITS) * pxPerWorld;
      const rtRect = {
        left: imgCx - (rr[2] * gs) / 2,
        top: imgCy - (rr[3] * gs) / 2,
        w: rr[2] * gs,
        h: rr[3] * gs,
      };
      return {
        rr, gs, moc, K, scale, charY, layerX, layerY,
        imgCx, imgCy, canvasCx, canvasCy, rtRect,
      };
    }

    /** 官方艺术框（设计像素）：artBox（moc 像素）+ 几何 → 屏幕矩形。
     *  localX/localY 是 Utage 的 localPosition 偏移（设计像素；y 正=上）。 */
    _artRectDesign(g, ab, localX = 0, localY = 0) {
      if (!g || !ab) return null;
      const k = g.K * g.gs;
      const canvasW = g.moc.w * k;
      const canvasH = g.moc.h * k;
      return {
        left: g.canvasCx + (Number(localX) || 0) - canvasW / 2 + ab.x * k,
        top: g.canvasCy - (Number(localY) || 0) - canvasH / 2 + ab.y * k,
        w: ab.w * k,
        h: ab.h * k,
      };
    }

    /** 官方尺寸标定（2026-11-18）：半身墨迹高（moc 像素）→ 屏高占比。
     *  保留给探针/兼容：= artBox 高 × K × gs / 720。 */
    _officialTargetH(name, bustUnits, gs = 1) {
      const U = globalThis.UTAGE;
      const info = this._charInfo(name) || {};
      const rr = String(info.RenderRect || '').split(',').map(Number);
      const scale = Number(info.Scale);
      const moc = this._mocInfoFor(name, null);
      const prefabScale = this._prefabScaleOf(name);
      let K = null;
      if (Number.isFinite(scale) && scale > 0 && rr.length === 4 && rr[3] > 0) {
        K = prefabScale * (scale / OFFICIAL_PIXELS_TO_UNITS)
          * (rr[3] / OFFICIAL_RT_WORLD_H) / moc.ppu;
      } else if (Number.isFinite(scale) && scale > 0) {
        K = (scale / 0.29) * 0.11035 * prefabScale / 1300;
      }
      const h = Number(bustUnits);
      if (K == null || !Number.isFinite(h) || h <= 0) return 0.88;
      return (h * K * (Number(gs) || 1)) / OFFICIAL_DESIGN_H;
    }

    async _mountVisual(slot) {
      const t = slot.target || {};
      const v = slot.visual;
      if (slot.soundOnlyPrefab) {
        slot.soundOnly = new global.StorySoundOnly(slot, slot.soundOnlyPrefab);
        slot.soundOnly.enter(slot.fadeDelay ?? 0.04, this._exprRate());
        slot.el.classList.add('has-img', 'sound-only-slot');
        slot.el.dataset.mapSrc = 'sound-only';
        slot._realVisual = 'sound-only';
        this._layoutSlot(slot);
        this._markVisualReady(slot);
        return;
      }
      v.innerHTML = '';
      /* 实际选用的资源路径（7.3 指挥官性别/回退核对用；换图源时更新） */
      slot.visualPath = t.live2dModel3 || t.staticPng || t.live2dTexture || '';
      /* B-05：可见占位兜底（所有槽位 4s）+ 旧人让位上限（有 staticPng = 4s；
       * 无静态后备 = 14s，且必须先看到占位/真图才放行，见 _armHandoffHold）。
       * 无静态后备 + 已有旧人在等让位时立即挂让位门：4s 只画占位、旧人继续留在台上，
       * 模型/静态图真上屏的那一刻 _releaseHandoff 立即放旧人走。 */
      const hasStatic = !!t.staticPng;
      const fallbackMs = Math.max(0, Number(this.visualFallbackMs) || 4000);
      slot._mountedAt = this._motionNow();
      slot._visualFallback = 'none';
      slot._visualTimerMs = fallbackMs;
      slot._handoffWaitS = +(((hasStatic
        ? (Number(this.handoffWaitMs) || 4000)
        : (Number(this.handoffWaitNoStaticMs) || 14000))) / 1000).toFixed(3);
      slot._handoffWaitedS = 0;
      if (!hasStatic && this._pendingSwapOut && this._pendingSwapOut.has(slot.name)) {
        this._armHandoffHold(slot);
      }
      slot._visualTimer = setTimeout(() => {
        if (this.slots.get(slot.name) !== slot || slot._visualReady) return;
        this._paintFallback(slot);
        this._markVisualReady(slot);
        this._mountStatic(slot);
      }, fallbackMs);

      // 能加载 model3 就优先用模型（剧情里 282 个角色在游戏内本来就是 Live2D 实时渲染，
      // 本地只有图集页，直接用图集会出现「无脸身体」）。
      // 画布不再挂在槽位里，而是全页共享一层，见 _ensureApp。
      if (t.live2dModel3 && this._live2dReady()) {
        slot._loadingPrimary = true;
        const ok = await this._mountLive2d(slot, t.live2dModel3).catch(() => false);
        if (this.slots.get(slot.name) !== slot) return;
        slot._loadingPrimary = false;
        if (ok) {
          const late = slot._visualReady;
          const alpha = late ? Number(getComputedStyle(slot.el).opacity) : null;
          this._clearStaticRamp(slot);
          this._removeScanEl(slot);
          slot.img = null;
          v.replaceChildren();
          slot.el.classList.add('has-img', 'live2d');
          v.classList.remove('fallback');
          v.style.removeProperty('--ph-tint');
          slot.visualPath = t.live2dModel3;
          this._layoutSlot(slot);
          this._restoreExpr(slot);   // 冷加载：按当时关键帧恢复模型表情
          if (!slot._exiting) {
            this._applyLive2dLook(slot, { alpha: slot.alpha });
            if (late) {
              const elapsed = performance.now() - slot._visualAt;
              const delay = (slot.fadeDelay ?? 0.04) * 1000;
              const dur = (slot.fadeDur ?? 0.2) * 1000;
              this._setSlotAlpha(slot, alpha);
              this._fadeModel(slot, slot.alpha, Math.max(0, dur - Math.max(0, elapsed - delay)),
                Math.max(0, delay - elapsed));
            }
          }
          slot._realVisual = 'model';
          slot._visualFallback = 'model';
          if (late) {
            this._flushPendingMotion(slot);
            /* B-05：模型晚于 4s 才就绪（无静态后备的槽位已在等）→ 现在真视觉上屏，
             * 立即放旧人走；旧人等待时长记在 _handoffWaitedS。 */
            this._releaseHandoff(slot);
          } else {
            this._markVisualReady(slot);
            /* 无静态后备的槽位可能挂过让位门：就绪标记后解除（无门时是 no-op） */
            this._releaseHandoff(slot);
          }
          return;
        }
        if (slot._visualReady) this._flushPendingMotion(slot);
      }
      this._mountStatic(slot);
    }

    _mountStatic(slot) {
      if (slot._loadingStatic) return;
      slot._loadingStatic = true;
      const t = slot.target || {};
      const v = slot.visual;
      const modelKey = t.modelKey || '';
      const stem = (this.models[modelKey] && this.models[modelKey].stem) || modelKey;
      // 图源优先级：静态全身/半身 → Live2D texture_00 → Avatar 名 → fallbackAvatar（B-10）
      // 只试 assets.json 确认存在的源：空 stem、无 texture_00 的角色不再拼 URL，
      // 否则每个未映射角色都会打两条注定 404 的请求（live2d//…、portrait/<modelKey>.png 猜测）。
      const fallbackUrl = t.fallbackAvatarUrl
        || (t.fallbackAvatar ? `assets/portrait/${t.fallbackAvatar}.png` : '');
      const tryUrls = [
        t.staticPng,
        (stem && t.hasTexture00) ? `assets/live2d/${stem}/textures/texture_00.png` : '',
        t.live2dTexture,
        fallbackUrl,
      ].filter(Boolean);

      const img = document.createElement('img');
      img.alt = this.displayOf(t);
      img.className = 'chara-img';
      img.draggable = false;
      let idx = 0;
      img.onerror = () => {
        if (this.slots.get(slot.name) !== slot || slot.model) return;
        idx += 1;
        if (idx < tryUrls.length) img.src = tryUrls[idx];
        else {
          /* B-10：模型 / staticPng / texture / fallbackAvatar 全缺 → 记缺口，不静默 */
          this._recordVisualMiss(slot);
          this._paintFallback(slot);
          this._markVisualReady(slot);
        }
      };
      img.onload = () => {
        if (this.slots.get(slot.name) !== slot || slot.model) return;
        slot.img = img;
        v.append(img);
        slot.el.classList.add('has-img');
        v.classList.remove('fallback');
        v.style.removeProperty('--ph-tint');
        slot.visualPath = String(img.src || '');
        this._applyFrame(slot, img);
        slot._realVisual = 'static';
        /* B-10：这条链是「官方的后备头像」而不是 staticPng/texture（模型也缺）
         * → 单独标注，检查器/探针能区分「真立绘」与「后备头像」。
         * 注意 img.src 是解析后的绝对 URL（http://host/assets/...），fallbackUrl 是
         * manifest 相对路径，用包含关系判定而不是全等。 */
        if (fallbackUrl && slot.visualPath.includes(fallbackUrl)) {
          slot._visualFallback = 'fallbackAvatar';
          slot._fallbackAvatarUsed = t.fallbackAvatar || '';
          if (slot.el) slot.el.dataset.visualFallback = 'fallbackAvatar';
        } else {
          slot._visualFallback = 'static';
        }
        this._markVisualReady(slot);
        /* B-05：静态图真上屏（无 staticPng、走 texture/avatar 的槽位）→ 放旧人走 */
        this._releaseHandoff(slot);
        /* AddEffect 常先于图片加载到达（挂起重试最长 3s）：图一就绪，扫描线若已
         * 挂起就当场补上（setScan 当时拿不到 img 会静默返回）。 */
        if (slot.comm && slot.scanFlavor && !slot._scanEl && !slot.model) {
          this._addScanEl(slot, img);
        }
      };
      if (tryUrls.length) {
        img.src = tryUrls[0];
      } else {
        /* B-10：没有任何图源（模型也缺）→ 记缺口后可查 */
        this._recordVisualMiss(slot);
        this._paintFallback(slot);
        this._markVisualReady(slot);
      }
    }

    /** B-10：模型/静态图/贴图/后备头像全缺时的缺口记录（与 B-08 miss 同风格）。 */
    _recordVisualMiss(slot) {
      if (!slot) return;
      const rec = {
        name: slot.name, at: this._motionNow(),
        reason: 'no-static-no-fallback',
        fallbackAvatar: (slot.target && slot.target.fallbackAvatar) || '',
        candidates: ((slot.target && slot.target.candidates) || []).slice(0, 8),
      };
      slot._visualMiss = rec;
      if (!Array.isArray(this._visualMissLog)) this._visualMissLog = [];
      this._visualMissLog.push(rec);
      if (this._visualMissLog.length > 200) this._visualMissLog.shift();
      try { slot.el.dataset.visualMiss = rec.reason; } catch (_) {}
    }

    /** 表情切到 Live2D 模型上；pixi-live2d-display 的 API 版本差异都兜一下。
     *  Idle 不是「什么都不做」：官方它同样是 expressionList 里的一个 token，
     *  模型有 Idle 定义时应用之，没有定义（多数角色/指挥官）则必须
     *  resetExpression 回到基准表情 —— 旧实现直接 return，导致
     *  `Smile,0|Idle,0.5` 这类序列的后半段模型永远停在笑脸（M25012 r390）。
     *
     *  B-08：旧实现把剧情 token 原样丢给 `m.expression()`，而 pixi 只认
     *  definitions[].Name 精确匹配 —— 旧导出的 model3 Name 是 `EMO_<角色>_<token>_<nn>`
     *  资源名，于是 6,679 个关键帧（全库 2.49%）静默 miss。现在先过
     *  `resolveExprWithIndex()`（大小写/全半角/空白归一、EMO 命名推导、拼写修正、
     *  `_on/_off` 后缀、官方 expressionFiles 映射），命中后记 `_lastExprResolved`；
     *  真缺资源（①）记 `_lastExprMiss={token,reason:'no-such-expression'}` 并写
     *  `_exprMissLog`（不再静默），同时 resetExpression/基名兜底保持画面合理。 */
    _applyLive2dExpr(slot, token) {
      const m = slot && slot.model;
      if (!m || !token) return;
      const raw = String(token);
      let em = null;
      try {
        em = m.internalModel && m.internalModel.motionManager
          && m.internalModel.motionManager.expressionManager;
      } catch (_) {}
      const defs = (em && Array.isArray(em.definitions)) ? em.definitions : [];
      const hasDef = (tok) => defs.some((d) => d && String(d.Name || d.name || '') === String(tok));
      const idx = this._exprIndexFor(slot);
      const res = resolveExprWithIndex(idx, raw);
      let applied = res && res.name;
      let via = (res && res.via) || '';
      /* ④「表存在但代码漏」：官方 expressionFiles 有 token/exp3、模型 Expressions 没有
       * → 运行时把 {Name, File} 注入 expressionManager.definitions 再按名应用。
       * pixi 的加载路径是 settings.resolveURL(File)（相对 model3），与官方导出目录一致。 */
      if (res && res.cls === 'table-only' && applied && !hasDef(applied)) {
        const file = res.file || (idx.efFiles.get(exprNormKey(applied)) || {}).file || '';
        if (file && this._exprInjectDefinition(slot, applied, file)) {
          this._exprInjectTotal += 1;
          via = 'inject-def';
        } else {
          applied = '';
        }
      }
      if (applied && (hasDef(applied) || (res && res.cls === 'table-only' && via === 'inject-def'))) {
        slot._lastExprMiss = null;
        slot._lastExprResolved = { token: raw, applied, cls: res.cls, via, at: this._motionNow() };
        delete slot.el?.dataset.exprMiss;
        delete slot.el?.dataset.exprMissReason;
        this._invokeModelExpression(slot, applied);
        return;
      }
      /* 先解析，以便 Idle 也能走 EMO 资源名或官方表达式表；缺表情才回到基准。 */
      if (exprNormKey(raw) === 'idle' && typeof em?.resetExpression === 'function') {
        this._resetLive2dExpr(em);
        slot._lastExprMiss = null;
        slot._lastExprResolved = { token: raw, applied: '(resetExpression)',
                                   cls: 'idle-reset', via: 'idle-reset', at: this._motionNow() };
        delete slot.el?.dataset.exprMiss;
        delete slot.el?.dataset.exprMissReason;
        return;
      }
      /* ① 真缺资源：不再静默。槽位级记录 + 实例级滚动日志（inspector/探针可查） */
      const miss = {
        token: raw,
        reason: 'no-such-expression',
        at: this._motionNow(),
        cls: (res && res.cls) || 'no-such-expression',
        via: (res && res.via) || '',
        fallback: (res && res.fallback) || '',
        defs: defs.length,
        candidates: (res && res.candidates) || [],
      };
      slot._lastExprMiss = miss;
      slot._lastExprResolved = null;
      this._recordExprMiss(slot, miss);
      /* 可见兜底：编号变体（Idle02→Idle）用基名，其余 resetExpression 回基准表情。
       * 兜底本身不改变 miss 判定（真缺资源仍如实记录）。 */
      const fb = miss.fallback;
      if (fb && hasDef(fb)) this._invokeModelExpression(slot, fb);
      else if (em && typeof em.resetExpression === 'function') {
        this._resetLive2dExpr(em);
      } else this._invokeModelExpression(slot, 'Idle');
    }

    _resetLive2dExpr(em) {
      /* Cubism4 的 resetExpression 只淡出当前队列。剧情的基准表情还要作废
       * 迟到的加载并更新当前项，否则下一次请求同名表情会被 SDK 跳过。 */
      if (typeof em.reserveExpressionIndex === 'number') em.reserveExpressionIndex = -1;
      if (em.defaultExpression) em.currentExpression = em.defaultExpression;
      try { em.resetExpression(); } catch (_) {}
    }

    _preloadLive2dExpr(slot, token) {
      const em = slot.model?.internalModel?.motionManager?.expressionManager;
      if (typeof em?.getExpressionIndex !== 'function' || typeof em.loadExpression !== 'function') return;
      const resolved = resolveExprWithIndex(this._exprIndexFor(slot), token);
      if (!resolved?.name) return;
      const index = em.getExpressionIndex(resolved.name);
      // 预读下一拍的 exp3，当前表情和淡入计时仍由到点的指令控制。
      if (index >= 0 && em.expressions?.[index] === undefined && index !== em.reserveExpressionIndex) {
        Promise.resolve(em.loadExpression(index)).catch(() => {});
      }
    }

    /** 槽位的表情索引（懒建；模型 defs 变化时失效重建）。 */
    _exprIndexFor(slot) {
      const m = slot && slot.model;
      let em = null;
      try {
        em = m && m.internalModel && m.internalModel.motionManager
          && m.internalModel.motionManager.expressionManager;
      } catch (_) {}
      const defs = (em && Array.isArray(em.definitions)) ? em.definitions : [];
      const target = slot.target;
      const key = defs.map((d) => String(d?.Name || d?.name || '') + ':' + String(d?.File || d?.file || '')).join('~');
      if (slot._exprIdx && slot._exprIdxKey === key && slot._exprIdxTarget === target) return slot._exprIdx;
      slot._exprIdx = buildExprIndex(defs, target?.expressionFiles, target?.expressionSpellingFixes);
      slot._exprIdxKey = key;
      slot._exprIdxTarget = target;
      return slot._exprIdx;
    }

    /** ④：把官方 exp3 作为新 definition 注入 pixi expressionManager。 */
    _exprInjectDefinition(slot, name, file) {
      const m = slot && slot.model;
      let em = null;
      try {
        em = m && m.internalModel && m.internalModel.motionManager
          && m.internalModel.motionManager.expressionManager;
      } catch (_) {}
      if (!em || !Array.isArray(em.definitions) || !name || !file) return false;
      if (em.definitions.some((d) => d && String(d.Name || d.name || '') === String(name))) return false;
      em.definitions.push({ Name: String(name), File: String(file) });
      slot._exprInjected = (slot._exprInjected || 0) + 1;
      slot._exprIdx = null;   // 索引随 defs 失效
      return true;
    }

    /** 调模型表情（pixi 各版本 API 都兜）。 */
    _invokeModelExpression(slot, name) {
      const m = slot && slot.model;
      if (!m || !name) return;
      const em = m.internalModel?.motionManager?.expressionManager;
      const index = em?.getExpressionIndex?.(name);
      if (index >= 0 && em.expressions?.[index] && em.expressions[index] === em.currentExpression) {
        // SDK 会直接跳过当前表情，先取消已经过时的其他 exp3 请求。
        if (typeof em.reserveExpressionIndex === 'number') em.reserveExpressionIndex = -1;
        return;
      }
      try {
        if (typeof m.expression === 'function') {
          /* 同 setExpression：async，必须显式接住 rejection（见上方 573 行注释） */
          Promise.resolve(m.expression(name)).catch(() => {});
          return;
        }
      } catch (_) {}
      try {
        if (em && typeof em.setExpression === 'function') {
          Promise.resolve(em.setExpression(name)).catch(() => {});
        }
      } catch (_) {}
    }

    /** ①：记录表情 token miss（槽位 dataset + 实例滚动日志，最多 400 条）。 */
    _recordExprMiss(slot, miss) {
      if (!miss) return;
      const name = (slot && slot.name) || '';
      const row = {
        name, token: miss.token, reason: miss.reason,
        cls: miss.cls || '', via: miss.via || '',
        fallback: miss.fallback || '',
        modelKey: (slot && slot.target && slot.target.modelKey) || '',
      };
      if (!Array.isArray(this._exprMissLog)) this._exprMissLog = [];
      this._exprMissLog.push(row);
      if (this._exprMissLog.length > 400) {
        this._exprMissLog.splice(0, this._exprMissLog.length - 400);
      }
      if (!(this._exprMissCounts instanceof Map)) this._exprMissCounts = new Map();
      const k = miss.reason + '|' + miss.token;
      this._exprMissCounts.set(k, (this._exprMissCounts.get(k) || 0) + 1);
      this._exprMissTotal = (this._exprMissTotal || 0) + 1;
      try {
        if (slot && slot.el) {
          slot.el.dataset.exprMiss = String(miss.token);
          slot.el.dataset.exprMissReason = String(miss.reason);
        }
      } catch (_) {}
    }

    /** 表情 miss 报告（检查器/探针）。 */
    exprMissReport() {
      const byToken = [];
      for (const [k, n] of (this._exprMissCounts || new Map())) {
        const i = k.indexOf('|');
        byToken.push({ reason: k.slice(0, i), token: k.slice(i + 1), n });
      }
      byToken.sort((a, b) => b.n - a.n);
      const byReason = {};
      for (const row of byToken) byReason[row.reason] = (byReason[row.reason] || 0) + row.n;
      return {
        total: this._exprMissTotal || 0,
        logged: (this._exprMissLog || []).length,
        byReason,
        topTokens: byToken.slice(0, 30),
        injected: this._exprInjectTotal || 0,
        log: (this._exprMissLog || []).slice(-100),
      };
    }

    /** 纯函数版 token 解析（探针/检查器用，不依赖真模型）：用 resolve() 的
     *  expressions/expressionFiles 建同一套索引，返回 {cls, hit, via, fallback}。
     *  cls 与 _analyze/audit_20261120/b08_audit.py 的分类一致：
     *  ok / normalize / alias / table-only / no-such-expression / idle / no-model / non-char。 */
    classifyExprToken(name, token) {
      const raw = String(token == null ? '' : token);
      if (!raw) return { cls: 'empty', hit: '', via: '' };
      if (NON_CHAR_NAME.test(String(name))) return { cls: 'non-char', hit: '', via: '' };
      if (raw === 'Idle') return { cls: 'idle', hit: '', via: '' };
      const t = this.resolve(name);
      if (!t || !t.live2dModel3) return { cls: 'no-model', hit: '', via: '' };
      const files = t.expressionFiles || {};
      const defs = (t.expressions || []).map((n) => ({ Name: String(n), File: files[n] || '' }));
      const idx = buildExprIndex(defs, files, t.expressionSpellingFixes);
      const res = resolveExprWithIndex(idx, raw);
      return { cls: res.cls, hit: res.name, via: res.via,
               fallback: res.fallback || '', modelKey: t.modelKey || '' };
    }

    _paintFallback(slot) {
      const t = slot.target || {};
      slot.visualPath = '(fallback)';
      /* B-05 可观测：剪影/色卡只是占位，不算真视觉（模型/静态图才算） */
      if (!slot.model && !slot.img) slot._visualFallback = 'none';
      const color = pickColor(this.displayOf(t) || slot.name);
      // 剪影占位：贴近立绘位，不用色块
      slot.visual.classList.add('fallback');
      slot.visual.innerHTML = '';
      slot.visual.style.setProperty('--ph-tint', color);
      slot.el.classList.remove('has-img');
    }

    _paintExpr(slot, token) {
      // 静态回退：用 data-expr 标签 + CSS 可做简单滤镜
      slot.el.dataset.expr = token || 'Idle';
      const tag = slot.displayName || this.displayOf(slot.target);
      slot.tag.textContent = token ? `${tag} · ${token}` : tag;
    }

    /**
     * 静态 PNG 回退：图源是带透明 padding 的方图，先用实测 alpha 包围盒裁出
     * 「腰以上」（object-view-box），再把裁切框当作 artBox（moc 像素当量），
     * 用**和 Live2D 完全相同的官方几何**落位。导出图高按 moc 画布高归一。
     *
     * B-10：①frames 查找按 stem 大小写不敏感（frames.json 键 = 盘上 PNG 实际大小写，
     * staticPng 路径不保证一致，75 个角色因此查不到帧表 → 取景退化）；
     * ②缺帧表时打 `data-frame-missing` 标记（不再静默退回保守布局）；
     * ③`frames[]`/`frameCount` 支持按帧号取帧：官方 Sprite 帧表若导出成
     *   `f.frames=[{bust,bustAspect},…]`，`setStaticFrame(name, idx)` 可切换；
     *   当前 396 张 staticPng 都是单帧（frameCount=1，官方 Avatar_* 本身就是单图），
     *   行为与旧版一致。 */
    _applyFrame(slot, img) {
      const info = this._bustCropFor(slot, img);
      const { stem } = info;
      const f = info.f;
      let fc = 1;
      let rawF = this.frames && this.frames[stem];
      if (!rawF && this._framesLower) rawF = this._framesLower.get(String(stem).toLowerCase()) || null;
      if (rawF && Array.isArray(rawF.frames) && rawF.frames.length) fc = rawF.frames.length;
      slot.staticImg = true;
      slot.frameCount = fc;
      slot.frameIndex = Math.max(0, Math.min(fc - 1, Number(slot.frameIndex) || 0));
      if (!f || !f.bust) {
        /* B-10：缺帧表可查（探针/检查器不再靠猜） */
        slot._frameMissing = stem;
        if (slot.el) slot.el.dataset.frameMissing = stem;
        return;
      }
      delete slot._frameMissing;
      if (slot.el) delete slot.el.dataset.frameMissing;
      let vb = '';
      if (typeof CSS !== 'undefined' && CSS.supports && CSS.supports('object-view-box', 'inset(0%)')) {
        vb = `inset(${f.bust.top}% ${f.bust.right}% ${f.bust.bottom}% ${f.bust.left}%)`;
        img.style.objectViewBox = vb;
      }
      /* 通讯扫描线是本体的克隆 <img>：裁切必须同步，否则轮廓错位 */
      if (slot._scanEl) slot._scanEl.style.objectViewBox = vb;
      if (slot._charaHolo) this._syncCharaHolo(slot, img);
      slot.frameAspect = f.bustAspect;
      /* 裁切框 → moc 画布像素当量（导出图铺满画布，所以按百分比 × 画布宽高） */
      const moc = this._mocInfoFor(slot.name, null);
      slot.artBox = {
        x: info.L * moc.w,
        y: info.T * moc.h,
        w: Math.max(0.05, 1 - info.L - info.R) * moc.w,
        h: Math.max(0.05, 1 - info.T - info.B) * moc.h,
      };
      slot.bustUnits = slot.artBox.h;
      this._layoutSlot(slot);
    }

    /** B-10：静态立绘按帧号取帧（官方 sprite 帧表若导出成 frames[] 才有第二帧；
     *  当前单帧角色 frameCount=1、调用返回 1 且画面不变）。 */
    setStaticFrame(name, frameIndex) {
      const slot = this.slots.get(String(name || ''));
      if (!slot || !slot.img) return 0;
      slot.frameIndex = Math.max(0, Number(frameIndex) | 0);
      this._applyFrame(slot, slot.img);
      return slot.frameCount || 1;
    }

    /** 官方几何布局：槽位盒 = 官方 RT 画布（RenderRect × grayoutScale），位置/尺寸都
     *  由 `_officialGeom` 算（Layer.X / Layer.Y + Character.Y + localPosition 偏移）。
     *  Live2D 的模型落位在 `_place`；静态 PNG 在 `_placeStatic`。 */
    _layoutSlot(slot) {
      const host = this.host || document.getElementById('stage-charas');
      if (!host) return;
      const U = globalThis.UTAGE;
      const designW = (U && U.DESIGN_W) || OFFICIAL_DESIGN_W;
      const designH = (U && U.DESIGN_H) || OFFICIAL_DESIGN_H;
      /* 官方没有「人数缩放」（GrayOut 只把非说话人 ×0.99），sizeK 恒 1。 */
      slot.sizeK = 1;
      const g = this._officialGeom(slot);
      if (slot.soundOnly) {
        const layer = U?.layers?.[slot.layer] || U?.layers?.['中'] || {};
        slot.soundOnly.layout(layer, this._charInfo(slot.name), designW, designH);
        slot.el.style.setProperty('--chara-scale', '1');
      } else if (g) {
        const lx = Number(slot.localX) || 0;
        const ly = Number(slot.localY) || 0;
        const rect = {
          left: g.rtRect.left + lx,
          top: g.rtRect.top - ly,
          w: g.rtRect.w,
          h: g.rtRect.h,
        };
        slot.rtRect = rect;
        slot.el.style.left = ((rect.left / designW) * 100).toFixed(2) + '%';
        slot.el.style.top = ((rect.top / designH) * 100).toFixed(2) + '%';
        slot.el.style.width = ((rect.w / designW) * 100).toFixed(2) + '%';
        slot.el.style.height = ((rect.h / designH) * 100).toFixed(2) + '%';
        slot.el.style.bottom = 'auto';
        if (slot.artBox) {
          slot.targetH = (slot.artBox.h * g.K * g.gs) / OFFICIAL_DESIGN_H;
        }
        if (slot.staticImg) {
          slot.el.style.overflow = 'hidden';
          this._placeStatic(slot, g);
        }
        slot.el.style.setProperty('--chara-scale', '1');
      } else {
        /* 缺 RenderRect/Scale 的老数据：退回旧版「按屏高占比 + 居中」的保守布局。
         * 横向仍走 LayerSetting.X（layerCenterX），保证 ChangeLayer KeepGlobal 的
         * 世界坐标不变语义在这些角色上也成立。 */
        const TARGET_H = Number.isFinite(Number(slot.targetH)) && slot.targetH > 0
          ? slot.targetH : 0.88;
        slot.targetH = TARGET_H;
        const w = Math.max(0.22, TARGET_H * (designH / designW) * (slot.frameAspect || 1));
        const cxLayer = (U && slot.layer && U.layerCenterX)
          ? U.layerCenterX(slot.layer)
          : (slot.pos === 1 ? 0.17 : slot.pos === 3 ? 0.83 : 0.5);
        slot.el.style.width = (w * 100).toFixed(1) + '%';
        slot.el.style.left = (((cxLayer + (slot.localX || 0) / designW) - w / 2) * 100)
          .toFixed(1) + '%';
        slot.el.style.top = 'auto';
        slot.el.style.bottom = (((slot.utageYFrac || 0)
          + ((slot.localY || 0) + 0) / designH) * 100).toFixed(2) + '%';
        slot.el.style.setProperty('--chara-scale',
          String(Math.max(0.2, Math.min(3.0, TARGET_H / 0.78))));
      }
      /* B-06：显示 zIndex 带上官方说话人偏移（排序带本身不变，见 _portraitOrder）。 */
      const order = this._displayOrder(slot);
      slot.el.style.zIndex = String(order);
      if (slot.model) slot.model.zIndex = order;
      /* 材质暗角覆盖层要跟着框走（换层/移动/重排都会改 inline 几何） */
      this._syncRampOverlay(slot);
    }

    /** 静态 PNG：把裁切后的 bust 框按官方艺术框的大小/位置绝对定位。
     *  用 object-view-box 裁切 + object-fit:fill，元素盒即艺术框。 */
    _placeStatic(slot, g) {
      const img = slot.img;
      if (!img || !slot.artBox || !g || !slot.rtRect) return;
      const art = this._artRectDesign(g, slot.artBox, slot.localX, slot.localY);
      const rt = slot.rtRect;
      if (!art || !(rt.w > 0) || !(rt.h > 0)) return;
      const css = {
        position: 'absolute',
        left: ((art.left - rt.left) / rt.w * 100).toFixed(2) + '%',
        top: ((art.top - rt.top) / rt.h * 100).toFixed(2) + '%',
        width: (art.w / rt.w * 100).toFixed(2) + '%',
        height: (art.h / rt.h * 100).toFixed(2) + '%',
        maxWidth: 'none',
        maxHeight: 'none',
        objectFit: 'fill',
        objectPosition: '0 0',
      };
      for (const [k, v] of Object.entries(css)) img.style[k] = v;
      if (slot.visual) {
        slot.visual.style.transform = 'none';
        slot.visual.style.width = '100%';
        slot.visual.style.height = '100%';
      }
      /* 扫描线克隆层跟着本体 */
      if (slot._scanEl) {
        for (const [k, v] of Object.entries(css)) slot._scanEl.style[k] = v;
      }
    }

    /** PlayCharAnim：Utage 的 stateName（NTP / mianju / BalloffContinue…）。
     *  IL（Utage.AdvCommandPlayCharAnim.DoCommand）：FindObject(name).TargetObject
     *  .ChangeAnimationState(stateName)。game 的 Live2D 模型把动作全部放在 **空组 ""**
     *  下、动作名就是 motion3 文件名（BallonContinue / NTP / mianju…）；旧实现拿 state
     *  当 Live2D **组名** 调 `model.motion(state)`，返回的是 Promise（永远 truthy），
     *  所以看起来成功、实际一个动作也没播。这里按 motion 定义的文件 basename 匹配后
     *  用 (group, index) 播放；只有确实命中才返回 true。 */
    /** 冷加载动作的进入点：Character 的模型是异步挂载的，PlayCharAnim 命令常先到
     *  （冷开 M09011：r9 建人、r10 的 mianju 在 model 就绪前执行）。旧实现直接
     *  return false 把首个动作丢掉。这里按角色名登记「最后一次请求」，等该实例
     *  `_markVisualReady`（模型/静态图/后备图统一终点）时重放；换人/离场/换本清掉，
     *  迟到完成不会串到别的实例（与表情序列同一套实例校验思路）。
     *
     *  找不到 motion 时按官方 IL 语义返回 false（不伪造动作）；同时记录
     *  `slot._lastMotion` 与 `_motionHistory`（找没找到、启动了没、备选名），
     *  供探针/报告核对「找到资源 / 动作启动 / 参数改变」。 */
    async playMotion(name, state) {
      const nm = String(name == null ? '' : name);
      const keys = String(state == null ? '' : state).split(',')[0].trim();
      if (!keys) return false;
      /* 槽位键通常是 Character label（纳美西丝SR），而 PlayCharAnim 的 Arg1 可能写
       * 显示名（纳美西丝）——先按名字/显示名承接；多候选时优先「模型确有该 motion」的。 */
      const slot = this._resolveMotionSlot(nm, keys);
      if (slot?._visualReady && !slot.model && !slot._loadingPrimary) {
        await this._playMotionNow(slot, keys);
        return false;
      }
      if (!slot || !slot.model) {
        const key = slot ? slot.name : nm;
        this._pendingMotion.set(key, { state: keys, at: this._motionNow(), requested: nm });
        this._motionRecord({ name: key, requested: nm, state: keys, phase: 'queued',
          reason: slot ? 'model-loading' : 'slot-missing' });
        return true;   // 已登记，模型就绪后重放（官方也是 Load 完才执行命令）
      }
      const res = await this._playMotionNow(slot, keys);
      return res.ok;
    }

    /** PlayCharAnim 目标 → 当前槽位实例：精确名 → 显示名 → 去品质后缀唯一匹配。
     *  同显示名多候选时优选「当前模型确有该 motion」的那个（否则落 SP 这类无动作形态）。 */
    _resolveMotionSlot(name, keys) {
      const nm = String(name || '');
      if (!nm) return null;
      const direct = this.slots.get(nm);
      if (direct) return direct;
      const want = String(keys || '').toLowerCase();
      const hits = [];
      for (const s of this.slots.values()) {
        if (!s) continue;
        const disp = String(s.displayName || '');
        const tdisp = String((s.target && (s.target.display || s.target.script)) || '');
        const hit = s.name === nm || disp === nm || tdisp === nm
          || namesMatchSpeaker(nm, s.name);
        if (hit) hits.push(s);
      }
      if (!hits.length) return null;
      if (hits.length === 1) return hits[0];
      const withMotion = hits.filter((s) => this._slotHasMotion(s, want));
      return withMotion.length ? withMotion[0] : hits[0];
    }

    /** 该槽当前模型的 motion basename 集合（同步，从 definitions 读）。 */
    _slotMotionNames(slot) {
      const m = slot && slot.model;
      const mm = m && m.internalModel && m.internalModel.motionManager;
      const defs = mm && mm.definitions;
      const set = new Set();
      if (defs && typeof defs === 'object') {
        for (const g of Object.keys(defs)) {
          if (!Array.isArray(defs[g])) continue;
          for (const it of defs[g]) {
            const b = String((it && (it.File || it.file)) || '').split('/').pop()
              .replace(/\.motion3\.json$/i, '').toLowerCase();
            if (b) set.add(b);
          }
        }
      }
      return set;
    }

    _slotHasMotion(slot, want) {
      try { return this._slotMotionNames(slot).has(String(want || '').toLowerCase()); }
      catch (_) { return false; }
    }

    /** 裸别名候选：剧本 label 无精确 Character 条目时（如「纳美西丝」），
     *  catalog 里「去品质后缀」相同的多个形态可能只有某个形态带当前 motion
     *  （纳美西丝SP 无 motion，纳美西丝SR 有 NTP）。**只在「播放动作且当前模型
     *  没有该 motion」这一层启用**，不改全局角色映射表；选中结果写内部日志。 */
    async _findAliasMotionModel(slot, want) {
      const alias = slot && slot.target && slot.target.alias;
      if (!alias) return null;
      const bare = String(slot.name || alias.requested || '').replace(/(SSR|SR|SP|UR)$/i, '');
      const cands = Object.keys(this.characters || {}).filter((k) => {
        if (k === alias.matched) return false;
        return String(k).replace(/(SSR|SR|SP|UR)$/i, '') === bare;
      });
      if (!cands.length) return null;
      for (const key of cands) {
        const target = this.resolve(key);
        if (!target || !target.live2dModel3) continue;
        const defs = await this._motionDefsFor(target.live2dModel3);
        if (defs && defs.has(String(want).toLowerCase())) {
          return { key, target, candidates: [alias.matched, ...cands] };
        }
      }
      return null;
    }

    /** model3 的 motion basename 集合（异步 fetch 一次并缓存；只对候选模型使用）。 */
    _motionDefsFor(model3Url) {
      if (!this._motionDefsCache) this._motionDefsCache = new Map();
      const url = String(model3Url || '');
      if (!url) return Promise.resolve(null);
      if (!this._motionDefsCache.has(url)) {
        this._motionDefsCache.set(url, (async () => {
          try {
            const r = await fetch(url);
            if (!r.ok) return null;
            const j = await r.json();
            const set = new Set();
            const groups = ((j.FileReferences || {}).Motions) || {};
            for (const arr of Object.values(groups)) {
              for (const it of arr || []) {
                const b = String((it && (it.File || it.file)) || '').split('/').pop()
                  .replace(/\.motion3\.json$/i, '').toLowerCase();
                if (b) set.add(b);
              }
            }
            return set;
          } catch (_) { return null; }
        })());
      }
      return this._motionDefsCache.get(url);
    }

    /** 只给「播放动作选模型」用：把槽位换到带该 motion 的同名形态实例。
     *  先挂新模型再拆旧的；新模型加载失败则原样回退（旧模型一直没摘）。 */
    async _swapSlotModelForMotion(slot, target, want) {
      const app = this.app;
      if (!app || !slot || !target || !target.live2dModel3) return false;
      const old = {
        model: slot.model, app: slot.app, live2d: slot.live2d,
        target: slot.target, visualPath: slot.visualPath,
        fadeFx: slot._fadeFx, rampFx: slot._rampFx, materialFx: slot._materialFx, alphaTo: slot._alphaTo,
        artBox: slot._artBox, frameAspect: slot.frameAspect,
      };
      try { this._dropScanFilter(slot); } catch (_) {}
      if (slot._fadeRaf) { cancelAnimationFrame(slot._fadeRaf); slot._fadeRaf = 0; }
      if (slot._fadeHold) { clearTimeout(slot._fadeHold); slot._fadeHold = 0; }
      slot.model = null; slot.app = null; slot.live2d = false;
      slot._fadeFx = null; slot._rampFx = slot._materialFx = null; slot._scanFx = null;
      slot._alphaTo = null; slot._artBox = null; slot.frameAspect = 0;
      slot._visualReady = false;
      const ok = await this._mountLive2d(slot, target.live2dModel3);
      if (this.slots.get(slot.name) !== slot) {
        if (old.model && !old.model.destroyed) {
          if (old.model.__clipGfx) old.model.__clipGfx.destroy();
          old.model.mask = null;
          old.model.destroy();
        }
        return false;
      }
      if (!ok) {
        slot.model = old.model; slot.app = old.app; slot.live2d = old.live2d;
        slot.target = old.target; slot.visualPath = old.visualPath;
        slot._fadeFx = old.fadeFx; slot._rampFx = old.rampFx; slot._materialFx = old.materialFx;
        slot._alphaTo = old.alphaTo; slot._artBox = old.artBox;
        slot.frameAspect = old.frameAspect; slot._visualReady = true;
        return false;
      }
      /* 新模型成功：摘掉旧模型（含它的 mask/clip 图元），保留槽位/相机位置 */
      if (old.model) {
        try {
          if (old.model.__clipGfx) {
            app.stage.removeChild(old.model.__clipGfx);
            old.model.__clipGfx.destroy();
            old.model.__clipGfx = null;
          }
          app.stage.removeChild(old.model);
          old.model.mask = null;
          old.model.destroy();
        } catch (_) {}
      }
      slot.target = target;
      slot.visualPath = target.live2dModel3 || '';
      slot.el.dataset.mapSrc = target.src || 'unmapped';
      slot._shown = true;
      this._layoutSlot(slot);
      this._restoreExpr(slot);
      slot._alphaTo = null;
      this._applyLive2dLook(slot, { alpha: 1 });
      slot._visualReady = true;
      slot._realVisual = 'model';
      slot._visualFallback = 'model';
      (slot._modelSwaps || (slot._modelSwaps = [])).push({
        from: (old.target && old.target.live2dModel3) || '',
        to: target.live2dModel3, reason: 'motion', motion: String(want || ''),
        at: this._motionNow(),
      });
      return true;
    }

    _motionNow() {
      return (globalThis.performance && typeof performance.now === 'function')
        ? performance.now() : Date.now();
    }

    _motionRecord(rec) {
      rec.t = this._motionNow();
      this._motionHistory.push(rec);
      if (this._motionHistory.length > 400) {
        this._motionHistory.splice(0, this._motionHistory.length - 400);
      }
    }

    /** 实际播放（模型就绪时、或 flush 暂存时调用）。
     *  opts.allowAlias=false 用于「换模型后重放」避免递归。 */
    async _playMotionNow(slot, keys, opts = {}) {
      const m = slot && slot.model;
      const isCurrent = () => this.slots.get(slot.name) === slot && slot.model === m;
      if (!slot) return this._motionDone(slot, keys, { ok: false, reason: 'no-model' });
      /* 每次命令先清掉上一条命令的回退痕迹，只让本命令的回退被 _motionDone 记录。 */
      if (slot) slot._motionFallbackFrom = null;
      const model3 = this._slotModel3Url(slot) || this.resolve(slot.name)?.live2dModel3;
      const official = await this._officialMotionTable(model3);
      if (!isCurrent()) return { ok: false };
      if (official && !official.states.includes(keys)) {
        return this._motionDone(slot, keys, { ok: false, reason: 'not-in-official-motion-table',
          candidates: official.states, source: official.table });
      }
      if (!m) return this._motionDone(slot, keys, { ok: false, reason: 'static-fallback' });
      const want = String(keys).toLowerCase();
      const mm = m.internalModel && m.internalModel.motionManager;

      /* ⓪ B-04 权威动作优先：官方 animationData 导出的 motion3（manifest authoritative=true）
       * 按「state + 角色 label→model3 stem」命中。命中并成功启动后**不再**走 model3 定义；
       * 未命中（该 state 无权威导出 / motionPriority='model3-first'）→ 原路径。
       * 权威文件缺失/坏 → `_playAuthoritativeMotion` 记 slot._motionFallbackFrom 后返回
       * null，继续 model3 路径（不许静默吞回退）。 */
      const motionPriority = this._motionPriorityMode();
      if (motionPriority === 'authoritative') {
        const auth = await this._playAuthoritativeMotion(slot, keys, official?.clips?.[keys]);
        if (!isCurrent()) return { ok: false };
        if (auth) return this._motionDone(slot, keys, auth);
      }
      if (official && slot._officialMotionModel === m) mm?.stopAllMotions();

      /* ① 模型本身按 state 名分组时直接走（保留旧路径，但要等 Promise 的真值） */
      try {
        if (typeof m.motion === 'function') {
          if (await Promise.resolve(m.motion(keys))) {
            return this._motionDone(slot, keys, { ok: true, method: 'model.motion' });
          }
        }
      } catch (_) {}

      /* ② 真值路径：definitions[group][i].File = motions/<state>.motion3.json
       *    顺带收集全部备选 basename（找不到时写进报告，便于识别 mianju_on/off 这类近似） */
      const candidates = [];
      let found = null;
      try {
        const defs = mm && mm.definitions;
        if (defs && typeof defs === 'object') {
          for (const group of Object.keys(defs)) {
            const list = defs[group];
            if (!Array.isArray(list)) continue;
            for (let i = 0; i < list.length; i++) {
              const file = String((list[i] && (list[i].File || list[i].file)) || '');
              const base = file.split('/').pop().replace(/\.motion3\.json$/i, '');
              if (base) candidates.push(base);
              if (!found && base.toLowerCase() === want) found = { group, i, base };
            }
          }
        }
      } catch (_) {}
      if (found) {
        /* 同一动作连发必须**停层再播**（不是吞掉）。
         * 真值：`Utage.AdvCommandPlayCharAnim.DoCommand → ChangeAnimationState →
         * AdvGraphicObjectLive2D.PlayAnimation`，在 `Live2DMotions.animationData` 查 clip 后
         * `CubismMotionController.PlayAnimation(clip, 0, 3, 0, 1.0)` —— 每次命令都重新
         * 从 0 播放（取证见 tools/dump_live2d_motions.py 文件头 ①②③，graphic.txt:10928-10966）。
         * 旧实现把 vendor（pixi-live2d-display）`MotionManager.reserve` 的「同一动作拒绝
         * 重复启动」当成官方语义，直接返回 already-playing —— 同动作连发被吞。
         * vendor 的 `MotionState` 没有 stop(group,index)；停层的公开入口是
         * `motionManager.stopAllMotions()`（内部 `_stopAllMotions() + state.reset()`），
         * 之后 `startMotion(group,i,NORMAL)` 就能重新 reserve/启动。
         * `slot._motionRestarts` 记强制重播次数，供探针断言（B-03）。 */
        try {
          const st = mm && mm.state;
          if (st && typeof st.isActive === 'function' && st.isActive(found.group, found.i)) {
            let restarted = false;
            try {
              if (mm && typeof mm.stopAllMotions === 'function') mm.stopAllMotions();
            } catch (_) {}
            try {
              if (mm && typeof mm.startMotion === 'function'
                  && await Promise.resolve(mm.startMotion(found.group, found.i, 2))) {
                restarted = true;
              }
            } catch (_) {}
            if (!restarted) {
              /* 停层后启动失败：回退到原有 model.motion 路径（vendor 的 reserve 此时已 reset） */
              try {
                if (typeof m.motion === 'function'
                    && await Promise.resolve(m.motion(found.group, found.i))) {
                  restarted = true;
                }
              } catch (_) {}
            }
            if (restarted) {
              slot._motionRestarts = (slot._motionRestarts || 0) + 1;
              return this._motionDone(slot, keys, { ok: true, method: 'restart', restart: true });
            }
            /* 停层/重播都失败才退回原语义（保留返回 true，与官方「命令已消费」一致） */
            return this._motionDone(slot, keys, { ok: true, method: 'already-playing' });
          }
        } catch (_) {}
        try {
          if (await Promise.resolve(m.motion(found.group, found.i))) {
            return this._motionDone(slot, keys, { ok: true, method: `motion[${found.group}][${found.i}]` });
          }
        } catch (_) {}
        try {
          if (mm.startMotion && await Promise.resolve(mm.startMotion(found.group, found.i, 2))) {
            return this._motionDone(slot, keys, { ok: true, method: `startMotion[${found.group}][${found.i}]` });
          }
        } catch (_) {}
      }

      /* ②b 裸别名形态启发式（只服务「播放动作选模型」）：当前模型没有该 motion 时，
       * 在 catalog 里同去后缀的形态中找**确实带该 motion** 的模型，换模型后重放。
       * 例：M04005 的 NTP 目标若落到纳美西丝SP（无 motion）→ 换到纳美西丝SR（有 NTP）。 */
      if (opts.allowAlias !== false) {
        const alt = await this._findAliasMotionModel(slot, keys);
        if (alt && isCurrent() && await this._swapSlotModelForMotion(slot, alt.target, keys)) {
          const res = await this._playMotionNow(slot, keys, { allowAlias: false });
          res.alias = {
            requested: slot.name, candidates: alt.candidates, picked: alt.key,
            model3: alt.target.live2dModel3, motion: keys,
          };
          if (slot._lastMotion) slot._lastMotion.alias = res.alias;
          const last = this._motionHistory[this._motionHistory.length - 1];
          if (last) last.alias = res.alias;
          return res;
        }
      }

      if (motionPriority === 'model3-first') {
        const auth = await this._playAuthoritativeMotion(slot, keys, official?.clips?.[keys]);
        if (!isCurrent()) return { ok: false };
        if (auth) return this._motionDone(slot, keys, auth);
      }

      /* ③ 表情兜底（同样要看 Promise 真值） */
      try {
        if (typeof m.expression === 'function') {
          if (await Promise.resolve(m.expression(keys))) {
            return this._motionDone(slot, keys, { ok: true, method: 'expression' });
          }
        }
      } catch (_) {}

      const uniq = [...new Set(candidates)];
      return this._motionDone(slot, keys, {
        ok: false,
        reason: uniq.length ? 'not-found' : 'no-definitions',
        candidates: uniq.slice(0, 12),
      });
    }

    async _officialMotionTable(model3Url) {
      if (!model3Url) return null;
      this._motionStatesPromise ??= fetch('data/portrait/motion_states.json')
        .then(response => {
          if (!response.ok) throw new Error('Motion index unavailable');
          return response.json();
        })
        .then(data => new Map(Object.entries(data?.models || {})
          .map(([name, model]) => [name.toLowerCase(), model])))
        .catch(() => {
          this._motionStatesPromise = null;
          return new Map();
        });
      const stem = model3Url.replace(/\/[^/]*$/, '').split('/').pop();
      const models = await this._motionStatesPromise;
      return models.get(stem.toLowerCase()) || null;
    }

    /** 全局动作导出索引（`assets/portrait/motions_index.json`，tools/dump_live2d_motions.py
     *  生成）：先读这一个文件判断该模型有没有本地导出，避免对 460+ 角色逐个 404 探测
     *  （404 会在控制台留报错，破坏探针的零报错断言）。索引缺失时视为没有任何导出。 */
    _motionExportIndex() {
      if (!this._motionExportIndexP) {
        this._motionExportIndexP = (async () => {
          try {
            const r = await fetch('assets/portrait/motions_index.json');
            if (!r.ok) return {};
            const j = await r.json();
            return (j && j.stems && typeof j.stems === 'object') ? j.stems : {};
          } catch (_) { return {}; }
        })();
      }
      return this._motionExportIndexP;
    }

    /** 本地导出动作清单（`<model3Dir>/motions/manifest.json`，由
     *  tools/dump_live2d_motions.py 生成）。只对索引里登记过的模型取，且缓存一次。 */
    async _localMotionManifest(model3Url) {
      if (!this._localMotionManifests) this._localMotionManifests = new Map();
      const url = String(model3Url || '');
      if (!url) return null;
      if (!this._localMotionManifests.has(url)) {
        this._localMotionManifests.set(url, (async () => {
          try {
            const stem = url.replace(/\/[^/]*$/, '').split('/').pop() || '';
            const index = await this._motionExportIndex();
            if (!stem || !index[stem]) return null;
            const base = url.replace(/[^/]*$/, '');
            const r = await fetch(base + 'motions/manifest.json');
            if (!r.ok) return null;
            const j = await r.json();
            return (j && j.items && typeof j.items === 'object') ? j.items : null;
          } catch (_) { return null; }
        })());
      }
      return this._localMotionManifests.get(url);
    }

    /** B-04：本实例当前的动作优先级。'authoritative'（默认）= 权威 animationData
     *  motion3 优先；'model3-first' = 旧口径（model3 Motions 优先，本地导出只兜底）。 */
    _motionPriorityMode() {
      const v = this.motionPriority != null ? this.motionPriority
        : (StoryPortrait.motionPriority || 'authoritative');
      return v === 'model3-first' ? 'model3-first' : 'authoritative';
    }

    _slotModel3Url(slot) {
      const t = slot && slot.target;
      const u = (t && t.live2dModel3) || (slot && slot.visualPath) || '';
      return /\.model3\.json$/i.test(String(u)) ? String(u) : '';
    }

    /** manifest 命中：按「state + 角色(label→model3 stem)」从本地导出清单取条目。 */
    async _manifestEntry(slot, keys) {
      const model3 = this._slotModel3Url(slot);
      if (!model3) return null;
      const items = await this._localMotionManifest(model3);
      if (!items) return null;
      const want = String(keys || '').toLowerCase();
      const entry = items[want];
      if (!entry?.file || entry.authoritative === false) return null;
      return { model3, base: model3.replace(/[^/]*$/, ''), entry, want };
    }

    /** 权威 motion3 文件体检：缺失 / 坏 JSON / 无 Curves 都算不可用（返回原因，不静默）。 */
    async _authoritativeMotionFileStatus(hit) {
      const url = hit.base + hit.entry.file;
      if (!this._authoritativeMotionFiles) this._authoritativeMotionFiles = new Map();
      if (!this._authoritativeMotionFiles.has(url)) {
        this._authoritativeMotionFiles.set(url, (async () => {
          try {
            const r = await fetch(url);
            if (!r.ok) return { ok: false, reason: 'http-' + r.status, url };
            const txt = await r.text();
            let j = null;
            try { j = JSON.parse(txt); } catch (_) {}
            if (!j || !Array.isArray(j.Curves) || !j.Curves.length) {
              return { ok: false, reason: j ? 'no-curves' : 'bad-json', url };
            }
            return { ok: true, url, curves: j.Curves.length,
              duration: Number((j.Meta || {}).Duration) };
          } catch (e) {
            return { ok: false, reason: 'fetch-error:' + String((e && e.message) || e), url };
          }
        })());
      }
      return this._authoritativeMotionFiles.get(url);
    }

    /** B-04 权威优先：manifest 里 authoritative=true 的 state 命中并启动成功 →
     *  method='authoritative'、authoritative=true。文件缺失/坏 → 记
     *  slot._motionFallbackFrom（{from:'authoritative',reason,file,url}）+ 回退日志，
     *  返回 null 让调用方继续 model3 路径（`_lastMotion.fallbackFrom` 会带上它）。 */
    async _playAuthoritativeMotion(slot, keys, clip) {
      const model = slot.model;
      const hit = await this._manifestEntry(slot, keys);
      if (!hit) return null;
      const st = await this._authoritativeMotionFileStatus(hit);
      if (this.slots.get(slot.name) !== slot || slot.model !== model) return null;
      if (!st || !st.ok) {
        const info = {
          from: 'authoritative', reason: (st && st.reason) || 'no-file',
          file: hit.entry.file, url: hit.base + hit.entry.file,
          state: String(keys || ''), label: (slot && slot.name) || '',
          at: this._motionNow(),
        };
        if (slot) slot._motionFallbackFrom = info;
        this._motionFallbackLog.push(info);
        if (this._motionFallbackLog.length > 100) this._motionFallbackLog.shift();
        this._motionRecord({
          name: slot && slot.name, state: keys, phase: 'fallback',
          reason: 'authoritative-unusable', file: info.file,
          fallbackFrom: 'authoritative', detail: info.reason,
        });
        return null;
      }
      const res = await this._playManifestMotion(slot, hit, clip);
      if (res) {
        res.authoritative = true;
        if (res.local) res.local.fileStatus = { ok: true, curves: st.curves, duration: st.duration };
      } else if (slot) {
        slot._motionFallbackFrom = {
          from: 'authoritative', reason: 'start-failed',
          file: hit.entry.file, url: hit.base + hit.entry.file,
          state: String(keys || ''), label: slot.name || '', at: this._motionNow(),
        };
        this._motionRecord({ name: slot.name, state: keys, phase: 'fallback',
          reason: 'authoritative-start-failed', file: hit.entry.file });
      }
      return res;
    }

    /** 把权威 manifest 条目动态补到 motionManager 定义并播放。
     *  与 model3 定义路径同一套「同动作连发 = 停层再播」语义（官方 PlayAnimation
     *  每次命令都从 0 重播，见 _playMotionNow 里 found 分支的取证注释）。 */
    async _playManifestMotion(slot, hit, clip) {
      const m = slot && slot.model;
      if (!m) return null;
      const mm = m.internalModel && m.internalModel.motionManager;
      if (!mm) return null;
      const entry = hit.entry;
      const method = 'authoritative';
      const local = {
        file: entry.file,
        authoritative: entry.authoritative !== false,
        source: entry.source || '',
        stateSource: entry.stateSource || null,
        overlap: entry.overlap || null,
        sha1: entry.sha1 || '',
        manifest: hit.base + 'motions/manifest.json',
        stem: (hit.model3.replace(/\/[^/]*$/, '').split('/').pop() || ''),
        state: hit.want,
        clip: clip || null,
      };
      try {
        const defs = (mm.definitions = mm.definitions || {});
        if (!Array.isArray(defs[''])) defs[''] = [];
        if (!mm.motionGroups) mm.motionGroups = {};
        if (!Array.isArray(mm.motionGroups[''])) mm.motionGroups[''] = [];
        let idx = -1;
        for (let i = 0; i < defs[''].length; i++) {
          const f = String((defs[''][i] && (defs[''][i].File || defs[''][i].file)) || '');
          if (f === entry.file) { idx = i; break; }
        }
        if (idx < 0) {
          defs[''].push({ File: entry.file, FadeInTime: 0.2, FadeOutTime: 0.2 });
          idx = defs[''].length - 1;
        }
        if (clip || slot._officialMotionModel === m) {
          const motion = await mm.loadMotion('', idx);
          if (!motion || this.slots.get(slot.name) !== slot || slot.model !== m) return null;
          if (clip?.fade) {
            motion.setFadeInTime(clip.fade.fadeIn);
            motion.setFadeOutTime(clip.fade.fadeOut);
          }
          if (typeof clip?.loop === 'boolean') {
            motion.setIsLoop(clip.loop);
            motion.setIsLoopFadeIn(false);
          }
          const restart = Boolean(mm.state?.isActive('', idx));
          mm.stopAllMotions();
          if (await mm.startMotion('', idx, 3)) {
            slot._officialMotionModel = m;
            if (restart) slot._motionRestarts = (slot._motionRestarts || 0) + 1;
            return { ok: true, method, restart, local };
          }
          return null;
        }
        try {
          const st = mm.state;
          if (st && typeof st.isActive === 'function' && st.isActive('', idx)) {
            let restarted = false;
            try {
              if (mm && typeof mm.stopAllMotions === 'function') mm.stopAllMotions();
            } catch (_) {}
            try {
              if (mm && typeof mm.startMotion === 'function'
                  && await Promise.resolve(mm.startMotion('', idx, 2))) {
                restarted = true;
              }
            } catch (_) {}
            if (!restarted) {
              try {
                if (typeof m.motion === 'function'
                    && await Promise.resolve(m.motion('', idx))) {
                  restarted = true;
                }
              } catch (_) {}
            }
            if (restarted) {
              slot._motionRestarts = (slot._motionRestarts || 0) + 1;
              return { ok: true, method, restart: true, local };
            }
            return { ok: true, method, reason: 'already-playing', local };
          }
        } catch (_) {}
        try {
          if (typeof m.motion === 'function' && await Promise.resolve(m.motion('', idx))) {
            return { ok: true, method, local };
          }
        } catch (_) {}
        try {
          if (mm.startMotion && await Promise.resolve(mm.startMotion('', idx, 2))) {
            return { ok: true, method, local };
          }
        } catch (_) {}
      } catch (_) {}
      return null;
    }

    _motionDone(slot, keys, res) {
      const rec = {
        name: slot && slot.name,
        state: keys,
        ok: !!res.ok,
        reason: res.reason || '',
        method: res.method || '',
        candidates: res.candidates || [],
        /* B-04：优先级 / 权威性 / 回退来源（探针与检查器据此判定「播的是哪份真值」） */
        priority: this._motionPriorityMode(),
        authoritative: res.authoritative !== undefined
          ? !!res.authoritative
          : !!(res.local && res.local.authoritative === true),
        fallbackFrom: (slot && slot._motionFallbackFrom && slot._motionFallbackFrom.from)
          || res.fallbackFrom || null,
      };
      if (res.alias) rec.alias = res.alias;
      if (res.source) rec.source = res.source;
      if (res.local) rec.local = res.local;
      if (res.restart) rec.restart = true;
      if (slot && slot._motionFallbackFrom) {
        rec.fallback = slot._motionFallbackFrom;
        slot._motionFallbackFrom = null;
      }
      if (slot) slot._lastMotion = rec;
      this._motionRecord({
        name: slot && slot.name, state: keys,
        phase: res.ok ? 'started' : 'miss',
        reason: rec.reason, method: rec.method, candidates: rec.candidates,
        alias: res.alias || null, local: res.local || null,
        source: rec.source || null,
        priority: rec.priority, authoritative: rec.authoritative,
        fallbackFrom: rec.fallbackFrom,
      });
      return res;
    }

    /** 取该槽相关的暂存动作：精确槽名优先；否则按显示名/去后缀匹配（剧本 Arg1
     *  可能写显示名，而槽位键是 Character label，如「纳美西丝」↔「纳美西丝SR」）。 */
    _takePendingMotion(slot) {
      if (!slot) return null;
      let key = slot.name;
      let pend = this._pendingMotion.get(key) || null;
      if (!pend && this._pendingMotion.size) {
        for (const [k, v] of this._pendingMotion) {
          const req = (v && v.requested != null) ? v.requested : k;
          if (namesMatchSpeaker(req, slot.name) || namesMatchSpeaker(k, slot.name)) {
            pend = v; key = k; break;
          }
        }
      }
      if (!pend) return null;
      this._pendingMotion.delete(key);
      return pend;
    }

    /** 模型/静态图就绪后重放暂存动作（只影响当前槽位实例）。 */
    _flushPendingMotion(slot) {
      if (!slot) return;
      const pend = this._takePendingMotion(slot);
      if (!pend) return;
      this._playMotionNow(slot, pend.state).catch(() => {});
    }

    /** 只告诉口型「现在谁在说话」，**不动明暗**。
     *  工坊（creator.js）自己算压暗、自己推 dark，不该走 focusSpeaker 去抢它的 dark；
     *  但口型必须知道说话人 —— 否则 _speakerSet 一直是 false，语音响度是全局的，
     *  台上所有立绘会跟着一起张嘴。旁白（传空）→ parts 为空 → 全场闭嘴。 */
    setLipSpeaker(rawName) {
      const s = rawName && !/^\d+$/.test(String(rawName).split('|')[0]) ? String(rawName) : '';
      this._speaker = s;
      this._speakerSet = true;
    }

    /** 多立绘时的说话人高亮：非说话者压暗（官方 AVG 行为）。
     *  单人台 / 无说话人时回到剧本 Tween isDark 的显式明暗。 */
    focusSpeaker(rawName, noGrayOut = []) {
      this.setLipSpeaker(rawName);
      this._noGrayOut = (Array.isArray(noGrayOut) ? noGrayOut : String(noGrayOut || '').split(','))
        .map((s) => String(s).trim()).filter(Boolean);
      this._applyFocusDark();
    }

    /** 说话人高亮（官方 GrayOutController，B-06）。
     *  官方**不按人数分叉**：单人站场也参与 —— 说话人/ noGrayOut → white + ×1 +
     *  order+100；其余 → subColor #7F7F7F（×0.5）+ ×0.99。
     *  旧实现的 `multi = slots.length >= 2` 门让单人镜头从不压暗。保留两条例外：
     *    · noGrayOut 名单（Text Arg22）恒亮；
     *    · 旁白/无 speaker（parts 为空）→ 回剧本 Tween isDark 的显式明暗。
     *  注：官方引擎 `_e(characterLabel)` 对旁白会把全场落到 subColor；本仓按
     *  审查任务要求保留「旁白不压暗」（视觉上旁白通常是镜头叙述，无台词对象）。 */
    _applyFocusDark() {
      const list = [...this.slots.entries()];
      /* 支持 "显示名|立绘label" 复合键（秘书|白区工作人员男） */
      const parts = String(this._speaker || '').split('|').map((s) => s.trim()).filter(Boolean);
      const focus = parts.length > 0;
      for (const [name, slot] of list) {
        const explicit = !!slot.darkExplicit;
        let dark = explicit;
        if (focus) dark = !parts.some((p) => namesMatchSpeaker(p, name));
        if (this._noGrayOut.some((p) => namesMatchSpeaker(p, name))) dark = false;
        /* 说话人 order+100（非说话人 0）—— 显示 zIndex 由 _layoutSlot 的
         * _displayOrder 带上（排序带/呈现画布分组仍用 _portraitOrder，不串层）。 */
        const wantOffset = (focus && !dark) ? OFFICIAL_ORDER_OFFSET : 0;
        const offChanged = (Number(slot._orderOffset) || 0) !== wantOffset;
        if (offChanged) slot._orderOffset = wantOffset;
        this._setSlotDark(slot, dark);
        /* dark 未变但偏移变了（例如 noGrayOut 名单变化）也要重排一次。 */
        if (offChanged) {
          this._layoutSlot(slot);
          if (slot.model) this._fitLive2d(slot);
        }
      }
    }

    _setSlotDark(slot, dark) {
      if (!slot || !!slot.dark === !!dark) return;
      slot.dark = !!dark;
      if (slot.el) slot.el.classList.toggle('dark', !!dark);
      if (slot._charaHolo) slot._charaHolo.setDark(!!dark);
      if (slot.model) slot.model.filters = this._composeFilters(slot);
      /* 官方 GrayOut 的 0.99 缩放会同时改画布大小和中心位置（见 _officialGeom），
       * 所以明暗切换要重排一次；Live2D 还要重投影模型。 */
      this._layoutSlot(slot);
      if (slot.model) this._fitLive2d(slot);
    }

    _applyState(name, st) {
      const slot = this.slots.get(name);
      if (!slot) return;
      const pos = st.pos || '中';
      slot.pos = POS_MAP[pos] || 2;   // 兼容老的 1/2/3 口径
      slot.layer = st.layer || pos;   // Utage layerName：位置与 z 序的真值
      slot.order = st.order;
      /* 换层移动（relocate → MoveToTarget）期间 localX/localY 由移动 rAF 持有。
       * paintCharas → setStage 是异步队列，必然抢在 rAF 第一帧之后再来一次
       * _applyState；这时若照抄 st 里的旧起点，角色会被拽回起点、整段滑动变瞬跳。 */
      if (!slot._move) {
        slot.localX = Number(st.localX) || 0;
        slot.localY = Number(st.localY) || 0;
      }
      /* 官方显示尺寸 = RenderRect×RenderTextureScale×Scale（_syncUtageXform 统一算）。
       * 这里**不要**再用 st.scale 除 0.29 覆盖一遍 —— 那条旧路径只看 Scale，
       * 会把行裁者一代（RenderRect 1288）压回 0.62 倍。 */
      this._syncUtageXform(name, slot);
      /* 显式 isDark（Tween）存一份；生效值可能被说话人高亮覆盖 */
      slot.darkExplicit = st.darkExplicit !== undefined ? !!st.darkExplicit : !!st.dark;
      slot.dark = !!st.dark;
      /* ⚠️ 这里**不能**再整体赋值 `slot.el.className = ...`。
       * 踩过的坑：`_applyState` 会拿着 `setStage()` 那一刻的 **map 快照**在队列里
       * 异步重跑，于是「applyEffect 挂上 fx-comm」之后又被一次（旧 map 的）
       * `_applyState` 推平 —— 而且没有后续 paintCharas 把它加回来，
       * 表现为染色时有时无（2026-09-30 实测竞态）。
       * 改成定向 toggle：只动自己负责的那几个类，外部管理的（fx-comm / has-img /
       * fx-holo…）一律不碰。 */
      const cl = slot.el.classList;
      cl.add('chara', 'live2d-slot');
      if (slot._visualReady && !slot._exiting) cl.add('enter');
      /* 登场淡入参数（官方 fadeTime/delay，缺省 0.2s/0.04s，IL 见 css/avg-stage.css
       * 的 .chara.enter 注释）：--in-dur/--in-delay 只在建槽那一刻被动画消费，
       * 这里幂等重设；slot.fadeDur/fadeDelay 供 Live2D 的 _applyLive2dLook 用 */
      if (st.fade != null) {
        slot.el.style.setProperty('--in-dur', st.fade + 's');
        slot.fadeDur = st.fade;
      }
      if (st.fadeDelay != null) {
        slot.el.style.setProperty('--in-delay', st.fadeDelay + 's');
        slot.fadeDelay = st.fadeDelay;
      }
      for (const cls of Object.values(POS_CLASS)) {
        cl.toggle(cls, cls === (POS_CLASS[slot.pos] || 'pos-2'));
      }
      cl.toggle('dark', !!st.dark);
      cl.toggle('live2d', !!slot.live2d);
      /* fx-comm 由 UtageStage 的 applyEffect/_clearComm 负责；这里只在状态位为真时
       * 兜底补一次（槽位被重建时用得上），绝不主动摘。扫描线风味同理。 */
      if (st.comm) { cl.add('fx-comm'); this.setHolo(slot, true); }
      /* D2：瞬态 commColor 是 slot 上的状态（AddEffect 挂、首次 Text 清）；槽位重建
       * 时若 charas 状态位还在，补挂一次（永不在这里主动清 —— 官方等到翻页才归一）。 */
      if (st.commTransient) this.setCommTransient(slot, true);
      if (st.scanFlavor) {
        /* Live2D 的扫描线不会建 .fx-scan，旧条件会每次 repaint 都重跑 setScan
         * 把 alpha 淡入重置；有 _scanFx 就说明已经在跑。 */
        if (slot.scanFlavor !== st.scanFlavor || (!slot._scanEl && !slot._scanFx)) {
          this.setScan(slot, st.scanFlavor);
        }
      }
      slot.alpha = st.alpha ?? 1;
      slot.el.style.opacity = String(slot.alpha);
      this._layoutSlot(slot);
      // Live2D 在共享画布里，CSS 的 opacity/filter 够不着，改在模型上做
      if (slot.model) {
        this._fitLive2d(slot);
        this._applyLive2dLook(slot, st);
      }
      if (st.expr) this.setExpression(name, st.expr);
    }

    _removeSlot(name) {
      const slot = this.slots.get(name);
      if (!slot) return;
      this.slots.delete(name);
      slot.soundOnly?.destroy();
      clearTimeout(slot._visualTimer);
      /* B-05：无静态后备的让位计时器随槽位一起掐（换本/换人后不许再放行别人的旧人） */
      if (slot._handoffTimer) { clearTimeout(slot._handoffTimer); slot._handoffTimer = 0; }
      slot._handoffHold = false;
      slot._resolveVisual();
      this._cancelSwapOutFor(slot);
      this._flushSwapOut(name);
      this._clearExprSeq(slot);
      this._pendingExpr.delete(name);
      /* 冷加载动作的暂存请求随角色实例销毁/换人作废 */
      this._pendingMotion.delete(name);
      if (slot._rampEl) { slot._rampEl.remove(); slot._rampEl = null; }
      this._dropRampMask(slot);   // 暗角 mask 随模型销毁
      if (slot._exitTimer) { clearTimeout(slot._exitTimer); slot._exitTimer = null; }
      slot._exiting = null;
      /* 换层移动/补间跟随的 rAF 一并停：槽位都没了，回调里再 _layoutSlot 就是空转 */
      if (slot._moveRaf) { cancelAnimationFrame(slot._moveRaf); slot._moveRaf = 0; }
      slot._move = null;
      slot._follows = 0;
      if (this._followers) this._followers.delete(slot);
      this._teardownLive2d(slot);
      /* 对象销毁 = 官方材质回到 prefab 初值：暂存的暗角参数一并清掉，
       * 同名角色再登场时由 Character 表 MaskHeight + 新命令重新给。 */
      if (this._rampPrefs) this._rampPrefs.delete(name);
      this._charMaterials.delete(name);
      /* B-07：角色对象销毁 = 官方材质没了 → 未建槽时记下的批量材质待办也一并作废
       * （同名角色再登场是新对象，不应继承上一个对象的材质）。 */
      if (this._pendingCharShader) {
        for (const [prop, rec] of [...this._pendingCharShader]) {
          if (!rec.names || !rec.names.delete(name)) continue;
          if (!rec.names.size) this._pendingCharShader.delete(prop);
        }
      }
      globalThis.UtagePostFX?.release(slot.visual);
      /* 扫描线滤镜/克隆层随槽位一起清（否则 _scanFilters 会留下死槽） */
      this._removeScanEl(slot);
      slot.el.remove();
    }

    status() {
      return {
        enabled: this.enabled,
        chars: Object.keys(this.characters).length,
        models: Object.keys(this.models).length,
        onStage: [...this.slots.keys()],
        last: this.lastStatus,
      };
    }
  }

  function pickColor(name) {
    const table = {
      幼熙: '#ffd27a',
      幼熙SSR: '#ffd27a',
      YooHee: '#ffd27a',
      YooHeeSSR: '#ffd27a',
      指挥官: '#e8b84b',
      美玲: '#9ad0ff',
      海伦: '#c0b0ff',
      寇尔芙: '#ff9ec8',
      纳美西丝: '#b0a0ff',
      闪电: '#ffe066',
    };
    for (const k of Object.keys(table)) {
      if (name.includes(k)) return table[k];
    }
    let h = 0;
    for (let i = 0; i < name.length; i++) h = (h * 31 + name.charCodeAt(i)) >>> 0;
    const hue = h % 360;
    return `hsl(${hue} 55% 58%)`;
  }

  function escapeHtml(s) {
    return String(s == null ? '' : s).replace(
      /[&<>"']/g,
      (c) =>
        ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]
    );
  }

  /* B-04：运行时动作优先级默认值（实例构造时继承；实例上 `instance.motionPriority`
   * 也可单独改，探针用它做 A/B）。'authoritative'（默认）| 'model3-first'（旧口径）。 */
  StoryPortrait.motionPriority = 'authoritative';
  const instance = new StoryPortrait();
  global.StoryPortrait = instance;
  global.StoryPortraitClass = StoryPortrait;
  global.StoryPortraitNamesMatch = namesMatchSpeaker;
  /* B-08：对外暴露表情 token 归一/推导（audit 脚本与探针按同一规则复核） */
  global.StoryPortraitExprTokenOfName = exprTokenOfName;
  global.StoryPortraitExprNormKey = exprNormKey;
  global.StoryPortraitBuildExprIndex = buildExprIndex;
  global.StoryPortraitResolveExprToken = resolveExprWithIndex;
  /* utage-stage.js 在本文件**之后**加载，这里等整页脚本就绪后再把「命名背景暗角」
   * 分支挂到 UtageStage.prototype（见 _applyNamedBgRamp；不修改该文件本身）。 */
  if (typeof setTimeout === 'function') {
    setTimeout(() => { try { instance._installBgRampPatch(); } catch (_) {} }, 0);
  }
})(typeof window !== 'undefined' ? window : globalThis);
