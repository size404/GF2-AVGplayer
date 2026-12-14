/* =========================================================
 * js/fanstage/idioms.js —— 官方定式引擎（生成 / 补全 / 检查）
 *
 * 依据：官方 2,321 本二维剧本、526,342 行的统计（docs/... 与 _research 的
 * B-官方Utage定式统计）。核心结论：
 *   94.3% 的书首命令是 ChangeMessageWindow；Character→Text 占 Text 前驱 54%；
 *   Bgm.fade 2s 占 63.9%；Character.fade 省略 98.1%；Text.fadeOutTime=0.5 占 96.7%；
 *   末行 EndScenario 56.4%；Selection 仅 6 本（选项是二创扩展，录制前要线性化）。
 *
 * 设计原则：
 *   - 显式指令（DSL）原样保留，定式只补缺口；
 *   - 每条自动补的都带 ruleId + 依据，可整批撤销（origin='auto'）；
 *   - 找不到的资源不编造：占位 + 检查提示。
 * ========================================================= */
(function (global) {
  'use strict';

  const P = global.FanParse;

  /* ============ 1. 定式规则表（页面「定式库」直接渲染） ============ */
  const RULES = [
    {
      id: 'scene.enter', cat: '场景', title: '开本先定窗口，换场走「清台 → Bg → Bgm → 环境音」',
      trigger: '新场景 / 首行', action: '首个 ChangeMessageWindow；换场 CharacterOff → Bg(2s) → Bgm(2s) → Se(loop)',
      ev: '2,321 本中 94.3% 首命令是 ChangeMessageWindow；换场模板 CharacterOff→Bg→Bgm→Se(loop)→Character', conf: '高',
    },
    {
      id: 'window.dlg', cat: '窗口', title: '对白 AVGWindow / 旁白 AVGNarrator，只在形态变化时发',
      trigger: '有说话人 / 无说话人', action: '窗口指令写在下一次显示之前（官方写法其实在上句 Text 之后）',
      ev: 'AVGWindow 27,136 / AVGNarrator 25,258（窗口 52,715 条）；Text→ChangeMessageWindow 53,864（30.3%）', conf: '高',
    },
    {
      id: 'char.enter', cat: '立绘', title: '角色开口前先 Character 上场',
      trigger: '场景内首次出现某角色', action: '按出场顺序分配 左/中/右，表情取该角色 Pattern 集',
      ev: 'Character 155,412 行；Character→Text 95,914 次（54.0%）；站位 中 42.6% / 右 28.8% / 左 28.1%', conf: '高',
    },
    {
      id: 'char.expr', cat: '立绘', title: '表情随语气切换，默认回 Idle',
      trigger: '同一角色台词情绪变化', action: '发一条 Character 就地更新表情（不重复上场）',
      ev: '表情 Idle 33.9% / Serious 12.0% / Surprised 5.9% / Smile 5.8%；演完回 Idle 是常态', conf: '中高',
    },
    {
      id: 'char.fade', cat: '立绘', title: '立绘淡入淡出用官方默认值',
      trigger: 'Character / CharacterOff', action: '省略 fade/delay/ease（官方 98.1% / 98.4% / 100%）',
      ev: 'Character.fade 省略 98.1%、ease 100% 为空；引擎默认 0.2s', conf: '高',
    },
    {
      id: 'scene.clear', cat: '场景', title: '换场先清台',
      trigger: '场景切换', action: 'CharacterOff 全体 → 下次入场重新分配站位',
      ev: 'CharacterOff 36,573 行（97.4% 的书都有）；换场模板里在 Bg 之前', conf: '高',
    },
    {
      id: 'scene.bgm', cat: '音频', title: '每个场景都要有 BGM（淡入 2s）',
      trigger: '场景内无 Bgm', action: '按场景词表补一首；fade 用官方众数 2s',
      ev: 'Bgm fade 2s 占 63.9%；117 个中文曲名；首曲常见 积极温馨 / 消极不安', conf: '高',
    },
    {
      id: 'scene.amb', cat: '音频', title: '环境音循环铺底',
      trigger: '场景内无循环 Se', action: '按场景补一条 loop 环境音；换场先停旧的',
      ev: 'Se 循环 20.5%；循环 TOP Rep_Carriage_Standby_01（552 行）', conf: '中高',
    },
    {
      id: 'action.fx', cat: '特效', title: '动作描写 → 特效 + 音效',
      trigger: '旁白出现枪声/爆炸/玻璃碎/门等动作词', action: '补 Particle 与对应 Se（先音后画）',
      ev: '官方粒子 67 组；枪声 Gun_Shoot_05 199 行；爆炸/玻璃碎裂各有固定 Se', conf: '中',
    },
    {
      id: 'text.page', cat: '文本', title: '单句台词控制在一页内',
      trigger: '台词超过约 60 字', action: '提示拆页（不自动改文本）',
      ev: '官方句均 25.6 字（对白 22.9 / 旁白 29.5）；Text.fadeOutTime=0.5 占 96.7%', conf: '中',
    },
    {
      id: 'end.marker', cat: '流程', title: '结尾必须有 EndScenario',
      trigger: '剧本没有结束指令', action: '补 End，保证录制能自然停',
      ev: '末行 EndScenario 占 56.4%；收尾模板 BgOff→BgOff→StopBgm→StopSe→Text→EndScenario', conf: '高',
    },
    {
      id: 'choice.anchor', cat: '流程', title: '选项必须落到锚点',
      trigger: 'Selection 没有锚点', action: '补 Label 或提示补锚点',
      ev: '官方 2D 语料仅 6 本出现 Selection（19 组）；录制驱动只认锚点', conf: '高',
    },
    {
      id: 'record.check', cat: '录制', title: '录制前检查回环与超长',
      trigger: '往回跳 / 单场过长', action: '标红提示；录制前必须解决',
      ev: 'recorder.js AutoDriver 无超时；>15min 转码降级到 854 宽', conf: '高',
    },
    {
      id: 'bg.local', cat: '资源', title: '背景必须能在本仓加载',
      trigger: '背景名不在 data/stage/bg_assets.json', action: '占位并提示换图',
      ev: '国服本地 597 张可加载背景（含 608 个引用 label）', conf: '高',
    },
    {
      id: 'speaker.resolve', cat: '角色', title: '说话人对照官方 472 个 label / 显示名',
      trigger: '名字未匹配', action: '按占位角色演出并在检查里提示',
      ev: 'utage_setting 472 个角色 label（468 个有 Pattern 表情集）', conf: '高',
    },
    {
      id: 'density', cat: '演出', title: '补齐用户文本缺失的演出密度',
      trigger: '对照官方每 100 行口径', action: '提示补 Wait/窗口/清台；语音与 Tween 在 P2',
      ev: '官方演出指令密度 17.8/100 行；用户样例 6.91；语音绑定 30.2%、Wait 1.08', conf: '中',
    },
  ];
  const RULE_BY_ID = new Map(RULES.map((r) => [r.id, r]));

  /* ============ 2. 场景词表（官方命名定式） ============ */
  // 顺序有意义：「黄区 · 工厂外围」应命中黄区（荒野），而不是工厂内部
  const SCENE_RULES = [
    { re: /归航|回程|返航/, bg: 'BG_None_Carriage_Centre_01', bgm: '积极温馨', amb: ['BGE_AVG_Chapter01', 'BGE_Rep_Carriage_Move_01'], tag: '车厢' },
    { re: /危机|警报|遭遇|战斗|交火|袭击/, bg: 'BG_Yellow_Factory_Day_01', bgm: '消极危险', amb: null },
    { re: /黄区|荒野|沙|废墟|废土/, bg: 'BG_Yellow_Wilderness_Day_01', bgm: '黄区人文', amb: ['BGE_AVG_Chapter05', 'BGE_Rep_Yellow_Factory_01'], tag: '黄区' },
    { re: /工厂|车间|传送带|档案|三层/, bg: 'BG_Yellow_Factory_Day_01', bgm: '消极紧张', amb: ['BGE_AVG_Chapter05', 'BGE_Rep_Yellow_Factory_01'], tag: '工厂' },
    { re: /车厢|艾莫号|指挥车|列车/, bg: 'BG_None_Carriage_Centre_01', bgm: '钨丝灯下', amb: ['BGE_AVG_Chapter01', 'BGE_Rep_Carriage_Move_01'], tag: '车厢' },
    { re: /咖啡馆|方糖|吧台/, bg: 'BG_Green_ZuccheroCafe_Bar_Day_01', bgm: '绿区方糖咖啡馆', amb: null },
    { re: /绿区|市区|街道/, bg: 'BG_Green_City_Day_01', bgm: '绿区卫星城', amb: null },
    { re: /卧室|房间|宿舍|床|室内/, bg: 'BG_Red_NemesisRoom_Day_01', bgm: '日常轻松', amb: ['BGE_AVG_Chapter10', 'BGE_Rep_InRoom_01'], tag: '室内' },
    { re: /白区|实验室|办公/, bg: 'BG_White_Office_Day_01', bgm: '白区市区', amb: null },
  ];

  /* ============ 3. 动作词 → 特效 / 音效 ============ */
  const ACTION_RULES = [
    { re: /(枪声|开枪|枪响|射击|扳机|扣下|子弹)/, se: ['BGE_AVG_Chapter01', 'BGE_Gun_Shoot_05'], fx: '枪击' },
    { re: /(爆炸|火光|硝烟|炸开|炸药)/, se: ['BGE_AVG_Chapter10', 'BGE_Explosion_04'], fx: '爆炸' },
    { re: /(玻璃碎|碎裂|碎了一地)/, se: ['BGE_AVG_Chapter13', 'BGE_GlassShatter_01'], fx: '玻璃碎裂' },
    { re: /(警报|警告声|红灯)/, se: ['BGE_AVG_Chapter14', 'BGE_Mecha_Warning_01'], fx: '警报' },
    { re: /(门|舱门|开门|关门|滑门)/, se: ['BGE_AVG_Helen', 'BGE_SlidingDoor_Open_01'], fx: '' },
    { re: /(脚步|走近|走来|跑动)/, se: ['BGE_AVG_Special_Daiyan', 'BGE_Footstep_Female_39'], fx: '' },
  ];

  /* ============ 4. 情绪 → 表情（只取该角色真有的 Pattern） ============ */
  const EMO_RULES = [
    { re: /(对不起|抱歉|算了|没事|没什么|不必)/, tokens: ['Helpless', 'Sorrow', 'Sad', 'Worried', 'Tender'] },
    { re: /(哈|笑|嘿嘿|谢了|有趣|开心)/, tokens: ['Smile', 'Happy', 'Laugh', 'Pleasant'] },
    { re: /[!！]$/, tokens: ['Serious', 'Determined', 'Angry', 'Confidence'] },
    { re: /[?？]/, tokens: ['Think', 'Surprised', 'Confused', 'Suspect'] },
    { re: /(不会吧|什么|竟然|怎么|惊)/, tokens: ['Surprised', 'Shock', 'Astonish'] },
    { re: /(痛|伤|呃|疼|撑住)/, tokens: ['Pain', 'Weak', 'Injury'] },
    { re: /(生气|混蛋|可恶|滚|该死)/, tokens: ['Angry', 'Rage', 'Furious'] },
    { re: /(睡|困)/, tokens: ['Sleep', 'Yawn', 'Idle'] },
    { re: /(……)/, tokens: ['Helpless', 'Think', 'Idle'] },
    { re: /(命令|别|快|给我|退|掩护|上|走)/, tokens: ['Serious', 'Vigilant', 'Determined'] },
  ];

  /* ============ 5. 引擎 ============ */
  class FanIdioms {
    constructor(data) {
      this.data = data;
      this._seq = 0;
    }

    /* ---------- 5.1 场景 profile ---------- */
    sceneProfile(title, firstText) {
      const titleText = String(title || '');
      for (const hay of [titleText, titleText + ' ' + String(firstText || '')]) {
        for (const r of SCENE_RULES) {
          if (r.re.test(hay)) return { bg: r.bg, bgm: r.bgm, amb: r.amb, tag: r.tag || '' };
        }
      }
      return { bg: '', bgm: '', amb: null, tag: '' };
    }

    /* ---------- 5.2 行工厂 ---------- */
    row(cmd, args, extra) {
      return Object.assign({
        id: 'r' + (++this._seq), cmd, args: args || {},
        text: '', speaker: '', label: '', narration: false, window: '',
        voice: '', origin: 'explicit', ruleId: '', sourceLine: 0, scene: 0, note: '', dark: false,
      }, extra || {});
    }
    auto(cmd, args, ruleId, extra) {
      const r = this.row(cmd, args, Object.assign({ origin: 'auto', ruleId }, extra || {}));
      return r;
    }

    /* ---------- 5.3 表情 / 动作词 ---------- */
    pickExpr(text, patterns) {
      const avail = patterns || [];
      if (!avail.length) return '';
      for (const rule of EMO_RULES) {
        if (!rule.re.test(String(text || ''))) continue;
        for (const tk of rule.tokens) if (avail.includes(tk)) return tk;
      }
      for (const tk of ['Idle', 'Serious', 'Smile']) if (avail.includes(tk)) return tk;
      return avail[0];
    }
    /** 只在确实命中情绪词时才给表情（DSL 补全用，避免每句都标「定式」）。 */
    pickExprStrict(text, patterns) {
      const avail = patterns || [];
      if (!avail.length) return '';
      for (const rule of EMO_RULES) {
        if (!rule.re.test(String(text || ''))) continue;
        for (const tk of rule.tokens) if (avail.includes(tk)) return tk;
      }
      return '';
    }
    matchAction(text) {
      for (const r of ACTION_RULES) if (r.re.test(String(text || ''))) return r;
      return null;
    }

    /* ---------- 5.4 生成：纯文本 → 指令行 ---------- */
    buildPlain(parsed, opts) {
      opts = opts || {};
      const data = this.data;
      const rows = [];
      const groups = P.groupByScene(parsed);
      let firstScene = true;

      for (const g of groups) {
        const scene = g.scene;
        const beats = g.beats;
        if (!beats.length) continue;
        const firstContent = beats.find((b) => b.kind === 'dlg' || b.kind === 'narr');
        const profile = this.sceneProfile(scene.title, firstContent ? firstContent.text : '');
        const lineOf = (b) => b.line || scene.line || 0;

        if (!firstScene) {
          rows.push(this.auto('CharacterOff', { name: '', fade: '', delay: '', ease: '' }, 'scene.clear', { scene: scene.index, sourceLine: lineOf(beats[0]) }));
        }
        firstScene = false;

        // 场景入场：窗口 → Bg → Bgm → 环境音
        let windowMode = 'AVGWindow';
        const wantWin = beats[0].kind === 'narr' ? 'AVGNarrator' : 'AVGWindow';
        rows.push(this.auto('ChangeMessageWindow', { window: wantWin }, 'scene.enter', { scene: scene.index, sourceLine: lineOf(beats[0]), note: '官方 94.3% 的书首命令是 ChangeMessageWindow' }));
        windowMode = wantWin;
        if (profile.bg) rows.push(this.auto('Bg', { name: profile.bg, layer: 'BgDefault', fade: '2' }, 'scene.enter', { scene: scene.index, sourceLine: lineOf(beats[0]), note: '场景词表 ' + (profile.tag || scene.title) }));
        if (profile.bgm) rows.push(this.auto('Bgm', { name: profile.bgm, vol: '1', fadeOut: '0', fade: '2' }, 'scene.bgm', { scene: scene.index, sourceLine: lineOf(beats[0]), note: '场景词表 ' + (profile.tag || scene.title) }));
        if (profile.amb) {
          rows.push(this.auto('Se', { name: profile.amb[0] + '/' + profile.amb[1], loop: 'TRUE', vol: '1', fade: '2', fadeOut: '0' }, 'scene.amb', { scene: scene.index, sourceLine: lineOf(beats[0]), note: '环境音 ' + profile.tag }));
        }

        const onStage = new Map();   // label -> {pos, expr}
        const setWindow = (kind) => {
          const want = kind === 'narr' ? 'AVGNarrator' : 'AVGWindow';
          if (want !== windowMode) {
            rows.push(this.auto('ChangeMessageWindow', { window: want }, 'window.dlg', { scene: scene.index }));
            windowMode = want;
          }
        };
        const posPool = ['左', '中', '右'];

        for (const b of beats) {
          if (b.kind === 'dlg') {
            const sp = data.resolveSpeaker(b.speaker);
            if (sp.sprite) {
              const cur = onStage.get(sp.label);
              const expr = this.pickExpr(b.text, sp.patterns);
              if (!cur) {
                const pos = posPool[onStage.size % posPool.length];
                rows.push(this.auto('Character', { name: sp.label, display: sp.name, expr, pos, fade: '', delay: '', ease: '' }, 'char.enter', {
                  scene: scene.index, sourceLine: b.line, note: '按出场顺序分配站位',
                }));
                onStage.set(sp.label, { pos, expr });
              } else if (expr && expr !== cur.expr) {
                rows.push(this.auto('Character', { name: sp.label, display: sp.name, expr, pos: cur.pos, fade: '', delay: '', ease: '' }, 'char.expr', {
                  scene: scene.index, sourceLine: b.line, note: '语气 → 表情',
                }));
                cur.expr = expr;
              }
            }
            setWindow('dlg');
            const r = this.row('Text', {}, {
              text: b.text, speaker: sp.known ? sp.name : b.speaker, label: sp.label,
              narration: false, line: b.line, voice: b.voice || '', window: windowMode,
              origin: 'explicit', sourceLine: b.line, scene: scene.index,
            });
            r.speakerKnown = sp.known;
            rows.push(r);
          } else if (b.kind === 'narr') {
            setWindow('narr');
            rows.push(this.row('Text', {}, {
              text: b.text, speaker: '', label: '', narration: true,
              line: b.line, window: windowMode, origin: 'explicit', sourceLine: b.line, scene: scene.index,
            }));
            const act = this.matchAction(b.text);
            if (act) {
              if (act.se) rows.push(this.auto('Se', { name: act.se[0] + '/' + act.se[1], loop: '', vol: '1', fade: '0', fadeOut: '0' }, 'action.fx', { scene: scene.index, sourceLine: b.line, note: '动作词' }));
              if (act.fx) rows.push(this.auto('Particle', { name: act.fx, layer: 'EffectLayer', delay: '0' }, 'action.fx', { scene: scene.index, sourceLine: b.line, note: '动作词' }));
            }
          }
        }
      }

      // 结尾
      if (rows.length) {
        const last = rows[rows.length - 1];
        rows.push(this.auto('End', {}, 'end.marker', { scene: last.scene, sourceLine: last.sourceLine, note: '保证录制能自然结束' }));
      }
      return rows;
    }

    /* ---------- 5.5 生成：DSL → 指令行（显式保留） ---------- */
    buildDsl(parsed) {
      const data = this.data;
      const rows = [];
      let scene = 0;
      let windowMode = '';
      for (const b of parsed.beats) {
        if (b.kind === 'scene') { scene = b.scene; continue; }
        const line = b.line || 0;
        if (b.kind === 'cmd') {
          switch (b.cmd) {
            case 'Character': {
              const sp = data.resolveSpeaker(b.args.name);
              rows.push(this.row('Character', {
                name: sp.known ? sp.label : b.args.name,
                display: sp.known ? sp.name : b.args.name,
                expr: b.args.expr || '',
                pos: b.args.pos || '中',
                fade: b.args.fade || '',
                delay: '', ease: '',
                dark: !!b.args.dark,
              }, { line, sourceLine: line, scene }));
              break;
            }
            case 'SelectionStart':
              // 官方 Selection 的文案就是各选项本身；提示语只作行注释
              rows.push(this.row('Note', { text: b.args.text || '' }, { line, sourceLine: line, scene, note: '选项组提示语（官方数据里不存）' }));
              break;
            case 'Selection':
              rows.push(this.row('Selection', { text: b.args.text || '', label: b.args.label || '' }, { line, sourceLine: line, scene }));
              break;
            case 'Label':
              rows.push(this.row('Label', { label: b.args.label || '' }, { line, sourceLine: line, scene }));
              break;
            case 'Jump':
              rows.push(this.row('Jump', { label: (b.args.label || '').replace(/^\*+/, '') }, { line, sourceLine: line, scene }));
              break;
            case 'End':
              rows.push(this.row('End', {}, { line, sourceLine: line, scene }));
              break;
            case 'ChangeMessageWindow':
              windowMode = b.args.window || 'AVGWindow';
              rows.push(this.row('ChangeMessageWindow', { window: windowMode }, { line, sourceLine: line, scene }));
              break;
            case 'Bg':
              rows.push(this.row('Bg', { name: b.args.name, layer: 'BgDefault', fade: b.args.fade != null ? String(b.args.fade) : '2', delay: '0', ease: '' }, { line, sourceLine: line, scene }));
              break;
            case 'BgOff':
              rows.push(this.row('BgOff', { name: b.args.name || '', layer: 'BgDefault', fade: b.args.fade != null ? String(b.args.fade) : '1' }, { line, sourceLine: line, scene }));
              break;
            case 'Bgm':
              rows.push(this.row('Bgm', { name: b.args.name, vol: '1', fadeOut: '0', fade: b.args.fade != null ? String(b.args.fade) : '2' }, { line, sourceLine: line, scene }));
              break;
            case 'StopBgm':
              rows.push(this.row('StopBgm', { name: '', fade: b.args.fade != null ? String(b.args.fade) : '1', delay: '0' }, { line, sourceLine: line, scene }));
              break;
            case 'Se':
              rows.push(this.row('Se', { name: b.args.name, loop: b.args.loop || '', vol: '1', fade: '0', fadeOut: '0' }, { line, sourceLine: line, scene }));
              break;
            case 'StopSe':
              rows.push(this.row('StopSe', { name: b.args.name || '', fade: b.args.fade != null ? String(b.args.fade) : '0.2', delay: '0' }, { line, sourceLine: line, scene }));
              break;
            case 'Particle':
              rows.push(this.row('Particle', { name: b.args.name, layer: 'EffectLayer', delay: '0' }, { line, sourceLine: line, scene }));
              break;
            case 'ParticleOff':
              rows.push(this.row('ParticleOff', { name: b.args.name || '', layer: 'EffectLayer', delay: '0' }, { line, sourceLine: line, scene }));
              break;
            case 'Wait':
              rows.push(this.row('Wait', { sec: String(b.args.sec != null ? b.args.sec : 1) }, { line, sourceLine: line, scene }));
              break;
            default:
              break;
          }
          continue;
        }
        // 台词/旁白
        const sp = b.kind === 'dlg' ? data.resolveSpeaker(b.speaker) : { known: true, name: '', label: '', sprite: false };
        const r = this.row('Text', {}, {
          text: b.text,
          speaker: b.kind === 'dlg' ? (sp.known ? sp.name : b.speaker) : '',
          label: b.kind === 'dlg' ? sp.label : '',
          narration: b.kind === 'narr',
          voice: b.voice || '',
          window: b.window || windowMode || 'AVGWindow',
          line: b.line,
          origin: 'explicit', sourceLine: line, scene,
        });
        r.speakerKnown = sp.known;
        rows.push(r);
      }
      return rows;
    }

    /* ---------- 5.6 定式建议（DSL 缺口的补丁） ---------- */
    suggestions(rows, scenes) {
      const data = this.data;
      const out = [];
      if (!rows.length) return out;
      const sceneList = scenes && scenes.length ? scenes : [{ index: 0, title: '开场' }];

      for (const sc of sceneList) {
        const idxs = [];
        rows.forEach((r, i) => { if (r.scene === sc.index) idxs.push(i); });
        if (!idxs.length) continue;
        const scRows = idxs.map((i) => rows[i]);
        const firstContent = scRows.find((r) => r.cmd === 'Text');
        const profile = this.sceneProfile(sc.title, firstContent ? firstContent.text : '');
        const hasBg = scRows.some((r) => r.cmd === 'Bg');
        const hasBgm = scRows.some((r) => r.cmd === 'Bgm');
        const firstTextIdx = idxs.find((i) => rows[i].cmd === 'Text');

        if (!hasBg && profile.bg) {
          out.push({
            kind: 'insert', at: idxs[0], scene: sc.index, ruleId: 'scene.enter',
            row: this.auto('Bg', { name: profile.bg, layer: 'BgDefault', fade: '2' }, 'scene.enter', { scene: sc.index }),
            title: '补场景背景：' + profile.bg,
            desc: '本场没有 Bg 指令；场景词表命中「' + sc.title + '」。',
          });
        }
        if (!hasBgm && profile.bgm) {
          out.push({
            kind: 'insert', at: firstTextIdx != null ? firstTextIdx : idxs[0], scene: sc.index, ruleId: 'scene.bgm',
            row: this.auto('Bgm', { name: profile.bgm, vol: '1', fadeOut: '0', fade: '2' }, 'scene.bgm', { scene: sc.index }),
            title: '补 BGM：' + profile.bgm,
            desc: '本场没有 Bgm；官方 Bgm.fade 众数是 2s。',
          });
        }
        if (profile.amb && !scRows.some((r) => r.cmd === 'Se' && r.args.loop === 'TRUE')) {
          out.push({
            kind: 'insert', at: firstTextIdx != null ? firstTextIdx : idxs[0], scene: sc.index, ruleId: 'scene.amb',
            row: this.auto('Se', { name: profile.amb[0] + '/' + profile.amb[1], loop: 'TRUE', vol: '1', fade: '2', fadeOut: '0' }, 'scene.amb', { scene: sc.index }),
            title: '补环境音循环：' + profile.amb[1],
            desc: '官方该场景有固定环境音循环（' + (profile.tag || '') + '）。',
          });
        }

        // 角色：台词前没有上场 / 表情缺失
        const onStage = new Set();
        for (const i of idxs) {
          const r = rows[i];
          if (r.cmd === 'Character') {
            if (r.args.name) onStage.add(r.args.name);
            if (!r.args.expr) {
              const info = data.charInfo(r.args.name);
              const nextText = rows.slice(i + 1).find((x) => x.cmd === 'Text' && x.speaker && !x.narration);
              const expr = this.pickExprStrict(nextText ? nextText.text : '', info ? info.patterns : []);
              if (expr) {
                out.push({
                  kind: 'set', at: i, key: 'expr', value: expr, scene: sc.index, ruleId: 'char.expr',
                  title: '补表情：' + ((info && info.name) || r.args.name),
                  desc: 'Character 行没有表情；按下一句语气推荐「' + expr + '」。',
                });
              }
            }
          } else if (r.cmd === 'CharacterOff') {
            if (!r.args.name) onStage.clear(); else onStage.delete(r.args.name);
          } else if (r.cmd === 'Text' && r.speaker && !r.narration) {
            const sp = data.resolveSpeaker(r.speaker);
            if (sp.sprite && !onStage.has(sp.label)) {
              const pos = ['左', '中', '右'][onStage.size % 3];
              const expr = this.pickExpr(r.text, sp.patterns);
              out.push({
                kind: 'insert', at: i, scene: sc.index, ruleId: 'char.enter',
                row: this.auto('Character', { name: sp.label, display: sp.name, expr, pos, fade: '', delay: '', ease: '' }, 'char.enter', { scene: sc.index }),
                title: '「' + sp.name + '」还没有登场',
                desc: '这句台词之前没有对应 Character；官方习惯先上场再说话。',
              });
              onStage.add(sp.label);
            }
          }
        }
      }

      if (!rows.some((r) => r.cmd === 'End')) {
        const last = rows[rows.length - 1];
        out.push({
          kind: 'insert', at: rows.length, scene: last.scene, ruleId: 'end.marker',
          row: this.auto('End', {}, 'end.marker', { scene: last.scene }),
          title: '补结束标记 EndScenario',
          desc: '录制驱动只认结束指令；没有它录制停不下来。',
        });
      }
      return out;
    }

    /** 批量采纳建议：按插入位置升序 + 累计位移，保持同位置多条建议的规则顺序。 */
    applySuggestions(rows, list) {
      const sorted = [...list].sort((a, b) => (a.at == null ? 1e9 : a.at) - (b.at == null ? 1e9 : b.at));
      let shift = 0;
      let n = 0;
      for (const sg of sorted) {
        if (sg.kind === 'insert') {
          const at = Math.max(0, Math.min(rows.length, sg.at + shift));
          const row = sg.row;
          const atRow = rows[at];
          row.scene = atRow ? atRow.scene : (rows[rows.length - 1] || {}).scene || 0;
          row.sourceLine = atRow ? atRow.sourceLine : 0;
          rows.splice(at, 0, row);
          shift += 1;
        } else if (sg.kind === 'set') {
          const at = Math.max(0, Math.min(rows.length - 1, sg.at + shift));
          rows[at].args[sg.key] = sg.value;
          rows[at].origin = 'auto';
          rows[at].ruleId = sg.ruleId;
        }
        n += 1;
      }
      return n;
    }

    /* ---------- 5.7 检查 ---------- */
    check(rows, scenes, parsed) {
      const data = this.data;
      const issues = [];
      const add = (level, group, idx, msg, detail) => issues.push({
        level, group, idx, msg, detail: detail || '',
        line: rows[idx] ? (rows[idx].sourceLine || 0) : 0,
      });
      const labels = new Map();
      rows.forEach((r, i) => { if (r.cmd === 'Label' && r.args.label) labels.set(r.args.label, i); });
      const onStage = new Map();   // label -> display
      let endedAt = -1;

      rows.forEach((r, i) => {
        const a = r.args || {};
        if (r.cmd === 'Character') {
          const info = data.charInfo(a.name);
          if (!info) add('warn', '官方口径', i, '角色 label「' + a.name + '」不在官方 472 个角色里', '会按占位立绘演出。');
          else if (a.expr && info.patterns.length && !info.patterns.includes(a.expr)) {
            add('warn', '官方口径', i, '「' + info.name + '」没有表情 ' + a.expr + '（可用 ' + info.patterns.length + ' 个）', '表情来自该角色 Pattern 列。');
          }
          if (a.name) {
            for (const [k] of onStage) {
              const cur = data.charInfo(k);
              const nxt = data.charInfo(a.name);
              if (k !== a.name && cur && nxt && cur.name === nxt.name) {
                add('warn', '官方口径', i, '同一角色的两个形态同时在场：' + k + ' / ' + a.name, '换形态忘 @下台 会叠在一起。');
              }
            }
            onStage.set(a.name, true);
          }
        } else if (r.cmd === 'CharacterOff') {
          if (!a.name) onStage.clear(); else onStage.delete(a.name);
        } else if (r.cmd === 'Text') {
          if (!String(r.text || '').trim()) add('err', '官方口径', i, '台词为空', '空 Text 会让演出停顿且不出字。');
          if (r.text && r.text.length > 60) add('warn', '官方口径', i, '长台词 ' + r.text.length + ' 字，超过一页', '官方句均 25.6 字；建议拆句。');
          if (r.speaker && !r.narration) {
            const sp = data.resolveSpeaker(r.speaker);
            if (!sp.known) add('err', '官方口径', i, '说话人「' + r.speaker + '」不在官方角色库', '按占位角色处理；若本意是旁白请写成（…）。');
          }
          if (r.voice && !/^\d+$/.test(String(r.voice))) add('warn', '官方口径', i, '语音 id 不是数字：' + r.voice, '官方语音 id 形如 8120001。');
        } else if (r.cmd === 'Bg') {
          if (!data.bgInfo(a.name)) add('warn', '资源', i, '背景「' + a.name + '」在本地资产里找不到', '会显示占位；正式背景来自 data/stage/bg_assets.json。');
        } else if (r.cmd === 'Bgm') {
          if (!data.bgmInfo(a.name)) add('warn', '资源', i, 'BGM「' + a.name + '」不在 117 首官方曲名表里', '会静音；请从素材面板选曲名。');
        } else if (r.cmd === 'Se') {
          if (!data.seInfo(a.name)) add('warn', '资源', i, '音效「' + a.name + '」不在音频目录里', '写 sheet/cue 或官方数字 id。');
        } else if (r.cmd === 'Particle') {
          if (!data.fxInfo(a.name)) add('warn', '资源', i, '特效「' + a.name + '」不在 67 组官方粒子里', '会跳过该特效。');
        } else if (r.cmd === 'Jump') {
          const targetIdx = labels.get(a.label);
          if (targetIdx == null) add('err', '流程', i, '跳转目标「' + a.label + '」没有对应锚点', '会跳空 → 录制卡死。');
          else if (targetIdx < i) add('warn', '可录制性', i, '向后跳转（' + a.label + '）', 'AutoDriver 无超时；回环会让录制无限进行。');
        } else if (r.cmd === 'Selection') {
          if (a.label && !labels.has(a.label)) add('err', '流程', i, '选项跳转「' + a.label + '」没有锚点', '录制策略会点第一项；没有锚点会原地循环。');
          if (!a.label) add('warn', '可录制性', i, '选项没有跳转锚点', '选中后只往下走；录制前建议补齐。');
        } else if (r.cmd === 'Wait') {
          const sec = Number(a.sec);
          if (Number.isFinite(sec) && sec > 5) add('warn', '可录制性', i, '等待 ' + sec + 's 偏长', '录像里会是长时间静止画面。');
        } else if (r.cmd === 'End') {
          endedAt = i;
        }
      });

      for (const sc of (scenes || [])) {
        const idxs = [];
        rows.forEach((r, i) => { if (r.scene === sc.index) idxs.push(i); });
        if (!idxs.length) continue;
        const scRows = idxs.map((i) => rows[i]);
        if (!scRows.some((r) => r.cmd === 'Bgm')) add('info', '官方口径', idxs[0], '场景「' + sc.title + '」没有 BGM', '官方换场块几乎都有 Bgm；可在定式助手一键补。');
        if (!scRows.some((r) => r.cmd === 'Bg')) add('info', '官方口径', idxs[0], '场景「' + sc.title + '」没有切背景指令', '如果沿用上一场背景可以忽略。');
      }
      if (!rows.some((r) => r.cmd === 'Text')) add('err', '官方口径', 0, '没有识别到任何台词/旁白', '检查文本里的「名字：台词」格式。');
      if (endedAt < 0) add('err', '可录制性', Math.max(0, rows.length - 1), '缺少 EndScenario 结束标记', '录制驱动只认结束指令。');
      else if (endedAt < rows.length - 3) add('warn', '可录制性', endedAt, '结束标记之后还有 ' + (rows.length - endedAt - 1) + ' 行指令', 'End 之后的指令不会执行。');
      if (parsed && parsed.warns) for (const w of parsed.warns) add('warn', '文本', 0, w.message, '第 ' + w.line + ' 行');
      if (parsed && parsed.errors) for (const e of parsed.errors) add('err', '文本', 0, e.message, '第 ' + e.line + ' 行');
      return issues;
    }

    /* ---------- 5.8 时长预估（用于录制/阅读节奏） ---------- */
    estimate(rows) {
      let sec = 0;
      for (const r of rows) {
        if (r.cmd === 'Text') sec += Math.min(6, (r.text || '').length * 0.05) + 1.1;
        else if (r.cmd === 'Wait') sec += Number(r.args.sec) || 1;
        else if (r.cmd === 'Bg' || r.cmd === 'Bgm') sec += 0.5;
        else if (r.cmd === 'Character') sec += 0.3;
        else sec += 0.18;
      }
      return sec;
    }
  }

  global.FanIdioms = FanIdioms;
  global.FanRules = { RULES, RULE_BY_ID, SCENE_RULES, ACTION_RULES, EMO_RULES };
})(typeof window !== 'undefined' ? window : globalThis);
