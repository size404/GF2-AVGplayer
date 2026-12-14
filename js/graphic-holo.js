/* Utage AddPrefabEffect renders a tinted RawImage and a second RawImage with
 * the named material. The active programs come from a52d0820cf9415076fd3dc706946411e
 * (UV_Effect_Base_Mask_Fast and UV_Effect_Base_Fast). */
(function (global) {
  'use strict';

  const scan = 'assets/fx/rules/SenCharEff_CommunStart_holo_02.png';
  const materials = {
    SenCharEff_CommunStart_holo_01: {
      mask: scan, maskST: [1, 5, 0, 0], maskPan: .03,
      noise: scan, noiseScale: 1, noisePan: [0, -.15], distortion: .06,
      brightness: 1, sfxScale: .25, contrast: 1,
    },
    SenCharEff_Plot_CommunStart_holo_02: {
      mask: 'assets/fx/png/mask_011x.png', maskST: [0, 40, .37, 0], maskPan: .008,
      noise: 'assets/fx/png/mask_021_4x.png', noiseScale: 7, noisePan: [.006, 0],
      distortion: .16, brightness: .5, sfxScale: .25, contrast: .6, plot: true,
    },
  };
  const linearByte = byte => ((byte / 255 + .055) / 1.055) ** 2.4;
  const COMM_LIGHT = [linearByte(108), linearByte(201), 1, 200 / 255];
  // 2.rdc EID 943 PS cb0[2]: exact linear RGBA for dimmed non-speaking comm portraits.
  const COMM_DARK = [0.006743, 0.045048, 0.135633, (200 / 255) * (210 / 255)];

  const vertex = `#version 300 es
    out vec2 vUv;
    void main(){
      vec2 p = vec2(float(gl_VertexID & 1), float(gl_VertexID >> 1));
      gl_Position = vec4(p * 2.0 - 1.0, 0.0, 1.0);
      vUv = p;
    }`;
  const fragment = `#version 300 es
    precision highp float;
    in vec2 vUv;
    out vec4 outColor;
    uniform sampler2D uMain, uMask, uNoise;
    uniform vec2 uNoisePan;
    uniform vec4 uFrameRect, uCrop, uMaskST, uCommColor, uMainColor;
    uniform float uTime, uMaskPan, uNoiseScale, uDistortion, uBrightness, uSfxScale, uContrast;
    uniform float uCloneFade, uAllowBleed, uGlitch, uGlitchX, uGlitchY, uRGB, uSpeed;
    uniform bool uPlot, uShowClone;

    float holoHash(float seed, float n) {
      vec2 p = fract(vec2(seed, n) * 0.1031);
      p += dot(p.xyx, p.yxx + 33.33);
      return fract((p.x + p.y) * p.x);
    }

    vec4 imageAt(vec2 uv) {
      if (uAllowBleed > 0.5 && (any(lessThan(uv, vec2(0.0))) || any(greaterThan(uv, vec2(1.0))))) {
        return vec4(0.0);
      }
      vec2 puv = uCrop.xy + clamp(uv, vec2(0.0), vec2(1.0)) * uCrop.zw;
      return texture(uMain, vec2(puv.x, 1.0 - puv.y));
    }

    vec3 srgb(vec3 c) {
      return mix(12.92 * c, 1.055 * pow(c, vec3(1.0 / 2.4)) - 0.055,
                 step(vec3(0.0031308), c));
    }

    void main(){
      vec2 uv = (vUv - uFrameRect.xy) / max(uFrameRect.zw, vec2(1e-5));
      if (uAllowBleed < 0.5 && (any(lessThan(uv, vec2(0))) || any(greaterThan(uv, vec2(1))))) discard;
      vec2 uvGlitch = uv;
      float g = uGlitch * uCloneFade;
      if (uShowClone && g > 0.5) {
        float t = uSpeed * uTime;
        float seed = floor(t);
        float slide = fract(t);
        for (int i = 0; i < 10; i++) {
          if (float(i) >= g) break;
          float n = float(i);
          float startV = holoHash(seed, 2345.0 + n);
          float endV = min(1.0, startV + holoHash(seed, 9035.0 + n) * 0.5);
          float startU = holoHash(seed, 4251.0 + n);
          float endU = min(1.0, startU + holoHash(seed, 6853.0 + n) * 0.5);
          float gx = holoHash(seed, 9625.0 + n) * uGlitchX - 0.5 * uGlitchX;
          float gy = holoHash(seed, 8477.0 + n) * uGlitchY - 0.5 * uGlitchY;
          if (uv.y >= startV && uv.y < endV && uv.x >= startU && uv.x < endU) {
            uvGlitch += vec2(gx * slide, gy);
          }
        }
      }
      vec4 baseSample = imageAt(uvGlitch);
      if (uShowClone && g > 0.5 && uRGB > 0.0001) {
        float seed = floor(uSpeed * uTime);
        vec2 roff = (vec2(holoHash(seed, 7205.0), holoHash(seed, 9545.0)) * 0.3 - 0.15) * uRGB;
        baseSample.r = imageAt(uvGlitch + roff).r;
        baseSample.b = imageAt(uvGlitch - roff).b;
      }
      vec4 base = baseSample * uCommColor;
      vec4 clone = vec4(0);
      if (uShowClone && uCloneFade > 0.001) {
        vec2 noiseUV = (uvGlitch + uNoisePan * uTime) * uNoiseScale;
        noiseUV.y = 1.0 - noiseUV.y;
        float noise = texture(uNoise, noiseUV).r;
        vec4 mainTex = imageAt(uvGlitch + noise * uDistortion);
        vec2 maskUV = (uvGlitch + vec2(0, uMaskPan * uTime)) * uMaskST.xy + uMaskST.zw;
        maskUV.y = 1.0 - maskUV.y;
        // Base_Fast reads red for opacity. Base_Mask_Fast reads alpha.
        float coverage = (uPlot ? mainTex.r : mainTex.a) * texture(uMask, maskUV).r;
        vec3 lit = max(mainTex.rgb * uBrightness * uSfxScale, vec3(0.0));
        vec3 graded = mix(vec3(0.0), pow(max(lit, vec3(1e-6)), vec3(uContrast)), greaterThan(lit, vec3(0.0)));
        clone.rgb = clamp(graded * uMainColor.rgb, 0.0, 1.0);
        clone.a = clamp((uPlot ? pow(coverage, uContrast) : coverage) * uMainColor.a, 0.0, 1.0) * uCloneFade;
      }
      // The shader pass uses SrcAlpha / OneMinusSrcAlpha for RGB. Resolve the
      // combined graphic to the browser's straight-alpha, sRGB canvas.
      float alpha = clamp(clone.a + base.a * (1.0 - clone.a), 0.0, 1.0);
      if (alpha < 0.0001) { outColor = vec4(0.0); return; }
      vec3 premul = clone.rgb * clone.a + base.rgb * base.a * (1.0 - clone.a);
      vec3 straight = clamp(premul / alpha, 0.0, 1.0);
      vec3 rgb = srgb(straight);
      // The browser blends in sRGB. Match black and white alpha endpoints.
      float luma = dot(rgb, vec3(0.2126, 0.7152, 0.0722));
      float aSrgb = clamp(mix(1.0 - srgb(vec3(1.0 - alpha)).r, srgb(vec3(alpha)).r, luma), 0.0, 1.0);
      outColor = vec4(rgb, aSrgb);
    }`;

  const images = new Map();
  function loadImage(url, cache = true) {
    if (cache && images.has(url)) return images.get(url);
    const img = new Image();
    img.src = url;
    const loaded = img.decode().then(() => img).catch((error) => {
      if (cache) images.delete(url);
      throw error;
    });
    if (cache) images.set(url, loaded);
    return loaded;
  }

  async function loadMips(url, levelZero) {
    const name = url.split('/').pop().replace(/\.png$/, '');
    const atlas = await loadImage(`assets/fx/mips/${name}-chain.png`).catch(() => null);
    if (!atlas) return null;
    const mips = [];
    let y = 0;
    for (let w = levelZero.width, h = levelZero.height; w > 1 || h > 1;) {
      w = Math.max(1, w >> 1);
      h = Math.max(1, h >> 1);
      mips.push(createImageBitmap(atlas, 0, y, w, h, { colorSpaceConversion: 'none' }));
      y += h;
    }
    return Promise.all(mips);
  }

  function texture(gl, unit, image, wrap, mips) {
    gl.activeTexture(gl.TEXTURE0 + unit);
    gl.bindTexture(gl.TEXTURE_2D, gl.createTexture());
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, unit > 0 ? gl.LINEAR_MIPMAP_LINEAR : gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    if (unit > 0) {
      const aniso = gl.getExtension('EXT_texture_filter_anisotropic')
        || gl.getExtension('MOZ_EXT_texture_filter_anisotropic')
        || gl.getExtension('WEBKIT_EXT_texture_filter_anisotropic');
      if (aniso) {
        const maxAniso = gl.getParameter(aniso.MAX_TEXTURE_MAX_ANISOTROPY_EXT);
        gl.texParameterf(gl.TEXTURE_2D, aniso.TEXTURE_MAX_ANISOTROPY_EXT, Math.min(16, maxAniso));
      }
    }
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, wrap);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, wrap);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.SRGB8_ALPHA8, gl.RGBA, gl.UNSIGNED_BYTE, image);
    mips?.forEach((mip, i) => {
      gl.texImage2D(gl.TEXTURE_2D, i + 1, gl.SRGB8_ALPHA8, gl.RGBA, gl.UNSIGNED_BYTE, mip);
      mip.close();
    });
    if (unit > 0 && !mips) gl.generateMipmap(gl.TEXTURE_2D);
  }

  global.mountGraphicHolo = function (parent, name, materialName, source, size, delay, opts = {}) {
    const material = materials[materialName];
    if (!material || !source) return null;
    const canvas = document.createElement('canvas');
    const gl = canvas.getContext('webgl2', { alpha: true, premultipliedAlpha: false, antialias: false });
    if (!gl) return null;

    const readyClass = opts.readyClass || 'fx-bg-holo-ready';
    const allowBleed = opts.allowBleed ? 1 : 0;
    canvas.className = opts.canvasClass || 'fx-bg-holo';
    canvas.dataset.target = name;
    canvas.dataset.material = materialName;
    let frame = 0;
    let destroyed = false;
    let cloneAt = 0;
    let fadeMs = Math.max(0, Number(opts.fadeMs) || 0);
    let dark = !!opts.dark;
    let glitchState = opts.glitch || null;
    let frameFn = typeof size === 'function' ? size : () => size;
    let uniformsReady = null;

    const applyUniformState = (u) => {
      if (!u || gl.isContextLost()) return;
      gl.useProgram(u.program);
      gl.uniform4fv(u.CommColor, dark ? COMM_DARK : COMM_LIGHT);
      const glOn = !!(glitchState && glitchState.enabled && glitchState.spec);
      const spec = glOn ? glitchState.spec : null;
      gl.uniform1f(u.Glitch, spec ? Math.max(0, Math.min(10, Number(spec.numbers) || 0)) : 0);
      gl.uniform1f(u.GlitchX, spec ? Number(spec.x) || 0 : 0);
      gl.uniform1f(u.GlitchY, spec ? Number(spec.y) || 0 : 0);
      gl.uniform1f(u.RGB, spec ? Number(spec.rgb) || 0 : 0);
      gl.uniform1f(u.Speed, spec ? Number(spec.speed) || 1 : 1);
    };

    const effect = {
      canvas,
      restart(seconds, nextFadeMs) {
        cloneAt = performance.now() + (Number(seconds) || 0) * 1000;
        if (nextFadeMs != null) fadeMs = Math.max(0, Number(nextFadeMs) || 0);
      },
      setDark(on) {
        dark = !!on;
        applyUniformState(uniformsReady);
      },
      setGlitch(spec, on) {
        glitchState = { spec: spec || null, enabled: !!on };
        applyUniformState(uniformsReady);
      },
      updateFrame(nextFn) {
        if (typeof nextFn === 'function') frameFn = nextFn;
      },
      reparent(next) {
        parent.classList.remove(readyClass);
        parent = next;
        parent.append(canvas);
        if (canvas.dataset.rendered) parent.classList.add(readyClass);
      },
      destroy() {
        if (destroyed) return;
        destroyed = true;
        cancelAnimationFrame(frame);
        gl.getExtension('WEBGL_lose_context')?.loseContext();
        parent.classList.remove(readyClass);
        if (parent._fxHolo === effect) delete parent._fxHolo;
        canvas.remove();
      },
    };
    effect.restart(delay);
    parent.append(canvas);

    Promise.all([loadImage(source, false), loadImage(material.mask), loadImage(material.noise)]).then(async ([main, mask, noise]) => {
      const [maskMips, noiseMips] = await Promise.all([loadMips(material.mask, mask), loadMips(material.noise, noise)]);
      if (destroyed || !parent.isConnected) {
        [...(maskMips || []), ...(noiseMips || [])].forEach(mip => mip.close());
        return;
      }
      const program = gl.createProgram();
      for (const [type, code] of [[gl.VERTEX_SHADER, vertex], [gl.FRAGMENT_SHADER, fragment]]) {
        const shader = gl.createShader(type);
        gl.shaderSource(shader, code);
        gl.compileShader(shader);
        if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(shader));
        gl.attachShader(program, shader);
        gl.deleteShader(shader);
      }
      gl.linkProgram(program);
      if (!gl.getProgramParameter(program, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(program));
      gl.useProgram(program);
      gl.pixelStorei(gl.UNPACK_COLORSPACE_CONVERSION_WEBGL, gl.NONE);
      const uniform = key => gl.getUniformLocation(program, `u${key}`);
      texture(gl, 0, main, gl.CLAMP_TO_EDGE);
      texture(gl, 1, mask, gl.REPEAT, maskMips);
      texture(gl, 2, noise, gl.REPEAT, noiseMips);
      const error = gl.getError();
      if (error !== gl.NO_ERROR) throw new Error(`AddEffect texture upload failed (${error})`);
      gl.uniform1i(uniform('Main'), 0);
      gl.uniform1i(uniform('Mask'), 1);
      gl.uniform1i(uniform('Noise'), 2);
      gl.uniform4fv(uniform('MaskST'), material.maskST);
      gl.uniform1f(uniform('MaskPan'), material.maskPan);
      gl.uniform2fv(uniform('NoisePan'), material.noisePan);
      gl.uniform1f(uniform('NoiseScale'), material.noiseScale);
      gl.uniform1f(uniform('Distortion'), material.distortion);
      gl.uniform1f(uniform('Brightness'), material.brightness);
      gl.uniform1f(uniform('SfxScale'), material.sfxScale ?? 1);
      gl.uniform1f(uniform('Contrast'), material.contrast);
      gl.uniform1i(uniform('Plot'), Boolean(material.plot));
      gl.uniform1f(uniform('AllowBleed'), allowBleed);
      // GetCharacterMeterial replaces the serialized RGBA with OEPNDOEIIFO.
      gl.uniform4fv(uniform('MainColor'), [.09, .46, .74, .78].map(value => value * 2 ** 2.2));
      uniformsReady = {
        program,
        CommColor: uniform('CommColor'),
        FrameRect: uniform('FrameRect'),
        Crop: uniform('Crop'),
        Time: uniform('Time'),
        ShowClone: uniform('ShowClone'),
        CloneFade: uniform('CloneFade'),
        Glitch: uniform('Glitch'),
        GlitchX: uniform('GlitchX'),
        GlitchY: uniform('GlitchY'),
        RGB: uniform('RGB'),
        Speed: uniform('Speed'),
      };
      applyUniformState(uniformsReady);

      const draw = (now) => {
        if (!parent.isConnected || gl.isContextLost()) { effect.destroy(); return; }
        const width = parent.clientWidth;
        const height = parent.clientHeight;
        if (width && height) {
          const lay = frameFn(main, width, height);
          const rect = Array.isArray(lay)
            ? [0.5 - 0.5 * lay[0], 0.5 - 0.5 * lay[1], lay[0], lay[1]]
            : (lay && lay.rect);
          const crop = (!Array.isArray(lay) && lay && lay.crop) || [0, 0, 1, 1];
          if (rect && rect[2] > 0 && rect[3] > 0) {
            const resolution = Math.min(devicePixelRatio || 1, 2, 2730 / width);
            const w = Math.max(1, Math.round(width * resolution));
            const h = Math.max(1, Math.round(height * resolution));
            if (canvas.width !== w) canvas.width = w;
            if (canvas.height !== h) canvas.height = h;
            gl.viewport(0, 0, w, h);
            gl.clear(gl.COLOR_BUFFER_BIT);
            gl.uniform4fv(uniformsReady.FrameRect, rect);
            gl.uniform4fv(uniformsReady.Crop, crop);
            gl.uniform1f(uniformsReady.Time, now / 1000);
            const active = now >= cloneAt;
            const cloneFade = !active ? 0 : (fadeMs > 0 ? Math.min(1, (now - cloneAt) / fadeMs) : 1);
            gl.uniform1i(uniformsReady.ShowClone, active);
            gl.uniform1f(uniformsReady.CloneFade, cloneFade);
            gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
            parent.classList.add(readyClass);
            canvas.dataset.rendered = 'true';
          }
        }
        frame = requestAnimationFrame(draw);
      };
      frame = requestAnimationFrame(draw);
    }).catch((error) => {
      effect.destroy();
      console.warn('[UtageStage] AddEffect material:', materialName, error);
    });
    return effect;
  };
})(globalThis);
