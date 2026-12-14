/* =========================================================
 * js/fanstage/export.js —— 模型 → 官方 timeline / stage.json / 项目 / DSL
 *
 * 导出的 stage.json 与 data/stages/<book>.json 同构（schema 3），
 * 字段名逐项对齐官方数据（见 _research 的 schema 抽样）：
 *   window(window) / bg(name,layer,fade,delay,ease) / chara(name,nameText,expr,pos,fade,delay,ease)
 *   text(label,name,speaker,text,voice,fadeOutTime,pageCtrl) / selection(label,text)
 *   label(label,begin) / jump(label) / end(fade,delay) …
 * ========================================================= */
(function (global) {
  'use strict';

  const WINDOW_NAMES = { AVGWindow: 'AVGWindow', AVGNarrator: 'AVGNarrator', AVGWindowFull: 'AVGWindowFull', AVGCg: 'AVGCg' };

  function str(v) { return v == null ? '' : String(v); }

  function rawOf(cmd, args) {
    const raw = { Command: cmd };
    const map = {
      Bg: { Arg1: 'name', Arg3: 'layer', Arg6: 'fade', Arg7: 'delay' },
      BgOff: { Arg1: 'name', Arg3: 'layer', Arg6: 'fade', Arg7: 'delay' },
      Character: { Arg1: 'name', Arg2: 'expr', Arg3: 'pos', Arg6: 'fade', Arg7: 'delay' },
      CharacterOff: { Arg1: 'name', Arg6: 'fade', Arg7: 'delay' },
      Bgm: { Arg1: 'name', Arg3: 'vol', Arg5: 'fadeOut', Arg6: 'fade' },
      StopBgm: { Arg6: 'fade', Arg7: 'delay' },
      Se: { Arg1: 'name', Arg2: 'loop', Arg3: 'vol', Arg5: 'fadeOut', Arg6: 'fade' },
      StopSe: { Arg1: 'name', Arg6: 'fade', Arg7: 'delay' },
      Particle: { Arg1: 'name', Arg3: 'layer', Arg5: 'scale', Arg7: 'delay' },
      ParticleOff: { Arg1: 'name', Arg3: 'layer', Arg7: 'delay' },
      Wait: { Arg6: 'sec' },
      ChangeMessageWindow: { Arg1: 'window' },
      Text: { Arg7: 'fadeOutTime' },
    };
    const m = map[cmd];
    if (m) for (const k of Object.keys(m)) {
      const v = args[m[k]];
      if (v !== '' && v != null) raw[k] = str(v);
    }
    return raw;
  }

  /** 模型行 → 官方 timeline item（页面播放与导出共用）。 */
  function rowToTimeline(row, index) {
    const a = row.args || {};
    const n = index + 1;
    const base = { row: n, cmd: row.cmd };
    switch (row.cmd) {
      case 'ChangeMessageWindow':
        return Object.assign(base, { type: 'window', window: WINDOW_NAMES[a.window] || a.window || 'AVGWindow', raw: rawOf('ChangeMessageWindow', a) });
      case 'Bg':
        return Object.assign(base, {
          type: 'bg', name: str(a.name), layer: a.layer || 'BgDefault',
          fade: str(a.fade), delay: str(a.delay || '0'), ease: str(a.ease || ''),
          raw: rawOf('Bg', a),
        });
      case 'BgOff':
        return Object.assign(base, {
          type: 'bg_off', name: str(a.name), layer: a.layer || 'BgDefault',
          fade: str(a.fade), delay: str(a.delay || '0'), ease: str(a.ease || ''),
          raw: rawOf('BgOff', a),
        });
      case 'Character':
        return Object.assign(base, {
          type: 'chara', custom: false,
          name: str(a.name), nameText: str(a.display || (row.display || '')),
          expr: str(a.expr), pos: a.pos || '中',
          x: '', y: '', fade: str(a.fade), delay: str(a.delay || ''), ease: str(a.ease || ''),
          raw: rawOf('Character', a),
        });
      case 'CharacterOff':
        return Object.assign(base, {
          type: 'chara_off', name: str(a.name), fade: str(a.fade), delay: str(a.delay || ''), ease: str(a.ease || ''),
          raw: rawOf('CharacterOff', a),
        });
      case 'Bgm':
        return Object.assign(base, {
          type: 'bgm', name: str(a.name), vol: str(a.vol || '1'),
          fadeOut: str(a.fadeOut || '0'), fade: str(a.fade), raw: rawOf('Bgm', a),
        });
      case 'StopBgm':
        return Object.assign(base, { type: 'bgm_off', fade: str(a.fade), delay: str(a.delay || '0'), raw: rawOf('StopBgm', a) });
      case 'Se':
        return Object.assign(base, {
          type: 'se', name: str(a.name), loop: str(a.loop), vol: str(a.vol || '1'),
          fadeOut: str(a.fadeOut || '0'), fade: str(a.fade || '0'), raw: rawOf('Se', a),
        });
      case 'StopSe':
        return Object.assign(base, { type: 'se_off', name: str(a.name), fade: str(a.fade), delay: str(a.delay || '0'), raw: rawOf('StopSe', a) });
      case 'Particle':
        return Object.assign(base, {
          type: 'particle', name: str(a.name), layer: a.layer || 'EffectLayer',
          scale: a.scale != null && a.scale !== '' ? Number(a.scale) : 1,
          fade: str(a.fade), delay: str(a.delay || '0'), ease: str(a.ease || ''),
          raw: rawOf('Particle', a),
        });
      case 'ParticleOff':
        return Object.assign(base, {
          type: 'particle_off', name: str(a.name), layer: a.layer || 'EffectLayer',
          fade: str(a.fade), delay: str(a.delay || '0'), stopType: str(a.stopType || ''),
          raw: rawOf('ParticleOff', a),
        });
      case 'Wait':
        return Object.assign(base, { type: 'wait', sec: str(a.sec || '1'), raw: rawOf('Wait', a) });
      case 'Text': {
        const label = str(row.label);
        const speaker = str(row.speaker);
        return Object.assign(base, {
          type: 'text', showLabel: '', label,
          name: speaker, nameTemplate: '', nameSrc: '', speaker,
          textId: '', text: str(row.text),
          voice: str(row.voice || ''), voice1: '',
          fadeOutTime: 0.5, pageCtrl: '', windowType: '', noGrayOut: '', viceSpeaker: '',
          window: str(row.window || ''), narration: !!row.narration,
          raw: rawOf('Text', {}),
        });
      }
      case 'Selection':
        return Object.assign(base, {
          type: 'selection', label: a.label ? '**' + a.label : '',
          textId: '', text: str(a.text), prefab: '', x: '', y: '',
          raw: { Command: 'Selection', Arg1: a.label ? '**' + a.label : '', Text: str(a.text) },
        });
      case 'Label':
        return Object.assign(base, {
          type: 'label', label: str(a.label), begin: false, rawLabel: '**' + str(a.label),
          raw: { Command: '**' + str(a.label) },
        });
      case 'Jump':
        return Object.assign(base, {
          type: 'jump', label: a.label ? '**' + a.label : '', exp: '', random: false,
          raw: { Command: 'Jump', Arg1: a.label ? '**' + a.label : '' },
        });
      case 'End':
        return Object.assign(base, { type: 'end', fade: 0, delay: 0, raw: { Command: 'EndScenario' } });
      default:
        return null;   // Note 等页面内部行不导出
    }
  }

  function toTimeline(rows) {
    const out = [];
    let n = 0;
    for (const r of rows) {
      const it = rowToTimeline(r, n);
      if (!it) continue;
      n += 1;
      it.row = n;
      out.push(it);
    }
    return out;
  }

  /** 导出官方 stage.json（schema 3）。 */
  function toStage(rows, meta) {
    const timeline = toTimeline(rows);
    const title = (meta && meta.title) || '未命名';
    const slug = String(title).replace(/[\\/:*?"<>|\s]+/g, '_').slice(0, 48) || 'fanstage';
    return {
      book: 'FANSTAGE_' + slug,
      plotId: 'FANSTAGE_' + slug,
      baseId: 'FANSTAGE_' + slug,
      region: 'fan',
      source: 'fanstage',
      schema: 3,
      count: timeline.length,
      timeline,
      meta: {
        title,
        author: (meta && meta.author) || '二创',
        generatedAt: new Date().toISOString(),
        generator: 'GF2 FANSTAGE',
      },
    };
  }

  /** 项目文件（可再次导入页面）。 */
  function toProject(state) {
    return {
      schema: 1,
      kind: 'gf2-fanstage-project',
      title: state.title,
      source: { mode: state.mode, text: state.source },
      rows: state.rows.map((r) => ({
        cmd: r.cmd, args: r.args, text: r.text, speaker: r.speaker, label: r.label,
        narration: !!r.narration, window: r.window || '', voice: r.voice || '',
        origin: r.origin, ruleId: r.ruleId || '', sourceLine: r.sourceLine || 0, scene: r.scene || 0, note: r.note || '',
      })),
      scenes: (state.scenes || []).map((s) => ({ index: s.index, title: s.title, line: s.line || 0 })),
      meta: { generatedAt: new Date().toISOString(), rules: (global.FanRules && global.FanRules.RULES.length) || 0 },
    };
  }

  /** 回写成 DSL 文本（可被 create.html 的语法解析器读回）。 */
  function toDsl(state) {
    const out = ['@标题 ' + (state.title || '未命名'), '@作者 ' + ((state.meta && state.meta.author) || '二创'), ''];
    let scene = -1;
    for (const r of state.rows) {
      if (r.scene !== scene) {
        scene = r.scene;
        const sc = (state.scenes || [])[scene];
        out.push('', '# ' + (sc && sc.title ? sc.title : '场景 ' + (scene + 1)), '');
      }
      const a = r.args || {};
      switch (r.cmd) {
        case 'ChangeMessageWindow': out.push('@窗口 ' + ({ AVGWindow: '对白', AVGNarrator: '旁白', AVGWindowFull: '全屏', AVGCg: 'CG' }[a.window] || '对白')); break;
        case 'Bg': out.push('@背景 ' + a.name + (a.fade ? ' ' + a.fade : '')); break;
        case 'BgOff': out.push('@关背景 ' + (a.fade || 1)); break;
        case 'Character': out.push('@角色 ' + (a.display || a.name) + ' ' + (a.pos || '中') + (a.expr ? ' ' + a.expr : '')); break;
        case 'CharacterOff': out.push('@下台' + (a.name ? ' ' + a.name : '')); break;
        case 'Bgm': out.push('@音乐 ' + a.name + (a.fade ? ' ' + a.fade : '')); break;
        case 'StopBgm': out.push('@停音乐 ' + (a.fade || 1)); break;
        case 'Se': out.push('@音效 ' + a.name + (a.loop === 'TRUE' ? ' loop' : '')); break;
        case 'StopSe': out.push('@停音效 ' + (a.name || '') + ' ' + (a.fade || 0.2)); break;
        case 'Particle': out.push('@特效 ' + a.name); break;
        case 'ParticleOff': out.push('@停特效' + (a.name ? ' ' + a.name : '')); break;
        case 'Wait': out.push('@等待 ' + (a.sec || 1)); break;
        case 'Label': out.push('@锚点 ' + a.label); break;
        case 'Jump': out.push('@跳转 ' + a.label); break;
        case 'Selection': out.push('@选项项 ' + (a.text || '') + (a.label ? ' -> ' + a.label : '')); break;
        case 'End': out.push('@结束'); break;
        case 'Text':
          if (r.narration) out.push('（' + r.text + '）');
          else {
            if (r.voice) out.push('@语音 ' + r.voice);
            out.push((r.speaker || '旁白') + '：' + r.text);
          }
          break;
        case 'Note': out.push('# ' + (a.text || '')); break;
        default: break;
      }
    }
    return out.join('\n') + '\n';
  }

  /** 官方 stage 的装载指标（用于导出前检查）。 */
  function stats(timeline) {
    const counts = {};
    for (const it of timeline) counts[it.type] = (counts[it.type] || 0) + 1;
    return counts;
  }

  /** 官方 stage.json → 页面指令行（回读/预览用；损失项会记在 skipped）。 */
  function fromStage(stage) {
    const rows = [];
    const skipped = [];
    const timeline = (stage && (stage.timeline || (Array.isArray(stage) ? stage : null))) || [];
    let seq = 0;
    const mk = (cmd, args, extra) => Object.assign({
      id: 'r' + (++seq), cmd, args: args || {}, text: '', speaker: '', label: '', narration: false,
      window: '', voice: '', origin: 'explicit', ruleId: '', sourceLine: 0, scene: 0, note: '',
    }, extra || {});
    for (const it of timeline) {
      const t = it.type;
      switch (t) {
        case 'window': rows.push(mk('ChangeMessageWindow', { window: it.window || 'AVGWindow' })); break;
        case 'bg': rows.push(mk('Bg', { name: it.name || '', layer: it.layer || 'BgDefault', fade: it.fade != null ? String(it.fade) : '', delay: it.delay, ease: it.ease })); break;
        case 'bg_off': rows.push(mk('BgOff', { name: it.name || '', layer: it.layer || 'BgDefault', fade: it.fade != null ? String(it.fade) : '' })); break;
        case 'chara': rows.push(mk('Character', { name: it.name || '', display: it.nameText || '', expr: it.expr || '', pos: it.pos || '中', fade: it.fade != null ? String(it.fade) : '', delay: it.delay, ease: it.ease })); break;
        case 'chara_off': rows.push(mk('CharacterOff', { name: it.name || '', fade: it.fade != null ? String(it.fade) : '' })); break;
        case 'bgm': rows.push(mk('Bgm', { name: it.name || '', vol: it.vol || '1', fadeOut: it.fadeOut || '0', fade: it.fade != null ? String(it.fade) : '' })); break;
        case 'bgm_off': rows.push(mk('StopBgm', { name: it.name || '', fade: it.fade != null ? String(it.fade) : '', delay: it.delay || '0' })); break;
        case 'se': rows.push(mk('Se', { name: it.name || '', loop: it.loop || '', vol: it.vol || '1', fadeOut: it.fadeOut || '0', fade: it.fade != null ? String(it.fade) : '0' })); break;
        case 'se_off': rows.push(mk('StopSe', { name: it.name || '', fade: it.fade != null ? String(it.fade) : '', delay: it.delay || '0' })); break;
        case 'particle': rows.push(mk('Particle', { name: it.name || '', layer: it.layer || 'EffectLayer', delay: it.delay || '0' })); break;
        case 'particle_off': rows.push(mk('ParticleOff', { name: it.name || '', layer: it.layer || 'EffectLayer', delay: it.delay || '0' })); break;
        case 'wait': rows.push(mk('Wait', { sec: it.sec != null ? String(it.sec) : '1' })); break;
        case 'text': rows.push(Object.assign(mk('Text', {}, {
          text: it.text || '',
          speaker: it.name || it.speaker || '',
          label: it.label || '',
          narration: !(it.name || it.speaker) ,
          voice: it.voice || '',
          window: it.window || '',
        }), {})); break;
        case 'selection': rows.push(mk('Selection', { text: it.text || '', label: String(it.label || '').replace(/^\*+/, '') })); break;
        case 'label': rows.push(mk('Label', { label: String(it.label || '').replace(/^\*+/, '') })); break;
        case 'jump': rows.push(mk('Jump', { label: String(it.label || '').replace(/^\*+/, '') })); break;
        case 'end': rows.push(mk('End', {})); break;
        default: skipped.push(t || '?'); break;      // tween/shake/zoom/item 等 P2 项
      }
    }
    return {
      rows,
      skipped,
      title: (stage && stage.meta && stage.meta.title) || (stage && stage.book) || '回读的 stage',
      author: (stage && stage.meta && stage.meta.author) || '',
    };
  }

  global.FanExport = { toTimeline, toStage, toProject, toDsl, fromStage, stats, rowToTimeline };
})(typeof window !== 'undefined' ? window : globalThis);
