/* AVG material programs reconstructed from their actual DXBC variants.
 * Evidence: _analyze/fx_dump/material_dxbc. No texture-name blend inference. */
(function (global) {
  'use strict';
  const FAMILY = {'particle-base':0,'uv-all':1,'dynamic':2,'base-mask':3};
  const VERTEX = `attribute vec2 aPosition;
    uniform vec4 uRect,uAtlas; uniform vec2 uViewport; uniform float uRotation;
    varying vec2 vUv;
    void main(){
      vec2 p=aPosition*uRect.zw;float c=cos(uRotation),s=sin(uRotation);
      p=mat2(c,s,-s,c)*p+uRect.xy;
      gl_Position=vec4(p.x/uViewport.x*2.0-1.0,1.0-p.y/uViewport.y*2.0,0.0,1.0);
      vUv=vec2(aPosition.x+.5,.5-aPosition.y)*uAtlas.xy+uAtlas.zw;
    }`;
  const FRAGMENT = `precision highp float;
    varying vec2 vUv;
    uniform sampler2D uMain,uTurb,uMask;
    uniform vec4 uMainST,uTurbST,uMaskST,uParticle,uColor,uPanner,uMaskPan,uCtl0,uCtl1,uCtl2,uCtl3,uWidth;
    uniform vec4 uCustom0,uCustom1;
    uniform float uFamily,uTime,uAlphaR,uUseMask,uUseTurb,uUseClip,uMainClamp,uRolloff,uSfxScale;
    void main(){
      vec2 uv;vec4 col;float alpha;
      if(uFamily<.5){
        uv=vUv*uMainST.xy+uMainST.zw+uPanner.xy*uTime;
        vec4 tex=texture2D(uMain,uv);
        col=tex*uParticle*uColor;
        col.rgb*=uCtl0.x*(1.0-uCtl0.y)*uSfxScale;
        col.a*=uCtl0.z;
      }else if(uFamily<1.5){
        // UVAll vertex program interpolates Custom1/2 towards material values.
        vec4 c1=mix(uCustom1,vec4(uPanner.xy*uTime,uCtl1.yz),uCtl1.x);
        vec4 c0=mix(uCustom0+vec4(0.,0.,0.,1.),vec4(1.,1.,uCtl1.w,1.),uCtl1.x);
        uv=vUv*uMainST.xy+uMainST.zw+c1.xy+(vUv-.5)*(c0.xy-1.0);
        vec2 tuv=vUv*uTurbST.xy+uTurbST.zw+uPanner.zw*uTime;
        float noise=uUseTurb>.5?texture2D(uTurb,tuv).r:1.;
        if(uUseTurb>.5)uv+=(noise-.5)*c1.w;
        if(uMainClamp>.5)uv=clamp(uv,0.,1.);
        vec4 tex=texture2D(uMain,uv);
        alpha=(uAlphaR>.5?tex.r:tex.a)*uParticle.a*uColor.a*uCtl0.z*uCtl0.w;
        if(uUseMask>.5)alpha*=texture2D(uMask,vUv*uMaskST.xy+uMaskST.zw).r;
        vec3 rgb=pow(max(tex.rgb,vec3(0.)),vec3(max(.01,uCtl0.y)))*uParticle.rgb*uColor.rgb*uCtl0.x*uSfxScale;
        if(uUseClip>.5){
          float den=1.-uCtl2.x;
          float edge=clamp((noise+1.-(c1.z*(c0.z+1.)-c0.z)*(2.-uCtl2.x)-uCtl2.x)/den,0.,1.);
          float core=clamp((noise+1.-c1.z*(c0.z+1.)*(2.-uCtl2.x)-uCtl2.x)/den,0.,1.);
          alpha*=edge;rgb=mix(rgb*uWidth.rgb*c0.w,rgb,core);
        }
        alpha=min(alpha,1.);
        if(alpha<min(uCtl2.y,uCtl2.z))discard;
        col=vec4(rgb,mix(alpha,1.,uCtl2.z));
      }else if(uFamily<2.5){
        vec2 tuv=(vUv+uPanner.zw*uTime)*uTurbST.xy+uTurbST.zw;
        float noise=texture2D(uTurb,tuv).r;
        if(noise+(1.-uCustom0.z)<.5)discard;
        uv=(vUv+uCustom0.xy+noise*uCustom0.w)*uMainST.xy+uMainST.zw;
        vec4 tex=texture2D(uMain,uv);
        col.rgb=pow(max(tex.rgb*uCtl0.x*uSfxScale,vec3(0.)),vec3(uCtl0.y))*uParticle.rgb*uColor.rgb;
        col.a=clamp(tex.a*uParticle.a*uColor.a*uCtl0.z,0.,1.);
      }else{
        vec2 tuv=(vUv+uPanner.zw*uTime)*uTurbST.xy+uTurbST.zw;
        float noise=texture2D(uTurb,tuv).r;
        if(noise+uCtl1.y<.5)discard;
        uv=(vUv+uPanner.xy*uTime+noise*uCtl1.z)*uMainST.xy+uMainST.zw;
        vec4 tex=texture2D(uMain,uv);
        vec2 muv=(vUv+uMaskPan.xy*uTime)*uMaskST.xy+uMaskST.zw;
        col.rgb=pow(max(tex.rgb*uCtl0.x*uSfxScale,vec3(0.)),vec3(max(.01,uCtl0.y)))*uParticle.rgb*uColor.rgb;
        col.a=tex.a*texture2D(uMask,muv).r*uParticle.a*uColor.a*uCtl0.z;
      }
      /* HDR 保色相滚降：按材质开关（_HDRRolloff>0.5 才生效，默认 0 = 逐通道
       * clamp，与 DXBC 探针期望一致）。历史教训（2026-11-20 D1）：无条件对全部族
       * 做「max 通道归一」会把 probe_material_dxbc 的 3 条 >1 通道期望值压低 17~30%
       * （ParticleBase/BaseMask/Dynamic）。需要保色相的图层应由数据侧显式打开。 */
      if(uRolloff>.5){
        float mx=max(col.r,max(col.g,col.b));
        if(mx>1.0)col.rgb/=mx;
      }
      gl_FragColor=col;
    }`;
  function curve(c, age, random = .5) {
    if (!c) return 0;
    if (c.c) return c.c[0]+(c.c[1]-c.c[0])*random;
    if(c.hermite?.length){
      const evaluate=keys=>{
        if(age<=keys[0][0])return keys[0][1];
        for(let i=1;i<keys.length;i++)if(age<=keys[i][0]){
          const a=keys[i-1],b=keys[i],dt=b[0]-a[0],t=(age-a[0])/(dt || 1);
          if(a[3]===null || b[2]===null)return a[1];
          return (2*t*t*t-3*t*t+1)*a[1]+(t*t*t-2*t*t+t)*dt*a[3]
            +(-2*t*t*t+3*t*t)*b[1]+(t*t*t-t*t)*dt*b[2];
        }
        return keys.at(-1)[1];
      };
      const max=evaluate(c.hermite),min=c.minHermite?.length?evaluate(c.minHermite):max;
      return (min+(max-min)*random)*(c.mul ?? 1);
    }
    if (!c.k?.length) return 0;
    let v=c.k[0][1];
    for(let i=1;i<c.k.length;i++){
      if(age<=c.k[i][0]){const a=c.k[i-1],b=c.k[i];v=a[1]+(b[1]-a[1])*(age-a[0])/(b[0]-a[0] || 1);return v*(c.mul ?? 1);}
      v=c.k[i][1];
    }
    return v*(c.mul ?? 1);
  }
  class FXMaterial {
    constructor(getImage) {
      this.getImage=getImage;this.textures=new Map();this.draws=0;this.scene={sfxScale:1};
      this.canvas=document.createElement('canvas');
      const gl=this.gl=this.canvas.getContext('webgl',{alpha:true,premultipliedAlpha:true,
        antialias:false,depth:false,preserveDrawingBuffer:true});
      if(!gl){this.error='WebGL unavailable';return;}
      this.srgb=gl.getExtension('EXT_sRGB');
      try{
        const compile=(type,source)=>{const s=gl.createShader(type);gl.shaderSource(s,source);gl.compileShader(s);
          if(!gl.getShaderParameter(s,gl.COMPILE_STATUS))throw new Error(gl.getShaderInfoLog(s));return s;};
        const p=this.program=gl.createProgram();gl.attachShader(p,compile(gl.VERTEX_SHADER,VERTEX));
        gl.attachShader(p,compile(gl.FRAGMENT_SHADER,FRAGMENT));gl.linkProgram(p);
        if(!gl.getProgramParameter(p,gl.LINK_STATUS))throw new Error(gl.getProgramInfoLog(p));
        gl.useProgram(p);const b=gl.createBuffer();gl.bindBuffer(gl.ARRAY_BUFFER,b);
        gl.bufferData(gl.ARRAY_BUFFER,new Float32Array([-.5,-.5,.5,-.5,-.5,.5,-.5,.5,.5,-.5,.5,.5]),gl.STATIC_DRAW);
        const at=gl.getAttribLocation(p,'aPosition');gl.enableVertexAttribArray(at);gl.vertexAttribPointer(at,2,gl.FLOAT,false,0,0);
        const names=['uRect','uAtlas','uViewport','uRotation','uMain','uTurb','uMask','uMainST','uTurbST','uMaskST',
          'uParticle','uColor','uPanner','uMaskPan','uCtl0','uCtl1','uCtl2','uCtl3','uWidth','uCustom0','uCustom1',
          'uFamily','uTime','uAlphaR','uUseMask','uUseTurb','uUseClip','uMainClamp','uRolloff','uSfxScale'];
        this.u=Object.fromEntries(names.map(n=>[n,gl.getUniformLocation(p,n)]));
        gl.uniform1i(this.u.uMain,0);gl.uniform1i(this.u.uTurb,1);gl.uniform1i(this.u.uMask,2);
      }catch(error){this.error=String(error);}
    }
    begin(rec) {
      if(this.error)return false;
      this.rec=rec;this.draws=0;
      const gl=this.gl,w=rec.canvas.width,h=rec.canvas.height;
      if(this.canvas.width!==w)this.canvas.width=w;if(this.canvas.height!==h)this.canvas.height=h;
      gl.useProgram(this.program);gl.viewport(0,0,w,h);gl.clearColor(0,0,0,0);gl.clear(gl.COLOR_BUFFER_BIT);
      gl.uniform2f(this.u.uViewport,rec.w,rec.h);gl.enable(gl.BLEND);
      return true;
    }
    texture(slot,unit) {
      const gl=this.gl;
      const key=slot?.tex || '#'+(slot?.default || 'white');
      let texture=this.textures.get(key);
      if(!texture){
        const img=slot?.tex && this.getImage(slot.tex);if(slot?.tex && !img)return false;
        texture=gl.createTexture();gl.bindTexture(gl.TEXTURE_2D,texture);
        let isRgba=true;
        if(img){
          const useSrgb=slot.colorSpace===1 && this.srgb;
          const format=useSrgb?this.srgb.SRGB_ALPHA_EXT:gl.RGBA;
          isRgba=!useSrgb;
          gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL,true);gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL,false);
          gl.texImage2D(gl.TEXTURE_2D,0,format,format,gl.UNSIGNED_BYTE,img);
        }else{
          const value=slot?.default==='black'?0:slot?.default==='gray'?128:255;
          gl.texImage2D(gl.TEXTURE_2D,0,gl.RGBA,1,1,0,gl.RGBA,gl.UNSIGNED_BYTE,new Uint8Array([value,value,value,255]));
        }
        const point=slot?.sampler?.m_FilterMode===0;
        const pot=!img || (!(img.width&(img.width-1)) && !(img.height&(img.height-1)));
        const useMip=!!(img && pot && !point && isRgba);
        if(useMip)gl.generateMipmap(gl.TEXTURE_2D);
        gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_MIN_FILTER,point?gl.NEAREST:(useMip?gl.LINEAR_MIPMAP_LINEAR:gl.LINEAR));
        gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_MAG_FILTER,point?gl.NEAREST:gl.LINEAR);
        const wrap=v=>!pot || v===1?gl.CLAMP_TO_EDGE:v===2?gl.MIRRORED_REPEAT:gl.REPEAT;
        gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_WRAP_S,wrap(slot?.sampler?.m_WrapU));
        gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_WRAP_T,wrap(slot?.sampler?.m_WrapV));
        this.textures.set(key,texture);
      }
      gl.activeTexture(gl.TEXTURE0+unit);gl.bindTexture(gl.TEXTURE_2D,texture);return true;
    }
    draw(L,q) {
      const raw=L.material?.raw;if(!raw || this.error)return false;
      const gl=this.gl,u=this.u,v=raw.values,slots=raw.textures,family=raw.family;
      // Texture upload mutates binding zero; select the unit before each upload.
      for(const [slot,unit] of [['_MainTex',0],['_TurbulenceTex',1],['_MaskTex',2]]){
        gl.activeTexture(gl.TEXTURE0+unit);if(!this.texture(slots[slot],unit))return false;
      }
      const f=(name,value)=>gl.uniform1f(u[name],value ?? 0);
      const vec=(name,value)=>gl.uniform4fv(u[name],value);
      const st=slot=>[slot?.scale?.x ?? 1,slot?.scale?.y ?? 1,slot?.offset?.x || 0,slot?.offset?.y || 0];
      vec('uMainST',st(slots._MainTex));vec('uTurbST',st(slots._TurbulenceTex));vec('uMaskST',st(slots._MaskTex));
      vec('uRect',[q.x,q.y,q.w,q.h]);f('uRotation',q.rotation || 0);
      const cols=L.cols || 1,rows=L.rows || 1,frame=q.frame || 0;
      vec('uAtlas',[1/cols,1/rows,(frame%cols)/cols,1-(Math.floor(frame/cols)+1)/rows]);
      const rgb=(q.particleColor || L.color || [1,1,1]).slice(0,3),gradientKeys=L.colorOL?.keys;
      if(!q.particleColor && gradientKeys?.length){
        const age=q.age || 0;
        let a=gradientKeys[0],b=gradientKeys[0],t=0;
        for(let i=1;i<gradientKeys.length;i++){
          b=gradientKeys[i];if(age<=b[0]){t=(age-a[0])/(b[0]-a[0] || 1);break;}a=b;
        }
        if(L.colorOL.mode===1)t=0;
        for(let j=0;j<3;j++)rgb[j]*=a[j+1]+(b[j+1]-a[j+1])*Math.max(0,Math.min(1,t));
      }
      vec('uParticle',[...rgb,q.alpha]);
      vec('uColor',family==='particle-base'?(v._FixColor || [1,1,1,1]):v._MainColor || [1,1,1,1]);
      const custom=[0,1].map(i=>(L.customData?.[i] || [null,null,null,null]).map(c=>curve(c,q.age || 0,q.random)));
      vec('uCustom0',custom[0]);vec('uCustom1',custom[1]);
      f('uFamily',FAMILY[family]);f('uTime',q.time || 0);
      const keys=L.material.keywords || [];
      f('uAlphaR',keys.includes('_ALPHAR_ON')?1:0);f('uUseMask',keys.includes('_USEMASK_ON')?1:0);
      f('uUseTurb',keys.includes('_USETURBULENCE_ON')?1:0);f('uUseClip',keys.includes('_USECLIP_ON')?1:0);
      f('uMainClamp',v._MainTexClamp);
      /* HDR 保色相滚降开关（见片元注释）；数据侧按材质写 `_HDRRolloff`，缺省 0。 */
      f('uRolloff',Number(v._HDRRolloff || 0));
      f('uSfxScale',Number.isFinite(Number(this.scene?.sfxScale)) ? Number(this.scene.sfxScale) : 1);
      if(family==='particle-base'){
        vec('uPanner',[v._MainTexPannerX || 0,v._MainTexPannerY || 0,0,0]);
        vec('uCtl0',[v._Brightness ?? 1,v._globeDayNightUse || 0,v._AdditionalAlpha ?? 1,0]);
      }else if(family==='uv-all'){
        vec('uPanner',[v._MainPannerX || 0,v._MainPannerY || 0,v._PowerU || 0,v._PowerV || 0]);
        vec('uCtl0',[v._Brightness ?? 1,v._Contrast ?? 1,v._Alpha ?? 1,v._AdditionalAlpha ?? 1]);
        vec('uCtl1',[v._ShaderMode ?? 1,v._Dissolve || 0,v._DistortPower || 0,v._EdgeWidth || 0]);
        vec('uCtl2',[v._Hardness || 0,v._CUTOUT ?? .5,v._DepthMode || 0,0]);
        vec('uWidth',v._WidthColor || [1,1,1,1]);
      }else{
        const dynamic=family==='dynamic';
        vec('uPanner',[v._MainTexPannerX || 0,v._MainTexPannerY || 0,
          dynamic?v._TurbulenceTexPannerX || 0:v._NormalTexPannerX || 0,
          dynamic?v._TurbulenceTexPannerY || 0:v._NormalTexPannerY || 0]);
        vec('uMaskPan',[v._MaskTexPannerX || 0,v._MaskTexPannerY || 0,0,0]);
        vec('uCtl0',[v._MainTexBrightness ?? 1,dynamic?v._MainTexPower ?? 1:v._MainTexContrast ?? 1,v._AdditionalAlpha ?? 1,0]);
        vec('uCtl1',[0,v._Dis ?? 1,v._UVEffectPower || 0,0]);
      }
      const b=raw.blend,factors=[gl.ZERO,gl.ONE,gl.DST_COLOR,gl.SRC_COLOR,gl.ONE_MINUS_DST_COLOR,
        gl.SRC_ALPHA,gl.ONE_MINUS_SRC_COLOR,gl.DST_ALPHA,gl.ONE_MINUS_DST_ALPHA,gl.SRC_ALPHA_SATURATE,gl.ONE_MINUS_SRC_ALPHA];
      gl.blendFuncSeparate(factors[b.srcBlend],factors[b.destBlend],factors[b.srcBlendAlpha],factors[b.destBlendAlpha]);
      gl.drawArrays(gl.TRIANGLES,0,6);this.draws++;return true;
    }
    flush(ctx) {
      if(!this.draws)return;
      ctx.save();ctx.globalAlpha=1;ctx.globalCompositeOperation='source-over';
      ctx.drawImage(this.canvas,0,0,this.rec.w,this.rec.h);ctx.restore();
      this.gl.clear(this.gl.COLOR_BUFFER_BIT);this.draws=0;
    }
  }
  global.FXMaterial=FXMaterial;
  FXMaterial.evaluateCurve=curve;
})(globalThis);
