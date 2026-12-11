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
 * (`uv` + `uv1`) so tangent-space normal maps (`det(TBN) > 0`) never collapse on vertical walls
 * and outward wall normals never average with bottom caps.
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

/**
 * Builds a high-contrast 6-sided faceted Hextech crystal shard where every hexagonal plane
 * receives distinct alternating dark-sapphire/bright-cyan (or dark-ruby/solar-amber) vertex albedo
 * plus root-to-apex gradient so crystal facets never blow out into a flat white silhouette.
 */
function facetedShard(height:number,width:number,team:0|1){
  const rings=[
    {y:0,r:width*.48,v:0.0},
    {y:.24*height,r:width,v:0.32},
    {y:.66*height,r:width*.82,v:0.74},
    {y:height,r:width*.025,v:1.0},
  ];
  const sides=6,positions:number[]=[],indices:number[]=[];
  for(const ring of rings)for(let i=0;i<sides;i++){
    const angle=i/sides*Math.PI*2;positions.push(Math.cos(angle)*ring.r,ring.y,Math.sin(angle)*ring.r);
  }
  for(let ring=0;ring<rings.length-1;ring++)for(let i=0;i<sides;i++){
    const a=ring*sides+i,b=ring*sides+(i+1)%sides,c=(ring+1)*sides+i,d=(ring+1)*sides+(i+1)%sides;
    indices.push(a,c,b,b,c,d);
  }
  for(let i=1;i<sides-1;i++)indices.push(0,i,i+1);
  const indexed=new THREE.BufferGeometry();
  indexed.setAttribute('position',new THREE.Float32BufferAttribute(positions,3));
  indexed.setIndex(indices);
  const prepared=applyBoxProjectedMasonryUvs(indexed,0.65);

  const faceTints=team===0
    ?['#0a3642','#5ef6ff','#166f80','#082733','#8cfbff','#2096a8'].map(c=>new THREE.Color(c))
    :['#3b120a','#ffc266','#8a2e16','#260b06','#ffe094','#b8481e'].map(c=>new THREE.Color(c));
  const pos=prepared.getAttribute('position');
  const nrm=prepared.getAttribute('normal');
  const colors=new Float32Array(pos.count*3);
  const tmp=new THREE.Color();
  for(let i=0;i<pos.count;i++){
    const nx=nrm.getX(i),nz=nrm.getZ(i);
    const sector=((Math.round(Math.atan2(nz,nx)/(Math.PI/3))%6)+6)%6;
    const hNorm=THREE.MathUtils.clamp(pos.getY(i)/Math.max(0.1,height),0,1);
    tmp.copy(faceTints[sector]!).multiplyScalar(0.58+0.54*hNorm);
    colors[i*3]=Math.min(1,tmp.r);
    colors[i*3+1]=Math.min(1,tmp.g);
    colors[i*3+2]=Math.min(1,tmp.b);
  }
  prepared.setAttribute('color',new THREE.BufferAttribute(colors,3));
  return prepared;
}

function compose(x:number,y:number,z:number,rotation=0){
  return new THREE.Matrix4().compose(
    new THREE.Vector3(x,y,z),
    new THREE.Quaternion().setFromEuler(new THREE.Euler(0,rotation,0)),
    new THREE.Vector3(1,1,1),
  );
}

/** Heroic Arcane landmark proportions per structure kind (silhouette must read from the 45-degree MOBA camera). */
const KIND_TUNING:Record<StructureKind,{buttresses:number;rScale:number;hScale:number;cScale:number;obelisks:boolean}>={
  tower:{buttresses:4,rScale:1.18,hScale:1.16,cScale:1.42,obelisks:false},
  barracks:{buttresses:4,rScale:1.28,hScale:1.02,cScale:1.36,obelisks:true},
  base:{buttresses:6,rScale:1.48,hScale:1.25,cScale:1.56,obelisks:true},
};
const KINDS=Object.keys(KIND_TUNING) as StructureKind[];

function buildSanctumStoneGeometry(buttressCount:number,radiusScale:number,heightScale:number,addObelisks:boolean){
  const parts:THREE.BufferGeometry[]=[];
  const color=(value:string)=>new THREE.Color(value);
  const stepAngle=(Math.PI*2)/buttressCount;

  // Stepped carved octagonal foundation plinth (vertices aligned with the octagonal moat) & 24-flute Gothic-Arcane masonry drum
  const outerPlinth=new THREE.CylinderGeometry(2.68*radiusScale,2.96*radiusScale,.36,16);
  parts.push(transformed(outerPlinth,compose(0,.18,0,Math.PI/16),color(STONE.base)));outerPlinth.dispose();

  const stepPlinth=new THREE.CylinderGeometry(2.26*radiusScale,2.52*radiusScale,.28,16);
  parts.push(transformed(stepPlinth,compose(0,.46,0,Math.PI/16),color(STONE.recess)));stepPlinth.dispose();

  const innerCore=new THREE.CylinderGeometry(1.56*radiusScale,1.90*radiusScale,4.35*heightScale,24);
  parts.push(transformed(innerCore,compose(0,2.42*heightScale,0,Math.PI/24),color(STONE.shaft)));innerCore.dispose();

  for(let index=0;index<buttressCount;index++){
    const angle=index*stepAngle+Math.PI/6;
    const lower=wedge(1.02*radiusScale,3.08*radiusScale,.84,1.44*radiusScale,2.54*radiusScale,.60,2.50*heightScale);
    parts.push(transformed(lower,compose(0,.24,0,angle),color(index%2===1?STONE.shaftLight:STONE.shaft)));lower.dispose();

    const upper=wedge(1.36*radiusScale,2.58*radiusScale,.62,1.54*radiusScale,2.16*radiusScale,.38,1.88*heightScale);
    parts.push(transformed(upper,compose(0,2.72*heightScale,0,angle),color(STONE.shaftLight)));upper.dispose();

    // Recessed dark stone cheek frames flanking the inlaid rune channel on each buttress
    for(const zSide of [-1,1] as const){
      const cheek=wedge(2.20*radiusScale,2.96*radiusScale,.12,1.88*radiusScale,2.48*radiusScale,.09,2.15*heightScale);
      const cheekM=compose(0,.42,0,angle).multiply(new THREE.Matrix4().makeTranslation(0,0,zSide*.22));
      parts.push(transformed(cheek,cheekM,color(STONE.recess)));cheek.dispose();
    }

    const plinth=new THREE.BoxGeometry(1.92*radiusScale,.34,1.52);
    const plinthMatrix=compose(0,.30,0,angle).multiply(new THREE.Matrix4().makeTranslation(2.04*radiusScale,0,0));
    parts.push(transformed(plinth,plinthMatrix,color(STONE.recess)));plinth.dispose();

    const cap=new THREE.BoxGeometry(.96,.30,.88);
    const capMatrix=compose(0,4.62*heightScale,0,angle).multiply(new THREE.Matrix4().makeTranslation(1.86*radiusScale,0,0));
    parts.push(transformed(cap,capMatrix,color(STONE.coping)));cap.dispose();

    // Flying buttress arch rising from the cap to the crown drum, topped by a chiseled finial spire
    const archPoints:Array<[number,number]>=[];
    for(let step=0;step<=5;step++){
      const t=step/5;
      archPoints.push([(2.28-.38*t+.26*Math.sin(Math.PI*t))*radiusScale,(4.78+.95*t)*heightScale]);
    }
    for(let step=0;step<5;step++){
      const [x0,y0]=archPoints[step]!,[x1,y1]=archPoints[step+1]!;
      const segment=new THREE.BoxGeometry(Math.hypot(x1-x0,y1-y0)+.05,.20,.24);
      segment.rotateZ(Math.atan2(y1-y0,x1-x0));segment.translate((x0+x1)/2,(y0+y1)/2,0);
      parts.push(transformed(segment,compose(0,0,0,angle),color(step%2===0?STONE.coping:STONE.shaftLight)));segment.dispose();
    }
    const finial=new THREE.ConeGeometry(.15,.86,6);
    parts.push(transformed(finial,compose(0,4.77*heightScale+.58,0,angle).multiply(new THREE.Matrix4().makeTranslation(2.28*radiusScale,0,0)),color(STONE.coping)));finial.dispose();

    if(addObelisks&&index%2===0){
      const obelisk=wedge(.18,.62,.30,.06,.28,.14,1.72*heightScale);
      const obMatrix=compose(0,3.88*heightScale,0,angle).multiply(new THREE.Matrix4().makeTranslation(2.26*radiusScale,0,0));
      parts.push(transformed(obelisk,obMatrix,color(STONE.coping)));obelisk.dispose();
    }
  }

  const cornices=[
    [2.08*radiusScale,2.24*radiusScale,.24,4.67*heightScale,STONE.shaftLight],
    [1.88*radiusScale,2.06*radiusScale,.22,4.98*heightScale,STONE.coping],
    [2.06*radiusScale,1.86*radiusScale,.30,5.28*heightScale,STONE.shaft],
    [1.74*radiusScale,2.04*radiusScale,.28,5.58*heightScale,STONE.coping],
  ] as const;
  for(const [top,bottom,height,y,tint] of cornices){
    const ring=new THREE.CylinderGeometry(top,bottom,height,24);
    parts.push(transformed(ring,compose(0,y,0,Math.PI/24),color(tint)));ring.dispose();
  }

  for(let index=0;index<6;index++){
    const angle=index/6*Math.PI*2;
    const block=new THREE.BoxGeometry(.64,.46,.38);
    const matrix=compose(Math.cos(angle)*1.42*radiusScale,5.90*heightScale,Math.sin(angle)*1.42*radiusScale,Math.PI/2-angle);
    parts.push(transformed(block,matrix,color(index%2===0?STONE.coping:STONE.shaftLight)));block.dispose();
    const cap=new THREE.BoxGeometry(.74,.14,.46);
    parts.push(transformed(cap,compose(Math.cos(angle)*1.42*radiusScale,6.19*heightScale,Math.sin(angle)*1.42*radiusScale,Math.PI/2-angle),color(STONE.recess)));cap.dispose();
  }

  // 6 sculpted stone claw prongs cradling the floating Hextech crystal cluster
  for(let index=0;index<6;index++){
    const angle=index/6*Math.PI*2+Math.PI/6;
    const claw=wedge(.08,.40,.20,.03,.17,.10,1.38*heightScale);
    claw.rotateZ(-.24);
    parts.push(transformed(claw,compose(Math.cos(angle)*1.05*radiusScale,5.72*heightScale,Math.sin(angle)*1.05*radiusScale,angle),color(STONE.coping)));claw.dispose();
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

function buildRuneVeinsGeometry(buttressCount:number,radiusScale:number,heightScale:number){
  const parts:THREE.BufferGeometry[]=[];
  const stepAngle=(Math.PI*2)/buttressCount;
  for(let index=0;index<buttressCount;index++){
    const angle=index*stepAngle+Math.PI/6;
    // Fine recessed rune filigree channels nestled between the dark stone cheek frames (never fat white strips)
    const stripLower=new THREE.BoxGeometry(.075,1.88*heightScale,.09);
    stripLower.rotateZ(.19);
    parts.push(applyBoxProjectedMasonryUvs(stripLower.applyMatrix4(compose(0,1.46*heightScale,0,angle).multiply(new THREE.Matrix4().makeTranslation(2.74*radiusScale,0,0))),0.5));
    const stripUpper=new THREE.BoxGeometry(.065,1.34*heightScale,.08);
    stripUpper.rotateZ(.20);
    parts.push(applyBoxProjectedMasonryUvs(stripUpper.applyMatrix4(compose(0,3.58*heightScale,0,angle).multiply(new THREE.Matrix4().makeTranslation(2.36*radiusScale,0,0))),0.5));
  }
  const merged=mergeGeometries(parts,false);
  for(const p of parts)p.dispose();
  if(!merged)throw new Error('Tower rune veins merge failed');
  merged.computeBoundingSphere();
  return merged;
}

function crystalClusterGeometry(team:0|1){
  const parts:THREE.BufferGeometry[]=[];
  parts.push(facetedShard(2.22,.64,team));
  function side(height:number,width:number,x:number,y:number,z:number,tiltX:number,tiltZ:number,yaw:number){
    const geometry=facetedShard(height,width,team);
    const matrix=new THREE.Matrix4().compose(new THREE.Vector3(x,y,z),new THREE.Quaternion().setFromEuler(new THREE.Euler(tiltX,yaw,tiltZ)),new THREE.Vector3(1,1,1));
    parts.push(geometry.clone().applyMatrix4(matrix));geometry.dispose();
  }
  side(1.12,.34,.52,.06,.16,.12,-.46,.42);
  side(.92,.30,-.48,.05,-.14,.14,.38,-.72);
  side(.74,.25,.10,.08,-.52,-.22,.16,1.42);
  const merged=mergeGeometries(parts,false);
  for(const part of parts)part.dispose();
  if(!merged)throw new Error('Tower crystal merge failed');
  merged.computeBoundingSphere();
  return merged;
}

export type TowerRuins={attach(root:THREE.Object3D,team:0|1,kind?:StructureKind):THREE.Group;dispose():void};

/**
 * Replaces ALL legacy toy castle structures (`tower`, `barracks`, `base`) in `forest-lane-v1`
 * with sculpted Arcane Limestone Rune Monuments, high-contrast 3D faceted Hextech Energy Crystal
 * Clusters (Layer 0 crisp MSAA facets + slender Layer 1 inner bloom core), recessed Rune Filigree
 * channels, and slender counter-rotating Arcane Gyroscope Halo Rings.
 */
export function createTowerRuins(lighting:LightingStyle,nbPack?:NanoBananaEnvironmentPack):TowerRuins{
  const stoneByKind={} as Record<StructureKind,THREE.BufferGeometry>;
  const veinsByKind={} as Record<StructureKind,THREE.BufferGeometry>;
  for(const kind of KINDS){
    const {buttresses,rScale,hScale,obelisks}=KIND_TUNING[kind];
    stoneByKind[kind]=buildSanctumStoneGeometry(buttresses,rScale,hScale,obelisks);
    veinsByKind[kind]=buildRuneVeinsGeometry(buttresses,rScale,hScale);
  }
  const crystalGeoByTeam:[THREE.BufferGeometry,THREE.BufferGeometry]=[
    crystalClusterGeometry(0),
    crystalClusterGeometry(1),
  ];
  const innerCoreGeometry=facetedShard(1.55,.28,0);
  for(const g of [...Object.values(stoneByKind),...Object.values(veinsByKind),...crystalGeoByTeam,innerCoreGeometry])ensureUv1Attribute(g);

  const stoneMaterial=surfaceMaterial(lighting,{color:0xffffff,vertexColors:true});
  if(stoneMaterial instanceof THREE.MeshStandardMaterial){
    stoneMaterial.roughness=.76;stoneMaterial.metalness=.05;stoneMaterial.flatShading=false;
    if(nbPack){
      stoneMaterial.map=nbPack.stoneSlabs.baseColor;
      stoneMaterial.normalMap=nbPack.stoneSlabs.normal;
      stoneMaterial.normalScale.set(1.32,1.32);
      stoneMaterial.roughnessMap=nbPack.stoneSlabs.orm;
      stoneMaterial.aoMap=nbPack.stoneSlabs.orm;
      stoneMaterial.aoMapIntensity=.70;
      if(nbPack.pmremTexture){stoneMaterial.envMap=nbPack.pmremTexture;stoneMaterial.envMapIntensity=.88;}
    }
  }

  const veins=[0,1].map(team=>{
    const tint=team===0?{color:'#4ae4ff',glow:'#1cc8f0'}:{color:'#ffa45e',glow:'#f06024'};
    const material=surfaceMaterial(lighting,{color:tint.color});
    material.emissive.set(tint.glow);material.emissiveIntensity=.88;
    if(material instanceof THREE.MeshStandardMaterial){material.roughness=.26;material.metalness=.36;}
    return material;
  });

  // Outer faceted crystal shell stays on Layer 0 with per-face vertex contrast & low uniform emissive so facets stay razor-sharp
  const crystals=[0,1].map(team=>{
    const tint=team===0?{glow:'#14b8dc'}:{glow:'#dc4c18'};
    const material=surfaceMaterial(lighting,{color:0xffffff,vertexColors:true});
    material.emissive.set(tint.glow);material.emissiveIntensity=.30;
    if(material instanceof THREE.MeshStandardMaterial){
      material.roughness=.14;material.metalness=.24;material.flatShading=true;
      if(nbPack?.pmremTexture){material.envMap=nbPack.pmremTexture;material.envMapIntensity=1.35;}
    }
    return material;
  });

  // Slender inner Hextech energy core on CRYSTAL_BLOOM_LAYER casts a tight selective-bloom aura from inside the faceted crystal
  const innerCores=[0,1].map(team=>{
    const tint=team===0?{color:'#6af4ff',glow:'#2ce4ff'}:{color:'#ffb870',glow:'#ff7430'};
    const material=surfaceMaterial(lighting,{color:tint.color});
    material.emissive.set(tint.glow);material.emissiveIntensity=1.18;
    if(material instanceof THREE.MeshStandardMaterial){material.roughness=.15;material.metalness=.10;}
    return material;
  });

  const bandGeometry=new THREE.CylinderGeometry(2.08,2.08,.26,12,1,true);
  bandGeometry.rotateY(Math.PI/12);
  const preparedBand=applyBoxProjectedMasonryUvs(bandGeometry,0.45);
  const bands=['#1e9c8c','#c84a2c'].map(color=>{
    const material=surfaceMaterial(lighting,{color});material.side=THREE.DoubleSide;
    if(material instanceof THREE.MeshStandardMaterial){
      material.roughness=.72;material.metalness=.08;
      if(nbPack){
        material.normalMap=nbPack.stoneSlabs.normal;
        material.normalScale.set(.78,.78);
        material.roughnessMap=nbPack.stoneSlabs.orm;
        material.aoMap=nbPack.stoneSlabs.orm;
        if(nbPack.pmremTexture){material.envMap=nbPack.pmremTexture;material.envMapIntensity=.68;}
      }
    }
    return material;
  });

  // Sculpted glowing Arcane rune gyroscope rings encircling the crystal apex (boldly legible at MOBA camera altitude)
  const haloGeometry=new THREE.TorusGeometry(1.32,.095,12,44);ensureUv1Attribute(haloGeometry);
  const innerHaloGeometry=new THREE.TorusGeometry(.96,.072,12,38);ensureUv1Attribute(innerHaloGeometry);
  const halos=[0,1].map(team=>{
    const tint=team===0?{color:'#78f6ff',glow:'#32e4ff'}:{color:'#ffc27a',glow:'#ff7c36'};
    const material=surfaceMaterial(lighting,{color:tint.color});
    material.emissive.set(tint.glow);material.emissiveIntensity=1.34;
    if(material instanceof THREE.MeshStandardMaterial){material.roughness=.18;material.metalness=.48;}
    return material;
  });

  let disposed=false;
  return {
    attach(root,team,kind:StructureKind='tower'){
      // Hide legacy blocky green-roofed / wooden-slatted toy castle meshes while preserving root & picking via sculpted stone
      root.traverse(node=>{
        const m=node as THREE.Mesh;
        if(m.isMesh)m.visible=false;
      });
      const {rScale,hScale,cScale}=KIND_TUNING[kind];

      const group=new THREE.Group();group.name='tower-ruin-architecture';
      const stone=new THREE.Mesh(stoneByKind[kind],stoneMaterial);stone.name='tower-buttresses-and-cornices';
      stone.castShadow=true;stone.receiveShadow=true;

      const veinMesh=new THREE.Mesh(veinsByKind[kind],veins[team]!);veinMesh.name='tower-rune-veins';
      veinMesh.castShadow=false;veinMesh.receiveShadow=false;veinMesh.raycast=()=>{};
      veinMesh.layers.enable(CRYSTAL_BLOOM_LAYER);

      const crystal=new THREE.Mesh(crystalGeoByTeam[team],crystals[team]!);crystal.name='tower-energy-crystal';
      crystal.position.y=5.76*hScale;crystal.scale.setScalar(cScale);
      crystal.castShadow=true;crystal.receiveShadow=false;crystal.raycast=()=>{};

      const innerCore=new THREE.Mesh(innerCoreGeometry,innerCores[team]!);innerCore.name='tower-crystal-core';
      innerCore.position.y=6.02*hScale;innerCore.scale.setScalar(cScale);
      innerCore.castShadow=false;innerCore.receiveShadow=false;innerCore.raycast=()=>{};
      innerCore.layers.enable(CRYSTAL_BLOOM_LAYER);

      const halo=new THREE.Mesh(haloGeometry,halos[team]!);halo.name='tower-arcane-halo';
      halo.position.y=6.72*hScale;halo.scale.setScalar(cScale);
      halo.rotation.set(Math.PI*.38,0,.22);halo.castShadow=false;halo.receiveShadow=false;halo.raycast=()=>{};
      halo.layers.enable(CRYSTAL_BLOOM_LAYER);

      const haloInner=new THREE.Mesh(innerHaloGeometry,halos[team]!);haloInner.name='tower-arcane-halo-inner';
      haloInner.position.y=6.72*hScale-.12;haloInner.scale.setScalar(cScale);
      haloInner.rotation.set(-Math.PI*.34,.45,-.28);haloInner.castShadow=false;haloInner.receiveShadow=false;haloInner.raycast=()=>{};
      haloInner.layers.enable(CRYSTAL_BLOOM_LAYER);

      const band=new THREE.Mesh(preparedBand,bands[team]!);band.name='tower-team-band';
      band.position.y=5.28*hScale;band.scale.set(rScale,1,rScale);band.raycast=()=>{};

      const coreLight=new THREE.PointLight(team===0?'#4de8ff':'#ff8e4d',3.0,13.5,1.6);
      coreLight.name='tower-crystal-light';coreLight.position.set(0,6.10*hScale,0);coreLight.castShadow=false;

      group.add(stone,band,veinMesh,crystal,innerCore,halo,haloInner,coreLight);
      root.add(group);
      return group;
    },
    dispose(){
      if(disposed)return;
      disposed=true;
      for(const g of Object.values(stoneByKind))g.dispose();
      for(const g of Object.values(veinsByKind))g.dispose();
      for(const g of crystalGeoByTeam)g.dispose();
      innerCoreGeometry.dispose();
      stoneMaterial.dispose();
      for(const material of veins)material.dispose();
      for(const material of crystals)material.dispose();
      for(const material of innerCores)material.dispose();
      preparedBand.dispose();
      for(const material of bands)material.dispose();
      haloGeometry.dispose();
      innerHaloGeometry.dispose();
      for(const material of halos)material.dispose();
    }
  };
}
