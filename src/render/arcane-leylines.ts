import * as THREE from 'three';
import layout from '../../asset-pipeline/terrain-composition/source/layout.json';
import {ensureUv1Attribute,type NanoBananaEnvironmentPack} from './nano-banana-pbr.js';
import {CRYSTAL_BLOOM_LAYER} from './selective-bloom.js';

type P3=readonly [number,number,number];
type Profile=ReadonlyArray<readonly [number,number]>;
type Edge=(x:number)=>{south:number;north:number};
export interface LeylineHost{geometries:THREE.BufferGeometry[];materials:THREE.Material[]}

const smooth=(a:number,b:number,v:number)=>{const t=Math.min(1,Math.max(0,(v-a)/(b-a)));return t*t*(3-2*t);};
const LIMESTONE=['#8d8b88','#82817f','#96938e'].map(c=>new THREE.Color(c));
const BASALT=['#353944','#2b2f39','#3f4450'].map(c=>new THREE.Color(c));
const WATER_BLUE=new THREE.Color('#1d5e6e'),WATER_AMBER=new THREE.Color('#6e3d28');
const RUNE_BLUE=new THREE.Color('#2c8d9e'),RUNE_AMBER=new THREE.Color('#a8562c');
const waterColor=(x:number)=>new THREE.Color().lerpColors(WATER_BLUE,WATER_AMBER,smooth(-4,4,x));
const runeColor=(x:number)=>new THREE.Color().lerpColors(RUNE_BLUE,RUNE_AMBER,smooth(-1.5,1.5,x));

/** Vertex-coloured, flat-shaded triangle soup. Each polygon is oriented away
 * from an interior reference point, so callers never reason about winding. */
class MeshData{
  readonly positions:number[]=[];readonly normals:number[]=[];readonly colors:number[]=[];readonly uvs:number[]=[];
  constructor(private readonly uvScale:number){}
  get empty(){return this.positions.length===0;}
  face(points:readonly P3[],inside:P3,color:THREE.Color|readonly THREE.Color[]){
    const n=points.length;let nx=0,ny=0,nz=0,cx=0,cy=0,cz=0;
    for(let i=0;i<n;i++){
      const a=points[i]!,b=points[(i+1)%n]!;
      nx+=(a[1]-b[1])*(a[2]+b[2]);ny+=(a[2]-b[2])*(a[0]+b[0]);nz+=(a[0]-b[0])*(a[1]+b[1]);
      cx+=a[0];cy+=a[1];cz+=a[2];
    }
    const length=Math.hypot(nx,ny,nz);if(length<1e-10)return;
    nx/=length;ny/=length;nz/=length;
    const flip=nx*(cx/n-inside[0])+ny*(cy/n-inside[1])+nz*(cz/n-inside[2])<0;
    if(flip){nx=-nx;ny=-ny;nz=-nz;}
    if(ny<-.95)return;
    const order=points.map((_,i)=>flip?n-1-i:i);
    const colorAt=(i:number)=>Array.isArray(color)?(color as readonly THREE.Color[])[i]!:color as THREE.Color;
    for(let i=1;i<n-1;i++)for(const slot of [0,i,i+1]){
      const index=order[slot]!,p=points[index]!,c=colorAt(index);
      this.positions.push(p[0],p[1],p[2]);this.normals.push(nx,ny,nz);this.colors.push(c.r,c.g,c.b);
      const ax=Math.abs(nx),ay=Math.abs(ny),az=Math.abs(nz);
      if(ay>=ax&&ay>=az)this.uvs.push(p[0]*this.uvScale,p[2]*this.uvScale);
      else if(ax>=az)this.uvs.push(p[2]*this.uvScale,p[1]*this.uvScale);
      else this.uvs.push(p[0]*this.uvScale,p[1]*this.uvScale);
    }
  }
  /** Chamfered axis-aligned stone block (bottom face omitted; it is buried). */
  block(x0:number,x1:number,z0:number,z1:number,y0:number,y1:number,bevel:number,color:THREE.Color){
    if(x1-x0<.05||z1-z0<.05)return;
    const b=Math.min(bevel,(x1-x0)*.4,(z1-z0)*.4,(y1-y0)*.4),ym=y1-b;
    const inside:P3=[(x0+x1)/2,(y0+y1)/2,(z0+z1)/2];
    const foot:P3[]=[[x0,0,z0],[x1,0,z0],[x1,0,z1],[x0,0,z1]];
    const top:P3[]=[[x0+b,y1,z0+b],[x1-b,y1,z0+b],[x1-b,y1,z1-b],[x0+b,y1,z1-b]];
    for(let i=0;i<4;i++){
      const a=foot[i]!,c=foot[(i+1)%4]!;
      this.face([[a[0],y0,a[2]],[c[0],y0,c[2]],[c[0],ym,c[2]],[a[0],ym,a[2]]],inside,color);
      this.face([[a[0],ym,a[2]],[c[0],ym,c[2]],top[(i+1)%4]!,top[i]!],inside,color);
    }
    this.face(top,inside,color);
  }
  /** Prism swept from p0 to p1 along the lateral axis `n`; profile is a closed polygon of (offset,y). */
  sweep(p0:readonly [number,number],p1:readonly [number,number],n:readonly [number,number],profile:Profile,color:THREE.Color){
    const k=profile.length;let oc=0,yc=0;for(const [o,y] of profile){oc+=o/k;yc+=y/k;}
    const at=(p:readonly [number,number],j:number):P3=>[p[0]+n[0]*profile[j]![0],profile[j]![1],p[1]+n[1]*profile[j]![0]];
    const inside:P3=[(p0[0]+p1[0])/2+n[0]*oc,yc,(p0[1]+p1[1])/2+n[1]*oc];
    for(let j=0;j<k;j++){const m=(j+1)%k;this.face([at(p0,j),at(p0,m),at(p1,m),at(p1,j)],inside,color);}
    this.face(profile.map((_,j)=>at(p0,j)),inside,color);
    this.face(profile.map((_,j)=>at(p1,j)),inside,color);
  }
  /** Smooth 48-segment carved circular basin ring around (cx,cz) (eliminates sharp 8-sided octagon wireframe edges). */
  ring(cx:number,cz:number,profile:Profile,color:THREE.Color|((x:number)=>THREE.Color)){
    const SEG=48,step=(Math.PI*2)/SEG;
    const k=profile.length;let rc=0,yc=0;for(const [r,y] of profile){rc+=r/k;yc+=y/k;}
    const at=(i:number,j:number):P3=>{const a=(i+.5)*step,R=profile[j]![0];return [cx+Math.cos(a)*R,profile[j]![1],cz+Math.sin(a)*R];};
    for(let i=0;i<SEG;i++){
      const side=(i+1)*step,inside:P3=[cx+Math.cos(side)*rc,yc,cz+Math.sin(side)*rc];
      for(let j=0;j<k;j++){
        const m=(j+1)%k,pts=[at(i,j),at(i+1,j),at(i+1,m),at(i,m)];
        const c=typeof color==='function'?pts.map(p=>color(p[0])):color;
        this.face(pts,inside,c);
      }
    }
  }
  toGeometry(){
    const geometry=new THREE.BufferGeometry();
    geometry.setAttribute('position',new THREE.Float32BufferAttribute(this.positions,3));
    geometry.setAttribute('normal',new THREE.Float32BufferAttribute(this.normals,3));
    geometry.setAttribute('color',new THREE.Float32BufferAttribute(this.colors,3));
    geometry.setAttribute('uv',new THREE.Float32BufferAttribute(this.uvs,2));
    ensureUv1Attribute(geometry);
    geometry.computeBoundingSphere();
    return geometry;
  }
}

/** Upward ribbon between consecutive samples; the lateral axis is `lateral` (unit XZ). */
interface Sample{x:number;y:number;z:number}
function ribbon(d:MeshData,samples:readonly Sample[],halfWidth:number,lateral:readonly [number,number],colorAt:(s:Sample)=>THREE.Color){
  for(let i=0;i+1<samples.length;i++){
    const a=samples[i]!,b=samples[i+1]!;
    const pts:P3[]=[[a.x-lateral[0]*halfWidth,a.y,a.z-lateral[1]*halfWidth],[a.x+lateral[0]*halfWidth,a.y,a.z+lateral[1]*halfWidth],[b.x+lateral[0]*halfWidth,b.y,b.z+lateral[1]*halfWidth],[b.x-lateral[0]*halfWidth,b.y,b.z-lateral[1]*halfWidth]];
    const ref:P3=[(a.x+b.x)/2,Math.min(a.y,b.y)-1,(a.z+b.z)/2];
    d.face(pts,ref,[colorAt(a),colorAt(a),colorAt(b),colorAt(b)]);
  }
}
function subtract(x0:number,x1:number,gaps:ReadonlyArray<readonly [number,number]>){
  let pieces:Array<[number,number]>=[[x0,x1]];
  for(const [g0,g1] of gaps){
    const next:Array<[number,number]>=[];
    for(const [a,b] of pieces){
      if(b<=g0||a>=g1){next.push([a,b]);continue;}
      if(a<g0)next.push([a,g0]);
      if(b>g1)next.push([g1,b]);
    }
    pieces=next;
  }
  return pieces.filter(([a,b])=>b-a>.3);
}

const CANAL_WATER_Y=-.72;

function segHash(x:number,s:number){
  const v=Math.sin(x*12.9898+s*78.233)*43758.5453;
  return v-Math.floor(v);
}

/** Sculpted limestone/basalt aqueduct masonry, specular leyline water and
 * bloom-layer rune cores. Canal geometry mirrors `canyon-profile.ts`. */
export function buildArcaneLeylineArchitecture(root:THREE.Group,nbPack:NanoBananaEnvironmentPack|undefined,_edgeAt:Edge,host:LeylineHost){
  const minX=layout.world.minX,maxX=layout.world.maxX,reach=45;
  const feederGaps=layout.clearings.map(c=>[c.x-.85,c.x+.85] as const);
  const sides=[-1,1] as const;
  let tone=0;
  const stone=()=>LIMESTONE[tone++%LIMESTONE.length]!,dark=()=>BASALT[tone++%BASALT.length]!;

  // ---- Masonry (organic weathered stone bridge parapet + deepened retaining wall) ----
  const masonry=new MeshData(.5);
  for(const s of sides){
    let index=0;
    // Inner parapet curb: broken up organically with chipped moss embrasures & varied block heights
    // so it reads as weathered hand-carved bridge stonework rather than a rigid uniform wall strip.
    for(let x=minX;x<maxX;x+=3.2,index++){
      const h=segHash(x,s*3.1);
      const erodedGap=h>0.78;
      for(const [a,b] of subtract(x+.06,Math.min(x+3.2,maxX)-.06,feederGaps)){
        const jitter=(h-.5)*.14;
        const zInner=s<0?-9.12+jitter*.5:9.12+jitter*.5;
        const zOuter=s<0?-9.52-h*.10:9.52+h*.10;
        const z0=Math.min(zInner,zOuter),z1=Math.max(zInner,zOuter);
        // Deepened retaining foundation down to canal floor (-1.28)
        const topY=erodedGap?(.05+h*.04):(.18+h*.15);
        masonry.block(a,b,z0,z1,-1.28,topY,.065,index%3===1?dark():stone());
      }
    }
    // Outer canyon retaining embankment: staggered weathered courses with recessed mossy breaks.
    index=0;
    for(let x=minX-1.6;x<maxX;x+=3.6,index++){
      const h=segHash(x+7.3,s*5.7);
      if(h>0.82)continue; // Organic mossy embankment spill-over break
      const a=Math.max(x+.08,minX),b=Math.min(x+3.6,maxX)-.08;
      const z0=s<0?-11.46-h*.12:10.98-h*.06;
      const z1=s<0?-10.98+h*.06:11.46+h*.12;
      const topY=.20+h*.22;
      masonry.block(a,b,z0,z1,-1.28,topY,.07,index%4===2?dark():stone());
    }
    // Sculpted stepped Gothic buttress piers & arched aqueduct struts every 12 m
    for(let x=minX+10;x<maxX-6;x+=12){
      if(layout.clearings.some(c=>Math.abs(x-c.x)<2.6))continue;
      const zPier0=s<0?-9.72:9.04,zPier1=s<0?-9.04:9.72;
      // Stepped pier base + beveled capstone
      masonry.block(x-.56,x+.56,zPier0,zPier1,-1.28,.44,.08,dark());
      masonry.block(x-.42,x+.42,zPier0+.08,zPier1-.08,.40,.58,.06,stone());
      // Sunken aqueduct cross-arch spanning the deepened glowing river
      const zArch0=s<0?-11.12:9.48,zArch1=s<0?-9.48:11.12;
      masonry.block(x-.48,x+.48,zArch0,zArch1,-.48,.16,.08,dark());
    }
  }
  // Road borders and monument clearings stay 100% organic painterly moss/stone/basalt splatmap
  // (ZERO rigid roadside neon-cyan curb rails or geometric clearing trenches).

  // ---- Water (deeply recessed sunken canyon canal |z| = 10.25m, y = -0.72m) -----
  const water=new MeshData(.3);
  const xs:number[]=[];for(let x=minX-reach;x<=maxX+reach+.001;x+=2)xs.push(x);
  for(const s of sides){
    ribbon(water,xs.map(x=>({x,y:CANAL_WATER_Y,z:s*10.25})),.82,[0,1],p=>waterColor(p.x));
  }

  // ---- Rune cores (submerged sunken canal arcane energy vein) ---------------
  const cores=new MeshData(.5);
  for(const s of sides){
    for(let x=minX-reach;x<maxX+reach;x+=4.4){
      const row:Sample[]=[];for(let k=0;k<=3;k++)row.push({x:x+k,y:CANAL_WATER_Y+.015,z:s*10.25});
      ribbon(cores,row,.09,[0,1],p=>runeColor(p.x));
    }
  }

  // ---- Meshes -------------------------------------------------------------
  const stoneMaterial=new THREE.MeshStandardMaterial({color:0xffffff,vertexColors:true,roughness:.84,metalness:.04});
  if(nbPack){
    stoneMaterial.map=nbPack.stoneSlabs.baseColor;stoneMaterial.normalMap=nbPack.stoneSlabs.normal;stoneMaterial.normalScale.set(1.25,1.25);
    stoneMaterial.roughnessMap=nbPack.stoneSlabs.orm;stoneMaterial.aoMap=nbPack.stoneSlabs.orm;stoneMaterial.aoMapIntensity=.7;
    if(nbPack.pmremTexture){stoneMaterial.envMap=nbPack.pmremTexture;stoneMaterial.envMapIntensity=.6;}
  }
  const canalTimeUniform={value:0};
  const waterMaterial=new THREE.MeshStandardMaterial({color:0xffffff,vertexColors:true,roughness:.09,metalness:.22,emissive:new THREE.Color('#144252'),emissiveIntensity:.85,polygonOffset:true,polygonOffsetFactor:-2,polygonOffsetUnits:-2});
  if(nbPack){
    waterMaterial.map=nbPack.arcaneWater.baseColor;waterMaterial.normalMap=nbPack.arcaneWater.normal;waterMaterial.normalScale.set(1.45,1.45);
    if(nbPack.pmremTexture){waterMaterial.envMap=nbPack.pmremTexture;waterMaterial.envMapIntensity=1.65;}
  }
  waterMaterial.onBeforeCompile=shader=>{
    shader.uniforms['uCanalTime']=canalTimeUniform;
    shader.vertexShader=shader.vertexShader
      .replace('#include <common>','#include <common>\nvarying vec3 vCanalWorldPos;')
      .replace('#include <begin_vertex>','#include <begin_vertex>\nvCanalWorldPos = (modelMatrix * vec4(transformed, 1.0)).xyz;');
    shader.fragmentShader=shader.fragmentShader
      .replace('#include <common>','#include <common>\nuniform float uCanalTime;\nvarying vec3 vCanalWorldPos;')
      .replace(
        '#include <emissivemap_fragment>',
        '#include <emissivemap_fragment>\n'
        +'float canalEdge = abs(abs(vCanalWorldPos.z) - 10.25) / 0.82;\n'
        +'float canalFoam = smoothstep(0.68, 0.98, canalEdge);\n'
        +'float w1 = sin(vCanalWorldPos.x * 1.45 - uCanalTime * 2.1 + vCanalWorldPos.z * 2.8);\n'
        +'float w2 = sin(vCanalWorldPos.x * 2.7 + uCanalTime * 1.6 - vCanalWorldPos.z * 3.4);\n'
        +'float caustic = pow(clamp(0.5 + 0.5 * w1 * w2, 0.0, 1.0), 3.0);\n'
        +'float sideMix = smoothstep(-5.0, 5.0, vCanalWorldPos.x);\n'
        +'vec3 veinCol = mix(vec3(0.24, 0.88, 0.96), vec3(1.0, 0.58, 0.24), sideMix);\n'
        +'totalEmissiveRadiance += veinCol * (caustic * 0.55 + canalFoam * 0.36);\n',
      );
  };
  waterMaterial.customProgramCacheKey=()=>'arcane-leyline-water-caustic-v2';
  const coreMaterial=new THREE.MeshStandardMaterial({color:0x10242a,vertexColors:true,roughness:.36,metalness:.08,emissive:0xffffff,emissiveIntensity:.68,polygonOffset:true,polygonOffsetFactor:-3,polygonOffsetUnits:-3});
  // Vertex colour also drives the glow so each team side radiates its own hue.
  coreMaterial.onBeforeCompile=shader=>{
    shader.fragmentShader=shader.fragmentShader.replace('#include <emissivemap_fragment>','#include <emissivemap_fragment>\n#ifdef USE_COLOR\ntotalEmissiveRadiance*=vColor.rgb;\n#endif');
  };
  coreMaterial.customProgramCacheKey=()=>'arcane-leyline-rune-core-v1';
  host.materials.push(stoneMaterial,waterMaterial,coreMaterial);

  const attach=(name:string,data:MeshData,material:THREE.Material,shadows:boolean,bloom:boolean)=>{
    if(data.empty)return undefined;
    const geometry=data.toGeometry(),mesh=new THREE.Mesh(geometry,material);
    mesh.name=name;mesh.castShadow=shadows;mesh.receiveShadow=true;mesh.raycast=()=>{};
    if(bloom)mesh.layers.enable(CRYSTAL_BLOOM_LAYER);
    root.add(mesh);host.geometries.push(geometry);
    return mesh;
  };
  attach('ArcaneAqueductMasonry',masonry,stoneMaterial,true,false);
  const waterMesh=attach('ArcaneLeylineWaterSurface',water,waterMaterial,false,false);
  if(waterMesh){
    const t0=typeof performance!=='undefined'?performance.now():0;
    waterMesh.onBeforeRender=()=>{
      if(typeof performance!=='undefined')canalTimeUniform.value=(performance.now()-t0)*0.001;
    };
  }
  attach('ArcaneLeylineRuneCores',cores,coreMaterial,false,true);
}
