/* Executes the forward DXBC programs translated by tools/compile_fx_dxbc.py.
 * Source register bindings remain attached to each program for review. */
(function(global){
  'use strict';
  const identity=()=>[1,0,0,0,0,1,0,0,0,0,1,0,0,0,0,1];
  const registry={programs:null,scene:null,error:null};
  registry.ready=Promise.all([
    fetch('data/fx/dxbc_programs.json').then(r=>{if(!r.ok)throw new Error('DXBC registry unavailable');return r.json();}),
    fetch('data/fx/scene.json').then(r=>r.json()),
  ]).then(([programs,scene])=>{registry.programs=programs;registry.scene=scene;return registry;}).catch(e=>{registry.error=String(e);});

  const POST_VS=`#version 300 es
    precision highp float;out vec2 uv;
    void main(){vec2 p=vec2((gl_VertexID<<1)&2,gl_VertexID&2);uv=p;gl_Position=vec4(p*2.-1.,0.,1.);}`;
  const POST_FS=`#version 300 es
    precision highp float;in vec2 uv;out vec4 color;uniform sampler2D image;
    uniform float exposure;uniform int linearOutput;uniform int resolveMode;uniform int tonemap;uniform float addPedestal;
    vec3 srgb(vec3 c){return mix(12.92*c,1.055*pow(max(c,vec3(0.)),vec3(1./2.4))-.055,step(vec3(.0031308),c));}
    void main(){vec4 p=texture(image,uv);float a=clamp(p.a,0.,1.);
      /* resolveMode 0 = 旧口径：按累计 alpha 取平均（LDR 近似的防饱和 hack）。
       * resolveMode 1/2 = 官方 HDR 相机口径：AVGCamera 是 RGBA16F、加色直接累加，
       * 输出端只做 linear→sRGB（不做 alpha 除法）。1=不乘 alpha（把光加到底图上，
       * 官方相机直出屏幕就是这个语义）；2=乘 alpha（预乘，画布内近似）。
       * resolveMode 3 = 「HDR 光效叠舞台」：缓冲里是线性 HDR 量级（通讯/全息类
       * 材质的 _MainColor×_MainTexBrightness 可到几百），按 HDR→显示口径
       * Reinhard + sRGB 后把 alpha 强制成 1；像素本身的 alpha 通道不参与成像
       * （官方这层 alpha 混合状态是 ZERO 不写 alpha，旧 resolveMode 0 会把它
       * 乘成 0）。合成端用 CSS mix-blend-mode: plus-lighter 直接加光。 */
      vec3 rgb;
      if(resolveMode==3){
        vec3 hdr=max(p.rgb,vec3(0.))*exposure;
        if(tonemap==1)hdr=hdr/(vec3(1.)+hdr);
        rgb=clamp(hdr,0.,1.);
        if(linearOutput==0)rgb=srgb(rgb);
        /* 8bit 输出加一点有序抖动：通讯闪光/数据线是平滑 HDR 渐变，直接截断会在
         * 暗部出现明显色带（实测 6~8 级台阶）。抖动幅度 0.5/255 不改变整体亮度。 */
        float dth=fract(sin(dot(gl_FragCoord.xy,vec2(12.9898,78.233)))*43758.5453)-.5;
        rgb=clamp(rgb+dth/255.,0.,1.);
        color=vec4(rgb,1.);return;
      }
      /* resolveMode 4 = D18b「官方 LDR RT 饱和模型」（2026-11-21）。取证：
       * _analyze/audit_20261120/D18-tonemap-evidence.md §6 —— 官方 AVG 显示端不存在
       * tonemap/exposure/LUT；CamerLeft/Middle/Right 以 m_HDR=1 渲染进
       * AVGRenderTexture{Left,Middle,Right}（1280×720、m_ColorFormat=8 ⇒ UNorm LDR、
       * m_SRGB=0 ⇒ 线性值直存），HDR 在写 RT 时被 saturate 钳到 [0,1]，
       * 显示端只做线性→sRGB。这里逐像素 rgb=clamp(rgb,0,1)（线性空间）
       * → round 到 1/255（8bit 线性量化）→ sRGB 输出；alpha 保留（RawImage 合成用）；
       * exposure/tonemap 不参与（官方 AVG 相机 post=0，无曝光/tonemap 后处理）。 */
      if(resolveMode>=4 && resolveMode<=6){
        vec3 lin=clamp(p.rgb,0.,1.);
        if(resolveMode==4)lin=floor(lin*255.+0.5)/255.;
        rgb=(linearOutput==0)?(resolveMode==5 && addPedestal>0. ? srgb(clamp(lin+addPedestal,0.,1.))-srgb(vec3(addPedestal)) : srgb(lin)):lin;
        // The additive pass carries the added light as premultiplied RGB.
        if(resolveMode==5){color=vec4(rgb,max(rgb.r,max(rgb.g,rgb.b)));return;}
        if(resolveMode==6){
          vec3 straight=clamp(a>0. ? p.rgb/a : vec3(0.),0.,1.);
          if(linearOutput==0){
            straight=srgb(straight);
            // The browser blends in sRGB. Match black and white alpha endpoints.
            float luma=dot(straight,vec3(.2126,.7152,.0722));
            a=mix(1.-srgb(vec3(1.-a)).r,srgb(vec3(a)).r,luma);
          }
          color=vec4(straight*a,a);return;
        }
        /* alpha 保留（官方 LDR RT 的 alpha 通道要参与 RawImage 合成）；写回的是
         * premultipliedAlpha:true 的 WebGL 画布，必须按预乘写 —— 非预乘写会被
         * canvas 复合按「rgb 已预乘」反解成 rgb/a，半透明像素整体偏亮。 */
        color=vec4(rgb*a,a);return;
      }
      if(resolveMode==0) rgb=a>0.?p.rgb/a:p.rgb; else rgb=p.rgb;
      rgb*=exposure;
      if(linearOutput==0)rgb=srgb(rgb);
      rgb=clamp(rgb,0.,1.);
      if(resolveMode==1) color=vec4(rgb,a);
      else if(resolveMode==2) color=vec4(rgb*a,a);
      else color=vec4(rgb*a,a);}`;
  const DEPTH_VS=`#version 300 es
    precision highp float;uniform vec4 rect;uniform float depth;
    void main(){vec2 a[6]=vec2[6](vec2(0,0),vec2(1,0),vec2(0,1),vec2(0,1),vec2(1,0),vec2(1,1));
      gl_Position=vec4(mix(rect.xy,rect.zw,a[gl_VertexID]),depth*2.-1.,1.);}`;
  const DEPTH_FS=`#version 300 es
    precision highp float;out vec4 color;void main(){color=vec4(0.);}`;

  class FXDXBC{
    constructor(getImage,getMesh){
      this.getImage=getImage;this.getMesh=getMesh;this.canvas=document.createElement('canvas');
      const gl=this.gl=this.canvas.getContext('webgl2',{alpha:true,premultipliedAlpha:true,
        antialias:false,depth:true,preserveDrawingBuffer:true});
      this.programs=new Map();this.textures=new Map();this.errors=[];this.draws=0;
      this.enabledAttributes=new Set();this.frameSerial=0;
      if(!gl){this.error='WebGL2 unavailable';return;}
      this.floatExtension=gl.getExtension('EXT_color_buffer_float');gl.getExtension('EXT_float_blend');
      this.bptc=gl.getExtension('EXT_texture_compression_bptc');this.cubeData=new Map();this.nativeHDRCubes=0;
      this.attributeBuffer=gl.createBuffer();this.vao=gl.createVertexArray();
      this.scene={globals:{},textures:{},occluders:[],exposure:1};
      try{this.resolveProgram=this.link(POST_VS,POST_FS);this.depthProgram=this.link(DEPTH_VS,DEPTH_FS);}
      catch(e){this.error=String(e);}
    }
    link(vertex,fragment){
      const gl=this.gl,compile=(type,source)=>{const s=gl.createShader(type);gl.shaderSource(s,source);gl.compileShader(s);
        if(!gl.getShaderParameter(s,gl.COMPILE_STATUS))throw new Error(gl.getShaderInfoLog(s));return s;};
      const p=gl.createProgram();gl.attachShader(p,compile(gl.VERTEX_SHADER,vertex));gl.attachShader(p,compile(gl.FRAGMENT_SHADER,fragment));
      gl.linkProgram(p);if(!gl.getProgramParameter(p,gl.LINK_STATUS))throw new Error(gl.getProgramInfoLog(p));return p;
    }
    pipeline(sid,keywords=[]){
      const shader=registry.programs?.[sid];if(!shader)return null;
      const all=new Set(Object.keys(shader.pipelines).flatMap(k=>k.split('|').filter(Boolean)));
      const wanted=keywords.filter(k=>all.has(k));
      const key=Object.keys(shader.pipelines).filter(k=>wanted.every(w=>k.split('|').includes(w)))
        .sort((a,b)=>a.split('|').length-b.split('|').length || a.localeCompare(b))[0];
      if(key===undefined)throw new Error('No source variant '+sid+' '+keywords.join(','));
      const id=sid+'|'+key;if(this.programs.has(id))return this.programs.get(id);
      const source=shader.pipelines[key],gl=this.gl,program=this.link(source.vertex.source,source.fragment.source);
      const result={id,program,source,shader,blocks:[],attributes:[],samplers:[]};
      result.viewport=gl.getUniformLocation(program,'uDXBCViewport');
      let binding=0,textureUnit=0;
      for(const stage of ['vertex','fragment']){
        const prefix=stage==='vertex'?'vs_':'ps_',info=source[stage];
        for(const [cb,registers] of Object.entries(info.registers))for(let start=0;start<registers.length;start+=256){
          const block=prefix+'ub'+cb+'_'+(start/256)+'_block';
          const index=gl.getUniformBlockIndex(program,block);
          if(index===gl.INVALID_INDEX)continue;
          const buffer=gl.createBuffer();gl.uniformBlockBinding(program,index,binding);
          result.blocks.push({stage,cb:Number(cb),registers:registers.slice(start,start+256),buffer,binding:binding++,data:new Float32Array(Math.min(256,registers.length-start)*4)});
        }
        for(const [index,dimension] of Object.entries(info.textures)){
          const uniform=gl.getUniformLocation(program,prefix+'tex'+index);if(uniform===null)continue;
          const metadata=info.bindings.textures.find(t=>t.m_Index===Number(index));
          result.samplers.push({name:metadata?.name,index:Number(index),stage,dimension,unit:textureUnit++,uniform});
        }
      }
      for(const input of source.vertex.inputs){
        const location=gl.getAttribLocation(program,'a'+input.register);
        if(location>=0)result.attributes.push({...input,location});
      }
      if(textureUnit>gl.getParameter(gl.MAX_COMBINED_TEXTURE_IMAGE_UNITS))throw new Error('Too many source texture units');
      this.programs.set(id,result);return result;
    }
    target(width,height,format){
      const gl=this.gl,hdr=format==='hdr';
      if(this.frame?.width===width && this.frame?.height===height && this.frame.format===format)return;
      if(this.frame)for(const [k,v] of Object.entries(this.frame)){
        if(k.endsWith('Texture'))gl.deleteTexture(v);if(k.endsWith('Fbo'))gl.deleteFramebuffer(v);
      }
      const colorTexture=gl.createTexture();gl.bindTexture(gl.TEXTURE_2D,colorTexture);
      const internal=hdr?gl.RGBA16F:format==='srgb'?gl.SRGB8_ALPHA8:gl.RGBA8;
      gl.texImage2D(gl.TEXTURE_2D,0,internal,width,height,0,gl.RGBA,hdr?gl.HALF_FLOAT:gl.UNSIGNED_BYTE,null);
      gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_MIN_FILTER,gl.NEAREST);gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_MAG_FILTER,gl.NEAREST);
      const depthTexture=gl.createTexture();gl.bindTexture(gl.TEXTURE_2D,depthTexture);
      gl.texImage2D(gl.TEXTURE_2D,0,gl.DEPTH_COMPONENT24,width,height,0,gl.DEPTH_COMPONENT,gl.UNSIGNED_INT,null);
      gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_MIN_FILTER,gl.NEAREST);gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_MAG_FILTER,gl.NEAREST);
      const colorFbo=gl.createFramebuffer();gl.bindFramebuffer(gl.FRAMEBUFFER,colorFbo);
      gl.framebufferTexture2D(gl.FRAMEBUFFER,gl.COLOR_ATTACHMENT0,gl.TEXTURE_2D,colorTexture,0);
      gl.framebufferTexture2D(gl.FRAMEBUFFER,gl.DEPTH_ATTACHMENT,gl.TEXTURE_2D,depthTexture,0);
      if(gl.checkFramebufferStatus(gl.FRAMEBUFFER)!==gl.FRAMEBUFFER_COMPLETE)throw new Error('Source framebuffer incomplete');
      const sceneDepthTexture=gl.createTexture();gl.bindTexture(gl.TEXTURE_2D,sceneDepthTexture);
      gl.texImage2D(gl.TEXTURE_2D,0,gl.DEPTH_COMPONENT24,width,height,0,gl.DEPTH_COMPONENT,gl.UNSIGNED_INT,null);
      gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_MIN_FILTER,gl.NEAREST);gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_MAG_FILTER,gl.NEAREST);
      const sceneFbo=gl.createFramebuffer();gl.bindFramebuffer(gl.FRAMEBUFFER,sceneFbo);
      gl.framebufferTexture2D(gl.FRAMEBUFFER,gl.DEPTH_ATTACHMENT,gl.TEXTURE_2D,sceneDepthTexture,0);
      gl.drawBuffers([gl.NONE]);gl.readBuffer(gl.NONE);
      if(gl.checkFramebufferStatus(gl.FRAMEBUFFER)!==gl.FRAMEBUFFER_COMPLETE)throw new Error('Source scene depth framebuffer incomplete');
      this.frame={width,height,hdr,format,colorTexture,depthTexture,colorFbo,sceneDepthTexture,sceneFbo};
    }
    begin(rec){
      if(this.error || !registry.programs || !registry.scene)return false;
      this.rec=rec;this.draws=0;
      this.frameSerial++;
      this.camera={...registry.scene.spriteCamera,...this.scene.camera};
      /* scene.hdr：逐特效强制 HDR 目标（通讯/全息类材质的 HDR 值需要 RGBA16F
       * 缓冲才不会逐次混合就被钳到 1）。默认仍只看相机。 */
      // Separated stage passes on LDR SpriteCamera render into R8G8B8A8_SRGB for linear blend + [0,1] saturation.
      const hdr=!!(this.camera.hdr || this.scene.hdr) && !!this.floatExtension;
      const format=hdr?'hdr':(rec.stagePlanes?'srgb':'ldr');
      const gl=this.gl,w=rec.canvas.width,h=rec.canvas.height;
      if(this.canvas.width!==w)this.canvas.width=w;if(this.canvas.height!==h)this.canvas.height=h;
      this.target(w,h,format);gl.viewport(0,0,w,h);
      const { sceneFbo, colorFbo } = this.frame;
      const hasOccluders = this.scene.occluders.length > 0;
      gl.depthMask(true);
      gl.clearDepth(1);
      // Soft-particle shaders still sample scene depth when the scene has no occluders.
      if (hasOccluders || !this.frame.sceneDepthEmpty) {
        gl.bindFramebuffer(gl.FRAMEBUFFER, sceneFbo);
        gl.clear(gl.DEPTH_BUFFER_BIT);
        this.frame.sceneDepthEmpty = !hasOccluders;
      }
      if (hasOccluders) {
        gl.enable(gl.DEPTH_TEST);gl.depthFunc(gl.LEQUAL);gl.disable(gl.BLEND);gl.disable(gl.CULL_FACE);
        gl.useProgram(this.depthProgram);gl.bindVertexArray(null);
        for (const o of this.scene.occluders) {
          const x0=o.x/rec.w*2-1,y0=1-o.y/rec.h*2,x1=(o.x+o.w)/rec.w*2-1,y1=1-(o.y+o.h)/rec.h*2;
          gl.uniform4f(gl.getUniformLocation(this.depthProgram,'rect'),x0,y0,x1,y1);
          gl.uniform1f(gl.getUniformLocation(this.depthProgram,'depth'),o.depth);gl.drawArrays(gl.TRIANGLES,0,6);
        }
      }
      gl.bindFramebuffer(gl.FRAMEBUFFER, colorFbo);
      gl.clearColor(0, 0, 0, 0);
      if (hasOccluders) {
        gl.clear(gl.COLOR_BUFFER_BIT);
        gl.bindFramebuffer(gl.READ_FRAMEBUFFER, sceneFbo);
        gl.blitFramebuffer(0, 0, w, h, 0, 0, w, h, gl.DEPTH_BUFFER_BIT, gl.NEAREST);
        gl.bindFramebuffer(gl.READ_FRAMEBUFFER, colorFbo);
      } else {
        gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
      }
      return true;
    }
    globals(q){
      const c=this.camera,near=c.near,far=c.far,h=c.orthoSize*2,w=h*this.rec.w/this.rec.h;
      const camera=c.position,view=identity();view[10]=-1;view[12]=-camera[0];view[13]=-camera[1];view[14]=camera[2];
      const inverseView=identity();inverseView[10]=-1;inverseView[12]=camera[0];inverseView[13]=camera[1];inverseView[14]=camera[2];
      let vp=[2/w,0,0,0,0,2/h,0,0,0,0,1/(far-near),0,-2*camera[0]/w,-2*camera[1]/h,(-camera[2]-near)/(far-near),1];
      if(c.orthographic===false){
        const f=1/Math.tan((c.fieldOfView ?? 60)*Math.PI/360),a=far/(far-near),b=near*a;
        const aspect=this.rec.w/this.rec.h;
        vp=[f/aspect,0,0,0,0,f,0,0,0,0,a,1,-camera[0]*f/aspect,-camera[1]*f,-camera[2]*a-b,-camera[2]];
      }
      const t=q.time || 0;
      return {_Time:[t/20,t,t*2,t*3],_SinTime:[Math.sin(t/8),Math.sin(t/4),Math.sin(t/2),Math.sin(t)],
        _CosTime:[Math.cos(t/8),Math.cos(t/4),Math.cos(t/2),Math.cos(t)],
        _WorldSpaceCameraPos:[...camera,1],_GlobalSfxIntensityScale:this.scene.sfxScale ?? 1,_WorldSpaceOffsetMul:1,
        _ProjectionParams:[1,near,far,1/far],_ZBufferParams:[1-far/near,far/near,(1-far/near)/far,1/near],
        _ScreenParams:[this.canvas.width,this.canvas.height,1+1/this.canvas.width,1+1/this.canvas.height],
        _ScaledScreenParams:[this.canvas.width,this.canvas.height,1+1/this.canvas.width,1+1/this.canvas.height],
        unity_ObjectToWorld:identity(),unity_WorldToObject:identity(),unity_MatrixVP:vp,unity_MatrixV:view,
        unity_MatrixInvV:inverseView,unity_CameraToWorld:inverseView,glstate_matrix_projection:vp,
        unity_WorldTransformParams:[0,0,0,1],unity_ProbesOcclusion:[1,1,1,1],
        unity_SHAr:[0,0,0,1],unity_SHAg:[0,0,0,1],unity_SHAb:[0,0,0,1],
        _MainLightPosition:[0,0,-1,0],_MainLightColor:[1,1,1,1],
        ...this.scene.globals,...q.globals};
    }
    constants(pipeline,raw,q){
      const gl=this.gl,cached=pipeline.lastConstants,sfxScale=this.scene.sfxScale ?? 1;
      if(cached?.frame===this.frameSerial && cached.raw===raw && cached.time===q.time && cached.extra===q.globals && cached.sfxScale===sfxScale){
        for(const block of pipeline.blocks)gl.bindBufferBase(gl.UNIFORM_BUFFER,block.binding,block.buffer);
        return;
      }
      const globals=this.globals(q),values=raw.values || {};
      const property=name=>{
        if(name.endsWith('_ST')){const slot=raw.textures?.[name.slice(0,-3)];return [slot?.scale?.x ?? 1,slot?.scale?.y ?? 1,slot?.offset?.x || 0,slot?.offset?.y || 0];}
        return values[name] ?? globals[name] ?? 0;
      };
      for(const block of pipeline.blocks){
        block.data.fill(0);const bindings=pipeline.source[block.stage].bindings;
        for(const field of bindings.constants || []){
          if(field.cb!==block.cb)continue;
          const vector=property(field.name),data=Array.isArray(vector)?vector:[vector];
          for(let j=0;j<Math.max(field.dim,field.arraySize*4);j++){
            const offset=field.offset/4+j,index=block.registers.indexOf(Math.floor(offset/4));
            if(index>=0)block.data[index*4+offset%4]=data[j] ?? 0;
          }
        }
        for(const field of bindings.matrices || []){
          if(field.cb!==block.cb)continue;
          const matrix=property(field.name),data=Array.isArray(matrix)?matrix:identity();
          for(let j=0;j<field.rows*Math.max(1,field.arraySize)*4;j++){
            const offset=field.offset/4+j,index=block.registers.indexOf(Math.floor(offset/4));
            if(index>=0)block.data[index*4+offset%4]=data[j] ?? 0;
          }
        }
        gl.bindBuffer(gl.UNIFORM_BUFFER,block.buffer);gl.bufferData(gl.UNIFORM_BUFFER,block.data,gl.DYNAMIC_DRAW);
        gl.bindBufferBase(gl.UNIFORM_BUFFER,block.binding,block.buffer);
      }
      pipeline.lastConstants={frame:this.frameSerial,raw,time:q.time,extra:q.globals,sfxScale};
    }
    texture(sampler,slot){
      slot=this.scene.textures[sampler.name] ?? slot;
      const gl=this.gl,unit=sampler.unit,cube=sampler.dimension==='texturecube';
      gl.activeTexture(gl.TEXTURE0+unit);
      if(sampler.name==='_CameraDepthTexture'){
        gl.bindTexture(gl.TEXTURE_2D,this.frame.sceneDepthTexture);gl.uniform1i(sampler.uniform,unit);return true;
      }
      const key=(cube?'cube:':'2d:')+(slot?.faces?.join('|') || slot?.tex || '#'+(slot?.default || (sampler.name?.includes('Shadow')?'white':'black')));
      let texture=this.textures.get(key);
      if(!texture){
        let nativeCube=null;
        if(cube && slot?.cubeData && this.bptc){
          const file=slot.cubeData.file;
          if(!this.cubeData.has(file)){
            this.cubeData.set(file,null);
            fetch(file).then(r=>{if(!r.ok)throw new Error('HDR cubemap unavailable: '+file);return r.arrayBuffer();})
              .then(buffer=>this.cubeData.set(file,new Uint8Array(buffer))).catch(e=>{this.errors.push(String(e));});
          }
          nativeCube=this.cubeData.get(file);if(!nativeCube)return false;
        }
        const image=slot?.tex && !cube?this.getImage(slot.tex):null;
        if(slot?.tex && !cube && !image)return false;
        const faces=cube && !nativeCube && Array.isArray(slot?.faces)?slot.faces.map(name=>this.getImage(name)):null;
        if(faces?.some(face=>!face))return false;
        texture=gl.createTexture();const target=cube?gl.TEXTURE_CUBE_MAP:gl.TEXTURE_2D;
        gl.bindTexture(target,texture);
        if(nativeCube){
          const info=slot.cubeData;
          for(let face=0;face<6;face++){
            let offset=face*info.faceBytes;
            for(let level=0;level<info.levels;level++){
              const w=Math.max(1,info.width>>level),h=Math.max(1,info.height>>level),bytes=Math.max(1,Math.ceil(w/4))*Math.max(1,Math.ceil(h/4))*16;
              gl.compressedTexImage2D(gl.TEXTURE_CUBE_MAP_POSITIVE_X+face,level,this.bptc.COMPRESSED_RGB_BPTC_UNSIGNED_FLOAT_EXT,
                w,h,0,nativeCube.subarray(offset,offset+bytes));offset+=bytes;
            }
          }
          this.nativeHDRCubes++;
        }else if(faces?.length===6){
          gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL,false);
          for(let face=0;face<6;face++)gl.texImage2D(gl.TEXTURE_CUBE_MAP_POSITIVE_X+face,0,
            slot.colorSpace===1?gl.SRGB8_ALPHA8:gl.RGBA8,gl.RGBA,gl.UNSIGNED_BYTE,faces[face]);
          gl.generateMipmap(target);
        }else if(image){
          gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL,true);gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL,false);
          gl.texImage2D(target,0,slot.colorSpace===1?gl.SRGB8_ALPHA8:gl.RGBA8,gl.RGBA,gl.UNSIGNED_BYTE,image);
          gl.generateMipmap(target);
        }else{
          const value=key.endsWith('white')?255:key.endsWith('gray')?128:0;
          const data=key.endsWith('bump')?new Uint8Array([128,128,255,128]):new Uint8Array([value,value,value,255]);
          for(let i=0;i<(cube?6:1);i++)gl.texImage2D(cube?gl.TEXTURE_CUBE_MAP_POSITIVE_X+i:target,0,gl.RGBA8,1,1,0,gl.RGBA,gl.UNSIGNED_BYTE,data);
        }
        const filter=slot?.sampler?.m_FilterMode;
        gl.texParameteri(target,gl.TEXTURE_MIN_FILTER,image || faces?.length===6 || nativeCube?(filter===0?gl.NEAREST_MIPMAP_NEAREST:filter===2?gl.LINEAR_MIPMAP_LINEAR:gl.LINEAR_MIPMAP_NEAREST):gl.NEAREST);
        gl.texParameteri(target,gl.TEXTURE_MAG_FILTER,filter===0?gl.NEAREST:gl.LINEAR);
        const wrap=v=>v===1?gl.CLAMP_TO_EDGE:v===2?gl.MIRRORED_REPEAT:gl.REPEAT;
        gl.texParameteri(target,gl.TEXTURE_WRAP_S,wrap(slot?.sampler?.m_WrapU));gl.texParameteri(target,gl.TEXTURE_WRAP_T,wrap(slot?.sampler?.m_WrapV));
        this.textures.set(key,texture);
      }
      gl.bindTexture(cube?gl.TEXTURE_CUBE_MAP:gl.TEXTURE_2D,texture);gl.uniform1i(sampler.uniform,unit);return true;
    }
    attributes(pipeline,L,q){
      const gl=this.gl,mesh=L.mesh && this.getMesh?.(L.mesh),vertices=mesh?mesh.indices.length:6;
      if(L.mesh && !mesh)return 0;
      const local=mesh?mesh.indices:[0,1,2,2,1,3],quad=[[-.5,.5], [.5,.5],[-.5,-.5],[.5,-.5]];
      const data=new Float32Array(vertices*pipeline.attributes.length*4);
      const unit=720/this.rec.h/this.camera.pixelsToUnits,rotation=q.rotation || 0,c=Math.cos(rotation),s=Math.sin(rotation);
      const rgb=(q.particleColor || L.color || [1,1,1]).slice(0,3),age=q.age || 0;
      if(!q.particleColor && L.colorOL?.keys?.length){
        const keys=L.colorOL.keys;let a=keys[0],b=a,t=0;
        for(let i=1;i<keys.length;i++){b=keys[i];if(age<=b[0]){t=Math.max(0,(age-a[0])/(b[0]-a[0] || 1));break;}a=b;}
        if(L.colorOL.mode===1)t=0;for(let j=0;j<3;j++)rgb[j]*=a[j+1]+(b[j+1]-a[j+1])*t;
      }
      /* 粒子顶点色（startColor × ColorOverLifetime）在 Linear 色彩空间里是
       * sRGB 编辑值，进顶点流前要转线性：官方 GLow 的暗蓝整片 ≈ startColor.linear
       * × 材质常量；不转的话 GLow 会画成青白色（比官方亮 3~4 倍）。逐特效开启
       * （`_web.colorLinear`），材质 _MainColor/_WidthColor 等 HDR 属性保持原值。 */
      const lin=this._toLinear(rgb);
      rgb[0]=lin[0];rgb[1]=lin[1];rgb[2]=lin[2];
      const custom=[0,1].map(i=>(L.customData?.[i] || [null,null,null,null]).map(v=>FXMaterial.evaluateCurve(v,age,q.random)));
      const rotate3=(v,angles)=>{
        let [x,y,z]=v;const [rx,ry,rz]=angles || [0,0,0];
        let a=x*Math.cos(rz)-y*Math.sin(rz),b=x*Math.sin(rz)+y*Math.cos(rz);x=a;y=b;
        a=y*Math.cos(rx)-z*Math.sin(rx);b=y*Math.sin(rx)+z*Math.cos(rx);y=a;z=b;
        return [x*Math.cos(ry)+z*Math.sin(ry),y,-x*Math.sin(ry)+z*Math.cos(ry)];
      };
      const basis=(L.transform?.basis || [[1,0,0],[0,1,0],[0,0,1]]).map(r=>r.slice());
      if(!q.meshSize)for(let j=0;j<3;j++){const length=Math.hypot(...basis.map(r=>r[j])) || 1;for(let i=0;i<3;i++)basis[i][j]/=length;}
      const orient=v=>basis.map(r=>r[0]*v[0]+r[1]*v[1]+r[2]*v[2]);
      const determinant=basis[0][0]*(basis[1][1]*basis[2][2]-basis[1][2]*basis[2][1])
        -basis[0][1]*(basis[1][0]*basis[2][2]-basis[1][2]*basis[2][0])
        +basis[0][2]*(basis[1][0]*basis[2][1]-basis[1][1]*basis[2][0]);
      const channel=(array,index,width)=>Array.isArray(array?.[0])?array[index]:array?.slice(index*width,index*width+width);
      // Mesh layers with scalingMode=1 (Local) and unit basis already express q.meshSize in world units.
      const meshUnitScale=mesh?(L.scalingMode===1 && Math.hypot(...basis.map(r=>r[0]))<10?1:this.camera.pixelsToUnits):1;
      const meshScale=mesh?(q.meshSize?q.meshSize.map(v=>v/meshUnitScale):[q.w*unit,q.h*unit,(q.sizeZ ?? 1)/this.camera.pixelsToUnits]):null;
      for(let v=0;v<vertices;v++){
        const id=local[v],p=mesh?channel(mesh.positions,id,3):[...quad[id],0];
        const x=p[0]*q.w,y=-p[1]*q.h;
        let world=[((q.x-this.rec.w/2)+x*c-y*s)*unit,((this.rec.h/2-q.y)-x*s-y*c)*unit,(q.z || 0)/this.camera.pixelsToUnits+p[2]*(q.sizeZ ?? 1)/this.camera.pixelsToUnits,1];
        if(mesh){
          // Original order is parent TRS × particle rotation × particle size.
          // Applying parent non-uniform scale before rotation crushes mesh Z.
          const local=rotate3(p.map((v,i)=>v*meshScale[i]),q.rotationXYZ);
          const offset=orient(local);
          world=[(q.x-this.rec.w/2)*unit+offset[0],(this.rec.h/2-q.y)*unit+offset[1],(q.z || 0)/this.camera.pixelsToUnits+offset[2],1];
        }
        const color=mesh?channel(mesh.colors,id,4) || [1,1,1,1]:[1,1,1,1];
        /* 拉伸公告板（renderer.mode=1）的 UV 方向：官方粒子网格把「长度」放在
         * 局部 x 轴（沿速度方向）、「宽度」放在 y 轴，UV.x 沿长度、UV.y 沿宽度
         * （ogas 引擎 writeQuad 实测：stretch 时 f=length 且 UV.x 跟着 f）。
         * 我们此前 UV.x 沿宽度、UV.y 沿长度，纹理被转了 90°——电子流 text 层
         * 的 turbulence 字形纹理（mask_105 的竖笔画）因此画不出官方那种细笔画，
         * 只有实心渐变条。 */
        const uvBase=mesh?channel(mesh.uv,id,2)
          :(q.uvRotate?[p[1]+.5,p[0]+.5]:[p[0]+.5,p[1]+.5]);
        const uv=uvBase,cols=L.cols || 1,rows=L.rows || 1,frame=q.frame || 0;
        const atlas=[((frame%cols)+uv[0])/cols,1-(Math.floor(frame/cols)+1-uv[1])/rows,0,0];
        let normal=(mesh && channel(mesh.normals,id,3)) || q.normal || [0,0,-1];
        let tangent=(mesh && channel(mesh.tangents,id,4)) || [1,0,0,1];
        if(mesh){
          const rotated=rotate3(normal.map((n,i)=>n/(Math.abs(meshScale[i])>1e-8?meshScale[i]:1)),q.rotationXYZ);
          const cols=[0,1,2].map(j=>basis.map(r=>r[j]));
          const cross=(a,b)=>[a[1]*b[2]-a[2]*b[1],a[2]*b[0]-a[0]*b[2],a[0]*b[1]-a[1]*b[0]];
          const cofactors=[cross(cols[1],cols[2]),cross(cols[2],cols[0]),cross(cols[0],cols[1])];
          normal=[0,1,2].map(i=>cofactors.reduce((n,column,j)=>n+column[i]*rotated[j],0)/(determinant || 1));
          const length=Math.hypot(...normal) || 1;normal=normal.map(n=>n/length);
          tangent=[...orient(rotate3(tangent.slice(0,3),q.rotationXYZ)),tangent[3]*(determinant<0?-1:1)];
        }
        for(let a=0;a<pipeline.attributes.length;a++){
          const input=pipeline.attributes[a];let value=[0,0,0,0];
          if(input.name==='POSITION')value=world;
          if(input.name==='NORMAL')value=[...normal,0];
          if(input.name==='TANGENT')value=tangent;
          if(input.name==='COLOR')value=[rgb[0]*color[0],rgb[1]*color[1],rgb[2]*color[2],q.alpha*color[3]];
          if(input.name==='TEXCOORD'){
            if(input.index===0)value=atlas;
            else value=custom[input.index-1] || value;
          }
          data.set(value,v*pipeline.attributes.length*4+a*4);
        }
      }
      return this._uploadAttributes(pipeline,data,vertices);
    }
    _toLinear(rgb){
      if(!this.scene.vertexColorLinear)return rgb;
      return rgb.map(c=>c<=0.04045?c/12.92:Math.pow((c+0.055)/1.055,2.4));
    }
    _uploadAttributes(pipeline,data,count){
      const gl=this.gl;
      gl.bindVertexArray(this.vao);gl.bindBuffer(gl.ARRAY_BUFFER,this.attributeBuffer);gl.bufferData(gl.ARRAY_BUFFER,data,gl.DYNAMIC_DRAW);
      const active=new Set(pipeline.attributes.map(a=>a.location));
      for(const location of this.enabledAttributes)if(!active.has(location))gl.disableVertexAttribArray(location);
      this.enabledAttributes=active;
      for(let i=0;i<pipeline.attributes.length;i++){
        const at=pipeline.attributes[i].location;gl.enableVertexAttribArray(at);gl.vertexAttribPointer(at,4,gl.FLOAT,false,pipeline.attributes.length*16,i*16);
      }
      return count;
    }
    _setupDraw(material,q,disableCull=false){
      if(this.error || !material?.raw)return null;
      const pipeline=this.pipeline(material.shaderId,material.keywords);if(!pipeline)return null;
      const gl=this.gl,raw=material.raw,values=raw.values,state=pipeline.shader.state;
      gl.bindFramebuffer(gl.FRAMEBUFFER,this.frame.colorFbo);gl.useProgram(pipeline.program);
      if(pipeline.viewport)gl.uniform2f(pipeline.viewport,this.canvas.width,this.canvas.height);
      for(const sampler of pipeline.samplers)if(!this.texture(sampler,raw.textures?.[sampler.name]))return null;
      this.constants(pipeline,raw,q);
      const read=item=>values[item?.name] ?? item?.val ?? 0;
      const factors=[gl.ZERO,gl.ONE,gl.DST_COLOR,gl.SRC_COLOR,gl.ONE_MINUS_DST_COLOR,gl.SRC_ALPHA,gl.ONE_MINUS_SRC_COLOR,gl.DST_ALPHA,gl.ONE_MINUS_DST_ALPHA,gl.SRC_ALPHA_SATURATE,gl.ONE_MINUS_SRC_ALPHA];
      const b=raw.blend;gl.enable(gl.BLEND);
      const stageAlpha=this.scene.stageBlend && b.srcBlend===5 && b.destBlend===10;
      gl.blendFuncSeparate(factors[b.srcBlend],factors[b.destBlend],stageAlpha?gl.ONE:factors[b.srcBlendAlpha],stageAlpha?gl.ONE_MINUS_SRC_ALPHA:factors[b.destBlendAlpha]);
      const compares=[gl.ALWAYS,gl.NEVER,gl.LESS,gl.EQUAL,gl.LEQUAL,gl.GREATER,gl.NOTEQUAL,gl.GEQUAL,gl.ALWAYS];
      if(read(state.zTest)===0)gl.disable(gl.DEPTH_TEST);else{gl.enable(gl.DEPTH_TEST);gl.depthFunc(compares[read(state.zTest)]);}
      gl.depthMask(!!read(state.zWrite));const cull=disableCull?0:read(state.culling);
      gl.frontFace(gl.CW);
      if(cull===0)gl.disable(gl.CULL_FACE);else{gl.enable(gl.CULL_FACE);gl.cullFace(cull===1?gl.FRONT:gl.BACK);}
      return pipeline;
    }
    draw(L,q){
      if(L.renderer?.mode===5)return false;
      const pipeline=this._setupDraw(L.material,q,false);if(!pipeline)return false;
      const count=this.attributes(pipeline,L,q);if(!count)return false;
      this.gl.drawArrays(this.gl.TRIANGLES,0,count);this.draws++;return true;
    }
    drawTrail(L,q){
      const material=L.trails?.material || L.material,pts=q?.pts;
      if(!pts || pts.length<2)return false;
      const pipeline=this._setupDraw(material,q,true);if(!pipeline)return false;
      const n=pts.length,vertices=(n-1)*6,stride=pipeline.attributes.length;
      const data=new Float32Array(vertices*stride*4);
      const unit=720/this.rec.h/this.camera.pixelsToUnits,z=(q.z || 0)/this.camera.pixelsToUnits;
      const custom=[0,1].map(i=>(L.customData?.[i] || [null,null,null,null]).map(v=>FXMaterial.evaluateCurve(v,q.age || 0,q.random)));
      const edges=[],colors=[];
      for(let i=0;i<n;i++){
        const p=pts[i];let tx=0,ty=0;
        if(i<n-1){const dx=pts[i+1].x-p.x,dy=pts[i+1].y-p.y,len=Math.hypot(dx,dy);if(len>1e-4){tx+=dx/len;ty+=dy/len;}}
        if(i>0){const dx=p.x-pts[i-1].x,dy=p.y-pts[i-1].y,len=Math.hypot(dx,dy);if(len>1e-4){tx+=dx/len;ty+=dy/len;}}
        const tlen=Math.hypot(tx,ty) || 1,sx=(-ty/tlen)*p.w*0.5,sy=(tx/tlen)*p.w*0.5;
        edges.push([
          [((p.x-sx)-this.rec.w/2)*unit,(this.rec.h/2-(p.y-sy))*unit,z,1],
          [((p.x+sx)-this.rec.w/2)*unit,(this.rec.h/2-(p.y+sy))*unit,z,1],
        ]);
        const rgb=this._toLinear((p.color || [1,1,1,1]).slice(0,3));
        colors.push([rgb[0],rgb[1],rgb[2],p.color?.[3] ?? 1]);
      }
      const emitVertex=(vIdx,ptIdx,side)=>{
        const pos=edges[ptIdx][side],col=colors[ptIdx],uv=[pts[ptIdx].u,side,0,0];
        for(let a=0;a<stride;a++){
          const input=pipeline.attributes[a];let value=[0,0,0,0];
          if(input.name==='POSITION')value=pos;
          else if(input.name==='NORMAL')value=[0,0,-1,0];
          else if(input.name==='TANGENT')value=[1,0,0,1];
          else if(input.name==='COLOR')value=col;
          else if(input.name==='TEXCOORD')value=input.index===0?uv:(custom[input.index-1] || value);
          data.set(value,vIdx*stride*4+a*4);
        }
      };
      let vIdx=0;
      for(let i=0;i<n-1;i++){
        emitVertex(vIdx++,i,0);emitVertex(vIdx++,i,1);emitVertex(vIdx++,i+1,1);
        emitVertex(vIdx++,i,0);emitVertex(vIdx++,i+1,1);emitVertex(vIdx++,i+1,0);
      }
      this._uploadAttributes(pipeline,data,vertices);
      this.gl.drawArrays(this.gl.TRIANGLES,0,vertices);this.draws++;return true;
    }
    flush(ctx,stageBlend){
      if(!this.draws)return;const gl=this.gl;
      gl.bindFramebuffer(gl.FRAMEBUFFER,null);gl.disable(gl.DEPTH_TEST);gl.disable(gl.BLEND);gl.disable(gl.CULL_FACE);gl.depthMask(false);
      gl.useProgram(this.resolveProgram);gl.bindVertexArray(null);gl.activeTexture(gl.TEXTURE0);gl.bindTexture(gl.TEXTURE_2D,this.frame.colorTexture);
      gl.uniform1i(gl.getUniformLocation(this.resolveProgram,'image'),0);gl.uniform1f(gl.getUniformLocation(this.resolveProgram,'exposure'),this.scene.exposure ?? 1);
      gl.uniform1i(gl.getUniformLocation(this.resolveProgram,'linearOutput'),this.scene.linearOutput?1:0);
      const resolveMode=stageBlend==='add'?5:stageBlend==='alpha'?6:(this.scene.resolveMode ?? 0);
      gl.uniform1i(gl.getUniformLocation(this.resolveProgram,'resolveMode'),resolveMode);
      gl.uniform1i(gl.getUniformLocation(this.resolveProgram,'tonemap'),this.scene.tonemap ? 1 : 0);
      gl.uniform1f(gl.getUniformLocation(this.resolveProgram,'addPedestal'),resolveMode===5?(this.scene.addPedestal??0):0);
      gl.drawArrays(gl.TRIANGLES,0,3);
      /* scene.compositeMode：resolve 结果在 2D canvas 上的合成算子。
       * 'lighter' 供 resolveMode 3 的加光层使用（画布内部自己叠加）；
       * 跨 DOM 层的加光由 story-fx 里同一 `_web.compositeMode` 驱动
       * fx-canvas 的 CSS mix-blend-mode: plus-lighter 完成。 */
      ctx.save();ctx.globalAlpha=1;ctx.globalCompositeOperation=this.scene.compositeMode||'source-over';ctx.drawImage(this.canvas,0,0,this.rec.w,this.rec.h);ctx.restore();
      gl.bindFramebuffer(gl.FRAMEBUFFER,this.frame.colorFbo);gl.clearColor(0,0,0,0);gl.clear(gl.COLOR_BUFFER_BIT);this.draws=0;
    }
    readHDR(x,y){const gl=this.gl,p=new Float32Array(4);gl.bindFramebuffer(gl.FRAMEBUFFER,this.frame.colorFbo);
      gl.readPixels(x,y,1,1,gl.RGBA,gl.FLOAT,p);return [...p];}
  }
  FXDXBC.registry=registry;global.FXDXBC=FXDXBC;
})(globalThis);
