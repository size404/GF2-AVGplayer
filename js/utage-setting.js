/* =========================================================
 * Utage 设置表（data/utage_setting.json）—— 共享模块
 *
 * 原先这段对象字面量直接写在 index.html 的内联 <script> 里，只有那一页能用。
 * 原创工坊（create.html）同样需要它：`js/story-portrait.js` 靠 `globalThis.UTAGE`
 * 把「左/中/右」翻译成游戏真值的横向中心（0.266 / 0.5 / 0.734）与图层 z 序，
 * 没有它就会退回老的 0.17/0.5/0.83 槽位 —— 站位一眼就不像 GF2。
 *
 * 所以抽到这里作为**唯一源**，两个页面都引这一份。改设置表只改这一个地方。
 *
 * 来源：Utage AdvSettingDataManager（见 tools/build_utage_setting.py）。
 *  - layers：layerName → {Type,X,Y,Order}。**立绘/背景/物品的图层模型**。
 *    左/中/右 = Character @ X∓300 / Y=-300 / Order=190；前 = Order 191；
 *    监牢* = Order 9（在背景之后）；监牢外* = Order 300（最前）；
 *    物品* = Sprite @ Y=300 / Order=200；Bg* = Order 5~35；黑屏 = Order 210。
 *  - characters：剧本 label → {NameText(显示名), Pattern[], Scale, MaskHeight, ...}
 *  - textures / particles / params
 * 设计分辨率 = **1280×720**。两条独立实测依据：
 *   ① Texture.Scale 把 2048×1024 的背景贴图缩到 1475×737（=2048×0.72）——刚好覆盖
 *      1280×720 且略有富余；若画布是 1920×1080 则这张图盖不满，会露黑边，实机没有。
 *   ② 纯黑背景「黑」用 Scale=1500 拉一张极小的贴图 → 1500×1500 也正好覆盖 1280×720。
 * 于是 Layer.X=±300 ↔ 舞台 ±23.4% → 立绘中心 0.266 / 0.734，
 * 与 _analyze/ref/live_avg_00_small.png（实机抓屏）量到的 [0.079,0.454] / [0.575,0.983] 吻合。
 * ========================================================= */
(function (global) {
  'use strict';

  const UTAGE = {
    layers: {}, characters: {}, textures: {}, particles: {}, params: {},
    DESIGN_W: 1280, DESIGN_H: 720,
    _backgroundPixels: new Map(),
    /** 设置表的地址。放在根目录的页面用默认值即可。 */
    url: 'data/utage_setting.json',

    /* 同一图层里出现第二个角色时怎么办。
     *
     * 实测：71,923 条 Character 命令里有 **22,431 条（31.2%）** 写进的图层已经有别的角色，
     * 涉及 668/893 本剧本（`_analyze/_same_layer_probe.py`）。并存会让近三分之一的镜头
     * 两个人叠在同一个 X 上 —— 商业游戏不会这样，所以取「新角色顶掉旧角色」。
     *
     * ⚠️ 引擎侧没有找到决定性证据：
     *   · `AdvCommandCharacter.CheckDrawCharacter`（rva 0x7AAB40）只在
     *     `CharacterManager.IsContians(layerName, label)` 为真时跳过绘制 —— 按
     *     `AdvGraphicGroup.IsContians` 的实现，这拦的是**同一个 label**，不是「图层被占」。
     *   · `AdvGraphicGroup.DrawCharacter`（rva 0x77D874）里只有「已在默认层的对象
     *     ChangeLayer 到目标层」的分支，读不出替换语义。
     *   · 2D 主线实际走的是 GF2 覆写的 `AVG3DCharacterManager`（47 方法全混淆），
     *     无法反汇编。
     * 所以这是**基于统计的推断**，不是定论。要改回并存把这里设成 'coexist' 即可。 */
    SAME_LAYER: 'replace',

    layer(name) {
      return this.layers[name] || null;
    },
    /** layerName → 舞台上的横向中心（0~1）。无配置时退回 左/中/右 的老槽位。 */
    layerCenterX(name) {
      const L = this.layers[name];
      if (L && Number.isFinite(Number(L.X))) return 0.5 + Number(L.X) / this.DESIGN_W;
      const slot = POS_MAP[name];
      return slot === 1 ? 0.17 : slot === 3 ? 0.83 : 0.5;
    },
    layerOrder(name, fallback = 100) {
      const L = this.layers[name];
      return L && Number.isFinite(Number(L.Order)) ? Number(L.Order) : fallback;
    },
    /** label → 实机显示名（闪电SR → 闪电）。查不到就回原样。 */
    displayName(label) {
      const c = this.characters[label];
      return (c && c.NameText) || label || '';
    },
    /** 背景按 Texture.Scale 和 SpriteCamera 的设计尺寸绘制，不能用 cover 抹掉余量。 */
    backgroundSize(label, width, height) {
      if (width > 0 && height > 0) this._backgroundPixels.set(label, [width, height]);
      const pixels = this._backgroundPixels.get(label);
      const texture = this.textures[label];
      const scale = Number(texture?.Scale);
      if (!pixels || texture?.Type !== 'Bg' || !Number.isFinite(scale) || scale <= 0) return 'cover';
      return `${pixels[0] * scale / this.DESIGN_W * 100}% ${pixels[1] * scale / this.DESIGN_H * 100}%`;
    },
    /* Sprite 图层容器 —— **ZoomCamera 的作用范围**。
     *
     * 官方 336/336 行 ZoomCamera 的 Arg1 都是 `SpriteCamera`：那台相机渲染的是
     * 图形层（背景 / 立绘 / 粒子 / 精灵），**不包括 UI**。以前 transform 直接打在
     * `#stage` 上，而 `#avg-window`（对话框）是它的直接子元素，于是推镜头时
     * 名字牌和正文被一起放大 —— 实机不会这样。
     *
     * 所以舞台里多一层 `#stage-world`：bg / charas / cg-bars 以及所有运行时生成的
     * 图层（.fx-layer / .bg-crossfade / .fx-particle / .fx-item）都挂进去，
     * 对话框、顶栏、选项框、LOG 面板留在外面。
     *
     * 缺这个容器时退回 `#stage`（老页面 / 探针不至于崩），只是又会回到全帧缩放。 */
    world() {
      return global.document.getElementById('stage-world') || global.document.getElementById('stage');
    },

    async load() {
      try {
        const r = await fetch(this.url);
        if (!r.ok) return false;
        const d = await r.json();
        this.layers = d.layers || {};
        this.characters = d.characters || {};
        this.textures = d.textures || {};
        this.particles = d.particles || {};
        this.params = d.params || {};
        return true;
      } catch (e) { return false; }
    },
  };

  /* 文字位置词 → 老槽位号。`js/story-portrait.js` 读的是**裸标识符** POS_MAP
   * （不写 globalThis.）—— 在经典脚本里，全局对象的属性是可以当标识符解析的，
   * 但 `const` 声明只建脚本级绑定、不挂到全局对象上，跨 <script> 就看不见了。
   * 所以这里必须显式挂到 global 上（这也是 index.html 当初注释里踩过的坑）。 */
  const POS_MAP = { '左': 1, '中': 2, '右': 3, '左上': 1, '右上': 3 };

  /* 纯色背景：剧本用**名字**当开关，盘上没有对应文件 —— 唯一源，paintBg / sceneCss /
   * 检查器都必须走这一份，各自硬编码就会漂移（2026-09-29 实测：creator.js 的旧列表漏了
   * `BG_Black`，而工坊默认脚手架 `@背景 BG_Black` 因此被当图片名去取文件）。
   * 真值：全量 2224 本 stage 的 Bg 名 575 种 / 8477 次，assets/stage/png 有 573 张，
   * 对不上文件的正好只有 `BG_None_Black_01`(3017) / `黑`(69) / `白`(59) 三个；
   * 其余 4 个键是工坊侧允许手打的别名，不是数据里的名字。 */
  const SOLID_BG = {
    '黑': '#000', BG_Black: '#000', BG_None_Black: '#000', BG_None_Black_01: '#000',
    '白': '#fff', BG_white: '#fff', BG_White: '#fff',
  };

  /* 播放节奏真值 —— 官方页与工坊**共用这一份**，别再各抄一遍。
   *
   * TYPE_MS = 每字间隔 = `1 / SubtitlesSpeed`（官方 IL：
   *   `Utage.AdvConfig::GetTimeSendChar` 只剩 `1.0f / NCGHKEHDLFD()`，
   *   后者读 `AVGSetting/SubtitlesSpeed`，GF2 默认 30 字/秒 → 33.3 ms/字；
   *   见 _analyze/mech/out/Utage.AdvConfig.il.txt 与 `ENPDJDLMJFA.il.txt`）。
   *   旧值 28 ms 是经验值（≈35.7 字/秒），比官方快 ~19%。
   *
   * AUTO_GAP = 自动翻页基线 = `AutoPageWaitTime`
   *   = (1-AutoBrPageSpeed)*(max-min)+min = (1-0.5)*(2.5-0)+0 = **1.25 s**
   *   （IL：`AdvConfig::get_AutoPageWaitTime` rva=0xE273 + `.ctor` 的 `ldc.r4 2.5`；
   *   `AdvConfigSaveData::.ctor` 的 autoBrPageSpeed=0.5。旧值 1800 ms 无出处）。
   *   ⚠️ 页尾文本还要先过 `AdvPage::IsFadingOutComplete`
   *   （= 字数×每字时间 + stepSecond 1.5 s），那段尾时比 1.25 s 长，所以
   *   **有字页的实际阅停 ≈ 末字后 1.5 s**；1.25 s 只在点击补全文字后成为主约束。
   *   这两条消费者在 js/index-player.js 的 `_autoWaitMs()` / `typeText`。
   *
   * A-G10：玩家设置 `SubtitlesSpeed`（字/秒）——官方 `AdvConfigSaveData` 有此档，
   *   本仓旧实现把 33.3 ms 写死。现在 localStorage `gf2-subtitles-cps` 可覆盖，
   *   `UTAGE.setSubtitlesCps(n)` 运行时改（10..120 字/秒，默认 30）。 */
  const DEFAULT_SUBTITLES_CPS = 30;
  const SUBTITLES_CPS_KEY = 'gf2-subtitles-cps';
  function readSubtitlesCps() {
    let cps = DEFAULT_SUBTITLES_CPS;
    try {
      const raw = global.localStorage && global.localStorage.getItem(SUBTITLES_CPS_KEY);
      const n = Number(raw);
      if (Number.isFinite(n) && n > 0) cps = n;
    } catch (_) {}
    return Math.min(120, Math.max(10, cps));
  }
  const PLAY_PACE = { TYPE_MS: 1000 / readSubtitlesCps(), AUTO_GAP: 1250 };
  UTAGE.subtitlesCps = () => Math.round(1000 / PLAY_PACE.TYPE_MS);
  UTAGE.setSubtitlesCps = (cps) => {
    const n = Math.min(120, Math.max(10, Number(cps) || DEFAULT_SUBTITLES_CPS));
    PLAY_PACE.TYPE_MS = 1000 / n;
    try { global.localStorage && global.localStorage.setItem(SUBTITLES_CPS_KEY, String(n)); } catch (_) {}
    return { cps: n, typeMs: PLAY_PACE.TYPE_MS };
  };

  global.UTAGE = UTAGE;
  global.POS_MAP = POS_MAP;
  global.SOLID_BG = SOLID_BG;
  global.PLAY_PACE = PLAY_PACE;
})(typeof window !== 'undefined' ? window : globalThis);
