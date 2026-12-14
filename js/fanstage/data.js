/* =========================================================
 * js/fanstage/data.js —— 二创素材索引（data/fanstage/index.json）
 *
 * 索引由 tools/build_fanstage_index.py 从 cn-2d 的既有数据生成：
 *   backgrounds 597 · characters 472 · bgm 117 · se 1393 · fx 67 · voices 61,090
 * 页面只读索引；真正的贴图/音频仍由 UtageStage / StoryPortrait / StoryAudio 按官方路径加载。
 * ========================================================= */
(function (global) {
  'use strict';

  const NO_SPRITE_NAMES = new Set(['指挥官', '指挥官一形态', '我', '旁白', '旁白者', '画外音', '叙述']);

  class FanData {
    constructor(index) {
      this.raw = index;
      this.counts = index.counts || {};
      this.layers = index.layers || ['左', '中', '右', '前'];
      this.backgrounds = index.backgrounds || [];
      this.characters = index.characters || [];
      this.bgm = index.bgm || [];
      this.se = index.se || [];
      this.fx = index.fx || [];
      this.voiceSheets = index.voiceSheets || [];

      this.charByLabel = new Map();
      this.charByName = new Map();
      for (const c of this.characters) {
        this.charByLabel.set(c.label, c);
        if (!this.charByName.has(c.name)) this.charByName.set(c.name, []);
        this.charByName.get(c.name).push(c);
      }
      for (const arr of this.charByName.values()) {
        arr.sort((a, b) => scoreLabel(b.label) - scoreLabel(a.label) || b.patterns.length - a.patterns.length);
      }

      this.bgByName = new Map(this.backgrounds.map((b) => [b.name, b]));
      this.bgmByName = new Map(this.bgm.map((b) => [b.label, b]));
      this.fxByName = new Map(this.fx.map((f) => [f.name, f]));
      this.seById = new Map();
      this.seByPath = new Map();
      for (const s of this.se) {
        this.seById.set(String(s.id), s);
        this.seByPath.set(s.sheet + '/' + s.cue, s);
        if (!this.seByPath.has(s.cue)) this.seByPath.set(s.cue, s);
      }
    }

    /* ---------- 角色 ---------- */
    /** 说话人/角色名 → 官方 label 信息（label / NameText / Pattern / 是否有立绘）。 */
    resolveSpeaker(raw) {
      const name = String(raw == null ? '' : raw).trim();
      if (!name) return { known: false, input: name, label: '', name: '', patterns: [], sprite: false };
      let c = this.charByLabel.get(name);
      if (!c) {
        const list = this.charByName.get(name);
        if (list && list.length) c = list[0];
      }
      if (!c) {
        const base = name.replace(/(SSR|SR|R|NPC|SP|D68|形态|投放|战损|日常装|西装|礼服)$/i, '');
        const list = this.charByName.get(base);
        if (list && list.length) c = list[0];
      }
      if (!c) {
        // 「可露凯SSR」→「可露凯」的另一种写法：label 以名字开头
        for (const cand of this.characters) {
          if (cand.label.startsWith(name)) { c = cand; break; }
        }
      }
      if (!c) return { known: false, input: name, label: name, name, patterns: [], sprite: !NO_SPRITE_NAMES.has(name) };
      const sprite = c.sprite !== false && !NO_SPRITE_NAMES.has(c.name);
      return { known: true, input: name, label: c.label, name: c.name, patterns: c.patterns || [], sprite, fileType: c.fileType };
    }

    charInfo(label) { return this.charByLabel.get(label) || null; }
    charsByName(name) { return (this.charByName.get(String(name || '')) || []).slice(); }

    /* ---------- 背景 / BGM / SE / 特效 ---------- */
    bgInfo(name) { return this.bgByName.get(String(name || '')) || null; }
    bgmInfo(name) { return this.bgmByName.get(String(name || '')) || null; }

    /** Se 引用：数字 id / sheet/cue / 仅 cue 三种都能解。 */
    seInfo(ref) {
      const s = String(ref == null ? '' : ref).trim();
      if (!s) return null;
      return this.seById.get(s) || this.seByPath.get(s) || null;
    }
    fxInfo(name) { return this.fxByName.get(String(name || '')) || null; }

    /* ---------- 给资源面板用的检索 ---------- */
    searchBackgrounds(q, limit) {
      const s = String(q || '').toLowerCase();
      const out = [];
      for (const b of this.backgrounds) {
        if (!s || b.name.toLowerCase().includes(s)) out.push(b);
        if (limit && out.length >= limit) break;
      }
      return out;
    }
    searchCharacters(q, limit) {
      const s = String(q || '').toLowerCase();
      const out = [];
      for (const c of this.characters) {
        if (!s || c.label.toLowerCase().includes(s) || c.name.toLowerCase().includes(s)) out.push(c);
        if (limit && out.length >= limit) break;
      }
      return out;
    }
    searchBgm(q, limit) {
      const s = String(q || '').toLowerCase();
      const out = [];
      for (const b of this.bgm) {
        if (!s || b.label.toLowerCase().includes(s)) out.push(b);
        if (limit && out.length >= limit) break;
      }
      return out;
    }
    searchSe(q, limit) {
      const s = String(q || '').toLowerCase();
      const out = [];
      for (const x of this.se) {
        if (!s || x.cue.toLowerCase().includes(s) || x.sheet.toLowerCase().includes(s) || String(x.id).includes(s)) out.push(x);
        if (limit && out.length >= limit) break;
      }
      return out;
    }
    searchFx(q, limit) {
      const s = String(q || '').toLowerCase();
      const out = [];
      for (const f of this.fx) {
        if (!s || f.name.toLowerCase().includes(s)) out.push(f);
        if (limit && out.length >= limit) break;
      }
      return out;
    }
  }

  function scoreLabel(label) {
    if (/SSR$/.test(label)) return 3;
    if (/SR$/.test(label)) return 2;
    if (/(NPC|SP|投放|形态|战损|日常装|西装|礼服)$/.test(label)) return 1;
    return 0;
  }

  async function loadFanData(url) {
    const res = await fetch(url || 'data/fanstage/index.json', { cache: 'no-store' });
    if (!res.ok) throw new Error('素材索引加载失败：' + res.status);
    return new FanData(await res.json());
  }

  /**
   * 懒加载「角色默认语气词 / 拟声词」语音索引（data/fanstage/character_interjections.json）。
   * 由 tools/build_character_interjections.py 从官方 2,321 本剧本的 Text 行挖掘：
   * 只收「整句就是语气词/拟声词」且官方带语音、本地 wav 存在的行，按立绘 label 归档。
   * 返回 { doc, byLabel: Map<label, character>, counts: stats }。
   */
  async function loadVoiceBank(url) {
    const res = await fetch(url || 'data/fanstage/character_interjections.json', { cache: 'no-store' });
    if (!res.ok) throw new Error('语气词索引加载失败：' + res.status);
    const doc = await res.json();
    const byLabel = new Map();
    for (const c of doc.characters || []) byLabel.set(c.label, c);
    return { doc, byLabel, counts: doc.stats || {} };
  }

  global.FanData = FanData;
  global.loadFanData = loadFanData;
  global.loadVoiceBank = loadVoiceBank;
})(typeof window !== 'undefined' ? window : globalThis);
