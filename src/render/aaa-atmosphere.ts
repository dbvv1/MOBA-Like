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
 * Injects subtle view-dependent Fresnel Rim Lighting onto hero MeshStandardMaterials
 * for crisp League/Arcane-style figure-ground separation over the forest lane.
 */
export function applyHeroRimLight(root:THREE.Object3D,rimColorHex:number,rimStrength=0.34):number{
  let patched=0;
  const rim=new THREE.Color(rimColorHex);
  const tag=`hero-rim-${rimColorHex.toString(16)}-${Math.round(rimStrength*100)}`;
  root.traverse(node=>{
    const mesh=node as THREE.Mesh;
    if(!mesh.isMesh||!mesh.material)return;
    const mats=Array.isArray(mesh.material)?mesh.material:[mesh.material];
    for(const mat of mats){
      if(!(mat instanceof THREE.MeshStandardMaterial))continue;
      if(mat.userData['heroRimTag']===tag)continue;
      mat.userData['heroRimTag']=tag;
      const prevCompile=mat.onBeforeCompile;
      const prevKey=mat.customProgramCacheKey?.bind(mat);
      mat.customProgramCacheKey=()=>`${prevKey?prevKey():''}|${tag}`;
      mat.onBeforeCompile=(shader,renderer)=>{
        prevCompile?.call(mat,shader,renderer);
        shader.uniforms['uHeroRimColor']={value:rim};
        shader.uniforms['uHeroRimStrength']={value:rimStrength};
        shader.fragmentShader=shader.fragmentShader.replace(
          '#include <common>',
          '#include <common>\nuniform vec3 uHeroRimColor;\nuniform float uHeroRimStrength;',
        );
        shader.fragmentShader=shader.fragmentShader.replace(
          '#include <dithering_fragment>',
          'float heroRimFresnel = pow(1.0 - clamp(dot(normalize(normal), normalize(vViewPosition)), 0.0, 1.0), 2.8);\n'
          +'gl_FragColor.rgb += uHeroRimColor * heroRimFresnel * uHeroRimStrength;\n'
          +'#include <dithering_fragment>',
        );
      };
      mat.needsUpdate=true;
      patched++;
    }
  });
  return patched;
}
