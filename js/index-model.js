/* =========================================================
 * index-model.js —— index.html 的数据模型与工具层
 * shot/wire 模型（yuntu 语义）· 说话人显示名 · HTML 转义/toast · localStorage · 示例剧本 · Doc 撤销栈
 * 2026-09-25 从 index.html 内联脚本原样拆出（行为不变：经典脚本 + 全局作用域，
 * 探针依赖的 window._utage / player / UTAGE 等全局不受影响）。六模块按序加载：
 *   index-model → index-player → utage-stage → index-editor → index-inspector → index-boot
 * ========================================================= */
/* ============================================================
 * GF2 可编辑剧情模拟器
 * 预览 = 官方 AVG 窗口体系（真值：bundle 的 Adv.setting + 实机抓屏）
 * 壳层 = yuntu-avg 三栏 + 分区检查器
 * 数据 = yuntu wire shot
 * ============================================================ */

const CONTENT_TYPES = {
  1: {label: '旁白', hint: 'AVGWindowFull · 左侧大字', window: 'full'},
  2: {label: '底栏', hint: 'AVGWindow · 底部渐变', window: 'avg'},
  3: {label: '对白', hint: 'AVGWindow · 金色说话人', window: 'avg'},
  4: {label: '大字', hint: 'AVGWindowFull · 全高独白', window: 'full'},
  5: {label: '提示', hint: 'AVGNarrator · 墨绿旁白框', window: 'mono'},
};

const CHARACTERS = {
  1001: '帕斯卡', 1003: '苏尔', 1005: '克罗琦', 1007: '七花',
  1011: '桑朵莱希', 1020: '琴',
  2001: 'OTs-14', 2002: '梅兰妮', 2003: '六分仪', 2004: '幼熙',
  2005: '妮特', 9001: '指挥官', 9002: '教授',
};
const CHAR_PALETTE = {
  '帕斯卡': '#7ec8ff', '苏尔': '#ff8a6a', '克罗琦': '#c5a3ff',
  'OTs-14': '#b0b8c8', '梅兰妮': '#ffb4d8', '六分仪': '#8fd9c2',
  '幼熙': '#ffd27a', '指挥官': '#e8b84b', '教授': '#e8b84b',
  '妮特': '#8899aa', '默认': '#9ab',
};

function speakerNameOf(shot) {
  /* 动态名字牌：ShowLabel 模板含 `{}`（玩家昵称占位）时保留模板、运行时替换。
   * 3,095 个 stage 全量统计 24,118 行（旧实现回退到 CharacterLabel，76 行显示
   * 资源名 SoundOnly_02）。 */
  if (shot && shot.nameTemplate) return fillPlayerName(shot.nameTemplate);
  if (shot.speakerName) return fillPlayerName(shot.speakerName === 'bravo' ? '教授' : shot.speakerName);
  if (shot.speakerHeroId != null) return CHARACTERS[shot.speakerHeroId] || `#${shot.speakerHeroId}`;
  return '';
}

/* ---------- 玩家身份（指挥官性别 / 昵称） ----------
 * 官方剧本 675 行正文有 A/B 两份中文实值（他/她，A 男 B 女），当前 3,095 个 stage
 * 全量统计 839 行（含 CN 变体）；正文里还有 `{}` 昵称占位 102 行。性别沿用
 * #player-gender（localStorage `gf2-player-gender`），昵称默认「指挥官」，可用
 * localStorage `gf2-player-name` 或 URL `?name=` 覆盖。 */
const PLAYER_NAME_KEY = 'gf2-player-name';
function playerIdentity() {
  const out = { gender: 'male', name: '指挥官' };
  try {
    out.gender = localStorage.getItem('gf2-player-gender') === 'female' ? 'female' : 'male';
  } catch (_) {}
  try {
    const n = (localStorage.getItem(PLAYER_NAME_KEY) || '').trim();
    if (n) out.name = n;
  } catch (_) {}
  try {
    const q = new URLSearchParams(location.search);
    const g = q.get('gender');
    if (g) out.gender = /^f/i.test(g) ? 'female' : 'male';
    const n = q.get('name');
    if (n) out.name = n;
  } catch (_) {}
  return out;
}
function fillPlayerName(s) {
  return String(s ?? '').replace(/\{\}/g, playerIdentity().name);
}
/** 本镜正文：按玩家性别取 B 份（若有），再替换昵称占位。 */
function playerContent(shot) {
  const id = playerIdentity();
  const base = String((shot && shot.content) || '');
  const alt = String((shot && shot.contentAlt) || '');
  return fillPlayerName(id.gender === 'female' && alt ? alt : base);
}

function utageText(text) {
  return String(text ?? '').replace(/<\|>|\|/g, (mark) => mark === '|' ? '\n' : mark);
}

/* 剧情内的显示名。分镜栏要和实机一致 —— 不显示 SSR / 投放 这类工艺术语。
 * 优先 Utage CharacterSetting.NameText（幼熙SSR → 幼熙，覆盖 97.3% 的指令），
 * 查不到的再去掉品质/形态后缀做兜底。 */
function displaySpeaker(raw) {
  const s = String(raw == null ? '' : raw).trim();
  if (!s) return '';
  const U = globalThis.UTAGE;
  const hit = (U && U.displayName) ? U.displayName(s) : s;
  if (hit && hit !== s) return hit;
  return s.replace(/(SSR|SR|SP|UR)$/i, '').replace(/(投放|演出)$/, '') || s;
}

/** 说话人 ↔ 台上立绘名：对齐规则的**唯一源在 js/story-portrait.js**（导成
 *  globalThis.StoryPortraitNamesMatch，两页都载它，且 index 的加载顺序在它之后）。
 *  这里只留本层的别名 —— 原先下面还抄了一份 norm+includes 兜底，规则一变就静默分叉。 */
function namesMatchSpeaker(a, b) {
  return globalThis.StoryPortraitNamesMatch(a, b);
}

/** 官方 AVG：多立绘时把非说话者压暗。单人 / 旁白保留显式 isDark。 */
function applySpeakerDark(entries, speakerRaw) {
  const speaker = speakerRaw && !/^\d+$/.test(String(speakerRaw)) ? String(speakerRaw) : '';
  if (!speaker || entries.length < 2) return;
  for (const e of entries) e.apply(!namesMatchSpeaker(speaker, e.key));
}

function createShot(patch = {}) {
  return {
    contentType: 3, speakerHeroId: null, speakerName: '', speakerHeroPosId: 2,
    content: '', images: [], imgTween: [], heroFace: [],
    /* 音频槽位：audio.bgm / audio.se / voice —— 由 story-audio.js 消费 */
    audio: undefined, voice: undefined,
    ...patch,
  };
}

/* ---------- wire 模型（yuntu 语义） ---------- */
function normalizeScript(raw) {
  const isArray = Array.isArray(raw);
  let shots, wireToIndex, indexToWire;
  if (isArray) {
    shots = raw.map((s) => s ?? {});
    wireToIndex = new Map(shots.map((_, i) => [i + 1, i]));
    indexToWire = shots.map((_, i) => i + 1);
  } else {
    const keys = Object.keys(raw ?? {}).sort((a, b) => Number(a) - Number(b));
    shots = keys.map((k) => raw[k] ?? {});
    wireToIndex = new Map(keys.map((k, i) => [Number(k), i]));
    indexToWire = keys.map(Number);
  }
  const story = {format: isArray ? 'array' : 'map', shots, wireToIndex, indexToWire, firstIndex: 0};
  story.order = linearOrder(story);
  return story;
}
function toWireIndex(story, wire) {
  if (wire === null || wire === undefined) return null;
  const i = story.wireToIndex.get(Number(wire));
  return i === undefined ? null : i;
}
function nextIndexOf(story, index) {
  const shot = story.shots[index];
  if (!shot) return null;
  if (shot.nextId !== undefined && shot.nextId !== null) return toWireIndex(story, shot.nextId);
  if (story.format === 'map') {
    const direct = toWireIndex(story, story.indexToWire[index] + 1);
    if (direct != null) return direct;
    return index + 1 < story.shots.length ? index + 1 : null;
  }
  return index + 1 < story.shots.length ? index + 1 : null;
}
function isTerminal(story, index) {
  const shot = story.shots[index];
  if (!shot || shot.isEnd) return true;
  return nextIndexOf(story, index) === null;
}
function linearOrder(story) {
  const order = []; const seen = new Set();
  let index = story.firstIndex;
  while (index != null && index < story.shots.length && !seen.has(index)) {
    seen.add(index); order.push(index);
    index = nextIndexOf(story, index);
  }
  return order;
}
function serializeScript(story) {
  if (story.format === 'array') return story.shots;
  const out = {};
  story.shots.forEach((shot, i) => { out[String(story.indexToWire[i] ?? i + 1)] = shot; });
  return out;
}
function insertShot(story, index, shot) {
  story.shots.splice(index, 0, shot);
  if (story.format === 'array') {
    for (const s of story.shots) {
      if (s.nextId != null && Number(s.nextId) > index) s.nextId = Number(s.nextId) + 1;
      for (const o of s.branch ?? []) {
        if (o.jumpAct != null && Number(o.jumpAct) > index) o.jumpAct = Number(o.jumpAct) + 1;
      }
    }
    story.indexToWire.splice(index, 0, null);
  } else {
    const used = new Set(story.indexToWire.filter((w) => w != null));
    let w = 1; while (used.has(w)) w += 1;
    story.indexToWire.splice(index, 0, w);
  }
  return reindex(story);
}
function removeShot(story, index) {
  story.shots.splice(index, 1);
  story.indexToWire.splice(index, 1);
  if (story.format === 'array') {
    for (const s of story.shots) {
      if (s.nextId != null && Number(s.nextId) > index + 1) s.nextId = Number(s.nextId) - 1;
      for (const o of s.branch ?? []) {
        if (o.jumpAct != null && Number(o.jumpAct) > index + 1) o.jumpAct = Number(o.jumpAct) - 1;
      }
    }
  }
  return reindex(story);
}
function moveShot(story, from, to) {
  if (from === to) return story;
  const [shot] = story.shots.splice(from, 1);
  const [wire] = story.indexToWire.splice(from, 1);
  story.shots.splice(to, 0, shot);
  story.indexToWire.splice(to, 0, wire);
  return reindex(story);
}
function reindex(story) {
  if (story.format === 'array') story.indexToWire = story.shots.map((_, i) => i + 1);
  story.indexToWire = story.indexToWire.map((w, i) => w ?? i + 1);
  story.wireToIndex = new Map(story.indexToWire.map((w, i) => [Number(w), i]));
  story.order = linearOrder(story);
  return story;
}
function stripMarkup(text) {
  return String(text ?? '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/?[^>]+>/g, '')
    .replace(/\\n/g, '\n');
}
function splitPages(content) {
  return content ? String(content).split('<|>') : [];
}
function decorate(html) {
  return decorateTmp(html);
}

/* ---------- TMP 富文本（<size> / <color> / <b> / <i> / <br>） ----------
 * 剧本 Text 带 Unity TMP 标签：size 218 行、color 493 行、b/i 47 行（2026-11-19 复扫
 * 3,095 个 stage）。旧实现只认 color，`<size=20>` 会当未知标签被浏览器丢掉、字号不变，
 * 打字途中还要先显示裸文本（stripMarkup）打完才恢复样式。
 *
 * 字号真值：预制体 TMP 正文/旁白 fontSize=24（docs/prefabs/avg_ui/README.md），
 * `<size=N>` 是同一套 TMP 字号的绝对值 → 相对倍率 = N/24。真机有 1.2 倍 CJK 补正，
 * 父子同乘所以直接用 em 即可，窗口形态（full/cg/paper）不需要各写一套基准。
 * 颜色/粗斜体/换行照 TMP 语义；不认识的标签丢掉标签本身、保留其中文字（与 TMP 一致）。
 */
const TMP_BASE_SIZE = 24;
function parseTmpSegments(text) {
  const src = String(text ?? '').replace(/\\n/g, '\n');
  const out = [];
  let cur = { color: null, size: null, bold: false, italic: false, underline: false };
  const stack = [];
  const pushText = (s) => {
    if (!s) return;
    const parts = s.split('\n');
    parts.forEach((part, i) => {
      if (i > 0) out.push({ br: true });
      if (part) out.push({ text: part, ...cur });
    });
  };
  const re = /<(\/?)([a-zA-Z][a-zA-Z0-9]*)(?:=([^>]*))?>/g;
  let last = 0;
  let m;
  while ((m = re.exec(src))) {
    pushText(src.slice(last, m.index));
    last = re.lastIndex;
    const closing = m[1] === '/';
    const name = (m[2] || '').toLowerCase();
    const val = (m[3] || '').trim().replace(/^["']|["']$/g, '');
    if (name === 'br') {
      out.push({ br: true });
      continue;
    }
    if (closing) {
      if (stack.length) cur = stack.pop();
      continue;
    }
    stack.push(cur);
    cur = { ...cur };
    if (name === 'color' && val) {
      cur.color = val;
    } else if (name === 'size' && val) {
      const n = parseFloat(val);
      if (Number.isFinite(n) && n > 0) cur.size = n / TMP_BASE_SIZE;
    } else if (name === 'b' || name === 'bolder' || name === 'strong') {
      cur.bold = true;
    } else if (name === 'i' || name === 'em') {
      cur.italic = true;
    } else if (name === 'u' || name === 'link') {
      /* TMP 下划线段：`<u>`（`<u=#RRGGBB>` 的 TMP 语义只影响下划线色，这里把
       * 值当文字色沿用即可）——正文与日志都按 TMP 语义保留下划线（A-G11）。 */
      cur.underline = true;
      if (val) cur.color = val;
    }
  }
  pushText(src.slice(last));
  return out;
}
function tmpSegmentsText(segs) {
  let s = '';
  for (const g of segs) s += g.br ? '\n' : g.text;
  return s;
}
function tmpStyleHtml(g, inner) {
  let h = inner;
  if (g.underline) h = `<u>${h}</u>`;
  if (g.italic) h = `<i>${h}</i>`;
  if (g.bold) h = `<b>${h}</b>`;
  if (g.size) h = `<span style="font-size:${Number(g.size).toFixed(4)}em">${h}</span>`;
  if (g.color) h = `<span style="color:${escapeHtml(g.color)}">${h}</span>`;
  return h;
}
/** 按可见字符逐字揭示；换行算 1 个字符（与 stripMarkup 的 plain 计长一致）。 */
function tmpRender(segs, visible) {
  const total = Number.isFinite(visible) ? Math.max(0, Math.floor(visible)) : Infinity;
  let left = total;
  let html = '';
  for (const g of segs) {
    if (g.br) {
      if (left > 0) { html += '<br>'; left -= 1; }
      if (left <= 0) break;
      continue;
    }
    const take = left === Infinity ? g.text.length : Math.min(g.text.length, left);
    if (take > 0) html += tmpStyleHtml(g, escapeHtml(g.text.slice(0, take)));
    left -= take;
    if (left <= 0) break;
  }
  return html;
}
function decorateTmp(html) {
  return tmpRender(parseTmpSegments(html), Infinity);
}
function escapeHtml(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  })[c]);
}
function toast(msg) {
  const el = document.getElementById('toast');
  el.textContent = msg; el.classList.add('on');
  clearTimeout(toast._t);
  toast._t = setTimeout(() => el.classList.remove('on'), 1800);
}

/* ---------- 存储 ---------- */
/* ⚠ 键名里的 `ogas` 只是历史遗留字符串，改了会让所有本地草稿读不到（等于清空用户作品）。
 *    本项目已不依赖 ogas 站点，但这个值必须原样保留。 */
const LS_KEY = 'gf2-avg-project-v2-ogas';
function loadProject() {
  try { return JSON.parse(localStorage.getItem(LS_KEY) || 'null'); } catch { return null; }
}
function saveProject(data) { localStorage.setItem(LS_KEY, JSON.stringify(data)); }

/* ---------- Doc ---------- */
class Doc {
  constructor(story, title, sector) {
    this.story = story;
    this.meta = {title, sector};
    this.past = []; this.future = []; this.subs = [];
  }
  subscribe(fn) { this.subs.push(fn); }
  emit(e) { this.subs.forEach((f) => f(e)); }
  snapshot() {
    return JSON.stringify({story: serializeScript(this.story), meta: this.meta, format: this.story.format});
  }
  restore(json) {
    const data = JSON.parse(json);
    this.story = normalizeScript(data.story);
    if (data.format === 'array') this.story.format = 'array';
    this.meta = data.meta;
  }
  commit(label, fn) {
    this.past.push(this.snapshot());
    if (this.past.length > 80) this.past.shift();
    this.future = [];
    fn(this.story);
    reindex(this.story);
    this.emit({label});
  }
  patch(index, field, value, label = 'edit') {
    this.commit(label, (s) => { s.shots[index][field] = value; });
  }
  structure(fn, label = '结构') { this.commit(label, fn); }
  get canUndo() { return this.past.length > 0; }
  get canRedo() { return this.future.length > 0; }
  undo() {
    if (!this.past.length) return;
    this.future.push(this.snapshot());
    this.restore(this.past.pop());
    this.emit({label: 'undo'});
  }
  redo() {
    if (!this.future.length) return;
    this.past.push(this.snapshot());
    this.restore(this.future.pop());
    this.emit({label: 'redo'});
  }
}
