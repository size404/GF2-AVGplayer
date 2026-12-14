/* =========================================================
 * js/fanstage/parse.js —— 二创文本解析（纯函数，可在 Node 里单测）
 *
 * 两种输入：
 *   mode = 'dsl'    带 @指令 的剧本（GF2 原创工坊语法，20 条指令）
 *   mode = 'plain'  纯文本（【场景】/ 角色：台词 / （旁白））
 *
 * 输出统一成 beats（按源文本顺序的节拍）：
 *   {kind:'scene', title, line}
 *   {kind:'cmd',   cmd:'Bg'|'Character'|..., args:{...}, line, window}
 *   {kind:'dlg',   speaker, text, voice, line, window}
 *   {kind:'narr',  text, line, window}
 *
 * 这里只做「识别」，不做任何资源/定式决定（idioms.js 负责）。
 * 解析原则沿用 GF2-asset 的 story-script.js：
 *   1) 绝不静默吞掉写错的行 —— 认不出的指令产出一条带行号的 error；
 *   2) 容错优先：@ 可省、中英别名、参数顺序可换、多词名字；
 *   3) parse 一进一出、不读全局、不做 IO。
 * ========================================================= */
(function (global) {
  'use strict';

  /* ============ 1. 指令表（官方 Utage 命令子集） ============ */
  const COMMANDS = [
    { id: 'title', alias: ['标题', 'title'], arg: '<文本>', help: '剧本标题' },
    { id: 'author', alias: ['作者', 'author'], arg: '<署名>', help: '作者署名' },
    { id: 'bg', alias: ['背景', 'bg', '场景'], arg: '<背景名> [淡入秒]', help: '切背景' },
    { id: 'bgoff', alias: ['关背景', 'bgoff'], arg: '[淡出秒]', help: '淡出背景' },
    { id: 'char', alias: ['角色', '立绘', 'char', 'chara'], arg: '<角色名> [左|中|右] [表情]', help: '角色上场/更新' },
    { id: 'charoff', alias: ['下台', '角色off', 'charoff'], arg: '[角色名]', help: '角色下场；空=全体' },
    { id: 'bgm', alias: ['音乐', '背景音乐', 'bgm'], arg: '<曲名> [淡入秒]', help: 'BGM（循环）' },
    { id: 'bgmoff', alias: ['停音乐', 'bgmoff'], arg: '[淡出秒]', help: '停 BGM' },
    { id: 'se', alias: ['音效', 'se'], arg: '<sheet/cue 或数字id> [loop]', help: '音效' },
    { id: 'seoff', alias: ['停音效', 'seoff'], arg: '<名字> [淡出秒]', help: '停某条音效' },
    { id: 'fx', alias: ['特效', '粒子', 'fx', 'particle'], arg: '<特效名> [x%] [y%]', help: '剧情特效' },
    { id: 'fxoff', alias: ['停特效', 'fxoff', 'particleoff'], arg: '[特效名]', help: '停特效' },
    { id: 'voice', alias: ['语音', 'voice'], arg: '<语音id>', help: '给下一句台词配语音' },
    { id: 'window', alias: ['窗口', 'window'], arg: '对白|旁白|全屏|CG', help: '对话框形态' },
    { id: 'wait', alias: ['等待', 'wait'], arg: '<秒>', help: '停顿' },
    { id: 'label', alias: ['锚点', 'label'], arg: '<名字>', help: '跳转锚点' },
    { id: 'goto', alias: ['跳转', 'goto'], arg: '<锚点>', help: '跳转' },
    { id: 'choice', alias: ['选项', 'choice'], arg: '[提示语]', help: '选项组开始' },
    { id: 'opt', alias: ['选项项', 'opt'], arg: '<文本> [-> 锚点]', help: '一个选项' },
    { id: 'end', alias: ['结束', 'end'], arg: '', help: '结束' },
  ];
  const ALIAS_TO_ID = {};
  for (const c of COMMANDS) for (const a of c.alias) ALIAS_TO_ID[a.toLowerCase()] = c.id;

  const POS_TOKENS = ['左', '中', '右', '前', '左上', '右上', '左2', '右2'];
  const POS_TO_LAYER = { '左': '左', '中': '中', '右': '右', '前': '前', '左上': '左', '右上': '右', '左2': '左', '右2': '右' };
  const WINDOW_MODES = {
    '对白': 'AVGWindow', '普通': 'AVGWindow', 'avg': 'AVGWindow',
    '旁白': 'AVGNarrator', '独白': 'AVGNarrator', 'mono': 'AVGNarrator',
    '全屏': 'AVGWindowFull', '大字': 'AVGWindowFull', 'full': 'AVGWindowFull',
    'cg': 'AVGCg', 'CG': 'AVGCg',
  };
  const WINDOW_TO_MODE = { AVGWindow: '对白', AVGNarrator: '旁白', AVGWindowFull: '全屏', AVGCg: 'CG' };

  /* 表情中文别名（与工坊运行期同一份；页面唯一源，CLI 也读 data/fanstage/expr_alias.json） */
  const EXPR_ALIAS = {
    '微笑': 'Smile', '笑': 'Smile', '严肃': 'Serious', '生气': 'Angry', '愤怒': 'Angry',
    '惊讶': 'Surprised', '吃惊': 'Surprised', '思考': 'Think', '想': 'Think',
    '哭': 'Cry', '哭泣': 'Cry', '无奈': 'Helpless', '害羞': 'Shy', '温柔': 'Tender',
    '警觉': 'Vigilant', '痛苦': 'Pain', '担忧': 'Worry', '不安': 'Uneasy',
    '得意': 'Smirk', '嘲讽': 'Ridicule', '平静': 'Idle', '默认': 'Idle',
    '疲惫': 'Exhausted', '害怕': 'Scared', '醉酒': 'Drunk', '犹豫': 'Tentative',
    '开心': 'Happy', '难过': 'Sad', '坚定': 'Determined', '庄重': 'Solemn',
  };
  function exprToken(raw) {
    const s = String(raw || '').trim();
    if (!s) return '';
    return EXPR_ALIAS[s] || s;
  }

  /* ============ 2. 行识别常量 ============ */
  const NARR_WORDS = new Set(['旁白', '旁白者', '画外音', '叙述']);
  const DIALOGUE_RE = /^([^\s:：]{1,12})\s*[:：]\s*(.*)$/;
  const SCENE_HEAD_RE = /^#+\s*(?:=+\s*)?([一二三四五六七八九十\d]+)\s*[·・]\s*(.+)$/;
  const SCENE_BRACKET_RE = /^【(.+)】$/;
  const COMMENT_RE = /^(#|\/\/)/;

  function stripBracket(s) {
    return String(s).replace(/^[（(]\s*/, '').replace(/\s*[）)]$/, '');
  }
  function nameAndNum(tokens, dflt) {
    const arr = tokens.slice();
    let num = dflt;
    if (arr.length > 1 && /^\d+(\.\d+)?$/.test(arr[arr.length - 1])) num = parseFloat(arr.pop());
    return { name: arr.join(' ').trim(), num };
  }

  /* ============ 3. 解析主函数 ============ */
  /**
   * @param {string} text 源文本
   * @param {'dsl'|'plain'} mode
   * @returns {{mode, meta, scenes, beats, lines, errors, warns}}
   *  - scenes: [{index, title, line}]
   *  - lines:  [{n, kind:'scene'|'cmd'|'dlg'|'narr'|'comment'|'meta'|'blank', text, speaker, cmdName}]
   *  - errors/warns: [{line, message}]
   */
  function parse(text, mode) {
    const src = String(text == null ? '' : text).replace(/\r\n?/g, '\n');
    const srcLines = src.split('\n');
    const lines = [];
    const beats = [];
    const scenes = [];
    const errors = [];
    const warns = [];
    const meta = { title: '', author: '' };
    let windowMode = 'AVGWindow';
    let pendingVoice = '';
    let sceneIndex = -1;

    function pushScene(title, line) {
      scenes.push({ index: scenes.length, title, line });
      sceneIndex = scenes.length - 1;
      beats.push({ kind: 'scene', title, line, scene: sceneIndex });
    }
    // 没有场景标题时也有一个默认场景（第一句内容时创建）
    function ensureScene(line) {
      if (sceneIndex < 0) pushScene('开场', line);
    }

    for (let i = 0; i < srcLines.length; i++) {
      const n = i + 1;
      const raw = srcLines[i];
      const t = raw.trim();
      if (!t) { lines.push({ n, kind: 'blank', text: '' }); continue; }

      const head = SCENE_HEAD_RE.exec(t) || SCENE_BRACKET_RE.exec(t);
      if (head) {
        const title = head[2]
          ? (String(head[1]).trim() + ' · ' + String(head[2]).trim())
          : String(head[1]).trim();
        pushScene(title.replace(/\s+/g, ' '), n);
        lines.push({ n, kind: 'scene', text: title });
        continue;
      }
      if (COMMENT_RE.test(t)) { lines.push({ n, kind: 'comment', text: t }); continue; }
      if (mode !== 'dsl' && t.startsWith('@')) {
        // 纯文本模式下 @指令 会被当成旁白念出来 —— 明确报错而不是静默走样
        lines.push({ n, kind: 'cmd', text: t });
        errors.push({ line: n, message: '纯文本模式不解析 @ 指令；请切到「带指令的剧本（DSL）」或删掉这一行' });
        continue;
      }

      /* ---- DSL 指令 ---- */
      if (mode === 'dsl' && t.startsWith('@')) {
        const m = /^@(\S+)\s*(.*)$/.exec(t);
        const id = ALIAS_TO_ID[String(m[1]).toLowerCase()];
        const rest = m[2] || '';
        lines.push({ n, kind: 'cmd', text: t, cmdName: m[1] });
        if (!id) { errors.push({ line: n, message: `认不出的指令「@${m[1]}」` }); continue; }

        if (id === 'title' || id === 'author') {
          meta[id] = rest.trim();
          lines[lines.length - 1].kind = 'meta';
          continue;
        }
        if (id === 'voice') {
          pendingVoice = rest.trim();
          continue;
        }
        if (id === 'window') {
          const w = WINDOW_MODES[rest.trim()];
          if (!w) { errors.push({ line: n, message: `@窗口 的形态「${rest.trim()}」不认识（对白/旁白/全屏/CG）` }); continue; }
          windowMode = w;
          beats.push({ kind: 'cmd', cmd: 'ChangeMessageWindow', args: { window: w }, line: n, scene: sceneIndex });
          continue;
        }
        if (id === 'char') {
          const toks = rest.split(/\s+/).filter(Boolean);
          if (!toks.length) { errors.push({ line: n, message: '@角色 缺少角色名' }); continue; }
          const label = toks[0];
          let pos = '';
          let expr = '';
          const named = {};
          for (const tk of toks.slice(1)) {
            const kv = /^([a-zA-Z]+)=(.+)$/.exec(tk);
            if (kv) { named[kv[1].toLowerCase()] = kv[2]; continue; }
            if (!pos && POS_TOKENS.includes(tk)) { pos = tk; continue; }
            if (!expr) { expr = tk; continue; }
          }
          beats.push({
            kind: 'cmd', cmd: 'Character',
            args: {
              name: label,
              expr: expr ? exprToken(expr) : '',
              pos: named.pos ? (POS_TO_LAYER[named.pos] || named.pos) : (pos ? POS_TO_LAYER[pos] || pos : '中'),
              fade: named.fade != null ? String(named.fade) : '',
              dark: named.dark === '1' || named.dark === 'true',
            },
            line: n, scene: sceneIndex,
          });
          continue;
        }
        if (id === 'bg') {
          const { name, num } = nameAndNum(rest.split(/\s+/).filter(Boolean), 2);
          if (!name) { errors.push({ line: n, message: '@背景 缺少背景名' }); continue; }
          beats.push({ kind: 'cmd', cmd: 'Bg', args: { name, layer: 'BgDefault', fade: String(num) }, line: n, scene: sceneIndex });
          continue;
        }
        if (id === 'bgoff') {
          const sec = parseFloat(rest) || 1;
          beats.push({ kind: 'cmd', cmd: 'BgOff', args: { name: '', layer: 'BgDefault', fade: String(sec) }, line: n, scene: sceneIndex });
          continue;
        }
        if (id === 'bgm') {
          const { name, num } = nameAndNum(rest.split(/\s+/).filter(Boolean), 2);
          if (!name) { errors.push({ line: n, message: '@音乐 缺少曲名' }); continue; }
          beats.push({ kind: 'cmd', cmd: 'Bgm', args: { name, vol: '1', fade: String(num), fadeOut: '0' }, line: n, scene: sceneIndex });
          continue;
        }
        if (id === 'bgmoff') {
          const sec = parseFloat(rest) || 1;
          beats.push({ kind: 'cmd', cmd: 'StopBgm', args: { name: '', fade: String(sec) }, line: n, scene: sceneIndex });
          continue;
        }
        if (id === 'se') {
          const toks = rest.split(/\s+/).filter(Boolean);
          const loop = toks.slice(1).some((x) => /^(loop|循环)$/i.test(x));
          beats.push({
            kind: 'cmd', cmd: 'Se',
            args: { name: toks[0] || '', loop: loop ? 'TRUE' : '', vol: '1', fade: '0', fadeOut: '0' },
            line: n, scene: sceneIndex,
          });
          continue;
        }
        if (id === 'seoff') {
          const toks = rest.split(/\s+/).filter(Boolean);
          const sec = /^\d+(\.\d+)?$/.test(toks[toks.length - 1] || '') && toks.length > 1 ? parseFloat(toks.pop()) : 0.2;
          beats.push({ kind: 'cmd', cmd: 'StopSe', args: { name: toks.join(' '), fade: String(sec) }, line: n, scene: sceneIndex });
          continue;
        }
        if (id === 'fx') {
          const toks = rest.split(/\s+/).filter(Boolean);
          beats.push({ kind: 'cmd', cmd: 'Particle', args: { name: toks[0] || '', layer: 'EffectLayer', delay: '0' }, line: n, scene: sceneIndex });
          continue;
        }
        if (id === 'fxoff') {
          beats.push({ kind: 'cmd', cmd: 'ParticleOff', args: { name: rest.trim(), layer: 'EffectLayer', delay: '0' }, line: n, scene: sceneIndex });
          continue;
        }
        if (id === 'wait') {
          const sec = parseFloat(rest);
          beats.push({ kind: 'cmd', cmd: 'Wait', args: { sec: String(Number.isFinite(sec) ? sec : 1) }, line: n, scene: sceneIndex });
          continue;
        }
        if (id === 'label') {
          beats.push({ kind: 'cmd', cmd: 'Label', args: { label: rest.trim().replace(/^\*+/, '') }, line: n, scene: sceneIndex });
          continue;
        }
        if (id === 'goto') {
          beats.push({ kind: 'cmd', cmd: 'Jump', args: { label: rest.trim() }, line: n, scene: sceneIndex });
          continue;
        }
        if (id === 'choice') {
          beats.push({ kind: 'cmd', cmd: 'SelectionStart', args: { text: rest.trim() }, line: n, scene: sceneIndex });
          continue;
        }
        if (id === 'opt') {
          const m2 = /\s*->\s*(\S+)\s*$/.exec(rest);
          beats.push({
            kind: 'cmd', cmd: 'Selection',
            args: { text: m2 ? rest.slice(0, m2.index).trim() : rest.trim(), label: m2 ? m2[1] : '' },
            line: n, scene: sceneIndex,
          });
          continue;
        }
        if (id === 'end') {
          beats.push({ kind: 'cmd', cmd: 'End', args: {}, line: n, scene: sceneIndex });
          continue;
        }
        continue;
      }

      /* ---- 对白 / 旁白 ---- */
      ensureScene(n);
      const dm = DIALOGUE_RE.exec(t);
      if (dm && !NARR_WORDS.has(dm[1]) && dm[2].trim()) {        const speaker = dm[1].trim();
        const body = dm[2].trim();
        lines.push({ n, kind: 'dlg', text: body, speaker });
        const beat = { kind: 'dlg', speaker, text: body, line: n, scene: sceneIndex, window: windowMode };
        if (pendingVoice) { beat.voice = pendingVoice; pendingVoice = ''; }
        beats.push(beat);
        continue;
      }
      const body = NARR_WORDS.has(dm && dm[1]) ? dm[2].trim() : stripBracket(t);
      if (!body) { lines.push({ n, kind: 'narr', text: '' }); continue; }
      if (!dm && /[:：]/.test(t)) warns.push({ line: n, message: '这行像台词，但没识别到说话人（名字需 ≤12 字且不含空格）：' + t.slice(0, 16) });
      lines.push({ n, kind: 'narr', text: body });
      beats.push({ kind: 'narr', text: body, line: n, scene: sceneIndex, window: windowMode });
    }

    if (pendingVoice) warns.push({ line: srcLines.length, message: '@语音 后面没有跟台词，语音不会被念' });

    // 没有任何场景标题的纯文本：给一个默认场景
    if (!scenes.length) {
      scenes.push({ index: 0, title: '开场', line: 1 });
      for (const b of beats) if (b.scene == null) b.scene = 0;
    }
    // 没有节拍时补「开场」场景
    for (const b of beats) if (b.scene == null) b.scene = 0;

    return { mode, meta, scenes, beats, lines, errors, warns };
  }

  /* ============ 4. 辅助：把节拍折成「场景 → 内容节拍」 ============ */
  function groupByScene(parsed) {
    const groups = parsed.scenes.map((s) => ({ scene: s, beats: [] }));
    for (const b of parsed.beats) {
      if (b.kind === 'scene') continue;
      const g = groups[b.scene] || groups[0];
      if (g) g.beats.push(b);
    }
    return groups;
  }

  const api = {
    parse, groupByScene,
    COMMANDS, ALIAS_TO_ID, POS_TOKENS, POS_TO_LAYER, WINDOW_MODES, WINDOW_TO_MODE, EXPR_ALIAS, exprToken,
    NARR_WORDS,
  };
  global.FanParse = api;
})(typeof window !== 'undefined' ? window : globalThis);
