import * as THREE from 'three';
import layout from '../../asset-pipeline/terrain-composition/source/layout.json';
import {CANYON_APRON_END,canyonHeightAbs,moatRadius} from './canyon-profile.js';
import {ensureUv1Attribute,type NanoBananaEnvironmentPack} from './nano-banana-pbr.js';
import {CRYSTAL_BLOOM_LAYER} from './selective-bloom.js';

type P3=readonly [number,number,number];
type Profile=ReadonlyArray<readonly [number,number]>;
type Edge=(x:number)=>{south:number;north:number};
export interface LeylineHost{geometries:THREE.BufferGeometry[];materials:THREE.Material[]}

const smooth=(a:number,b:number,v:number)=>{const t=Math.min(1,Math.max(0,(v-a)/(b-a)));return t*t*(3-2*t);};
const LIMESTONE=['#d8cdb2','#cfc4a8','#e1d6bb'].map(c=>new THREE.Color(c));
const BASALT=['#3c3f49','#2f323c','#474a55'].map(c=>new THREE.Color(c));
const WATER_BLUE=new THREE.Color('#24dcf8'),WATER_AMBER=new THREE.Color('#ff6a2e');
const RUNE_BLUE=new THREE.Color('#4df6ff'),RUNE_AMBER=new THREE.Color('#ff883b');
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
  /** Mitred octagon ring around (cx,cz); radii are apothems so neighbouring rings stay concentric. */
  ring(cx:number,cz:number,profile:Profile,color:THREE.Color|((x:number)=>THREE.Color)){
    const k=profile.length;let rc=0,yc=0;for(const [r,y] of profile){rc+=r/k;yc+=y/k;}
    const circumradius=(r:number)=>r/Math.cos(Math.PI/8);
    const at=(i:number,j:number):P3=>{const a=(i+.5)*Math.PI/4,R=circumradius(profile[j]![0]);return [cx+Math.cos(a)*R,profile[j]![1],cz+Math.sin(a)*R];};
    for(let i=0;i<8;i++){
      const side=(i+1)*Math.PI/4,inside:P3=[cx+Math.cos(side)*rc,yc,cz+Math.sin(side)*rc];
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
function annulus(d:MeshData,cx:number,cz:number,r0:number,r1:number,y:number,colorAt:(x:number)=>THREE.Color){
  const R0=r0/Math.cos(Math.PI/8),R1=r1/Math.cos(Math.PI/8);
  for(let i=0;i<8;i++){
    const a=(i+.5)*Math.PI/4,b=(i+1.5)*Math.PI/4;
    const pts:P3[]=[[cx+Math.cos(a)*R0,y,cz+Math.sin(a)*R0],[cx+Math.cos(b)*R0,y,cz+Math.sin(b)*R0],[cx+Math.cos(b)*R1,y,cz+Math.sin(b)*R1],[cx+Math.cos(a)*R1,y,cz+Math.sin(a)*R1]];
    d.face(pts,[cx,y-1,cz],pts.map(p=>colorAt(p[0])));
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

const FEEDER_HALF=.29,CANAL_WATER_Y=-.22;
/** Feeder surface: flat across the plaza, then draped over the curb and down the carved wall. */
function feederHeights(x:number,from:number,offset:number,clampMin:number){
  const out:Sample[]=[];
  const lip=CANYON_APRON_END-.15;
  out.push({x,y:.022+offset,z:from});out.push({x,y:.022+offset,z:lip});
  for(let z=lip+.08;z<9.58+.001;z+=.08)out.push({x,y:Math.max(canyonHeightAbs(x,z)+.022+offset,clampMin),z});
  return out;
}

/** Sculpted limestone/basalt aqueduct masonry, specular leyline water and
 * bloom-layer rune cores. Canal geometry mirrors `canyon-profile.ts`. */
export function buildArcaneLeylineArchitecture(root:THREE.Group,nbPack:NanoBananaEnvironmentPack|undefined,edgeAt:Edge,host:LeylineHost){
  const minX=layout.world.minX,maxX=layout.world.maxX,reach=45;
  const feederGaps=layout.clearings.map(c=>[c.x-.85,c.x+.85] as const);
  const sides=[-1,1] as const;
  let tone=0;
  const stone=()=>LIMESTONE[tone++%LIMESTONE.length]!,dark=()=>BASALT[tone++%BASALT.length]!;

  // ---- Masonry ------------------------------------------------------------
  const masonry=new MeshData(.5);
  for(const s of sides){
    let index=0;
    // Inner parapet curb: the sun-facing canal lip the units can see from the lane.
    for(let x=minX;x<maxX;x+=3.5,index++){
      for(const [a,b] of subtract(x+.04,Math.min(x+3.5,maxX)-.04,feederGaps)){
        const z0=s<0?-9.46:9.12,z1=s<0?-9.12:9.46;
        masonry.block(a,b,z0,z1,-.55,.30,.07,index%3===1?dark():stone());
      }
    }
    // Outer retaining coping, staggered against the parapet joints.
    index=0;
    for(let x=minX-1.75;x<maxX;x+=3.5,index++){
      const a=Math.max(x+.04,minX),b=Math.min(x+3.5,maxX)-.04;
      const z0=s<0?-11.38:11.02,z1=s<0?-11.02:11.38;
      masonry.block(a,b,z0,z1,-.60,.32,.06,index%4===2?dark():stone());
    }
    // Cross-arch struts spanning the canal every 16 m.
    for(let x=minX+14;x<maxX-8;x+=16){
      if(layout.clearings.some(c=>Math.abs(x-c.x)<2.4))continue;
      const z0=s<0?-11.08:9.42,z1=s<0?-9.42:11.08;
      masonry.block(x-.45,x+.45,z0,z1,-.18,.22,.08,dark());
    }
  }
  // Longitudinal lane-border rune gutters framed by dark basalt curbs.
  const clearingSpans=layout.clearings.map(c=>[c.x-c.radius-.9,c.x+c.radius+.9] as const);
  const gutterZ=(s:-1|1,x:number)=>s<0?edgeAt(x).south-.48:edgeAt(x).north+.48;
  const gutterRuns:Array<[number,number]>=subtract(-108,108,clearingSpans);
  for(const s of sides){
    for(const [r0,r1] of gutterRuns){
      for(let x=Math.ceil(r0);x+2<=r1+.001;x+=2){
        const a:[number,number]=[x+.025,gutterZ(s,x)],b:[number,number]=[x+1.975,gutterZ(s,x+2)];
        for(const o of [-1,1]){
          const profile:Profile=[[o*.19,-.02],[o*.19,0],[o*.235,.045],[o*.30,.045],[o*.34,0],[o*.34,-.02]];
          masonry.sweep(a,b,[0,1],profile,dark());
        }
      }
    }
  }
  // Octagonal moat rims + radial feeder curbs.
  for(const c of layout.clearings){
    const R=moatRadius(c.kind);
    masonry.ring(c.x,0,[[R-.52,-.01],[R-.52,.012],[R-.44,.055],[R-.38,.055],[R-.34,.02],[R-.34,-.01]],dark());
    masonry.ring(c.x,0,[[R+.34,-.01],[R+.34,.02],[R+.38,.055],[R+.44,.055],[R+.52,.012],[R+.52,-.01]],dark());
    for(const s of sides){
      const from=s*(R+.45),to=s*9.25;
      for(const o of [-1,1]){
        const profile:Profile=[[o*FEEDER_HALF,-.02],[o*FEEDER_HALF,.0],[o*(FEEDER_HALF+.05),.055],[o*(FEEDER_HALF+.12),.055],[o*(FEEDER_HALF+.17),0],[o*(FEEDER_HALF+.17),-.02]];
        masonry.sweep([c.x,from],[c.x,to],[1,0],profile,dark());
      }
    }
  }

  // ---- Water --------------------------------------------------------------
  const water=new MeshData(.3);
  const xs:number[]=[];for(let x=minX-reach;x<=maxX+reach+.001;x+=2)xs.push(x);
  for(const s of sides){
    ribbon(water,xs.map(x=>({x,y:CANAL_WATER_Y,z:s*10.25})),.77,[0,1],p=>waterColor(p.x));
    const run=(x0:number,x1:number)=>{const row:Sample[]=[];for(let x=x0;x<=x1+.001;x+=1)row.push({x,y:.018,z:gutterZ(s,x)});return row;};
    for(const [r0,r1] of gutterRuns){
      const a=Math.ceil(r0),b=Math.floor(r1);
      if(b-a>=1)ribbon(water,run(a,b),.19,[0,1],p=>waterColor(p.x));
    }
  }
  for(const c of layout.clearings){
    const R=moatRadius(c.kind);
    annulus(water,c.x,0,R-.34,R+.34,.024,waterColor);
    for(const s of sides){
      const row=feederHeights(c.x,R+.33,0,-.215);
      ribbon(water,row.map(p=>({x:p.x,y:p.y,z:s*p.z})),FEEDER_HALF,[1,0],p=>waterColor(p.x));
    }
  }

  // ---- Rune cores ---------------------------------------------------------
  const cores=new MeshData(.5);
  for(const s of sides){
    for(let x=minX-reach;x<maxX+reach;x+=3.6){
      const row:Sample[]=[];for(let k=0;k<=3;k++)row.push({x:x+k,y:-.20,z:s*10.25});
      ribbon(cores,row,.08,[0,1],p=>runeColor(p.x));
    }
    for(const [r0,r1] of gutterRuns){
      for(let x=Math.ceil(r0);x+3<=r1+.001;x+=4){
        const row:Sample[]=[];for(let k=0;k<=3;k++)row.push({x:x+k,y:.03,z:gutterZ(s,x+k)});
        ribbon(cores,row,.045,[0,1],p=>runeColor(p.x));
      }
    }
  }
  for(const c of layout.clearings){
    const R=moatRadius(c.kind);
    annulus(cores,c.x,0,R-.06,R+.06,.028,runeColor);
    for(const s of sides){
      const row=feederHeights(c.x,R+.33,.018,-.205);
      ribbon(cores,row.map(p=>({x:p.x,y:p.y,z:s*p.z})),.05,[1,0],p=>runeColor(p.x));
    }
  }

  // ---- Meshes -------------------------------------------------------------
  const stoneMaterial=new THREE.MeshStandardMaterial({color:0xffffff,vertexColors:true,roughness:.84,metalness:.04});
  if(nbPack){
    stoneMaterial.map=nbPack.stoneSlabs.baseColor;stoneMaterial.normalMap=nbPack.stoneSlabs.normal;stoneMaterial.normalScale.set(1.25,1.25);
    stoneMaterial.roughnessMap=nbPack.stoneSlabs.orm;stoneMaterial.aoMap=nbPack.stoneSlabs.orm;stoneMaterial.aoMapIntensity=.7;
    if(nbPack.pmremTexture){stoneMaterial.envMap=nbPack.pmremTexture;stoneMaterial.envMapIntensity=.6;}
  }
  const waterMaterial=new THREE.MeshStandardMaterial({color:0xffffff,vertexColors:true,roughness:.11,metalness:.18,emissive:new THREE.Color('#12323d'),polygonOffset:true,polygonOffsetFactor:-2,polygonOffsetUnits:-2});
  if(nbPack){
    waterMaterial.map=nbPack.arcaneWater.baseColor;waterMaterial.normalMap=nbPack.arcaneWater.normal;waterMaterial.normalScale.set(1.35,1.35);
    if(nbPack.pmremTexture){waterMaterial.envMap=nbPack.pmremTexture;waterMaterial.envMapIntensity=1.45;}
  }
  const coreMaterial=new THREE.MeshStandardMaterial({color:0x10242a,vertexColors:true,roughness:.3,metalness:.1,emissive:0xffffff,emissiveIntensity:1.25,polygonOffset:true,polygonOffsetFactor:-3,polygonOffsetUnits:-3});
  // Vertex colour also drives the glow so each team side radiates its own hue.
  coreMaterial.onBeforeCompile=shader=>{
    shader.fragmentShader=shader.fragmentShader.replace('#include <emissivemap_fragment>','#include <emissivemap_fragment>\n#ifdef USE_COLOR\ntotalEmissiveRadiance*=vColor.rgb;\n#endif');
  };
  coreMaterial.customProgramCacheKey=()=>'arcane-leyline-rune-core-v1';
  host.materials.push(stoneMaterial,waterMaterial,coreMaterial);

  const attach=(name:string,data:MeshData,material:THREE.Material,shadows:boolean,bloom:boolean)=>{
    if(data.empty)return;
    const geometry=data.toGeometry(),mesh=new THREE.Mesh(geometry,material);
    mesh.name=name;mesh.castShadow=shadows;mesh.receiveShadow=true;mesh.raycast=()=>{};
    if(bloom)mesh.layers.enable(CRYSTAL_BLOOM_LAYER);
    root.add(mesh);host.geometries.push(geometry);
  };
  attach('ArcaneAqueductMasonry',masonry,stoneMaterial,true,false);
  attach('ArcaneLeylineWaterSurface',water,waterMaterial,false,false);
  attach('ArcaneLeylineRuneCores',cores,coreMaterial,false,true);
}
