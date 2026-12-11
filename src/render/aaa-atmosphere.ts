import * as THREE from 'three';

export interface DerivedPbrMaps {
  readonly normalMap:THREE.DataTexture;
  readonly roughnessMap:THREE.DataTexture;
  readonly dispose:()=>void;
}

export interface ProceduralIbl {
  readonly texture:THREE.Texture;
  readonly dispose:()=>void;
}

/**
 * Pure toroidal Sobel OpenGL (+Y) normal & luminance-derived roughness generator.
 * Operates on RGBA pixel bytes (width x height x 4) with seamless wrap-around
 * so tiled terrain never shows border normal seams.
 */
export function buildToroidalPbrBuffers(
  rgba:Uint8ClampedArray|Uint8Array,
  width:number,
  height:number,
  options:{normalStrength?:number;minRough?:number;maxRough?:number}={},
):{normalBytes:Uint8Array;roughnessBytes:Uint8Array}{
  const strength=options.normalStrength??1.35;
  const minRough=options.minRough??0.72;
  const maxRough=options.maxRough??0.96;
  const count=width*height;
  const lum=new Float32Array(count);
  for(let i=0;i<count;i++){
    const o=i*4;
    lum[i]=(0.2126*rgba[o]!+0.7152*rgba[o+1]!+0.0722*rgba[o+2]!)/255;
  }
  const normalBytes=new Uint8Array(count*4);
  const roughnessBytes=new Uint8Array(count*4);
  const sample=(x:number,y:number)=>{
    const wx=((x%width)+width)%width;
    const wy=((y%height)+height)%height;
    return lum[wy*width+wx]!;
  };
  for(let y=0;y<height;y++){
    for(let x=0;x<width;x++){
      const tl=sample(x-1,y-1),t=sample(x,y-1),tr=sample(x+1,y-1);
      const l=sample(x-1,y),c=sample(x,y),r=sample(x+1,y);
      const bl=sample(x-1,y+1),b=sample(x,y+1),br=sample(x+1,y+1);
      // Sobel gradients (OpenGL +Y up: dy positive upward)
      const dx=(tr+2*r+br)-(tl+2*l+bl);
      const dy=(tl+2*t+tr)-(bl+2*b+br);
      let nx=-dx*strength;
      let ny=dy*strength;
      let nz=1;
      const inv=1/Math.hypot(nx,ny,nz);
      nx*=inv;ny*=inv;nz*=inv;
      const o=(y*width+x)*4;
      normalBytes[o]=Math.round((nx*0.5+0.5)*255);
      normalBytes[o+1]=Math.round((ny*0.5+0.5)*255);
      normalBytes[o+2]=Math.round((nz*0.5+0.5)*255);
      normalBytes[o+3]=255;
      // Brighter exposed stone/moss highlights stay slightly more matte; recessed
      // crevices catch subtle specular sheen under directional sunlight.
      const rough=Math.min(1,Math.max(0,minRough+(maxRough-minRough)*Math.min(1,c*1.15)));
      const rv=Math.round(rough*255);
      roughnessBytes[o]=rv;
      roughnessBytes[o+1]=rv;
      roughnessBytes[o+2]=rv;
      roughnessBytes[o+3]=255;
    }
  }
  return {normalBytes,roughnessBytes};
}

/**
 * Derives seamless toroidal OpenGL (+Y) normal & linear roughness maps directly
 * from a loaded albedo texture's image pixels via an offscreen 256x256 canvas.
 * Returns undefined safely in headless/DOM-less environments.
 */
export function derivePbrMapsFromAlbedo(
  albedo:THREE.Texture,
  options:{size?:number;normalStrength?:number;minRough?:number;maxRough?:number}={},
):DerivedPbrMaps|undefined{
  if(typeof document==='undefined')return undefined;
  const img=albedo.image as CanvasImageSource|undefined;
  if(!img)return undefined;
  const size=options.size??128;
  let ctx:CanvasRenderingContext2D|null=null;
  try{
    const canvas=document.createElement('canvas');
    canvas.width=size;canvas.height=size;
    ctx=canvas.getContext('2d',{willReadFrequently:true});
    if(!ctx)return undefined;
    ctx.drawImage(img,0,0,size,size);
    const {data}=ctx.getImageData(0,0,size,size);
    const {normalBytes,roughnessBytes}=buildToroidalPbrBuffers(data,size,size,options);
    const makeTex=(bytes:Uint8Array)=>{
      const tex=new THREE.DataTexture(bytes,size,size,THREE.RGBAFormat);
      tex.colorSpace=THREE.NoColorSpace;
      tex.wrapS=tex.wrapT=THREE.RepeatWrapping;
      tex.minFilter=THREE.LinearMipmapLinearFilter;
      tex.magFilter=THREE.LinearFilter;
      tex.generateMipmaps=true;
      tex.anisotropy=4;
      tex.needsUpdate=true;
      return tex;
    };
    const normalMap=makeTex(normalBytes);
    const roughnessMap=makeTex(roughnessBytes);
    let disposed=false;
    return {
      normalMap,
      roughnessMap,
      dispose(){
        if(disposed)return;
        disposed=true;
        normalMap.dispose();
        roughnessMap.dispose();
      },
    };
  }catch{
    return undefined;
  }
}

/**
 * Builds a calibrated procedural Forest-Twilight PMREM environment map without
 * relying on deprecated RGBELoader or external binary HDR downloads.
 * Calibrated low-contrast warm sun + deep emerald canopy bounce avoids P5 gray lift.
 */
export function createForestEnvironmentIbl(renderer:THREE.WebGLRenderer):ProceduralIbl|undefined{
  let pmrem:THREE.PMREMGenerator|null=null;
  let equirect:THREE.DataTexture|null=null;
  try{
    const w=64,h=32;
    const data=new Uint8Array(w*h*4);
    // Normalized NW sun direction matching forestLane sunOffset (-20, 31, -13)
    const sunLen=Math.hypot(-20,31,-13);
    const sx=-20/sunLen,sy=31/sunLen,sz=-13/sunLen;
    for(let y=0;y<h;y++){
      const theta=(y+0.5)/h*Math.PI;
      const sinT=Math.sin(theta),cosT=Math.cos(theta);
      for(let x=0;x<w;x++){
        const phi=(x+0.5)/w*Math.PI*2;
        const dx=sinT*Math.cos(phi),dy=cosT,dz=sinT*Math.sin(phi);
        const skyT=Math.max(0,dy);
        // Deep emerald canopy bounce below horizon, cool teal sky above
        let r=0.09+skyT*0.24;
        let g=0.17+skyT*0.38;
        let b=0.15+skyT*0.40;
        // Focused warm golden-hour key disc
        const sunDot=Math.max(0,dx*sx+dy*sy+dz*sz);
        const sunGlow=Math.pow(sunDot,18)*0.95;
        r+=sunGlow*1.0;g+=sunGlow*0.82;b+=sunGlow*0.54;
        const o=(y*w+x)*4;
        data[o]=Math.min(255,Math.round(r*255));
        data[o+1]=Math.min(255,Math.round(g*255));
        data[o+2]=Math.min(255,Math.round(b*255));
        data[o+3]=255;
      }
    }
    equirect=new THREE.DataTexture(data,w,h,THREE.RGBAFormat);
    equirect.mapping=THREE.EquirectangularReflectionMapping;
    equirect.colorSpace=THREE.SRGBColorSpace;
    equirect.needsUpdate=true;
    pmrem=new THREE.PMREMGenerator(renderer);
    const rt=pmrem.fromEquirectangular(equirect);
    pmrem.dispose();pmrem=null;
    equirect.dispose();equirect=null;
    let disposed=false;
    return {
      texture:rt.texture,
      dispose(){
        if(disposed)return;
        disposed=true;
        rt.dispose();
      },
    };
  }catch{
    pmrem?.dispose();
    equirect?.dispose();
    return undefined;
  }
}

/**
 * Binds a prefiltered PMREM environment texture selectively to hero/structure
 * MeshStandardMaterials so metallic/armor surfaces gain Forest-Twilight IBL
 * without paying full-screen CubeUV cost or lifting matte terrain P5 shadows.
 */
export function applyEnvironmentIblToRoot(root:THREE.Object3D,envTexture:THREE.Texture,intensity=0.34):number{
  let bound=0;
  root.traverse(node=>{
    const mesh=node as THREE.Mesh;
    if(!mesh.isMesh||!mesh.material)return;
    const mats=Array.isArray(mesh.material)?mesh.material:[mesh.material];
    for(const mat of mats){
      if(!(mat instanceof THREE.MeshStandardMaterial))continue;
      mat.envMap=envTexture;
      mat.envMapIntensity=intensity;
      mat.needsUpdate=true;
      bound++;
    }
  });
  return bound;
}

/**
 * Injects directional twilight Fresnel rim lighting onto hero/minion MeshStandardMaterials
 * for crisp League/Arcane-style figure-ground separation over the forest lane. The rim is
 * strongest on silhouettes that face the low sun or the sky and stays saturated so it reads
 * as painted light instead of a grey halo.
 */
function readAncestorCombatState(node:THREE.Object3D):{hit:number;dissolve:number}{
  let cur:THREE.Object3D|null=node;
  let hit=0,dissolve=0;
  for(let depth=0;depth<5&&cur;depth++,cur=cur.parent){
    const ud=cur.userData;
    if(ud){
      if(typeof ud['aaaHitImpulse']==='number'&&ud['aaaHitImpulse']>hit)hit=ud['aaaHitImpulse'];
      if(typeof ud['aaaDissolve']==='number'&&ud['aaaDissolve']>dissolve)dissolve=ud['aaaDissolve'];
    }
  }
  return {hit,dissolve};
}

export function applyHeroRimLight(root:THREE.Object3D,rimColorHex:number,rimStrength=0.34):number{
  let patched=0;
  const rim=new THREE.Color(rimColorHex);
  const tag=`hero-rim-v2-${rimColorHex.toString(16)}-${Math.round(rimStrength*100)}`;
  root.traverse(node=>{
    const mesh=node as THREE.Mesh;
    if(!mesh.isMesh||!mesh.material)return;
    const mats=Array.isArray(mesh.material)?mesh.material:[mesh.material];
    for(const mat of mats){
      if(!(mat instanceof THREE.MeshStandardMaterial))continue;
      if(mat.userData['heroRimTag']===tag)continue;
      mat.userData['heroRimTag']=tag;
      const hitUniform={value:0};
      const dissolveUniform={value:0};
      mat.userData['aaaHitUniform']=hitUniform;
      mat.userData['aaaDissolveUniform']=dissolveUniform;
      const prevCompile=mat.onBeforeCompile;
      const prevKey=mat.customProgramCacheKey?.bind(mat);
      mat.customProgramCacheKey=()=>`${prevKey?prevKey():''}|${tag}`;
      mat.onBeforeCompile=(shader,renderer)=>{
        prevCompile?.call(mat,shader,renderer);
        shader.uniforms['uHeroRimColor']={value:rim};
        shader.uniforms['uHeroRimStrength']={value:rimStrength};
        shader.uniforms['uAaaHitImpulse']=hitUniform;
        shader.uniforms['uAaaDissolve']=dissolveUniform;
        const hasVert=typeof shader.vertexShader==='string';
        if(hasVert){
          shader.vertexShader=shader.vertexShader
            .replace('#include <common>','#include <common>\nvarying vec3 vAaaLocalPos;')
            .replace('#include <begin_vertex>','#include <begin_vertex>\nvAaaLocalPos = transformed;');
        }
        const posExpr=hasVert?'vAaaLocalPos':'vViewPosition';
        shader.fragmentShader=shader.fragmentShader.replace(
          '#include <common>',
          `#include <common>\nuniform vec3 uHeroRimColor;\nuniform float uHeroRimStrength;\nuniform float uAaaHitImpulse;\nuniform float uAaaDissolve;${hasVert?'\nvarying vec3 vAaaLocalPos;':''}`,
        );
        shader.fragmentShader=shader.fragmentShader.replace(
          '#include <dithering_fragment>',
          'if (uAaaDissolve > 0.001) {\n'
          +`  float aaaNoise = fract(sin(dot(${posExpr} * 6.4, vec3(12.9898, 78.233, 37.719))) * 43758.5453);\n`
          +'  if (aaaNoise < uAaaDissolve) discard;\n'
          +'  float aaaBurn = 1.0 - smoothstep(uAaaDissolve, uAaaDissolve + 0.085, aaaNoise);\n'
          +'  gl_FragColor.rgb += (uHeroRimColor * 2.3 + vec3(0.62, 0.26, 0.07)) * aaaBurn;\n'
          +'}\n'
          +'vec3 heroRimN = normalize(normal);\n'
          +'vec3 heroRimV = normalize(vViewPosition);\n'
          +'float heroRimDot = clamp(dot(heroRimN, heroRimV), 0.0, 1.0);\n'
          +'float heroRimFresnel = pow(1.0 - heroRimDot, 2.55);\n'
          +'float heroRimSky = clamp(dot(heroRimN, normalize((viewMatrix * vec4(0.0, 1.0, 0.0, 0.0)).xyz)) * 0.5 + 0.5, 0.0, 1.0);\n'
          +'float heroRimDirectional = 0.54 + 0.46 * heroRimSky;\n'
          +'vec3 heroRimSunWarm = vec3(0.0);\n'
          +'vec3 heroRimCoolBack = vec3(0.0);\n'
          +'#if NUM_DIR_LIGHTS > 0\n'
          +'vec3 heroRimSun = normalize(directionalLights[0].direction);\n'
          +'float heroRimSunSide = smoothstep(-0.15, 0.72, dot(heroRimN, heroRimSun));\n'
          +'float heroRimBackSide = smoothstep(-0.15, 0.75, dot(heroRimN, -heroRimSun));\n'
          +'heroRimSunWarm = vec3(1.0, 0.78, 0.46) * heroRimSunSide * 0.52;\n'
          +'heroRimCoolBack = vec3(0.36, 0.72, 1.0) * heroRimBackSide * 0.42;\n'
          +'float heroRimBacklit = 1.0 - smoothstep(-0.55, 0.35, dot(heroRimSun, heroRimV));\n'
          +'heroRimDirectional *= 0.65 + 0.50 * heroRimSunSide * (0.45 + 0.55 * heroRimBacklit);\n'
          +'#endif\n'
          +'float heroRimLuma = dot(uHeroRimColor, vec3(0.299, 0.587, 0.114));\n'
          +'vec3 heroRimTint = clamp(mix(vec3(heroRimLuma), uHeroRimColor, 1.28), 0.0, 1.0);\n'
          +'gl_FragColor.rgb += (heroRimTint * heroRimDirectional + heroRimSunWarm + heroRimCoolBack) * heroRimFresnel * uHeroRimStrength;\n'
          +'if (uAaaHitImpulse > 0.001) {\n'
          +'  float aaaHitFresnel = pow(1.0 - heroRimDot, 2.8);\n'
          +'  gl_FragColor.rgb += vec3(1.0, 0.96, 0.89) * (0.35 + 0.85 * aaaHitFresnel) * uAaaHitImpulse * 1.35;\n'
          +'}\n'
          +'#include <dithering_fragment>',
        );
      };
      mat.needsUpdate=true;
      patched++;
    }
    if(mesh.userData['aaaCombatHooked']!==true){
      mesh.userData['aaaCombatHooked']=true;
      const prevBefore=mesh.onBeforeRender;
      mesh.onBeforeRender=function(renderer,scene,camera,geometry,material,group){
        prevBefore?.call(this,renderer,scene,camera,geometry,material,group);
        const state=readAncestorCombatState(this);
        const hu=material.userData?.['aaaHitUniform'] as {value:number}|undefined;
        const du=material.userData?.['aaaDissolveUniform'] as {value:number}|undefined;
        if(hu)hu.value=state.hit;
        if(du)du.value=state.dissolve;
      };
    }
  });
  return patched;
}

export interface TwilightCanyonMist{
  readonly root:THREE.Group;
  /** Keeps the periodic mist tile centred on the camera focus and drifts it slowly. */
  update(focusX:number,seconds:number):void;
  dispose():void;
}

/**
 * Soft painted twilight mist ribbons drifting along the distant outer gorge/treeline
 * (|z| = 15..28 m, y = 0.8..2.9 m). Alpha is baked per vertex from a periodic low-frequency
 * noise, so the material needs no texture sampler and the single draw call is cheap.
 */
export function createTwilightCanyonMist():TwilightCanyonMist{
  const PERIOD=36,HALF_SPAN=108,STEP=3;
  const bands:Array<{z:number;y:number;height:number;alpha:number;phase:number}>=[
    {z:15.6,y:.8,height:1.1,alpha:.30,phase:.4},
    {z:20.4,y:1.35,height:1.5,alpha:.34,phase:2.1},
    {z:27.0,y:1.9,height:1.0,alpha:.28,phase:4.3},
  ];
  const noise=(x:number,phase:number)=>{
    const u=x/PERIOD*Math.PI*2;
    const n=.5+.5*(.55*Math.sin(u+phase)+.3*Math.sin(u*3+phase*1.7)+.15*Math.sin(u*7+phase*.6));
    return Math.pow(Math.min(1,Math.max(0,n)),1.5);
  };
  const rows=[0,.3,.7,1],envelope=[0,.85,1,0];
  const positions:number[]=[],colors:number[]=[],indices:number[]=[];
  const tint=new THREE.Color('#8fd8da');
  for(const side of [-1,1] as const){
    for(const band of bands){
      const zPlane=side*band.z;
      const base=positions.length/3;
      const columns=Math.round(HALF_SPAN*2/STEP);
      for(let column=0;column<=columns;column++){
        const x=-HALF_SPAN+column*STEP;
        const edge=Math.min(1,Math.min(column,columns-column)/6);
        const density=noise(x,band.phase+(side<0?1.3:0))*edge;
        for(let row=0;row<rows.length;row++){
          positions.push(x,band.y+band.height*rows[row]!+.12*Math.sin(x*.21+band.phase),zPlane);
          colors.push(tint.r,tint.g,tint.b,band.alpha*envelope[row]!*density);
        }
      }
      for(let column=0;column<columns;column++)for(let row=0;row<rows.length-1;row++){
        const a=base+column*rows.length+row,b=a+rows.length;
        indices.push(a,b,a+1,a+1,b,b+1);
      }
    }
  }
  const geometry=new THREE.BufferGeometry();
  geometry.setAttribute('position',new THREE.Float32BufferAttribute(positions,3));
  geometry.setAttribute('color',new THREE.Float32BufferAttribute(colors,4));
  geometry.setIndex(indices);
  geometry.computeBoundingSphere();
  const material=new THREE.MeshBasicMaterial({vertexColors:true,transparent:true,depthWrite:false,side:THREE.DoubleSide,fog:false});
  const mesh=new THREE.Mesh(geometry,material);
  mesh.name='TwilightCanyonMistRibbons';mesh.frustumCulled=false;mesh.castShadow=false;mesh.receiveShadow=false;mesh.raycast=()=>{};
  const root=new THREE.Group();root.name='TwilightCanyonMist';root.userData['renderRole']='world';root.add(mesh);
  let clock=0,disposed=false;
  const place=(focusX:number)=>{
    const drift=(clock*.35)%PERIOD;
    root.position.x=Math.round((focusX-drift)/PERIOD)*PERIOD+drift;
  };
  place(0);
  return {
    root,
    update(focusX,seconds){clock+=Math.max(0,seconds);place(focusX);},
    dispose(){if(disposed)return;disposed=true;geometry.dispose();material.dispose();root.clear();},
  };
}

/**
 * Injects world-space multi-frequency Arcane splatmap & biome variation onto
 * terrain MeshStandardMaterials to break up tile repetition with zero extra
 * texture lookups (warm worn stone furrow vs damp mossy road edges & forest patches).
 */
export function applyArcaneTerrainSplat(material:THREE.MeshStandardMaterial,kind:'road'|'forest'):boolean{
  const tag=`arcane-splat-${kind}`;
  if(material.userData['arcaneSplatTag']===tag)return false;
  material.userData['arcaneSplatTag']=tag;
  const prevCompile=material.onBeforeCompile;
  const prevKey=material.customProgramCacheKey?.bind(material);
  material.customProgramCacheKey=()=>`${prevKey?prevKey():''}|${tag}`;
  const isRoad=kind==='road';
  material.onBeforeCompile=(shader,renderer)=>{
    prevCompile?.call(material,shader,renderer);
    shader.vertexShader=shader.vertexShader.replace(
      '#include <common>',
      '#include <common>\nvarying vec3 vArcaneWorldPos;',
    );
    shader.vertexShader=shader.vertexShader.replace(
      '#include <worldpos_vertex>',
      '#include <worldpos_vertex>\nvArcaneWorldPos = (modelMatrix * vec4(transformed, 1.0)).xyz;',
    );
    shader.fragmentShader=shader.fragmentShader.replace(
      '#include <common>',
      '#include <common>\nvarying vec3 vArcaneWorldPos;',
    );
    const splatChunk=isRoad
      ? `
      {
        vec2 wp = vArcaneWorldPos.xz;
        vec2 f1 = abs(fract(wp * vec2(0.0135, 0.022) + vec2(wp.y * 0.008, -wp.x * 0.006)) - 0.5) * 4.0 - 1.0;
        vec2 f2 = abs(fract(wp * vec2(0.068, 0.059) + vec2(wp.y * 0.046, -wp.x * 0.081)) - 0.5) * 4.0 - 1.0;
        float macro = clamp((f1.x + f1.y) * 0.5, -1.0, 1.0);
        float grain = f2.x * f2.y;
        float edgeWear = smoothstep(2.1, 4.4, abs(wp.y));
        vec3 warmStone = vec3(1.045, 1.018, 0.962);
        vec3 coolMossEdge = vec3(0.895, 0.965, 0.910);
        vec3 tint = mix(warmStone, coolMossEdge, edgeWear * (0.58 + 0.22 * macro));
        diffuseColor.rgb *= tint * (1.0 + 0.045 * macro + 0.025 * grain);
      }
      #include <map_fragment>`
      : `
      {
        vec2 wp = vArcaneWorldPos.xz;
        vec2 f1 = abs(fract(wp * vec2(0.0115, 0.015) + vec2(wp.y * 0.007, wp.x * 0.005)) - 0.5) * 4.0 - 1.0;
        float macro = clamp((f1.x + f1.y) * 0.5, -1.0, 1.0);
        float patchMask = smoothstep(-0.25, 0.65, macro);
        vec3 deepMoss = vec3(0.905, 0.972, 0.925);
        vec3 sunlitLichen = vec3(1.045, 1.028, 0.955);
        diffuseColor.rgb *= mix(deepMoss, sunlitLichen, patchMask * 0.72);
      }
      #include <map_fragment>`;
    shader.fragmentShader=shader.fragmentShader.replace('#include <map_fragment>',splatChunk);
  };
  material.needsUpdate=true;
  return true;
}

/**
 * Injects botanical conifer needle-fringe silhouette breakup + twilight subsurface
 * rim transmission onto pine MeshStandardMaterials (zero extra texture fetches).
 */
export function applyPineNeedleCutoutShader(material:THREE.MeshStandardMaterial):boolean{
  const tag='arcane-pine-needle-cutout-v1';
  if(material.userData['pineCutoutTag']===tag)return false;
  material.userData['pineCutoutTag']=tag;
  material.alphaTest=0.42;
  material.side=THREE.DoubleSide;
  const prevCompile=material.onBeforeCompile;
  const prevKey=material.customProgramCacheKey?.bind(material);
  material.customProgramCacheKey=()=>`${prevKey?prevKey():''}|${tag}`;
  material.onBeforeCompile=(shader,renderer)=>{
    prevCompile?.call(material,shader,renderer);
    shader.vertexShader=shader.vertexShader
      .replace('#include <common>','#include <common>\nvarying vec2 vPineLocalUv;\nvarying vec3 vPineViewNrm;')
      .replace('#include <defaultnormal_vertex>','#include <defaultnormal_vertex>\nvPineViewNrm = normalize(transformedNormal);')
      .replace('#include <begin_vertex>','#include <begin_vertex>\nvPineLocalUv = uv;');
    shader.fragmentShader=shader.fragmentShader
      .replace('#include <common>','#include <common>\nvarying vec2 vPineLocalUv;\nvarying vec3 vPineViewNrm;')
      .replace(
        '#include <alphatest_fragment>',
        `{
          float pGrazing = 1.0 - abs(normalize(vPineViewNrm).z);
          float needleComb = sin(vPineLocalUv.x * 46.0 + vPineLocalUv.y * 19.0) * 0.5 + 0.5;
          float tuft = sin(vPineLocalUv.x * 17.0 - vPineLocalUv.y * 23.0) * 0.5 + 0.5;
          float fringeAlpha = mix(1.0, 0.28 + 0.72 * (0.62 * needleComb + 0.38 * tuft), smoothstep(0.62, 0.96, pGrazing));
          diffuseColor.a *= fringeAlpha;
          diffuseColor.rgb += vec3(0.06, 0.13, 0.08) * pow(clamp(pGrazing, 0.0, 1.0), 2.4);
        }
        #include <alphatest_fragment>`,
      );
  };
  material.needsUpdate=true;
  return true;
}

export interface ArcaneShieldWardInput {
  readonly id:number;
  readonly team:0|1;
  readonly alive:boolean;
  readonly shield:number;
  readonly x:number;
  readonly z:number;
}

export interface ArcaneShieldWards {
  readonly root:THREE.Group;
  sync(heroes:readonly ArcaneShieldWardInput[]):void;
  update(seconds:number,resolveHeroRoot?:(id:number)=>THREE.Object3D|null):void;
  activeCount():number;
  dispose():void;
}

/**
 * Pooled 3D Fresnel Hexagonal Arcane Ward Shield Domes (`toneMapped: false`, `fwidth()`
 * anti-aliased hex-lattice + view-space Fresnel^2.4 refraction shell) for shielded heroes.
 */
export function createArcaneShieldWards(parent:THREE.Object3D):ArcaneShieldWards{
  const root=new THREE.Group();
  root.name='ArcaneShieldWards';
  parent.add(root);
  const geometry=new THREE.SphereGeometry(0.96,24,16,0,Math.PI*2,0,Math.PI*0.64);
  const timeUniform={value:0};
  const makeWardMaterial=(teamIndex:0|1)=>{
    const edgeCol=new THREE.Color(teamIndex===0?0x7ef8ff:0xffb06a);
    const coreCol=new THREE.Color(teamIndex===0?0x1a8fb0:0xb8462a);
    const mat=new THREE.MeshBasicMaterial({
      color:teamIndex===0?0x7ef8ff:0xffb06a,
      transparent:true,
      opacity:0.86,
      depthWrite:false,
      side:THREE.DoubleSide,
      toneMapped:false,
    });
    const tag=`arcane-hex-ward-v1-${teamIndex}`;
    mat.customProgramCacheKey=()=>tag;
    mat.userData['wardTimeUniform']=timeUniform;
    mat.onBeforeCompile=(shader)=>{
      shader.uniforms['uWardEdge']={value:edgeCol};
      shader.uniforms['uWardCore']={value:coreCol};
      shader.uniforms['uWardTime']=timeUniform;
      shader.vertexShader=shader.vertexShader
        .replace('#include <common>','#include <common>\nvarying vec3 vWardObjPos;\nvarying vec3 vWardViewDir;\nvarying vec3 vWardViewNrm;')
        .replace(
          '#include <begin_vertex>',
          '#include <begin_vertex>\nvWardObjPos = position;\nvec4 wardMv = modelViewMatrix * vec4(transformed, 1.0);\nvWardViewDir = normalize(-wardMv.xyz);\nvWardViewNrm = normalize(normalMatrix * normalize(position));',
        );
      shader.fragmentShader=shader.fragmentShader
        .replace('#include <common>','#include <common>\nuniform vec3 uWardEdge;\nuniform vec3 uWardCore;\nuniform float uWardTime;\nvarying vec3 vWardObjPos;\nvarying vec3 vWardViewDir;\nvarying vec3 vWardViewNrm;')
        .replace(
          'vec4 diffuseColor = vec4( diffuse, opacity );',
          `float wFres = pow(1.0 - abs(dot(normalize(vWardViewNrm), normalize(vWardViewDir))), 2.35);
          vec2 hUv = vec2(atan(vWardObjPos.z, vWardObjPos.x) * 3.8197, vWardObjPos.y * 5.2 - uWardTime * 0.65);
          vec2 hA = fract(hUv) - 0.5;
          vec2 hB = fract(hUv + 0.5) - 0.5;
          vec2 hG = dot(hA, hA) < dot(hB, hB) ? hA : hB;
          float hexDist = max(abs(hG.x) * 0.866025 + abs(hG.y) * 0.5, abs(hG.y));
          float hexW = max(fwidth(hexDist), 0.018);
          float hexLine = smoothstep(0.44 - hexW, 0.48 + hexW, hexDist);
          float baseFade = smoothstep(0.02, 0.24, vWardObjPos.y + 0.15);
          float pulse = 0.88 + 0.12 * sin(uWardTime * 5.4 + vWardObjPos.y * 4.0);
          vec3 wCol = mix(uWardCore, uWardEdge, clamp(wFres * 0.85 + hexLine * 0.65, 0.0, 1.0)) * pulse;
          float wAlpha = clamp((wFres * 0.62 + hexLine * 0.34 + 0.06) * baseFade, 0.0, 0.84);
          vec4 diffuseColor = vec4(wCol, wAlpha);`,
        );
    };
    return mat;
  };
  const materials:[THREE.MeshBasicMaterial,THREE.MeshBasicMaterial]=[makeWardMaterial(0),makeWardMaterial(1)];
  const active=new Map<number,THREE.Mesh>();
  const pool:THREE.Mesh[]=[];
  let clock=0,disposed=false;

  return {
    root,
    sync(heroes){
      if(disposed)return;
      const seen=new Set<number>();
      for(let i=0;i<heroes.length;i++){
        const h=heroes[i]!;
        if(!h.alive||!(h.shield>0))continue;
        seen.add(h.id);
        let dome=active.get(h.id);
        if(!dome){
          dome=pool.pop()??new THREE.Mesh(geometry,materials[h.team]);
          dome.name=`shield-ward-${h.id}`;
          dome.renderOrder=11;
          dome.raycast=()=>{};
          active.set(h.id,dome);
          root.add(dome);
        }
        dome.material=materials[h.team];
        dome.position.set(h.x,0.88,h.z);
        dome.visible=true;
      }
      for(const [id,dome] of active){
        if(!seen.has(id)){
          dome.visible=false;
          root.remove(dome);
          active.delete(id);
          if(pool.length<12)pool.push(dome);
        }
      }
    },
    update(seconds,resolveHeroRoot){
      if(disposed)return;
      clock+=Math.max(0,seconds);
      timeUniform.value=clock;
      for(const [id,dome] of active){
        const heroObj=resolveHeroRoot?.(id);
        if(heroObj){
          dome.position.set(heroObj.position.x,0.88,heroObj.position.z);
        }
      }
    },
    activeCount(){
      return active.size;
    },
    dispose(){
      if(disposed)return;
      disposed=true;
      active.clear();
      pool.length=0;
      root.clear();
      parent.remove(root);
      geometry.dispose();
      materials[0].dispose();
      materials[1].dispose();
    },
  };
}
