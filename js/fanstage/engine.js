/* =========================================================
 * js/fanstage/engine.js —— 官方舞台接线（Player + UtageStage + 三件套）
 *
 * 与 index-boot.js 的初始化顺序保持一致（缺一项会静默降级）：
 *   await UTAGE.load() → StoryAudio.init() → StoryPortrait.attach/init()
 *   → new UtageStage(player) → window._utage = U
 *
 * 二创点位的特点：任意 timeline、没有官方页表、随时从某一行开始。
 * UtageStage 没有公开的按行 seek，所以「预览某一行」用状态重建：
 *   把该行之前的图形/音频指令拼成前缀（丢掉会停住的 Text），末尾接目标行；
 * 从某行开始连续播放则 = 前缀 + 该行到结尾（见 playFrom）。
 * ========================================================= */
(function (global) {
  'use strict';

  const VISUAL_CMDS = new Set(['ChangeMessageWindow', 'Bg', 'BgOff', 'Character', 'CharacterOff', 'Bgm', 'StopBgm', 'Se', 'StopSe', 'Particle', 'ParticleOff']);

  /** 裁剪前缀：已关闭的粒子与历史单次音效不重复回放，只保留跳转点仍生效的状态。 */
  function compactPrefix(rows, idx) {
    const out = [];
    const activeFx = [];
    const activeLoopSe = [];
    for (let i = 0; i < idx; i++) {
      const r = rows[i];
      if (!r || !VISUAL_CMDS.has(r.cmd)) continue;
      const a = r.args || {};
      if (r.cmd === 'Particle') {
        activeFx.push(r);
        continue;
      }
      if (r.cmd === 'ParticleOff') {
        const name = String(a.name || '');
        const layer = String(a.layer || 'EffectLayer');
        for (let k = activeFx.length - 1; k >= 0; k--) {
          const fn = String((activeFx[k].args && activeFx[k].args.name) || '');
          const fl = String((activeFx[k].args && activeFx[k].args.layer) || 'EffectLayer');
          if (!name || fn === name || fl === layer) activeFx.splice(k, 1);
        }
        continue;
      }
      if (r.cmd === 'Se') {
        if (String(a.loop || '').toUpperCase() === 'TRUE') activeLoopSe.push(r);
        continue;
      }
      if (r.cmd === 'StopSe') {
        const name = String(a.name || '');
        for (let k = activeLoopSe.length - 1; k >= 0; k--) {
          const sn = String((activeLoopSe[k].args && activeLoopSe[k].args.name) || '');
          if (!name || sn === name || sn.includes(name)) activeLoopSe.splice(k, 1);
        }
        continue;
      }
      out.push(r);
    }
    return out.concat(activeLoopSe, activeFx);
  }

  class FanStage {
    constructor() {
      this.ready = false;
      this.player = null;
      this.U = null;
      this.mode = 'idle';        // idle | preview | play
      this.rows = [];
      this.playing = false;
      this.ended = false;
      this.onEnd = null;
      this._recordPace = null;
    }

    async boot() {
      if (this.ready) return this;
      if (!global.UTAGE) throw new Error('utage-setting.js 未加载');
      await UTAGE.load();
      this.player = new Player();
      global.StoryAudio?.init?.();
      try { global.StoryAudio?.setGender?.('male'); } catch (_) {}
      if (global.StoryPortrait) {
        global.StoryPortrait.attach(document.getElementById('stage-charas'));
        global.StoryPortrait.playerRef = this.player;
        try { await global.StoryPortrait.init(); } catch (e) { console.warn('StoryPortrait.init', e); }
      }
      this.U = new UtageStage(this.player);
      this.U.onScenarioEnd = (payload) => {
        this.ended = true;
        this.playing = false;
        this.onEnd?.(payload);
      };
      window._utage = this.U;
      this.ready = true;
      return this;
    }

    /* ---------- 模型行 → timeline（页面播放与导出共用） ---------- */
    timelineOf(rows) {
      return global.FanExport.toTimeline(rows);
    }

    _load(timeline, book) {
      this.ended = false;
      try { this.player.playEnd = false; } catch (_) {}
      try { this.player.setAuto(false); } catch (_) {}
      this.player.clearAutoTimer?.();
      this.U.load({ timeline: timeline || [], book: book || 'FANSTAGE' });
    }

    /** 预览某一行：重建到该行为止的状态并停住（Text 行会打字到一半/等输入）。 */
    previewRow(rows, idx) {
      this.rows = rows;
      const target = rows[Math.max(0, Math.min(idx, rows.length - 1))];
      if (!target) return null;
      const prefixRows = compactPrefix(rows, idx);
      const tail = [];
      const item = global.FanExport.rowToTimeline(target, 0);
      if (item) {
        tail.push(item);
        if (target.cmd !== 'Text') {
          // 目标不是台词：应用完立刻挂一个长等待，让状态停在这一点
          tail.push({ row: item.row + 1, cmd: 'Wait', type: 'wait', sec: '3600', raw: { Command: 'Wait', Arg6: '3600' } });
        }
      } else {
        tail.push({ row: 1, cmd: 'Wait', type: 'wait', sec: '3600', raw: { Command: 'Wait', Arg6: '3600' } });
      }
      const tl = this.timelineOf(prefixRows).concat(tail);
      this._load(tl);
      this.mode = 'preview';
      this.playing = false;
      return { target, timeline: tl };
    }

    /** 从某一行开始连续播放：状态前缀 + 该行到结尾。 */
    playFrom(rows, idx, { auto = true } = {}) {
      this.rows = rows;
      const start = Math.max(0, Math.min(idx, rows.length - 1));
      const prefixRows = compactPrefix(rows, start);
      const tl = this.timelineOf(prefixRows).concat(this.timelineOf(rows.slice(start)));
      this._load(tl);
      this.mode = 'play';
      this.playing = !!auto;
      if (auto) this.player.setAuto(true);
      return tl;
    }

    /** 连续播放时推进一句；预览模式找不到 Utage 光标，改为找下一句台词重建。 */
    next(rows, selRow) {
      if (!this.U) return;
      if (this.mode === 'play') { this.U.next(); return; }
      const list = rows || this.rows;
      const from = Math.max(0, (selRow == null ? -1 : selRow));
      for (let i = from + 1; i < list.length; i++) {
        if (list[i].cmd === 'Text') return i;
      }
      return null;
    }

    setAuto(on) {
      this.playing = !!on;
      try { this.player.setAuto(!!on); } catch (_) {}
    }

    stopAuto() {
      this.playing = false;
      try { this.player.setAuto(false); } catch (_) {}
    }

    /* ---------- 舞台状态（给 HUD / 检查器） ---------- */
    stateOf(rows, idx) {
      const st = { bg: '', bgm: '', se: [], fx: [], chars: [], window: 'AVGWindow', speaker: '', text: '', narration: true };
      if (!this.U) return st;
      st.bg = this.U.bgName || '';
      st.window = this.U.windowMode || (this.player && this.player.windowMode) || 'AVGWindow';
      try { if (this.player?.refs?.win?.dataset?.bgm != null) st.bgm = this.player.refs.win.dataset.bgm; } catch (_) {}
      if (this.U.charas && this.U.charas.size) {
        for (const [name, ch] of this.U.charas) st.chars.push({ name, pos: ch.pos, expr: ch.expr });
      }
      try {
        const shot = this.player?.shots?.[0];
        if (shot) {
          st.speaker = shot.speakerName || '';
          st.narration = !st.speaker;
        }
      } catch (_) {}
      return st;
    }

    /* ---------- 录制：按句长留白的 AutoDriver target ----------
     * recorder.js 的 AutoDriver 每 90~150ms 调一次 advance；这里用「本页阅读停留」
     * 做闸门：新页第一次调用只登记到期时间，之后到点才真正 U.next()。
     * 这样不需要改 recorder.js，也天然支持「录制节奏 = 按文本长度留白」。 */
    makeRecTarget(opts) {
      opts = opts || {};
      const self = this;
      const pace = opts.pace || {};
      const baseMs = Number.isFinite(pace.baseMs) ? pace.baseMs : 700;
      const perCharMs = Number.isFinite(pace.perCharMs) ? pace.perCharMs : 170;
      const minMs = Number.isFinite(pace.minMs) ? pace.minMs : 1000;
      const maxMs = Number.isFinite(pace.maxMs) ? pace.maxMs : 9000;
      const state = { pageKey: null, dueAt: 0 };
      this._recordPace = state;
      const readMs = (chars) => Math.max(minMs, Math.min(maxMs, baseMs + chars * perCharMs));
      return {
        ended: () => !!(self.ended || (self.player && self.player.playEnd && !self.player.typing)),
        shotEnd: () => !(self.player && self.player.typing),
        choiceCount: () => document.querySelectorAll('#choices.on button.choice').length,
        advance: () => {
          const U = self.U;
          if (!U || U._scenarioEnded) return;
          if (self.player.typing) return;
          // wait / 特效门在跑：等它自己回来（不能被 AutoDriver 提前跳过）
          if (U._waitTimer) return;
          const pageKey = (self.player._pageShownAt || 0) + ':' + (U.cursor || 0) + ':' + (U._pendingSelection ? 's' : '');
          if (state.pageKey !== pageKey) {
            state.pageKey = pageKey;
            const chars = U._pendingSelection ? 0 : (self.player._pageChars || 0);
            state.dueAt = performance.now() + (chars ? readMs(chars) : 0) / (self.player.rate || 1);
            return;
          }
          if (performance.now() < state.dueAt) return;
          state.dueAt = 0;
          U.next();
        },
        chooseFirst: () => {
          const b = document.querySelector('#choices.on button.choice');
          if (!b) return false;
          const R = globalThis.GF2Recorder;
          if (R && R.autoClick) return R.autoClick(b);
          b.click();
          return true;
        },
      };
    }

    /** 录制前把选项分支线性化：只保留「首项可达」的那一支，保证 AutoDriver 不会绕圈。 */
    linearize(rows, opts) {
      opts = opts || {};
      const strategy = opts.choice || 'first';
      if (!rows.some((r) => r.cmd === 'Selection')) return rows.slice();
      // 目前只实现 first：保留第一项分支，跳到它的 Label 之前截断其余选项
      const out = [];
      const jumpTo = new Map();
      for (let i = 0; i < rows.length; i++) {
        const r = rows[i];
        if (r.cmd !== 'Selection') { out.push(r); if (r.cmd === 'Label') jumpTo.set(r.args.label, out.length - 1); continue; }
        // 收集整组
        const group = [r];
        let j = i + 1;
        while (j < rows.length && rows[j].cmd === 'Selection') { group.push(rows[j]); j += 1; }
        const first = group[0];
        // 组内其他选项丢弃；首项如果有锚点，把控制流直连过去
        if (strategy === 'first' || strategy === 'scripted') {
          if (first.args.label) {
            out.push({ id: 'lin-' + first.id, cmd: 'Jump', args: { label: first.args.label }, text: '', speaker: '', label: '',
              narration: false, window: '', voice: '', origin: first.origin, ruleId: 'choice.linearize',
              sourceLine: first.sourceLine, scene: first.scene, note: '录制线性化：直连首项分支' });
          }
        }
        i = j - 1;
      }
      return out;
    }
  }

  global.FanStage = FanStage;
})(typeof window !== 'undefined' ? window : globalThis);
