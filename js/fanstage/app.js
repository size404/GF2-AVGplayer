/* =========================================================
 * js/fanstage/app.js —— GF2 FANSTAGE 页面逻辑
 *
 * 三份数据各管一段：
 *   我的文本（唯一源） → FanParse 识别 → FanIdioms 按官方定式生成指令行
 *   指令行（Utage 骨架） → FanExport 出官方 stage.json / 项目 / DSL
 *   舞台（官方 Player + UtageStage） ← 指令行即时装载，点行预览、点播放连续演
 * ========================================================= */
(function () {
  'use strict';

  const $ = (id) => document.getElementById(id);
  const $$ = (sel, root) => [...(root || document).querySelectorAll(sel)];
  const clamp = (n, a, b) => Math.max(a, Math.min(b, n));
  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const num = (v, d) => { const n = Number(v); return Number.isFinite(n) ? n : d; };
  const fmtClock = (sec) => {
    sec = Math.max(0, Math.round(sec));
    const m = Math.floor(sec / 60); const s = sec % 60;
    return String(m).padStart(2, '0') + ':' + String(s).padStart(2, '0');
  };
  const fmtSec = (s) => (Math.round(Number(s) * 10) / 10) + 's';
  const say = (msg) => { try { if (typeof globalThis.toast === 'function') return globalThis.toast(msg); } catch (_) {} console.log('[fanstage]', msg); };
  const LS_KEY = 'gf2-fanstage-project-v1';

  const WINDOW_LABEL = { AVGWindow: '对白 AVGWindow', AVGNarrator: '旁白 AVGNarrator', AVGWindowFull: '全屏 AVGWindowFull', AVGCg: 'CG AVGCg' };
  const WINDOW_BRIEF = { AVGWindow: 'AVGWindow', AVGNarrator: 'AVGNarrator', AVGWindowFull: 'AVGWindowFull', AVGCg: 'AVGCg' };

  /* 语义列：命令 → 分类色 / 中文名 */
  const CMDS = {
    ChangeMessageWindow: { name: '窗口', color: '#6fc7cf', cat: '演出' },
    Bg: { name: '背景', color: '#d8ab4a', cat: '画面' },
    BgOff: { name: '关背景', color: '#d8ab4a', cat: '画面' },
    Character: { name: '角色上场', color: '#8f7ad6', cat: '画面' },
    CharacterOff: { name: '角色下场', color: '#8f7ad6', cat: '画面' },
    Bgm: { name: '音乐', color: '#6fa86f', cat: '音频' },
    StopBgm: { name: '停音乐', color: '#6fa86f', cat: '音频' },
    Se: { name: '音效', color: '#6fa86f', cat: '音频' },
    StopSe: { name: '停音效', color: '#6fa86f', cat: '音频' },
    Particle: { name: '特效', color: '#c97b9b', cat: '画面' },
    ParticleOff: { name: '停特效', color: '#c97b9b', cat: '画面' },
    Wait: { name: '等待', color: '#8a8c96', cat: '节奏' },
    Text: { name: '台词', color: '#e0d6b8', cat: '文本' },
    Selection: { name: '选项', color: '#d8ab4a', cat: '分支' },
    Label: { name: '锚点', color: '#cfc6aa', cat: '流程' },
    Jump: { name: '跳转', color: '#cfc6aa', cat: '流程' },
    End: { name: '结束', color: '#c04a4a', cat: '流程' },
    Note: { name: '提示', color: '#4f7f82', cat: '内部' },
  };

  const state = {
    title: '未命名', source: '', mode: 'dsl', parsed: null,
    rows: [], scenes: [], meta: { author: '二创' },
    sel: 0, previewRow: 0, playing: false, auto: true, rate: 1,
    follow: true, wide: false, viewArgs: false,
    filter: '', onlyIssues: false, gridCollapsed: false,
    srcTab: 'text', rightTab: 'assist',
    issues: [], suggestions: [], issueIdx: new Set(),
    assets: { cat: 'bg', q: '', limit: 40, voiceLabel: '' },
    dirty: false, recording: false, rec: { scope: 'all', pace: 170, choice: 'first', intro: 'none' },
    imp: null, seq: 0,
  };

  let data = null;
  let idioms = null;
  let stage = null;
  let previewTimer = null;
  let assetDatalistsBuilt = false;
  /* 语音页签：角色默认语气词索引（懒加载，data/fanstage/character_interjections.json） */
  let voiceBank = null;
  let voiceBankPromise = null;
  let voiceBankError = '';

  /* ================= 基础模型 ================= */
  function nextId() { return 'r' + (++state.seq); }

  function normalizeRow(r) {
    return {
      id: r.id || nextId(), cmd: r.cmd || 'Text',
      args: r.args || {}, text: r.text || '', speaker: r.speaker || '', label: r.label || '',
      narration: !!r.narration, window: r.window || '', voice: r.voice || '',
      origin: r.origin || 'explicit', ruleId: r.ruleId || '', sourceLine: r.sourceLine || r.line || 0,
      scene: r.scene || 0, note: r.note || '', speakerKnown: r.speakerKnown,
    };
  }

  function firstTextRow(rows, from) {
    for (let i = Math.max(0, from || 0); i < rows.length; i++) if (rows[i].cmd === 'Text') return i;
    return Math.max(0, Math.min((from || 0), rows.length - 1));
  }
  function lastTextRow(rows) {
    for (let i = rows.length - 1; i >= 0; i--) if (rows[i].cmd === 'Text') return i;
    return Math.max(0, rows.length - 1);
  }

  function sceneOfRow(i) {
    const r = state.rows[i];
    if (!r) return null;
    return state.scenes.find((s) => s.index === r.scene) || state.scenes[0] || null;
  }

  /** 语义前缀状态：给 HUD / 窗口 chip 用（不依赖 Utage 内部字段）。 */
  function modelStateAt(idx) {
    const st = { bg: '', bgm: '', chars: new Map(), seLoops: new Set(), fx: new Set(), window: 'AVGWindow', lastText: null };
    for (let i = 0; i <= idx && i < state.rows.length; i++) {
      const r = state.rows[i]; const a = r.args || {};
      switch (r.cmd) {
        case 'ChangeMessageWindow': st.window = a.window || 'AVGWindow'; break;
        case 'Bg': st.bg = a.name || ''; break;
        case 'BgOff': st.bg = ''; break;
        case 'Character': if (a.name) st.chars.set(a.name, { pos: a.pos || '中', expr: a.expr || '' }); break;
        case 'CharacterOff':
          if (a.name) st.chars.delete(a.name); else st.chars.clear();
          break;
        case 'Bgm': st.bgm = a.name || ''; break;
        case 'StopBgm': st.bgm = ''; break;
        case 'Se': if (a.name && a.loop === 'TRUE') st.seLoops.add(a.name); break;
        case 'StopSe': if (a.name) st.seLoops.delete(a.name); break;
        case 'Particle': if (a.name) st.fx.add(a.name); break;
        case 'ParticleOff': if (a.name) st.fx.delete(a.name); else st.fx.clear(); break;
        case 'Text': st.lastText = r; break;
        default: break;
      }
    }
    return st;
  }

  function recount() {
    state.scenes = state.scenes.map((s) => {
      const first = state.rows.find((r) => r.scene === s.index && r.cmd === 'Text');
      return Object.assign({}, s, { profile: idioms.sceneProfile(s.title, first ? first.text : '') });
    });
  }

  function recompute() {
    recount();
    state.issues = idioms.check(state.rows, state.scenes, state.parsed);
    state.issueIdx = new Set(state.issues.filter((x) => x.level === 'err').map((x) => x.idx));
    state.suggestions = idioms.suggestions(state.rows, state.scenes);
  }

  /* ================= 渲染：顶栏 / 状态 ================= */
  function renderMeta() {
    $('titleInput').value = state.title;
    $('metaScenes').textContent = state.scenes.length;
    $('metaRows').textContent = state.rows.length;
    const est = idioms.estimate(state.rows);
    $('metaDur').textContent = fmtClock(est);
    $('tpEst').textContent = '预估 ' + fmtClock(est);
    const auto = state.rows.filter((r) => r.origin === 'auto').length;
    $('metaAuto').textContent = '定式 ' + auto;
    $('gridSchema').textContent = 'schema 3 · ' + state.rows.length + ' 行';
    const errs = state.issues.filter((x) => x.level === 'err').length;
    const warns = state.issues.filter((x) => x.level === 'warn').length;
    $('checkBadge').textContent = errs + warns;
    $('checkBadge').className = 'fs-chip ' + (errs ? 'red' : warns ? 'amber' : 'teal');
    $('checkTabN').textContent = errs + warns;
    $('winChip').textContent = WINDOW_BRIEF[(modelStateAt(state.sel).window || 'AVGWindow')] || 'AVGWindow';
    $('stLeft').textContent = state.rows.length
      ? `${state.scenes.length} 场 · ${state.rows.length} 行 · ${state.rows.filter((r) => r.cmd === 'Text').length} 句 · 选择「${state.mode === 'dsl' ? 'DSL' : '纯文本'}」`
      : '还没有文本：点「导入文本」开始';
    $('srcFoot').innerHTML = state.rows.length
      ? `<span class="fs-chip ${state.mode === 'dsl' ? 'amber' : 'teal'}">${state.mode === 'dsl' ? 'DSL 输入' : '纯文本输入'}</span>` +
        `<span style="color:#4a4d58">${state.parsed ? state.parsed.lines.length : 0} 行文本 → 锚定 ${state.rows.length} 条指令</span>`
      : '<span style="color:#4a4d58">等待导入文本</span>';
    $('stEngine').textContent = stage && stage.ready ? '● 官方舞台已就绪' : '○ 舞台加载中…';
    $('stEngine').className = stage && stage.ready ? 'ok' : '';
  }

  /* ================= 渲染：我的文本 ================= */
  function renderSource() {
    const body = $('srcText');
    if (!state.parsed || !state.parsed.lines.length) {
      body.innerHTML = '<div class="empty" style="padding:20px">还没有文本。<br>点顶栏「导入文本」把要演的内容贴进来。</div>';
      return;
    }
    const curLine = state.rows[state.sel] ? state.rows[state.sel].sourceLine : -1;
    body.innerHTML = state.parsed.lines.map((ln) => {
      const cls = ['ln', ln.kind];
      if (ln.n === curLine) cls.push('cur');
      if (ln.kind === 'meta') cls.push('meta');
      const lineNo = String(ln.n).padStart(3, ' ');
      if (ln.kind === 'scene') {
        return `<div class="${cls.join(' ')}" data-line="${ln.n}"><span class="no">${lineNo}</span><span class="scn">【${esc(ln.text)}】</span></div>`;
      }
      if (ln.kind === 'cmd' || ln.kind === 'meta') {
        return `<div class="${cls.join(' ')}" data-line="${ln.n}"><span class="no">${lineNo}</span><span class="cmd">${esc(ln.text)}</span></div>`;
      }
      if (ln.kind === 'comment') {
        return `<div class="ln comment" data-line="${ln.n}"><span class="no">${lineNo}</span><span class="cm">${esc(ln.text)}</span></div>`;
      }
      if (ln.kind === 'dlg') {
        return `<div class="${cls.join(' ')}" data-line="${ln.n}"><span class="no">${lineNo}</span><span class="spk">${esc(ln.speaker)}</span><span class="cls">：</span><span class="txt">${esc(ln.text)}</span></div>`;
      }
      if (ln.kind === 'narr') {
        return `<div class="${cls.join(' ')}" data-line="${ln.n}"><span class="no">${lineNo}</span><span class="narr">（${esc(ln.text)}）</span></div>`;
      }
      return '';
    }).join('');
    if (curLine > 0) {
      const el = body.querySelector('.ln.cur');
      if (el) {
        const top = el.offsetTop - body.clientHeight / 2;
        const wrap = $('srcBody');
        if (wrap) wrap.scrollTop = Math.max(0, top);
      }
    }
  }

  function renderBoard() {
    const el = $('srcBoard');
    if (!state.scenes.length) { el.innerHTML = '<div class="empty">还没有场景</div>'; return; }
    el.innerHTML = state.scenes.map((s) => {
      const idxs = [];
      state.rows.forEach((r, i) => { if (r.scene === s.index) idxs.push(i); });
      const texts = idxs.filter((i) => state.rows[i].cmd === 'Text').slice(0, 2);
      const p = s.profile || {};
      const bg = p.bg ? data.bgInfo(p.bg) : null;
      const file = bg && bg.file ? bg.file : '';
      return `<div class="fs-board-card" data-scene="${s.index}">
        <div class="thumb" style="${file ? `background-image:url('${esc(file)}')` : 'background:linear-gradient(150deg,#1b1d24,#0c0e12)'}">
          <span class="sn">${String(s.index + 1).padStart(2, '0')}</span>
          <span class="chip">${idxs.length} 指令 · ${texts.length} 句</span>
        </div>
        <div class="meta"><div class="t">${esc(s.title)}</div>
          <div class="d">${p.bgm ? '♪ ' + esc(p.bgm) : '—'} · ${p.tag ? esc(p.tag) : '未命中场景词表'}</div>
          <div class="sum">${texts.map((i) => esc(String(state.rows[i].text).slice(0, 26))).join(' / ')}</div>
        </div></div>`;
    }).join('');
  }

  /* ================= 渲染：指令网格 ================= */
  function issueLevelOf(i) {
    const hit = state.issues.find((x) => x.idx === i);
    return hit ? hit.level : '';
  }
  function rowVisible(r, i) {
    if (state.onlyIssues && !state.issues.some((x) => x.idx === i)) return false;
    if (state.filter) {
      const q = state.filter.toLowerCase();
      const hay = [r.cmd, CMDS[r.cmd] ? CMDS[r.cmd].name : '', r.text, r.speaker, r.label, objOf(r), paramOf(r), r.ruleId].join(' ').toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  }
  function renderGrid() {
    const head = $('cgHead');
    const body = $('cgBody');
    const viewArgs = state.viewArgs;
    head.innerHTML = viewArgs
      ? '<tr><th>#</th><th>Command</th><th>Arg1</th><th>Arg2</th><th>Arg3</th><th>Arg4</th><th>Arg5</th><th>Arg6</th><th>Arg7</th><th>来源</th></tr>'
      : '<tr><th>#</th><th>Command</th><th>对象</th><th>参数</th><th>文本 / 目标</th><th>锚点</th><th>等待</th><th>来源</th></tr>';
    $('cgTable').querySelector('colgroup').innerHTML = viewArgs
      ? '<col style="width:40px"><col style="width:150px"><col style="width:120px"><col style="width:90px"><col style="width:110px"><col style="width:80px"><col style="width:80px"><col style="width:80px"><col style="width:80px"><col style="width:88px">'
      : '<col style="width:42px"><col style="width:118px"><col style="width:150px"><col style="width:190px"><col style="width:auto"><col style="width:86px"><col style="width:70px"><col style="width:96px">';
    const idxs = [];
    state.rows.forEach((r, i) => { if (rowVisible(r, i)) idxs.push(i); });
    body.innerHTML = idxs.map((i) => {
      const r = state.rows[i];
      const cls = ['cg-row'];
      if (i === state.sel) cls.push('sel');
      if (r.origin === 'auto') cls.push('auto');
      if (state.playing && i === state.previewRow) cls.push('playing');
      const lvl = issueLevelOf(i);
      if (lvl === 'err') cls.push('issue');
      if (viewArgs) {
        const raw = rawArgsOf(r);
        return `<tr class="${cls.join(' ')}" data-idx="${i}">
          <td class="rownum">${i + 1}</td>
          <td class="cmd"><span class="cat" style="background:${(CMDS[r.cmd] || {}).color || '#777'}"></span>${esc(r.cmd)}</td>
          ${[1, 2, 3, 4, 5, 6, 7].map((k) => `<td class="param">${esc(raw['Arg' + k] || '')}</td>`).join('')}
          <td class="src">${srcChip(r)}</td></tr>`;
      }
      const meta = CMDS[r.cmd] || { name: r.cmd, color: '#777' };
      return `<tr class="${cls.join(' ')}" data-idx="${i}">
        <td class="rownum">${i + 1}${lvl === 'err' ? '<span style="color:#c04a4a">●</span>' : lvl === 'warn' ? '<span style="color:#d8ab4a">○</span>' : ''}</td>
        <td class="cmd"><span class="cat" style="background:${meta.color}"></span>${esc(meta.name)}<span class="unit"> ${esc(r.cmd)}</span></td>
        <td class="obj">${esc(objOf(r))}</td>
        <td class="param">${esc(paramOf(r))}</td>
        <td class="txt">${r.cmd === 'Text' ? (r.narration ? '<span style="color:#8a8c96">（旁白）</span>' : '') + esc(r.text) : esc(textOf(r))}</td>
        <td class="lbl">${esc(labelOf(r))}</td>
        <td class="wait">${esc(waitOf(r))}</td>
        <td class="src">${srcChip(r)}</td></tr>`;
    }).join('');
    $('cgEmpty').style.display = idxs.length ? 'none' : 'block';
    if (state.rows[state.sel]) {
      const tr = body.querySelector('tr[data-idx="' + state.sel + '"]');
      if (tr) tr.scrollIntoView({ block: 'nearest' });
    }
  }

  function objOf(r) {
    const a = r.args || {};
    switch (r.cmd) {
      case 'Text': return r.narration ? '（旁白）' : (r.speaker || '—');
      case 'ChangeMessageWindow': return WINDOW_BRIEF[a.window] || a.window || '—';
      case 'End': return '全剧结束';
      case 'BgOff': case 'StopBgm': case 'StopSe': case 'ParticleOff': return '—';
      case 'Selection': return a.text || '选项';
      case 'Note': return '提示';
      default: return a.name || a.label || '—';
    }
  }
  function paramOf(r) {
    const a = r.args || {};
    switch (r.cmd) {
      case 'Character': return (a.pos || '中') + ' · ' + (a.expr || '—') + ' · ' + (a.fade ? a.fade + 's 淡入' : '默认淡入');
      case 'CharacterOff': return a.name ? (a.fade ? a.fade + 's 淡出' : '淡出') : '全部下场';
      case 'Bg': return '淡入 ' + (a.fade || 0) + 's';
      case 'Bgm': return '淡入 ' + (a.fade || 0) + 's · vol ' + (a.vol || 1);
      case 'Se': return (a.loop === 'TRUE' ? 'loop' : '单次') + ' · vol ' + (a.vol || 1);
      case 'Wait': return fmtSec(num(a.sec, 1));
      case 'Particle': return 'EffectLayer';
      case 'Text': return r.narration ? '旁白' : (r.speakerKnown === false ? '未匹配' : '对白');
      case 'Selection': return a.label ? '→ ' + a.label : '无锚点';
      default: return '';
    }
  }
  function textOf(r) {
    if (r.cmd === 'Text') return r.text || '';
    if (r.cmd === 'Selection' || r.cmd === 'Note') return (r.args || {}).text || '';
    return '';
  }
  function labelOf(r) {
    const a = r.args || {};
    if (r.cmd === 'Label') return '锚点 ' + (a.label || '');
    if (r.cmd === 'Jump') return '→ ' + (a.label || '');
    if (r.cmd === 'Selection') return a.label ? '→ ' + a.label : '';
    return '';
  }
  function waitOf(r) {
    if (r.cmd === 'Text') return r.narration ? 'PageWait' : 'InputWait';
    if (r.cmd === 'Wait') return '';
    return '';
  }
  function srcChip(r) {
    if (r.origin === 'auto') return `<span class="fs-chip teal" title="规则 ${esc(r.ruleId)}">定式</span>`;
    if (r.origin === 'manual') return '<span class="fs-chip violet">手工</span>';
    return '<span class="fs-chip amber">原文</span>';
  }

  function rawArgsOf(r) {
    const a = r.args || {};
    const M = {
      ChangeMessageWindow: { Arg1: a.window },
      Bg: { Arg1: a.name, Arg3: a.layer, Arg6: a.fade, Arg7: a.delay },
      BgOff: { Arg1: a.name, Arg3: a.layer, Arg6: a.fade },
      Character: { Arg1: a.name, Arg2: a.expr, Arg3: a.pos, Arg6: a.fade },
      CharacterOff: { Arg1: a.name, Arg6: a.fade },
      Bgm: { Arg1: a.name, Arg3: a.vol, Arg5: a.fadeOut, Arg6: a.fade },
      StopBgm: { Arg1: a.name, Arg6: a.fade, Arg7: a.delay },
      Se: { Arg1: a.name, Arg2: a.loop, Arg3: a.vol, Arg5: a.fadeOut, Arg6: a.fade },
      StopSe: { Arg1: a.name, Arg6: a.fade, Arg7: a.delay },
      Particle: { Arg1: a.name, Arg3: a.layer, Arg7: a.delay },
      ParticleOff: { Arg1: a.name, Arg3: a.layer, Arg7: a.delay },
      Wait: { Arg6: a.sec },
      Text: { Arg1: r.label, Arg2: r.voice, Arg7: '0.5' },
      Selection: { Arg1: a.label, Text: a.text },
      Label: { Arg1: a.label },
      Jump: { Arg1: a.label },
      End: {},
      Note: {},
    };
    return M[r.cmd] || {};
  }

  /* ================= 渲染：时间轴 ================= */
  function renderTrack() {
    const track = $('track');
    track.querySelectorAll('.seg,.tick,.rar').forEach((el) => el.remove());
    const n = state.rows.length;
    if (!n) { $('dur').textContent = '00:00 / 00:00'; return; }
    const sceneColors = ['#d8ab4a', '#6fc7cf', '#8f7ad6', '#6fa86f', '#c97b9b', '#a8a06a'];
    // 场景底色段
    state.scenes.forEach((s, k) => {
      const idxs = [];
      state.rows.forEach((r, i) => { if (r.scene === s.index) idxs.push(i); });
      if (!idxs.length) return;
      const a = idxs[0] / n, b = (idxs[idxs.length - 1] + 1) / n;
      const seg = document.createElement('div');
      seg.className = 'seg';
      seg.style.left = (a * 100) + '%';
      seg.style.width = ((b - a) * 100) + '%';
      seg.style.background = sceneColors[k % sceneColors.length] + '22';
      seg.title = s.title;
      track.appendChild(seg);
    });
    // 文本刻度
    state.rows.forEach((r, i) => {
      if (r.cmd !== 'Text' && r.cmd !== 'Particle' && r.cmd !== 'Wait') return;
      const tick = document.createElement('i');
      tick.className = 'tick' + (r.cmd === 'Particle' ? ' fx' : '') + (r.origin === 'auto' ? ' auto' : '');
      tick.style.left = ((i + 0.5) / n * 100) + '%';
      tick.title = '#' + (i + 1) + ' ' + (r.cmd === 'Text' ? (r.narration ? '旁白' : r.speaker) : CMDS[r.cmd].name);
      track.appendChild(tick);
    });
    const est = idioms.estimate(state.rows);
    $('dur').textContent = fmtClock(idioms.estimate(state.rows.slice(0, state.previewRow + 1))) + ' / ' + fmtClock(est);
  }

  /* ================= 渲染：HUD / 播放控制 ================= */
  function renderHud() {
    const st = modelStateAt(state.previewRow);
    const bg = st.bg ? data.bgInfo(st.bg) : null;
    const bgName = bg ? (bg.name.length > 22 ? bg.name.slice(0, 21) + '…' : bg.name) : (st.bg || '—');
    const chips = [];
    chips.push(`<span class="hud-chip" title="背景">▣ ${esc(bgName)}</span>`);
    chips.push(`<span class="hud-chip" title="BGM">♪ ${st.bgm ? esc(st.bgm) : '—'}</span>`);
    if (st.seLoops.size) chips.push(`<span class="hud-chip" title="循环音效">◉ ${esc([...st.seLoops].map((s) => s.split('/').pop()).join(' + '))}</span>`);
    if (st.fx.size) chips.push(`<span class="hud-chip" title="特效">✦ ${esc([...st.fx].join(' / '))}</span>`);
    chips.push(`<span class="hud-chip" title="窗口形态">▤ ${WINDOW_BRIEF[st.window] || st.window}</span>`);
    if (st.chars.size) {
      chips.push(`<span class="hud-chars" title="在台角色">` + [...st.chars.entries()].map(([label, c]) => {
        const info = data.charInfo(label);
        return `<span class="hud-char" title="${esc(label)}${c.expr ? ' · ' + esc(c.expr) : ''}"><i class="pos">${esc(c.pos)}</i>${esc((info && info.name) || label)}</span>`;
      }).join('') + '</span>');
    }
    $('hud').innerHTML = chips.join('');
    $('winChip').textContent = WINDOW_BRIEF[st.window] || 'AVGWindow';
  }

  function updateTransport() {
    $('tp-play').textContent = state.playing ? '⏸' : '▶';
    $('btnAuto').classList.toggle('on', state.playing);
    const n = state.rows.length;
    $('tpPos').innerHTML = '<b>' + (n ? state.previewRow + 1 : 0) + '</b> / ' + n;
    const ratio = n <= 1 ? 0 : state.previewRow / (n - 1);
    $('trackCur').style.left = (ratio * 100) + '%';
    $('rateSel').value = String(state.rate);
    $('btnMute').classList.toggle('off', globalThis.StoryAudio ? !globalThis.StoryAudio.enabled : false);
    renderTrack();
    updateCurCmd();
  }

  function updateCurCmd() {
    const r = state.rows[state.sel];
    if (!r) { $('curCmd').textContent = '选择一条指令行开始'; return; }
    const origin = r.origin === 'auto' ? '定式' : r.origin === 'manual' ? '手工' : '原文';
    $('curCmd').innerHTML = '#' + (state.sel + 1) + ' <b>' + esc(r.cmd) + '</b> <span style="color:#6f7180">' +
      esc(paramOf(r) || objOf(r)) + '</span> · 文本第 ' + (r.sourceLine || '—') + ' 行 · <span class="src">' + origin +
      (r.ruleId ? ' / ' + esc(r.ruleId) : '') + '</span>' + (r.note ? ' · <span style="color:#8a8c96">' + esc(r.note) + '</span>' : '');
  }

  function setStatus(msg) { $('stMid').innerHTML = '官方定式引擎 · 规则 <b>' + ((globalThis.FanRules && FanRules.RULES.length) || '—') + '</b> · ' + esc(msg || ''); }

  /* ================= 选择 / 预览 / 播放 ================= */
  function selectRow(i, opts) {
    opts = opts || {};
    if (!state.rows.length) return;
    if (state.playing) pause();          // 播放中点行 = 先停，再跳到该行
    clearTimeout(previewTimer);
    state.sel = clamp(i, 0, state.rows.length - 1);
    state.previewRow = state.sel;
    // 语音页签跟随当前行角色（下拉里的手动选择只对当前行生效）
    if (state.assets.cat === 'voice') {
      state.assets.voiceLabel = '';
      if (state.rightTab === 'asset') renderAssets();
    }
    $$('#cgBody tr').forEach((tr) => tr.classList.toggle('sel', Number(tr.dataset.idx) === state.sel));
    // 源码高亮
    renderSource();
    renderAssist();
    updateTransport();
    if (opts.seek !== false && state.follow) schedulePreview(state.sel);
    const tr = $('cgBody').querySelector('tr[data-idx="' + state.sel + '"]');
    if (tr) tr.scrollIntoView({ block: 'nearest' });
  }

  function schedulePreview(i) {
    clearTimeout(previewTimer);
    previewTimer = setTimeout(() => doPreview(i), 80);
  }

  function doPreview(i) {
    if (state.playing || state.recording) return;
    if (!stage || !stage.ready || !state.rows.length) return;
    const r = state.rows[i];
    if (!r) return;
    state.playing = false;
    try {
      stage.previewRow(state.rows, i);
      state.previewRow = i;
      renderHud();
      updateTransport();
      setStatus('预览 #' + (i + 1) + ' ' + r.cmd);
    } catch (e) { console.error(e); say('预览失败：' + e.message); }
  }

  function play() {
    if (!stage || !stage.ready || !state.rows.length) { say('还没有可播放的剧情'); return; }
    if (state.playing) { pause(); return; }
    clearTimeout(previewTimer);
    // 在用户手势里唤醒音频上下文：否则首句语音的 voiceRemaining 会一直挡着 Auto
    try {
      const A = globalThis.StoryAudio;
      if (A && A.enabled && A.ctx && A.ctx.state === 'suspended') A.ctx.resume();
    } catch (_) {}
    const idx = state.previewRow;
    try {
      stage.playFrom(state.rows, idx, { auto: true });
      state.playing = true;
      applyRate();
      updateTransport();
      renderGrid();
      setStatus('连续播放中 · 空格暂停');
    } catch (e) { console.error(e); say('播放失败：' + e.message); }
  }
  function pause() {
    if (!stage) return;
    stage.stopAuto();
    state.playing = false;
    updateTransport();
    renderGrid();
    setStatus('已暂停');
  }
  function stepNext() {
    if (!state.rows.length) return;
    if (state.playing && stage && stage.U) { stage.U.next(); return; }
    let i = state.previewRow + 1;
    while (i < state.rows.length && state.rows[i].cmd !== 'Text') i += 1;
    if (i >= state.rows.length) { say('已经到最后一句'); return; }
    selectRow(i);
  }
  function stepPrev() {
    if (!state.rows.length) return;
    let i = state.previewRow - 1;
    while (i >= 0 && state.rows[i].cmd !== 'Text') i -= 1;
    if (i < 0) { say('已经是第一句'); return; }
    selectRow(i);
  }
  function applyRate() {
    const r = Number($('rateSel').value) || 1;
    state.rate = r;
    if (stage && stage.player) stage.player.rate = r;
    if (stage && stage.U) stage.U.rate = r;
    if (globalThis.StoryAudio) globalThis.StoryAudio.rate = r;
    // 播放中调速：setRate 触发 Player._onRateChanged 重排 Auto；这里再兜一次，
    // 防止计时器在页门/语音等待期间被清掉后不再续排
    if (state.playing && stage && stage.player) {
      stage.player.setAuto(false);
      stage.player.setAuto(true);
      updateTransport();
    }
  }

  /* ================= 定式助手 ================= */
  function datalistHtml() {
    const dl = (id) => `<datalist id="${id}">` + data.backgrounds.map((b) => '').join('') + '</datalist>';
    return '';
  }
  function ensureDatalists() {
    if (assetDatalistsBuilt) return;
    const host = document.createElement('div');
    host.style.display = 'none';
    const mk = (id, items, fmt) => {
      const dl = document.createElement('datalist');
      dl.id = id;
      for (const it of items) {
        const o = document.createElement('option');
        o.value = fmt(it);
        dl.appendChild(o);
      }
      host.appendChild(dl);
    };
    mk('dl-bg', data.backgrounds, (b) => b.name);
    mk('dl-char', data.characters, (c) => c.label);
    mk('dl-bgm', data.bgm, (b) => b.label);
    mk('dl-se', data.se, (s) => s.sheet + '/' + s.cue);
    mk('dl-fx', data.fx, (f) => f.name);
    document.body.appendChild(host);
    assetDatalistsBuilt = true;
  }

  function renderAssist() {
    const row = state.rows[state.sel];
    const cmdName = row ? (CMDS[row.cmd] || { name: row.cmd }).name : '—';
    $('assistCmdName').textContent = cmdName;
    if (!row) { $('assistForm').innerHTML = '<div class="empty">点选一条指令行</div>'; $('assistSugg').innerHTML = '<div class="empty">—</div>'; $('assistScene').innerHTML = ''; return; }
    $('assistForm').innerHTML = assistFormHtml(row);
    bindAssistForm(row);
    // 建议：按当前场过滤
    const sc = row.scene;
    const sugg = state.suggestions.filter((s) => s.scene === sc);
    $('assistSugg').innerHTML = sugg.length
      ? sugg.map((sg, k) => `<div class="sugg" data-sk="${k}">
          <div class="sugg-t">${esc(sg.title)}</div><div class="sugg-d">${esc(sg.desc)}</div>
          <div class="sugg-f"><span class="fs-chip teal">${esc(sg.ruleId)}</span><span class="spacer"></span>
          <button class="fs-btn small" data-sugg="${k}">采纳</button></div></div>`).join('')
      : '<div class="empty">当前场已按官方定式补齐，没有待采纳的建议。</div>';
    $('btnSuggestAll').style.display = sugg.length ? '' : 'none';
    $('btnSuggestAll').onclick = () => adoptSuggestions(sugg);
    $('assistSugg').onclick = (ev) => {
      const b = ev.target.closest('[data-sugg]');
      if (!b) return;
      adoptSuggestions([sugg[Number(b.dataset.sugg)]]);
    };
    // 场景结构
    const scene = sceneOfRow(state.sel);
    if (scene) {
      $('sceneChip').textContent = scene.profile ? (scene.profile.tag || '场景词表未命中') : '—';
      const idxs = [];
      state.rows.forEach((r, i) => { if (r.scene === scene.index) idxs.push(i); });
      const texts = idxs.filter((i) => state.rows[i].cmd === 'Text').length;
      const chars = [...new Set(idxs.map((i) => state.rows[i]).filter((r) => r.cmd === 'Character').map((r) => r.args.name))];
      const auto = idxs.filter((i) => state.rows[i].origin === 'auto').length;
      $('assistScene').innerHTML = `<div class="obj-line"><b>${esc(scene.title)}</b></div>
        <div class="kv"><span>背景</span><b>${esc((scene.profile && scene.profile.bg) || '—')}</b></div>
        <div class="kv"><span>BGM</span><b>${esc((scene.profile && scene.profile.bgm) || '—')}</b></div>
        <div class="kv"><span>台词 / 指令</span><b>${texts} 句 / ${idxs.length} 行</b></div>
        <div class="kv"><span>角色</span><b>${chars.map((c) => esc((data.charInfo(c) || {}).name || c)).join('、') || '—'}</b></div>
        <div class="kv"><span>定式补全</span><b>${auto} 行</b></div>`;
    }
  }

  function assistFormHtml(r) {
    const a = r.args || {};
    const field = (label, html) => `<label class="aff"><span>${label}</span>${html}</label>`;
    const inp = (fieldName, value, extra) => `<input class="aff-in" data-field="${fieldName}" value="${esc(value || '')}" ${extra || ''}>`;
    const sel = (fieldName, opts, value) => `<select class="aff-in" data-field="${fieldName}">` + opts.map((o) => `<option value="${esc(o.value)}"${String(o.value) === String(value || '') ? ' selected' : ''}>${esc(o.label)}</option>`).join('') + '</select>';
    const del = `<div class="aff-actions"><button class="fs-btn small" data-act="preview">预览此行</button><button class="fs-btn small" data-act="dup">复制</button><button class="fs-btn small danger" data-act="del">删除</button></div>`;
    switch (r.cmd) {
      case 'ChangeMessageWindow':
        return field('窗口形态', sel('window', [
          { value: 'AVGWindow', label: '对白 AVGWindow' }, { value: 'AVGNarrator', label: '旁白 AVGNarrator' },
          { value: 'AVGWindowFull', label: '全屏 AVGWindowFull' }, { value: 'AVGCg', label: 'CG AVGCg' },
        ], a.window)) + del;
      case 'Bg':
        return field('背景', inp('name', a.name, 'list="dl-bg"')) +
          field('淡入（秒）', inp('fade', a.fade, 'type="number" step="0.1" min="0"')) + del;
      case 'BgOff':
        return field('淡出（秒）', inp('fade', a.fade || '1', 'type="number" step="0.1" min="0"')) + del;
      case 'Character': {
        const info = data.charInfo(a.name);
        const pats = (info && info.patterns) || [];
        return field('角色 label', inp('name', a.name, 'list="dl-char"')) +
          field('站位', sel('pos', ['左', '中', '右', '前'].map((p) => ({ value: p, label: p })), a.pos || '中')) +
          field('表情', sel('expr', [{ value: '', label: '（保持/默认）' }, ...pats.map((p) => ({ value: p, label: p }))], a.expr)) +
          field('淡入（秒，空=官方默认）', inp('fade', a.fade, 'type="number" step="0.1" min="0"')) +
          `<div class="aff-note">${info ? '官方显示名：' + esc(info.name) + ' · ' + pats.length + ' 个表情' : '⚠ label 不在官方 472 个角色里'}</div>` + del;
      }
      case 'CharacterOff':
        return field('角色（空=全体）', inp('name', a.name, 'list="dl-char"')) +
          field('淡出（秒）', inp('fade', a.fade, 'type="number" step="0.1" min="0"')) + del;
      case 'Bgm':
        return field('曲名', inp('name', a.name, 'list="dl-bgm"')) +
          field('淡入（秒）', inp('fade', a.fade || '2', 'type="number" step="0.1" min="0"')) + del;
      case 'StopBgm':
        return field('淡出（秒）', inp('fade', a.fade || '1', 'type="number" step="0.1" min="0"')) + del;
      case 'Se':
        return field('音效（sheet/cue 或数字 id）', inp('name', a.name, 'list="dl-se"')) +
          field('循环', sel('loop', [{ value: '', label: '单次' }, { value: 'TRUE', label: '循环 loop' }], a.loop)) + del;
      case 'StopSe':
        return field('音效名（空=全部）', inp('name', a.name, 'list="dl-se"')) +
          field('淡出（秒）', inp('fade', a.fade || '0.2', 'type="number" step="0.1" min="0"')) + del;
      case 'Particle':
        return field('特效名', inp('name', a.name, 'list="dl-fx"')) + del;
      case 'ParticleOff':
        return field('特效名（空=全部）', inp('name', a.name, 'list="dl-fx"')) + del;
      case 'Wait':
        return field('等待（秒）', inp('sec', a.sec || '1', 'type="number" step="0.1" min="0"')) + del;
      case 'Text':
        return field('说话人', inp('_speaker', r.speaker, 'list="dl-char" placeholder="留空 = 旁白"')) +
          `<label class="aff"><span>台词</span><textarea class="aff-in" data-field="_text" rows="4">${esc(r.text)}</textarea></label>` +
          field('语音 id', inp('_voice', r.voice, 'inputmode="numeric" placeholder="数字 id；留空不配音"')) +
          field('窗口形态', sel('_window', [
            { value: '', label: '（跟前文）' }, { value: 'AVGWindow', label: '对白' }, { value: 'AVGNarrator', label: '旁白' },
            { value: 'AVGWindowFull', label: '全屏' }, { value: 'AVGCg', label: 'CG' }], r.window)) + del;
      case 'Selection':
        return field('选项文本', inp('text', a.text)) + field('跳转锚点', inp('label', a.label)) + del;
      case 'Label':
        return field('锚点名', inp('label', a.label)) + del;
      case 'Jump':
        return field('目标锚点', inp('label', a.label)) + del;
      case 'End':
        return `<div class="empty" style="padding:12px 0">剧本结束标记：录制驱动只认它停录。<br>后面的行不会执行。</div>` + del;
      case 'Note':
        return field('提示文本（不导出）', inp('text', a.text)) + del;
      default:
        return `<pre class="aff-dump">${esc(JSON.stringify(r.args || {}, null, 1))}</pre>` + del;
    }
  }

  function bindAssistForm(row) {
    const form = $('assistForm');
    const commit = (field, value) => {
      if (field === '_speaker') { row.speaker = value.trim(); row.narration = !row.speaker; row.label = data.resolveSpeaker(row.speaker).label || ''; }
      else if (field === '_text') { row.text = value; }
      else if (field === '_voice') { row.voice = value.trim(); }
      else if (field === '_window') { row.window = value; if (value) row.args.window = value; }
      else row.args[field] = value;
      row.origin = 'manual';
      state.dirty = true;
      recompute();
      renderMeta(); renderGrid(); renderTrack(); renderHud();
      schedulePreview(state.sel);
    };
    form.onchange = (ev) => {
      const el = ev.target.closest('[data-field]');
      if (!el) return;
      commit(el.dataset.field, el.value);
      if (el.dataset.field === 'name' && row.cmd === 'Character') renderAssist(); // 表情集随角色变
    };
    form.onclick = (ev) => {
      const b = ev.target.closest('[data-act]');
      if (!b) return;
      const act = b.dataset.act;
      if (act === 'preview') { schedulePreview(state.sel); return; }
      if (act === 'dup') {
        const copy = normalizeRow(Object.assign({}, row, { id: nextId(), args: JSON.parse(JSON.stringify(row.args)) }));
        state.rows.splice(state.sel + 1, 0, copy);
        state.dirty = true; recompute(); refreshAll(); selectRow(state.sel + 1);
        return;
      }
      if (act === 'del') {
        if (!confirm('删除这一条指令行？')) return;
        state.rows.splice(state.sel, 1);
        state.sel = clamp(state.sel, 0, state.rows.length - 1);
        state.dirty = true; recompute(); refreshAll(); selectRow(state.sel);
      }
    };
  }

  function adoptSuggestions(list) {
    if (!list || !list.length) return;
    const n = idioms.applySuggestions(state.rows, list);
    state.dirty = true;
    recompute();
    refreshAll();
    say('已采纳 ' + n + ' 条官方定式建议');
  }

  /* ================= 检查 ================= */
  function renderChecks() {
    const errs = state.issues.filter((x) => x.level === 'err').length;
    const warns = state.issues.filter((x) => x.level === 'warn').length;
    const infos = state.issues.filter((x) => x.level === 'info').length;
    $('checkSummary').innerHTML = `<div class="chk-n ${errs ? 'bad' : 'ok'}">${errs}</div>
      <div><div class="chk-t">${errs ? '个错误需要处理' : '没有阻塞错误'}</div>
      <div class="chk-d">${warns} 个警告 · ${infos} 条官方口径提示 · 检查含官方 Utage 语料对照</div></div>`;
    $('checkList').innerHTML = state.issues.length
      ? state.issues.map((x, k) => `<div class="chk ${x.level}" data-ci="${k}" data-idx="${x.idx}">
          <span class="ico">${x.level === 'err' ? '✕' : x.level === 'warn' ? '!' : 'i'}</span>
          <div><div class="m">${esc(x.msg)}</div><div class="d">${esc(x.detail)}${x.line ? ' · 文本第 ' + x.line + ' 行' : ''}</div></div>
          <span class="grp">${esc(x.group)}</span></div>`).join('')
      : '<div class="empty">没有发现问题 🎉</div>';
    $('checkList').onclick = (ev) => {
      const el = ev.target.closest('[data-ci]');
      if (!el) return;
      const x = state.issues[Number(el.dataset.ci)];
      if (x && x.idx != null) selectRow(x.idx);
    };
  }

  /* ================= 素材 ================= */
  const ASSET_CATS = [
    { id: 'bg', name: '背景', count: () => data.counts.backgrounds },
    { id: 'char', name: '角色', count: () => data.counts.characters },
    { id: 'bgm', name: '音乐', count: () => data.counts.bgm },
    { id: 'se', name: '音效', count: () => data.counts.se },
    { id: 'fx', name: '特效', count: () => data.counts.fx },
    { id: 'voice', name: '语音', count: () => data.counts.voices },
  ];
  function renderAssets() {
    if (!data) return;
    const a = state.assets;
    $('assetCats').innerHTML = ASSET_CATS.map((c) => `<button class="asset-cat${a.cat === c.id ? ' on' : ''}" data-cat="${c.id}">${c.name} <b>${c.count().toLocaleString()}</b></button>`).join('');
    $('assetCats').onclick = (ev) => {
      const b = ev.target.closest('[data-cat]');
      if (!b) return;
      a.cat = b.dataset.cat; a.limit = 40; renderAssets();
    };
    const q = a.q;
    let items = [];
    if (a.cat === 'bg') items = data.searchBackgrounds(q);
    else if (a.cat === 'char') items = data.searchCharacters(q);
    else if (a.cat === 'bgm') items = data.searchBgm(q);
    else if (a.cat === 'se') items = data.searchSe(q);
    else if (a.cat === 'fx') items = data.searchFx(q);
    const slice = items.slice(0, a.limit);
    $('btnAssetMore').style.display = items.length > a.limit ? '' : 'none';
    $('btnAssetMore').onclick = () => { a.limit += 40; renderAssets(); };
    if (a.cat === 'voice') {
      $('btnAssetMore').style.display = 'none';
      renderVoiceAssets();
      return;
    }
    $('assetList').innerHTML = slice.map((it, k) => {
      if (a.cat === 'bg') {
        return `<div class="asset-row" data-ai="${k}" title="${esc(it.name)}"><span class="ic bg" style="background-image:url('${esc(it.file)}')"></span>
          <span class="nm">${esc(it.name)}</span><button class="fs-btn small">插入</button></div>`;
      }
      let nm = it.name || it.label || it.cue;
      let sub = '';
      if (a.cat === 'char') sub = (it.label !== it.name ? it.label + ' · ' : '') + it.patterns.length + ' 表情';
      if (a.cat === 'bgm') sub = '♪ 用 ' + it.used + ' 本 · ' + it.cue;
      if (a.cat === 'se') { nm = it.cue; sub = it.sheet + ' · id ' + it.id; }
      if (a.cat === 'fx') sub = '粒子';
      return `<div class="asset-row" data-ai="${k}" title="${esc(sub)}"><span class="nm">${esc(nm)}</span><span class="sub">${esc(sub)}</span><button class="fs-btn small">插入</button></div>`;
    }).join('') || '<div class="empty" style="padding:16px">没有匹配的素材</div>';
    $('assetList').onclick = (ev) => {
      const rowEl = ev.target.closest('[data-ai]');
      if (!rowEl) return;
      insertAsset(a.cat, items[Number(rowEl.dataset.ai)]);
    };
  }

  /* ================= 素材 · 语音：角色默认语气词 / 拟声词 ================= */
  /** 取某个指令行能代表的角色 label：只认 Character 行与台词行，其余行向前/向后找最近的一行。 */
  function rowCharLabel(i) {
    const rows = state.rows;
    const charOf = (x) => {
      if (!x) return '';
      if (x.cmd === 'Character') return (x.args && x.args.name) || '';
      if (x.cmd === 'Text') return x.label || '';
      return '';
    };
    const own = charOf(rows[i]);
    if (own) return own;
    for (const step of [-1, 1]) {
      for (let k = i + step; k >= 0 && k < rows.length; k += step) {
        const lab = charOf(rows[k]);
        if (lab) return lab;
      }
    }
    return '';
  }

  /** 懒加载语气词索引；失败后允许下次重试。 */
  function ensureVoiceBank() {
    if (voiceBank) return Promise.resolve(voiceBank);
    if (voiceBankPromise) return voiceBankPromise;
    voiceBankPromise = globalThis.loadVoiceBank('data/fanstage/character_interjections.json')
      .then((bank) => { voiceBank = bank; voiceBankError = ''; return bank; })
      .catch((err) => {
        voiceBankError = (err && err.message) || String(err);
        voiceBankPromise = null;
        throw err;
      });
    return voiceBankPromise;
  }

  /** 面板当前角色：下拉手动选的优先，否则跟当前指令行；行里 label 没收录时按显示名归并。 */
  function currentVoiceLabel() {
    if (!voiceBank) return '';
    const picked = state.assets.voiceLabel;
    if (picked && voiceBank.byLabel.has(picked)) return picked;
    const fromRow = rowCharLabel(state.sel);
    if (fromRow && voiceBank.byLabel.has(fromRow)) return fromRow;
    const info = fromRow ? data.charInfo(fromRow) : null;
    if (info) {
      for (const c of voiceBank.doc.characters) if (c.name && c.name === info.name) return c.label;
    }
    return '';
  }

  function renderVoiceAssets() {
    const listEl = $('assetList');
    if (!voiceBank) {
      if (voiceBankError) {
        listEl.innerHTML = `<div class="empty" style="padding:16px">语气词索引加载失败：${esc(voiceBankError)}<br>先生成：<code>python tools/build_character_interjections.py</code></div>`;
        return;
      }
      listEl.innerHTML = '<div class="empty" style="padding:16px">正在加载角色默认语气词索引…</div>';
      const done = () => { if (state.rightTab === 'asset' && state.assets.cat === 'voice') renderAssets(); };
      ensureVoiceBank().then(done).catch(done);
      return;
    }
    const stats = voiceBank.counts || {};
    const q = state.assets.q.toLowerCase();
    const all = voiceBank.doc.characters.slice()
      .sort((x, y) => String(x.label).localeCompare(String(y.label), 'zh-Hans'));
    const matched = q
      ? all.filter((c) => String(c.label).toLowerCase().includes(q) || String(c.name || '').toLowerCase().includes(q))
      : all;
    let label = currentVoiceLabel();
    if (label && !matched.some((c) => c.label === label)) label = '';
    if (!label && matched.length) label = matched[0].label;
    const info = label ? voiceBank.byLabel.get(label) : null;
    const head = `<div class="voice-head">
      <div class="voice-line">官方 2,321 本剧本里 <b>${(stats.interjectionRows || 0).toLocaleString()}</b> 行整句就是语气词/拟声词；
        这里按角色给出 <b>${stats.clips || 0}</b> 条默认集 · <b>${stats.characters || 0}</b> 个角色（voice id 本地可播）</div>
      <div class="voice-pick"><select id="voiceCharSel" class="voice-sel">${matched.map((c) =>
        `<option value="${esc(c.label)}"${c.label === label ? ' selected' : ''}>${esc(c.name || c.label)}${c.name && c.name !== c.label ? ' · ' + esc(c.label) : ''}（${c.clips.length}）</option>`).join('')}</select>
        <span class="voice-meta">${info ? `台词 ${info.totalTextRows} · 纯语气 ${info.interjectionRows} · 有配音 ${info.voicedRows}` : '无可选角色'}</span></div></div>`;
    if (!matched.length) {
      listEl.innerHTML = head + `<div class="empty" style="padding:14px">没有匹配「${esc(state.assets.q)}」的角色。</div>`;
      return;
    }
    if (!info) {
      listEl.innerHTML = head + '<div class="empty" style="padding:14px">当前指令行没有可对应到默认语气词的角色；先从上面下拉里选一个。</div>';
      return;
    }
    const clips = info.clips.map((c, k) => `<div class="voice-clip">
        <span class="vc-text">${esc(c.text)}</span>
        <span class="vc-meta">${esc(c.cat)} · ${c.sec}s · 官方出现 ${c.count} 次</span>
        <span class="vc-btns"><button class="fs-btn small" data-vact="preview" data-vi="${k}">试听</button>
        <button class="fs-btn small" data-vact="insert" data-vi="${k}">插入</button></span></div>`).join('');
    listEl.innerHTML = head + `<div class="voice-list">${clips}</div>`
      + '<div class="voice-foot">「插入」= 生成一行台词（文本=语气词，语音=官方 voice id）；导出 stage.json 时写进 Voice 列。</div>';
    const sel = $('voiceCharSel');
    if (sel) sel.onchange = () => { state.assets.voiceLabel = sel.value; renderVoiceAssets(); };
    listEl.onclick = (ev) => {
      const btn = ev.target.closest('[data-vact]');
      if (!btn) return;
      const clip = info.clips[Number(btn.dataset.vi)];
      if (!clip) return;
      if (btn.dataset.vact === 'preview') previewVoiceClip(clip, btn);
      else insertVoiceRow(clip);
    };
  }

  /** 试听一条角色默认语气词：只走 voice 轨（官方播放器日志试听同一套 API）。 */
  async function previewVoiceClip(clip, btn) {
    const A = globalThis.StoryAudio;
    if (!A || !A.resolveVoice || !A.previewVoice) { say('音频模块未加载，稍后再试'); return; }
    clearTimeout(previewTimer);   // 点行后 80ms 的行预览可能会 stopAll()，先让出
    try {
      if (!A.catalog || !Object.keys(A.catalog).length) await A.init();
      if (A.ctx && A.ctx.state === 'suspended') A.ctx.resume();
    } catch (_) { /* 初始化失败下面会按解析结果提示 */ }
    const target = A.resolveVoice({ voice: String(clip.voice), voice1: '' });
    if (!target || !target.resolved) { say('这条语音当前无法解析：voice ' + clip.voice); return; }
    try {
      const p = A.previewVoice(target);
      if (p && p.catch) p.catch((e) => say('试听失败：' + ((e && e.message) || e)));
    } catch (e) { say('试听失败：' + ((e && e.message) || e)); return; }
    say(`试听「${clip.text}」${clip.sec}s · voice ${clip.voice}`);
    if (btn && !btn.dataset.busy) {
      btn.dataset.busy = '1';
      btn.textContent = '…';
      setTimeout(() => { if (btn.isConnected) { btn.textContent = '试听'; delete btn.dataset.busy; } }, Math.max(600, (clip.sec || 1) * 1000 + 150));
    }
  }

  /** 插入一条语气词台词行：Text（文本=语气词）+ voice（官方 voice id）。 */
  function insertVoiceRow(clip) {
    const label = currentVoiceLabel();
    const info = label && voiceBank ? voiceBank.byLabel.get(label) : null;
    if (!clip || !label || !info) { say('先选一个有官方语气词的角色'); return; }
    const cur = state.rows[state.sel] || {};
    const curState = modelStateAt(state.sel);
    const row = idioms.row('Text', {}, {
      text: clip.text,
      speaker: info.name || label,
      label,
      narration: false,
      voice: String(clip.voice),
      window: (cur.cmd === 'Text' ? cur.window : '') || curState.window || 'AVGWindow',
      origin: 'manual',
      sourceLine: cur.sourceLine || 0,
      scene: cur.scene || 0,
      note: '语气词 · ' + clip.cat,
    });
    row.speakerKnown = true;
    const at = state.rows.length ? state.sel + 1 : 0;
    state.rows.splice(at, 0, row);
    state.dirty = true;
    recompute(); refreshAll(); selectRow(at);
    say(`已插入语气词「${clip.text}」· 语音 ${clip.voice}（导出时写进 Voice 列）`);
  }

  function insertAsset(cat, item) {
    const at = state.rows.length ? state.sel + 1 : 0;
    const scene = state.rows[state.sel] ? state.rows[state.sel].scene : 0;
    const line = state.rows[state.sel] ? state.rows[state.sel].sourceLine : 0;
    let row = null;
    if (cat === 'bg') row = idioms.row('Bg', { name: item.name, layer: 'BgDefault', fade: '2', delay: '0', ease: '' }, { origin: 'manual', scene, sourceLine: line });
    else if (cat === 'char') row = idioms.row('Character', { name: item.label, display: item.name, expr: item.patterns[0] || '', pos: '中', fade: '', delay: '', ease: '' }, { origin: 'manual', scene, sourceLine: line });
    else if (cat === 'bgm') row = idioms.row('Bgm', { name: item.label, vol: '1', fadeOut: '0', fade: '2' }, { origin: 'manual', scene, sourceLine: line });
    else if (cat === 'se') row = idioms.row('Se', { name: item.sheet + '/' + item.cue, loop: '', vol: '1', fade: '0', fadeOut: '0' }, { origin: 'manual', scene, sourceLine: line });
    else if (cat === 'fx') row = idioms.row('Particle', { name: item.name, layer: 'EffectLayer', delay: '0' }, { origin: 'manual', scene, sourceLine: line });
    if (!row) return;
    state.rows.splice(at, 0, row);
    state.dirty = true;
    recompute(); refreshAll(); selectRow(at);
    say('已插入' + (CMDS[row.cmd] ? CMDS[row.cmd].name : row.cmd) + '：' + (row.args.name || ''));
  }

  /* ================= 弹层 ================= */
  function openOverlay(id) { const el = $(id); if (el) el.classList.add('on'); }
  function closeOverlay(id) { const el = $(id); if (el) el.classList.remove('on'); }
  function bindOverlayClosers() {
    document.addEventListener('click', (ev) => {
      const c = ev.target.closest('[data-close]');
      if (c) closeOverlay(c.dataset.close);
      if (ev.target.classList && ev.target.classList.contains('fs-overlay')) ev.target.classList.remove('on');
    });
  }

  /* ================= 导入流程 ================= */
  function currentModeRadio() { return document.querySelector('input[name="impmode"]:checked'); }

  function setImportStep(step) {
    state.imp = state.imp || {};
    state.imp.step = step;
    [1, 2, 3].forEach((k) => {
      $('step' + k).classList.toggle('on', k === step);
      $('impPane' + k).style.display = k === step ? '' : 'none';
    });
    $('btnImpBack').style.display = step > 1 ? '' : 'none';
    $('btnImpParse').style.display = step === 1 ? '' : 'none';
    $('btnImpNext').style.display = step === 2 ? '' : 'none';
    $('btnImpGen').style.display = step === 3 ? '' : 'none';
    $('impNote').textContent = ['', '第 1 步 / 3 · 文本会与「指令表」双向锚定', '第 2 步 / 3 · 确认解析与说话人', '第 3 步 / 3 · 生成后可继续在指令表微调'][step];
  }

  function openImport() {
    openOverlay('ovImport');
    setImportStep(1);
    $('impText').value = state.source || '';
    const mode = state.mode || 'dsl';
    $$('input[name="impmode"]').forEach((r) => { r.checked = r.value === mode; });
    $('modeDsl').classList.toggle('on', mode === 'dsl');
    $('modePlain').classList.toggle('on', mode === 'plain');
  }

  function analyzeText(text, mode, opts) {
    opts = opts || {};
    const parsed = FanParse.parse(text, mode);
    const scenes = parsed.scenes.map((s) => ({ index: s.index, title: s.title, line: s.line }));
    let rows;
    if (mode === 'plain') rows = idioms.buildPlain(parsed, { bridge: opts.bridge !== false });
    else rows = idioms.buildDsl(parsed);
    rows = rows.map(normalizeRow);
    let suggestions = idioms.suggestions(rows, scenes);
    let applied = 0;
    if (opts.autofill) { applied = idioms.applySuggestions(rows, suggestions); suggestions = idioms.suggestions(rows, scenes); }
    // 汇总解析
    const unknown = [];
    for (const b of parsed.beats) {
      if (b.kind !== 'dlg') continue;
      const sp = data.resolveSpeaker(b.speaker);
      if (!sp.known) unknown.push({ line: b.line, name: b.speaker });
    }
    return { parsed, scenes, rows, suggestions, applied, unknown };
  }

  function doImportParse() {
    const text = $('impText').value.trim();
    if (!text) { say('先把文本贴进来'); return; }
    const mode = (currentModeRadio() || {}).value || 'dsl';
    const res = analyzeText(text, mode, { autofill: false });
    state.imp = Object.assign({ text, mode, autofill: $('optAutofill').checked, bridge: $('optBridge').checked }, res);
    $('impStats').innerHTML = `<div class="gs"><b>${res.scenes.length}</b><span>场景</span></div>
      <div class="gs"><b>${res.parsed.beats.filter((b) => b.kind === 'dlg').length}</b><span>对白</span></div>
      <div class="gs"><b>${res.parsed.beats.filter((b) => b.kind === 'narr').length}</b><span>旁白</span></div>
      <div class="gs"><b>${res.parsed.beats.filter((b) => b.kind === 'cmd').length}</b><span>显式指令</span></div>
      <div class="gs"><b>${res.rows.length}</b><span>基础指令行</span></div>
      <div class="gs"><b>${res.suggestions.length}</b><span>定式建议</span></div>`;
    $('impParseCount').textContent = res.parsed.lines.filter((l) => l.kind !== 'blank').length + ' 行';
    $('impParseList').innerHTML = res.parsed.lines.filter((l) => l.kind !== 'blank').slice(0, 300).map((l) => {
      const kind = l.kind === 'scene' ? 'scene' : l.kind === 'dlg' ? 'dlg' : l.kind === 'narr' ? 'narr' : l.kind === 'cmd' ? 'cmd' : l.kind === 'meta' ? 'meta' : 'cmt';
      return `<div class="pline ${kind}"><span class="no">${String(l.n).padStart(3, ' ')}</span>
        <span class="k">${kind === 'scene' ? '场景' : kind === 'dlg' ? '对白' : kind === 'narr' ? '旁白' : kind === 'cmd' ? '指令' : kind === 'meta' ? '信息' : '注释'}</span>
        <span class="v">${esc(l.kind === 'scene' ? l.text : l.kind === 'dlg' ? l.speaker + '：' + l.text : l.text)}</span></div>`;
    }).join('') + (res.parsed.errors.length ? `<div class="pline err"><span class="no"></span><span class="k">错误</span><span class="v">${res.parsed.errors.map((e) => '第 ' + e.line + ' 行 ' + esc(e.message)).join('<br>')}</span></div>` : '');
    $('impUnknown').innerHTML = res.unknown.length
      ? res.unknown.map((u) => `<div class="kv"><span>第 ${u.line} 行</span><b>${esc(u.name)}</b></div>`).join('')
      : '<div class="empty">全部命中官方角色库</div>';
    renderImportStep3();
    setImportStep(2);
  }

  function renderImportStep3() {
    const imp = state.imp;
    if (!imp) return;
    const res = analyzeText(imp.text, imp.mode, { autofill: imp.autofill, bridge: imp.bridge });
    imp.final = res;
    const auto = res.rows.filter((r) => r.origin === 'auto').length;
    $('impGenSummary').innerHTML = `<div class="gs"><b>${res.rows.length}</b><span>指令行</span></div>
      <div class="gs"><b>${auto}</b><span>定式补全</span></div>
      <div class="gs"><b>${res.rows.filter((r) => r.cmd === 'Text').length}</b><span>台词/旁白</span></div>
      <div class="gs"><b>${res.rows.filter((r) => r.cmd === 'Character').length}</b><span>角色上场</span></div>
      <div class="gs"><b>${res.rows.filter((r) => r.cmd === 'Bgm').length}</b><span>BGM</span></div>
      <div class="gs"><b>${res.rows.filter((r) => r.cmd === 'End').length}</b><span>结束标记</span></div>`;
    const byRule = new Map();
    for (const r of res.rows) if (r.origin === 'auto') byRule.set(r.ruleId, (byRule.get(r.ruleId) || 0) + 1);
    $('impGenList').innerHTML = [...byRule.entries()].map(([id, n]) => {
      const rule = (globalThis.FanRules.RULE_BY_ID.get(id) || {});
      return `<div class="kv"><span>${esc(rule.title || id)}</span><b>${n} 行 · ${esc(id)}</b></div>`;
    }).join('') || '<div class="empty">没有定式补全（文本自带完整演出）</div>';
    const issues = idioms.check(res.rows, res.scenes, res.parsed);
    const errs = issues.filter((x) => x.level === 'err');
    $('impPrecheck').innerHTML = errs.length
      ? errs.map((x) => `<div class="kv bad"><span>文本第 ${x.line || '—'} 行</span><b>${esc(x.msg)}</b></div>`).join('')
      : '<div class="ok-line">✓ 没有阻塞错误，可生成到指令表</div>';
  }

  function applyImport() {
    const imp = state.imp;
    if (!imp || !imp.final) return;
    const f = imp.final;
    const firstScene = (f.scenes || []).find((s) => s.title && s.title !== '开场');
    state.title = imp.parsed.meta.title || (firstScene ? firstScene.title : '未命名');
    state.meta.author = imp.parsed.meta.author || state.meta.author;
    state.source = imp.text;
    state.mode = imp.mode;
    state.parsed = imp.parsed;
    state.scenes = f.scenes;
    state.rows = f.rows;
    state.sel = 0;
    state.previewRow = 0;
    state.seq = state.rows.length;
    state.dirty = false;
    closeOverlay('ovImport');
    recompute();
    refreshAll();
    selectRow(firstTextRow(state.rows, 0));
    say('已生成 ' + state.rows.length + ' 条指令行（定式补全 ' + f.rows.filter((r) => r.origin === 'auto').length + ' 行）');
  }

  /* ================= 定式库 / 帮助 ================= */
  function renderRules() {
    const rows = globalThis.FanRules.RULES.map((r) => `<tr>
      <td><span class="fs-chip ${r.cat === '音频' ? 'teal' : r.cat === '立绘' ? 'violet' : 'amber'}">${esc(r.cat)}</span></td>
      <td><b>${esc(r.title)}</b><div class="ev">${esc(r.ev)}</div></td>
      <td>${esc(r.trigger)}</td><td>${esc(r.action)}</td>
      <td><span class="conf ${r.conf === '高' ? 'hi' : ''}">${esc(r.conf)}</span></td><td class="mono">${esc(r.id)}</td></tr>`).join('');
    $('rulesTable').innerHTML = `<thead><tr><th>分类</th><th>规则与官方依据</th><th>触发</th><th>动作</th><th>置信度</th><th>ID</th></tr></thead><tbody>${rows}</tbody>`;
  }

  /* ================= 导出 ================= */
  function download(name, text, type) {
    const blob = new Blob([text], { type: type || 'application/json;charset=utf-8' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = name;
    document.body.appendChild(a);
    a.click();
    setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 1000);
  }
  function slug() { return String(state.title || '未命名').replace(/[\\/:*?"<>|\s]+/g, '_').slice(0, 48) || 'fanstage'; }

  function renderExport() {
    const stageJson = globalThis.FanExport.toStage(state.rows, { title: state.title, author: state.meta.author });
    const proj = globalThis.FanExport.toProject(state);
    const dsl = globalThis.FanExport.toDsl(state);
    const types = globalThis.FanExport.stats(stageJson.timeline);
    const issueN = state.issues.filter((x) => x.level === 'err').length;
    $('exportNote').textContent = '主产物：官方 stage.json（schema 3，可被 UtageStage 装载）';
    $('exportList').innerHTML = `
      <div class="exp-row">
        <div class="ic j">JSON</div>
        <div class="txt"><div class="t">官方 stage.json <span class="fs-chip teal">主产物</span></div>
          <div class="d">schema ${stageJson.schema} · ${stageJson.count} 行 · ${Object.entries(types).map(([k, v]) => k + ' ' + v).join(' / ')}</div>
          <div class="d">${issueN ? '⚠ 还有 ' + issueN + ' 个错误，建议先检查' : '可直接被官方 UtageStage 装载'}</div></div>
        <button class="fs-btn small" data-exp="stage">下载</button>
        <button class="fs-btn small ghost" data-copy="stage">复制</button>
      </div>
      <div class="exp-row">
        <div class="ic p">项目</div>
        <div class="txt"><div class="t">项目文件 .fanstage.json</div><div class="d">保留我的文本、全部指令行和来源标记，可再次导入本页继续改</div></div>
        <button class="fs-btn small" data-exp="project">下载</button>
        <button class="fs-btn small ghost" data-copy="project">复制</button>
      </div>
      <div class="exp-row">
        <div class="ic d">TXT</div>
        <div class="txt"><div class="t">DSL 文本 .txt</div><div class="d">回写成 @指令 语法（可被工坊/官方解析器读回）</div></div>
        <button class="fs-btn small" data-exp="dsl">下载</button>
        <button class="fs-btn small ghost" data-copy="dsl">复制</button>
      </div>
      <div class="exp-row">
        <div class="ic t">TXT</div>
        <div class="txt"><div class="t">台词本 .txt</div><div class="d">只导出人物台词与旁白，方便配音/校对</div></div>
        <button class="fs-btn small" data-exp="script">下载</button>
      </div>`;
    const payloads = {
      stage: () => [('FANSTAGE_' + slug() + '.stage.json'), JSON.stringify(stageJson, null, 2)],
      project: () => [('FANSTAGE_' + slug() + '.fanstage.json'), JSON.stringify(proj, null, 2)],
      dsl: () => [('FANSTAGE_' + slug() + '.txt'), dsl],
      script: () => [('FANSTAGE_' + slug() + '_台词本.txt'), scriptText()],
    };
    $('exportList').onclick = (ev) => {
      const b = ev.target.closest('[data-exp],[data-copy]');
      if (!b) return;
      const key = b.dataset.exp || b.dataset.copy;
      const [name, text] = payloads[key]();
      if (b.dataset.copy) {
        navigator.clipboard?.writeText(text).then(() => say('已复制到剪贴板')).catch(() => say('复制失败'));
      } else { download(name, text); say('已导出 ' + name); }
    };
  }
  function scriptText() {
    const out = ['《' + state.title + '》', ''];
    let scene = -1;
    for (const r of state.rows) {
      if (r.scene !== scene) {
        scene = r.scene;
        const s = state.scenes[scene];
        out.push('', '【' + ((s && s.title) || '场景 ' + (scene + 1)) + '】');
      }
      if (r.cmd === 'Text') out.push(r.narration ? '（' + r.text + '）' : r.speaker + '：' + r.text);
    }
    return out.join('\n') + '\n';
  }

  /* ================= 存储 ================= */
  function saveProject() {
    const proj = globalThis.FanExport.toProject(state);
    try {
      localStorage.setItem(LS_KEY, JSON.stringify(proj));
      state.dirty = false;
      say('已保存到浏览器本地');
    } catch (e) { say('保存失败：' + e.message); }
  }
  function openProject() {
    let raw = null;
    try { raw = localStorage.getItem(LS_KEY); } catch (_) {}
    if (!raw) { say('本地还没有保存的项目'); return; }
    try {
      const p = JSON.parse(raw);
      loadProjectData(p);
      say('已打开本地项目');
    } catch (e) { say('打开失败：' + e.message); }
  }
  function loadProjectData(p) {
    if (!p || p.kind !== 'gf2-fanstage-project') { say('不是 FANSTAGE 项目文件'); return; }
    state.title = p.title || '未命名';
    state.meta = { author: (p.meta && p.meta.author) || '二创' };
    state.source = (p.source && p.source.text) || '';
    state.mode = (p.source && p.source.mode) || 'plain';
    state.parsed = state.source ? FanParse.parse(state.source, state.mode) : { lines: [], beats: [], scenes: [], meta: {}, errors: [], warns: [] };
    state.scenes = (p.scenes || []).map((s) => ({ index: s.index, title: s.title, line: s.line || 0 }));
    state.rows = (p.rows || []).map(normalizeRow);
    state.seq = state.rows.length;
    state.sel = 0; state.previewRow = 0; state.playing = false;
    recompute();
    refreshAll();
    selectRow(firstTextRow(state.rows, 0));
  }

  /** 通用打开：项目文件 / 官方 stage.json 都能吃。 */
  function openAnyJson(obj) {
    if (obj && obj.kind === 'gf2-fanstage-project') { loadProjectData(obj); say('已打开项目文件'); return; }
    if (obj && (Array.isArray(obj.timeline) || Array.isArray(obj))) { loadStageData(obj); return; }
    say('无法识别的 JSON（需要 FANSTAGE 项目或官方 stage.json）');
  }

  /** 回读官方 stage.json：丢给舞台预览/检查，验证导出物能被同一套指令行驱动。 */
  function loadStageData(stage) {
    const res = globalThis.FanExport.fromStage(stage);
    if (!res.rows.length) { say('stage.json 里没有可识别的指令行'); return; }
    state.title = res.title || '回读的 stage';
    state.meta.author = res.author || '二创';
    state.mode = 'dsl';
    state.rows = res.rows.map(normalizeRow);
    state.rows.forEach((r) => { r.scene = 0; });
    state.scenes = [{ index: 0, title: state.title, line: 0 }];
    state.source = globalThis.FanExport.toDsl(state);
    state.parsed = FanParse.parse(state.source, 'dsl');
    state.seq = state.rows.length;
    state.sel = 0; state.previewRow = 0; state.playing = false;
    recompute();
    refreshAll();
    selectRow(firstTextRow(state.rows, 0));
    say('已回读 stage.json：' + state.rows.length + ' 行' + (res.skipped.length ? '（P2 项已跳过：' + [...new Set(res.skipped)].join('/') + '）' : ''));
  }

  /* ================= 录制 ================= */
  const REC_VISUAL = new Set(['ChangeMessageWindow', 'Bg', 'BgOff', 'Character', 'CharacterOff', 'Bgm', 'StopBgm', 'Se', 'StopSe', 'Particle', 'ParticleOff']);
  function buildRecordRows() {
    let start = 0;
    let end = state.rows.length;
    if (state.rec.scope === 'scene') {
      const sc = sceneOfRow(state.sel);
      const si = sc ? sc.index : 0;
      const idxs = [];
      state.rows.forEach((r, i) => { if (r.scene === si) idxs.push(i); });
      if (idxs.length) { start = idxs[0]; end = idxs[idxs.length - 1] + 1; }
    } else if (state.rec.scope === 'cursor') {
      start = state.previewRow;
    }
    // 录制从场景/光标开始时，先补「台上已经存在的状态」：背景/立绘/BGM/环境音
    const prefix = state.rows.slice(0, start).filter((r) => REC_VISUAL.has(r.cmd));
    let rows = prefix.concat(state.rows.slice(start, end));
    rows = stage.linearize(rows, { choice: state.rec.choice });
    if (!rows.some((r) => r.cmd === 'End')) {
      const last = rows[rows.length - 1];
      rows.push(idioms.auto('End', {}, 'end.marker', { scene: last ? last.scene : 0 }));
    }
    return rows;
  }
  function recEstimate(rows) {
    return idioms.estimate(rows) + rows.filter((r) => r.cmd === 'Text').length * 0.35;
  }
  function renderRecord() {
    $$('#recScope .rec-opt').forEach((el) => el.classList.toggle('on', el.dataset.v === state.rec.scope));
    $$('#recPace .rec-opt').forEach((el) => el.classList.toggle('on', Number(el.dataset.v) === state.rec.pace));
    $$('#recChoice .rec-opt').forEach((el) => el.classList.toggle('on', el.dataset.v === state.rec.choice));
    $$('#recIntro .rec-opt').forEach((el) => el.classList.toggle('on', el.dataset.v === state.rec.intro));
    const errs = state.issues.filter((x) => x.level === 'err');
    const warns = state.issues.filter((x) => x.level === 'warn');
    const rows = buildRecordRows();
    const est = recEstimate(rows);
    $('recEst').innerHTML = `<b>${fmtClock(est)}</b><span>预估时长 · ${rows.length} 行 · 留白 ${state.rec.pace}ms/字</span>`;
    $('recCheckList').innerHTML = [
      errs.length ? `<div class="rc bad">✕ ${errs.length} 个错误：${esc(errs[0].msg)}</div>` : '<div class="rc ok">✓ 没有阻塞错误</div>',
      state.rows.some((r) => r.cmd === 'Selection') ? '<div class="rc warn">! 选项会在录制时线性化为首项分支</div>' : '<div class="rc ok">✓ 没有选项分支</div>',
      state.rows.some((r) => r.cmd === 'End') ? '<div class="rc ok">✓ 结束标记存在</div>' : '<div class="rc warn">! 缺少结束标记（将自动补）</div>',
      `<div class="rc">i 实际录制交给仓库现有 recorder.js：先选「本标签页」，再自动播放</div>`,
    ].join('');
    $('btnRecStart').disabled = errs.length > 0;
    $('btnRecStart').style.opacity = errs.length ? '.45' : '';
  }

  function startRecord() {
    const errs = state.issues.filter((x) => x.level === 'err');
    if (errs.length) { say('先处理检查里的 ' + errs.length + ' 个错误'); return; }
    if (!stage || !stage.ready) { say('舞台还没就绪'); return; }
    const rows = buildRecordRows();
    const timeline = globalThis.FanExport.toTimeline(rows);
    const slug = 'FANSTAGE_' + String(state.title).replace(/[\\/:*?"<>|\s]+/g, '_').slice(0, 40);
    state.recording = true;
    closeOverlay('ovRecord');
    const targetPace = { perCharMs: Number(state.rec.pace) || 170, baseMs: 600, minMs: 1000, maxMs: 9000 };
    const session = globalThis.GF2Recorder.openRecorder({
      getStory: () => ({ plotId: slug, title: state.title || '二创剧情', category: '二创', group: 'FANSTAGE' }),
      restart: async () => {
        stage._load(timeline, slug);
        state.playing = false;
      },
      target: () => stage.makeRecTarget({ pace: targetPace }),
      setRate: (r) => {
        stage.player.rate = r;
        stage.U.rate = r;
        if (globalThis.StoryAudio) globalThis.StoryAudio.rate = r;
        state.rate = r;
        $('rateSel').value = String(r);
      },
      stageBox: $('stage-box'),
      stopPreviewPlay: () => { stage.stopAuto(); state.playing = false; },
      afterRestore: () => {
        state.recording = false;
        stage._load(globalThis.FanExport.toTimeline([]));
        doPreview(state.sel);
        updateTransport();
      },
      onPhase: (p) => {
        if (p === 'recording') setStatus('录制中…（Esc 结束）');
        if (p === 'done' || p === 'idle') setStatus('录制结束');
      },
    });
    if (!session) {
      state.recording = false;
      say('已有录制会话在进行');
      return;
    }
    setStatus('录制面板已打开：选「本标签页」后开始');
  }

  /* ================= 总刷新 ================= */
  function refreshAll() {
    if (!data) return;
    recompute();
    renderMeta();
    renderSource();
    renderBoard();
    renderGrid();
    renderLatestSourceTab();
    renderHud();
    updateTransport();
    renderChecks();
    renderAssist();
    renderAssets();
    if (state.rightTab === 'check') renderChecks();
  }
  function renderLatestSourceTab() {
    const isText = state.srcTab === 'text';
    $('srcText').style.display = isText ? '' : 'none';
    $('srcBoard').style.display = isText ? 'none' : '';
    $('srcTabText').classList.toggle('on', isText);
    $('srcTabBoard').classList.toggle('on', !isText);
    if (!isText) renderBoard();
  }

  /* ================= 事件 ================= */
  function bindEvents() {
    $('btnImport').onclick = openImport;
    $('btnExport').onclick = () => { renderExport(); openOverlay('ovExport'); };
    $('btnRules').onclick = $('btnRules2').onclick = () => { renderRules(); openOverlay('ovRules'); };
    $('btnHelp').onclick = () => openOverlay('ovHelp');
    $('btnSave').onclick = saveProject;
    $('btnOpen').onclick = openProject;
    $('btnLoadStage').onclick = () => $('fileLoadStage').click();
    $('fileLoadStage').onchange = (ev) => {
      const file = ev.target.files && ev.target.files[0];
      ev.target.value = '';
      if (!file) return;
      const reader = new FileReader();
      reader.onload = () => {
        try { openAnyJson(JSON.parse(String(reader.result))); }
        catch (e) { say('JSON 解析失败：' + e.message); }
      };
      reader.readAsText(file);
    };
    $('btnRecord').onclick = () => { clearTimeout(previewTimer); renderRecord(); openOverlay('ovRecord'); };
    $('titleInput').onchange = (ev) => { state.title = ev.target.value.trim() || '未命名'; state.dirty = true; };
    $('btnCheck').onclick = () => switchRightTab('check');
    $('btnAutofill').onclick = () => adoptSuggestions(state.suggestions);
    $('btnOnlyIssues').classList.toggle('on', state.onlyIssues);
    $('btnOnlyIssues').onclick = () => { state.onlyIssues = !state.onlyIssues; $('btnOnlyIssues').classList.toggle('on', state.onlyIssues); renderGrid(); };
    $('btnViewArgs').onclick = () => { state.viewArgs = !state.viewArgs; $('btnViewArgs').classList.toggle('on', state.viewArgs); renderGrid(); };
    $('btnCollapseGrid').onclick = () => {
      state.gridCollapsed = !state.gridCollapsed;
      $('gridCol').classList.toggle('collapsed', state.gridCollapsed);
      document.body.classList.toggle('grid-collapsed', state.gridCollapsed);
      $('btnCollapseGrid').textContent = state.gridCollapsed ? '展开' : '收起';
      fitStage();
    };
    $('btnInsertRow').onclick = () => {
      const scene = state.rows[state.sel] ? state.rows[state.sel].scene : 0;
      const r = idioms.row('Wait', { sec: '1' }, { origin: 'manual', scene, sourceLine: state.rows[state.sel] ? state.rows[state.sel].sourceLine : 0 });
      state.rows.splice(state.sel + 1, 0, r);
      recompute(); refreshAll(); selectRow(state.sel + 1);
    };
    $('gridFilter').oninput = (ev) => { state.filter = ev.target.value.trim(); renderGrid(); };
    $('cgBody').onclick = (ev) => {
      const tr = ev.target.closest('tr[data-idx]');
      if (!tr) return;
      selectRow(Number(tr.dataset.idx));
    };
    $('srcText').onclick = (ev) => {
      const ln = ev.target.closest('.ln[data-line]');
      if (!ln) return;
      const line = Number(ln.dataset.line);
      const idx = state.rows.findIndex((r) => r.sourceLine === line);
      if (idx >= 0) { state.follow = true; $('btnFollow').classList.add('on'); selectRow(idx); }
    };
    $('srcBoard').onclick = (ev) => {
      const c = ev.target.closest('[data-scene]');
      if (!c) return;
      const idx = state.rows.findIndex((r) => r.scene === Number(c.dataset.scene));
      if (idx >= 0) selectRow(idx);
    };
    $('srcTabText').onclick = () => { state.srcTab = 'text'; renderLatestSourceTab(); };
    $('srcTabBoard').onclick = () => { state.srcTab = 'board'; renderLatestSourceTab(); renderBoard(); };
    $('btnFollow').onclick = () => { state.follow = !state.follow; $('btnFollow').classList.toggle('on', state.follow); };
    $('btnWide').onclick = () => toggleWide();
    $('tp-play').onclick = play;
    $('tpStart').onclick = () => selectRow(firstTextRow(state.rows, 0));
    $('tpEnd').onclick = () => selectRow(lastTextRow(state.rows));
    $('tpPrev').onclick = stepPrev;
    $('tpNext').onclick = stepNext;
    $('btnAuto').onclick = () => { if (state.playing) pause(); else play(); };
    $('rateSel').onchange = applyRate;
    $('btnMute').onclick = () => {
      const A = globalThis.StoryAudio;
      if (!A) return;
      const on = !A.enabled;
      A.setEnabled(on);
      $('btnMute').textContent = on ? '🔊 音频' : '🔇 静音';
      $('btnMute').classList.toggle('off', !on);
    };
    $('track').onclick = (ev) => {
      const rect = $('track').getBoundingClientRect();
      const ratio = clamp((ev.clientX - rect.left) / rect.width, 0, 1);
      const idx = clamp(Math.round(ratio * (state.rows.length - 1)), 0, state.rows.length - 1);
      selectRow(idx);
    };
    $('track').onmousemove = (ev) => {
      const rect = $('track').getBoundingClientRect();
      const ratio = clamp((ev.clientX - rect.left) / rect.width, 0, 1);
      const idx = clamp(Math.round(ratio * (state.rows.length - 1)), 0, state.rows.length - 1);
      const tip = $('trackTip');
      if (!state.rows[idx]) { tip.style.opacity = '0'; return; }
      tip.style.opacity = '1';
      tip.style.left = (ratio * 100) + '%';
      tip.textContent = '#' + (idx + 1) + ' ' + (state.rows[idx].cmd) + (state.rows[idx].cmd === 'Text' ? ' · ' + state.rows[idx].text.slice(0, 14) : '');
    };
    $('track').onmouseleave = () => { $('trackTip').style.opacity = '0'; };
    $$('#srcTabText, #srcTabBoard').forEach((b) => b.classList.toggle('on', b.id === 'srcTabText'));
    // 右侧 tabs
    $$('.fs-tabs .fs-tab').forEach((b) => {
      b.onclick = () => switchRightTab(b.dataset.rtab);
    });
    $('assetSearch').oninput = (ev) => { state.assets.q = ev.target.value.trim(); state.assets.limit = 40; renderAssets(); };
    $('btnAssetClear').onclick = () => { state.assets.q = ''; $('assetSearch').value = ''; renderAssets(); };
    // 导入弹层
    $('btnImpParse').onclick = doImportParse;
    $('btnImpBack').onclick = () => setImportStep(Math.max(1, state.imp.step - 1));
    $('btnImpNext').onclick = () => { renderImportStep3(); setImportStep(3); };
    $('btnImpGen').onclick = applyImport;
    $('btnSampleShowcase').onclick = () => fillImportSample('showcase');
    $('btnSampleDsl').onclick = () => fillImportSample('dsl');
    $('btnSamplePlain').onclick = () => fillImportSample('plain');
    if ($('btnShowcase')) $('btnShowcase').onclick = () => loadSample('showcase');
    $$('input[name="impmode"]').forEach((r) => r.onchange = () => {
      const mode = currentModeRadio().value;
      $('modeDsl').classList.toggle('on', mode === 'dsl');
      $('modePlain').classList.toggle('on', mode === 'plain');
    });
    $('optAutofill').onchange = () => { if (state.imp) state.imp.autofill = $('optAutofill').checked; };
    $('optBridge').onchange = () => { if (state.imp) state.imp.bridge = $('optBridge').checked; };
    // 录制弹层
    $$('#recScope .rec-opt').forEach((el) => el.onclick = () => { state.rec.scope = el.dataset.v; renderRecord(); });
    $$('#recPace .rec-opt').forEach((el) => el.onclick = () => { state.rec.pace = Number(el.dataset.v); renderRecord(); });
    $$('#recChoice .rec-opt').forEach((el) => el.onclick = () => { state.rec.choice = el.dataset.v; renderRecord(); });
    $$('#recIntro .rec-opt').forEach((el) => el.onclick = () => { state.rec.intro = el.dataset.v; renderRecord(); });
    $('btnRecStart').onclick = startRecord;
    // 快捷键
    window.addEventListener('keydown', (ev) => {
      const inField = /^(INPUT|TEXTAREA|SELECT)$/.test(ev.target.tagName) || ev.target.isContentEditable;
      if (ev.key === 'Escape') {
        if (state.wide) { state.wide = false; document.body.classList.remove('fs-wide'); return; }
        const open = $$('.fs-overlay.on').pop();
        if (open) { open.classList.remove('on'); return; }
      }
      if (inField) return;
      if (ev.code === 'Space') { ev.preventDefault(); play(); }
      else if (ev.key === 'ArrowLeft') { ev.preventDefault(); stepPrev(); }
      else if (ev.key === 'ArrowRight') { ev.preventDefault(); stepNext(); }
      else if (ev.key === 'Home') { ev.preventDefault(); selectRow(firstTextRow(state.rows, 0)); }
      else if (ev.key === 'End') { ev.preventDefault(); selectRow(lastTextRow(state.rows)); }
      else if ((ev.ctrlKey || ev.metaKey) && ev.key.toLowerCase() === 's') { ev.preventDefault(); saveProject(); }
      else if ((ev.ctrlKey || ev.metaKey) && ev.key.toLowerCase() === 'e') { ev.preventDefault(); renderExport(); openOverlay('ovExport'); }
      else if (ev.key.toLowerCase() === 'r' && !ev.ctrlKey && !ev.metaKey) { renderRecord(); openOverlay('ovRecord'); }
    });
    bindOverlayClosers();
  }

  function switchRightTab(tab) {
    state.rightTab = tab;
    $$('.fs-tabs [data-rtab]').forEach((b) => b.classList.toggle('on', b.dataset.rtab === tab));
    $$('.fs-right-pane').forEach((p) => p.classList.remove('on'));
    const pane = $({ assist: 'paneAssist', check: 'paneCheck', asset: 'paneAsset' }[tab]);
    if (pane) pane.classList.add('on');
    if (tab === 'check') renderChecks();
    if (tab === 'asset') renderAssets();
  }
  function toggleWide() {
    state.wide = !state.wide;
    document.body.classList.toggle('fs-wide', state.wide);
    setTimeout(fitStage, 30);
  }

  /** 舞台 16:9 按容器实测尺寸锁定（纯 CSS 的 aspect-ratio + max-height 会压扁）。 */
  function fitStage() {
    const wrap = $('stageWrap');
    const box = $('stage-box');
    if (!wrap || !box) return;
    if (state.wide) {
      const vw = window.innerWidth, vh = window.innerHeight;
      let W = vw, H = W * 9 / 16;
      if (H > vh) { H = vh; W = H * 16 / 9; }
      box.style.width = Math.floor(W) + 'px';
      box.style.height = Math.floor(H) + 'px';
      return;
    }
    const availW = wrap.clientWidth - 20;
    const availH = wrap.clientHeight - 4;
    if (availW <= 0 || availH <= 0) return;
    let W = availW, H = W * 9 / 16;
    if (H > availH) { H = availH; W = H * 16 / 9; }
    box.style.width = Math.floor(W) + 'px';
    box.style.height = Math.floor(H) + 'px';
  }

  /* ================= 示例 / 启动 ================= */
  function loadSample(mode) {
    const S = globalThis.FANSTAGE_SAMPLES || {};
    const key = mode === 'plain' ? 'plain' : (mode === 'showcase' ? 'showcase' : 'dsl');
    const parseMode = key === 'plain' ? 'plain' : 'dsl';
    const text = S[key];
    if (!text) { say('示例未加载'); return; }
    // 直接走导入流程的最终态：省一步点击
    const res = analyzeText(text, parseMode, { autofill: true, bridge: true });
    const dfltTitle = key === 'plain' ? '归航（示例）' : (key === 'showcase' ? '全特效与口型检阅（67特效 + Live2D口型）' : '雨夜的重逢');
    state.title = res.parsed.meta.title || dfltTitle;
    state.meta.author = res.parsed.meta.author || (key === 'plain' ? '阿溯' : '二创');
    state.source = text;
    state.mode = parseMode;
    state.parsed = res.parsed;
    state.scenes = res.scenes;
    state.rows = res.rows;
    state.sel = 0; state.previewRow = 0; state.seq = state.rows.length;
    closeOverlay('ovImport');
    recompute();
    refreshAll();
    selectRow(firstTextRow(state.rows, 0));
    say('已载入示例（' + (parseMode === 'dsl' ? 'DSL' : '纯文本') + '）：' + state.title);
  }

  /** 导入弹层里的「载入示例」：只填文本 + 切模式，不立刻替换当前项目。 */
  function fillImportSample(mode) {
    const S = globalThis.FANSTAGE_SAMPLES || {};
    const key = mode === 'plain' ? 'plain' : (mode === 'showcase' ? 'showcase' : 'dsl');
    const parseMode = key === 'plain' ? 'plain' : 'dsl';
    const text = S[key];
    if (!text) { say('示例未加载'); return; }
    $('impText').value = text;
    $$('input[name="impmode"]').forEach((r) => { r.checked = r.value === parseMode; });
    $('modeDsl').classList.toggle('on', parseMode === 'dsl');
    $('modePlain').classList.toggle('on', parseMode === 'plain');
    say('已填入示例（' + (parseMode === 'dsl' ? 'DSL' : '纯文本') + '），点「解析文本」继续');
  }

  async function boot() {
    try {
      $('stLeft').textContent = '加载素材索引…';
      data = await loadFanData('data/fanstage/index.json');
      idioms = new globalThis.FanIdioms(data);
      ensureDatalists();
      stage = new globalThis.FanStage();
      stage.onEnd = () => {
        state.playing = false;
        updateTransport();
        setStatus('本段结束');
      };
      bindEvents();
      await stage.boot();
      // 连续播放时让高亮/源码/位置跟着 Utage 光标走（stage.onShot 传的是真实 timeline 下标）
      stage.player.onShot = (idx, source) => {
        if (source !== 'utage' || !state.playing) return;
        if (state.follow) {
          state.previewRow = idx;
          state.sel = idx;
          renderSource();
          renderGrid();
          renderHud();
        }
        updateTransport();
      };
      renderMeta();
      fitStage();
      new ResizeObserver(() => fitStage()).observe($('stageWrap'));
      window.addEventListener('resize', fitStage);
      // 首屏：优先恢复上次保存，否则载入内置 DSL 示例
      let restored = false;
      try {
        const raw = localStorage.getItem(LS_KEY);
        if (raw) { loadProjectData(JSON.parse(raw)); restored = true; }
      } catch (_) { /* 草稿损坏就当没有 */ }
      if (!restored) loadSample('showcase');
      setStatus('素材 ' + data.counts.backgrounds + ' 背景 / ' + data.counts.characters + ' 角色 / ' + data.counts.bgm + ' 曲 / ' + data.counts.se + ' 音效');
    } catch (e) {
      console.error(e);
      $('stLeft').textContent = '初始化失败：' + (e && e.message);
      $('stEngine').textContent = '○ 初始化失败';
      $('stEngine').className = '';
    }
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
  else boot();

  /* ================= 探针/调试入口（console 与 CDP 验收用） ================= */
  globalThis.FANSTAGE = {
    get state() { return state; },
    get data() { return data; },
    get stage() { return stage; },
    get voiceBank() { return voiceBank; },
    openVoiceTab() { state.assets.cat = 'voice'; state.assets.q = ''; const s = $('assetSearch'); if (s) s.value = ''; switchRightTab('asset'); return state.assets.cat; },
    analyze: analyzeText,
    loadText(text, mode, opts) {
      const res = analyzeText(text, mode, { autofill: true, bridge: true });
      state.title = res.parsed.meta.title || '未命名';
      state.meta.author = res.parsed.meta.author || '二创';
      state.source = text; state.mode = mode; state.parsed = res.parsed;
      state.scenes = res.scenes; state.rows = res.rows; state.seq = state.rows.length;
      recompute(); refreshAll(); selectRow(firstTextRow(state.rows, 0));
      return { rows: state.rows.length, scenes: state.scenes.length, issues: state.issues.length };
    },
    loadSample: (mode) => loadSample(mode),
    select: selectRow,
    preview: doPreview,
    play,
    pause,
    next: stepNext,
    prev: stepPrev,
    issues: () => state.issues,
    suggestions: () => state.suggestions,
    rows: () => state.rows,
    timeline: () => globalThis.FanExport.toTimeline(state.rows),
    buildStage: () => globalThis.FanExport.toStage(state.rows, { title: state.title, author: state.meta.author }),
    buildProject: () => globalThis.FanExport.toProject(state),
    buildDsl: () => globalThis.FanExport.toDsl(state),
    modelStateAt,
    openImport,
    recordRows: buildRecordRows,
    loadStage: loadStageData,
    openAnyJson,
    fitStage,
  };
})();
