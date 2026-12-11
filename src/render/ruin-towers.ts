import * as THREE from 'three';
import {mergeGeometries} from 'three/addons/utils/BufferGeometryUtils.js';
import type {StructureKind} from '../content/types.js';
import {surfaceMaterial,type LightingStyle} from './lighting-style.js';
import {CRYSTAL_BLOOM_LAYER} from './selective-bloom.js';
import {ensureUv1Attribute,type NanoBananaEnvironmentPack} from './nano-banana-pbr.js';

const STONE={
  base:'#bfb59e',
  shaft:'#dad0b8',
  shaftLight:'#f0e6ce',
  coping:'#fbf2dc',
  recess:'#9e9582',
  moss:'#88a57d',
} as const;

/**
 * Un-indexes stone masonry triangles and assigns orthogonal box-projected world-meter UVs
 * (`uv` + `uv1`) so tangent-space normal maps (`det(TBN) > 0`) never collapse on vertical walls.
 */
function applyBoxProjectedMasonryUvs(geometry:THREE.BufferGeometry,scale=0.42):THREE.BufferGeometry{
  const nonIndexed=geometry.index?geometry.toNonIndexed():geometry;
  if(nonIndexed!==geometry)geometry.dispose();
  nonIndexed.computeVertexNormals();
  const pos=nonIndexed.getAttribute('position');
  const nrm=nonIndexed.getAttribute('normal');
  const uvs=new Float32Array(pos.count*2);
  for(let i=0;i<pos.count;i++){
    const x=pos.getX(i),y=pos.getY(i),z=pos.getZ(i);
    const nx=Math.abs(nrm.getX(i)),ny=Math.abs(nrm.getY(i)),nz=Math.abs(nrm.getZ(i));
    if(ny>=nx&&ny>=nz){
      uvs[i*2]=x*scale;uvs[i*2+1]=z*scale;
    }else if(nx>=nz){
      uvs[i*2]=z*scale;uvs[i*2+1]=y*scale;
    }else{
      uvs[i*2]=x*scale;uvs[i*2+1]=y*scale;
    }
  }
  const uvAttr=new THREE.BufferAttribute(uvs,2);
  nonIndexed.setAttribute('uv',uvAttr);
  nonIndexed.setAttribute('uv1',uvAttr);
  return nonIndexed;
}

function wedge(xInBottom:number,xOutBottom:number,zHalfBottom:number,xInTop:number,xOutTop:number,zHalfTop:number,height:number){
  const positions=[
    xInBottom,0,-zHalfBottom, xOutBottom,0,-zHalfBottom, xOutBottom,0,zHalfBottom, xInBottom,0,zHalfBottom,
    xInTop,height,-zHalfTop, xOutTop,height,-zHalfTop, xOutTop,height,zHalfTop, xInTop,height,zHalfTop,
  ];
  const indices=[
    0,1,2, 0,2,3,
    4,6,5, 4,7,6,
    1,5,6, 1,6,2,
    3,4,0, 3,7,4,
    0,4,5, 0,5,1,
    3,2,6, 3,6,7,
  ];
  const geometry=new THREE.BufferGeometry();
  geometry.setAttribute('position',new THREE.Float32BufferAttribute(positions,3));
  geometry.setIndex(indices);
  return applyBoxProjectedMasonryUvs(geometry,0.42);
}

function paintPrepared(geometry:THREE.BufferGeometry,color:THREE.Color){
  const prepared=applyBoxProjectedMasonryUvs(geometry,0.42);
  const count=prepared.getAttribute('position').count,values=new Float32Array(count*3);
  for(let i=0;i<count;i++)color.toArray(values,i*3);
  prepared.setAttribute('color',new THREE.BufferAttribute(values,3));
  return prepared;
}

function transformed(geometry:THREE.BufferGeometry,matrix:THREE.Matrix4,color:THREE.Color){
  const clone=geometry.clone().applyMatrix4(matrix);
  return paintPrepared(clone,color);
}

function shard(height:number,width:number){
  const rings=[{y:0,r:width*.58},{y:.22*height,r:width},{y:.62*height,r:width*.86},{y:height,r:width*.03}];
  const sides=6,positions:number[]=[],indices:number[]=[];
  for(const ring of rings)for(let i=0;i<sides;i++){
    const angle=i/sides*Math.PI*2;positions.push(Math.cos(angle)*ring.r,ring.y,Math.sin(angle)*ring.r);
  }
  for(let ring=0;ring<rings.length-1;ring++)for(let i=0;i<sides;i++){
    const a=ring*sides+i,b=ring*sides+(i+1)%sides,c=(ring+1)*sides+i,d=(ring+1)*sides+(i+1)%sides;
    indices.push(a,c,b,b,c,d);
  }
  for(let i=1;i<sides-1;i++)indices.push(0,i,i+1);
  const geometry=new THREE.BufferGeometry();
  geometry.setAttribute('position',new THREE.Float32BufferAttribute(positions,3));
  geometry.setIndex(indices);
  return applyBoxProjectedMasonryUvs(geometry,0.55);
}

function compose(x:number,y:number,z:number,rotation=0){
  return new THREE.Matrix4().compose(
    new THREE.Vector3(x,y,z),
    new THREE.Quaternion().setFromEuler(new THREE.Euler(0,rotation,0)),
    new THREE.Vector3(1,1,1),
  );
}

function buildSanctumStoneGeometry(buttressCount:number,radiusScale:number,heightScale:number,addObelisks:boolean){
  const parts:THREE.BufferGeometry[]=[];
  const color=(value:string)=>new THREE.Color(value);
  const stepAngle=(Math.PI*2)/buttressCount;

  // Stepped carved octagonal Arcane foundation plinth & central stone drum (completely replaces legacy toy keep)
  const outerPlinth=new THREE.CylinderGeometry(2.62*radiusScale,2.88*radiusScale,.34,8);
  parts.push(transformed(outerPlinth,compose(0,.17,0,Math.PI/8),color(STONE.base)));outerPlinth.dispose();

  const innerCore=new THREE.CylinderGeometry(1.62*radiusScale,1.94*radiusScale,4.55*heightScale,8);
  parts.push(transformed(innerCore,compose(0,2.35*heightScale,0,Math.PI/8),color(STONE.shaft)));innerCore.dispose();

  for(let index=0;index<buttressCount;index++){
    const angle=index*stepAngle+Math.PI/6;
    const lower=wedge(1.05*radiusScale,3.06*radiusScale,.88,1.48*radiusScale,2.58*radiusScale,.64,2.52*heightScale);
    parts.push(transformed(lower,compose(0,.22,0,angle),color(index%2===1?STONE.shaftLight:STONE.shaft)));lower.dispose();

    const upper=wedge(1.38*radiusScale,2.62*radiusScale,.66,1.58*radiusScale,2.22*radiusScale,.40,1.88*heightScale);
    parts.push(transformed(upper,compose(0,2.72*heightScale,0,angle),color(STONE.shaftLight)));upper.dispose();

    const plinth=new THREE.BoxGeometry(1.92*radiusScale,.34,1.58);
    const plinthMatrix=compose(0,.30,0,angle).multiply(new THREE.Matrix4().makeTranslation(2.02*radiusScale,0,0));
    parts.push(transformed(plinth,plinthMatrix,color(STONE.recess)));plinth.dispose();

    const cap=new THREE.BoxGeometry(.96,.30,.92);
    const capMatrix=compose(0,4.62*heightScale,0,angle).multiply(new THREE.Matrix4().makeTranslation(1.88*radiusScale,0,0));
    parts.push(transformed(cap,capMatrix,color(STONE.coping)));cap.dispose();

    if(addObelisks&&index%2===0){
      const obelisk=wedge(.18,.62,.32,.08,.34,.18,1.65*heightScale);
      const obMatrix=compose(0,3.85*heightScale,0,angle).multiply(new THREE.Matrix4().makeTranslation(2.28*radiusScale,0,0));
      parts.push(transformed(obelisk,obMatrix,color(STONE.coping)));obelisk.dispose();
    }
  }

  const cornices=[
    [2.08*radiusScale,2.24*radiusScale,.24,4.67*heightScale,STONE.shaftLight],
    [1.88*radiusScale,2.06*radiusScale,.22,4.98*heightScale,STONE.coping],
    [2.06*radiusScale,1.86*radiusScale,.30,5.28*heightScale,STONE.shaft],
    [1.76*radiusScale,2.04*radiusScale,.28,5.58*heightScale,STONE.coping],
  ] as const;
  for(const [top,bottom,height,y,tint] of cornices){
    const ring=new THREE.CylinderGeometry(top,bottom,height,8);
    parts.push(transformed(ring,compose(0,y,0,Math.PI/8),color(tint)));ring.dispose();
  }

  for(let index=0;index<6;index++){
    const angle=index/6*Math.PI*2;
    const block=new THREE.BoxGeometry(.68,.46,.40);
    const matrix=compose(Math.cos(angle)*1.42*radiusScale,5.90*heightScale,Math.sin(angle)*1.42*radiusScale,Math.PI/2-angle);
    parts.push(transformed(block,matrix,color(index%2===0?STONE.coping:STONE.shaftLight)));block.dispose();
    const cap=new THREE.BoxGeometry(.78,.14,.48);
    parts.push(transformed(cap,compose(Math.cos(angle)*1.42*radiusScale,6.19*heightScale,Math.sin(angle)*1.42*radiusScale,Math.PI/2-angle),color(STONE.recess)));cap.dispose();
  }

  for(let index=0;index<4;index++){
    const angle=index/4*Math.PI*2;
    const prong=new THREE.ConeGeometry(.20,.96,4);
    parts.push(transformed(prong,compose(Math.cos(angle)*.96*radiusScale,6.06*heightScale,Math.sin(angle)*.96*radiusScale,angle),color(STONE.coping)));prong.dispose();
  }

  for(const [x,z,size,angle] of [[-3.05,.5,1.05,.3],[3,-.6,.85,-.4],[.9,3,.78,.8],[-.8,-3.05,.68,-.2]] as const){
    const fragment=new THREE.BoxGeometry(size,.24+size*.12,size*.58);
    parts.push(transformed(fragment,compose(x*radiusScale,.12,z*radiusScale,angle),color(STONE.moss)));fragment.dispose();
  }

  const merged=mergeGeometries(parts,false);
  for(const part of parts)part.dispose();
  if(!merged)throw new Error('Arcane sanctum stone merge failed');
  merged.computeBoundingSphere();
  return merged;
}

function buildRuneInlayGeometry(buttressCount:number,radiusScale:number,heightScale:number){
  const parts:THREE.BufferGeometry[]=[];
  const stepAngle=(Math.PI*2)/buttressCount;
  for(let index=0;index<buttressCount;index++){
    const angle=index*stepAngle+Math.PI/6;
    const stripLower=new THREE.BoxGeometry(.18,2.18*heightScale,.26);
    parts.push(applyBoxProjectedMasonryUvs(stripLower.applyMatrix4(compose(0,1.42*heightScale,0,angle).multiply(new THREE.Matrix4().makeTranslation(2.86*radiusScale,0,0))),0.5));
    const stripUpper=new THREE.BoxGeometry(.16,1.52*heightScale,.22);
    parts.push(applyBoxProjectedMasonryUvs(stripUpper.applyMatrix4(compose(0,3.62*heightScale,0,angle).multiply(new THREE.Matrix4().makeTranslation(2.48*radiusScale,0,0))),0.5));
  }
  const baseRuneRing=new THREE.TorusGeometry(2.74*radiusScale,.06,6,24);
  baseRuneRing.rotateX(Math.PI/2);
  baseRuneRing.translate(0,.36,0);
  parts.push(applyBoxProjectedMasonryUvs(baseRuneRing,0.5));
  const merged=mergeGeometries(parts,false);
  for(const p of parts)p.dispose();
  if(!merged)throw new Error('Tower rune inlay merge failed');
  merged.computeBoundingSphere();
  return merged;
}

function crystalGeometry(){
  const parts:THREE.BufferGeometry[]=[];
  parts.push(shard(2.14,.66));
  function side(height:number,width:number,x:number,y:number,z:number,tiltX:number,tiltZ:number,yaw:number){
    const geometry=shard(height,width);
    const matrix=new THREE.Matrix4().compose(new THREE.Vector3(x,y,z),new THREE.Quaternion().setFromEuler(new THREE.Euler(tiltX,yaw,tiltZ)),new THREE.Vector3(1,1,1));
    parts.push(geometry.clone().applyMatrix4(matrix));geometry.dispose();
  }
  side(1.02,.36,.49,.02,.14,.08,-.42,.4);
  side(.78,.31,-.45,.01,-.11,.1,.34,-.7);
  side(.58,.26,.09,.03,-.50,-.18,.15,1.4);
  const merged=mergeGeometries(parts,false);
  for(const part of parts)part.dispose();
  if(!merged)throw new Error('Tower crystal merge failed');
  merged.computeBoundingSphere();
  return merged;
}

export type TowerRuins={attach(root:THREE.Object3D,team:0|1,kind?:StructureKind):THREE.Group;dispose():void};

/**
 * Replaces ALL legacy toy castle structures (`tower`, `barracks`, `base`) in `forest-lane-v1`
 * with cohesive sculpted Arcane Limestone Rune Monuments, glowing selective-bloom Energy Crystal
 * Shards, vertical Rune Inlay channels, and dual Orbiting Arcane Rune Halo Rings.
 */
export function createTowerRuins(lighting:LightingStyle,nbPack?:NanoBananaEnvironmentPack):TowerRuins{
  const stoneByKind:Record<StructureKind,THREE.BufferGeometry>={
    tower:buildSanctumStoneGeometry(3,1.0,1.0,false),
    barracks:buildSanctumStoneGeometry(4,1.18,0.84,true),
    base:buildSanctumStoneGeometry(6,1.38,1.06,true),
  };
  const inlayByKind:Record<StructureKind,THREE.BufferGeometry>={
    tower:buildRuneInlayGeometry(3,1.0,1.0),
    barracks:buildRuneInlayGeometry(4,1.18,0.84),
    base:buildRuneInlayGeometry(6,1.38,1.06),
  };
  const crystalGeometryValue=crystalGeometry();
  for(const g of [...Object.values(stoneByKind),...Object.values(inlayByKind),crystalGeometryValue])ensureUv1Attribute(g);

  const stoneMaterial=surfaceMaterial(lighting,{color:0xffffff,vertexColors:true});
  if(stoneMaterial instanceof THREE.MeshStandardMaterial){
    stoneMaterial.roughness=.76;stoneMaterial.metalness=.05;stoneMaterial.flatShading=false;
    if(nbPack){
      stoneMaterial.map=nbPack.stoneSlabs.baseColor;
      stoneMaterial.normalMap=nbPack.stoneSlabs.normal;
      stoneMaterial.normalScale.set(1.28,1.28);
      stoneMaterial.roughnessMap=nbPack.stoneSlabs.orm;
      stoneMaterial.aoMap=nbPack.stoneSlabs.orm;
      stoneMaterial.aoMapIntensity=.68;
      if(nbPack.pmremTexture){stoneMaterial.envMap=nbPack.pmremTexture;stoneMaterial.envMapIntensity=.92;}
    }
  }

  const inlays=[0,1].map(team=>{
    const tint=team===0?{color:'#6cf4ff',glow:'#32e5ff'}:{color:'#ffb474',glow:'#ff7438'};
    const material=surfaceMaterial(lighting,{color:tint.color});
    material.emissive.set(tint.glow);material.emissiveIntensity=1.32;
    if(material instanceof THREE.MeshStandardMaterial){material.roughness=.24;material.metalness=.35;}
    return material;
  });

  const crystals=[0,1].map(team=>{
    const tint=team===0?{surface:'#197a72',glow:'#44ebff'}:{surface:'#7d3420',glow:'#ff8248'};
    const material=surfaceMaterial(lighting,{color:tint.surface});
    material.emissive.set(tint.glow);material.emissiveIntensity=1.55;
    if(material instanceof THREE.MeshStandardMaterial){material.roughness=.18;material.metalness=.14;material.flatShading=true;}
    return material;
  });

  const bandGeometry=new THREE.CylinderGeometry(2.11,2.11,.26,8,1,true);
  bandGeometry.rotateY(Math.PI/8);
  const preparedBand=applyBoxProjectedMasonryUvs(bandGeometry,0.45);
  const bands=['#1fa190','#cc4c2e'].map(color=>{
    const material=surfaceMaterial(lighting,{color});material.side=THREE.DoubleSide;
    if(material instanceof THREE.MeshStandardMaterial){
      material.roughness=.74;material.metalness=.08;
      if(nbPack){
        material.normalMap=nbPack.stoneSlabs.normal;
        material.normalScale.set(.75,.75);
        material.roughnessMap=nbPack.stoneSlabs.orm;
        material.aoMap=nbPack.stoneSlabs.orm;
      }
    }
    return material;
  });

  const haloGeometry=new THREE.TorusGeometry(1.18,.052,8,36);ensureUv1Attribute(haloGeometry);
  const innerHaloGeometry=new THREE.TorusGeometry(.86,.038,8,32);ensureUv1Attribute(innerHaloGeometry);
  const halos=[0,1].map(team=>{
    const tint=team===0?{color:'#84f8ff',glow:'#48eeff'}:{color:'#ffc082',glow:'#ff864c'};
    const material=surfaceMaterial(lighting,{color:tint.color});
    material.emissive.set(tint.glow);material.emissiveIntensity=1.42;
    if(material instanceof THREE.MeshStandardMaterial){material.roughness=.18;material.metalness=.44;}
    return material;
  });

  let disposed=false;
  return {
    attach(root,team,kind:StructureKind='tower'){
      // Hide legacy blocky green-roofed / orange-slatted toy castle meshes while preserving root & raycasting via sculpted stone
      root.traverse(node=>{
        const m=node as THREE.Mesh;
        if(m.isMesh)m.visible=false;
      });
      const rScale=kind==='base'?1.38:kind==='barracks'?1.18:1.0;
      const hScale=kind==='base'?1.06:kind==='barracks'?0.84:1.0;
      const cScale=kind==='base'?1.36:kind==='barracks'?1.12:1.0;

      const group=new THREE.Group();group.name='tower-ruin-architecture';
      const stone=new THREE.Mesh(stoneByKind[kind],stoneMaterial);stone.name='tower-buttresses-and-cornices';
      stone.castShadow=true;stone.receiveShadow=true;

      const inlay=new THREE.Mesh(inlayByKind[kind],inlays[team]!);inlay.name='tower-rune-inlays';
      inlay.castShadow=false;inlay.receiveShadow=false;inlay.raycast=()=>{};
      inlay.layers.enable(CRYSTAL_BLOOM_LAYER);

      const crystal=new THREE.Mesh(crystalGeometryValue,crystals[team]!);crystal.name='tower-energy-crystal';
      crystal.position.y=5.76*hScale;crystal.scale.setScalar(cScale);
      crystal.castShadow=false;crystal.receiveShadow=false;crystal.raycast=()=>{};
      crystal.layers.enable(CRYSTAL_BLOOM_LAYER);

      const halo=new THREE.Mesh(haloGeometry,halos[team]!);halo.name='tower-arcane-halo';
      halo.position.y=kind==='tower'?6.72:6.72*hScale;halo.scale.setScalar(cScale);
      halo.rotation.set(Math.PI*.38,0,.22);halo.castShadow=false;halo.receiveShadow=false;halo.raycast=()=>{};
      halo.layers.enable(CRYSTAL_BLOOM_LAYER);

      const haloInner=new THREE.Mesh(innerHaloGeometry,halos[team]!);haloInner.name='tower-arcane-halo-inner';
      haloInner.position.y=(kind==='tower'?6.72:6.72*hScale)-.14;haloInner.scale.setScalar(cScale);
      haloInner.rotation.set(-Math.PI*.34,.45,-.28);haloInner.castShadow=false;haloInner.receiveShadow=false;haloInner.raycast=()=>{};
      haloInner.layers.enable(CRYSTAL_BLOOM_LAYER);

      const band=new THREE.Mesh(preparedBand,bands[team]!);band.name='tower-team-band';
      band.position.y=5.28*hScale;band.scale.set(rScale,1,rScale);band.raycast=()=>{};

      const coreLight=new THREE.PointLight(team===0?'#52ecff':'#ff8c52',3.2,15,1.5);
      coreLight.name='tower-core-bounce';coreLight.position.y=5.5*hScale;

      group.add(stone,band,inlay,crystal,halo,haloInner,coreLight);
      root.add(group);
      return group;
    },
    dispose(){
      if(disposed)return;
      disposed=true;
      for(const g of Object.values(stoneByKind))g.dispose();
      for(const g of Object.values(inlayByKind))g.dispose();
      crystalGeometryValue.dispose();
      stoneMaterial.dispose();
      for(const material of inlays)material.dispose();
      for(const material of crystals)material.dispose();
      preparedBand.dispose();
      for(const material of bands)material.dispose();
      haloGeometry.dispose();
      innerHaloGeometry.dispose();
      for(const material of halos)material.dispose();
    }
  };
}
