/* =========================================================
 * utage-stage.js —— Utage 指令引擎（UtageStage 类，gf2_tools book 全量舞台）
 * ChangeMessageWindow / Tween / Particle / SetShader* / Param 等官方指令 → 舞台效果。
 * 真值：bundle 的 Adv.setting + 实机抓屏；timeline 列语义见 tools/build_stages.py 头注释。
 * 仅 index.html 使用；2026-09-25 从 index.html 内联脚本原样拆出，加载顺序见 index-model.js 头注释。
 * ========================================================= */
/* ---------- Utage 指令引擎（gf2_tools book 全量舞台） ----------
 * 实机/剧本真值：
 *   ChangeMessageWindow: AVGWindow(对白+说话人) / AVGNarrator(旁白括号句)
 *   Tween: MoveTo / PunchPosition / ShakePosition / ScaleFrom / ScaleTo
 *   Particle: 速度线/受击/警报/枪击/通讯开始
 *   SetShaderColor: AllBgLayers|AllCharacterLayers _Color #f1d7b7 暖调
 *   SetShaderFloat: _DarkRampMask / _MaskHeight 背景压暗
 */
const WINDOW_MAP = {
  AVGWindow: 'avg', AVGPanelV2: 'avg', AVGWindowFull: 'full', AVGNarrator: 'mono',
  AVGMonologue: 'mono', AVGCg: 'cg', GF1AVGWindow: 'gf1',   // GF1 复古皮肤：独立几何（1584×228 背板）
  /* 两个「回忆」整屏面板（全量 30 / 7 次）。布局与贴图真值：
   * docs/prefabs/avg_ui/AVGRecord*.tree.json + assets/avg_ui/record/（2026-09-29）。
   * 此前没登记，`|| 'avg'` 把它们静默退成对白窗 —— 文字在，观感不对。 */
  AVGRecordPaperDialog: 'paper', AVGRecordAudioDialog: 'audio',
};
/* 纯色背景表在 js/utage-setting.js（唯一源，工坊也用那份）。
 * paintBg 和 sceneCss 必须共用它，否则 sceneCss 会把 `BG_None_Black_01` 当图片名
 * 拼出 assets/stage/png/BG_None_Black_01.png 去请求（smoke_books 里那条 png 404 就是它）。 */
const SOLID_BG = globalThis.SOLID_BG;
const POS_MAP = globalThis.POS_MAP;

/* 官方 AdvCommandWaitType（enum 0..9）与「谁等谁」的两轴模型（2026-11-17 对账）：
 *   - 指令线程只在 Default(0) / Skippable(5) / SkippableOnWaitThread(9) 上停；
 *   - PageWait(1) / InputWait(2) / Add(3) / PageWaitSkippable(6) /
 *     InputWaitSkippable(7) / AddSkippable(8) 只登记「页尾门 / 输入门」，
 *     不挡指令线程；文本先出，页尾或输入时再结算，点击可跳 {5,6,7,8}。
 *   - 空单元格不是 NoWait：`AdvCommandWithDelayBase` 族（Bg / Character / Particle /
 *     Sprite / ChangeLayer / SetShader* / Se / Bgm / Show-HideWindow / TextGroup /
 *     SetTrigger）空 → 6 PageWaitSkippable；`AdvCommandEffectBase` 族（Tween / Shake /
 *     ZoomCamera / RuleFade* / AddEffect / ImageEffect）空 → 0 Default。
 * 证据：_analyze/mech/out/Utage.AdvCommand*Base.il.txt / Utage.AdvPage.il.txt；
 * 语料见 _analyze/mech/scan_pages.py。 */
const WAIT_DEFAULT = 0, WAIT_PAGE = 1, WAIT_INPUT = 2, WAIT_ADD = 3, WAIT_NONE = 4;
const WAIT_SKIPPABLE = 5, WAIT_PAGE_SKIPPABLE = 6, WAIT_INPUT_SKIPPABLE = 7;
const WAIT_ADD_SKIPPABLE = 8, WAIT_SKIPPABLE_ON_THREAD = 9;
const THREAD_WAIT_KINDS = new Set([WAIT_DEFAULT, WAIT_SKIPPABLE, WAIT_SKIPPABLE_ON_THREAD]);
const PAGE_GATE_WAIT_KINDS = new Set([WAIT_PAGE, WAIT_INPUT, WAIT_ADD,
  WAIT_PAGE_SKIPPABLE, WAIT_INPUT_SKIPPABLE, WAIT_ADD_SKIPPABLE]);
/* 空 WaitType 的族默认：WithDelayBase → 6；EffectBase → 0。 */
const WAIT_DELAY_TYPES = new Set([
  'chara', 'chara_off', 'bg', 'bg_off', 'bgcolor', 'sprite', 'sprite_off',
  'particle', 'particle_off', 'tween_off', 'setshader', 'setshadercolor',
  'setshaderfloat', 'changelayer', 'se', 'bgm', 'textgroup', 'textgroup_off',
  'trigger',
]);
const WAIT_EFFECT_TYPES = new Set([
  'tween', 'shake', 'zoom', 'effect', 'rulefade', 'addEffect', 'add_effect',
]);
const WAIT_NAME_KIND = new Map([
  ['default', WAIT_DEFAULT], ['pagewait', WAIT_PAGE], ['inputwait', WAIT_INPUT],
  ['add', WAIT_ADD], ['nowait', WAIT_NONE], ['skippable', WAIT_SKIPPABLE],
  ['pagewaitskippable', WAIT_PAGE_SKIPPABLE], ['inputwaitskippable', WAIT_INPUT_SKIPPABLE],
  ['addskippable', WAIT_ADD_SKIPPABLE], ['skippableonwaitthread', WAIT_SKIPPABLE_ON_THREAD],
]);

/* ---------- 官方 AdvPageControllerType 枚举（A-G9：其余枚举防御性建模） ----------
 * 真值（IL，2026-11-20 复核）：
 *  · `_analyze/mech/out/Utage.AdvPageControllerType.il.txt`：字段声明顺序即值
 *    0 InputBrPage / 1 KeepText / 2 Next / 3 Input / 4 Br / 5 InputBr / 6 BrPage。
 *  · `Utage.AdvPageController.il.txt` 的三个**唯一**判据（不是按枚举名猜语义）：
 *      IsPageEndType(t)   = (t == 0 || t == 6)               → {InputBrPage, BrPage}
 *      IsWaitInputType(t) = (t == 0 || t == 3 || t == 5)     → {InputBrPage, Input, InputBr}
 *      IsBrType(t)        = (uint)(t - 4) <= 1               → {Br, InputBr}
 *      IsKeepText         = !IsPageEndType(t)（AdvPageController.Update）
 *    ⚠️ BrPage 名字里的 "Br" 是「分页」命名：IL 的 IsBrType 不含 6，这里按 IL 建模。
 *  · `Utage.AdvCommandText.il.txt` ctor：`PageCtrlType = ParseCellInt(col29, 0)`，
 *    **空 = 0 = InputBrPage**；`IsPageEnd = IsPageEndType(...)`。
 *  · 对齐表见 docs/剧情播放机制对账-页与等待门-20261117.md §1.2（同口径）。
 * 语料现状（data/stages 全量扫）：245,501 句空 = InputBrPage、13 句 `Next`，
 * 其余 5 个枚举 **0 行**。所以本表驱动后现有行为逐字节不变；新枚举只在将来数据
 * 真的出现时才有分支（探针用合成 timeline 覆盖）。
 * 注：`isKeepText` 官方在 AdvPageController 里被赋值但当前构建的调用方未消费，
 * 本仓同样只建模/暴露，不据此改变播放行为（0 行语料，不臆造视觉）。 */
const PAGE_CTRL_TYPES = Object.freeze({
  InputBrPage: Object.freeze({ name: 'InputBrPage', value: 0, isPageEnd: true, isWaitInput: true, isBr: false, isKeepText: false }),
  KeepText: Object.freeze({ name: 'KeepText', value: 1, isPageEnd: false, isWaitInput: false, isBr: false, isKeepText: true }),
  Next: Object.freeze({ name: 'Next', value: 2, isPageEnd: false, isWaitInput: false, isBr: false, isKeepText: true }),
  Input: Object.freeze({ name: 'Input', value: 3, isPageEnd: false, isWaitInput: true, isBr: false, isKeepText: true }),
  Br: Object.freeze({ name: 'Br', value: 4, isPageEnd: false, isWaitInput: false, isBr: true, isKeepText: true }),
  InputBr: Object.freeze({ name: 'InputBr', value: 5, isPageEnd: false, isWaitInput: true, isBr: true, isKeepText: true }),
  BrPage: Object.freeze({ name: 'BrPage', value: 6, isPageEnd: true, isWaitInput: false, isBr: false, isKeepText: false }),
});
const PAGE_CTRL_LIST = Object.freeze(Object.values(PAGE_CTRL_TYPES));
const PAGE_CTRL_BY_VALUE = Object.freeze(PAGE_CTRL_LIST.slice().sort((a, b) => a.value - b.value));
/* 名字解析：大小写/空格/下划线不敏感；Excel 空单元格在 build_stages 里既可能是 ''
 * 也可能是 'None'（data/stages 的 raw.PageCtrl 实测只有 'None' 与 'Next'）。 */
const PAGE_CTRL_ALIASES = new Map([
  ['inputbrpage', PAGE_CTRL_TYPES.InputBrPage],
  ['keeptext', PAGE_CTRL_TYPES.KeepText],
  ['next', PAGE_CTRL_TYPES.Next],
  ['input', PAGE_CTRL_TYPES.Input],
  ['br', PAGE_CTRL_TYPES.Br],
  ['inputbr', PAGE_CTRL_TYPES.InputBr],
  ['brpage', PAGE_CTRL_TYPES.BrPage],
]);
const PAGE_CTRL_EMPTY_ALIASES = new Set(['', 'none', 'null', 'nil', '-', '--', 'undefined', '0']);
/* 跳读（A-G4）：官方 AdvConfig.skipSpeed = 20（ctor IL_0024-002A，rva=0x1C957C）：
 * 各种计时 ÷20；本仓另按「≤1/20 s 一页」的节奏推进已读页（50ms/页）。 */
const GF2_SKIP_READ = globalThis.GF2_SKIP_READ || Object.freeze({ SPEED: 20, PAGE_MS: 50 });

const EASE_CSS = {
  Linear: 'linear',
  EaseInSine: 'ease-in',
  easeInOutElastic: 'cubic-bezier(.5,1.6,.4,1)',
  easeOutBounce: 'cubic-bezier(.3,1.4,.5,1)',
  EaseInOutQuad: 'ease-in-out',
  easeInOutQuad: 'ease-in-out',
  EaseInOutQuart: 'cubic-bezier(.76,0,.24,1)',
  EaseInOutCubic: 'cubic-bezier(.65,0,.35,1)',
  EaseInOutQuint: 'cubic-bezier(.83,0,.17,1)',
  EaseOutQuad: 'ease-out',
  EaseOutQuart: 'cubic-bezier(.25,1,.5,1)',
};

/* Utage 设置表已抽成共享模块 js/utage-setting.js —— 原创工坊（create.html）也要
 * 用它把「左/中/右」翻成游戏真值的站位，所以不能再只放在这一页的内联脚本里。
 * 那份模块会把对象挂到 globalThis.UTAGE，`js/story-portrait.js` 读的就是它。 */
const UTAGE = globalThis.UTAGE;

/** Utage `Param` 表达式求值：`needSize=(3.6/3.6)`、`delayForBack=(0+1)`。
 *  右值只用到 + - * / 与括号、数字、已有变量 —— 手写一个极小求值器，
 *  绝不用 eval（剧本是外部数据）。 */
function evalParamExp(exp, vars) {
  const m = /^\s*([A-Za-z_][\w]*)\s*=\s*(.+)$/.exec(String(exp || ''));
  if (!m) return null;
  const name = m[1];
  const value = evalArith(m[2], vars);
  if (value === null) return null;
  vars[name] = value;
  return {name, value};
}

/** 四则运算 + 括号 + 变量；不支持的记号返回 null（调用方保留原串）。
 *  数字接受**省略整数部分的小数**（`.5` / `.5+0.2`）：官方 C# `float.Parse` 接受，
 *  A02016 行 116/117 就是 `startChat=(.5+0.2)` / `finishChat=(.5+1)`（应为 0.7 / 1.5）。
 *  旧正则 `/^\d+(\.\d+)?/` 不接受前导点，把这两条判成非法表达式（全库 43 次/23 本）。
 *  ⚠️ 空串/非法残留仍返回 null —— 与「变量存在但值为 0」区分开（调用方据此记录）。 */
function evalArith(src, vars) {
  const s = String(src || '');
  let i = 0;
  function ws() { while (i < s.length && /\s/.test(s[i])) i++; }
  function num() {
    ws();
    if (s[i] === '(') { i++; const v = add(); ws(); if (s[i] === ')') i++; return v; }
    if (s[i] === '-') { i++; const v = num(); return v === null ? null : -v; }
    if (s[i] === '+') { i++; return num(); }
    /* 整数、`1.`、`.5`、`1.5` 都算数字（C# float.Parse 同口径）。 */
    const m = /^(?:\d+(?:\.\d*)?|\.\d+)/.exec(s.slice(i));
    if (m) { i += m[0].length; return parseFloat(m[0]); }
    const v = /^[A-Za-z_][\w]*/.exec(s.slice(i));
    if (v) {
      i += v[0].length;
      const val = vars[v[0]];
      return typeof val === 'number' ? val : null;
    }
    return null;
  }
  function mul() {
    let v = num();
    if (v === null) return null;
    for (;;) {
      ws();
      const op = s[i];
      if (op !== '*' && op !== '/') return v;
      i++;
      const r = num();
      if (r === null) return null;
      v = op === '*' ? v * r : (r === 0 ? v : v / r);
    }
  }
  function add() {
    let v = mul();
    if (v === null) return null;
    for (;;) {
      ws();
      const op = s[i];
      if (op !== '+' && op !== '-') return v;
      i++;
      const r = mul();
      if (r === null) return null;
      v = op === '+' ? v + r : v - r;
    }
  }
  const v = add();
  ws();
  if (i !== s.length) return null;
  return Number.isFinite(v) ? v : null;
}

/** Tween/Shake 的 params 里可能引用 Param 变量（`needSize=3.6` 之类），做一次替换。
 *  只替换「整段就是变量名」的值，避免把 `0.5` 这种数字误伤。 */
function substParams(str, vars) {
  return String(str || '').replace(/([A-Za-z_][\w]*)/g, (tok) => {
    const v = vars[tok];
    return typeof v === 'number' ? String(Number(v.toFixed(4))) : tok;
  });
}

/** Tween/Shake 的 params 形如 `time=0.5 start=0 x=1.2 y=1.2`（空格分隔的 key=value）
 *  → { time:'0.5', start:'0', x:'1.2', y:'1.2' }
 *  ⚠️ 本函数此前**只有引用、没有定义**（自初始提交起），applyTween 每次执行都会抛
 *  ReferenceError，导致 **1277 本含 Tween 的剧本（共 10438 条指令）推进中断**。
 *  2026-09-24 补上。
 *  2026-09-29（IL 对齐）：iTweenData.ParseValue 支持数值写 `A-B / A+B / A*B / A/B`
 *  四则（二元一层），color 走 ParseColor，islocal 是 bool；parseTweenValue 实现。 */
function parseTweenParams(str) {
  const out = {};
  for (const tok of String(str || '').split(/\s+/)) {
    const i = tok.indexOf('=');
    if (i > 0) out[tok.slice(0, i)] = tok.slice(i + 1);
  }
  return out;
}

/** iTweenData.ParseValue 的数值规则：`A-B/A+B/A*B/A/B` 二元四则，否则 parseFloat。 */
function parseTweenValue(v) {
  const s = String(v ?? '');
  const m = /^(-?[\d.]+)\s*([-+*/])\s*(-?[\d.]+)$/.exec(s.trim());
  if (m) {
    const a = parseFloat(m[1]), b = parseFloat(m[3]);
    if (Number.isFinite(a) && Number.isFinite(b)) {
      if (m[2] === '+') return a + b;
      if (m[2] === '-') return a - b;
      if (m[2] === '*') return a * b;
      if (b !== 0) return a / b;
    }
  }
  const f = parseFloat(s);
  return Number.isFinite(f) ? f : s;
}

/** TextGroup 富文本：AvgContentData 的文本带 `<color=#f26c1c>…</color>`（ITEM_Text
 * 的 TMP m_isRichText=1）。先整体转义再把 color 标签还原成 span，其余标签一律吃掉。 */
function tgRichText(s) {
  const esc = String(s ?? '')
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  return esc
    .replace(/&lt;color=([\w#.,()\s]*)&gt;/gi, '<span style="color:$1">')
    .replace(/&lt;\/color&gt;/gi, '</span>');
}

/** #rrggbb → 色相角（度），用于把 SetShaderColor 的纯色近似成 hue-rotate。 */
function _hueOf(hex) {
  const h = String(hex || '').replace(/^#/, '');
  if (h.length !== 6) return 0;
  const r = parseInt(h.slice(0, 2), 16) / 255;
  const g = parseInt(h.slice(2, 4), 16) / 255;
  const b = parseInt(h.slice(4, 6), 16) / 255;
  const mx = Math.max(r, g, b), mn = Math.min(r, g, b), d = mx - mn;
  if (d === 0) return 0;
  let deg;
  if (mx === r) deg = 60 * (((g - b) / d) % 6);
  else if (mx === g) deg = 60 * ((b - r) / d + 2);
  else deg = 60 * ((r - g) / d + 4);
  return Math.round((deg + 360) % 360);
}

/* Unlit/Utage-RenderTextureExt 的属性缺省值，用于读取未写过的材质。 */
const SHADER_DEFAULTS = {
  _DarkRampMask: 0, _MaskHeight: 0, _Radius: 0, _BlurMode: 0, _KawaseBlurRadius: 0,
  _Saturation: 1, _Contrast: 1, _Brightness: 0, _Hue: 0, _Iteration: 16,
};

class UtageStage {
  constructor(player) {
    this.player = player;
    this.timeline = [];
    this.cursor = 0;
    this._itemsManifest();         // 预取物品贴图清单（Sprite 指令 layer=物品* 用）
    /* 背景资源清单（data/stage/bg_assets.json）—— 9 个 CG 有男女指挥官变体。
     * 与 items 一样是异步清单：先预取，落地后把已画上去的当前背景按性别重画一遍。 */
    this._bgAssetsManifest();
    // null = 剧本还没发过 ChangeMessageWindow，此时才允许按 contentType 兜底
    this.windowMode = null;
    this.cgStyle2 = false;
    this.charas = new Map();
    /* CharacterOff / LayerOff 等待开始的退场：name → { state, timer }。 */
    this._offTimers = new Map();
    /* 背景按 layerName 分层（双背景要用）：layer → {el, order, name}。
     * BgDefault 那层就是 #stage-bg 本身。 */
    this.bgLayers = new Map();
    this._bgTransitions = new Map();
    this._noGrayOut = [];
    this._windowHidden = false;
    this._windowTimer = null;
    this.bgName = null;
    this._speaker = '';            // 当前说话人（多立绘压暗）
    this.particles = new Map();
    this.overlay = null;
    this._waitMs = 0;
    this._waitTimer = null;
    this._waitingItem = null;      // 当前线程等待/输入等待挂在哪条指令上（next() 判定能否点断）
    this._pageGates = [];          // 页尾门：{until, skippable, skip, item}
    this._effectSkips = new WeakMap();  // item → { finish, isActive }
    this._dead = false;
    /* Param 变量（初值取 adv_setting.Param，全 Float=0）。
     * Tween / ZoomCamera 的 params 里会引用它们（`needSize`、`delayForBack` …）。 */
    this.vars = {};
    /* 图层 z 序：layerName → order（LayerSetting 的 Order，可被 LayerSortingOrder 改写） */
    this.layerOrder = {};
    /* ZoomCamera 状态 */
    this.zoom = 1;
    this.zoomCx = 0;
    this.zoomCy = 0;
    this.rate = 1;                 // 播放倍速（录制用）
    this.autoPlay = null;
    this._extra = new Map();
    /* B-09：没有可落地 DOM 动画的 SetTrigger 记录（trigger_anim.json 标 hasDom=false，
     * 如 SoundOnly_02 的 Ani_SoundOnly_02_FadeOut 333.3ms）。以前这类目标完全静默，
     * 现在「如实标注、不伪造效果」：每条 {target, trigger, clip, clipMs, state,
     * hasElement, reason, at}，探针/检查器可查；时间线换本时清空。 */
    this._triggerNoDom = [];
    /* 跳转锚点：GF2 把 Utage 的 ScenarioLabel 写成 Command 列的 `**<名>` / `**<名> Begin`。
     * 实测排布是 `**X Begin`（块首）… Selection(Arg1=`**X`) … `**X`（落点），
     * 所以查表**必须优先取不带 Begin 的那个** —— 落在 Begin 上会重跑同一个 Selection 死循环。 */
    this.labels = new Map();        // 名 → timeline 索引（非 Begin）
    this.labelBegin = new Map();    // 名 → timeline 索引（Begin）
    this._pendingSelection = null;  // 非空 = 正等玩家点选项，期间不推进
    this._pendingInput = false;
    /* 前景特效覆盖层（黑屏 Sprite / RuleFade）—— 要压在立绘之上、对话框之下 */
    this._overlays = new Map();
    /* ---- 剧本终态（官方 AdvScenarioPlayer.IsEndScenario / AdvEngine.EndScenario） ----
     * `_scenarioEnded` = 已走统一收尾，runUntilPause / next() 一律不再推进。
     * `endReason` = 'skip' | 'skipall' | 'end' | 'exhausted'（探针/上报用）。
     * `onScenarioEnd` = 结束回调，**每个实例只发一次**（官方 onEndScenario UnityEvent
     * 在 AdvScenarioPlayer.EndScenario 里 Invoke 一次）。 */
    this._scenarioEnded = false;
    this.endReason = null;
    this.onScenarioEnd = null;
    this.autoPlay = null;
    /* 是否由 `load(真实 stage)` 装载。合成 timeline（探针/工坊）没有官方页/END 语义，
     * 不走 ShouldAutoEndPage 与 EndScenario 统一收尾，避免把探针的合成时间线“收尾”掉。 */
    this._realStage = false;
    /* 全跳（OnTapAllSkip → UiManager.Status=3 AllSkip）的跨本部分属于上层章节流程；
     * 本仓只记录请求标记，不臆造跨本行为（待上层播放器接入）。 */
    this.allSkipRequested = false;
    /* ShouldAutoEndPage：末页文本等「打字结束」再放行（官方 EndSendChar 之后）。 */
    this._awaitTextEnd = false;
    this._textPage = 0;
    /* ---- A-G9：PageCtrl 枚举解析缓存（WeakMap<timeline item, PAGE_CTRL_TYPES.*>） ----
     * 未知取值不改变行为（仍按 InputBrPage 处理，等价旧代码「非 Next 即页尾」），
     * 只登记到 `_pageCtrlUnknown` 供检查器/探针核对（语料当前 0 行未知）。 */
    this._pageCtrlCache = new WeakMap();
    this._pageCtrlUnknown = [];
    /* ---- A-G4：已读跳读（read-skip） ----
     * `_readSkipTimer` = 已读页之间的 50ms 节拍；`_readSkipAdvancing` = 本次 next()
     * 是否由跳读节拍发出（防止外部 next()/点击与节拍双跑）。
     * 模式开关与已读表在 Player 上（player._skipReadMode / gf2-read-history），
     * 本类只负责「按拍前进 + 遇未读/选项/视频停」。 */
    this._readSkipTimer = null;
    this._readSkipAdvancing = false;
  }

  _resetVars() {
    this.vars = {};
    for (const [k, v] of Object.entries(UTAGE.params || {})) {
      this.vars[k] = typeof v.value === 'number' ? v.value : Number(v.value) || 0;
    }
    this.layerOrder = {};
    this.zoom = 1; this.zoomCx = 0; this.zoomCy = 0;
    this.autoPlay = null;
    this._extra.clear();
  }

  load(stage) {
    if (this._realStage) this._cancelPending();
    this._dead = false;
    this.timeline = stage.timeline || [];
    this.player.refs.stage?.classList?.toggle('stage-ready', this.timeline.length > 0);
    /* 当前剧本内部书名（日志项/结束回调用；build_stages 的 stage.book 是原始名，
     * 例如 CN_A05001）。 */
    this.book = stage.book || stage.plotId || '';
    this.skipConfig = stage.skipConfig || null;
    this.player.applySkipControls?.();
    this._realStage = true;
    this.cursor = 0;
    // null = 剧本还没发过 ChangeMessageWindow，此时才允许按 contentType 兜底
    this.windowMode = null;
    /* ⚠️ 必须**连 player 上那份一起清**。所有书共用同一个 player
     * （loadStageBook 每次 `new UtageStage(player)`），而
     * `player.applyWindowClass()` 是 `if (this.windowMode) { setWindowMode(this.windowMode); return; }`
     * —— 只要 player.windowMode 有值，就**永远不再按 contentType 兜底**。
     * 只清 this.windowMode 的话，上一本的窗口形态会带到下一本：
     * 全量 2224 本里有 72 本**完全没有 ChangeMessageWindow**，打开它们时会错误地
     * 沿用上一本的形态（实测 A02001 的 AVGNarrator 让 AA03001 渲染成 mono-box，
     * 而它本该是 contentType 兜底的 full）。 */
    this.cgStyle2 = false;
    this.player.setWindowMode(null);
    /* 上一本若是 GF1AVGWindow，窗口几何是内联写死的：换本必须清，否则新本的
     * 普通窗口会沿用 1584×228 背板几何（往后再按本本 ChangeMessageWindow 复位）。 */
    this._clearGf1Geometry();
    this._windowHidden = false;
    this._noGrayOut = [];
    this.charas.clear();
    this.particles.clear();
    this.bgName = null;
    this._waitMs = 0;
    this._resetVars();
    this.player.stageImages.clear();
    /* 先让 StoryPortrait 自己清 slots，再清容器：
     * 否则 replaceChildren() 会把 slot.el 变成脱离 DOM 的孤儿，
     * 而 _ensureSlot() 命中已存在的 key 就直接 return，立绘永远挂不回来。 */
    globalThis.StoryPortrait?.clear?.();
    this.player.refs.charas.replaceChildren();
    this.player.resetLog();
    this._resetFx();
    this._applyLayerOrder();
    this.labels = this._indexLabels();
    /* A-G9：枚举解析缓存/未知登记按本重置（timeline 对象是新读进来的）。
     * A-G4：上一本若正在跳读，换本必须掐掉节拍（新本由 Player 的重置关模式兜底）。 */
    this._pageCtrlCache = new WeakMap();
    this._pageCtrlUnknown = [];
    clearTimeout(this._readSkipTimer);
    this._readSkipTimer = null;
    this._readSkipAdvancing = false;
    this._buildPageModel();
    this._pendingSelection = null;
    this._pendingInput = false;
    /* 换本 = 一次全新的 ScenarioPlayer：终态、强制 Auto、全跳请求全部复位。
     * 官方 EndScenario 会释放 ForceAutoBrPage；换本更必须释放（旧实例 stop 后
     * 不能再影响新本的翻页节奏）。 */
    this._scenarioEnded = false;
    this.endReason = null;
    this.allSkipRequested = false;
    this.autoPlay = null;
    /* 打字结束通知挂到本实例：官方 EndSendChar 是页状态机的入口，
     * ShouldAutoEndPage 的末页放行必须等本句打完（不能一点就全出）。 */
    this.player.onTypingDone = (completion) => this._onTypingDone(completion);
    this.player.onStoryEnd = null;
    this.player.applyForceAutoState?.();
    /* 切本必须清音频：893 本里有 61 本连一条 Bgm/StopBgm 都没有，
     * 不清的话打开它们会一直播着上一本的曲子（实测 M20033 → M01001 残留 86 秒）。 */
    globalThis.StoryAudio?.stopAll?.();
    this.runUntilPause();
  }

  /** 扫描 timeline 建锚点索引。Begin 与落点同名，分开存，查表时落点优先。 */
  _indexLabels() {
    const plain = new Map();
    const begin = new Map();
    this.timeline.forEach((it, i) => {
      if (!it || it.type !== 'label') return;
      const index = it.begin ? begin : plain;
      index.set(String(it.label || '').trim(), i);
      /* label 可以是一条逗号分隔的多锚点行，例如
       * `**A29008084,A29008088,A29008093` —— 必须逐个建索引，
       * 否则 Selection 跳到 `**A29008084` 时查不到（实测 A29008 就是这种）。 */
      for (const part of String(it.label || '').split(',')) {
        const name = part.trim();
        if (!name) continue;
        (it.begin ? begin : plain).set(name, i);
      }
    });
    this.labelBegin = begin;
    return plain;
  }

  /* ---- A-G9：AdvPageControllerType 解析（表见文件头 PAGE_CTRL_TYPES）----
   * 输入优先级：item.pageCtrl（build_stages 结构化列）→ item.raw.PageCtrl（Excel 原值）。
   * 解析口径：
   *  · 空 / 'None' / '0' → InputBrPage（= 官方 ParseCellInt(col29, 0)，旧代码同款）；
   *  · 名字大小写/空格/下划线不敏感（inputBrPage / 'NEXT' / 'Br Page' 都能认）；
   *  · 纯数字 0..6 按官方枚举值（防御 build_stages 未来直接写数值）；
   *  · 其它未知串 → InputBrPage + 登记 `_pageCtrlUnknown`（行为等价旧代码，不静默改语义）。 */
  _pageCtrlOf(item) {
    if (!item || item.type !== 'text') return PAGE_CTRL_TYPES.InputBrPage;
    const cached = this._pageCtrlCache.get(item);
    if (cached) return cached;
    let ctrl = PAGE_CTRL_TYPES.InputBrPage;
    const raw = (item.pageCtrl != null && item.pageCtrl !== '')
      ? item.pageCtrl
      : (item.raw ? item.raw.PageCtrl : '');
    const key = String(raw ?? '').trim().toLowerCase().replace(/[\s_-]+/g, '');
    if (!PAGE_CTRL_EMPTY_ALIASES.has(key)) {
      const byName = PAGE_CTRL_ALIASES.get(key);
      if (byName) {
        ctrl = byName;
      } else {
        const n = Number(key);
        if (Number.isInteger(n) && PAGE_CTRL_BY_VALUE[n]) ctrl = PAGE_CTRL_BY_VALUE[n];
        else if (this._pageCtrlUnknown.length < 50) {
          this._pageCtrlUnknown.push({ row: item.row == null ? null : item.row, raw: String(raw) });
        }
      }
    }
    this._pageCtrlCache.set(item, ctrl);
    return ctrl;
  }

  /** 探针/检查器用：按枚举名/值查表（空串 → InputBrPage）。也接受 {pageCtrl} 形式。
   *  返回的是冻结表对象的浅拷贝，避免外部改到共享枚举。 */
  pageCtrlInfo(ref) {
    let ctrl = PAGE_CTRL_TYPES.InputBrPage;
    const isItem = ref && typeof ref === 'object';
    const raw = isItem ? ref.pageCtrl : ref;
    const key = String(raw ?? '').trim().toLowerCase().replace(/[\s_-]+/g, '');
    if (!PAGE_CTRL_EMPTY_ALIASES.has(key)) {
      const byName = PAGE_CTRL_ALIASES.get(key);
      const n = Number(key);
      if (byName) ctrl = byName;
      else if (Number.isInteger(n) && PAGE_CTRL_BY_VALUE[n]) ctrl = PAGE_CTRL_BY_VALUE[n];
    }
    return {
      name: ctrl.name, value: ctrl.value, isPageEnd: ctrl.isPageEnd,
      isWaitInput: ctrl.isWaitInput, isBr: ctrl.isBr, isKeepText: ctrl.isKeepText,
    };
  }

  /* 按当前书的页表把原始文本行定位到剧情标签和段内页号。 */
  _readPageForRow(row) {
    return this._pageModel?.pageByTextRow.get(Number(row)) ?? null;
  }

  isReadRow(book, row) {
    if (row === undefined) { row = book; book = this.book; }
    const P = this.player;
    if (!P || typeof P.isReadRow !== 'function') return false;
    const name = book ?? this.book;
    const page = name === this.book ? this._readPageForRow(row) : null;
    try { return P.isReadRow(name, row, page) === true; } catch (_) { return false; }
  }

  markRowRead(book, row) {
    if (row === undefined) { row = book; book = this.book; }
    const P = this.player;
    if (!P || typeof P.markRowRead !== 'function') return false;
    try { return P.markRowRead(book == null ? this.book : book, row) === true; } catch (_) { return false; }
  }

  /** 探针用：已读表快照（不落盘、不裁剪）。 */
  readHistory() {
    const P = this.player;
    return (P && typeof P.readHistorySnapshot === 'function') ? P.readHistorySnapshot() : {};
  }

  /* ---- 官方页模型（task-17 B 取证）----
   * IL 真值（_analyze/mech/out/t17_*.il.txt）：
   *  · AdvScenarioLabelData.GetPageEndCommandIndex (#108659, rva=0x8D9F58)：
   *      页 = 从页首到**第一个 IsTypePageEnd 命令**为止（含该命令）；段内找不到页界
   *      → 返回 Count-1，剩余命令自成尾页。
   *  · IsTypePageEnd：AdvCommandText → get_IsPageEnd（PageCtrl 空/InputBrPage 真、
   *      PageCtrl=Next 假）；AdvCommandEndPage → 恒真。
   *  · 全程序集**没有任何 newobj AdvCommandEndPage**：运行时页表不会补合成尾页。
   *  · AdvPage.get_IsLastPage (#15712, rva=0x2AF8B)：页序号 == PageDataList.Count-2。
   *  · AdvPage.ShouldAutoEndPage (#15777, rva=0x28DE60)：auto → true；否则
   *      IsLastPage 且尾页首命令 GetJumpLabels 为空。
   * 由此：「最后一条命令就是 text 页」的书，Count-1 就是最后那条文本页，
   * IsLastPage 落在**倒数第二页** → 该页打完后非 auto 会自动放行（1,322 本，
   * 审计见 _analyze/last_page_audit.json）。本仓行式时间线与官方页表一一对应
   * （每个 text 就是一条页尾命令），所以这里按官方算法重建页表。
   *
   * **带 Label 的分支本（A-G7，8 本 / 87 Label 行）**：官方页表挂在
   * `AdvScenarioLabelData` 上，每个 label 段各自建页表、各自 Count-2 放行；
   * 本仓线性时间线不能整本一张页表（会跨段串页）。段界 = `begin=True` 的 Label 行
   * （段首即该行，段尾 = 下一条 begin Label / 书末；首段前的命令归第 0 段），
   * 段内页界规则不变。`pageOf` 记「全局索引 → 段 + 段内页号」，jump 到别的 label
   * 后查表自然落到目标段，无需重建。审计口径一致性见 _analyze/last_page_audit.json
   * （A29008 段页数 84/12/9/6/54，官方放行行 257/332/523）。 */
  _buildPageModel() {
    this._pageModel = null;
    this._openReadPage = null;
    const tl = this.timeline;
    if (!tl.length) return;
    /* A-G9：页界改由枚举表判定 —— 官方 `AdvCommandText.IsTypePageEnd()`
     * = `PageCtrlType` 的 `IsPageEndType`（{InputBrPage(0), BrPage(6)}）；
     * 旧口径「非 Next 即页尾」只对语料里存在的空与 Next 等价：
     *  · 空 / 'None' → InputBrPage(0) → isPageEnd=true（与旧 `!== 'next'` 一致）；
     *  · 'Next' → Next(2) → isPageEnd=false（一致）。
     * 其余 5 个枚举语料 0 行；将来出现时按官方 IL 判定（BrPage 也算页尾）。 */
    const isPageEnd = (it) => {
      if (!it) return false;
      if (it.type === 'endpage') return true;
      if (it.type !== 'text') return false;
      return this._pageCtrlOf(it).isPageEnd;
    };
    /* 段：begin=True 的 Label 行开启新段（无 begin Label 的整本一段）。 */
    const begins = [];
    for (let i = 0; i < tl.length; i += 1) {
      const it = tl[i];
      if (it && it.type === 'label' && it.begin) begins.push(i);
    }
    const segments = [];
    const pushSegment = (start, end, labelBegin) => {
      if (!(start < end)) return;
      const pages = [];
      let i = start;
      while (i < end) {
        let pe = -1;
        for (let k = i; k < end; k += 1) {
          if (isPageEnd(tl[k])) { pe = k; break; }
        }
        if (pe < 0) { pages.push([i, end - 1]); break; }   // 段内无页界：剩余命令自成尾页
        pages.push([i, pe]);                               // 页含页界命令本身
        i = pe + 1;
      }
      segments.push({
        start,
        end,
        pages,
        labelBegin,
        /* 段名 = 段首 begin Label 的原始 label（多锚点行原样保留，如
         * `A29008084,A29008088,A29008093`）；首段/无 label 本为空。 */
        label: labelBegin == null ? '' : String(tl[labelBegin].label || '').trim(),
        labels: [],
      });
    };
    if (!begins.length) {
      pushSegment(0, tl.length, null);
    } else {
      if (begins[0] > 0) pushSegment(0, begins[0], null);
      for (let k = 0; k < begins.length; k += 1) {
        pushSegment(begins[k], k + 1 < begins.length ? begins[k + 1] : tl.length, begins[k]);
      }
    }
    if (!segments.length) return;
    /* 全局索引 → {seg, page}：跨段不串页；jump 后按目标索引查段即「按目标段重算」。 */
    const pageOf = new Map();
    const pageByTextRow = new Map();
    for (let s = 0; s < segments.length; s += 1) {
      const seg = segments[s];
      for (let p = 0; p < seg.pages.length; p += 1) {
        const page = { seg: s, page: p, label: seg.label, lastTextRow: null };
        for (let i = seg.pages[p][0]; i <= seg.pages[p][1]; i += 1) {
          pageOf.set(i, page);
          const item = tl[i];
          if (item?.type === 'text' && item.row != null) {
            page.lastTextRow = Number(item.row);
            pageByTextRow.set(page.lastTextRow, page);
          }
        }
      }
      /* 段内所有 label 名（含非 begin 的分支/循环落点），供探针核对「段 ↔ label」。 */
      for (let i = seg.start; i < seg.end; i += 1) {
        const it = tl[i];
        if (!it || it.type !== 'label') continue;
        for (const part of String(it.label || '').split(',')) {
          const nm = part.replace(/^\*+/, '').trim();
          if (nm && !seg.labels.includes(nm)) seg.labels.push(nm);
        }
      }
    }
    this._pageModel = { segments, pageOf, pageByTextRow };
  }

  /** CoStartScenario 调用 EndPage 后才切换到下一页或跳转目标。 */
  _endReadPage() {
    const page = this._openReadPage;
    this._openReadPage = null;
    if (page) this.player.markPageRead?.(this.book, page);
  }

  /** 页信息（探针/检查器读取用）：当前页序号/页数/是否官方 IsLastPage。
   *  A-G7：另给段信息 —— segment（段序号）/ segmentPages（本段页数）/ label（段首
   *  begin Label 名，无 label 的书为空串）/ labels（段内全部 label 名）/ labelBegin。
   *  A-G9：另给本行 PageCtrl 的枚举判定 —— pageCtrl（名）/ pageCtrlFlags（四个谓词）。
   *  页尾判断口径 = 枚举表的 isPageEnd（见 _buildPageModel）；语料里仍是
   *  「空 = InputBrPage = 一句一页」与「Next 留在同页」两种。 */
  pageInfo(idx = this.cursor - 1) {
    const pm = this._pageModel;
    if (!pm) return null;
    const rec = pm.pageOf.get(idx);
    if (!rec) return null;
    const seg = pm.segments[rec.seg];
    const p = rec.page;
    const row = this.timeline[idx];
    const ctrl = row && row.type === 'text' ? this._pageCtrlOf(row) : null;
    return {
      pageIndex: p,
      pageCount: seg.pages.length,
      isLastPage: p === seg.pages.length - 2,
      isFinalPage: p === seg.pages.length - 1,
      pageStart: seg.pages[p][0],
      pageEnd: seg.pages[p][1],
      segment: rec.seg,
      segmentPages: seg.pages.length,
      label: seg.label || '',
      labels: seg.labels.slice(),
      labelBegin: seg.labelBegin,
      segmentStart: seg.start,
      segmentEnd: seg.end,
      /* A-G9：本行（页内文本行）的 PageCtrl 枚举判定；非 Text 行为 null。 */
      pageCtrl: ctrl ? ctrl.name : null,
      pageCtrlValue: ctrl ? ctrl.value : null,
      pageCtrlFlags: ctrl ? {
        isPageEnd: ctrl.isPageEnd, isWaitInput: ctrl.isWaitInput,
        isBr: ctrl.isBr, isKeepText: ctrl.isKeepText,
      } : null,
    };
  }

  _resetFx() {
    const st = document.getElementById('stage');
    if (!st) return;
    this._clearShaderMaterials();
    this._clearAllGraphicHolo();
    this._clearDeferredTweens();
    /* 换本：多出来的背景层（双背景）整层摘掉，只留 #stage-bg */
    for (const rec of this.bgLayers.values()) {
      this._clearBgPrefab(rec.el);
      rec.el?.querySelector(':scope > .bg-source-overflow')?.remove();
      if (rec.el && rec.layer !== 'BgDefault') rec.el.remove();
    }
    this.bgLayers.clear();
    /* 相机投影挂在 Sprite 图层容器上（`UTAGE.world()`），不是 #stage ——
     * 这里必须**两个都复位**：漏了容器，换本后上本的推镜头会一直挂着。 */
    const w = UTAGE.world();
    if (w) {
      w.style.removeProperty('transform');
      w.style.removeProperty('transform-origin');
      w.style.removeProperty('transition');
      w.style.removeProperty('filter');
    }
    /* 进行中的背景 crossfade 掐掉（换本由新本的 paintBg 画） */
    this._cancelBgTransitions();
    this._cancelSpriteTransitions();
    this._clearRetiringBackgrounds();
    clearTimeout(this._windowTimer);
    this._windowTimer = null;
    st.style.removeProperty('--tint');
    st.style.removeProperty('--dark-ramp');
    st.style.removeProperty('--mask-height');
    st.style.removeProperty('--shader-tint');
    /* shader 属性合成表按元素记账（WeakMap），换本时把当前台上元素的记录清掉，
     * 否则上一本的 _Brightness/_Radius 会跟着新本的元素继续生效 */
    this._shaderPropState = new WeakMap();
    /* 命名背景暗角（story-portrait 的 7.1 分支）按**背景实例**记账：背景层换了/对象
     * 销毁就要复位。这里在换本时统一清一遍（同名重绘由 story-portrait 的 paintBg
     * 钩子保留材质，不属于换本语义）。 */
    globalThis.StoryPortrait?._clearAllBgRamps?.();
    st.style.removeProperty('transform');
    st.style.removeProperty('transform-origin');
    st.style.removeProperty('transition');
    delete st.dataset.trigger;
    /* B-09：换本时清掉 no-dom 标注与记录（上一本的 SoundOnly 标注不许挂到新本舞台） */
    for (const k of ['triggerSource', 'triggerClip', 'triggerClipMs', 'triggerMs',
      'triggerState', 'triggerAnimState', 'triggerCurve', 'triggerIntent',
      'triggerChannels', 'triggerProxy', 'triggerUnresolved']) {
      delete st.dataset[k];
    }
    this._triggerNoDom = [];
    st.querySelectorAll('.fx-layer,.fx-particle,.fx-item,.bg-crossfade').forEach((n) => n.remove());
    /* 换本：把还挂着的通讯染色与待重试的特效一起清掉（官方没有复位指令，靠对象销毁清） */
    if (this._pendingFx) {
      for (const rec of this._pendingFx.values()) clearTimeout(rec.timer);
      this._pendingFx.clear();
    }
    /* 挂起中的粒子起播/摘除定时器一起掐（delay 是官方语义，换本后别再落地） */
    this._clearPendingParticles();
    if (this._pendingTweenOff) {
      for (const t of this._pendingTweenOff.values()) clearTimeout(t);
      this._pendingTweenOff.clear();
    }
    /* 换本：延迟的 Stop* / ChangeSoundVolume 一起掐（stop() 里还有一份） */
    if (this._pendingSound) {
      for (const t of this._pendingSound.values()) clearTimeout(t);
      this._pendingSound.clear();
    }
    for (const props of this._shaderTweens?.values() || []) {
      for (const tween of props.values()) tween.kill();
    }
    this._shaderTweens?.clear();
    this._shaderNoTargets = new WeakSet();
    const P = globalThis.StoryPortrait;
    if (P && P.slots) for (const slot of P.slots.values()) this._clearComm(slot);
    else st.querySelectorAll('.chara.fx-comm').forEach((n) => n.classList.remove('fx-comm'));
    this._overlays.clear();
    this._itemDefaults?.clear();
    this.particles.clear();
    globalThis.StoryFX?.stopAll?.();
    const bg = this.player.refs.bg;
    if (bg) {
      bg.style.filter = '';
      bg.style.zIndex = '';
      bg.style.transform = '';
      bg.style.animation = '';
    }
    const ch = document.getElementById('stage-charas');
    if (ch) { ch.style.filter = ''; ch.style.removeProperty('--portrait-shader'); }
    P?.setLayerOrders?.({});
  }

  applyWindow(name) {
    this.windowMode = WINDOW_MAP[name] || 'avg';
    this.player.setWindowMode(this._windowHidden ? 'hidden' : this.windowMode);
    this._applyWindowGeometry(this.windowMode);
  }

  /* GF1AVGWindow 的独立几何（docs/prefabs/avg_ui/GF1AVGWindow.layout.md，
   * 画布单位 = 1920×1080，本仓设计分辨率 1280×720，比例 2/3）：
   *   背板 ImgBg      (168,820) 1584×228  → 1056×152 设计像素，水平居中、距底 32×2/3≈21.3
   *   名字 Text_Name  (204,836) 28px TMP  → 相对背板左 36×2/3=24、上 16×2/3≈10.7（设计像素）
   *   正文 Text_Content (204,890) 24px、宽 1070.65 → 相对背板左 24、上 70×2/3≈46.7
   * 贴图真值（prefab tree 的 sprite pathID 反查）：ImgBg = Img_AVGVersion1Panel_Bg
   * （Sprite border 377/55/110/57，9-slice），ImgDot* = Img_AVGVersion1Panel_Dot（tiled，
   * 颜色 0.937 × alpha 0.031 的低透明度底纹）。两张图都已在 assets/avg_ui/Sprites/。
   * 其它窗口形态走 CSS 原生样式；这里只在 gf1 时写内联，切走时清掉。 */
  _applyWindowGeometry(mode) {
    const P = this.player;
    const win = P && P.refs && P.refs.win;
    if (!win) return;
    const speaker = P.refs.speaker, text = P.refs.text;
    const CQ_W = (v) => `${(v / 1920 * 100).toFixed(4)}cqw`;
    const CQ_H = (v) => `${(v / 1080 * 100).toFixed(4)}cqh`;
    if (mode === 'gf1') {
      this._gf1Applied = true;
      win.classList.add('gf1');
      win.style.left = '50%';
      win.style.right = 'auto';
      win.style.top = 'auto';
      win.style.bottom = CQ_H(32);
      win.style.width = CQ_W(1584);
      win.style.height = CQ_H(228);
      win.style.transform = 'translateX(-50%)';
      /* 背板：按 Sprite.m_Border（377/55/110/57 px @492×120）做 9-slice。
       * 用窗口首个子节点 .gf1-skin 承载 border-image，避免 border-image 撑大
       * padding box 后把名字/正文的绝对坐标整体推移（子元素仍以窗口 content box
       * 定位）。slice 宽度用 cq 单位随舞台缩放；金色斜角/右端 logo 保持原比例。 */
      let skin = win.querySelector(':scope > .gf1-skin');
      if (!skin) {
        skin = document.createElement('div');
        skin.className = 'gf1-skin';
        win.insertBefore(skin, win.firstChild);
      }
      win.style.background = 'linear-gradient(180deg, rgba(10,12,16,.90), rgba(10,12,16,.96))';
      win.style.backgroundImage = 'none';
      win.style.backgroundSize = '';
      win.style.backgroundRepeat = '';
      win.style.borderRadius = '0';
      /* GF1 的窗口 chrome（GrpTop）：官方 GF1AVGWindow 自带「记录 / 自动 / 画面 / 跳过」
       * 顶部按钮（prefab 层 3 GrpTop），Global 顶栏在 GF1 本里隐藏，避免两套控件并存。
       * 按钮图标全部用官方 sprite（Img_AVGVersion1Panel_Showlog/Auto1|Auto/Visual/Skip、
       * Icon_AVG_Btn_Skip2），位置按 layout.md 的 1920 画布矩形换算 cq 单位。 */
      this._ensureGf1Chrome()?.classList.remove('hidden');
      document.getElementById('stage')?.classList.add('gf1-mode');
      this._syncGf1Chrome();
      if (speaker) {
        speaker.style.position = 'absolute';
        speaker.style.left = CQ_W(204 - 168);
        speaker.style.top = CQ_H(836 - 820);
        speaker.style.margin = '0';
        speaker.style.fontSize = CQ_H(28);
      }
      if (text) {
        text.style.position = 'absolute';
        text.style.left = CQ_W(204 - 168);
        text.style.top = CQ_H(890 - 820);
        text.style.width = CQ_W(1071);
        text.style.height = CQ_H(118);
        text.style.margin = '0';
        text.style.fontSize = CQ_H(24);
      }
      return;
    }
    if (!this._gf1Applied) return;
    this._gf1Applied = false;
    this._clearGf1Geometry();
  }

  /** GF1 窗口 chrome（懒创建、一次绑定）。按钮直接转发到全局控件，避免复制逻辑。
   *  官方 GF1AVGWindow 顶部有 记录 / 自动 / 画面 / 跳过 四个按钮（layout.md GrpTop），
   *  进入 GF1 本时隐藏 Global 顶栏（见 CSS .gf1-mode .avg-topbar）。 */
  _ensureGf1Chrome() {
    let el = document.getElementById('gf1-chrome');
    if (el) return el;
    el = document.createElement('div');
    el.id = 'gf1-chrome';
    el.className = 'gf1-chrome hidden';
    const sp = (n) => `assets/avg_ui/Sprites/${n}.png`;
    el.innerHTML = `
      <button class="gf1-btn gf1-log" id="gf1-btn-log" title="记录"><img src="${sp('Img_AVGVersion1Panel_Showlog')}" alt=""></button>
      <button class="gf1-btn gf1-auto" id="gf1-btn-auto" title="自动"><img src="${sp('Img_AVGVersion1Panel_Auto1')}" alt=""></button>
      <button class="gf1-btn gf1-visual" id="gf1-btn-visual" title="隐藏 UI"><img src="${sp('Img_AVGVersion1Panel_Visual')}" alt=""></button>
      <button class="gf1-skip" id="gf1-btn-skip" title="跳过"><img src="${sp('Img_AVGVersion1Panel_Skip')}" alt=""></button>
      <button class="gf1-skipall" id="gf1-btn-skipall" title="全部跳过"><img class="bg" src="${sp('Icon_AVG_Btn_Skip2')}" alt=""><span>全部跳过</span></button>`;
    document.getElementById('stage')?.appendChild(el);
    const forward = (btn, target) => {
      if (!btn) return;
      btn.addEventListener('click', (ev) => {
        ev.stopPropagation();
        document.getElementById(target)?.click();
      });
    };
    forward(el.querySelector('#gf1-btn-log'), 'ctrl-log');
    forward(el.querySelector('#gf1-btn-auto'), 'ctrl-auto');
    forward(el.querySelector('#gf1-btn-visual'), 'ctrl-hide');
    forward(el.querySelector('#gf1-btn-skip'), 'ctrl-skip');
    forward(el.querySelector('#gf1-btn-skipall'), 'ctrl-skipall');
    this.player.applyForceAutoState?.();
    this.player.applySkipControls?.();
    return el;
  }

  /** 同步 GF1 chrome 的自动按钮激活态图标。 */
  _syncGf1Chrome() {
    const el = document.getElementById('gf1-chrome');
    if (!el) return;
    const b = document.getElementById('ctrl-auto');
    const on = !!(b && b.classList.contains('on'));
    const img = el.querySelector('#gf1-btn-auto img');
    const want = on ? 'assets/avg_ui/Sprites/Img_AVGVersion1Panel_Auto.png'
                    : 'assets/avg_ui/Sprites/Img_AVGVersion1Panel_Auto1.png';
    if (img && img.getAttribute('src') !== want) img.setAttribute('src', want);
  }

  /** 无条件清掉 GF1 的窗口几何内联样式（换本时旧实例可能已经不在，也必须清）。 */
  _clearGf1Geometry() {
    const P = this.player;
    const win = P && P.refs && P.refs.win;
    if (!win) return;
    win.classList.remove('gf1');
    win.querySelector(':scope > .gf1-skin')?.remove();
    document.getElementById('gf1-chrome')?.classList.add('hidden');
    document.getElementById('stage')?.classList.remove('gf1-mode');
    for (const prop of ['left', 'right', 'top', 'bottom', 'width', 'height', 'transform', 'background',
                        'background-image', 'background-size', 'background-repeat', 'border-radius']) {
      win.style.removeProperty(prop);
    }
    for (const el of [P.refs.speaker, P.refs.text]) {
      if (!el) continue;
      for (const prop of ['position', 'left', 'top', 'width', 'height', 'margin', 'font-size']) {
        el.style.removeProperty(prop);
      }
    }
  }

  _showWindow(show, delay = 0) {
    clearTimeout(this._windowTimer);
    const apply = () => {
      this._windowTimer = null;
      if (this._dead) return;
      this._windowHidden = !show;
      this.player.setWindowMode(show ? (this.windowMode || 'avg') : 'hidden');
      this._applyWindowGeometry(show ? (this.windowMode || 'avg') : 'hidden');
    };
    const ms = Math.max(0, Number(delay) || 0) * 1000 / (this.rate || 1);
    if (ms) this._windowTimer = setTimeout(apply, ms);
    else apply();
  }

  /** Preserve every official sorting order within SpriteCamera's stacking space.
   * The portrait host must not create a stacking context: Order=9 portraits go
   * between backgrounds, and Order=300 portraits go in front of black Sprites. */
  _applyLayerOrder() {
    const st = document.getElementById('stage');
    if (!st) return;
    this._sortBgLayers();
    const ch = document.getElementById('stage-charas');
    if (ch) ch.style.zIndex = 'auto';
    for (const el of this._overlays.values()) {
      el.style.zIndex = String(this._localZ(this._orderOf(el.dataset.layer, 200)));
    }
    const FX = globalThis.StoryFX;
    if (FX?.live) for (const rec of FX.live.values()) {
      const ord = rec.order != null ? rec.order : this._orderOf(rec.layer || 'EffectLayer', 35);
      rec.el.style.zIndex = String(this._localZ(ord));
    }
    globalThis.StoryPortrait?.setLayerOrders?.(this.layerOrder);
  }

  _orderOf(layerName, fallback) {
    if (layerName && this.layerOrder[layerName] != null) return this.layerOrder[layerName];
    return UTAGE.layerOrder(layerName, fallback);
  }

  /** Official integer Canvas.sortingOrder, inside the world's UI boundary. */
  _localZ(order) {
    return Math.round(Number(order) || 0);
  }

  paintCharas() {
    const host = this.player.refs.charas;
    const P = globalThis.StoryPortrait;
    const speaker = this._speaker || this.player._focusSpeaker || '';
    /* B-06：官方 GrayOutController 不按人数分叉 —— 单人站场也参与说话人高亮
     * （main #FFFFFF / sub #7F7F7F ×.99）；只有「旁白/无说话人」保持显式明暗。
     * 旧实现的 `multi >= 2` 门让 2,118 本的单人镜头从不压暗。 */
    if (P) {
      const map = new Map();
      for (const [name, st] of this.charas) {
        /* Tween 的 isDark 是显式明暗；说话人高亮只改生效值，不能写回 explicit */
        const explicit = !!st.dark;
        let dark = explicit;
        if (speaker) dark = !namesMatchSpeaker(speaker, name);
        if (this._noGrayOut.some((p) => namesMatchSpeaker(p, name))) dark = false;
        map.set(name, {
          pos: st.pos || '中',
          layer: st.pos || '中',
          order: this._orderOf(st.pos, 190),
          localX: st.localX,
          localY: st.localY,
          expr: (st.expr || 'Idle').split(',')[0],
          dark,
          darkExplicit: explicit,
          alpha: st.alpha ?? 1,
          /* 登场淡入参数（Character 命令的 fadeTime/delay，缺省 0.2s/0.04s）：
           * StoryPortrait 只在建槽那一刻消费（--in-dur/--in-delay 或 Live2D 首帧），
           * 之后的 pattern 切换官方不重触发 FadeIn。 */
          fade: st.fade,
          fadeDelay: st.fadeDelay,
          /* 通讯染色（AddEffect）：作为状态交给 StoryPortrait 派生，
           * 别在 applyEffect 里一次性 classList.add —— 会被 _applyState 的整体
           * className 赋值抹掉（2026-09-30 实测的竞态）。scanFlavor 同理。
           * commTransient = D2 的入场瞬态 commColor（首次 Text 前清除）。 */
          comm: !!st.comm,
          commTransient: !!st.commTransient,
          scanFlavor: st.scanFlavor || '',
          fx: st.fx || '',
          scale: st.scale,
          maskHeight: st.maskHeight,
        });
      }
      P.attach(host);
      P.focusSpeaker?.(speaker, this._noGrayOut);
      P.setStage(map);
      return;
    }
    host.replaceChildren();
    for (const [name, st] of this.charas) {
      const color = CHAR_PALETTE[name] || CHAR_PALETTE['默认'];
      const pos = POS_MAP[st.pos] || 2;
      let dark = !!st.dark;
      if (speaker) dark = !namesMatchSpeaker(speaker, name);
      if (this._noGrayOut.some((p) => namesMatchSpeaker(p, name))) dark = false;
      const el = document.createElement('div');
      el.className = `chara pos-${pos}` + (dark ? ' dark' : '') + ' enter';
      el.innerHTML = `<div class="body" style="background:linear-gradient(180deg, ${color}bb, ${color}44 55%, #0b0c0eee)"><div class="face-dot"></div></div><div class="tag">${escapeHtml(UTAGE.displayName(name))}${st.expr ? ' · ' + st.expr.split(',')[0] : ''}</div>`;
      el.style.opacity = String(st.alpha ?? 1);
      host.append(el);
    }
  }

  /* ---- 多背景图层 ----
   * 官方不是「一个背景」：`Bg` 的 layerName 决定画在哪一层，全库 371 行 / 112 本书
   * 用到了双背景（Back/Front 并存）。真值（data/utage_setting.json 的 layers）：
   *   BgDefault 5 · BgBackForDoubleBg 10 · DoubleBgBackChange 14 · DoubleBgBackEffect 15
   *   BgFrontForDoubleBg 20 · DoubleBgFrontEffect 25 · BgFrontForChange 29
   *   BgCGBackGround 30 · BgCG 31 · EffectLayer 35（监牢内角色为 9，普通角色为 190）
   * 典型用法是**马车戏**：DoubleBgBackChange=车窗遮罩(_Mask)、BgBackForDoubleBg=车外风景、
   * BgFrontForDoubleBg=车内壁 —— 两层同屏，透过车窗看外面。
   * 实现：按 layerName 各建一个 `.bg-layer` 元素，与 #stage-bg（BgDefault）一起按
   * Order 同时设置整数 z-index；DOM 顺序决定同 Order 下的先后。 */

  /** 取（或建）某一背景层的元素。BgDefault 复用 #stage-bg。 */
  _bgEl(layer) {
    const name = layer || 'BgDefault';
    const rec = this.bgLayers.get(name);
    if (rec && rec.el && rec.el.isConnected) return rec.el;
    let el;
    if (name === 'BgDefault') {
      el = this.player.refs.bg;
    } else {
      el = document.createElement('div');
      el.className = 'stage-bg bg-layer';
      el.dataset.bgLayer = name;
      el.style.opacity = '1';
    }
    const order = this._orderOf(name, 5);
    this.bgLayers.set(name, { el, layer: name, order, name: null });
    this._sortBgLayers();
    return el;
  }

  /** 按 Order 把各背景层插到 #stage-charas 之前（升序 = 从后往前画）。 */
  _sortBgLayers() {
    const ch = document.getElementById('stage-charas');
    const host = UTAGE.world();
    if (!ch || !host) return;
    const list = [...this.bgLayers.values()].sort((a, b) => a.order - b.order);
    for (const rec of list) {
      /* ⚠ 不能用 `!rec.el.isConnected` 过滤：刚建出来的元素还没进 DOM，
       * 那样会把它永久留在文档外面（背景层永远不会出现）。 */
      if (!rec.el) continue;
      rec.order = this._orderOf(rec.layer, rec.order);
      rec.el.style.zIndex = String(this._localZ(rec.order));
      if (rec.el.nextElementSibling !== ch) host.insertBefore(rec.el, ch);
      const ov = this._bgTransitions.get(rec.layer)?.ov;
      if (ov) {
        ov.style.zIndex = rec.el.style.zIndex;
        host.insertBefore(ov, ch);
      }
    }
  }

  /** 当前挂着某张背景图的层（BgOff 是**按对象名**摘的，名字才是主键）。 */
  _bgRecByName(bgName) {
    if (!bgName) return null;
    for (const [layer, rec] of this._bgTransitions) {
      if (!rec.off && rec.name === bgName) return this.bgLayers.get(layer) || null;
    }
    for (const rec of this.bgLayers.values()) if (rec.name === bgName) return rec;
    return null;
  }

  /* ---- 背景资源路径解析（男女指挥官 CG 变体）----
   * 真值：data/stage/bg_assets.json（tools/export_stage_art.py 生成）。
   * 9 个已引用 Bg 的 `FileName` 与 `FileName1` 指向不同男女图（10 次引用），
   * 导出成 `<label>__male.png` / `<label>__female.png`。官方 Bg 绘制按玩家身份
   * （BootInit gender）选图；本仓身份唯一源 = js/index-model.js `playerIdentity()`
   * （localStorage gf2-player-gender / ?gender=）。
   * BgOff / ChangeLayer 仍用**原 label**（名字是对象主键），只有真正的贴图路径按性别解析。 */
  _playerGender() {
    try {
      if (typeof playerIdentity === 'function') {
        const g = playerIdentity().gender;
        if (g === 'female' || g === 'male') return g;
      }
    } catch (_) { /* file:// 或尚未装载 */ }
    return 'male';
  }

  /** 预取背景资源清单；落地后重画当前背景（首帧早于清单时纠正错图）。 */
  _bgAssetsManifest() {
    if (this._bgAssetsMap !== undefined) return this._bgAssetsMap;
    this._bgAssetsMap = null;
    try {
      fetch('data/stage/bg_assets.json')
        .then((r) => (r.ok ? r.json() : null))
        .then((j) => {
          if (this._dead) return;
          this._bgAssetsMap = (j && j.items) || null;
          this._bgSamplingByUrl = new Map();
          for (const item of Object.values(this._bgAssetsMap || {})) {
            for (const [kind, sampling] of Object.entries(item.sampling || {})) {
              const file = kind === 'single' || kind === 'prefab' ? item.file : item[kind];
              if (file) this._bgSamplingByUrl.set(new URL(file, document.baseURI).href, sampling);
            }
          }
          this._bgAssetsReady = true;
          this._repaintGenderBg();
        })
        .catch(() => { this._bgAssetsMap = null; });
    } catch (_) { this._bgAssetsMap = null; /* file:// 直开无 fetch */ }
    return null;
  }

  /** label → 实际 PNG 路径（性别变体优先；无变体/未导出回退原路径）。 */
  _bgResolvedFile(name) {
    if (!name) return null;
    const items = this._bgAssetsMap;
    const rec = items && items[name];
    if (rec) {
      if (rec.gender) {
        const g = this._playerGender();
        const p = rec[g] || rec.male || rec.female;
        if (p) return p;
      }
      if (rec.file) return rec.file;
    }
    /* 清单未就绪 / 未登记：保持旧行为（同名 PNG），不许因为清单迟到就丢图 */
    return `assets/stage/png/${name}.png`;
  }

  _bgPictureSize(name, width, height) {
    const prefab = this._bgAssetsMap?.[name]?.prefab;
    if (prefab) {
      return `${prefab.rect[0] / UTAGE.DESIGN_W * 100}% ${prefab.rect[1] / UTAGE.DESIGN_H * 100}%`;
    }
    return UTAGE.backgroundSize(name, width, height);
  }

  _mountBgPrefab(name, el) {
    const fx = globalThis.StoryFX;
    if (UTAGE.textures[name]?.FileType !== 'Custom2DBg' || !fx || el._bgPrefab?.name === name) return;
    const token = { name, el };
    el._bgPrefab = token;
    const play = () => {
      if (this._dead || token.el._bgPrefab !== token || !token.el.isConnected) return;
      const id = this._bgPrefabSerial = (this._bgPrefabSerial || 0) + 1;
      token.fx = fx.play(name, { host: token.el, layer: `bg-prefab-${id}`, backgroundPrefab: true });
      if (token.fx) token.fx.el.dataset.bgPrefab = name;
    };
    if (fx.manifest) play();
    else fx.ready?.then(play);
  }

  _clearBgPrefab(el) {
    const token = el?._bgPrefab;
    if (!token) return;
    delete el._bgPrefab;
    if (token.fx) globalThis.StoryFX?.stop(token.fx.key, { exact: true });
  }

  _moveBgPrefab(from, to) {
    if (!from || from === to) return;
    this._clearBgPrefab(to);
    const token = from._bgPrefab;
    if (!token) return;
    delete from._bgPrefab;
    to._bgPrefab = token;
    token.el = to;
    if (token.fx) to.append(token.fx.el);
  }

  /** 清单迟到时把当前各层背景按性别解析重画（只在没有进行中的转场时）。 */
  _repaintGenderBg() {
    if (!this._bgAssetsReady || this._dead) return;
    for (const rec of this._bgTransitions.values()) {
      if (rec.ov) this._invalidateBgBokeh(rec.ov);
      if (rec.ov && this._bgAssetsMap?.[rec.name]?.prefab) {
        rec.ov.style.backgroundSize = this._bgPictureSize(rec.name);
      }
    }
    for (const [layer, rec] of this.bgLayers) {
      if (!rec || !rec.name) continue;
      if (this._bgTransitions && this._bgTransitions.get(layer)) continue;   // 转场自己的 overlay 会画
      this.paintBg(rec.name, layer);
    }
  }

  paintBg(name, layer, incomingMaterial) {
    const layerName = layer || 'BgDefault';
    this.bgName = layerName === 'BgDefault' ? name : this.bgName;   // 兼容旧字段
    const el = this._bgEl(layerName);              // 取（或建）这一层的元素
    /* Bg 命令 = 重建背景对象：官方新对象没有上一张图的 AddEffect 材质，旧覆盖层必须摘掉。
     * 但 fade 转场结束时 _commitBgXf 会拿**同一个元素**再 paintBg 一次同名背景
     * （A35006 r21 Bg fade=1 → r23 AddEffect → t+1s commit 重画）；同名要保留效果，
     * 否则真机「背景进入通讯态」会在淡入完成后瞬间消失。 */
    const holo = el._fxHolo;
    if (holo && holo.canvas.dataset.target !== name) this._clearGraphicHolo(el);
    const target = this.bgLayers.get(layerName);
    if (target.name !== name || !target.materialObject || incomingMaterial) {
      this._resetElShader(el);
      this._clearBgPrefab(el);
      target.materialObject = incomingMaterial || { name, el };
      target.materialObject.el = el;
    }
    const materialObject = target.materialObject;
    target.name = name;                            // BgOff 按名字摘，所以名字要记在层上
    if (!incomingMaterial) this._mountBgPrefab(name, el);
    /* 贴图路径按玩家性别解析（男女指挥官 CG）；label 本身不变。 */
    const file = name ? this._bgResolvedFile(name) : null;
    /* 占位类只在真去取文件且取不到时挂上；一旦有别的绘制接管 inline background 就自动失效 */
    el.classList.remove('bg-missing');
    el.querySelector(':scope > .bg-source-overflow')?.remove();
    const solid = SOLID_BG[name];
    if (solid) {
      el.style.background = solid;
      el.style.opacity = '1';
      return;
    }
    if (file) {
      /* Only keep the preload slab on BgDefault while decoding; overlay layers
       * (e.g. BgFrontForDoubleBg) rely on PNG alpha to show layers underneath. */
      const preBg = layerName === 'BgDefault' ? '#1a2834 ' : '';
      el.style.background = `${preBg}url("${file}") center/${this._bgPictureSize(name)} no-repeat`;
      const img = new Image();
      materialObject.bgSource = img;
      /* 这两个回调可能在**换本之后**才到点（舞台图 3-4MB）。此时旧实例的 `bgName`
       * 仍等于 name，光比 bgName 挡不住，会把上一本的图盖回共享的 #stage-bg 上
       * —— 必须同时认 stop() 打的 _dead 标记。
       * 多图层下还要认**这一层**当前的图名：别的层换图不能把这张画回去。 */
      const stillMine = () => {
        return this.bgLayers.get(target.layer) === target
          && target.materialObject === materialObject && materialObject.bgSource === img;
      };
      img.onload = () => {
        if (this._dead || !stillMine()) return;
        const current = target.el;
        current.style.background = `url("${file}") center/${this._bgPictureSize(name, img.naturalWidth, img.naturalHeight)} no-repeat`;
        this._showBgSourceOverflow(current, img);
        /* 探针读 data-bg-missing 判缺口，图换成功后必须清掉，否则残留会误报 */
        delete current.dataset.bgMissing;
      };
      img.onerror = () => {
        if (this._dead || !stillMine()) return;
        const current = target.el;
        /* 清掉 inline background 让 .bg-missing 的斜纹占位生效，并记下缺的是哪张，
         * 供检查器/探针读（缺图不重试，补完资源要刷新页面才生效）。 */
        current.style.background = '';
        current.dataset.bgMissing = name;
        current.classList.add('bg-missing');
      };
      img.src = file;
    } else {
      el.style.background = sceneCss(name);
    }
    el.style.opacity = '1';
    this._invalidateBgBokeh(el);
    el.style.transition = 'opacity .35s ease, background .3s, filter .5s ease';
  }

  /** 完成指定背景层的转场；换本只取消，跳过时提交终态。 */
  _commitBgXf(layer) {
    const layers = layer ? [layer] : [...this._bgTransitions.keys()];
    for (const key of layers) {
      const rec = this._bgTransitions.get(key);
      if (!rec) continue;
      this._bgTransitions.delete(key);
      rec.tw?.kill();
      rec.ov?.remove();
      if (this._dead) {
        this._clearGraphicHolo(rec.ov);
        this._clearBgPrefab(rec.ov);
        continue;
      }
      if (rec.off) {
        const current = this.bgLayers.get(key);
        if (current?.el === rec.el) {
          this._clearGraphicHolo(current.el);
          this._clearBgPrefab(current.el);
          current.el.querySelector(':scope > .bg-source-overflow')?.remove();
          this._resetElShader(current.el);
          this._dropTweenOffset(current.name);
          current.el.style.transform = '';
          current.name = null;
          current.materialObject = null;
          current.el.style.opacity = '0';
          if (key === 'BgDefault') this.bgName = null;
          else { current.el.remove(); this.bgLayers.delete(key); }
        }
      } else if (rec.name) {
        this.paintBg(rec.name, key, rec.materialObject);
        const current = this.bgLayers.get(key);
        this._moveShaderMaterial(rec.ov, current.el);
        this._moveBgPrefab(rec.ov, current.el);
        this._moveBgSourceOverflow(rec.ov, current.el);
        const effect = rec.ov?._fxHolo;
        if (effect) {
          this._clearGraphicHolo(rec.el);
          delete rec.ov._fxHolo;
          rec.el._fxHolo = effect;
          effect.reparent(rec.el);
        }
      }
    }
  }

  _cancelBgTransitions() {
    for (const rec of this._bgTransitions.values()) {
      rec.tw?.kill();
      this._clearGraphicHolo(rec.ov);
      this._clearBgPrefab(rec.ov);
      this._resetElShader(rec.ov);
      rec.ov?.remove();
    }
    this._bgTransitions.clear();
  }

  _clearRetiringBackgrounds() {
    for (const rec of this._retiringBackgrounds || []) {
      rec.tw?.kill();
      this._clearBgPrefab(rec.el);
      this._resetElShader(rec.el);
      rec.el.remove();
    }
    this._retiringBackgrounds?.clear();
  }

  _fadeBackground(item, off = false) {
    const num = (v, fallback = 0) => {
      const n = parseFloat(v);
      return Number.isFinite(n) ? Math.max(0, n) : fallback;
    };
    const fade = num(item.fade, 0.2) / (this.rate || 1);
    const delay = num(item.delay) / (this.rate || 1);
    const targets = off && !item.name ? [...this.bgLayers.values()]
      : off ? [this._bgRecByName(item.name) || this.bgLayers.get(item.name)]
      : [{ layer: item.layer || 'BgDefault' }];
    const transitions = [];
    this._finishOnSkip(item, () => {
      for (const [layer, rec] of transitions) {
        if (this._bgTransitions.get(layer) === rec) this._commitBgXf(layer);
      }
    });
    for (const target of targets) {
      if (!target) continue;
      const layer = target.layer;
      this._commitBgXf(layer);
      const el = this._bgEl(layer);
      const current = this.bgLayers.get(layer);
      if (!off && current && current.name === item.name) continue;
      /* 换图 = 新背景对象：旧 label 的补间偏移记账必须丢（官方对象销毁后
       * localPosition 归零），元素上残留的 translate 也一起清 —— 否则新图的
       * 第一条 Tween 会把「旧图的位移」当成基址再叠一次。 */
      if (!off && current && current.name && current.name !== item.name) {
        this._dropTweenOffset(current.name);
        if (el) {
          el.style.transform = '';
          if (this._projectedBgRamps?.has(el)) this._projectBgRamp(el);
        }
      }
      const rec = { name: item.name, el, off, ov: null, tw: null };
      this._bgTransitions.set(layer, rec);
      transitions.push([layer, rec]);
      const own = () => !this._dead && this._bgTransitions.get(layer) === rec;
      if (!off) {
        const ov = document.createElement('div');
        ov.className = 'bg-crossfade';
        ov.style.cssText = 'position:absolute;inset:0;pointer-events:none;opacity:0;';
        ov.style.zIndex = String(this._localZ(this._orderOf(layer, 5)));
        const solid = SOLID_BG[item.name];
        const file = this._bgResolvedFile(item.name);
        ov.style.background = solid || `url("${file}") center/${this._bgPictureSize(item.name)} no-repeat`;
        el.parentNode.insertBefore(ov, el.nextSibling);
        rec.ov = ov;
        this._mountBgPrefab(item.name, ov);
        rec.materialObject = { name: item.name, el: ov };
      }
      const go = () => {
        if (!own()) return;
        const from = parseFloat(getComputedStyle(el).opacity) || 0;
        el.style.transition = 'none';
        const finish = () => { if (own()) this._commitBgXf(layer); };
        if (!fade && !delay) { finish(); return; }
        // Utage EaseType defaults to Linear, independently of iTween's default.
        rec.tw = new ITween.Tween({
          targetName: '#bg:' + layer, op: 'AlphaTo', alpha0: 0, alpha1: 1,
          time: fade, start: delay, ease: item.ease || 'Linear',
          apply: ({ alpha }) => {
            if (!own()) return;
            const k = Math.max(0, Math.min(1, alpha));
            el.style.opacity = String(from * (1 - k));
            if (rec.ov) rec.ov.style.opacity = String(k);
          }, oncomplete: finish,
        });
      };
      if (off || SOLID_BG[item.name] || (!fade && !delay)) go();
      else {
        const pre = new Image();
        pre.onload = () => {
          if (!own()) return;
          rec.ov.style.backgroundSize = this._bgPictureSize(item.name, pre.naturalWidth, pre.naturalHeight);
          this._showBgSourceOverflow(rec.ov, pre);
          go();
        };
        pre.onerror = go;
        pre.src = this._bgResolvedFile(item.name) || `assets/stage/png/${item.name}.png`;
      }
      if (!off) this.bgLayer = layer;
    }
  }

  /* ---- Tween / Shake：ITween rAF 引擎（js/itween.js，公式逐 IL 移植） ----
   * 旧实现用 CSS transition + 按字段猜缓动，与实机手感不符：
   *   1) easeType 在 Arg4（4459 条没写 → 缺省 easeInQuad；2354 条 easeInOutElastic
   *      被旧代码当 ease-in-out 处理）；
   *   2) loop=N 按指定次数播放，loop=0 持续到停止或目标退场；
   *   3) punch/shake 是「基址+衰减振荡」，CSS keyframes 的形状对不上。
   * x/y 是 Utage 设计像素，k 换算到舞台像素。 */
  applyTween(item) {
    this._tweenSpan = null;
    /* `Shake` 命令**没有 op 列**。IL（AdvCommandShake.InitTweenData rva=0x5FF520）里
     * iTweenType 是**硬编码** `ldc.i4.s 17` = `ShakePosition`，params/ease/loop 依次
     * 取 col22/col23/col24。而 build_stages 把 Shake 与 Tween 共用一条分支、op 从
     * Arg2 取 —— 语料里 Shake 的 Arg2 **105/105 为空**，于是落到下面的
     * `op || 'MoveTo'`：撞击抖动变成一次性 easeInQuad 平移，而且 `restore` 的
     * `/^(Punch|Shake)/` 匹配不到空 op，**结束不回基址**（背景/立绘永久偏移）。
     * 这里按官方语义兜底成 ShakePosition（对应地，Shake 的 params 落在 Arg3 ⇒
     * build_stages 已把它当 params 带出，见那里的 `_g(raw, 22)`）。 */
    const op = item.op || (item.type === 'shake' ? 'ShakePosition' : '');
    const p0 = parseTweenParams(substParams(item.params, this.vars));
    const p = {};
    for (const k of Object.keys(p0)) p[k] = parseTweenValue(p0[k]);
    const easeName = item.easeType || item.ease || '';
    const target = item.target || '';
    const isShake = /^(Shake|Punch)/.test(op);
    const el = this._findTarget(target, { exact: isShake });
    if (!el || (isShake && !el.isConnected)) {
      /* 立绘槽位/Live2D、带 delay 的 Particle、道具 sprite 都是**异步挂载**；
       * 官方 Character/Particle 对象在 AddEffect/Tween 执行时已同步存在，所以
       * 这些 Tween 官方能生效。以前这里直接 return = 视觉整条丢掉（新剧情 32 本
       * 动态审计约 205 次）。目标属于「已登场但 DOM 还没挂好 / 粒子道具在 pending」
       * 时短延迟重放；真正不存在的目标（悬空 bg/未登场角色）保持 no-op，与官方一致。 */
      if (this._canDeferTween(target)) return this._deferTween(item);
      return;
    }
    const T = globalThis.ITween;
    if (!T) return this._applyTweenCSS(item, p, el, op);

    const x = Number(p.x) || 0;
    const y = Number(p.y) || 0;
    /* Utage 设计像素 → 舞台 CSS 像素：系数 = 容器宽/1280（见 _unitK 的真值链），
     * 旧代码写死 0.35 —— 桌面差 2.45 倍、录制差 4.29 倍。 */
    const k = this._unitK();
    const px = x * k, py = y * k;
    const isScale = /^Scale/.test(op);
    /* 官方的 alpha 淡入淡出全走 Color 系 tween（656 条，params 清一色 alpha= 键、
     * 无 rgb/color）：ColorTo alpha=A = 从当前淡到 A；ColorFrom alpha=A = 从 A 淡回
     * 当前。旧实现两条链都断：itween._apply 对 ColorTo 恒取 alpha=1，这里补挂 alpha
     * 的正则又不含 Color 系 —— 656 条淡入淡出全部空转（黑幕退场 197 条在内）。 */
    const isColor = /^(ColorTo|ColorFrom|AlphaTo)$/.test(op);
    const isMove = /^(MoveTo|MoveBy|MoveAdd|MoveFrom)$/.test(op);
    /* 目标是台上的角色槽位时：Live2D 模型画在共享画布上，CSS transform 够不着它，
     * 补间存续期间要让它逐帧重投影（StoryPortrait.follow / unfollow）。 */
    const P = globalThis.StoryPortrait;
    const slot = P && P.slots && P.slots.get(target);
    const following = (isMove || isScale || isShake) && !!slot;
    if (following) P.follow?.(slot);
    const curOpacity = () => {
      const v = parseFloat(globalThis.getComputedStyle ? getComputedStyle(el).opacity : el.style.opacity);
      return Number.isFinite(v) ? v : 1;
    };
    /* Color 系的 alpha 端点（ColorFrom 反过来：参数值是起点，当前值是终点） */
    const alphaTo = Number.isFinite(Number(p.alpha)) ? Number(p.alpha) : null;
    /* tween 接管透明度前掐掉元素上残留的 CSS opacity 过渡（黑幕 Sprite 挂着
     * transition: opacity；不清的话 rAF 每帧写值都被过渡拖住，官方是 tween 直驱）。
     * 被清的路径都会自愈：sprite_off / chara_off / paintBg 各自重设 transition。 */
    if (isColor) el.style.transition = 'none';
    /* Shake 命令缺省振幅 x=30 y=30（IL AdvCommandShake.InitTweenData：params 里
     * **既没有 `x=` 也没有 `y=`** 时才追加 `" x=30 y=30"`）。旧写法 `!p.x && !p.y`
     * 把「显式写了 x=0」也当成没写 —— 语料里 `y=0` 有 60 行，会被套上 30 的缺省值。 */
    const hasX = /(^|\s)x=/.test(String(item.params || ''));
    const hasY = /(^|\s)y=/.test(String(item.params || ''));
    const shakeDefault = item.type === 'shake' && !hasX && !hasY ? { x: 30, y: 30 } : null;
    const ax = shakeDefault ? shakeDefault.x * k : px;
    const ay = shakeDefault ? shakeDefault.y * k : py;

    /* **replace 缺省是 false**（IL AdvCommandTween.ctor：`ParseCell(27, ldc.i4.0)`，
     * 只有 `if (replace)` 才 Cancel 旧补间；语料 replace **10438/10438 全空**）。
     * 旧代码无条件 `old.kill()` 还写着「replace 常开」—— 于是 2858 行「在一条
     * loop 补间还活着时起新补间」把循环提前杀掉了（呼吸/悬浮/速度线流动）。
     * 同目标的多条补间靠 `_tweenOffsets` 各写自己那一路偏移，最终由
     * `_paintTweenTransform` 合成一次 transform（谁最后写都不会互相盖掉）。 */
    const T2 = this._tweens || (this._tweens = new Map());
    const prev = T2.get(target);
    if (prev && item.replace && !/^(false|0)$/i.test(String(item.replace))) {
      for (const t of prev) t.kill();
      T2.delete(target);
    }

    /* iTween 端点语义（`AdvITweenPlayer` → iTween，IL 实证）：
     *   MoveTo   = localPosition **绝对**设到参数值，从当前值出发；
     *   MoveBy/Add = 相对当前值叠加；MoveFrom = 从参数值回到当前值。
     * 旧实现恒 `ease(0, x, t)`：每条补间都从基址起算，连续两次 MoveTo 会先瞬跳回
     * 基址（A09014 r139 的 `x=0` 归位、A10001 的 `x=-250 → x=0` 都是这种写法）。
     * 端点算好放进 x0/x1、y0/y1（y 是 Utage 空间，正=上，见 _paintTweenTransform）。 */
    const rec = this._tweenOffset(target);
    rec.el = el;
    const shake = isShake ? { x: 0, y: 0 } : null;
    if (shake) (rec.shakes ||= new Set()).add(shake);
    const curX = Number(rec.x) || 0, curY = Number(rec.y) || 0;
    const curS = Number.isFinite(Number(rec.scale)) ? Number(rec.scale) : 1;
    const curSY = Number.isFinite(Number(rec.scaleY)) ? Number(rec.scaleY) : curS;
    let x0 = curX, x1 = px, y0 = curY, y1 = py;
    let sx0 = curS, sx1 = curS, sy0 = curSY, sy1 = curSY;
    if (isMove) {
      if (op === 'MoveFrom') { x0 = px; x1 = curX; y0 = py; y1 = curY; }
      else if (op === 'MoveBy' || op === 'MoveAdd') { x1 = curX + px; y1 = curY + py; }
    } else if (isScale) {
      const sxIn = Number(p.x);
      const valX = Number.isFinite(sxIn) ? sxIn : 1;
      const syIn = Number.isFinite(Number(p.y)) ? Number(p.y) : valX;
      if (op === 'ScaleFrom') { sx0 = valX; sx1 = curS; sy0 = syIn; sy1 = curSY; }
      else if (op === 'ScaleBy' || op === 'ScaleAdd') { sx1 = curS * valX; sy1 = curSY * syIn; }
      else { sx1 = valX; sy1 = syIn; }      // ScaleTo
    }

    const tw = new T.Tween({
      targetName: target,
      op: op || 'MoveTo',
      x: ax, y: ay,
      x0, x1, y0, y1, sx0, sx1, sy0, sy1,
      sx: Number(p.x), sy: Number(p.y),        // 兼容：只给 sx 的旧调用
      time: p.time, speed: p.speed, start: p.start, delay: p.delay,
      /* speed 模式的时长 = 端点距离/speed，距离用 iTween 的设计空间口径（与舞台像素
       * 宽度无关，见 itween.js 构造器）：缩放 √(Δsx²+Δsy²)、位移设计像素距离、
       * Color/alpha 用透明度差、Punch/Shake 用振幅模。旧实现按乘过 k 的 CSS 像素算，
       * 同一行在 1280/640 宽舞台得到 500/250 ms（A16003 r253 官方 ≈235.7 ms）。 */
      dist: isScale
        ? Math.hypot(Number(sx1) - Number(sx0), Number(sy1) - Number(sy0))
        : isColor
          ? Math.abs((Number.isFinite(Number(p.alpha)) ? Number(p.alpha) : curOpacity()) - curOpacity())
          : isMove
            ? Math.hypot((x1 - x0) / (k || 1), (y1 - y0) / (k || 1))
            : Math.hypot(ax, ay) / (k || 1),
      ease: easeName, loop: item.loopType, rate: isShake ? this.rate : 1,
      /* ColorFrom 不带 alpha 参数时（官方 13 条都带，防将来）别让 null 被 Number() 吞成 0 */
      alpha0: isColor ? (op === 'ColorFrom' ? (alphaTo ?? curOpacity()) : curOpacity()) : undefined,
      alpha1: isColor ? (op === 'ColorFrom' ? curOpacity() : (alphaTo ?? curOpacity())) : undefined,
      apply: (o) => {
        if (isScale) {
          rec.scale = Number.isFinite(Number(o.scale)) ? Number(o.scale) : 1;
          rec.scaleY = Number.isFinite(Number(o.scaleY)) ? Number(o.scaleY) : rec.scale;
        } else if (isColor) {
          const a = Number(o.alpha);
          if (Number.isFinite(a)) rec.alpha = Math.min(1, Math.max(0, a));
        } else if (shake) {
          shake.x = Number(o.x) || 0;
          shake.y = Number(o.y) || 0;
        } else {
          rec.x = Number(o.x) || 0;
          rec.y = Number(o.y) || 0;
        }
        this._paintTweenTransform(target, rec.el, rec);
      },
      restore: shake ? () => {
        rec.shakes.delete(shake);
        this._paintTweenTransform(target, rec.el, rec);
      } : undefined,
      onKill: () => { if (following) P?.unfollow?.(slot); },
    });
    const list = (T2.get(target) || []).filter(t => !t.dead);
    list.push(tw);
    T2.set(target, list);
    const commandTweens = [tw];
    this._finishOnSkip(item, () => commandTweens.forEach(t => t.finish()),
      () => commandTweens.some(t => !t.dead));
    this._tweenSpan = { ms: tw.totalDuration, loop: tw.totalDuration === Infinity };
    // alpha 参数（643 条）：Move 类 tween 上以透明度收尾
    if (Number.isFinite(Number(p.alpha)) && /^(Punch|Shake|Move|Scale)/.test(op)) {
      const from = rec.alpha ?? curOpacity();
      const to = Number(p.alpha);
      /* targetName 用**裸目标名**（旧代码写 `target + '#alpha'`，于是 TweenOff 的
       * `iTween.StopByName(target)` 停不到它 —— 643 行带 alpha= 的淡入淡出会脱离
       * TweenOff / replace 的管辖，一直跑到终点，黑幕与立绘的透明度收不住）。
       * 用同名后 StopByName 能一起停；同目标多条并存也不会互相杀。 */
      const at = new T.Tween({
        targetName: target, op: 'AlphaTo',
        time: p.time, speed: p.speed, start: p.start, delay: p.delay,
        dist: Math.abs(to - from),
        ease: easeName, loop: 'none', rate: isShake ? this.rate : 1,
        shake: isShake,
        alpha0: from, alpha1: to,
        apply: (o) => {
          rec.alpha = Math.min(1, Math.max(0, Number(o.alpha)));
          this._paintTweenTransform(target, rec.el, rec);
        },
      });
      /* 与 Color 系同一条处理：rAF 逐帧写 opacity，必须掐掉元素自带的
       * `transition: opacity`（`.chara` 挂着 .2s linear），否则每帧值都被过渡
       * 二次插值，淡入淡出比官方慢半拍。 */
      el.style.transition = 'none';
      commandTweens.push(at);
      const listA = T2.get(target) || [];
      listA.push(at);
      T2.set(target, listA);
    }
  }

  /* ---- Tween 的多路偏移模型（replace=false 时多条补间并存） ----
   * 官方 `AdvCommandTween` 的 replace 缺省 false，同一个对象上可以同时跑
   * Move/Scale/Punch/Shake/Color 多条补间。它们**各自只写自己那一路**偏移，
   * 由 _paintTweenTransform 合成一次 transform —— 若每条补间都直接整体写
   * `el.style.transform`，后写的那条会把先写的位移/缩放抹掉。 */
  _tweenOffset(target, create = true) {
    const M = this._tweenOffsets || (this._tweenOffsets = new Map());
    let rec = M.get(target);
    if (!rec && create) {
      rec = { x: 0, y: 0, scale: 1, scaleY: 1, alpha: null, base: null };
      M.set(target, rec);
    }
    return rec;
  }

  /** 目标对象被销毁时的收尾：官方对象没了，补间的偏移记账也必须清 ——
   *  下一次同名的 Character / Bg 是**新对象**，localPosition 从 0 开始。
   *  （TweenOff 是「活着但停住」，那条要保留偏移，见 stopTweenNow。） */
  _dropTweenOffset(target) {
    if (!target) return;
    for (const tween of this._tweens?.get(target) || []) tween.kill();
    if (this._tweenOffsets) this._tweenOffsets.delete(target);
    if (this._tweens) this._tweens.delete(target);
  }

  _paintTweenTransform(target, el, rec) {
    if (!el || !rec) return;
    if (!rec.base) rec.base = this._tweenBase(el);
    let tx = rec.base.tx + (rec.x || 0);
    /* ⚠️ 坐标系：Utage/iTween 改的是 Unity `localPosition`，**+y = 上**
     * （LayerSetting 角色层 Y=-300 即把枢轴压到画面下方）；CSS `translate` 的 +y
     * 是向下。以前直接透传，所有带 y 的 MoveTo 都反了 —— A14062 春田「缓缓倒下」
     * 配的是 y=-80，A13007「兵蚁在头顶正上方」配 y=+150。输出时取负。 */
    let ty = rec.base.ty + (rec.y || 0);
    if (rec.shakes) {
      for (const shake of rec.shakes) {
        tx += shake.x;
        ty += shake.y;
      }
    }
    const sx = Number.isFinite(rec.scale) ? rec.scale : 1;
    const sy = Number.isFinite(rec.scaleY) ? rec.scaleY : sx;
    const sc = (Math.abs(sx - 1) < 1e-6 && Math.abs(sy - 1) < 1e-6)
      ? '' : (Math.abs(sx - sy) < 1e-6 ? ` scale(${sx})` : ` scale(${sx},${sy})`);
    el.style.transform = `translate(${tx}px, ${-ty}px)${sc}`;
    const ramp = this._projectedBgRamps?.get(el);
    if (ramp && (ramp.ty !== ty || ramp.sy !== sy)) {
      ramp.ty = ty;
      ramp.sy = sy;
      this._projectBgRamp(el);
    }
    if (rec.alpha != null) {
      el.style.opacity = String(rec.alpha);
      /* Live2D 立绘画在共享 PIXI 画布上，CSS opacity 够不着模型：官方 Color 补间
       * （ColorTo/ColorFrom 的 alpha=，以及 Move/Scale 上挂的 alpha= 收尾）写的是
       * AdvEffectColor.FadeAlpha → AdvGraphicObjectCustom2D.OnEffectColorsChange →
       * 模型颜色/alpha 一起变（IL 见 `_analyze/recon-il-portrait.md`；ogas 也是给
       * 角色的 AlphaFilter 建 Color 补间）。所以模型 alpha 必须单独写一份。 */
      const Ps = globalThis.StoryPortrait;
      const alphaSlot = Ps && Ps.slots && Ps.slots.get(target);
      if (alphaSlot && alphaSlot.model && Ps.setTweenAlpha) Ps.setTweenAlpha(alphaSlot, rec.alpha);
    }
  }

  /** 读元素当前 transform 作为 tween 基址（连续位移叠加）。 */
  /** TweenOff 的落点：停挂在该对象上的全部 tween。
   *  换本后迟到的 TweenOff 由 _dead / _resetFx 挡住，不许碰新本的元素。 */
  stopTweenNow(target) {
    const T = globalThis.ITween;
    if (T) T.stopByName(target);   // Punch/Shake 会走 restore 归零；Move/Scale 停在原处
    const el = this._findTarget(target, { exact: true });
    /* 官方 `iTween.Stop` 只停**正在跑的**补间，对象留在**当前**位置（已跑完的
     * 位移/缩放当然也留在原地）。所以这里只摘动画残留，**不清** rec 里的偏移值：
     * 偏移是「相对布局基址的 localPosition」，之后再来 MoveTo 要从这个位置接着走
     * （官方 MoveTo 是从当前 localPosition 出发的绝对值）。
     * 旧代码 `_tweenOffsets.delete(target)` 会把记账清零，下一次补间就从基址起算 ——
     * 视觉上等于瞬跳回原点。 */
    if (el) el.style.animation = '';
    if (this._tweens) this._tweens.delete(target);
    /* 还没等到目标挂载的 Tween 也要被 TweenOff 取消（否则目标 1s 后才出现，
     * 迟到的补间会在「已经 Stop」之后才开始跑）。 */
    this._cancelDeferredTweens(target);
  }

  /* ---- 目标异步挂载的 Tween 延迟重放 ----
   * 真值：官方 Character/Particle/道具对象在 Tween/Shake 执行时**已同步创建**，
   * FindObject 必然命中；本仓立绘槽位（Live2D 加载）、delay 的 Particle、
   * 待补画的 item sprite 是异步 DOM。旧实现 `_findTarget` 返回 null 就 return，
   * 新剧情 32 本动态审计里约 205 次补间整条视觉丢失。
   * 这里只对「已登场但 DOM 未挂好」的目标排队，50ms 重试、上限 5s；
   * 真正不存在的目标（悬空 BG/未登场角色）保持 no-op，与官方 FindObject 一致。 */
  _canDeferTween(target) {
    if (!target) return false;
    if (this.charas && this.charas.has(target)) return true;
    if (this._isParticlePending(target)) return true;
    if (this._pendingItems && this._pendingItems.has(target)) return true;
    if (this.particles && this.particles.has(target)) return true;
    return false;
  }

  _deferTween(item) {
    const target = String(item.target || '');
    const map = this._pendingTweens || (this._pendingTweens = new Map());
    let rec = map.get(target);
    if (!rec) {
      rec = { items: [], t0: (globalThis.performance ? performance.now() : Date.now()), tries: 0, timer: 0 };
      map.set(target, rec);
    }
    /* 官方 replace=true 才取消旧补间；排队中的同一目标也按同语义清掉 */
    if (item.replace && !/^(false|0)$/i.test(String(item.replace))) rec.items.length = 0;
    rec.items.push(item);
    clearTimeout(rec.timer);
    rec.timer = setTimeout(() => this._retryDeferredTweens(target), 50);
    this._recordTweenDefer({ event: 'defer', target, row: item.row, op: item.op || item.type });
  }

  _retryDeferredTweens(target) {
    const map = this._pendingTweens;
    if (!map) return;
    const rec = map.get(target);
    if (!rec) return;
    rec.timer = 0;
    if (this._dead) { map.delete(target); return; }
    const isShake = rec.items.some((it) => {
      const op = it.op || (it.type === 'shake' ? 'ShakePosition' : '');
      return /^(Shake|Punch)/.test(op);
    });
    const el = this._findTarget(target, { exact: false });
    if (el && (!isShake || el.isConnected)) {
      map.delete(target);
      const now = globalThis.performance ? performance.now() : Date.now();
      const elapsed = (now - rec.t0) / 1000 * (this.rate || 1);
      const items = rec.items;
      this._recordTweenDefer({
        event: 'resolve', target, rows: items.map((it) => it.row),
        waitedMs: Math.round(now - rec.t0),
      });
      for (const raw of items) this.applyTween(this._shiftDeferredTween(raw, elapsed));
      return;
    }
    rec.tries += 1;
    if (rec.tries < 100 && this._canDeferTween(target)) {
      rec.timer = setTimeout(() => this._retryDeferredTweens(target), 50);
      return;
    }
    map.delete(target);
    /* target-gone：队列里的角色/粒子/道具在等 DOM 期间已经退场 —— 官方对象随离场
     * 销毁，补间也一起没了，属于**正常取消**而不是丢失；只有 5s 超时才算 drop。 */
    const timedOut = rec.tries >= 100;
    this._recordTweenDefer({
      event: timedOut ? 'drop' : 'cancel', target, rows: rec.items.map((it) => it.row),
      reason: timedOut ? 'timeout-5s' : 'target-gone',
    });
  }

  /** 把延迟掉的时间从 `start=` 里扣掉：目标在 start 之后才挂好时，补间应立即起跑；
   *  目标提前挂好则只扣已过去的 start，保持官方时间轴。 */
  _shiftDeferredTween(item, elapsedSec) {
    if (!elapsedSec || elapsedSec <= 0) return item;
    const params = String(item.params || '');
    if (!/(^|\s)start\s*=/.test(params)) return item;
    const m = /(^|\s)start\s*=\s*(-?[\d.]+)/.exec(params);
    if (!m) return item;
    const shifted = Math.max(0, (parseFloat(m[2]) || 0) - elapsedSec);
    return {
      ...item,
      params: params.replace(/(^|\s)start\s*=\s*-?[\d.]+/, (s, lead) => `${lead}start=${shifted.toFixed(3)}`),
    };
  }

  _cancelDeferredTweens(target) {
    const map = this._pendingTweens;
    if (!map) return;
    const rec = map.get(target);
    if (!rec) return;
    clearTimeout(rec.timer);
    map.delete(target);
    this._recordTweenDefer({ event: 'cancel', target, rows: rec.items.map((it) => it.row) });
  }

  _clearDeferredTweens() {
    if (!this._pendingTweens) return;
    for (const rec of this._pendingTweens.values()) clearTimeout(rec.timer);
    this._pendingTweens.clear();
  }

  _recordTweenDefer(ev) {
    const log = this._tweenDeferLog || (this._tweenDeferLog = []);
    log.push(ev);
    if (log.length > 300) log.splice(0, log.length - 300);
  }

  /* 读元素**当前** transform 作为基址（连续位移叠加）。
   * 只取平移与缩放；多路补间各自的偏移由 `_tweenOffsets` 单独记账，
   * 不从这里反推（否则随机量/多路量会被当成新基址吃进去）。
   * CSS 的 y 向下、Utage 的 y 向上 —— 基址换算回 Utage 空间，与 rec 同一口径。 */
  _tweenBase(el) {
    let tx = 0, ty = 0, scale = 1;
    const m = /translate\((-?[\d.]+)px,\s*(-?[\d.]+)px\)(?:\s*scale\(([\d.,\s]+)\))?/.exec(el.style.transform || '');
    if (m) {
      tx = parseFloat(m[1]) || 0;
      ty = -(parseFloat(m[2]) || 0);
      if (m[3]) scale = parseFloat(String(m[3]).split(',')[0]) || 1;
    }
    return { tx, ty, scale };
  }

  /** 无 ITween 时的 CSS 近似（旧路径，保持行为）。 */
  _applyTweenCSS(item, p, el, op) {
    const ease = EASE_CSS[item.wait] || (item.wait ? 'ease-out' : 'ease-in-out');
    const dur = (parseFloat(p.time) || 0.5) * 1000;
    const delay = (parseFloat(p.start) || 0) * 1000;
    /* 同样是给 WaitType 用：CSS 路径的跨度 = start 延迟 + 动画时长 */
    this._tweenSpan = { ms: delay + dur, loop: false };
    const x = parseFloat(p.x) || 0;
    const y = parseFloat(p.y) || 0;
    const k = this._unitK();   // 与主路径同一套换算（容器宽/1280）
    /* 与主路径同一坐标系：Utage 的 y 正=上，CSS 的 y 正=下，写进 DOM 时取负。 */
    if (op === 'PunchPosition') {
      el.style.animation = 'none';
      void el.offsetWidth;
      el.style.animation = `punchXY ${dur}ms ${ease} ${delay}ms`;
      el.style.setProperty('--punch-x', `${x * k}px`);
      el.style.setProperty('--punch-y', `${-y * k}px`);
    } else if (op === 'ShakePosition') {
      el.style.animation = 'none';
      void el.offsetWidth;
      el.style.animation = `shakeXY ${dur}ms ease-in-out ${delay}ms`;
      el.style.setProperty('--shake-x', `${x * k}px`);
      el.style.setProperty('--shake-y', `${-y * k}px`);
    } else if (op === 'MoveTo' || op === 'MoveBy') {
      el.style.transition = `transform ${dur}ms ${ease} ${delay}ms`;
      el.style.transform = `translate(${x * k}px, ${-y * k}px)`;
    } else if (op === 'ScaleFrom' || op === 'ScaleTo') {
      const sx = parseFloat(p.x) || 1;
      const sy = parseFloat(p.y) || sx;
      el.style.transition = `transform ${dur}ms ${ease} ${delay}ms`;
      if (op === 'ScaleFrom') {
        el.style.transform = `scale(${sx || 0.01}, ${sy || 0.01})`;
        requestAnimationFrame(() => { el.style.transform = 'scale(1,1)'; });
      } else {
        el.style.transform = `scale(${sx}, ${sy})`;
      }
    }
  }

  /** tween 的 targetName 可能是角色名、背景 label、粒子名，或 Utage 关键字。 */
  _findTarget(target, { exact = false } = {}) {
    if (!target) return null;
    const P = globalThis.StoryPortrait;
    if (P && P.slots && P.slots.get(target)) return P.slots.get(target).el;
    if (this.particles.has(target)) return this.particles.get(target);
    /* 调试/探针通道：#id 直接命中 */
    if (target[0] === '#') {
      const el = document.getElementById(target.slice(1));
      if (el) return el;
    }
    /* **任何**背景层上挂着的对象名（不只是 BgDefault）。CG 是本作的高频用法：
     * 287 行 tween / Shake 的目标当时不在默认层上（其中 177 行挂在 BgCG），
     * 旧代码只认 `this.bgName`（永远只是 BgDefault），这些补间全部落空 ——
     * A10003 的 `Biyoca_CG_01_Disconcerted ScaleTo 1.3 + MoveTo(-180,-140)`
     * （CG 推近）就是这么整段不演的。 */
    const rec = this._bgRecByName(target);
    if (rec && rec.el) return rec.el;
    if (exact) return null;
    if (this.bgName && (target === this.bgName || target === this.bgName.replace(/^BG_/, ''))) {
      return this.player.refs.bg;
    }
    /* 关键字批量目标：AllCharacterLayers / AllBgLayers / All … */
    if (/^All/i.test(target)) {
      if (/Character/i.test(target)) {
        const first = P && P.slots && [...P.slots.values()][0];
        if (first) return first.el;
      }
      return this.player.refs.bg;
    }
    /* 悬空 BG_/Bg 前缀目标：官方 FindObject 也找不到 → no-op。旧实现兜底到当前
     * 默认背景，会让「目标背景还没出现」的 Tween 错误地动当前背景
     * （A35005 r160/161、A35016 r451、A35025 r423 等）。 */
    return null;
  }

  /* Utage 设计像素（1280×720 空间）→ 舞台 CSS 像素的系数。
   * 真值链：运行时探针量得 SpriteCamera 正交半高 3.6 ⇒ 720/2/3.6 = **100 px/单位**
   * （设计像素），也就是 1 设计像素 = 1/1280 舞台宽。所以系数**跟着容器宽度走**：
   * 390px 移动端 ≈ 0.30、1100px 桌面 GUI ≈ 0.86、1920 录制 ≈ 1.5。
   * 旧代码把它写死成 0.35（注释自称"经验系数"）⇒ 桌面小 2.45 倍、录制小 4.29 倍，
   * 同一段位移在不同窗口尺寸下走得还不一样（`text1..3` 的横滚 x=-1400 只走 41% 屏宽）。 */
  _unitK() {
    // SpriteCamera zoom already transforms the child world, so use the stage layout width.
    const el = this.player?.refs?.stage || document.getElementById('stage');
    const w = el?.clientWidth;
    const designW = (globalThis.UTAGE && UTAGE.DESIGN_W) || 1280;
    return (Number.isFinite(w) && w > 0) ? w / designW : 0.35;
  }

  /* ---- Particle 覆盖层（视觉由 js/story-fx.js 承担） ----
   * off 时的 fade = 官方 ParticleOff Arg6（秒）：E99024 row43 → 0.5s 淡出
   * layer = Particle Arg3 挂点：EffectLayer=全屏；物品中/物品右（含 -二级 变体）
   * = 消息窗口物品区 —— 通讯家族要锚到那儿，不是全屏正中。 */
  _particlePendingKey(name, layer) {
    const pName = String(name || '');
    const pLayer = String(layer || '');
    return pLayer ? `${pName}@@${pLayer}` : pName;
  }

  _isParticlePending(target) {
    const t = String(target || '');
    if (!t || !this._pendingParticles) return false;
    if (this._pendingParticles.has(t)) return true;
    const prefix = `${t}@@`;
    for (const k of this._pendingParticles.keys()) {
      if (String(k).startsWith(prefix)) return true;
    }
    return false;
  }

  _clearPendingParticles() {
    for (const map of [this._pendingParticles, this._pendingParticleOff]) {
      if (!map) continue;
      for (const { timer } of map.values()) clearTimeout(timer);
      map.clear();
    }
  }

  applyParticle(name, on = true, fade = 0, layer = '', delay = 0, stopType = '', scale = 1, order = null) {
    const rate = this.rate || 1;
    const delayMs = Math.max(0, Number(delay) || 0) * 1000 / rate;
    const fadeMs = Math.max(0, Number(fade) || 0) * 1000 / rate;
    const pendingStarts = this._pendingParticles ??= new Map();
    const pending = on ? pendingStarts : (this._pendingParticleOff ??= new Map());
    const key = this._particlePendingKey(name, layer);
    const action = { name, layer, key, timer: 0, live: null };
    clearTimeout(pending.get(key)?.timer);
    pending.delete(key);

    const FX = globalThis.StoryFX;
    const targets = on ? [] : this._particleOffTargets(name, layer);
    const fading = [];
    let fadeIn;
    const isPending = () => pending.get(key) === action;
    const isLive = rec => !!rec && (FX
      ? FX.live.get(rec.key) === rec
      : rec.el.isConnected);
    const isFadingIn = () => isLive(action.live) && !pendingStarts.has(key)
      && !action.live.stopping && fadeIn?.playState === 'running';
    const isFadingOut = rec => isLive(rec) && !pendingStarts.has(rec.key)
      && rec.particleOff === action;

    const run = (skipping = false) => {
      if (this._dead || (delayMs > 0 && !isPending())) return;
      clearTimeout(action.timer);
      pending.delete(key);
      if (on) {
        action.live = this._startParticle(name, layer, scale, order);
        if (!skipping && fadeMs > 0 && action.live) {
          fadeIn = action.live.el.animate([{ opacity: 0 }, { opacity: 1 }], fadeMs);
        }
        return;
      }
      for (const { start, live } of targets) {
        const targetKey = start?.key ?? live.key;
        const nextStart = pendingStarts.get(targetKey);
        if (nextStart && nextStart !== start) continue;
        if (nextStart) {
          clearTimeout(nextStart.timer);
          pendingStarts.delete(targetKey);
        }
        const rec = start?.live ?? live;
        if (!isLive(rec)) continue;
        rec.particleOff = action;
        const duration = skipping ? 0 : fadeMs;
        this._stopParticle(rec, duration, stopType);
        if (duration > 0) fading.push(rec);
      }
    };

    /* PrefabBase 在 delay 内保持 inactive。SkipToEnd 同步调用 OnStart 激活，
     * 再以 time01=1 更新淡化。启停各有定时器，跳过和自然播放共用同一个实例。 */
    if (delayMs > 0) {
      action.timer = setTimeout(run, delayMs);
      pending.set(key, action);
    } else {
      run();
    }
    return {
      isActive: () => !this._dead && (isPending() || isFadingIn() || fading.some(isFadingOut)),
      finish: () => {
        if (this._dead) return;
        if (isPending()) run(true);
        else if (isFadingIn()) fadeIn.finish();
        else {
          for (const rec of fading) {
            if (isFadingOut(rec)) this._stopParticle(rec, 0, stopType);
          }
        }
      },
    };
  }

  _particleOffTargets(name, layer) {
    const pendingStarts = this._pendingParticles;
    const live = globalThis.StoryFX?.live;
    const keys = new Set([...(pendingStarts?.keys() || []), ...(live?.keys() || [])]);
    const targets = [...keys].map(key => ({ start: pendingStarts?.get(key), live: live?.get(key) }));
    if (!live && this.particles.has(name)) {
      targets.push({ live: { name, key: name, layer, el: this.particles.get(name) } });
    }
    if (!name) return targets;
    if (layer) return targets.filter(target => (target.start ?? target.live).layer === layer);
    const named = targets.filter(target => (target.start ?? target.live).name === name);
    return named.length ? named : targets.filter(target => (target.start ?? target.live).layer === name);
  }

  _startParticle(name, layer, scale, order) {
    const FX = globalThis.StoryFX;
    let rec;
    if (FX) {
      rec = FX.play(name, { anchor: this._particleAnchor(layer), layer, scale });
    } else {
      const stage = UTAGE.world();
      if (!stage) return null;
      const el = document.createElement('div');
      el.className = `fx-particle fx-${this._pClass(name)}`;
      el.dataset.name = name;
      this.particles.get(name)?.remove();
      stage.append(el);
      rec = { el, name, key: this._particlePendingKey(name, layer) };
    }
    if (!rec) return null;
    rec.layer = layer;
    const ordNum = order != null && String(order).trim() !== '' ? Number(order) : NaN;
    rec.order = Number.isInteger(ordNum) && ordNum >= 0 ? ordNum : null;
    rec.el.style.zIndex = String(this._localZ(rec.order ?? this._orderOf(layer || 'EffectLayer', 35)));
    this.particles.set(name, rec.el);
    return rec;
  }

  _stopParticle(rec, fadeMs, stopType) {
    const FX = globalThis.StoryFX;
    if (FX) {
      FX.stop(rec.key, { exact: true, fade: fadeMs / 1000, stopType });
    } else if (fadeMs > 0) {
      const animation = rec.el.animate([{ opacity: 1 }, { opacity: 0 }], fadeMs);
      animation.onfinish = () => rec.el.remove();
    } else {
      rec.el.remove();
    }
    if (this.particles.get(rec.name) !== rec.el) return;
    const sibling = [...(FX?.live.values() || [])]
      .find(other => other !== rec && other.name === rec.name && !other.stopping);
    if (sibling) this.particles.set(rec.name, sibling.el);
    else this.particles.delete(rec.name);
  }

  _pClass(name) {
    return (globalThis.StoryFXKind && globalThis.StoryFXKind(name)) || 'generic';
  }

  /** Particle Arg3 → 舞台百分比挂点。物品层真值在 layers 表（X/Y 以画面中心为原点、
   * +Y 向上：物品中 = 0/+300 → 50%/8.33%，物品中-二级 = 0/-300 → 50%/91.67%）；
   * 表里查不到的层退回估值。 */
  _particleAnchor(layer) {
    const s = String(layer || '');
    if (/^物品/.test(s)) {
      const L = UTAGE.layers && UTAGE.layers[s];
      if (L && Number.isFinite(Number(L.X)) && Number.isFinite(Number(L.Y))) {
        return {
          x: 50 + Number(L.X) / UTAGE.DESIGN_W * 100,
          y: 50 - Number(L.Y) / UTAGE.DESIGN_H * 100,
        };
      }
      const subY = /-二级$/.test(s) ? 91.67 : 8.33;
      if (/^物品右/.test(s)) return { x: 73.44, y: subY };
      if (/^物品中/.test(s)) return { x: 50, y: subY };
      if (/^物品左/.test(s)) return { x: 26.56, y: subY };
    }
    return null;
  }

  /* ---- 物品 Sprite（Sprite 指令 layer=物品*，全量 67 条 / 47 种） ----
   * 官方把物品图（道具/信件/地图）显示进消息窗物品区。真值链：
   *   · 位置 = layers 表（物品中 X=0/Y=300/Order=200，物品左/右 X=∓300）。
   *     坐标系按 **X 中心原点、Y 自底向上** 落位（= Unity anchoredPosition 的
   *     底中锚点）：58.3% from top 与粒子物品锚点的目测值（55%）独立收敛，
   *     立绘槽位 0.266/0.734 也吻合 X=∓300；若按中心原点，绝大多数物品会
   *     裁出屏顶（实测导出尺寸反推），故取底中锚点。
   *   · 尺寸 = textures 表 Scale × 贴图原生尺寸（data/items/items.json，
   *     tools/export_item_sprites.py 导出）。BgPrefab 地图类的 Scale=40 是
   *     prefab 内部参数，web 直接按原生尺寸铺（1775×739 ≈ 全屏地图）。
   * Order=200：普通立绘(190)之上、黑屏(210)之下；对话框在 SpriteCamera 外。 */
  _itemsManifest() {
    if (this._items !== undefined) return this._items;
    this._items = null;
    try {
      fetch('data/items/items.json')
        .then((r) => (r.ok ? r.json() : null))
        .then((j) => {
          this._items = (j && j.items) || {};
          /* 清单迟到：把已经执行过、但当时没贴图的 Sprite 补画（M07003 这类
           * 书在首帧就发 Sprite 时，旧实现直接 return → 整段道具层丢失）。 */
          this._flushPendingItems();
        })
        .catch(() => { this._items = {}; this._flushPendingItems(); });
    } catch (_) { this._items = {}; /* file:// 直开无 fetch */ }
    return this._items;
  }

  /** 清单未就绪时挂起一条 Sprite 指令，等清单落地补画（同名后来者覆盖）。 */
  _deferItem(item) {
    const map = this._pendingItems || (this._pendingItems = new Map());
    const name = String(item.name || '');
    const el = map.get(name)?.el || this._itemEl(name) || this._newItemElement(name);
    map.set(name, { command: item, el });
  }

  _flushPendingItems() {
    const map = this._pendingItems;
    if (!map || !map.size) return;
    const list = [...map.values()];
    map.clear();
    if (this._dead) return;
    for (const { command, el } of list) {
      try { this.applyItemSprite(command, el); } catch (e) { console.warn('deferred item failed', e); }
    }
  }

  _newItemElement(name) {
    const el = document.createElement('div');
    el.className = 'fx-item';
    el.dataset.name = name;
    return el;
  }

  _itemEl(name) {
    const stage = UTAGE.world();
    return stage ? stage.querySelector(`.fx-item[data-name="${CSS.escape(String(name || ''))}"]`) : null;
  }

  _mountItemPrefab(el, rec) {
    const [x, y] = rec.source.bbox;
    const root = { node: el, box: [x, y, rec.w, rec.h] };
    const layers = new Map([['', root]]);
    const place = (node, box, parentBox) => {
      node.style.position = 'absolute';
      node.style.left = `${(box[0] - parentBox[0]) / parentBox[2] * 100}%`;
      node.style.top = `${(box[1] - parentBox[1]) / parentBox[3] * 100}%`;
      node.style.width = `${box[2] / parentBox[2] * 100}%`;
      node.style.height = `${box[3] / parentBox[3] * 100}%`;
    };
    el.style.aspectRatio = `${rec.w} / ${rec.h}`;
    for (const layer of rec.layers) {
      const parent = layers.get(layer.path.slice(0, Math.max(0, layer.path.lastIndexOf('/'))));
      const node = document.createElement('div');
      node.dataset.prefabPath = layer.path;
      place(node, layer.box, parent.box);
      node.style.transformOrigin = `${layer.pivot[0] * 100}% ${(1 - layer.pivot[1]) * 100}%`;
      node.style.opacity = String(layer.alpha);
      node.hidden = !layer.active;
      if (layer.file) {
        const img = document.createElement('img');
        img.src = layer.file;
        img.alt = '';
        place(img, layer.imageBox, layer.box);
        node.append(img);
      }
      parent.node.append(node);
      layers.set(layer.path, { node, box: layer.box });
    }
    el._prefabLayers = layers;
  }

  /** 同一层出现新 Sprite：旧默认对象按**新命令**的 fadeTime/delay 淡出。
   * 官方 `AdvGraphicLayer.DrawToDefault` 给新对象登记为层默认对象，并把旧对象
   * 转入 fadeOut 队列（OGAS engine.pretty.js:658 实现同款：`onLayer(n).filter(e!==t)`
   * 逐个 FadeOut）。旧实例的完成回调只移除**它自己**（闭包捕获 el），不会把同层
   * 新对象（甚至同名重画的对象）一起摘掉 —— M22011 177/179/193 的「第一张重新露出」
   * 就是旧回调误删/未删造成的。 */
  _retireLayerItems(item, layer) {
    const name = this._itemDefaults?.get(layer);
    if (!name || name === String(item.name || '')) return;
    const el = this._itemEl(name);
    if (el?.dataset.layer === layer) this._fadeSprite(el, { name, fade: item.fade, delay: item.delay, ease: item.ease }, true);
  }

  _placeItemSprite(el, layer, lx, ly) {
    const L = UTAGE.layers[layer] || { X: 0, Y: 300 };
    // 4.rdc EID 545: AdvGraphicLayer (物品中 Y=+300) pairs with a -300 child quad offset, landing localY=0 at screen center (50%).
    const lyEff = /^物品/.test(layer) && Number(L.Y) === 300 ? 0 : (Number(L.Y) || 0);
    el.style.left = `calc(50% + ${(((Number(L.X) || 0) + lx) / UTAGE.DESIGN_W * 100).toFixed(2)}cqw)`;
    el.style.top = `calc(${(50 - (lyEff + ly) / UTAGE.DESIGN_H * 100).toFixed(2)}cqh)`;
    el.dataset.localX = String(lx);
    el.dataset.localY = String(ly);
    el.dataset.layer = layer;
    el.style.zIndex = String(this._localZ(this._orderOf(layer, 200)));
  }

  _moveItemSpriteKeepLocal(el, layer) {
    const source = el.dataset.layer;
    if (source === layer) return;
    if (this._itemDefaults?.get(source) === el.dataset.name) this._itemDefaults.delete(source);
    this._placeItemSprite(el, layer, Number(el.dataset.localX) || 0, Number(el.dataset.localY) || 0);
  }

  _isItemKeepLocal(item) {
    return /^(KeepLocal|1)$/i.test(item.reposition || '')
      && (this._itemEl(item.object) || this._pendingItems?.has(item.object));
  }

  applyItemSprite(item, pendingEl) {
    const stage = UTAGE.world();
    if (!stage) return;
    const itemName = String(item.name || '');
    /* 「延后句子结束用物品」：**不是道具贴图**。全库 330 行 / 93 本，layer=Other、
     * fade=0 / delay=N（3~9.5s），后接 Param。它的作用是给本句登记一个
     * PageWaitSkippable 页门，把「句子结束」延后 N 秒（auto/翻页要等它）。
     * 资源表里没有这个 key 属于设计如此，不是缺图 —— 不绘、不 warn。 */
    if (itemName === '延后句子结束用物品') {
      this._extra.set('deferred-item-holder', (this._extra.get('deferred-item-holder') || 0) + 1);
      return;
    }
    const info = this._itemsManifest();
    if (info === null) { this._deferItem(item); return; }   // 清单在飞：排队补画
    const layer = item.layer || '物品中';
    const rec = info && info[itemName];
    const missing = !rec || !rec.file;

    /* 同层换图：先把该层其它默认对象转入淡出（参数用本命令的 fade/delay）。 */
    this._retireLayerItems(item, layer);
    this._itemDefaults = this._itemDefaults || new Map();
    this._itemDefaults.set(layer, itemName);

    let el = this._itemEl(itemName);
    if (!el) {
      el = pendingEl || this._newItemElement(itemName);
      stage.append(el);
    }
    if (missing) {
      /* 显式回退：4 个 BgPrefab 道具（ITEM_Message_01 / ITEM_Catalogue_01-03）
       * 仍未导出。不伪造贴图，只留一个不可见占位把 Sprite 生命周期（淡入/淡出/
       * 同层换图/SpriteOff）走完整，并留 data-item-missing 供检查器与探针读取。 */
      el.dataset.itemMissing = itemName;
      el.style.visibility = 'hidden';
      if (!el.dataset.itemWarned) {
        el.dataset.itemWarned = '1';
        console.warn('[UtageStage] item texture not exported, using explicit fallback:', itemName);
      }
    } else {
      delete el.dataset.itemMissing;
      delete el.dataset.itemWarned;
      delete el.style.visibility;
      if (rec.layers?.length) {
        if (!el._prefabLayers) this._mountItemPrefab(el, rec);
      } else if (!el.querySelector('img')) {
        const img = document.createElement('img');
        img.src = rec.file;
        img.alt = itemName;
        el.append(img);
      }
    }
    const isPrefab = rec && rec.texType === 'BgPrefab';
    const scale = isPrefab ? 1 : (Number(rec && rec.scale) || 1);   // prefab 的 Scale=40 是内部参数
    const w = Math.round(((rec && rec.w) || 100) * scale);
    /* 局部坐标：Sprite Arg4/Arg5 = localPosition（设计像素，Y 向上）。
     * 全库 2,844 条 Sprite 里唯一非零是 M23020 r159 的 (0,100)（地图上移 100）。
     * 数据侧已输出 localX/localY；旧 stage 回退读 raw.Arg4/Arg5。 */
    const lx = Number(item.localX ?? item.raw?.Arg4) || 0;
    const ly = Number(item.localY ?? item.raw?.Arg5) || 0;
    this._placeItemSprite(el, layer, lx, ly);
    el.style.width = `${(w / UTAGE.DESIGN_W * 100).toFixed(2)}cqw`;
    el.style.translate = '-50% -50%';     // 独立于 transform：tween 写 transform 不会顶掉居中
    this._overlays.set('fx-item:' + itemName, el);
    this.particles.set(itemName, el);    // tween（box/ITEM_Newspaper_01… 14 条）按名命中
    this._fadeSprite(el, item);
    if (item.keepLocalLayer) this._moveItemSpriteKeepLocal(el, item.keepLocalLayer);
    if (this._shaderPropState?.has(el)) this._paintShaderFilter(el);
  }

  /** Sprite FadeTimer: explicit zero, delay, playback rate, replacement and skip
   * share one path for item textures and black transition Sprites. */
  _fadeSprite(el, item, off = false) {
    const transitions = this._spriteTransitions || (this._spriteTransitions = new Map());
    const previous = transitions.get(el);
    previous?.tw?.kill();
    const fresh = !el.dataset.sprite;
    el.dataset.sprite = 'true';
    if (fresh && !off) el.style.opacity = '0';
    const from = Math.max(0, Math.min(1, parseFloat(getComputedStyle(el).opacity) || 0));
    el.style.transition = 'none';
    const n = parseFloat(item.fade);
    const fade = (Number.isFinite(n) ? Math.max(0, n) : 0.2) / (this.rate || 1);
    const delay = Math.max(0, Number(item.delay) || 0) / (this.rate || 1);
    const record = { tw: null, off };
    transitions.set(el, record);
    const own = () => !this._dead && transitions.get(el) === record;
    const finish = () => {
      if (!own()) return;
      transitions.delete(el);
      el.style.opacity = off ? '0' : '1';
      if (!off) return;
      for (const [key, value] of this._overlays) if (value === el) this._overlays.delete(key);
      for (const [key, value] of this.particles) {
        if (value !== el) continue;
        this._dropTweenOffset(key);
        this.particles.delete(key);
      }
      this._clearGraphicHolo(el);
      this._resetElShader(el);
      el.remove();
    };
    this._finishOnSkip(item, () => {
      if (own()) { record.tw?.kill(); finish(); }
    });
    if (!fade && !delay) { finish(); return; }
    record.tw = new ITween.Tween({
      targetName: '#sprite:' + el.dataset.name, op: 'AlphaTo',
      alpha0: from, alpha1: off ? 0 : 1, time: fade, start: delay,
      ease: item.ease || 'Linear',
      apply: ({ alpha }) => { if (own()) el.style.opacity = String(alpha); },
      oncomplete: finish,
    });
  }

  _removeItemSprite(name, fade) {
    const el = this._overlays.get('fx-item:' + name);
    if (el) this._fadeSprite(el, { name, fade }, true);
  }

  _cancelSpriteTransitions() {
    for (const record of this._spriteTransitions?.values() || []) record.tw?.kill();
    this._spriteTransitions?.clear();
  }

  /* ---- SetTrigger（stage 数据 101 行 / 27 本；7 种触发名） ----
   * 触发名：Open_map 23 / Open_screen 23 / Close_map 23 / Close_screen 23 /
   *        FadeOut 5 / Dialog2_Delete_FadeInOut 2 / changewindow 2。
   * 目标：地图类 BgPrefab 道具（地图 52 / 海伦娜地图 16 / 通讯地图 8 / 瓦良格地图 8）、
   *       ITEM_Assembly_01 10、ITEM_Catalogue_02 2（延迟删除）、SoundOnly_02 5。
   * 官方 = `Utage.AdvCommandSetTrigger`（AdvCommandWithDelayBase）：OnStart
   * FindObject(targetName) → 挂 Timer(StartTimer(delay)) → 到点
   * `Animator.SetTrigger(triggerName)`；命令本身不等动画（`_effectSpanMs('trigger')`
   * 只算 delay）。
   *
   * 真值（2026-11-19，tools/dump_animator_clips.py 从游戏包解出）：
   *   目标预制体根挂 Animator → AnimatorController（ITEM_Map_01 一份被地图/海伦娜/
   *   通讯/瓦良格/Assembly 共用；Catalogue 系是 Ani_ITEM_Catalogue_01；SoundOnly_02
   *   独立）→ trigger 参数命中 transition → 目的 state → BlendTree m_ClipID →
   *   m_AnimationClips[i]。真时长/曲线见 data/animations/trigger_anim.json：
   *     Open_map    → state ITEM_Map_Open         clip 1000.0ms（根 CanvasGroup alpha
   *                   0→1 在 166.7ms 完成，其余镜头保持）
   *     Close_map   → state ITEM_Map_Closed       clip  750.0ms（alpha 1→0：0→100ms 保持，
   *                   100→750ms 落到 0）
   *     Open_screen → state ITEM_Map_screen_open  clip  366.7ms（子层 Test_screen
   *                   RectTransform.scale 0→1；对没有该层的「地图 ITEM_Map_01」是
   *                   官方 no-op）
   *     Close_screen→ state ITEM_Map_screen_close clip  616.7ms（Test_screen scale→0；
   *                   地图 同样 no-op）
   *     Dialog2_Delete_FadeInOut → clip 2533.3ms（Catalogue 系；Dialog2 子树独立缩放和淡出）
   *     changewindow → state New State clip 166.7ms（Test_screen ↔ Test_screen_change
   *                   子层交叉淡入；扁平图无法分层 → 不演，只登记真值）
   *     FadeOut     → SoundOnly_02 的 Ani_SoundOnly_02_FadeOut 333.3ms（动画是声道讯息
   *                   预制体子层 scale，页面上没有对应元素 → **no-dom 标注**，见
   *                   _execTrigger 的 B-09 分支；不伪造视觉、也不演 0.25s 近似）
   * 数据缺失（清单未取到/目标不在表里）时保持原 0.25s 线性近似，并在
   * `data-trigger-source="approx"` 标注；真值落地后同一元素迟到的升级会重放成
   * `"exported-clip"`。
   * 连续开关幂等：同一元素用 `_trigGen` 代次 + 定时器/动画句柄作废上一轮，迟到的
   * close 回调校验代次与 `dataset.mapState === 'close'`，重新 Open 后不会再被藏起来。 */
  _applyTrigger(item) {
    const target = String(item.target || '');
    const trigger = String(item.trigger || '');
    const delay = Math.max(0, Number(item.delay) || 0);
    this._triggerAnims();                    // 预热真动画清单（trigger 状态机真时长/曲线）
    const run = () => this._execTrigger(target, trigger);
    if (delay > 0) {
      const map = this._pendingTriggers || (this._pendingTriggers = new Map());
      const key = target + ':' + trigger;
      clearTimeout(map.get(key));
      map.set(key, setTimeout(() => {
        map.delete(key);
        if (this._dead || this._scenarioEnded) return;
        run();
      }, delay * 1000 / (this.rate || 1)));
      return;
    }
    run();
  }

  _execTrigger(target, trigger) {
    const stage = document.getElementById('stage');
    if (stage) stage.dataset.trigger = `${target}:${trigger}`;
    const trig = String(trigger || '');
    if (trig === 'FadeOut') {
      const slots = globalThis.StoryPortrait?.slots;
      const panel = slots?.get(target)?.soundOnly
        || (slots && [...slots.values()].find((slot) => slot.soundOnlyPrefab === target)?.soundOnly);
      if (panel?.prefab === 'SoundOnly_02') {
        panel.fadeOut(this.rate || 1);
        return;
      }
    }
    const el = this._findTarget(target) || this._itemEl(target);
    /* 预制体已离场时仍保留触发诊断。SoundOnly 的可见动画由在场面板播放。 */
    const noDom = this._triggerNoDomInfo(target, trig);
    if (noDom) {
      this._markTriggerNoDom(target, trig, noDom, el, stage);
      return;
    }
    if (!el) {
      this._extra.set('trigger-miss', `${target}:${trig}`);
      return;
    }
    const act = this._triggerAction(target, trig);
    if (act) {
      this._playTriggerClip(el, target, trig, act);
      return;
    }
    this._playTriggerFallback(el, target, trig, stage);
  }

  /* B-09：target+trigger 是否有「真值但落不到 DOM」的动画。
   * `trigger_anim.json` 的 item.hasDom === false 表示不经过通用道具动画。
   * 清单未到/文件缺失时仍按命名兜底 SoundOnly_*（官方 SoundOnly 系是角色预制体，
   * 不是页面物品；此时 clip 名/时长如实留空，不猜）。 */
  _triggerNoDomInfo(target, trig) {
    const items = this._triggerAnims();
    const item = items && items[target];
    if (!item) {
      if (/^SoundOnly_/i.test(String(target || ''))) {
        return { clip: '', clipMs: 0, state: '', reason: 'sound-only-no-manifest' };
      }
      return null;
    }
    if (item.hasDom !== false) return null;
    const act = (item.triggers && item.triggers[trig]) || null;
    return {
      clip: (act && act.clip) || '',
      clipMs: Number(act && act.clipMs) || 0,
      state: (act && act.state) || '',
      reason: 'has-dom-false',
    };
  }

  /* B-09：把 no-dom 标注写到舞台（和找到的元素，如果有），并留一条可查记录。
   * dataset 键 → HTML 属性 `data-trigger-source="no-dom"` 等；`triggerMs` 记
   * **真时长**（clipMs，不乘倍速 —— 因为这个动画根本没有在本页播放）。 */
  _markTriggerNoDom(target, trig, info, el, stage) {
    const clip = String((info && info.clip) || '');
    const clipMs = Number((info && info.clipMs) || 0);
    const state = String((info && info.state) || '');
    const paint = (node) => {
      if (!node || !node.dataset) return;
      node.dataset.triggerSource = 'no-dom';
      node.dataset.triggerClip = clip;
      node.dataset.triggerClipMs = String(clipMs);
      node.dataset.triggerMs = String(Math.round(clipMs * 1000) / 1000);
      node.dataset.triggerState = trig;
      node.dataset.triggerAnimState = state;
      /* 曲线/通道如实写 none：没有可落地通道，不产生假动画 */
      node.dataset.triggerCurve = 'none';
      node.dataset.triggerIntent = '';
      node.dataset.triggerChannels = 'none';
      delete node.dataset.triggerProxy;
    };
    paint(stage);
    if (el && el !== stage) paint(el);
    const rec = {
      target: String(target || ''), trigger: trig, clip, clipMs, state,
      hasElement: !!el, reason: String((info && info.reason) || ''), at: this._now(),
    };
    if (!Array.isArray(this._triggerNoDom)) this._triggerNoDom = [];
    /* 清单迟到：同 target/trigger 且先前 clip 为空的那条就地补真值，不重复记账 */
    const prev = this._triggerNoDom.find(
      (x) => x.target === rec.target && x.trigger === rec.trigger && !x.clip);
    if (prev) Object.assign(prev, rec);
    else this._triggerNoDom.push(rec);
    if (this._triggerNoDom.length > 200) {
      this._triggerNoDom.splice(0, this._triggerNoDom.length - 200);
    }
    this._extra.set('trigger-nodom', `${target}:${trig}=${clip || '(no-data)'}`);
    if (this._triggerAnimState === 'loading') {
      const pend = this._triggerPendingNoDom || (this._triggerPendingNoDom = []);
      pend.push({ target: rec.target, trigger: rec.trigger, el });
    }
    return rec;
  }

  /* SetTrigger 真动画清单（data/animations/trigger_anim.json）。懒加载：清单未到
   * 先用近似演，落地后把**仍处于同一轮**（`_trigGen` 未变）的元素升级成真时长。 */
  _triggerAnims() {
    if (this._triggerAnimState) return this._triggerAnimItems;
    this._triggerAnimState = 'loading';
    this._triggerAnimItems = null;
    try {
      fetch('data/animations/trigger_anim.json')
        .then((r) => (r.ok ? r.json() : null))
        .then((j) => this._onTriggerAnims((j && j.items) || {}))
        .catch(() => this._onTriggerAnims({}));
    } catch (_) {
      this._onTriggerAnims({});          // file:// 直开无 fetch：保持近似
    }
    return null;
  }

  _onTriggerAnims(items) {
    this._triggerAnimItems = items || {};
    this._triggerAnimState = 'ready';
    /* B-09：清单迟到前先按命名兜底记了 no-dom 的，这里补上真 clip 名/时长 */
    const pendNoDom = this._triggerPendingNoDom;
    if (pendNoDom && pendNoDom.length) {
      this._triggerPendingNoDom = [];
      const stage = document.getElementById('stage');
      for (const rec of pendNoDom) {
        const el = rec.el && rec.el.isConnected ? rec.el : null;
        const info = this._triggerNoDomInfo(rec.target, rec.trigger);
        if (info) this._markTriggerNoDom(rec.target, rec.trigger, info, el, stage);
      }
    }
    const pend = this._triggerPendingUpgrade;
    if (!pend || !pend.size) return;
    const list = [...pend.values()];
    pend.clear();
    for (const rec of list) {
      const el = rec.el;
      if (this._dead || !el || !el.isConnected) continue;
      if (el._trigGen !== rec.gen) continue;      // 期间又触发过：以新的一轮为准
      /* 近似轮之后才知道目标没有可落地 DOM 动画：改成如实标注 no-dom，不再演近似 */
      const noDom = this._triggerNoDomInfo(rec.target, rec.trigger);
      if (noDom) {
        this._markTriggerNoDom(rec.target, rec.trigger, noDom, el, document.getElementById('stage'));
        continue;
      }
      const act = this._triggerAction(rec.target, rec.trigger);
      if (!act) continue;
      try { this._playTriggerClip(el, rec.target, rec.trigger, act); } catch (_) { /* 保留近似 */ }
    }
  }

  /* target + trigger → 真值动作（data/animations/trigger_anim.json 的 items 表）。
   * 目标不是 DOM 物品（SoundOnly_02）或清单未到/无该条 → null。hasDom=false 的
   * no-dom 目标由 `_execTrigger` 先行拦截并如实标注（B-09），不会掉进 0.25s 近似。 */
  _triggerAction(target, trig) {
    const items = this._triggerAnims();
    const item = items && items[target];
    if (!item || item.hasDom === false) return null;
    const act = item.triggers && item.triggers[trig];
    if (!act || !act.resolved) return null;
    return act;
  }

  /** 真值动作落地：按导出 clip 的真时长/关键帧驱动元素（img 承载预制体内部
   *  CanvasGroup alpha / 子层 scale，div 的 opacity 仍归 Sprite 淡入淡出层，两者相乘
   *  = 官方「图形对象 alpha × 预制体 CanvasGroup alpha」）。
   *  - opacity 通道：根 CanvasGroup.m_Alpha 关键帧（时间→offset，线性插值；Unity 原
   *    曲线是 Hermite，key 时间/值一致，段内形状是已知近似）；
   *  - scale 通道：子层 Transform.Scaling 关键帧。扁平合成图无法只缩子层，按手册
   *    允许的近似映射到整张图（dataset.triggerProxy 记代理层名）；
   *  - 分层预制体按路径应用子节点曲线；
   *  - intent=noop：官方对该预制体是 no-op（clip 的 path 不在它的层级里）→ 不演；
   *  - 结束时机 = clip 时长 / 倍速；close 到点 display:none（幂等回调校验代次）。 */
  _playTriggerClip(el, target, trig, act) {
    const rate = this.rate || 1;
    const clipMs = Number(act.clipMs) || 0;
    const durMs = clipMs / rate;
    const stop = Number(act.stopTime) || (clipMs / 1000) || 1;
    const intent = String(act.intent || 'none');
    const node = el.querySelector('img') || el;      // 有贴图时动画挂 img（与 Sprite 层 alpha 相乘）
    const clamp01 = (v) => Math.max(0, Math.min(1, Number(v) || 0));
    const upgradesFallback = el._trigPrev && el.dataset.triggerState === trig;
    // A missing binding leaves existing tracks running. Only undo this trigger's own fallback.
    if (intent !== 'noop' || upgradesFallback) {
      el._trigGen = (el._trigGen || 0) + 1;
      for (const a of el._trigAnims || []) { try { a.cancel(); } catch (_) { /* 已结束 */ } }
      el._trigAnims = [];
      if (el._trigTimer) { clearTimeout(el._trigTimer); el._trigTimer = 0; }
      /* 迟到升级先撤掉近似轮写过的临时样式，恢复动画的初始可见性。 */
      if (el._trigPrev) {
        el.style.display = el._trigPrev.display;
        el.style.transition = el._trigPrev.transition;
        el.style.opacity = el._trigPrev.opacity;
        el.style.transform = el._trigPrev.transform;
        if (el._trigPrev.mapState) el.dataset.mapState = el._trigPrev.mapState;
        else delete el.dataset.mapState;
        el._trigPrev = null;
      }
    }
    const gen = el._trigGen;
    el.dataset.triggerState = trig;
    el.dataset.triggerSource = 'exported-clip';
    el.dataset.triggerClip = String(act.clip || '');
    el.dataset.triggerAnimState = String(act.state || '');
    el.dataset.triggerClipMs = String(clipMs);
    el.dataset.triggerMs = String(Math.round(durMs * 1000) / 1000);
    el.dataset.triggerIntent = intent;
    el.dataset.triggerChannels = (act.channels || []).join('+') || 'none';
    el.dataset.triggerCurve = intent === 'noop' ? 'none' : 'exported';
    delete el.dataset.triggerProxy;
    if (intent === 'noop') return;
    if (intent === 'open') {
      el.dataset.mapState = 'open';
      el.style.display = '';
      el.style.visibility = '';
      el.style.transition = 'none';
    } else if (intent === 'close') {
      el.dataset.mapState = 'close';
    }
    if (intent === 'delete') {
      this._playPrefabLayerTracks(el, act.layerTracks, stop, durMs);
      return;
    }
    const opacityTrack = act.opacity && !act.opacity.constant ? act.opacity : null;
    const scaleTrack = act.scale || null;
    if (!(clipMs > 0) || (!opacityTrack && !scaleTrack)) return;
    const framesOf = (keys, toProps) => {
      const list = [];
      for (const k of keys || []) {
        const t = Number(k[0]) || 0;
        list.push(Object.assign({ offset: Math.max(0, Math.min(1, t / stop)) }, toProps(k[1])));
      }
      if (!list.length) return list;
      if (list[0].offset > 0) list.unshift(Object.assign({ offset: 0 }, toProps(keys[0][1])));
      const last = list[list.length - 1];
      if (last.offset < 1) list.push(Object.assign({ offset: 1 }, toProps(keys[keys.length - 1][1])));
      return list;
    };
    const anims = [];
    if (opacityTrack) {
      const frames = framesOf(opacityTrack.keys, (v) => ({ opacity: String(clamp01(v)) }));
      if (frames.length > 1) {
        try {
          anims.push(node.animate(frames, { duration: durMs, easing: 'linear', fill: 'forwards' }));
        } catch (_) { /* 老浏览器：退化为最终值 */ }
      }
    }
    if (scaleTrack) {
      const axes = (scaleTrack.axes || []).filter((a) => a.axis === 'x' || a.axis === 'y');
      const axisOf = (name) => {
        const a = axes.find((x) => x.axis === name);
        return a && a.keys && a.keys.length ? a.keys : null;
      };
      const xs = axisOf('x');
      const ys = axisOf('y');
      const sample = (keys, t, dflt) => {
        if (!keys || !keys.length) return dflt;
        if (t <= keys[0][0]) return keys[0][1];
        for (let i = 1; i < keys.length; i++) {
          const k0 = keys[i - 1];
          const k1 = keys[i];
          if (t <= k1[0]) {
            const span = k1[0] - k0[0];
            const u = span > 1e-9 ? (t - k0[0]) / span : 0;
            return k0[1] + (k1[1] - k0[1]) * clamp01(u);
          }
        }
        return keys[keys.length - 1][1];
      };
      const times = new Set([0, stop]);
      for (const keys of [xs, ys]) for (const k of keys || []) times.add(Number(k[0]) || 0);
      const frames = [...times].sort((a, b) => a - b).map((t) => ({
        offset: Math.max(0, Math.min(1, t / stop)),
        transform: `scale(${sample(xs, t, 1)}, ${sample(ys, t, 1)})`,
      }));
      if (frames.length) {
        try {
          anims.push(node.animate(frames, { duration: durMs, easing: 'linear', fill: 'forwards' }));
        } catch (_) { /* 同上 */ }
      }
      el.dataset.triggerProxy = String(scaleTrack.binding || '');
    }
    el._trigAnims = anims;
    el._trigPrev = null;
    const finish = () => {
      if (this._dead || el._trigGen !== gen) return;
      for (const a of el._trigAnims) { try { a.cancel(); } catch (_) { /* 已结束 */ } }
      el._trigAnims = [];
      if (opacityTrack) {
        node.style.opacity = String(clamp01(opacityTrack.keys[opacityTrack.keys.length - 1][1]));
      }
      if (scaleTrack) node.style.transform = '';
      if (intent === 'close') {
        if (!el.isConnected || el.dataset.mapState !== 'close') return;
        el.dataset.mapState = 'closed';
        el.style.display = 'none';
      }
    };
    if (!anims.length) { finish(); return; }
    el._trigTimer = setTimeout(finish, Math.max(0, durMs));
  }

  _playPrefabLayerTracks(el, tracks, stop, durMs) {
    if (!el._prefabLayers || !tracks?.length || !(durMs > 0)) {
      el.dataset.triggerCurve = 'none';
      return;
    }
    const sample = (keys, time) => {
      const next = keys.findIndex((key) => key[0] > time);
      if (next <= 0) return keys[next === 0 ? 0 : keys.length - 1][1];
      const [start, value, cubic = 0, quadratic = 0, linear = 0] = keys[next - 1];
      const dt = time - start;
      return ((cubic * dt + quadratic) * dt + linear) * dt + value;
    };
    el.dataset.triggerChannels = [...new Set(tracks.map((track) => track.property))].join('+');
    for (const { path, property, keys } of tracks) {
      const node = el._prefabLayers.get(path)?.node;
      if (!node) continue;
      if (property === 'active') {
        node.hidden = !keys[0][0][1];
        continue;
      }
      // Sample Unity's streamed cubic segments and include every authored keyframe.
      const times = new Set([0, stop, ...keys.flatMap((axis) => axis.map((key) => key[0]))]);
      for (let step = 1; step / 120 < stop; step++) times.add(step / 120);
      const frames = [...times].sort((a, b) => a - b).map((time) => {
        const x = sample(keys[0], time);
        const value = property === 'opacity'
          ? { opacity: Math.max(0, Math.min(1, x)) }
          : { transform: `scale(${x}, ${sample(keys[1], time)})` };
        return { offset: time / stop, ...value };
      });
      el._trigAnims.push(node.animate(frames, { duration: durMs, fill: 'both' }));
    }
  }

  /** 近似回退（真值清单未到/目标不在表里）：保持旧行为 0.25s 线性开/关/删除，
   * `data-trigger-source="approx"` 标注来源；清单迟到且元素仍是同一轮时升级真值。 */
  _playTriggerFallback(el, target, trig, stage) {
    const dur = 250 / (this.rate || 1);
    el._trigGen = (el._trigGen || 0) + 1;
    const gen = el._trigGen;
    for (const a of el._trigAnims || []) { try { a.cancel(); } catch (_) { /* 已结束 */ } }
    el._trigAnims = [];
    if (el._trigTimer) { clearTimeout(el._trigTimer); el._trigTimer = 0; }
    el._trigPrev = {
      display: el.style.display, transition: el.style.transition,
      opacity: el.style.opacity, transform: el.style.transform,
      mapState: el.dataset.mapState || '',
    };
    el.dataset.triggerState = trig;
    el.dataset.triggerSource = 'approx';
    el.dataset.triggerClip = '';
    el.dataset.triggerClipMs = '';
    el.dataset.triggerMs = String(Math.round(dur * 1000) / 1000);
    el.dataset.triggerCurve = 'approx';
    el.dataset.triggerIntent = '';
    el.dataset.triggerChannels = 'opacity';
    delete el.dataset.triggerProxy;
    if (/^Open_/i.test(trig)) {
      el.dataset.mapState = 'open';
      el.dataset.triggerIntent = 'open';
      el.style.display = '';
      el.style.visibility = '';
      el.style.transition = `opacity ${dur}ms linear, transform ${dur}ms linear`;
      el.style.opacity = '1';
      el.style.transform = '';
    } else if (/^Close_/i.test(trig)) {
      el.dataset.mapState = 'close';
      el.dataset.triggerIntent = 'close';
      el.style.transition = `opacity ${dur}ms linear`;
      el.style.opacity = '0';
      el._trigTimer = setTimeout(() => {
        if (this._dead || el._trigGen !== gen) return;
        if (el.isConnected && el.dataset.mapState === 'close') {
          el.dataset.mapState = 'closed';
          el.style.display = 'none';
        }
      }, dur + 20);
    } else if (/^Dialog2_Delete/i.test(trig)) {
      el.dataset.triggerIntent = 'delete';
      el.dataset.triggerChannels = 'none';
    } else {
      /* FadeOut / changewindow 等尚无出处：记录待查，不产生假效果。 */
      el.dataset.triggerChannels = 'none';
      this._extra.set('trigger-unresolved', `${target}:${trig}`);
      if (stage) stage.dataset.triggerUnresolved = `${target}:${trig}`;
    }
    if (this._triggerAnimState === 'loading') {
      const pend = this._triggerPendingUpgrade || (this._triggerPendingUpgrade = new Map());
      pend.set(el, { el, target, trigger: trig, gen });
    }
  }

  /* Utage AddEffect（3767 条，全部是 SenCharEff_*_CommunStart_holo_* 通讯全息）。
   * IL（AdvCommandAddEffect : AdvCommandRuleFadeBase）：挂粒子预制体 +
   * **规则贴图 dissolve 淡入**：TransitionArgs{TextureName=Arg2(rule 贴图),
   * Vague=Arg3(软边宽), Time=Arg6(0.2s), Delay=Arg7}。规则贴图是 32×128 的
   * 水平扫描线灰度带（assets/fx/rules/，tools/build_fx_rules.py 导出）——
   * dissolve = 逐行按灰度阈值显现，vague 是软边宽度。
   * 此前用 CSS keyframes 硬编码 1s 入场，节奏与官方 Time/elay 无关。
   * Live2D 走 StoryPortrait.setHolo()（PIXI 滤镜，CSS 够不着），保持原路。 */
  applyEffect(item) {
    const name = item.name;
    const P = globalThis.StoryPortrait;
    const slot = P && P.slots ? P.slots.get(name) : null;
    const el = slot && slot.el;
    /* 槽位可能还没建好 —— **不能直接丢**。
     * 实测：`Character` 登场与 `AddEffect` 常在同一批同步指令里（A02016 row119→120），
     * 而 StoryPortrait 的立绘槽位是**异步**挂载的（Live2D 要先加载模型），
     * 当场 `slots.get()` 拿到的是 undefined。全量 3768 行 AddEffect 里有
     * **3068 行（81%）** 目标角色在前 3 行内刚登场 —— 以前绝大多数情况都是
     * 静默不演，这才是"只认得出来、演不出来"的主因。 */
    if (!el) {
      /* 背景/道具目标：官方 AddEffect 可挂任意 Graphic（背景也进通讯全息态）。
       * 真值：2026-11-24 实机截图 A35006（KA-1-2 宝藏传说）、A35026（KS-1-7
       * 最好的礼物）：整张背景叠横向亮扫描线 + 青蓝染色，与角色效果同材质。
       * 新剧情 6 条、老数据 15 条，此前全部静默丢弃。 */
      if (this._applyGraphicHolo(item)) return;
      return this._deferEffect(item);
    }
    const prefab = String(item.ruleImage || (item.rest && item.rest[0]) || '');
    /* 染色：`fx-comm` 常驻（真值见 css/avg-stage.css 的注释）。
     * 常驻扫描线：官方 AddPrefabEffect 给效果对象换与规则贴图**同名**的 holo 材质，
     * 材质 _MaskTex 平铺滚动 = 细扫描线（docs/特效演出真值.md 第一节）。
     * 全量 3768 行只有两种规则名：
     * holo_01（噪声条带，tiling 1,5）与 Plot_holo_02（mask_011x 细亮线，tiling 0,40）。 */
    const flavor = prefab === 'SenCharEff_Plot_CommunStart_holo_02' ? 'b' : 'a';
    const st = this.charas.get(name);
    /* D2：官方 AddEffect 同时 `scriptColor = commColor (#6CC9FF α.784)` →
     * tintCharacter，这段瞬态只维持到**首次 Text/翻页**（下一次 Text 时
     * GrayOutController 才用 white / disableCommColor 归一）；本仓此前当场就套
     * 稳态 holo 矩阵，缺了这 <1 页的青色偏色。状态位存进 charas（paintCharas
     * 重建槽位时能重新派生），槽位侧由 StoryPortrait 合成滤镜/静态 SVG 矩阵。 */
    if (st) { st.comm = true; st.commTransient = true; st.scanFlavor = flavor; }  // 状态位：paintCharas 会重新派生
    el.classList.add('fx-comm');
    if (P) {
      if (P.setHolo) P.setHolo(slot, true);        // Live2D 染色走 PIXI
      /* 2026-11-08：IL 复查确认 AddEffect.OnStartFade 只调 AddPrefabEffect，
       * 没有 RuleFadeIn —— 官方不给立绘做规则贴图溶解。这里只保留效果对象的
       * CanvasGroup alpha 0→1（time/delay 由 setScan 模拟），旧 _ruleSteps
       * 的立绘 mask 已移除（docs/特效演出真值.md 已记更正）。 */
      if (P.setScan) P.setScan(slot, flavor, item.time, item.delay);
      if (P.setCommTransient) P.setCommTransient(slot, true);   // D2 瞬态 commColor
    }
  }

  /** AddEffect 的「非立绘」目标：背景对象或道具 Graphic（按对象名找）。
   *  官方 AddPrefabEffect 可给任意 Graphic 换材质，不只是角色。 */
  _graphicTargetEl(name) {
    if (!name) return null;
    for (const rec of this._bgTransitions.values()) {
      if (!rec.off && rec.name === name) return rec.ov;
    }
    return this._bgRecByName(name)?.el || this._itemEl(name);
  }

  /** AddPrefabEffect keeps one material clone per Graphic, including during crossfades. */
  _applyGraphicHolo(item) {
    const name = String(item.name || '');
    const el = this._graphicTargetEl(name);
    if (!el) return false;
    const prefab = String(item.ruleImage || (item.rest && item.rest[0]) || '');
    if (!prefab) {
      this._clearGraphicHolo(el);
      return true;
    }
    const delay = Math.max(0, Number(item.delay) || 0) / (this.rate || 1);
    if (el._fxHolo) {
      el._fxHolo.restart(delay);
    } else {
      const isItem = el.classList.contains('fx-item');
      const source = isItem ? el.querySelector(':scope > img')?.getAttribute('src') : this._bgResolvedFile(name);
      const size = (image, width, height) => {
        if (isItem) return [1, 1];
        const pixels = [image.naturalWidth, image.naturalHeight];
        const setting = UTAGE.backgroundSize(name, ...pixels);
        if (setting !== 'cover') return setting.split(' ').map(value => parseFloat(value) / 100);
        const fit = Math.max(width / pixels[0], height / pixels[1]);
        return [pixels[0] * fit / width, pixels[1] * fit / height];
      };
      const effect = globalThis.mountGraphicHolo?.(el, name, prefab, source, size, delay);
      if (!effect) return true;
      el._fxHolo = effect;
    }
    const effect = el._fxHolo;
    this._finishOnSkip(item, () => effect.restart(0));
    return true;
  }

  _clearGraphicHolo(el) {
    el?._fxHolo?.destroy();
  }

  /** 换本/停播：所有背景层上的全息覆盖层一起摘掉。 */
  _clearAllGraphicHolo() {
    for (const canvas of UTAGE.world()?.querySelectorAll('canvas.fx-bg-holo') || []) {
      this._clearGraphicHolo(canvas.parentElement);
    }
  }

  _clearCommTransient() {
    let n = 0;
    for (const st of this.charas.values()) {
      if (st && st.commTransient) { st.commTransient = false; n += 1; }
    }
    const P = globalThis.StoryPortrait;
    if (P && P.clearCommTransient) n += P.clearCommTransient();
    return n;
  }

  /** 槽位未就绪时的特效挂起重试（50ms 一次，上限 3s）。
   *  同名的挂起只保留一条（后到的覆盖先到的，与 Utage 的 replace 语义一致）。 */
  _deferEffect(item) {
    const map = this._pendingFx || (this._pendingFx = new Map());
    const key = item.name || '';
    const rec = map.get(key) || { tries: 0, timer: 0 };
    clearTimeout(rec.timer);
    map.set(key, rec);
    rec.timer = setTimeout(() => {
      if (this._dead) { map.delete(key); return; }
      const P = globalThis.StoryPortrait;
      const slot = P && P.slots ? P.slots.get(key) : null;
      if (slot && slot.el) { map.delete(key); this.applyEffect(item); return; }
      if (this._graphicTargetEl(key)) { map.delete(key); this.applyEffect(item); return; }
      rec.tries += 1;
      if (rec.tries < 60) this._deferEffect(item);
      else map.delete(key);           // 3s 还没上场：这是个不存在的目标，放弃
    }, 50);
  }

  /** 取消某角色挂起的延迟退场（重新 Character / 重复 CharacterOff 时用）。 */
  _cancelCharaOff(name) {
    const pending = this._offTimers?.get(name);
    if (!pending) return;
    clearTimeout(pending.timer);
    this._offTimers.delete(name);
  }

  /** 换本/停止：全部挂起的延迟退场作废（stop() 调用）。 */
  _cancelAllCharaOff() {
    if (!this._offTimers) return;
    for (const pending of this._offTimers.values()) clearTimeout(pending.timer);
    this._offTimers.clear();
  }

  _retireCharas(item, names) {
    const P = globalThis.StoryPortrait;
    const rate = this.rate || 1;
    const fade = parseFloat(item.fade);
    const duration = Math.max(0, Number.isFinite(fade) ? fade : 0.2) / rate;
    const delayMs = Math.max(0, parseFloat(item.delay) || 0) * 1000 / rate;
    const pending = new Map();
    const fading = new Map();
    const isFading = (name, { slot, token }) =>
      !this.charas.has(name) && P?.slots?.get(name) === slot && slot._exiting === token;
    const remove = (name, retirement, skip) => {
      if (this._offTimers.get(name) !== retirement) return;
      this._cancelCharaOff(name);
      if (this.charas.get(name) !== retirement.state) return;
      this.charas.delete(name);
      this._dropTweenOffset(name);
      const slot = P?.slots?.get(name);
      this._clearComm(slot);
      if (skip || !duration || !P?.fadeOut?.(name, duration)) {
        P?.hide?.(name);
      } else if (slot?._exiting) {
        fading.set(name, { slot, token: slot._exiting });
      }
    };

    for (const name of names) {
      const state = this.charas.get(name);
      if (!state) continue;
      this._cancelCharaOff(name);
      const retirement = { state, timer: null };
      this._offTimers.set(name, retirement);
      if (delayMs > 0) {
        pending.set(name, retirement);
        retirement.timer = setTimeout(() => {
          remove(name, retirement, false);
          this.paintCharas();
        }, delayMs);
      } else {
        remove(name, retirement, false);
      }
    }
    this._finishOnSkip(item, () => {
      for (const [name, retirement] of pending) remove(name, retirement, true);
      for (const [name, exit] of fading) if (isFading(name, exit)) P.hide(name);
      this.paintCharas();
    }, () => {
      for (const [name, retirement] of pending) if (this._offTimers.get(name) === retirement) return true;
      for (const [name, exit] of fading) if (isFading(name, exit)) return true;
      return false;
    });
    this.paintCharas();
  }

  /** 角色离场时把通讯染色一起清掉（官方没有复位指令，靠对象销毁清）。 */
  _clearComm(slot) {
    /* 状态位也要清：否则下一次 paintCharas 会把 fx-comm 又派生回来 */
    if (slot && slot.name) {
      const st = this.charas.get(slot.name);
      if (st) { st.comm = false; st.commTransient = false; st.scanFlavor = ''; }
    }
    const map = this._pendingFx;
    if (map && slot && slot.name && map.has(slot.name)) {
      clearTimeout(map.get(slot.name).timer);
      map.delete(slot.name);
    }
    if (!slot) return;
    if (slot.el) slot.el.classList.remove('fx-comm');
    const P = globalThis.StoryPortrait;
    /* D2：瞬态 commColor 也随对象销毁清掉（官方 scriptColor 挂在对象上）。 */
    if (P && P.setCommTransient) P.setCommTransient(slot, false);
    if (P && P.setHolo) P.setHolo(slot, false);   // 内部会顺带摘掉扫描线层/滤镜
  }

  /* ImageEffect / ImageEffectOff（后期效果，作用在整个舞台画面上）。
   * effect 名来自 ImageEffectType 枚举（IL 证据 _analyze/il_20260929/）：
   * Custom/ColorFade/Bloom/Blur/Mosaic/GrayScale/MotionBlur/ScreenOverlay/
   * Sepia/NegaPosi/FishEye/Twirl/Vortex/RuleFade。"All"=作用全部层（整屏）。
   * off（inverse）= 用 time 时长把滤镜褪回无。 */
  applyImageEffect(item, off) {
    /* ImageEffect 是**图形层**的后处理（官方 0 条使用，工坊/未来剧本可用），
     * 挂到 Sprite 图层容器而不是 #stage —— 否则 Blur/GrayScale 会把对话框和顶栏一起糊掉。 */
    const stage = UTAGE.world();
    if (!stage) return;
    const name = String(item.effect || item.anim || '').trim();
    if (!name || /^All$/i.test(name)) return; // All 是目标范围不是效果，无滤镜可挂
    const t = Math.max(0, Number(item.time) || 0.2);
    const FILTERS = {
      ColorFade: 'brightness(0.25) saturate(0.6)',          // 褪色压暗（overlay 色未知）
      Bloom: 'brightness(1.25) saturate(1.15) contrast(1.05)',
      Blur: 'blur(6px)',
      Mosaic: 'blur(5px) contrast(1.35)',                   // 无原生像素化，糊+锐近似
      GrayScale: 'grayscale(1)',
      MotionBlur: 'blur(3px)',                              // 方向未知，各向同性近似
      Sepia: 'sepia(0.8)',
      NegaPosi: 'invert(1)',
    };
    const key = Object.keys(FILTERS).find((k) => k.toLowerCase() === name.toLowerCase());
    if (!key) return; // FishEye/Twirl/Vortex/RuleFade/Custom 不近似
    const target = `${FILTERS[key]}`;
    stage.style.transition = `filter ${t}s ease-in-out`;
    if (off) {
      stage.style.filter = '';
    } else {
      // 与 zoom 的 transform 并存：filter 是独立属性，不冲突
      stage.style.filter = target;
    }
  }

  /** 2026-11-08：AddEffect 的规则贴图溶解经 IL 复查判定不存在
   * （`AdvCommandAddEffect.OnStartFade` 只调 `AddPrefabEffect`，没有 `RuleFadeIn`），
   * 本函数与 `_primeRuleProfiles` / `_ruleSteps` **不再被 AddEffect 调用**；
   * 保留仅供其它 RuleFade 语义核对，不要接回 AddEffect。 */
  _fxRules() {
    if (this._rules !== undefined) return this._rules;
    this._rules = null;
    this._rulesReady = false;
    try {
      fetch('data/fx/rules.json')
        .then((r) => (r.ok ? r.json() : null))
        .then((j) => {
          this._rules = j; this._rulesReady = true;
          this._primeRuleProfiles(j);      // 行亮度剖面：溶解形状的真值
        })
        .catch(() => { this._rulesReady = true; });
    } catch (_) { this._rulesReady = true; /* file:// 直开无 fetch */ }
    return this._rules;
  }

  /* ---- 规则贴图 → 行亮度剖面 ----
   * 真值在 assets/fx/rules/*.png（SenCharEff_CommunStart_holo_01/02 是 32×128
   * **横向条纹**：实测每 4 行一条亮带，holo_01 的 RGB 与 alpha 相关 0.993、
   * holo_02 的 alpha 全 255（条纹只在 RGB）→ 一律读 **RGB 亮度**，不能读 alpha。
   * 旧实现不看贴图，直接拿 `1-((1-y)-p)/vague` 合成一条线性坡 —— 那是平滑擦除，
   * 官方是**条纹状逐行显现**，观感完全不同（前者糊、后者有扫描线质感）。
   * 图很小（几十 KB），初始化时一次性读完，之后同步可用。 */
  _primeRuleProfiles(j) {
    const cache = this._ruleProf || (this._ruleProf = new Map());
    for (const [name, meta] of Object.entries((j && j.rules) || {})) {
      if (!meta || !meta.png || cache.has(name)) continue;
      const img = new Image();
      img.onload = () => {
        const h = meta.h || 128;
        try {
          const c = document.createElement('canvas');
          c.width = 1; c.height = h;
          const cx = c.getContext('2d', { willReadFrequently: true });
          cx.clearRect(0, 0, 1, h);
          cx.drawImage(img, 0, 0, 1, h);       // 横向压成 1px：每行取均值
          const d = cx.getImageData(0, 0, 1, h).data;
          const rows = new Array(h);
          for (let i = 0; i < h; i++) {
            const r = d[i * 4], g = d[i * 4 + 1], b = d[i * 4 + 2];
            rows[i] = (0.299 * r + 0.587 * g + 0.114 * b) / 255;
          }
          cache.set(name, rows);
        } catch (_) { /* 跨域/无 canvas：退回合成坡 */ }
      };
      img.src = meta.png;
    }
  }

  /** progress 序列 → 每档的 mask 渐变（自上而下，0=全遮 1=全显）。
   *  阈值溶解：progress 越过该行亮度就显现，vague 是软边带宽。
   *  q 从 -vague/2 起，保证 p=0 时连最暗的行也是全遮（不然一开始就半显）。 */
  _ruleSteps(ruleName, vague, N = 24) {
    const prof = this._ruleProf && this._ruleProf.get(ruleName);
    const v = Math.max(0.02, Number(vague) || 0.2);
    const steps = [];
    if (prof && prof.length) {
      const h = prof.length;
      for (let i = 0; i <= N; i++) {
        const p = i / N;
        const q = p * (1 + v) - v / 2;
        const stops = [];
        for (let r = 0; r < h; r++) {
          const lit = Math.min(1, Math.max(0, 0.5 + (q - prof[r]) / v));
          const g = (lit * 255) | 0;
          stops.push(`rgb(${g},${g},${g}) ${(r / (h - 1)) * 100}%`);
        }
        steps.push(stops.join(','));
      }
      return steps;
    }
    /* 兜底（贴图还没读到 / file:// 下取不到）：旧的合成线性坡 */
    for (let i = 0; i <= N; i++) {
      const p = i / N;
      const stops = [];
      for (let r = 0; r <= 10; r++) {
        const y = r / 10;
        const lit = Math.min(1, Math.max(0, 1 - ((1 - y) - p) / v));
        const g = (lit * 255) | 0;
        stops.push(`rgb(${g},${g},${g}) ${y * 100}%`);
      }
      steps.push(stops.join(','));
    }
    return steps;
  }

  _resolveShaderTargets(name, allowAll = true) {
    name = String(name || '');
    if (!name) return [];
    const kind = allowAll ? this._allShaderKind(name) : null;
    const matches = (objectName, type) => kind === 'all' || kind === type || (!kind && objectName === name);
    const targets = [];
    const activeBg = (record) => {
      const transition = this._bgTransitions.get(record.layer);
      return transition ? transition.materialObject : record.materialObject;
    };
    for (const record of this.bgLayers.values()) {
      const object = activeBg(record);
      if (!object || !matches(object.name, 'bg')) continue;
      targets.push({
        object, name: object.name, kind: 'bg',
        get el() { return object.el; },
        isActive: () => !this._dead && [...this.bgLayers.values()].some((rec) => activeBg(rec) === object),
      });
    }
    const portrait = globalThis.StoryPortrait;
    for (const [objectName, state] of this.charas) {
      if (!portrait || !matches(objectName, 'char')) continue;
      const object = state.materialObject || state;
      targets.push({
        object, portrait, name: objectName, kind: 'portrait',
        get el() { return portrait.slots.get(objectName)?.el; },
        isActive: () => {
          const current = this.charas.get(objectName);
          return !this._dead && (current?.materialObject || current) === object;
        },
      });
    }
    const sprites = new Map([...this.particles].filter(([, el]) => el.dataset.sprite === 'true'));
    for (const [objectName, pending] of this._pendingItems || []) sprites.set(objectName, pending.el);
    for (const [objectName, el] of sprites) {
      const type = UTAGE.textures[objectName]?.Type;
      if (!matches(objectName, type === 'Bg' || type === 'BgPrefab' ? 'bg' : 'sprite')) continue;
      targets.push({
        object: el, el, name: objectName, kind: 'sprite',
        isActive: () => !this._dead && (this._pendingItems?.get(objectName)?.el === el
          || (this.particles.get(objectName) === el && el.isConnected && !this._spriteTransitions?.get(el)?.off)),
      });
    }
    const active = targets.filter((target) => target.isActive());
    return kind ? active : active.slice(0, 1);
  }

  _allShaderKind(name) {
    // Float and Color share the five selector strings in the command IL.
    switch (name) {
      case 'All': return 'all';
      case 'AllBgLayers': case 'AllBgObjects': return 'bg';
      case 'AllCharacterLayers': case 'AllCharacterObjects': return 'char';
      default: return null;
    }
  }

  _shaderCss(prop, value) {
    const v = parseFloat(value);
    /* 语义按 Unlit/Utage-RenderTextureExt 的 ShaderLab（_analyze/il_20260929/
     * avg_bg_shader.shaderlab.txt）：_Radius=Bokeh 模糊半径 Range(0,3)；
     * _Hue=0..360 度；_Saturation/_Contrast 是绝对值（默认 1）；
     * _Brightness=-1..1 加减；_KawaseBlurRadius Range(0,10)（_BlurMode=2 时启用）。 */
    switch (String(prop)) {
      case '_Brightness': return Number.isFinite(v) ? `brightness(${1 + v})` : '';
      case '_Saturation': return Number.isFinite(v) ? `saturate(${v || 1})` : '';
      case '_Contrast': return Number.isFinite(v) ? `contrast(${v || 1})` : '';
      case '_Hue': return Number.isFinite(v) && v % 360 !== 0 ? `hue-rotate(${v}deg)` : '';
      /* 模糊不再从这里出：`_BlurMode` 是**选择器**不是半径（DXBC 用它在 bokeh /
       * kawase 之间分支），而最大值由 `_Radius` / `_KawaseBlurRadius` 给。
       * 2026-11-16 起由 `_paintShaderFilter` 按「mode 选路 + 对应半径」统一算，
       * 且**排在颜色链之前**（官方行 33-56 早于 77+）。 */
      case '_Radius':
      case '_KawaseBlurRadius':
      case '_BlurMode':
        return '';
      default: return '';
    }
  }

  _finishOnSkip(item, finish, isActive) {
    if (!this._effectSkips) this._effectSkips = new WeakMap();
    const entry = { finish, isActive };
    this._effectSkips.set(item, entry);
    if (item?._srcItem) this._effectSkips.set(item._srcItem, entry);
  }

  /* ---- shader uniform 的**合成**（2026-10-10） ----
   * 官方的 `_Brightness / _Saturation / _Contrast / _Hue / _Radius /
   * _KawaseBlurRadius / _BlurMode` 是同一个材质上**各自独立**的 uniform，
   * 而 CSS 只有一个 `filter` 属性 —— 旧代码每次 `el.style.filter = css` 整体赋值，
   * 于是**后写的把先写的整个覆盖掉**：实测全量有 498 个 (剧本, 目标) 对、2628 行
   * 在同一目标上连发多条（A04001/A05001/A05006-08 开场就是
   * `_Brightness → _BlurMode → _KawaseBlurRadius`，只剩最后一条模糊，
   * "压暗 + 模糊" 丢掉压暗；A09004 末条 `_BlurMode` 把 `_Radius` 的半径覆盖成固定 4px）。
   * 现在按元素记账：每个属性写自己那一格，再合成成一条 filter。 */


  _resetElShader(el) {
    if (!el) return;
    this._untrackBgRamp(el);
    this._shaderPropState?.delete(el);
    this._shaderEls?.delete(el);
    this._clearBgBokeh?.(el);
    if (el.style) el.style.filter = '';
    globalThis.UtagePostFX?.release(el);
  }

  _moveShaderMaterial(from, to) {
    if (!from || from === to) return;
    const state = this._shaderPropState?.get(from);
    this._resetElShader(from);
    this._resetElShader(to);
    if (!state) return;
    this._shaderPropState.set(to, state);
    this._paintShaderFilter(to);
  }

  _shaderProps(el) {
    /* 首次写 uniform 时挂一次 postfx 自检回调：自检是异步的（要把 SVG 滤镜真的
     * 光栅化一遍），通过之后把已经画成 CSS 回退的那些元素重刷成精确滤镜。 */
    if (!this._postfxHooked) {
      this._postfxHooked = true;
      const PF = globalThis.UtagePostFX;
      if (PF && typeof PF.onReady === 'function') {
        PF.onReady(() => { try { this.repaintShaderFilters(); } catch (_) { /* ignore */ } });
      }
    }
    const M = this._shaderPropState || (this._shaderPropState = new WeakMap());
    let st = M.get(el);
    if (!st) { st = new Map(); M.set(el, st); }
    /* 记一份元素集合：postfx 自检通过时要把滤镜重刷一遍。
       WeakMap 不可遍历，所以另存一个 Set（只放真正挂过 uniform 的元素）。 */
    if (!this._shaderEls) this._shaderEls = new Set();
    this._shaderEls.add(el);
    return st;
  }

  /** 把所有挂过 uniform 的元素按当前状态重画一遍（postfx 就绪后调用）。 */
  repaintShaderFilters() {
    if (!this._shaderEls) return;
    const PF = globalThis.UtagePostFX;
    for (const el of this._shaderEls) {
      if (!el || !el.isConnected) {
        /* 元素已经不在 DOM 上：连它的 <filter> 一起回收，否则换本多了
         * `#utage-fx-defs` 会一直涨。 */
        this._shaderEls.delete(el);
        this._untrackBgRamp(el);
        this._clearBgBokeh(el);
        if (PF && typeof PF.release === 'function') { try { PF.release(el); } catch (_) { /* ignore */ } }
        continue;
      }
      try { this._paintShaderFilter(el); } catch (_) { /* 单元素失败不影响其它 */ }
    }
  }

  _isBgShaderEl(el) {
    return !!el && (el.id === 'stage-bg' || el.classList.contains('bg-layer')
      || el.classList.contains('bg-crossfade'));
  }

  _clearBgBokeh(el) {
    if (!el) return;
    delete el.dataset.bokehPx;
    delete el.dataset.bokehTaps;
    const rec = this._imageBlur?.get(el);
    if (!rec) return;
    cancelAnimationFrame(rec.frame);
    rec.observer?.disconnect();
    rec.resize?.disconnect();
    rec.canvas.remove();
    if (rec.img) rec.img.style.visibility = rec.visibility;
    this._imageBlur.delete(el);
  }

  _clearShaderMaterials() {
    this._stopCameraBgRampProjection();
    this._bgRampResize?.disconnect();
    this._bgRampResize = null;
    this._projectedBgRamps?.clear();
    for (const el of this._shaderEls || []) {
      this._clearBgBokeh(el);
      delete el.dataset.bokehFallback;
      globalThis.UtagePostFX?.release(el);
    }
    this._shaderEls?.clear();
  }

  _projectBgRamp(el) {
    const stage = this.player.refs.stage.getBoundingClientRect();
    const layer = el.getBoundingClientRect();
    if (stage.height > 0 && layer.height > 0) {
      globalThis.UtagePostFX.projectVignette(el, (layer.top - stage.top) / stage.height,
        layer.height / stage.height, layer.height);
    }
  }

  _stopCameraBgRampProjection() {
    if (!this._bgRampCameraFrame) return;
    cancelAnimationFrame(this._bgRampCameraFrame);
    this._bgRampCameraFrame = 0;
  }

  _syncCameraBgRamps(world) {
    if (this._dead || !this._projectedBgRamps?.size) return;
    for (const layer of this._projectedBgRamps.keys()) {
      if (layer.isConnected) this._projectBgRamp(layer);
    }
    // ResizeObserver cannot see the ancestor's interpolated transform or delayed snap.
    const moving = world?.getAnimations?.().some(animation => animation.transitionProperty === 'transform'
      && (animation.pending || animation.playState === 'running'));
    if (!moving) {
      this._stopCameraBgRampProjection();
    } else if (!this._bgRampCameraFrame) {
      this._bgRampCameraFrame = requestAnimationFrame(() => {
        this._bgRampCameraFrame = 0;
        this._syncCameraBgRamps(world);
      });
    }
  }

  _trackBgRamp(el) {
    const ramps = this._projectedBgRamps ||= new Map();
    const first = !ramps.size;
    if (!ramps.has(el)) {
      ramps.set(el, {});
      if (typeof ResizeObserver === 'function') {
        if (!this._bgRampResize) {
          this._bgRampResize = new ResizeObserver(() => {
            for (const layer of ramps.keys()) if (layer.isConnected) this._projectBgRamp(layer);
          });
          this._bgRampResize.observe(this.player.refs.stage);
        }
        this._bgRampResize.observe(el);
      }
    }
    if (first) this._syncCameraBgRamps(UTAGE.world());
    else this._projectBgRamp(el);
  }

  _untrackBgRamp(el) {
    const ramps = this._projectedBgRamps;
    if (!ramps?.delete(el)) return;
    this._bgRampResize?.unobserve(el);
    if (!ramps.size) {
      this._stopCameraBgRampProjection();
      this._bgRampResize?.disconnect();
      this._bgRampResize = null;
    }
  }

  _invalidateBgBokeh(el) {
    const rec = this._imageBlur?.get(el);
    if (!rec || rec.frame) return;
    rec.frame = requestAnimationFrame(() => {
      rec.frame = 0;
      if (!el.isConnected || this._dead) {
        this._clearBgBokeh(el);
        return;
      }
      this._renderImageBlur(el, rec);
    });
  }

  /** 转场提交时 computed style 仍可能读取上一张背景，优先使用已提交的图源和取景。 */
  _bgBokehInfo(el) {
    const cs = getComputedStyle(el);
    const ew = Math.max(1, el.clientWidth || 0);
    const eh = Math.max(1, el.clientHeight || 0);
    const bg = el.style.backgroundImage || cs.backgroundImage || '';
    const um = /url\((['"]?)([^'")]+)\1\)/.exec(bg);
    const url = um ? new URL(um[2], document.baseURI).href : null;
    const size = (el.style.backgroundSize || cs.backgroundSize || 'auto').split(',')[0].trim();
    const pos = (el.style.backgroundPosition || cs.backgroundPosition || '0% 0%').split(',')[0].trim();
    let color = el.style.backgroundColor || cs.backgroundColor || '';
    const hasColor = color && color !== 'rgba(0, 0, 0, 0)' && color !== 'transparent';
    if (!hasColor) color = el.id === 'stage-bg' ? '#000' : 'transparent';
    return { ew, eh, url, size, pos, color,
      sizeParts: size.split(/\s+/), posParts: pos.split(/\s+/) };
  }

  /** 图片缓存（换图/换本不重复解码；未加载完先画底色，onload 后重渲染）。 */
  _bgBokehImage(url, onload) {
    if (!this._bgBokehImgs) this._bgBokehImgs = new Map();
    let rec = this._bgBokehImgs.get(url);
    if (!rec) {
      const img = new Image();
      rec = { img, done: false, cbs: [] };
      img.onload = () => {
        rec.done = true;
        for (const cb of rec.cbs) { try { cb(); } catch (_) { /* ignore */ } }
        rec.cbs = [];
      };
      img.onerror = () => { rec.done = true; rec.cbs = []; };
      img.src = url;
      this._bgBokehImgs.set(url, rec);
    }
    if (rec.done && rec.img.complete && rec.img.naturalWidth > 0) return rec.img;
    if (typeof onload === 'function' && !rec.done) rec.cbs.push(onload);
    return null;
  }

  /** CSS background-size/position → 图片在元素内的目标矩形（px）。 */
  _bgBokehImgRect(info, nw, nh) {
    const ew = info.ew, eh = info.eh;
    const parts = info.sizeParts;
    const p0 = String(parts[0] || 'auto').toLowerCase();
    const p1 = String(parts[1] || 'auto').toLowerCase();
    const len = (s, base) => {
      const str = String(s || '');
      if (/%$/.test(str)) return base * (parseFloat(str) || 0) / 100;
      const v = parseFloat(str);
      return Number.isFinite(v) ? v : null;
    };
    let iw = 0, ih = 0;
    if (p0 === 'cover' || p0 === 'contain') {
      if (nw > 0 && nh > 0) {
        const sc = p0 === 'cover' ? Math.max(ew / nw, eh / nh) : Math.min(ew / nw, eh / nh);
        iw = nw * sc; ih = nh * sc;
      } else { iw = ew; ih = eh; }
    } else if (nw > 0 && nh > 0) {
      const a0 = p0 === 'auto' ? null : len(p0, ew);
      const a1 = p1 === 'auto' ? null : len(p1, eh);
      if (a0 != null && a1 != null) { iw = a0; ih = a1; }
      else if (a0 != null) { iw = a0; ih = a0 * nh / nw; }
      else if (a1 != null) { ih = a1; iw = a1 * nw / nh; }
      else { iw = nw; ih = nh; }
    } else { iw = ew; ih = eh; }
    const posOf = (s, gap) => {
      const str = String(s || 'center').toLowerCase();
      if (str === 'center') return gap * 0.5;
      if (str === 'left' || str === 'top') return 0;
      if (str === 'right' || str === 'bottom') return gap;
      if (/%$/.test(str)) return gap * (parseFloat(str) || 0) / 100;
      const v = parseFloat(str);
      return Number.isFinite(v) ? v : gap * 0.5;
    };
    return { iw, ih,
      x: posOf((info.posParts || [])[0], ew - iw),
      y: posOf((info.posParts || [])[1] || 'center', eh - ih) };
  }

  _showBgSourceOverflow(el, image) {
    const info = this._bgBokehInfo(el);
    const { x, y, iw, ih } = this._bgBokehImgRect(info, image.naturalWidth, image.naturalHeight);
    el.querySelector(':scope > .bg-source-overflow')?.remove();
    if (x < -0.5 || y < -0.5 || x + iw > info.ew + 0.5 || y + ih > info.eh + 0.5) {
      const pct = (n, size) => `${n * 100 / size}%`;
      const [left, top, right, bottom] = [pct(-x, iw), pct(-y, ih), pct(info.ew - x, iw), pct(info.eh - y, ih)];
      // CSS already paints the interior. The source outside the layer box can enter the stage after a transform.
      image.className = 'bg-source-overflow';
      image.alt = '';
      image.style.cssText = `left:${pct(x, info.ew)};top:${pct(y, info.eh)};width:${pct(iw, info.ew)};height:${pct(ih, info.eh)}`;
      image.style.clipPath = `polygon(evenodd, 0 0,100% 0,100% 100%,0 100%,0 0,
        ${left} ${top},${left} ${bottom},${right} ${bottom},${right} ${top},${left} ${top})`;
      el.prepend(image);
    }
    if (this._shaderPropState?.has(el)) this._paintShaderFilter(el);
  }

  _moveBgSourceOverflow(from, to) {
    if (from === to) return;
    to.querySelector(':scope > .bg-source-overflow')?.remove();
    const image = from?.querySelector(':scope > .bg-source-overflow');
    if (image) to.prepend(image);
    if (this._shaderPropState?.has(to)) this._paintShaderFilter(to);
  }

  _bgFilterBounds(el) {
    const selector = el.dataset.bokehTaps ? '.bg-bokeh-canvas' : '.bg-source-overflow';
    const paint = el.querySelector(`:scope > ${selector}`);
    if (!paint) return undefined;
    // Both paint surfaces position their overflow in percentages of this background box.
    const offset = value => (parseFloat(value) || 0) / 100;
    const x = offset(paint.style.left);
    const y = offset(paint.style.top);
    const right = Math.max(1, x + offset(paint.style.width));
    const bottom = Math.max(1, y + offset(paint.style.height));
    if (x >= 0 && y >= 0 && right === 1 && bottom === 1) return undefined;
    const left = Math.min(0, x);
    const top = Math.min(0, y);
    return { x: left, y: top, width: right - left, height: bottom - top };
  }

  _applyImageBlur(el, spec) {
    const isBg = this._isBgShaderEl(el);
    const img = !isBg && el.classList.contains('fx-item') ? el.querySelector('img') : null;
    if (!spec || (!isBg && !img)) {
      this._clearBgBokeh(el);
      return false;
    }

    const map = this._imageBlur || (this._imageBlur = new WeakMap());
    let rec = map.get(el);
    if (!rec) {
      const canvas = document.createElement('canvas');
      canvas.className = isBg ? 'bg-bokeh-canvas' : 'sprite-material-blur';
      canvas.style.cssText = 'position:absolute;inset:0;width:100%;height:100%;pointer-events:none';
      canvas.setAttribute('aria-hidden', 'true');
      rec = { canvas, img, visibility: img?.style.visibility || '', isBg, frame: 0 };
      map.set(el, rec);
      el.appendChild(canvas);
      if (typeof ResizeObserver === 'function') {
        rec.resize = new ResizeObserver(() => this._invalidateBgBokeh(el));
        rec.resize.observe(el);
      }
      if (isBg && typeof MutationObserver === 'function') {
        rec.observer = new MutationObserver(() => this._invalidateBgBokeh(el));
        rec.observer.observe(el, { attributes: true, attributeFilter: ['style', 'class'] });
      } else if (img) {
        img.addEventListener('load', () => this._invalidateBgBokeh(el), { once: true });
      }
    }
    rec.spec = spec;
    this._invalidateBgBokeh(el);
    return true;
  }

  _renderImageBlur(el, rec) {
    const { canvas, spec, isBg } = rec;
    const info = isBg ? this._bgBokehInfo(el) : { ew: el.clientWidth, eh: el.clientHeight };
    const img = isBg && info.url ? this._bgBokehImage(info.url, () => this._invalidateBgBokeh(el)) : rec.img;
    const dpr = Math.min(2, globalThis.devicePixelRatio || 1);
    const w = Math.max(1, Math.round(info.ew * dpr));
    const h = Math.max(1, Math.round(info.eh * dpr));
    if (!img?.complete || !img.naturalWidth || !(info.ew > 0 && info.eh > 0)) {
      // The CSS source remains visible while the current texture loads.
      canvas.width = w;
      rec.key = null;
      delete canvas.__bokeh;
      delete el.dataset.bokehPx;
      delete el.dataset.bokehTaps;
      if (rec.img) rec.img.style.visibility = rec.visibility;
      return;
    }
    const rect = isBg ? this._bgBokehImgRect(info, img.naturalWidth, img.naturalHeight)
      : { x: 0, y: 0, iw: info.ew, ih: info.eh };
    const source = this._bgSamplingByUrl?.get(info.url);
    let sampling;
    if (source?.width === img.naturalWidth && source?.height === img.naturalHeight) {
      const images = [];
      for (const level of source.levels || []) {
        if (level.level !== images.length + 1 || level.level >= source.mipCount) break;
        const image = this._bgBokehImage(new URL(level.file, document.baseURI).href,
          () => this._invalidateBgBokeh(el));
        if (!image || image.naturalWidth !== level.width || image.naturalHeight !== level.height) break;
        images.push(image);
      }
      sampling = { ...source, images };
    }
    // Expand the bokeh canvas to cover Texture.Scale overflow (e.g. 115.2% x 102.4%) so MoveBy + ScaleTo do not clip edges.
    const bx = isBg ? Math.min(0, rect.x) : 0;
    const by = isBg ? Math.min(0, rect.y) : 0;
    const bw = Math.max(1, (isBg ? Math.max(info.ew, rect.x + rect.iw) : info.ew) - bx);
    const bh = Math.max(1, (isBg ? Math.max(info.eh, rect.y + rect.ih) : info.eh) - by);
    const cw = Math.max(1, Math.round(bw * dpr));
    const ch = Math.max(1, Math.round(bh * dpr));
    const key = [img.currentSrc || img.src, cw, ch, bx, by, rect.x, rect.y, rect.iw, rect.ih,
      info.color, spec.mode, spec.radius, spec.iteration, sampling?.texturePathID,
      sampling?.images.length].join('|');
    if (key === rec.key) return;
    const filtered = globalThis.UtagePostFX.renderBlur(img, rect.iw * dpr, rect.ih * dpr, spec, sampling);
    if (!filtered) {
      this._clearBgBokeh(el);
      el.dataset.bokehFallback = 'no-webgl2';
      this._paintShaderFilter(el);
      return;
    }
    const oldGeometry = canvas.style.cssText;
    const alreadyDrawn = !!el.dataset.bokehTaps;
    if (bx === 0 && by === 0 && Math.abs(bw - info.ew) < 0.5 && Math.abs(bh - info.eh) < 0.5) {
      canvas.style.inset = '0';
      canvas.style.left = '';
      canvas.style.top = '';
      canvas.style.width = '100%';
      canvas.style.height = '100%';
    } else {
      canvas.style.inset = 'auto';
      canvas.style.left = `${(bx / info.ew * 100).toFixed(4)}%`;
      canvas.style.top = `${(by / info.eh * 100).toFixed(4)}%`;
      canvas.style.width = `${(bw / info.ew * 100).toFixed(4)}%`;
      canvas.style.height = `${(bh / info.eh * 100).toFixed(4)}%`;
    }
    if (canvas.width !== cw) canvas.width = cw;
    if (canvas.height !== ch) canvas.height = ch;
    const ctx = canvas.getContext('2d');
    ctx.clearRect(0, 0, cw, ch);
    if (isBg && info.color && info.color !== 'transparent') {
      ctx.fillStyle = info.color;
      ctx.fillRect(0, 0, cw, ch);
    }
    ctx.drawImage(filtered, (rect.x - bx) * dpr, (rect.y - by) * dpr, rect.iw * dpr, rect.ih * dpr);
    if (rec.img) rec.img.style.visibility = 'hidden';
    rec.key = key;
    const stepPx = rect.iw / img.naturalWidth;
    el.dataset.bokehPx = String((spec.radius + (spec.mode === 2 ? 0.5 : 0)) * stepPx);
    el.dataset.bokehTaps = String(spec.iteration);
    canvas.__bokeh = { ...spec, ...filtered.__blurSampling, w: cw, h: ch, texelX: stepPx, texelY: rect.ih / img.naturalHeight,
      img: img.currentSrc || img.src };
    if (isBg && (!alreadyDrawn || oldGeometry !== canvas.style.cssText)) {
      this._paintShaderFilter(el);
    }
  }

  /* 合成顺序 = DXBC 行 33-56（模糊）→ 77（_Color）→ 78-90（_Hue）→
   * 91-92（_Contrast）→ 93（_Brightness）→ 94-96（_Saturation）→ 100（暗角）。
   *
   * 2026-11-16（与 GF2-asset 同步）修正三处：
   *   1. **模糊必须排在颜色链之前**。CSS filter 的函数按**书写顺序**依次作用
   *      （Filter Effects「applied in the order provided」），旧实现把 Map 里的
   *      条目按插入序拼起来 = 先染色再模糊，与 DXBC 相反。498 个 (剧本, 目标) 对、
   *      2,628 行同时命中颜色 + 模糊，全部受影响。
   *   2. `_BlurMode` 是选择器（mode 1 → `_Radius`，mode 2 → `_KawaseBlurRadius`，
   *      0 → 不模糊），不再自己发一个 `blur(4px)` 与半径叠加。
   *   3. 颜色链不再用 CSS `brightness()/saturate()/hue-rotate()`（语义都不同），
   *      改由 js/postfx.js 编译成一条 SVG `<filter>` 精确执行；取不到时回退旧写法。
   *      误差实测：_Hue 最大 167/255、_Brightness 51/255、_Saturation 33/255。 */
  _paintShaderFilter(el) {
    const st = this._shaderProps(el);
    const raw = (k) => {
      const v = st.get('#' + k);
      return Number.isFinite(Number(v)) ? Number(v) : null;
    };
    const spec = globalThis.UtagePostFX?.blurSpec(raw('_BlurMode'), raw('_Radius'),
      raw('_KawaseBlurRadius'), raw('_Iteration'));
    const blurParts = [];
    const filtered = this._applyImageBlur(el, el.dataset.bokehFallback ? null : spec);
    if (spec && !filtered) {
      const px = spec.mode === 1 ? spec.radius * 6 : spec.radius * 2.2;
      if (px > 0) blurParts.push(`blur(${Math.min(18, px).toFixed(2)}px)`);
    }
    /* ② 颜色链 */
    const colorParts = this._shaderColorCss(el, st, raw);
    const parts = blurParts.concat(colorParts);
    const css = parts.join(' ');
    if (el === this.player.refs.charas) {
      // Filtering this host would flatten all portrait orders into one context.
      el.style.filter = '';
      if (css) el.style.setProperty('--portrait-shader', css);
      else el.style.removeProperty('--portrait-shader');
    } else if (el.style.filter !== css) el.style.filter = css;
  }

  /** 颜色链：优先 `UtagePostFX`（精确），否则回退 CSS 函数（旧行为）。 */
  _shaderColorCss(el, st, raw) {
    const PF = globalThis.UtagePostFX;
    const tint = st.get('#_Color');
    const useNum = (k, dflt) => {
      const v = raw(k);
      return v === null ? dflt : v;
    };
    // RenderTextureExt applies the mask after color using projected screen Y.
    // Portraits use their separate render-texture material.
    const strength = useNum('_DarkRampMask', 0);
    const background = this._isBgShaderEl(el);
    if (!(background && strength > 0)) this._untrackBgRamp(el);
    let rampSpan = null;
    if (strength > 0 && !background) {
      const stageEl = this.player.refs.stage;
      if (stageEl && el && typeof el.getBoundingClientRect === 'function') {
        const sr = stageEl.getBoundingClientRect();
        const er = el.getBoundingClientRect();
        if (sr.height > 1 && er.height > 1) {
          const y0 = (er.top - sr.top) / sr.height;
          const y1 = (er.bottom - sr.top) / sr.height;
          rampSpan = (Math.abs(y0) < 0.002 && Math.abs(y1 - 1) < 0.002) ? { y0: 0, y1: 1 } : { y0, y1 };
        }
      }
    }
    const sp = PF && PF.spec
      ? PF.spec({
        _Color: tint,
        _Hue: useNum('_Hue', 0),
        _Contrast: useNum('_Contrast', 1),
        _Brightness: useNum('_Brightness', 0),
        _Saturation: useNum('_Saturation', 1),
        _DarkRampMask: strength,
        _MaskHeight: useNum('_MaskHeight', 0),
      }, { vignette: true, y0: rampSpan ? rampSpan.y0 : 0, y1: rampSpan ? rampSpan.y1 : 1 })
      : null;
    if (PF && sp && sp.identity) {
      this._untrackBgRamp(el);
      PF.release?.(el);
      return [];
    }
    if (PF && typeof PF.isReady === 'function' && PF.isReady() && sp && !sp.identity
      && typeof PF.cssFor === 'function') {
      const bounds = background ? this._bgFilterBounds(el) : undefined;
      if (background && sp.vignette) sp.vignette.projected = true;
      const url = PF.cssFor(el, sp, bounds);
      if (url) {
        if (sp.vignette?.projected) this._trackBgRamp(el);
        this._shaderEls.add(el);
        return [url];
      }
    }
    /* 回退：CSS 函数按官方顺序排列（brightness 仍是乘，这条老误差保留） */
    const hex = tint?.slice(0, 3).map((channel) => Math.round(channel * 255).toString(16).padStart(2, '0'))
      .join('').toUpperCase();
    const colorCss = this._staticColorFilter(hex);
    const out = colorCss ? [colorCss] : [];
    for (const k of ['_Hue', '_Contrast', '_Brightness', '_Saturation']) {
      const v = st.get(k);
      if (v) out.push(v);
    }
    return out;
  }

  _setShaderProp(el, prop, value) {
    const css = this._shaderCss(prop, value);
    const st = this._shaderProps(el);
    if (css) st.set(prop, css); else st.delete(prop);
    const n = parseFloat(value);
    if (Number.isFinite(n)) st.set('#' + prop, n); else st.delete('#' + prop);
    this._paintShaderFilter(el);
  }

  _shaderCurrentValue(el, prop) {
    return this._shaderPropState?.get(el)?.get('#' + prop)
      ?? (prop === '_Color' ? [1, 1, 1, 1] : (SHADER_DEFAULTS[prop] ?? 1));
  }

  _readMaterial(target, prop) {
    if (target.portrait) return target.portrait.charShaderValue(target.name, prop)
      ?? SHADER_DEFAULTS[prop] ?? 1;
    return this._shaderCurrentValue(target.el, prop);
  }

  _writeMaterial(target, prop, value, useDefault) {
    if (!target.isActive()) return;
    if (target.portrait) {
      target.portrait.setCharShader(target.name, prop, value, { useDefault });
    } else if (prop === '_Color') {
      this._shaderProps(target.el).set('#_Color', value);
      this._paintShaderFilter(target.el);
    } else {
      this._setShaderProp(target.el, prop, value);
    }
  }

  _animateMaterial(target, prop, { fade, delay, from, to, useDefault, onComplete }) {
    const map = this._shaderTweens || (this._shaderTweens = new Map());
    const props = map.get(target.object) || new Map();
    props.get(prop)?.kill();
    if ((!fade && !delay) || !globalThis.ITween) {
      this._writeMaterial(target, prop, to, useDefault);
      if (target.isActive()) onComplete?.();
      return null;
    }
    map.set(target.object, props);
    const write = (value) => this._writeMaterial(target, prop, value, useDefault);
    const tween = new ITween.Tween({
      op: 'AlphaTo', time: fade, start: delay, ease: 'Linear',
      alpha0: 0, alpha1: 1,
      apply: ({ alpha }) => {
        if (alpha >= 1) write(to);
        else if (fade) write(Array.isArray(to)
          ? from.map((value, i) => value + (to[i] - value) * alpha)
          : from + (to - from) * alpha);
      },
      oncomplete: () => { if (target.isActive()) onComplete?.(); },
      onKill: () => {
        if (props.get(prop) !== tween) return;
        props.delete(prop);
        if (!props.size) map.delete(target.object);
      },
    });
    props.set(prop, tween);
    return tween;
  }

  _clearRuleFadeTarget(target) {
    const { kind, name, el, object } = target;
    const off = { name, fade: 0, delay: 0 };
    if (kind === 'portrait') {
      this._retireCharas(off, [name]);
    } else if (kind === 'sprite') {
      if (this._pendingItems?.get(name)?.el === el) this._pendingItems.delete(name);
      for (const [layer, item] of this._itemDefaults || []) {
        if (item === name) this._itemDefaults.delete(layer);
      }
      this._resetElShader(el);
      if (el?.isConnected) this._fadeSprite(el, off, true);
    } else if (kind === 'bg') {
      for (const [layer, transition] of this._bgTransitions) {
        if (transition.materialObject !== object) continue;
        this._bgTransitions.delete(layer);
        transition.tw?.kill();
        this._clearGraphicHolo(el);
        this._clearBgPrefab(el);
        this._resetElShader(el);
        el.remove();
        const previous = this.bgLayers.get(layer);
        if (previous?.name) previous.el.style.opacity = '1';
        return;
      }
      for (const [layer, record] of this.bgLayers) {
        if (record.materialObject !== object) continue;
        this._bgTransitions.set(layer, { el, off: true });
        this._commitBgXf(layer);
        return;
      }
    }
  }

  _applyMaterialCommand(item, prop, from, to, allowAll) {
    const targets = this._resolveShaderTargets(item.target, allowAll);
    const missing = this._shaderNoTargets || (this._shaderNoTargets = new WeakSet());
    for (const command of [item, item._srcItem].filter(Boolean)) {
      if (targets.length) missing.delete(command);
      else missing.add(command);
    }
    const rate = this.rate || 1;
    const fade = allowAll ? Math.max(0, Number(item.fade) || 0) / rate : 0;
    const delay = Math.max(0, Number(item.delay) || 0) / rate;
    const tweens = targets.map((target) => this._animateMaterial(target, prop, {
      fade, delay, from: from ?? this._readMaterial(target, prop), to, useDefault: item.useDefault,
    })).filter(Boolean);
    if (tweens.length) this._finishOnSkip(item, () => {
      for (const tween of tweens) tween.finish();
    }, () => tweens.some((tween) => !tween.dead));
  }

  applyShader(item) {
    this._applyMaterialCommand(item, String(item.prop || ''), null, Number(item.value) || 0, false);
  }

  /* #aabbcc → 'AABBCC'；不是 6 位十六进制返回 null */
  _normHex(v) {
    const s = String(v ?? '').trim().replace(/^#/, '');
    return /^[0-9a-fA-F]{6}$/.test(s) ? s.toUpperCase() : null;
  }

  /* SVG 滤镜不可用时的 CSS 回退。 */
  _staticColorFilter(hex) {
    if (!hex) return '';
    if (hex === 'F1D7B7') return 'sepia(0.35) saturate(0.9) brightness(1.02)';
    if (hex === 'FFFFFF') return '';
    return `sepia(.5) hue-rotate(${_hueOf(hex)}deg) saturate(1.6)`;
  }

  applyShaderColor(item) {
    const rgba = (hex) => [0, 2, 4].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).concat(1);
    const from = rgba(this._normHex(item.from) ?? 'FFFFFF');
    const to = rgba(this._normHex(item.to) ?? 'FFFFFF');
    this._applyMaterialCommand(item, '_Color', from, to, true);
  }

  applyShaderFloat(item) {
    const prop = String(item.prop || '');
    const from = parseFloat(item.from);
    const to = parseFloat(item.to ?? item.from);
    this._applyMaterialCommand(item, prop, Number.isFinite(from) ? from : null,
      Number.isFinite(to) ? to : (SHADER_DEFAULTS[prop] ?? 1), true);
  }

  /** 音频类命令的 delay 挂起（Stop* / ChangeSoundVolume 的 Arg7 都走这一条）。
   *  换本由 stop() 掐掉，否则上一本的命令会掐到新本的音。 */
  _scheduleSound(fn, delaySec, key) {
    const sec = Number(delaySec) || 0;
    const map = this._pendingSound || (this._pendingSound = new Map());
    const old = map.get(key);
    if (old) clearTimeout(old);                  // 后来者覆盖（同名重排）
    if (sec > 0) {
      map.set(key, setTimeout(() => {
        map.delete(key);
        if (this._dead) return;
        fn();
      }, sec * 1000 / (this.rate || 1)));
      return;
    }
    fn();
  }

  /** Stop* 系列：先把 delay 走完再执行淡出停止。
   *
   * IL（AdvCommandStopSe/StopBgm/StopVoice/StopAmbience.ctor）：`col25=fadeTime,
   * col26=delay`。以前 delay 被整个丢掉，fade 也被写死（se 恒 0.2）—— 真值里
   * StopSe 的 **delay 6319 行全有**、fade 众数是 2s，两者一起决定"这条音效留到
   * 什么时候、以多长的尾巴收"。
   * 挂起中的 stop 必须能被换本掐掉（stop()），否则上一本的 StopSe 会把新本的音掐掉。 */
  _stopSound(ev, delaySec, key) {
    const A = globalThis.StoryAudio;
    if (!A) return;
    this._scheduleSound(() => A.applyEvent(ev), delaySec, 'off:' + key);
  }

  /** 当前指令的官方 WaitType 枚举值；不解析 WaitType 的指令返回 null。
   *
   * 关键：**空单元格不是 NoWait**。两个基类的 `ParseWait` 分支不同
   * （`AdvCommandWithDelayBase` → 6，`AdvCommandEffectBase` → 0），
   * 这里按命令族复刻；显式 `'0'` 也是 Default，解析失败才落 NoWait（官方同款）。 */
  _waitKind(item) {
    if (!item) return null;
    const type = item.type;
    if (!WAIT_DELAY_TYPES.has(type) && !WAIT_EFFECT_TYPES.has(type)) return null;
    /* AdvCommandTween.ctor：Stop 在解析之后强写 Add(3)。 */
    if (type === 'tween' && String(item.op || '').toLowerCase() === 'stop') return WAIT_ADD;
    const raw = item.raw || {};
    let wt = String(raw.WaitType || item.waitType || '').trim();
    /* AdvCommandTween.OnParse 的旧表回退：col78 空、col25(Arg6) 非空时读 Arg6。 */
    if (!wt && type === 'tween' && raw.Arg6) wt = String(raw.Arg6).trim();
    if (!wt) return WAIT_EFFECT_TYPES.has(type) ? WAIT_DEFAULT : WAIT_PAGE_SKIPPABLE;
    const n = Number(wt);
    if (Number.isInteger(n) && n >= 0 && n <= 9) return n;
    const key = wt.toLowerCase().replace(/[\s_-]/g, '');
    return WAIT_NAME_KIND.has(key) ? WAIT_NAME_KIND.get(key) : WAIT_NONE;
  }

  /** 本次演出的真实跨度（ms，未按倍速折算）。tween 用 `_tweenSpan`（实例真值），
   *  其余按命令自带的 time/fade + delay。loop 补间返回 Infinity。 */
  _effectSpanMs(item) {
    if (!item) return 0;
    /* SetTrigger 真动画清单预热：本方法在页门/等待门计算里会被各类带延迟的指令
     * 早早调用，趁此把 data/animations/trigger_anim.json 拉起来，避免第一行
     * SetTrigger 因清单未到先走近似。命令本身仍只等 delay（Animator 动画不挡线程）。 */
    if (this._triggerAnimState === undefined) this._triggerAnims();
    const sec = (v, dflt) => {
      const n = parseFloat(v);
      return Number.isFinite(n) && n >= 0 ? n : dflt;
    };
    const delay = Math.max(0, Number(item.delay) || 0);
    switch (item.type) {
      case 'tween': case 'shake': {
        const s = this._tweenSpan;
        if (!s) return 0;
        if (s.loop) return Infinity;
        return Math.max(0, s.ms);
      }
      case 'chara': {
        /* 官方 Character.OnStart：delay≈0 会强制 0.04（至少等一帧再淡入）。 */
        const d = (Number.isFinite(Number(item.delay)) && Number(item.delay) > 0)
          ? Number(item.delay) : 0.04;
        return (sec(item.fade, 0.2) + d) * 1000;
      }
      case 'bg': case 'bg_off': case 'chara_off': case 'sprite': case 'sprite_off':
        /* 缺省 0.2 与 IL 一致（AdvCommandBgBase / CharacterOffBase ctor）。 */
        return (sec(item.fade, 0.2) + delay) * 1000;
      case 'particle': case 'particle_off': case 'textgroup': case 'textgroup_off':
        return (sec(item.fade, 0) + delay) * 1000;
      case 'setshaderfloat': case 'setshadercolor':
        if (this._shaderNoTargets?.has(item)) return 0;
        return (sec(item.fade, 0) + delay) * 1000;
      case 'setshader':
        if (this._shaderNoTargets?.has(item)) return 0;
        return delay * 1000;
      case 'changelayer':
        return this._isItemKeepLocal(item) ? 0 : (sec(item.fade, 0.2) + delay) * 1000;
      case 'tween_off': case 'trigger':
        return delay * 1000;
      case 'se': case 'bgm':
        /* empty WaitType = 6：官方 Se/Bgm 的 Timer 覆盖 fadeIn（Arg6） + delay。 */
        return (sec(item.fade, 0) + delay) * 1000;
      case 'rulefade':
        return this._ruleFadeSpans?.get(item) ?? 0;
      case 'zoom': case 'effect': case 'addEffect': case 'add_effect':
        return (sec(item.time, 0.2) + delay) * 1000;
      default:
        return 0;
    }
  }

  /** 线程等待时长（ms，已按录制倍速折算）。只有 0 / 5 / 9 停指令线程。 */
  _effectWaitMs(item) {
    const kind = this._waitKind(item);
    if (!THREAD_WAIT_KINDS.has(kind)) return 0;
    const ms = this._effectSpanMs(item);
    if (!(ms > 0) || !Number.isFinite(ms)) return 0;
    return ms / (this.rate || 1);
  }

  _now() {
    return (globalThis.performance && typeof performance.now === 'function')
      ? performance.now() : Date.now();
  }

  _setPageTimer(key, callback, delay) {
    this._clearPageTimer(key);
    const timer = { callback, dueAt: this._now() + delay };
    this._pageTimerData ??= {};
    this._pageTimerData[key] = timer;
    if (this._allSkipPagePause) return;
    this[key] = setTimeout(() => {
      this._clearPageTimer(key);
      callback();
    }, delay);
  }

  _clearPageTimer(key) {
    clearTimeout(this[key]);
    this[key] = null;
    if (this._pageTimerData) delete this._pageTimerData[key];
  }

  pauseForAllSkip() {
    const now = this._now();
    this._allSkipPagePause = now;
    for (const key of Object.keys(this._pageTimerData || {})) {
      clearTimeout(this[key]);
      this[key] = null;
    }
    this.cancelReadSkip();
  }

  resumeAfterAllSkip() {
    if (!this._allSkipPagePause) return;
    const pausedAt = this._allSkipPagePause;
    this._allSkipPagePause = null;
    for (const [key, { callback, dueAt }] of Object.entries(this._pageTimerData || {})) {
      this._setPageTimer(key, callback, Math.max(0, dueAt - pausedAt));
    }
  }

  /** 页/输入门：1/2/3/6/7/8 不挡指令线程，只登记「到什么时候为止」。
   *  可跳集合按官方 `IsSkippable = {5,6,7,8}` → 页门里是 6/7/8。 */
  _registerPageGate(item, kind) {
    if (!PAGE_GATE_WAIT_KINDS.has(kind)) return;
    const ms = this._effectSpanMs(item);
    if (!(ms > 0)) return;
    const now = this._now();
    const until = Number.isFinite(ms) ? now + ms / (this.rate || 1) : Infinity;
    const effect = this._effectSkips.get(item);
    this._pageGates.push({
      until,
      skippable: kind >= WAIT_PAGE_SKIPPABLE && kind <= WAIT_ADD_SKIPPABLE,
      isActive: effect?.isActive,
      skip: () => {
        try {
          effect?.finish();
        } catch (_) { /* 效果已销毁：门直接作废 */ }
      },
      item,
    });
    this._prunePageGates(now);
  }

  _prunePageGates(now = this._now()) {
    if (!this._pageGates.length) return;
    this._pageGates = this._pageGates.filter(g => g.until > now && (!g.isActive || g.isActive()));
  }

  /** 自动播放用：页门还剩多久（0 = 没有门）。 */
  pageGateRemainingMs() {
    const now = this._now();
    this._prunePageGates(now);
    let max = 0;
    for (const g of this._pageGates) {
      const left = g.until === Infinity ? Infinity : g.until - now;
      if (left > max) max = left;
    }
    return max;
  }

  /** 点击推进时同时结算页门：可跳的跳终态并移出表；不可跳的继续后台跑
   *  （官方 SkipEffectPageEnd：`PageWait` 不跳但也不挡输入）。 */
  _skipSkippablePageGates() {
    this._prunePageGates();
    const keep = [];
    for (const g of this._pageGates) {
      if (g.skippable) {
        g.skip();
        continue;
      }
      keep.push(g);
    }
    this._pageGates = keep;
  }

  runUntilPause() {
    if (this._dead || this._scenarioEnded || this._pendingInput || this.player.allSkipOpen) return;
    this._cancelTextEnd();
    if (this.player.logOpen) {
      this._resumeAfterLog = true;
      return;
    }
    let steps = 0;
    while (this.cursor < this.timeline.length) {
      if (++steps > 10000) { toast('剧情跳转超过执行上限，请检查循环锚点'); return; }
      const page = this._pageModel?.pageOf.get(this.cursor);
      if (page !== this._openReadPage) {
        this._endReadPage();
        this._openReadPage = page;
      }
      const item = this.timeline[this.cursor];
      this.cursor += 1;
      if (item.type === 'jump') {
        const index = this._labelIndex(item.label);
        if (index != null) {
          this._endReadPage();
          this.cursor = index;
        }
        else toast(`跳转目标缺失：${item.label}`);
        continue;
      }
      if (item.type === 'waitinput' && this.cursor < this.timeline.length) {
        const sec = parseFloat(item.sec);
        const time = (Number.isFinite(sec) ? sec : -1) + (Number(item.sec2) || 0);
        const auto = this._effectiveAuto();
        /* 官方 AdvCommandWaitInput.IsWaitng（IL #36576 rva=0x3F2BD0）：
         * `time <= 0 && IsLastPage` → 返回 false，**不进入等待**（末页最后一段不需要
         * 玩家再点一次）；auto 模式强制 time=0.1s，不走这条。语料 13 行/8 本，其中
         * A02011 与 CN_A02011 的 r52 正落在 Count-2（IsLastPage）页。 */
        const pi = this.pageInfo(this.cursor - 1);
        if (!auto && time <= 0 && pi && pi.isLastPage) continue;
        this._pendingInput = true;
        this._waitingItem = item;
        this.player.clearAutoTimer?.();
        /* 官方 AdvCommandWaitInput.DoCommand：auto 模式强制 time=0.1s；
         * 有效 auto = 用户开关 || 剧本强制（见 _effectiveAuto）。
         * A-G4：跳读时按官方 ToSkippedTime ÷ SkipSpeed（waitEndTime = now + time/SkipSpped）。 */
        const ms = this._toSkippedMs((auto ? 100 : time > 0 ? time * 1000 : 0) / (this.rate || 1));
        if (ms > 0) this._setPageTimer('_waitTimer', () => {
          this._pendingInput = false;
          this._waitingItem = null;
          this.runUntilPause();
        }, ms);
        return;
      }
      if (item.type === 'text') {
        /* 说话人显示名：build_stages 已经解析好 —— 优先 CharacterSetting.NameText
         * （闪电SR → 闪电），Arg2 为空但有 Arg1(ShowLabel id) 时走推断表。
         * label 是立绘身份（白区工作人员男），name 是显示名（秘书）——
         * 高亮要对 label，名字牌显示 name。 */
        const spk = item.name || item.speaker || '';
        const displayName = spk && !/^\d+$/.test(String(spk)) ? String(spk) : '';
        const portraitKey = (item.label && !/^\d+$/.test(String(item.label)))
          ? String(item.label)
          : displayName;
        /* 副说话人（viceSpeaker，114 行/27 本）：官方 AdvCommandText col23 →
         * SoundManager.SetVoiceOtherSpeaker(label, viceList)，Page.CharacterInfo 同步 ——
         * 语义是「这句话同时属于这些角色」，因此副说话人的立绘也要**保持高亮/口型**
         * （旧实现只把 primary label 传下去，副说话人会被当成旁人压暗）。
         * 语料样例：A31019 r698 乔治&芙铃（label=芙铃投放、vice=乔治）、
         * CN_M18022 r105（vice=乌尔丽德SSR,闪电SR）。 */
        const viceKeys = String(item.viceSpeaker || '').split(',')
          .map((s) => s.trim()).filter(Boolean);
        const speakerKeys = [...new Set([portraitKey, ...viceKeys].filter(Boolean))];
        this._speaker = speakerKeys.join('|') || portraitKey;
        this._noGrayOut = String(item.noGrayOut || '').split(',').map((s) => s.trim()).filter(Boolean);
        const shot = {
          contentType: this.windowMode === 'full' ? 4 : this.windowMode === 'mono' ? 5 : 3,
          content: utageText(item.text || (item.textId ? `[${item.textId}]` : '')),
          /* 性别分支（A=男/B=女，839 行）与动态名字牌模板（{} = 玩家昵称，24,118 行）
           * 由 build_stages 保留在 stage 里，渲染时由 Player 按玩家身份取用。 */
          contentAlt: utageText(item.textAlt),
          nameTemplate: item.nameTemplate || '',
          /* 日志项要记 book/row/实际 voice 引用（GF1 日志带独立试听） */
          book: this.book || '',
          row: item.row,
          speakerName: displayName,
          /* 主 label + 副说话人 label（`|` 分隔）：聚焦/口型都按 parts 逐个匹配 */
          speakerLabel: speakerKeys.join('|'),
          speakerVice: viceKeys,
          noGrayOut: this._noGrayOut,
          speakerHeroPosId: 2,
        };
        const vref = item.voice || item.voice1 || item.voice_JP || item.voice_EN || '';
        /* fadeOutTime = Text 的 Arg7（IL: AdvCommandText.ctor col26，缺省 0.5）。
         * 官方靠它把**上一句**的配音淡出去，不是硬切。
         * voice1 = 女指挥官配音第二列（401 本 7,623 行的 Voice1 与主 Voice 不同）；
         * 由 StoryAudio.applyShot 按 `StoryAudio.setGender()` 选列（默认 male）。 */
        if (vref) shot.voice = {
          ref: String(vref),
          voice1: item.voice1 ? String(item.voice1) : '',
          voiceId: /^\d+$/.test(String(vref)) ? Number(vref) : undefined,
          fadeOut: Number.isFinite(Number(item.fadeOutTime)) ? Number(item.fadeOutTime) : 0.5,
        };
        this.player.shots = [shot];
        this.player.story = {
          format: 'array', shots: [shot], indexToWire: [1],
          wireToIndex: new Map([[1, 0]]), order: [0], firstIndex: 0,
        };
        this.player.index = 0;
        this.player.renderShot({instant: false});
        /* D2：首句渲染（= 官方 Text → GrayOutController 归一时机）之后立刻清掉
         * AddEffect 的入场瞬态 commColor，切稳态矩阵。放在 renderShot/pushLog 之后：
         * 台词与说话人高亮先按官方顺序落定，再归一染色。 */
        this._clearCommTransient();
        /* 窗口几何：renderShot 内部会按 contentType 兜底 setWindowMode（无
         * ChangeMessageWindow 的书）；GF1 的独立几何必须在这里再落一次，
         * 否则首句会沿用上一形态的内联样式。 */
        this._applyWindowGeometry(this.player.windowMode || this.windowMode);
        /* 把**真实 timeline 索引**回传给编辑器。
         * 上面把 player.shots 换成单元素数组是为了让 renderShot 拿到本镜，
         * 但副作用是 player.index 恒为 0 —— 分镜高亮和检查器就永远停在第一镜。 */
        this.player.onShot?.(this.cursor - 1, 'utage');
        /* 已读页由跳读节拍继续。页表只在实际结束页时更新。 */
        if (this._readSkipActive() && this._readSkipPage(item)) return;
        /* A-G9：AdvPageControllerType 表驱动（表见文件头 PAGE_CTRL_TYPES / _pageCtrlOf）。
         * 旧口径只分「空 vs Next」，现在按官方 AdvPageController 的三个谓词：
         *  · isPageEnd   → 页边界（{InputBrPage, BrPage}）；
         *  · isWaitInput → 本行要等一次输入（{InputBrPage, Input, InputBr}）；
         *  · isBr        → 行尾换行（{Br, InputBr}，官方把 CurrentTextLengthMax +1）；
         *  · isKeepText  → 保留文本（!isPageEnd，当前构建未消费，仅建模/暴露）；
         * 语料只有空(InputBrPage)与 Next，所以现有行为逐字节不变：
         *  空 → isPageEnd+isWaitInput → 末页放行/等点击；Next → 不停，直接下一条。 */
        const ctrl = this._pageCtrlOf(item);
        if (!ctrl.isPageEnd) {
          /* 页内文本：Next/KeepText/Br 不停；Input/InputBr 等一次输入后继续（不结束页）。 */
          if (ctrl.isWaitInput) {
            this._pendingInput = true;
            this._waitingItem = item;
            this.player.clearAutoTimer?.();
            continue;
          }
          /* PageCtrl=Next（全库 13 行/12 本，后接 CharacterOff/WaitInput 等）：
           * 页不结束也**不需要点击**，但官方 AdvCommandText.Wait 返回
           * `AdvPage.IsWaitTextCommand`（status 1/2/3/5/6 为真）—— 指令线程要等本句
           * 发字完成（含 IsFadingOutComplete 字尾）以及语音播完/备完（非 waitInput 页的
           * EndSendChar 条件）才继续。旧实现直接 `continue`：r45 后 4~7 ms 就执行 r46
           * 的 CharacterOff，0/8 字、语音还在准备，角色先退场。
           * 这里复用「末页放行」同一套：_onTypingDone 等字尾 → _releasePageWhenVoiceDone
           * 等语音 → runUntilPause。Next 本身不再要求额外点击。 */
          this._awaitTextEnd = true;
          if (this.player.typing) return;      // 打字完成回调 _onTypingDone 接手
          this._onTypingDone();                // 空文本/instant 页：当帧进入等待链
          return;
        }
        /* 页尾但不等输入（BrPage，语料 0 行）：官方 ToNextCommand → Status=0，
         * 指令线程继续，不等点击。 */
        if (!ctrl.isWaitInput) continue;
        /* 末页放行（AdvPage.ShouldAutoEndPage，非 auto 分支）：不设点击门，
         * 但仍要等本句打完（官方 EndSendChar）才放行 —— 见 _shouldAutoEndPage。 */
        if (this._shouldAutoEndPage()) {
          if (this.player.typing) { this._awaitTextEnd = true; return; }
          continue;
        }
        return;
      }
      /* Selection：Utage 的「可点选项」。**连续几行就是一组**（官方没有 SelectionEnd，
       * 全库 0 条，组界就是"下一条非 Selection 命令"）。
       * 必须在这里拦住 —— 否则 exec 会当无事发生直接滑过去。
       * ⚠ 以前只把第一条渲染成一个按钮：A29008/A29014/A29018/A29021 里那
       * **42 行三选一**的另外两个选项，玩家永远看不到，分支剧情直接丢掉。
       * 整段一起收下来交给 showSelection。 */
      if (item.type === 'selection') {
        const group = [];
        let i = this.cursor - 1;              // cursor 已经 ++ 过，−1 是组里第一条
        for (; i < this.timeline.length && this.timeline[i].type === 'selection'; i += 1) {
          group.push({ item: this.timeline[i], idx: i });
        }
        this.cursor = i;                      // 整段消费掉，别再一条条过
        this.showSelection(group);
        return;
      }
      const effItem = this._resolveEntityItem(item);
      this.exec(effItem);
      /* 官方两个轴：0/5/9 停指令线程；1/2/3/6/7/8 只登记页门，不挡下一条。
       * 页门在文本打完/点击推进时结算，见 next() / _skipSkippablePageGates()。 */
      const waitKind = this._waitKind(item);
      if (PAGE_GATE_WAIT_KINDS.has(waitKind)) {
        this._registerPageGate(effItem, waitKind);
      } else {
        const wtMs = this._effectWaitMs(effItem);
        if (wtMs > 0 && wtMs > this._waitMs) this._waitMs = wtMs;
      }
      if (this._waitMs > 0) {
        this._waitingItem = item;
        /* A-G4：跳读时线程等待也 ÷SkipSpeed（官方 ToSkippedTime 对所有
         * Wait/WaitEffectTime/Character 淡出同类计时生效）。 */
        const ms = item.type === 'rulefade' ? this._waitMs : this._toSkippedMs(this._waitMs);
        this._waitMs = 0;
        this._setPageTimer('_waitTimer', () => {
          this._waitingItem = null;
          if (item.type === 'rulefade') this._effectSkips.get(effItem)?.finish();
          this.runUntilPause();
        }, ms);
        return;
      }
      if (item.type === 'end') {
        /* EndScenario 指令：官方 AdvCommandEndScenario.DoCommand 先把图形淡出
         * （fadeTime 缺省 2s、语料 1726/1726 都是 fade=0 瞬时）并 StopAll，然后
         * 由 CoStartScenario 收尾。这里统一进 EndScenario 语义。 */
        this._endReadPage();
        this._terminate('end');
        return;
      }
    }
    /* 指令流自然走完（没有 EndScenario 行，1322 本）：同样走统一收尾。 */
    this._endReadPage();
    this._terminate('exhausted');
  }

  _resolveEntityItem(item) {
    if (!item || item._entityResolved || !this.vars) return item;
    let hasAmp = false;
    for (const [k, v] of Object.entries(item)) {
      if (k === 'raw' || k === 'text' || k === 'textId' || k === 'speaker'
        || k === 'viceSpeaker' || k === 'voice' || k === 'voice1'
        || k === 'cmd' || k === 'type') continue;
      if (typeof v === 'string' && v.includes('&')) { hasAmp = true; break; }
    }
    if (!hasAmp && item.raw) {
      for (const v of Object.values(item.raw)) {
        if (typeof v === 'string' && v.includes('&')) { hasAmp = true; break; }
      }
    }
    if (!hasAmp) return item;
    const sub = (s) => typeof s === 'string' && s.includes('&')
      ? s.replace(/&([A-Za-z_]\w*)/g, (m, k) => (
        Object.prototype.hasOwnProperty.call(this.vars, k) ? String(this.vars[k]) : m
      ))
      : s;
    const numKeys = new Set([
      'zoom', 'cx', 'cy', 'scale', 'time', 'delay', 'fade',
      'vague', 'multi', 'from', 'to', 'x', 'y',
    ]);
    const out = { ...item, _entityResolved: true, _srcItem: item };
    for (const k of Object.keys(out)) {
      if (k === 'raw' || k === 'text' || k === 'textId' || k === 'speaker'
        || k === 'viceSpeaker' || k === 'voice' || k === 'voice1'
        || k === 'cmd' || k === 'type' || k === '_entityResolved' || k === '_srcItem') continue;
      const v = out[k];
      if (typeof v === 'string' && v.includes('&')) {
        const rep = sub(v);
        if (numKeys.has(k)) {
          const t = rep.trim();
          const n = Number(t);
          out[k] = (t !== '' && Number.isFinite(n)) ? n : rep;
        } else {
          out[k] = rep;
        }
      }
    }
    if (item.raw && typeof item.raw === 'object') {
      const raw = { ...item.raw };
      for (const [k, v] of Object.entries(raw)) {
        if (typeof v === 'string' && v.includes('&')) raw[k] = sub(v);
      }
      out.raw = raw;
    }
    return out;
  }

  exec(item) {
    item = this._resolveEntityItem(item);
    switch (item.type) {
      case 'window': this.applyWindow(item.window); break;
      case 'window_show': this._showWindow(true, item.delay ?? item.raw?.Arg7); break;
      case 'window_hide': this._showWindow(false, item.delay ?? item.raw?.Arg7); break;
      case 'uitype': {
        // AdvCGWindowLayout.ChangeStyle (0x06007C59) updates the CG window even while hidden.
        if (item.uiType !== 'AVGCg') break;
        const style = String(item.style ?? '').trim();
        this.cgStyle2 = style === 'Style2' || style === '2';
        if (this.player.windowMode === 'cg') this.player.setWindowMode('cg');
        break;
      }
      case 'chara': {
        /* pos 字段就是 Utage 的 layerName（左/中/右/前/监牢各层/监牢外各层），
         * 不再是「槽位号」。位置/层级由 UTAGE.layers 的 X/Order 决定。 */
        const layer = item.pos || '中';
        /* 延迟退场还没到点的，被重新报 Character 就取消（官方 DrawCharacter
         * 复用同一对象，不会把刚点名的人又淡走） */
        this._cancelCharaOff(item.name);
        /* 淡入参数（官方 IL，_analyze/il_fade_truth.txt）：
         * fadeTime = Arg6 缺省 0.2（0=瞬时）；delay = Arg7 缺省 0，但 OnStart 里
         * delay≈0 会强制 0.04（登场永远至少等一帧再淡入）；
         * easeType = Arg8 缺省 0 = Utage.EaseType.Linear。 */
        const fadeNum = parseFloat(item.fade);
        const delayNum = parseFloat(item.delay);
        const fadeIn = Number.isFinite(fadeNum) ? Math.max(0, fadeNum) : 0.2;
        const fadeDelay = (Number.isFinite(delayNum) && delayNum > 0) ? delayNum : 0.04;
        /* 同层第二个角色：按 UTAGE.SAME_LAYER 决定顶掉旧的还是并存 */
        if (UTAGE.SAME_LAYER === 'replace') {
          for (const [other, st] of [...this.charas]) {
            if (other === item.name) continue;
            if ((st.pos || '中') !== layer) continue;
            this._cancelCharaOff(other);
            this.charas.delete(other);
            this._dropTweenOffset(other);
            const P = globalThis.StoryPortrait;
            /* 曲线 Linear：官方换名时旧对象按同一条 fadeTime FadeOut（FadeOut_Internal
             * 的 onUpdate 调 2 参 GetCurve，恒线性）；**延迟也用命令的 delay**
             * （DrawToDefault / ChangeLayer 都把 info.Delay 透传给占位对象的 FadeOut，
             *  而 info.Delay 已在 OnStart 里由 0 顶成 0.04）。淡出交 StoryPortrait.fadeOut
             *  全程接管 —— Live2D 在共享画布上 CSS opacity 够不着模型；且本函数尾部
             *  的 paintCharas 会触发 setStage 清理循环，淡出中的槽位靠 _exiting 扛住
             *  不被当帧拆掉（旧实现手写 el 透明度后被当帧拆槽，退场生硬）。
             * **起播时机**：官方 CoStartPage 是 `command.Load() → while(!IsLoadEnd)
             *  yield` —— 新模型先加载完才执行换人；本仓 exec 同步等不了，改由
             *  StoryPortrait.swapOut 把旧人淡出挂到「新槽视觉就绪」，
             *  消除「旧人淡完、新人还在挂载」的黑口（A16009 逐句交替实测）。 */
            if (P && P.swapOut) {
              P.swapOut(other, fadeIn, fadeDelay, item.name);
            } else if (!(P && P.fadeOut && P.fadeOut(other, fadeIn, fadeDelay)) && P && P.hide) {
              P.hide(other);
            }
          }
        }
        const info = UTAGE.characters[item.name] || {};
        if (globalThis.StorySoundOnly?.prefab(info)) {
          globalThis.StorySoundOnly.select(item.name, item.expr);
        }
        /* 重复发 Character（同一角色再报一次）不该把通讯染色重置掉：
         * 官方是改材质上的 ScriptColor，不会因为重新显示而复位 —— 只有对象被销毁才清。
         * 所以这里继承已有状态位。（首次登场时 comm 本来就是 undefined/false。） */
        const prev = this.charas.get(item.name);
        /* 新对象 = localPosition 归零（官方 CharacterOff 淡完就销毁对象，再 Character
         * 是全新对象）。旧对象的补间偏移记账必须丢掉，否则新立绘会继承上一条
         * MoveTo 的位移（槽位重建后模型还留在原地那种怪相）。 */
        if (!prev) this._dropTweenOffset(item.name);
        /* **换层 = 一次 MoveToTarget**（官方 AdvGraphicGroup.DrawCharacter：
         * 目标层里没有同名对象时走 targetLayer.ChangeLayer(repositionType=2 ResetLocal)
         * → SetParent(世界坐标不变) → MoveToTarget((0,0), fadeTime)；alpha 不变）。
         * 旧实现只改 pos 再重排：立绘当帧跳到新层，7,378 次 / 1,415 本（61.5% 的剧本）
         * 全都在瞬移。这里把旧层的全局位置作为起点，按 fadeTime 线性滑到新层中心。 */
        const prevLayer = prev ? (prev.pos || '中') : '';
        const layerMoved = !!prev && prevLayer !== layer;
        this.charas.set(item.name, {
          materialObject: prev?.materialObject || prev || {},
          pos: layer,
          expr: item.expr || '',
          alpha: 1,
          dark: false,
          comm: !!(prev && prev.comm),
          /* 扫描线风味同理继承：官方 pattern 切换复用同一图像对象，效果对象（材质）
           * 不销毁；槽位若被重建也要能靠这个状态位把 .fx-scan/滤镜补回来。 */
          scanFlavor: (prev && prev.scanFlavor) || '',
          nameText: item.nameText || UTAGE.displayName(item.name),
          scale: info.Scale,
          maskHeight: info.MaskHeight,
          custom: !!item.custom,
          fade: fadeIn,
          fadeDelay,
          /* 换层期间槽位由 StoryPortrait 的移动 rAF 接管 localX/localY；这里带一份
           * 起点，避免任何一次早于 rAF 的 _applyState 把它重排到新层中心。 */
          localX: prev ? prev.localX : 0,
          localY: prev ? prev.localY : 0,
        });
        this.paintCharas();
        const P = globalThis.StoryPortrait;
        const state = this.charas.get(item.name);
        /* 官方 Character.OnSkip（IL #150058）：FadeTimer playing → FadeTimer.SkipFade，
         * 部件 Timer playing → Timer.SkipToEnd（淡入直接钉到终值 alpha=1）。
         * 页门点击/线程 Skippable 点击时调用本函数（_skipSkippablePageGates / next）。 */
        this._finishOnSkip(item, () => {
          if (this.charas.get(item.name) !== state) return;
          const slot = P && P.slots && P.slots.get(item.name);
          if (slot) P._skipFadeIn?.(slot);
        });
        if (P && layerMoved) {
          const mv = fadeIn / (this.rate || 1);
          const md = fadeDelay / (this.rate || 1);
          /* 移动不动 alpha；打断时由 StoryPortrait 先 SkipToEnd（官方同款）。 */
          P.relocate?.(item.name, layer, {
            seconds: mv,
            delay: md,
            onUpdate: (x, y) => {
              const st = this.charas.get(item.name);
              if (st) { st.localX = x; st.localY = y; }
            },
          });
        }
        if (P && item.expr) {
          const tl = String(item.expr).split('|').map((part) => {
            const [tok, at] = part.split(',');
            return {expr: (tok || 'Idle').trim(), at: Number(at) || 0};
          });
          P.setExpression(item.name, tl);
        }
        break;
      }
      case 'chara_off': {
        /* AdvCommandCharacterOff.OnStart：空名调用 FadeOutAll。 */
        const names = String(item.name || '').trim()
          ? [item.name]
          : this.charas.keys();
        this._retireCharas(item, names);
        break;
      }
      /* PlayCharAnim：把 Utage 的 stateName（NTP / mianju / BalloffContinue…）
       * 当成 Live2D 动作名交给立绘层播。 */
      case 'charanim': {
        const P = globalThis.StoryPortrait;
        if (P && P.playMotion) P.playMotion(item.name, item.state);
        break;
      }
      case 'changelayer': {
        /* IL（_analyze/il_avgplay_round/Utage_AdvCommandChangeLayer.il.txt，2026-10-25）：
         * col25=fadeTime **缺省 0.2**、col26=delay 缺省 0；OnStart 把两者传进
         * GraphicManager.ChangeLayer —— ① reposition=ResetLocal 时重置旋转/缩放后
         * MoveToTarget(targetPosition) 的**移动动画时长**（Linear）；
         * ② 换层后目标层旧默认对象按同参数 FadeOut。 */
        const fadeNum = parseFloat(item.fade);
        const fadeTime = Number.isFinite(fadeNum) ? Math.max(0, fadeNum) : 0.2;
        const pending = this._pendingChangeLayer;
        if (pending?.has(item.object)) {
          clearTimeout(pending.get(item.object));
          pending.delete(item.object);
        }
        const mode = String(item.reposition || 'KeepGlobal').toLowerCase();
        const layer = item.layer;
        if (!layer || !UTAGE.layers[layer]) break;
        if (this._isItemKeepLocal(item)) {
          // Sprite KeepLocal reparents immediately and leaves the destination default intact.
          const sprite = this._itemEl(item.object);
          if (sprite) {
            this._moveItemSpriteKeepLocal(sprite, layer);
            break;
          }
          const queued = this._pendingItems?.get(item.object);
          if (queued) {
            queued.command = { ...queued.command, keepLocalLayer: layer };
            break;
          }
        }
        const clDelay = Math.max(0, Number(item.delay) || 0) * 1000 / (this.rate || 1);
        if (clDelay > 0) {
          const map = this._pendingChangeLayer || (this._pendingChangeLayer = new Map());
          const old = map.get(item.object);
          if (old) clearTimeout(old);
          map.set(item.object, setTimeout(() => {
            map.delete(item.object);
            if (!this._dead) this.exec({ ...item, delay: 0 });
          }, clDelay));
          break;
        }
        const st = this.charas.get(item.object);
        const P = globalThis.StoryPortrait;
        if (st) {
          const oldLayer = st.pos || '中';
          if (oldLayer === layer) break;
          for (const [name, other] of [...this.charas]) {
            if (name === item.object || (other.pos || '中') !== layer) continue;
            this._cancelCharaOff(name);
            this.charas.delete(name);
            this._dropTweenOffset(name);
            if (!P?.fadeOut?.(name, fadeTime / (this.rate || 1))) P?.hide?.(name);
          }
          if (mode === 'keepglobal' || mode === '0') {
            st.localX = (st.localX || 0) + (UTAGE.layerCenterX(oldLayer) - UTAGE.layerCenterX(layer)) * UTAGE.DESIGN_W;
            st.localY = (st.localY || 0) + (Number(UTAGE.layers[oldLayer]?.Y) || 0) - (Number(UTAGE.layers[layer]?.Y) || 0);
          } else if (mode === 'resetlocal' || mode === '2') {
            st.localX = Number(item.x ?? item.raw?.Arg4) || 0;
            st.localY = Number(item.y ?? item.raw?.Arg5) || 0;
            const slot = P?.slots?.get(item.object);
            if (slot) {
              globalThis.ITween?.stopByName(item.object);
              slot.el.style.transform = '';
              /* 官方 ResetLocal 的移位不是瞬跳：MoveToTarget 按 fadeTime 线性走
               * （IL：AdvGraphicLayer.ChangeLayer case 2）。槽位定位写的是
               * left/bottom 百分比（story-portrait._place），给这两条挂 transition
               * 即可，走完摘掉，不影响后续 Tween。 */
              const mv = fadeTime / (this.rate || 1);
              /* 官方 ResetLocal → MoveToTarget：起播前对 FadeTimer 做 SkipToEnd，
               * 入场淡入直接落到 alpha=1（与 mv 无关；见 StoryPortrait._skipFadeIn） */
              P._skipFadeIn?.(slot);
              if (mv > 0) {
                slot.el.style.transition = `left ${mv}s linear, bottom ${mv}s linear`;
                P.trackLayout?.(slot, mv);
              }
            }
          }
          st.pos = layer;
          this.paintCharas();
          break;
        }
        // Backgrounds also move between layers; retain their texture and object name.
        const bg = this._bgRecByName(item.object);
        if (bg && bg.layer !== layer) {
          this._commitBgXf(bg.layer);
          this._commitBgXf(layer);
          const source = bg.layer;
          const dest = this.bgLayers.get(layer);
          if (dest && dest !== bg) {
            // Keep the outgoing destination visible for its official FadeOut.
            this._dropTweenOffset(dest.name);
            const outgoing = dest.el.cloneNode(true);
            outgoing.querySelector('[data-bg-prefab]')?.remove();
            outgoing.querySelector(':scope > .bg-bokeh-canvas')?.remove();
            outgoing.removeAttribute('id');
            outgoing.classList.add('bg-crossfade');
            dest.el.parentNode.insertBefore(outgoing, dest.el.nextSibling);
            outgoing.style.transition = 'none';
            const retiring = this._retiringBackgrounds || (this._retiringBackgrounds = new Set());
            const rec = { el: outgoing, tw: null };
            retiring.add(rec);
            this._moveShaderMaterial(dest.el, outgoing);
            this._moveBgPrefab(dest.el, outgoing);
            this._moveBgSourceOverflow(dest.el, outgoing);
            const finish = () => {
              this._resetElShader(outgoing);
              this._clearBgPrefab(outgoing);
              outgoing.remove();
              retiring.delete(rec);
            };
            if (fadeTime > 0) rec.tw = new ITween.Tween({
              targetName: '#layer-replace:' + layer, op: 'AlphaTo',
              alpha0: parseFloat(getComputedStyle(dest.el).opacity) || 0, alpha1: 0,
              time: fadeTime / (this.rate || 1), ease: 'Linear',
              apply: ({ alpha }) => { outgoing.style.opacity = String(alpha); }, oncomplete: finish,
            });
            else finish();
            if (dest.el !== this.player.refs.bg) dest.el.remove();
            else {
              dest.el.style.background = '';
              dest.el.style.opacity = '0';
              dest.el.style.transform = '';
            }
          }
          this.bgLayers.delete(source);
          const sourceEl = bg.el;
          if (bg.el === this.player.refs.bg) {
            const copy = document.createElement('div');
            copy.className = 'stage-bg bg-layer';
            copy.style.cssText = bg.el.style.cssText;
            bg.el.style.background = '';
            bg.el.style.opacity = '0';
            bg.el.style.transform = '';
            bg.el = copy;
          }
          if (layer === 'BgDefault') {
            this.player.refs.bg.style.cssText = bg.el.style.cssText;
            bg.el.remove();
            bg.el = this.player.refs.bg;
          }
          const offset = this._tweenOffset(bg.name, false);
          if (offset) offset.el = bg.el;
          bg.layer = layer;
          bg.order = this._orderOf(layer, 5);
          bg.el.dataset.bgLayer = layer;
          this.bgLayers.set(layer, bg);
          if (bg.materialObject) bg.materialObject.el = bg.el;
          if (source === 'BgDefault') this.bgName = null;
          if (layer === 'BgDefault') this.bgName = bg.name;
          this._sortBgLayers();
          this._moveShaderMaterial(sourceEl, bg.el);
          this._moveBgPrefab(sourceEl, bg.el);
          this._moveBgSourceOverflow(sourceEl, bg.el);
        }
        break;
      }
      case 'layeroff': {
        /* AdvCommandLayerOff：FindLayer 后只对该层执行 FadeOutAll。 */
        const layer = item.name;
        const names = [...this.charas]
          .filter(([, state]) => (state.pos || '中') === layer)
          .map(([name]) => name);
        this._retireCharas(item, names);
        break;
      }
      case 'layerorder': {
        /* LayerSortingOrder：改整层 z 序（剧本里 BgCG 被抬到 500 / 压到 31 等） */
        const ord = Number(item.order);
        if (Number.isFinite(ord) && item.layer) {
          this.layerOrder[item.layer] = ord;
          this._applyLayerOrder();
        }
        break;
      }
      case 'layerreset':
        // IL: ResetCanvasRectTransform, not Canvas.sortingOrder. Layer transforms
        // currently stay at their setting values; sorting overrides must survive.
        break;
      case 'bg': {
        this._fadeBackground(item);
        break;
      }
      case 'bg_off': {
        this._fadeBackground(item, true);
        break;
      }
      case 'bgcolor': {
        const el = this.player.refs.bg;
        if (el) {
          el.querySelector(':scope > .bg-source-overflow')?.remove();
          el.style.background = item.color || '#000';
          el.style.opacity = '1';
        }
        break;
      }
      case 'bgm': {
        this.player.refs.win.dataset.bgm = item.name || '';
        const A = globalThis.StoryAudio;
        if (A) A.applyEvent({
          /* Arg3=volume / Arg5=fadeOutTime / Arg6=fadeInTime（IL: AdvCommandBgm.ctor） */
          op: 'bgm_play', ref: item.name, vol: item.vol, fade: item.fade,
          fadeOut: item.fadeOut,
          target: A.resolveStageCue(this.book, item.row, 'bgm_play', item.name),
        });
        break;
      }
      case 'bgm_off': {
        delete this.player.refs.win.dataset.bgm;
        /* StopBgm（IL: col25=fadeTime, col26=delay）—— delay 全库 3487 行全写了，
         * 到点才停，不是立刻停。 */
        this._stopSound({ op: 'bgm_stop', fade: item.fade }, item.delay, 'bgm');
        break;
      }
      case 'se': {
        const A = globalThis.StoryAudio;
        if (A) A.applyEvent({
          op: 'se_play', ref: item.name, loop: item.loop, vol: item.vol, fade: item.fade,
          fadeOut: item.fadeOut,
          target: A.resolveStageCue(this.book, item.row, 'se_play', item.name),
        });
        break;
      }
      case 'se_off': {
        this._stopSound({ op: 'se_stop', ref: item.name, fade: item.fade }, item.delay, 'se:' + item.name);
        break;
      }
      /* ChangeSoundVolume（IL DoCommand rva=0x3BE268，见 story-audio.changeSoundVolume）：
       *   ① groups=[All] → 四条总线；② **label 非空 → 名字包含 label 的那条音源**；
       *   ③ label 空 → 按 groups 改总线。
       * 全库 **273/273 行 label 恒非空**（Se 189 + Bgm 84），所以实际走的全是 ②；
       * 旧实现写成 `!item.label` 才动 —— 正好把整条命令变成 no-op，一条都没生效。
       * fade(Arg6) 与 delay(Arg7) 官方都有，一并接上。 */
      case 'volume': {
        const A = globalThis.StoryAudio;
        if (!A || !A.changeSoundVolume) break;
        const vol = Number(item.vol);
        if (!Number.isFinite(vol)) break;
        this._scheduleSound(() => A.changeSoundVolume({
          groups: item.groups, label: item.label, vol, fade: Number(item.fade) || 0,
        }), item.delay, 'vol:' + item.label + ':' + vol);
        break;
      }
      /* StopVoice / StopAmbience / StopSound（IL: col25=fadeTime, col26=delay）。
       * 全库 0 条使用，但列结构与 StopSe 同构，顺手按同一套处理，省得将来真出现时
       * 又是一个静默丢弃的坑。 */
      case 'sound_off':
        this._stopSound({ op: 'voice_stop', ref: item.name, fade: item.fade }, item.delay, 'voice:' + item.name);
        break;
      case 'ambience': case 'voice': break;
      case 'tween': case 'shake': this.applyTween(item); break;
      case 'tween_off': {
        // IL：TweenOff → iTween.Stop(name)（停挂在该对象上的全部 tween，回基址）
        const delay = parseFloat(item.delay);
        if (Number.isFinite(delay) && delay > 0) {
          /* 官方 Arg7 是命令级延迟（WithDelayBase）：到点再停。全量 119 条里 40 条 >0
           * （0.4~5s）—— 旧代码立即停，比官方提前掐掉补间。 */
          const map = this._pendingTweenOff || (this._pendingTweenOff = new Map());
          const key = String(item.target || '');
          const old = map.get(key);
          if (old) clearTimeout(old);
          map.set(key, setTimeout(() => {
            map.delete(key);
            if (!this._dead) this.stopTweenNow(key);
          }, delay * 1000 / (this.rate || 1)));
          break;
        }
        this.stopTweenNow(item.target);
        break;
      }
      case 'particle': {
        const { finish, isActive } = this.applyParticle(item.name, true, item.fade, item.layer, item.delay, '',
          item.scale ?? item.raw?.Arg5, item.order ?? item.raw?.Arg4);
        this._finishOnSkip(item, finish, isActive);
        break;
      }
      case 'particle_off': {
        const { finish, isActive } = this.applyParticle(item.name, false, item.fade, item.layer,
          item.delay ?? item.raw?.Arg7, item.stopType);
        this._finishOnSkip(item, finish, isActive);
        break;
      }
      case 'particle_order': break;
      case 'effect': this.applyEffect(item); break;
      /* ImageEffect（IL：AdvCommandImageEffectBase，effect=Arg2/time=Arg6；Off=逆向）。
       * Utage 的后期 shader 资产不在 bundle 里（全量 460 shader 目录已扫，只有
       * Unlit/Utage-RenderTextureExt；Bloom 是 URP 引擎的 Hidden/Bloom）——
       * 这里按 ImageEffectType 枚举做 CSS filter 近似。当前 2224 本剧本 0 条
       * 使用（建好管线备用，工坊/未来剧本可用）。
       * FishEye/Twirl/Vortex 需要位移贴图，CSS 近似失真大，暂不映射。 */
      case 'imageeffect': this.applyImageEffect(item, false); break;
      case 'imageeffect_off': this.applyImageEffect(item, true); break;
      case 'sprite': {
        const stage = UTAGE.world();
        if (stage && /Black/i.test(item.name || '')) {
          let el = this._overlays.get('fx-black:' + item.name);
          if (!el) {
            el = document.createElement('div');
            el.className = 'fx-layer fx-black';
            el.dataset.name = item.name;
            stage.append(el);
          }
          el.dataset.layer = item.layer || '黑屏';
          el.style.zIndex = String(this._localZ(this._orderOf(el.dataset.layer, 210)));
          this._overlays.set('fx-black:' + item.name, el);
          this.particles.set(item.name, el);
          this._fadeSprite(el, item);
        } else this.applyItemSprite(item);
        break;
      }
      case 'sprite_off': {
        // IL: empty name defaults to AllSpriteLayers; resolve object before layer.
        // Capture this set so Sprites created later survive the pending fade.
        const name = item.name || 'AllSpriteLayers';
        /* 清单未就绪时挂起的 Sprite 一并作废：不能等清单到了再补画一张已关的图。 */
        const all = /^(AllSpriteLayers|AllSpriteObjects)$/.test(name);
        const sprites = [...new Set(this._overlays.values())].filter(el => el.dataset.sprite);
        const named = sprites.filter(el => el.dataset.name === name);
        const queued = this._pendingItems?.get(name);
        if (all) this._pendingItems?.clear();
        else if (queued) this._pendingItems.delete(name);
        else if (!named.length) {
          for (const [key, { command }] of this._pendingItems || []) {
            if ((command.keepLocalLayer || command.layer || '物品中') === name) this._pendingItems.delete(key);
          }
        }
        const targets = all ? sprites : named.length ? named : sprites.filter(el => el.dataset.layer === name);
        const finishes = [];
        for (const el of targets) {
          this._fadeSprite(el, item, true);
          /* 默认对象记账：被关掉的不再是层的默认对象（旧实例淡出完成只摘自己）。 */
          if (this._itemDefaults) {
            for (const [layer, dname] of [...this._itemDefaults]) {
              if (dname === el.dataset.name) this._itemDefaults.delete(layer);
            }
          }
          finishes.push(this._effectSkips.get(item)?.finish);
        }
        this._finishOnSkip(item, () => finishes.forEach(finish => finish?.()));
        break;
      }
      case 'wait': {
        const sec = parseFloat(item.sec);
        /* 官方 AdvCommandWait：time 在 Arg6，time=0 → 不等待（ParseCell 空列也回 0）。
         * 全量 1763 条只有 2 条 0，旧代码兜底 350ms 是无依据的 —— 按官方语义去掉。 */
        const ms = Number.isFinite(sec) && sec > 0 ? sec * 1000 : 0;
        this._waitMs = ms / (this.rate || 1);   // 录制倍速：等待同样被压缩
        break;
      }
      /* Param：`needSize=(3.6/3.6)` 这类赋值。值被 Tween / ZoomCamera 的 params 引用。
       * 解析失败只记录**非空**表达式（空单元格 = 无赋值，不算非法）。 */
      case 'param': {
        const r = evalParamExp(item.exp, this.vars);
        if (!r && String(item.exp || '').trim()) this._extra.set('param#' + this.cursor, item.exp);
        break;
      }
      /* ZoomCamera targets SpriteCamera, independently of the message UI.
       * Explicit zoom=0 contracts the world; zoom=1 restores normal framing. */
      case 'zoom': {
        /* 打的是 **Sprite 图层容器**（UTAGE.world() → #stage-world），不是 #stage。
         * 官方 ZoomCamera 的 Arg1 是相机名，全量 336/336 行都是 `SpriteCamera` ——
         * 那台相机渲染的是图形层（背景/立绘/粒子/物品），**不包括 UI**。
         * 旧实现直接 transform #stage，而 #avg-window（对话框）是它的直接子元素，
         * 于是推镜头时名字牌和正文被一起放大 —— 12 条带真值的镜头全部受害。 */
        const stage = UTAGE.world();
        if (!stage) break;
        /* IL 定案（2026-10-25，_analyze/il_avgplay_round/Utage_LetterBoxCamera.il.txt）：
         * orthoSize = 720/(2·pixelsToUnits)/Zoom2D —— zoom 是**除数**。
         * 显式 0 ≠ 复位：3.6/0 = ∞（正交半高无穷大 → 画面收缩成一个点），
         * 语料 272/336 行全是 `zoom=0 + center=(0,0) + 缓动/时长` 的"收镜清屏"。
         * 空 cell 才是"保持当前 zoom"（isEmptyZoom → zoomTo=zoom0），但全量 0 行空。
         * 旧代码 `<=0 → 1` 把方向整个反了：收屏演成复位。 */
        const raw = Number(item.zoom);
        const z = Number.isFinite(raw) ? (raw > 0 ? raw : 0) : 1;
        /* time：IL ctor col25 缺省 0.2，但**显式写 0 就是 0**（瞬时复位/跳切）。
         * 全量 336 行里 43 行显式 time=0，`|| 0.2` 会把它们演成 0.2s 推镜。 */
        const tNum = Number(item.time);
        /* 播放倍速：等待门 `_effectSpanMs` 已按 rate 折算，CSS 时长/延迟必须同一
         * 剧情时钟 —— 否则 2× 下门早开而镜头还在动（M11017 r140 1×=0.4+0.3s）。 */
        const dur = (Number.isFinite(tNum) ? Math.max(0, tNum) : 0.2) / (this.rate || 1);
        const delay = (Number(item.delay) || 0) / (this.rate || 1);
        /* 世界坐标原点 = 画面中心、Y 向上（与 layers 表同一套）：cx/cy 是设计像素偏移 */
        const cx = (Number(item.cx) || 0) / UTAGE.DESIGN_W;
        const cy = (Number(item.cy) || 0) / UTAGE.DESIGN_H;
        this.zoom = z; this.zoomCx = cx; this.zoomCy = cy;
        /* 官方相机模型（AdvCommandZoomCamera：相机 position→(cx,cy)、ortho→base/zoom）：
         * 内容点 (cx,cy) 最终停在**画面中心**。CSS 等价 = 以中心为原点 scale(z) 再平移
         * −cam·z（translate 的 % 是舞台自身尺寸，正好等于设计像素占比）：
         *   screen(W) = C + z·(W − cam)  ↔  transform: translate(−cam.x·z, +cam.y·z) scale(z)
         * 旧实现把 transform-origin 放在 (50−cx%, 50−cy%)：X 方向符号反了（数据实况
         * zoom 2.77 打在 +472px（右侧），origin 却落到 13% 左边），而且语义是
         * "锚点不动"，不是官方的"目标点收进中心"。24 条带真值的镜头全受益。 */
        stage.style.transformOrigin = '50% 50%';
        /* ease：IL ctor col24 缺省 `ldc.i4.0` = Utage.EaseType.**Linear**（64/336 行为空），
         * 不是 CSS 的 ease-in-out。旧代码 `EASE_CSS[item.ease] || 'ease-in-out'` 对空值
         * 给的是 ease-in-out —— 推镜的加减速曲线与官方相反。 */
        const easeCss = EASE_CSS[item.ease] || 'linear';
        stage.style.transition = `transform ${dur}s ${easeCss} ${delay}s`;
        stage.style.transform = (z === 1 && !cx && !cy) ? ''
          : `translate(calc(${(-cx * 100).toFixed(2)}% * ${z}), calc(${(cy * 100).toFixed(2)}% * ${z})) scale(${z})`;
        const transform = stage.style.transform;
        this._syncCameraBgRamps(stage);
        this._finishOnSkip(item, () => {
          stage.style.transition = 'none';
          stage.style.transform = transform;
          this._syncCameraBgRamps(stage);
        });
        break;
      }
      case 'trigger': {
        /* SetTrigger：地图/屏幕开合这类 UI 状态机（见 _applyTrigger / _execTrigger）。 */
        this._applyTrigger(item);
        break;
      }
      /* TextGroup：浮动文字标签（全量 120 条 / 7 本，2026-09-29 前是 other 被静默丢弃）。
       * IL 定案（2026-10-25，_analyze/il_avgplay_round/Utage_AdvCommandTextGroup.il.txt）：
       *   col20=组名 col21/22=组坐标 col23=scale（缺省 1） col24=**文本项列表**
       *   `text,offsetX,offsetY[,rotation];…`（text 为整数时按 AvgContentData 表 id
       *   解析 —— 100001→直播弹幕、100016→道具名；不足 3 段的项官方跳过）、
       *   col25=fadeIn（缺省 0） col26=delay col27=**层名**（缺省 物品中）。
       *   旧映射把 col24 当"未解析本地化键"、col27 当文本 —— 文本取错列、层名从未消费。
       * 渲染（AdvGraphicObjectTextGroup.Load）：组对象 localPosition/localScale，
       * 每个 TextItem 实例化 ITEM_Text.prefab（200×50、中心锚点、H=Center V=Middle、
       * 字号 24、行距 12、不换行、#EFEFEF、无阴影描边 —— docs/prefabs/avg_ui/
       * ITEM_Text.tree.json），item localPosition=(offX,offY)、Euler(0,0,rot)；
       * 淡入 = CanvasGroup alpha 随 Timer 线性（fadeIn=0 时无渐变直接可见）。
       * 元素注册进 this.particles，后续 Tween（MoveTo/ScaleTo textN）复用现有机器。 */
      case 'textgroup': {
        const st = UTAGE.world();
        if (!st) break;
        const layerName = String(item.layer || '物品中');
        let layer = st.querySelector(`.fx-layer.fx-textgroup[data-layer="${CSS.escape(layerName)}"]`);
        if (!layer) {
          layer = document.createElement('div');
          layer.className = 'fx-layer fx-textgroup';
          layer.dataset.layer = layerName;
          st.append(layer);
        }
        this._overlays.set('fx-textgroup:' + layerName, layer);
        layer.style.zIndex = String(this._localZ(this._orderOf(layerName, 200)));
        const el = document.createElement('div');
        el.className = 'tg-label';
        const x = Number(item.x) || 0, y = Number(item.y) || 0, sc = Number(item.scale) || 1;
        /* Utage 全局坐标（y 向上）→ 自舞台中心的偏移；居中走属性级 translate，
         * Tween 覆写 transform 时不丢（与 .fx-item 同一套规避）。 */
        el.style.left = `calc(50% + ${(x / UTAGE.DESIGN_W * 100).toFixed(3)}cqw)`;
        el.style.top = `calc(50% - ${(y / UTAGE.DESIGN_H * 100).toFixed(3)}cqh)`;
        const items = (item.items && item.items.length)
          ? item.items
          : [{ text: item.text || '', x: 0, y: 0, rot: 0 }];    // 旧 schema 兜底
        const boxW = 200 / UTAGE.DESIGN_W * 100, boxH = 50 / UTAGE.DESIGN_H * 100;
        const fontCqh = 24 / UTAGE.DESIGN_H * 100;
        for (const it of items) {
          if (!String(it.text || '').trim()) continue;
          const sp = document.createElement('div');
          sp.className = 'tg-item';
          /* 官方 scale 乘在组 transform 上 → 子项偏移/字号/盒尺寸整体随 scale */
          sp.style.left = `calc(50% + ${((it.x || 0) * sc / UTAGE.DESIGN_W * 100).toFixed(3)}cqw)`;
          sp.style.top = `calc(50% - ${((it.y || 0) * sc / UTAGE.DESIGN_H * 100).toFixed(3)}cqh)`;
          sp.style.width = `${(boxW * sc).toFixed(3)}cqw`;
          sp.style.height = `${(boxH * sc).toFixed(3)}cqh`;
          sp.style.fontSize = `calc(${fontCqh.toFixed(3)}cqh * ${sc})`;
          if (it.rot) sp.style.rotate = `${it.rot}deg`;
          sp.innerHTML = tgRichText(it.text);
          el.append(sp);
        }
        const fade = Math.max(0, Number(item.fade) || 0) / (this.rate || 1);
        const delayMs = Math.max(0, Number(item.delay) || 0) * 1000 / (this.rate || 1);
        if (fade > 0 || delayMs > 0) {
          el.style.opacity = '0';
          el.style.transition = `opacity ${fade}s linear ${delayMs}ms`;
          requestAnimationFrame(() => { el.style.opacity = '1'; });
        }
        layer.append(el);
        this.particles.set(item.name, el);   // Tween（MoveTo/ScaleTo textN）按名命中
        /* TextGroup 的淡入是 CanvasGroup alpha 线性（官方 Load 里挂 Timer）：
         * OnSkip = SkipToEnd → alpha=1。点击时把 CSS transition 钉到终值。 */
        this._finishOnSkip(item, () => {
          el.style.transition = 'none';
          el.style.opacity = '1';
        });
        break;
      }
      case 'textgroup_off': {
        /* IL：AdvCommandTextGroupOff ctor col25=fadeOutTime **缺省 0**（不是 0.3）。
         * fade=0 → 对象的 Skip 分支直接 ClearItems（立即清，无渐变）。 */
        const el = this.particles.get(item.name);
        this.particles.delete(item.name);
        if (el) {
          const fade = Math.max(0, Number(item.fade) || 0) / (this.rate || 1);
          const delayMs = Math.max(0, Number(item.delay) || 0) * 1000 / (this.rate || 1);
          if (fade <= 0 && delayMs <= 0) { el.remove(); break; }
          el.style.transition = `opacity ${fade}s linear ${delayMs}ms`;
          el.style.opacity = '0';
          /* OnSkip：SkipToEnd → alpha=0 并立即销毁对象。 */
          this._finishOnSkip(item, () => { el.style.transition = 'none'; el.style.opacity = '0'; el.remove(); });
          setTimeout(() => el.remove(), fade * 1000 + delayMs + 50);
        }
        break;
      }
      /* AdvBgTransition writes (1 - t) × multi for In and t × multi for Out.
       * The In core starts immediately. Out forwards delay to StartTimer.
       * TransitionArgs.GetSkippedTime scales only the duration in read-skip mode. */
      case 'rulefade': {
        this._ruleFadeSpans?.delete(item);
        const prop = String(item.targetVar || '').trim();
        const targetName = String(item.target || '').trim();
        const [target] = this._resolveShaderTargets(targetName, false);
        if (!prop || !target) break;
        const dirIn = item.in !== false;
        const dir = dirIn ? 'in' : 'out';
        const legacy = UtageStage.ruleFadeLegacy === true;
        const tRaw = parseFloat(item.time);
        const dur = Number.isFinite(tRaw) ? Math.max(0, tRaw) : 0.2;
        const delay = dirIn ? 0 : Math.max(0, Number(item.delay) || 0);
        const clear = !dirIn && (item.clear == null || item.clear === ''
          || /^(?:true|1)$/i.test(String(item.clear)));
        const multiRaw = parseFloat(item.multi);
        const multi = Number.isFinite(multiRaw) ? multiRaw : 1;
        const to = dirIn && !legacy ? 0 : multi;
        const duration = dur / this._skipSpeedDivisor();
        const rate = this.rate || 1;
        const from = legacy ? this._readMaterial(target, prop) : dirIn ? multi : 0;
        this._lastRuleFade = {
          row: item.row, target: targetName, prop, dir, requestedIn: item.in,
          from, to, multi, semantics: legacy ? 'legacy' : 'il',
          multiRole: dirIn && !legacy ? 'start' : 'terminal',
          ruleImage: item.ruleImage || '', vague: item.vague, clear: item.clear,
          time: dur, delay: item.delay, effectiveDelay: delay, at: this._now(),
        };
        if (target.el?.dataset) {
          target.el.dataset.rulefadeDir = dir;
          target.el.dataset.rulefadeFrom = String(from);
          target.el.dataset.rulefadeTo = String(to);
        }
        const tween = this._animateMaterial(target, prop, {
          from, to, fade: duration / rate, delay: delay / rate, useDefault: item.useDefault,
          onComplete: clear ? () => this._clearRuleFadeTarget(target) : undefined,
        });
        if (tween) {
          const spans = this._ruleFadeSpans || (this._ruleFadeSpans = new WeakMap());
          spans.set(item, (duration + delay) * 1000);
          const isActive = () => !tween.dead && target.isActive();
          this._finishOnSkip(item, () => { if (isActive()) tween.finish(); }, isActive);
        }
        break;
      }
      case 'setshader': this.applyShader(item); break;
      case 'setshadercolor': this.applyShaderColor(item); break;
      case 'setshaderfloat': this.applyShaderFloat(item); break;
      case 'capture': break;
      case 'anim': break;
      case 'pivot': break;
      // Jump / WaitInput are handled by the timeline loop before visual commands.
      /* AutoPlay：官方 AdvCommandAutoPlay.DoCommand（IL #105218）只做两件事 ——
       * `Config.set_ForceAutoBrPage(IsAutoPlay)` + `MessageWindowManager.OnForceAutoPlay`。
       * 它**不碰用户自己的 auto 开关**（isAutoBrPage），有效状态由两者取或
       * （AdvConfig.IsAutoBrPage = isAutoBrPage || ForceAutoBrPage）。 */
      case 'autoplay':
        this.autoPlay = !!item.on;
        this.player.applyForceAutoState?.();
        if (this._effectiveAuto()) this.player.scheduleAuto?.();
        else this.player.clearAutoTimer?.();
        break;
      case 'selection': case 'selectionclick': case 'selectionend': break;   // 已在 runUntilPause 拦下
      case 'waitinput': this._waitMs = 0; break;
      case 'endpage': break;
      case 'disableclick': break;
      case 'comment': break;
      case 'label': break;                              // 锚点行，无动作
      case 'if': case 'else': case 'elseif': case 'endif': case 'jump':
      case 'thread': case 'endthread': break;
      default: break;
    }
  }

  /** 换本必须停掉旧实例：它可能还挂着 `Wait` 的续跑定时器（见 runUntilPause 尾部），
   *  一触发就拿**上一本**的 timeline 继续往共享的 #stage-bg / StoryPortrait 上画，
   *  表现为背景/立绘被上一本串台（smoke_books 抓到 bgName 已是新本、inline 仍是旧本的图）。 */
  stop() {
    this._dead = true;
    if (globalThis._utage === this) this.player.closeAllSkipConfirm?.(false);
    if (this._pendingSelection) {
      this._pendingSelection = null;
      this.player.closeChoices?.();
    }
    if (this.autoPlay === true) {
      this.autoPlay = null;
      if (globalThis._utage === this) {
        this.player.clearAutoTimer?.();
        this.player.applyForceAutoState?.();
      }
    }
    this.cancelReadSkip();
    this._cancelPending();
    this._clearShaderMaterials();
    if (this.player.onTypingDone) this.player.onTypingDone = null;
  }

  /** 取消所有**未决**的计时/在途演出回调（换本与 EndScenario 共用一份）。
   *  官方 `AdvEngine.ClearSub` 在 EndScenario 里逐管理器 Clear；这里按同语义把
   *  Wait/页门/延迟退场/延迟粒子/延迟换层/延迟音/补间全部掐掉 —— 收尾后它们
   *  一个都不许再落地，否则就是「旧声画晚到」。 */
  _cancelPending() {
    this._stopCameraBgRampProjection();
    clearTimeout(this._windowTimer);
    this._cancelTextEnd();
    this._resumeAfterLog = false;
    /* 挂起的道具补画（清单未就绪）与延迟 SetTrigger 同理：收尾后不许再落地。 */
    if (this._pendingItems) this._pendingItems.clear();
    this._clearDeferredTweens();
    if (this._pendingTriggers) {
      for (const t of this._pendingTriggers.values()) clearTimeout(t);
      this._pendingTriggers.clear();
    }
    this._cancelBgTransitions();
    for (const record of this.bgLayers.values()) this._clearBgPrefab(record.el);
    this._cancelSpriteTransitions();
    this._clearRetiringBackgrounds();
    this._clearPageTimer('_waitTimer');
    this._allSkipPagePause = null;
    this._waitingItem = null;
    this._pageGates = [];
    /* 挂起中的粒子 delay 定时器一起掐：否则换本后到点拿旧实例的 StageFX 接着画 */
    this._clearPendingParticles();
    /* CharacterOff 的延迟退场同理：换本后旧角色不许再被淡走 */
    if (this._offTimers) this._cancelAllCharaOff();
    if (this._pendingTweenOff) {
      for (const t of this._pendingTweenOff.values()) clearTimeout(t);
      this._pendingTweenOff.clear();
    }
    /* ChangeLayer 的延迟换层 / AddEffect 的延迟起播同理：换本后不许再动新本的层 */
    if (this._pendingChangeLayer) {
      for (const t of this._pendingChangeLayer.values()) clearTimeout(t);
      this._pendingChangeLayer.clear();
    }
    if (this._pendingFxDelay) {
      for (const t of this._pendingFxDelay.values()) clearTimeout(t);
      this._pendingFxDelay.clear();
    }
    /* 延迟停止 / 延迟改音量同理：换本后不许拿旧本的命令去掐新本的音 */
    if (this._pendingSound) {
      for (const t of this._pendingSound.values()) clearTimeout(t);
      this._pendingSound.clear();
    }
    if (this._pendingSoundOff) {
      for (const t of this._pendingSoundOff.values()) clearTimeout(t);
      this._pendingSoundOff.clear();
    }
    // 掐掉所有活着的 tween（换本/重开时基址悬挂会留在 DOM 上）
    /* _tweens 是 target → Tween[]（replace=false 时同目标多条并存，见 applyTween） */
    if (this._tweens) {
      for (const list of this._tweens.values()) for (const t of list) t.kill();
      this._tweens.clear();
    }
    if (globalThis.ITween) globalThis.ITween.stopAll();
    if (this._tweenOffsets) this._tweenOffsets.clear();
  }

  /* ---------- 剧本终态：官方 AdvEngine.EndScenario / OnTapSkip 的落地 ---------- */

  /** 有效自动状态 = 用户开关 || 剧本强制（官方 AdvConfig.IsAutoBrPage #4333）。 */
  _effectiveAuto() {
    return !!(this.player && (this.player.auto === true || this.autoPlay === true));
  }

  /** 统一收尾（对外入口）。官方链路：
   *   `AdvEngineController.OnTapSkip` → if (!IsEndScenario) `AdvEngine.EndScenario()`
   *   `AdvEngine.EndScenario` → ScenarioPlayer.EndScenario（onEndScenario 事件一次）
   *     → ClearOnEnd（GraphicManager/Selection/Backlog/UiManager/Sound 清）
   *     → if (ForceAutoBrPage) 释放强制 Auto。
   *  **幂等**：已收尾的实例再调用只返回 {ended:false, alreadyEnded:true}，回调不重发。 */
  endScenario(reason = 'skip', allSkip = null) {
    if (this._scenarioEnded) return { ended: false, alreadyEnded: true, reason: this.endReason };
    this.allSkipRequested = reason === 'skipall';
    return this._finishScenario(reason, allSkip);
  }

  /** 自然结束（EndScenario 指令 / 指令流走完）与跳过共用的收尾。
   *  返回 {ended, reason, endCount?}；回调 onScenarioEnd / player.onStoryEnd 各一次。 */
  _finishScenario(reason, allSkip = null) {
    if (this._scenarioEnded) return { ended: false, alreadyEnded: true, reason: this.endReason };
    this._scenarioEnded = true;
    this.endReason = reason;
    if (globalThis._utage === this) this.player.closeAllSkipConfirm?.(false);
    /* A-G4：官方 EndScenario 会清掉 skip 态（AdvEngine.EndScenario → ClearOnEnd）；
     * 跳读到此释放 —— 节拍、player 模式位与 document.body.dataset.skipMode 一起归位。 */
    this.cancelReadSkip();
    if (this.player && typeof this.player.setSkipRead === 'function' && this.player._skipReadMode) {
      this.player.setSkipRead(false, (reason === 'skip' || reason === 'skipall') ? 'skip' : 'ended');
    }
    /* 1) 取消一切未决计时/在途回调，并停掉旧声画（官方 ClearOnEnd → StopBgm/StopSe/
     *    StopVoice）。 */
    this._dead = true;                // 迟到的解码/预载回调按死实例丢弃
    this._cancelPending();
    this._pendingInput = false;
    this._pendingSelection = null;
    try { globalThis.StoryAudio?.stopAll?.(); } catch (_) { /* 未加载 */ }
    /* 2) 选择页关掉（官方 SelectionManager.Clear）。 */
    this.player.closeChoices?.();
    /* 3) 打字机与自动播放停下；游标拉到终点（线程 Clear 后没有“当前指令”）。 */
    try { this.player.resetTyping(); } catch (_) { /* 未就绪 */ }
    try { this.player.clearAutoTimer(); } catch (_) { /* 未就绪 */ }
    this.player.playEnd = true;
    this.cursor = this.timeline.length;
    /* 4) 释放强制 Auto（官方 EndScenario 只清 ForceAutoBrPage，不碰用户开关）。 */
    this.autoPlay = null;
    this.player.applyForceAutoState?.();
    /* 5) 结束回调只发一次。先清掉引用再调用，回调里再 endScenario() 也不会重入。 */
    const cb = this.onScenarioEnd;
    this.onScenarioEnd = null;
    const payload = { reason, stageEnded: true, book: this.book || '', allSkipRequested: reason === 'skipall' };
    if (allSkip) payload.allSkip = allSkip;
    if (typeof cb === 'function') { try { cb(payload); } catch (e) { console.error('onScenarioEnd', e); } }
    /* Player 层的常驻结束回调跨本保留。 */
    try { this.player.onScenarioEnd?.(payload); } catch (e) { console.error('player.onScenarioEnd', e); }
    try { this.player.onStoryEnd?.(payload); } catch (e) { console.error('onStoryEnd', e); }
    if (reason === 'skipall') {
      // 全跳完成当前的游戏剧情入口，剩余分本由结束事件报告。
      toast('全部跳过：本剧本收尾');
    } else if (reason === 'skip') {
      toast('跳过：本剧本收尾');
    } else if (reason === 'end') {
      toast('EndScenario');
    } else {
      toast('指令流结束');
    }
    return { ended: true, reason, allSkipRequested: this.allSkipRequested };
  }

  /** 自然结束入口：真实 stage 走统一收尾（EndScenario 语义）；合成 timeline 保持
   *  旧行为（只置 playEnd + 提示），否则探针/工坊的合成时间线会被「收尾」成死实例。 */
  _terminate(reason) {
    if (this._realStage) return this._finishScenario(reason);
    this.player.playEnd = true;
    this.player.clearAutoTimer?.();
    toast(reason === 'end' ? 'EndScenario' : '指令流结束');
    return { ended: true, reason, synthetic: true };
  }

  /** 末页放行（官方 AdvPage.ShouldAutoEndPage，IL #15777 rva=0x28DE60）：
   *   auto → 恒真（由 Player 的自动翻页承担，这里只看非 auto 分支）；
   *   非 auto → `IsLastPage`（页序号 = Count-2）且尾页首命令 `GetJumpLabels` 为空。
   *
   * 页表按官方 GetPageEndCommandIndex (#108659) 重建（见 _buildPageModel）：
   *  - 有尾页的书（末条 text 之后还有 end/清场命令）：最后那条 text 页 = Count-2
   *    且尾页首命令不是 jump/selection → 放行（旧行式判断同样覆盖，此处统一到页表）。
   *  - **末条 text 就是末命令**的书（1,322 本）：Count-1 = 最后那条文本页，
   *    Count-2 = 倒数第二页 → 倒数第二页打完自动放行。旧代码注释里「与末页不卡死
   *    本意相反/无法证明」已由 IL + 全量审计定案（不再待查），按官方语义实现。
   *  - 带 Label 的分支本（A-G7）：按 `_buildPageModel` 的**段内页表**判 —— 当前句
   *    所在段里页号 == 本段 Count-2 才放行；尾页首命令是 jump/selection 时照旧不放行
   *    （A29008 段 1/3 的尾页就是 jump 回选项菜单）。跨段不串页：段页数不再用整本
   *    页数，jump 到别的 label 后查目标段的页表。
   *  - 只有页模型缺失（手工 timeline / 空书）才回退旧行式判断。 */
  _shouldAutoEndPage() {
    if (!this._realStage) return false;
    if (this._scenarioEnded) return false;
    /* auto 的翻页完全由 Player.scheduleAuto 承担（含语音/发字尾时/页门），
     * 这里只处理**非 auto 的末页放行**，否则每次打字完都会抢先放行（无阅停）。 */
    if (this._effectiveAuto()) return false;
    const tl = this.timeline;
    const cur = this.cursor - 1;                 // 当前正在显示的 text 索引
    const pm = this._pageModel;
    if (pm) {
      const rec = pm.pageOf.get(cur);
      if (!rec) return false;
      const seg = pm.segments[rec.seg];
      if (!seg || seg.pages.length < 2) return false;
      if (rec.page !== seg.pages.length - 2) return false;   // 段内 IsLastPage
      const lastPage = seg.pages[seg.pages.length - 1];
      const first = tl[lastPage[0]];
      /* 官方 GetJumpLabels：jump / selection 返回跳转标签（非空→不放行），
       * 其余命令（Text/EndScenario/EndPage/清场…）为 null → 放行。 */
      return !!first && first.type !== 'jump' && first.type !== 'selection';
    }
    /* 旧行式兜底（手工 timeline / 页模型缺失）：最后一条 text 且其后有非 jump 命令。 */
    let last = -1;
    for (let i = tl.length - 1; i >= 0; i -= 1) if (tl[i] && tl[i].type === 'text') { last = i; break; }
    if (last < 0) return false;
    if (cur !== last) return false;
    const first = tl[last + 1];
    if (!first) return false;
    const hasJump = first.type === 'jump' || first.type === 'selection';
    return !hasJump;
  }

  /** 手动补字触发 EndSendChar，Next 立即继续。自然发字仍等字尾和语音。 */
  _onTypingDone({ manual = false } = {}) {
    if (this._dead || this._scenarioEnded || !this._awaitTextEnd) return;
    this._awaitTextEnd = false;
    const shown = this.timeline[this.cursor - 1];
    if (manual && shown?.type === 'text' && this._pageCtrlOf(shown).name === 'Next') {
      this.runUntilPause();
      return;
    }
    const page = this._textPage;
    const left = (this.player && typeof this.player._fadingTailLeftMs === 'function')
      ? this.player._fadingTailLeftMs() : 0;
    if (left > 30) {
      this._setPageTimer('_textEndTimer', () => {
        if (page !== this._textPage) return;
        this._releasePageWhenVoiceDone(page);
      }, left);
      return;
    }
    this._releasePageWhenVoiceDone(page);
  }

  _cancelTextEnd() {
    this._textPage += 1;
    this._awaitTextEnd = false;
    this._clearPageTimer('_textEndTimer');
  }

  /** 官方 AdvPage.ToNextCommand（IL #15781 rva=0x28E0DC）：页结束时
   *  `SoundManager.StopVoice(0, 0)` 停掉本页语音；页内（非 IsPageEnd）只切 status，
   *  不动声音。网页旧实现只有「下一页发新声」等路径替换音源，于是
   *  「有声句 → 无声旁白」的翻页会让上一句继续响（CN_M11028 r13→r14 实测 80 ms 后
   *  仍剩 6.58 s）；全库 20,687 对 / 1,697 本符合这一相邻形态。
   *  只在**真正完成一页**（翻页推进）时调用：单击补字、页内续句、末页语音等待都保留。
   *  StoryAudio.stopVoice(0) 同时递增 _voiceSeq 并清 _pendingVoice —— 尚未完成的
   *  加载请求一并失效，不会迟一步补响。 */
  _stopVoiceAtPageEnd() {
    const shown = this.timeline[Math.max(0, this.cursor - 1)];
    const text = (shown && shown.type === 'text')
      ? shown
      : this.timeline[this._displayedTextIndex()];
    if (!text || text.type !== 'text') return false;
    if (!this._pageCtrlOf(text).isPageEnd) return false;
    const A = globalThis.StoryAudio;
    if (!A || typeof A.stopVoice !== 'function') return false;
    A.stopVoice(0);
    return true;
  }

  /** 末页放行还要等语音（官方 AdvPage.UpdateWaitInput rva=0x28D880）：
   *   `ShouldAutoEndPage` 为真后先查 `SoundManager.IsPlayingVoice`/`IsPreparingVoice`，
   *   仍在播/仍在准备就直接 return（不快进）。我们同样把「打完字尾却还有语音」的
   *   末页放行推迟到语音结束 —— 否则长语音末句会被自动翻页切掉。 */
  _releasePageWhenVoiceDone(page) {
    if (this._dead || this._scenarioEnded || page !== this._textPage) return;
    const A = globalThis.StoryAudio;
    const playing = !!(A && typeof A.isVoicePlaying === 'function' && A.isVoicePlaying());
    const preparing = !!(this.player && typeof this.player._voicePrepareLeftMs === 'function'
      && this.player._voicePrepareLeftMs() > 0);
    if (playing || preparing) {
      this._setPageTimer('_textEndTimer', () => {
        if (page !== this._textPage) return;
        this._releasePageWhenVoiceDone(page);
      }, 80);
      return;
    }
    this.runUntilPause();
  }

  /* ================= A-G4：已读跳读（CheckSkip / SkipSpeed=20） =================
   * 官方链路（_analyze/mech/AVG_PLAYBACK_MECH_SOURCES.md §8「跳过 / 已读」）：
   *  · 已读：AdvReadHistorySaveData.AddReadPage(ScenarioLabel, PageNo) 在每页
   *    AdvPage.EndPage 写入（#94354/#15762）；CheckReadPage = pageNo<=已读最大页
   *    （#94355 / AdvPage.#15717 rva=0x2B059）。
   *  · 跳过：AdvConfig.CheckSkip(#4328 rva=0xE33B) = isSkip && (IsSkipUnread ||
   *    isReadPage)；AdvPage.CheckSkip(#15768) 把 CheckReadPage 结果喂给它；
   *    AdvPage.ToSkippedTime(#15769) = time/SkipSpeed；SkipSpeed=20
   *    （AdvConfig ctor IL_0024-002A）；打字不是加速而是「点击直通」瞬间补全
   *    （IsInputSendMessage = 字段 || CheckSkip()）。
   *  · 停跳：AdvCommandSelectionEnd.DoCommand → Config.StopSkipInSelection()
   *    （#4332 rva=0xE38F，IsStopSkipInSelection 默认 true）。
   * 本仓实现：
   *  · 节拍 = 官方 SkipSpeed 的倒数（1/20 s = 50ms/页），已读页按拍越过；
   *  · 未读页/选项/视频 → 立即关模式、正常等输入（绝不越过未读内容）；
   *  · 等待类计时（WaitInput / 线程 Wait）按 SkipSpeed ÷20（ToSkippedTime 同口径）；
   *  · 模式开关/已读表在 Player（`player._skipReadMode` / `gf2-read-history`），
   *    本类只读状态、不落盘。 */

  /** 跳读是否开启（Player 上唯一的开关；无 Player/合成实例恒 false）。 */
  _readSkipActive() {
    return !!(this.player && this.player._skipReadMode === true)
      && !this._dead && !this._scenarioEnded;
  }

  /** 当前是否处于跳读，返回官方 SkipSpeed（1 = 未跳；>1 = 计时缩放倍数）。 */
  _skipSpeedDivisor() {
    if (!this._readSkipActive()) return 1;
    const s = Number(this.player && this.player._skipReadSpeed);
    return Number.isFinite(s) && s > 1 ? s : GF2_SKIP_READ.SPEED;
  }

  /** 让计时越过官方 ToSkippedTime：跳读时 ÷SkipSpeed，否则原值。 */
  _toSkippedMs(ms) {
    const div = this._skipSpeedDivisor();
    return div > 1 ? Math.max(1, ms / div) : ms;
  }

  /** 最近一条「已展示」的 text 行号（跳读开启瞬间/等输入中定位当前页用）。 */
  _displayedTextIndex() {
    const tl = this.timeline;
    const from = Math.min(this.cursor - 1, tl.length - 1);
    for (let i = from; i >= 0; i -= 1) {
      const it = tl[i];
      if (it && it.type === 'text') return i;
    }
    return -1;
  }

  /** 已读跳读一拍：本页已读 → 记一次（50ms 后继续），返回 true；
   *  未读 → 关模式并返回 false（调用方按正常页语义等输入）。 */
  _readSkipPage(item) {
    if (!item || item.type !== 'text') return false;
    const book = this.book || '';
    const row = item.row;
    if (!this.isReadRow(book, row)) {
      this._stopReadSkip('unread');
      return false;
    }
    /* 官方跳读时打字「点击直通」瞬间补全；末页放行的等打完也要一并取消。 */
    this._cancelTextEnd();
    if (this.player && this.player.typing) this.player.finishTyping();
    this._readSkipSchedule(book, row);
    return true;
  }

  _readSkipSchedule(book, row) {
    clearTimeout(this._readSkipTimer);
    this._readSkipTimer = setTimeout(() => {
      this._readSkipTimer = null;
      if (!this._readSkipActive() || this.player.logOpen) return;
      this._readSkipCountUp(book, row);
      this._readSkipAdvancing = true;
      try { this.next(); } finally { this._readSkipAdvancing = false; }
    }, GF2_SKIP_READ.PAGE_MS);
  }

  /** 已读页计数 + 可观测日志（player._readSkipCount / _readSkipLog；探针读它算节拍）。 */
  _readSkipCountUp(book, row) {
    const P = this.player;
    if (!P) return;
    P._readSkipCount = (P._readSkipCount || 0) + 1;
    if (!Array.isArray(P._readSkipLog)) P._readSkipLog = [];
    P._readSkipLog.push({
      book: book || '', row: row == null ? null : row,
      at: this._now(), cursor: this.cursor - 1, pageMs: GF2_SKIP_READ.PAGE_MS,
    });
    if (P._readSkipLog.length > 300) P._readSkipLog.splice(0, P._readSkipLog.length - 300);
  }

  /** 停跳：掐节拍 + 关 Player 的模式位（原因记 player._skipReadReason，供探针区分
   *  unread/choice/video/ended/manual/tap）。 */
  _stopReadSkip(reason) {
    clearTimeout(this._readSkipTimer);
    this._readSkipTimer = null;
    const P = this.player;
    if (P && typeof P.setSkipRead === 'function' && P._skipReadMode) {
      P.setSkipRead(false, reason || 'stopped');
    } else if (P) {
      P._readSkipReason = reason || 'stopped';
    }
  }

  /** 开启跳读后的第一拍：当前已展示页已读 → 立刻起拍；未读/选项 → 直接关掉。
   *  不在文本页（等待计时中）→ 交给续跑时 text 分支接管。 */
  beginReadSkip() {
    if (!this._readSkipActive() || this.player.allSkipOpen) return;
    if (this._pendingSelection) {
      this._stopReadSkip('choice');
      return;
    }
    if (this._waitTimer) return;                  // 计时中：到点续跑时接管
    const cur = this.timeline[this.cursor - 1];
    if (cur && cur.type === 'text') {
      this._readSkipPage(cur);                    // 已读起拍 / 未读停
      return;
    }
    if (this._pendingInput) {
      /* 等输入中（页尾 WaitInput 等）：上一句已展示 —— 已读才放行，未读停。 */
      const ti = this._displayedTextIndex();
      if (ti >= 0 && this.isReadRow(this.book, this.timeline[ti].row)) { this.next(); return; }
      this._stopReadSkip('unread');
      return;
    }
    this.runUntilPause();
  }

  /** 关跳读时只掐节拍（模式位由 Player.setSkipRead 管）。 */
  cancelReadSkip() {
    clearTimeout(this._readSkipTimer);
    this._readSkipTimer = null;
  }

  next() {
    /* 已收尾：点击不再推进（官方 IsEndScenario 后不响应）。 */
    if (this._scenarioEnded || this.player.logOpen || this.player.allSkipOpen) return;
    /* A-G4：非跳读节拍发起的推进 = 玩家/探针手动介入 —— 先停跳（官方
     * AdvUguiManager.OnInput：skip 态下点击 → ToggleSkip），避免与节拍双跑。 */
    if (this._readSkipActive() && !this._readSkipAdvancing) this._stopReadSkip('manual');
    /* 选项没选之前一律不推进：否则「下一镜 / 点击舞台」会绕过分支点，
     * 玩家永远不会看到那句选项文案。 */
    if (this._pendingSelection) return;
    if (this.player.typing) { this.player.finishTyping(); return; }
    this._pendingInput = false;
    /* 等待中的续跑定时器要掐掉：否则 wait 到点后再 runUntilPause，
     * 会和这次 next 各推进一截（双跑），打字机互相覆盖。
     * 但只有 Skippable(5/9) 能被点击跳终态；普通 Wait 计时与 Default(0)
     * 是官方明确「点击不能打断」的线程等待。 */
    if (this._waitTimer) {
      const item = this._waitingItem;
      const kind = this._waitKind(item);
      if (item && item.type === 'wait') return;
      if (kind === WAIT_DEFAULT) return;
      this._clearPageTimer('_waitTimer');
      if (kind === WAIT_SKIPPABLE || kind === WAIT_SKIPPABLE_ON_THREAD) {
        try { this._effectSkips.get(item)?.finish(); } catch (_) { /* 已销毁 */ }
      }
      this._waitingItem = null;
    }
    this._waitingItem = null;
    /* 官方 ToNextCommand：真正完成一页时停本页语音（含在途加载作废）。 */
    this._stopVoiceAtPageEnd();
    /* 页门：可跳的跳终态，不可跳的继续后台跑（官方 SkipEffectPageEnd）。 */
    this._skipSkippablePageGates();
    this.runUntilPause();
  }

  resumeFromLog() {
    if (!this._resumeAfterLog) return false;
    this._resumeAfterLog = false;
    this.runUntilPause();
    return true;
  }

  /** Selection：渲染成可点选项。文案已由 build_stages 解析（item.text）。
   *  入参是**一组** `{item, idx}`（连续 Selection 段）；传单条也兼容。 */
  showSelection(group) {
    /* A-G4：遇选择项立即停跳（官方 AdvCommandSelectionEnd.DoCommand →
     * AdvConfig.StopSkipInSelection #4332 rva=0xE38F，默认 IsStopSkipInSelection=true）。 */
    if (this._readSkipActive()) this._stopReadSkip('choice');
    const list = Array.isArray(group) ? group : [{ item: group, idx: this.cursor - 1 }];
    if (!list.length) return;
    this._pendingSelection = list[0].item;
    const options = list.map((entry, n) => {
      const it = entry.item || {};
      const label = it.text || (it.textId ? `[${it.textId}]` : `选项${n + 1}`);
      this.player.pushLog('', '◆ ' + label);
      return {
        label,
        choose: () => {
          this._pendingSelection = null;
          this.player.pushLog('', '▶ ' + label);
          this._skipSkippablePageGates();
          this._endReadPage();
          this._gotoLabel(it.label);
        },
      };
    });
    this.player.openChoices(options);
    this.player.onShot?.(list[0].idx, 'utage');
  }

  _labelIndex(ref) {
    // Combined labels also have their own destination (quiz menu returns in A29008).
    const full = String(ref || '').replace(/^\*+/, '').replace(/\s+Begin$/i, '').trim();
    if (this.labels.has(full)) return this.labels.get(full);
    for (const part of String(ref || '').split(',')) {
      const bare = part.replace(/^\*+/, '').replace(/\s+Begin$/i, '').trim();
      const index = this.labels.get(bare);
      if (index != null) return index;
    }
    return null;
  }

  /** 跳到 `**<名>` 锚点。落点优先；只有 Begin 锚点时按线性继续（落 Begin 会自锁）。 */
  _gotoLabel(ref) {
    const bare = String(ref || '').replace(/^\*+/, '').replace(/\s+Begin$/i, '').trim();
    const idx = this._labelIndex(ref);
    if (idx != null) return this._jumpTo(idx);
    if (this.labelBegin.has(bare)) {
      toast(`锚点「${bare}」只有 Begin，按线性继续`);
      return this.runUntilPause();
    }
    toast(`跳转目标缺失：${ref}`);
    return this.runUntilPause();
  }

  _jumpTo(index) {
    if (this._pendingSelection) {
      this._pendingSelection = null;
      this.player.closeChoices?.();
    }
    for (const tweens of this._tweens?.values() || []) {
      for (const tween of tweens) {
        if (tween.cfg.shake || /^(Shake|Punch)/.test(tween.cfg.op)) tween.kill();
      }
    }
    this._prunePageGates();
    this._clearPageTimer('_waitTimer');
    this._waitingItem = null;
    this._pendingInput = false;
    this._openReadPage = null;
    this.cursor = Math.max(0, Math.min(index, this.timeline.length));
    this.runUntilPause();
  }

  textRows() {
    return this.timeline.filter((t) => t.type === 'text');
  }
}

/* D5（2026-11-21 IL 定案）：RuleFade In/Out 的数值语义开关。
 *   false（默认）= IL 真值：RuleFadeIn = multi→0（multi 是起始幅度），
 *                  RuleFadeOut = 0→multi（multi 是终值）；
 *   true = 2026-10-10 旧口径：from=当前生效值 → multi（multi 恒终值），
 *          仅用于回归 A/B（证据：_analyze/audit_20261120/d05_ugui_transition.il.txt）。 */
UtageStage.ruleFadeLegacy = false;

function prettifyPath(path) {
  return String(path || '立绘').replace(/_avg$/i, '').replace(/[_-]+/g, ' ');
}
function guessHeroId(path) {
  const p = String(path || '').toLowerCase();
  if (p.includes('persicaria') || p.includes('pascal')) return 1001;
  if (p.includes('sol')) return 1003;
  if (p.includes('croque')) return 1005;
  if (p.includes('ots')) return 2001;
  if (p.includes('melanie')) return 2002;
  if (p.includes('yoxi')) return 2004;
  return 0;
}
function sceneCss(path) {
  const p = String(path || '');
  if (SOLID_BG[p]) return SOLID_BG[p];
  // 优先真实舞台图（Utage Bg 名 → assets/stage/png）
  if (p && !/^(https?:|data:)/i.test(p)) {
    const stem = String(p).replace(/\.(png|jpg|jpeg)$/i, '');
    const guess = stem.includes('/') ? stem : `assets/stage/png/${stem.split('/').pop()}`;
    return `#0b0c0e url("${guess}.png") center/cover no-repeat`;
  }
  if (!p) return 'linear-gradient(165deg, #10141a 0%, #0b0c0e 55%, #141a22 100%)';
  if (/stage|city|night|卫星/i.test(p)) return 'linear-gradient(165deg, #241838 0%, #3a2048 42%, #0e1420 100%)';
  if (/battle|cliff|war|战/i.test(p)) return 'linear-gradient(165deg, #321c1c 0%, #1c1018 50%, #0e1418 100%)';
  if (/cpt|oasis|绿洲|base/i.test(p)) return 'linear-gradient(165deg, #12303c 0%, #0c2028 50%, #142830 100%)';
  return 'linear-gradient(165deg, #1a2834 0%, #0b0c0e 60%, #162028 100%)';
}

