/* SoundOnly character prefabs use a layered panel and a voice-driven Wave child. */
(function (global) {
  'use strict';

  const TEXTURES = 'assets/avg_ui/Textures/';
  const image = (name) => 'Img_AVG_SoundOnly_' + name;
  const PANELS = {
    SoundOnly_02: [
      ['GrpBg', 300, 300],
      ['GrpBg/ImgBg', 300, 300, 0, 0, 'Shadow', 224 / 255],
      ['GrpBg/ImgShadow', 240, 240, 0, 0, 'Shadow1'],
      ['GrpRound', 230, 230],
      ['GrpRound/ImgDot', 240, 240, 6, 36, 'Dot1'],
      ['GrpRound/ImgRound1', 242, 242, 0, 0, 'Round1'],
      ['GrpRound/ImgRound2', 242, 242, 0, 0, 'Round2'],
      ['GrpRound/ImgRound3', 240, 240],
      ['GrpRound/ImgRound3/Img', 240, 240, 0, 0, 'Round3'],
      ['GrpRound/ImgRound4', 244, 244],
      ['GrpRound/ImgRound4/Img', 244, 244, 0, 0, 'Round4'],
      ['GrpRound/ImgDeco', 78, 10, 0, -22, 'Text', 0.8],
      ['GrpRound/ImgPic', 168, 70, 0, -30, 'Wave4'],
      ['GrpRound/ImgPic/Img01', 40, 40, -34.7, 15.6],
      ['GrpRound/ImgPic/Img02', 40, 40, -34.7, 15.6],
      ['GrpRound/GrpArrowR', 24, 30, -143],
      ['GrpRound/GrpArrowL', 24, 30, 143],
      ['Text', 154, 54],
    ],
    SoundOnly_03: [
      ['BG', 350, 350],
      ['Text', 104, 54, 0, -9],
    ],
  };
  for (const side of ['R', 'L']) {
    const group = 'GrpRound/GrpArrow' + side;
    for (let i = 0; i < 3; i++) {
      PANELS.SoundOnly_02.push([group + '/ImgArrow' + (i + 1), 24, 30, i * 10, 0, 'Arrow1']);
    }
  }

  const panelFile = (info) => {
    if (info?.FileType !== 'SoundOnly') return '';
    const name = String(info.FileName || '').split('/').pop().replace(/\.prefab$/i, '');
    return Object.hasOwn(PANELS, name) ? name : '';
  };
  const percent = (n, size) => (n * 100 / size) + '%';
  const clamp = (n, a, b) => Math.max(a, Math.min(b, n));
  let manifest;
  let voiceSelection;

  function loadClips() {
    if (!manifest) {
      manifest = fetch('data/animations/sound_only.json')
        .then((response) => response.ok ? response.json() : null)
        .then((data) => data?.clips || {})
        .catch(() => ({}));
    }
    return manifest;
  }

  function sample(keys, time) {
    const next = keys.findIndex(([at]) => at > time);
    if (next <= 0) return keys[next === 0 ? 0 : keys.length - 1][1];
    const [start, value, cubic = 0, quadratic = 0, linear = 0] = keys[next - 1];
    const dt = time - start;
    return ((cubic * dt + quadratic) * dt + linear) * dt + value;
  }

  class SoundOnlyPortrait {
    static prefab(info) { return panelFile(info); }

    static select(name, pattern) {
      const enabled = String(pattern || '').trim().toLowerCase() !== 'false';
      const token = global.StoryAudio?.voiceSourceToken() || 0;
      const current = voiceSelection?.name === name && voiceSelection.token === token ? token : 0;
      voiceSelection = enabled ? { name, before: token, token: current, pending: true } : null;
    }

    static reset() { voiceSelection = null; }

    constructor(slot, prefab) {
      this.slot = slot;
      this.prefab = prefab;
      this.size = prefab === 'SoundOnly_03' ? 350 : 300;
      this.layers = new Map();
      this.transition = [];
      this.idle = [];
      this.root = document.createElement('div');
      this.root.className = 'sound-only-panel';
      this.root.dataset.prefab = prefab;
      this.root.setAttribute('aria-hidden', 'true');
      this.layers.set('', { node: this.root, w: this.size, h: this.size });
      for (const part of PANELS[prefab]) this._addLayer(...part);
      if (prefab === 'SoundOnly_02') {
        this.layers.get('Text').node.textContent = '声道讯息';
        for (const name of ['Img01', 'Img02']) {
          this.layers.get('GrpRound/ImgPic/' + name).node.classList.add('sound-only-glow');
        }
      }
      const count = prefab === 'SoundOnly_03' ? 9 : 11;
      const waveWidth = count * 9 - 3;
      this.wave = this._addLayer('Wave', waveWidth, 80, prefab === 'SoundOnly_03' ? -1 : 0, 38);
      this.wave.className = 'sound-only-wave';
      this.bars = Array.from({ length: count }, () => {
        const bar = document.createElement('span');
        bar.style.width = percent(6, waveWidth);
        this.wave.append(bar);
        return bar;
      });
      this.wave.hidden = true;
      slot.visual.replaceChildren(this.root);
      this.clips = loadClips().then((clips) => clips[prefab] || {});
      this._updateWave();
    }

    _addLayer(path, w, h, x = 0, y = 0, sprite, alpha = 1) {
      const parent = this.layers.get(path.slice(0, Math.max(0, path.lastIndexOf('/'))));
      const node = document.createElement('div');
      node.dataset.soundLayer = 'Canvas/' + path;
      node.style.left = percent((parent.w - w) / 2 + x, parent.w);
      node.style.top = percent((parent.h - h) / 2 - y, parent.h);
      node.style.width = percent(w, parent.w);
      node.style.height = percent(h, parent.h);
      if (path === 'GrpRound/GrpArrowR') node.style.rotate = '180deg';
      if (sprite) {
        const img = document.createElement('img');
        img.alt = '';
        // The atlas exports trim the ring's transparent canvas. The full
        // textures keep the pivots aligned when the ring layers rotate.
        img.src = TEXTURES + image(sprite) + '.png';
        img.style.opacity = alpha;
        node.append(img);
      }
      const anchorX = path === 'GrpRound/GrpArrowR' ? -115 : path === 'GrpRound/GrpArrowL' ? 115 : 0;
      this.layers.set(path, { node, parent, w, h, anchorX });
      parent.node.append(node);
      return node;
    }

    layout(layer, info, designW, designH) {
      const slot = this.slot;
      const x = designW / 2 + (Number(layer.X) || 0) + (Number(info.X) || 0) + (Number(slot.localX) || 0);
      // The prefab root is at +540 design pixels in Unity's Y-up coordinates.
      const y = designH / 2 - ((Number(layer.Y) || 0) + (Number(info.Y) || 0)
        + 540 + (Number(slot.localY) || 0));
      const style = slot.el.style;
      style.left = percent(x - this.size / 2, designW);
      style.top = percent(y - this.size / 2, designH);
      style.width = percent(this.size, designW);
      style.height = percent(this.size, designH);
      style.bottom = 'auto';
    }

    _updateWave() {
      const selection = voiceSelection;
      const audio = global.StoryAudio;
      const token = audio?.voiceSourceToken() || 0;
      if (selection?.name === this.slot.name && selection.pending && token && token !== selection.before) {
        selection.token = token;
        selection.pending = false;
      }
      const selected = selection?.name === this.slot.name;
      const spectrum = selected && selection.token && audio?.voiceSpectrum(selection.token);
      this.wave.hidden = !selected || this.faded;
      if (!this.wave.hidden) {
        const center = (this.bars.length - 1) / 2;
        for (let i = 0; i < this.bars.length; i++) {
          const distance = Math.abs(i - center);
          const level = spectrum ? (spectrum[distance + 1] / 255) ** 3 * 0.55 ** distance : 0;
          this.bars[i].style.height = percent(level, 1);
        }
      }
      this.raf = requestAnimationFrame(() => this._updateWave());
    }

    _play(clip, rate, elapsed = 0) {
      const animations = [];
      if (!clip?.tracks?.length || !(clip.stopTime > 0)) return animations;
      const stop = clip.stopTime;
      for (const { path, property, keys } of clip.tracks) {
        const part = this.layers.get(path.replace(/^Canvas\//, ''));
        if (!part || !keys.every((axis) => axis.length)) continue;
        const times = new Set([0, stop, ...keys.flatMap((axis) => axis.map(([at]) => at))]);
        for (let step = 1; step / 60 < stop; step++) times.add(step / 60);
        const frames = [...times].filter((time) => time >= 0 && time <= stop).sort((a, b) => a - b)
          .map((time) => {
            const a = sample(keys[0], time);
            const frame = { offset: time / stop };
            if (property === 'opacity') frame.opacity = clamp(a, 0, 1);
            if (property === 'scale') frame.scale = a + ' ' + sample(keys[1], time);
            if (property === 'rotation') frame.rotate = -a + 'deg';
            if (property === 'x') frame.left = percent((part.parent.w - part.w) / 2 + part.anchorX + a, part.parent.w);
            if (property === 'y') frame.top = percent((part.parent.h - part.h) / 2 - a, part.parent.h);
            return frame;
          });
        const anim = part.node.animate(frames, {
          duration: clip.ms, iterations: clip.loop ? Infinity : 1, fill: 'both',
        });
        anim.playbackRate = rate;
        anim.currentTime = elapsed * rate;
        animations.push(anim);
      }
      return animations;
    }

    enter(slotDelay, rate) {
      const started = performance.now();
      const generation = this.generation = (this.generation || 0) + 1;
      this.faded = false;
      this.clips.then((clips) => {
        if (this.generation !== generation) return;
        for (const anim of [...this.transition, ...this.idle]) anim.cancel();
        const elapsed = performance.now() - started - slotDelay * 1000;
        this.transition = this._play(clips.FadeIn, rate, elapsed);
        this.idle = [...this._play(clips.Idle, rate, elapsed),
          ...this._play(clips.Idle02, rate, elapsed)];
      });
    }

    fadeOut(rate) {
      const started = performance.now();
      const generation = this.generation = (this.generation || 0) + 1;
      this.faded = true;
      this.clips.then((clips) => {
        if (this.generation !== generation) return;
        for (const anim of this.transition) anim.cancel();
        const clip = clips.FadeOut;
        const elapsed = performance.now() - started;
        this.transition = this._play(clip, rate, elapsed);
        if (!this.transition.length) {
          this.transition = [this.root.animate([{ opacity: 1 }, { opacity: 0 }], {
            duration: 333.3333 / rate, fill: 'forwards',
          })];
        }
        const d = this.slot.el.dataset;
        d.triggerState = 'FadeOut';
        d.triggerSource = clip ? 'exported-clip' : 'approx';
        d.triggerClip = clip?.name || 'Ani_' + this.prefab + '_FadeOut';
        d.triggerClipMs = String(clip?.ms ?? 333.3333);
        d.triggerMs = String(Math.round(Number(d.triggerClipMs) / rate * 1000) / 1000);
        d.triggerChannels = clip ? [...new Set(clip.tracks.map((track) => track.property))].join('+') : 'opacity';
        d.triggerCurve = clip ? 'exported' : 'approx';
      });
    }

    destroy() {
      this.generation = (this.generation || 0) + 1;
      cancelAnimationFrame(this.raf);
      for (const anim of [...this.transition, ...this.idle]) anim.cancel();
      if (voiceSelection?.name === this.slot.name) voiceSelection = null;
    }
  }

  global.StorySoundOnly = SoundOnlyPortrait;
})(globalThis);
