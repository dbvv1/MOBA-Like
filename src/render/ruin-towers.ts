import * as THREE from 'three';
import {mergeGeometries} from 'three/addons/utils/BufferGeometryUtils.js';
import {surfaceMaterial,type LightingStyle} from './lighting-style.js';
import {CRYSTAL_BLOOM_LAYER} from './selective-bloom.js';
import {ensureUv1Attribute,type NanoBananaEnvironmentPack} from './nano-banana-pbr.js';

const STONE={base:'#c2b9a5',shaft:'#dfd6c2',shaftLight:'#f2e9d5',coping:'#fbf3e0',recess:'#a8a090',moss:'#95b089'} as const;
const RADIANS=Math.PI*2/3;

function applyTriplanarMasonryUvs(geometry:THREE.BufferGeometry,scale=0.38):THREE.BufferGeometry{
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

/** A four-sided tapered prism. Un-indexed per face so outward stone wall normals
 * never average with the bottom cap (preventing dark normal-inverted lower shafts). */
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
  return applyTriplanarMasonryUvs(geometry,0.42);
}

function paint(geometry:THREE.BufferGeometry,color:THREE.Color){
  const prepared=applyTriplanarMasonryUvs(geometry,0.42);
  const count=prepared.getAttribute('position').count,values=new Float32Array(count*3);
  for(let i=0;i<count;i++)color.toArray(values,i*3);
  prepared.setAttribute('color',new THREE.BufferAttribute(values,3));return prepared;
}

function transformed(geometry:THREE.BufferGeometry,matrix:THREE.Matrix4,color:THREE.Color){
  const clone=geometry.clone().applyMatrix4(matrix);return paint(clone,color);
}

/** Tall, faceted energy shard. Kept separate from the stone merge so it can
 * occupy the selective-bloom layer and carry controlled emissive. */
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
  const geometry=new THREE.BufferGeometry();geometry.setAttribute('position',new THREE.Float32BufferAttribute(positions,3));
  geometry.setAttribute('uv',new THREE.Float32BufferAttribute(Array.from({length:positions.length/3*2},(_,i)=>(i%2)*.5),2));
  geometry.setIndex(indices);geometry.computeVertexNormals();return geometry;
}

function compose(x:number,y:number,z:number,rotation=0){
  return new THREE.Matrix4().compose(new THREE.Vector3(x,y,z),new THREE.Quaternion().setFromEuler(new THREE.Euler(0,rotation,0)),new THREE.Vector3(1,1,1));
}

function ruinGeometry(){
  const parts:THREE.BufferGeometry[]=[];
  const color=(value:string)=>new THREE.Color(value);
  const base=new THREE.CylinderGeometry(2.4,2.58,.26,8);
  parts.push(transformed(base,compose(0,.13,0,Math.PI/8),color(STONE.base)));base.dispose();
  for(let index=0;index<3;index++){
    const angle=index*RADIANS+Math.PI/6;
    const lower=wedge(1.05,3.04,.94,1.5,2.62,.7,2.52);
    parts.push(transformed(lower,compose(0,.2,0,angle),color(index===1?STONE.shaftLight:STONE.shaft)));lower.dispose();
    const upper=wedge(1.45,2.66,.7,1.66,2.28,.42,1.86);
    parts.push(transformed(upper,compose(0,2.72,0,angle),color(STONE.shaft)));upper.dispose();
    const plinth=new THREE.BoxGeometry(1.99,.32,1.7);
    const plinthMatrix=compose(0,.28,0,angle).multiply(new THREE.Matrix4().makeTranslation(2.04,0,0));
    parts.push(transformed(plinth,plinthMatrix,color(STONE.recess)));plinth.dispose();
    const cap=new THREE.BoxGeometry(.94,.28,.94);
    const capMatrix=compose(0,4.62,0,angle).multiply(new THREE.Matrix4().makeTranslation(1.92,0,0));
    parts.push(transformed(cap,capMatrix,color(STONE.coping)));cap.dispose();
  }
  const cornices=[
    [2.06,2.2,.22,4.67,STONE.shaftLight],
    [1.86,2.04,.2,4.98,STONE.coping],
    [2.04,1.84,.3,5.28,STONE.shaft],
    [1.74,2.02,.28,5.58,STONE.coping],
  ] as const;
  for(const [top,bottom,height,y,tint] of cornices){
    const ring=new THREE.CylinderGeometry(top,bottom,height,8);parts.push(transformed(ring,compose(0,y,0,Math.PI/8),color(tint)));ring.dispose();
  }
  for(let index=0;index<6;index++){
    const angle=index/6*Math.PI*2;
    const block=new THREE.BoxGeometry(.66,.46,.38);
    const matrix=compose(Math.cos(angle)*1.38,5.92,Math.sin(angle)*1.38,Math.PI/2-angle);
    parts.push(transformed(block,matrix,color(index%2===0?STONE.coping:STONE.shaftLight)));block.dispose();
    const cap=new THREE.BoxGeometry(.76,.12,.46);
    parts.push(transformed(cap,compose(Math.cos(angle)*1.38,6.21,Math.sin(angle)*1.38,Math.PI/2-angle),color(STONE.recess)));cap.dispose();
  }
  // Four worn stone prongs clasp the energy core instead of making it look
  // dropped onto the roof.
  for(let index=0;index<4;index++){
    const angle=index/4*Math.PI*2;
    const prong=new THREE.ConeGeometry(.17,.86,4);
    parts.push(transformed(prong,compose(Math.cos(angle)*.9,6.04,Math.sin(angle)*.9,angle),color(STONE.recess)));prong.dispose();
  }
  // A few large, low fragments tie the monumental base into the forest floor.
  for(const [x,z,size,angle] of [[-3.05,.5,1.05,.3],[3,-.6,.8,-.4],[.9,3,.74,.8],[-.8,-3.05,.62,-.2]] as const){
    const fragment=new THREE.BoxGeometry(size,.22+size*.12,size*.55);
    parts.push(transformed(fragment,compose(x,.12,z,angle),color(STONE.moss)));fragment.dispose();
  }
  const merged=mergeGeometries(parts,false);
  for(const part of parts)part.dispose();
  if(!merged)throw new Error('Tower ruin stone merge failed');
  merged.computeBoundingSphere();return merged;
}

function crystalGeometry(){
  const parts:THREE.BufferGeometry[]=[];
  parts.push(shard(2.06,.62));
  function side(height:number,width:number,x:number,y:number,z:number,tiltX:number,tiltZ:number,yaw:number){
    const geometry=shard(height,width);
    const matrix=new THREE.Matrix4().compose(new THREE.Vector3(x,y,z),new THREE.Quaternion().setFromEuler(new THREE.Euler(tiltX,yaw,tiltZ)),new THREE.Vector3(1,1,1));
    parts.push(geometry.clone().applyMatrix4(matrix));geometry.dispose();
  }
  side(.95,.34,.47,.02,.13,.08,-.42,.4);
  side(.72,.29,-.43,.01,-.1,.1,.34,-.7);
  side(.52,.24,.08,.03,-.48,-.18,.15,1.4);
  const merged=mergeGeometries(parts,false);
  for(const part of parts)part.dispose();
  if(!merged)throw new Error('Tower crystal merge failed');
  merged.computeBoundingSphere();return merged;
}

function runeVeinsGeometry(){
  const parts:THREE.BufferGeometry[]=[];
  for(let index=0;index<3;index++){
    const angle=index*RADIANS+Math.PI/6;
    // Vertical glowing Arcane rune channel inlaid along each sculpted stone buttress spine
    const lowerVein=new THREE.BoxGeometry(.14,2.24,.18);
    lowerVein.rotateZ(.16);
    const mLow=compose(0,1.42,0,angle).multiply(new THREE.Matrix4().makeTranslation(2.84,0,0));
    parts.push(applyTriplanarMasonryUvs(lowerVein.applyMatrix4(mLow),0.5));
    const upperVein=new THREE.BoxGeometry(.12,1.62,.15);
    upperVein.rotateZ(.19);
    const mUp=compose(0,3.62,0,angle).multiply(new THREE.Matrix4().makeTranslation(2.48,0,0));
    parts.push(applyTriplanarMasonryUvs(upperVein.applyMatrix4(mUp),0.5));
  }
  // Carved octagonal glowing rune ring embedded around the stone plinth
  const baseRing=new THREE.TorusGeometry(2.64,.055,6,24);
  baseRing.rotateX(Math.PI/2);
  baseRing.translate(0,.27,0);
  parts.push(applyTriplanarMasonryUvs(baseRing,0.5));
  const merged=mergeGeometries(parts,false);
  for(const part of parts)part.dispose();
  if(!merged)throw new Error('Tower rune veins merge failed');
  merged.computeBoundingSphere();return merged;
}

export type TowerRuins={attach(root:THREE.Object3D,team:0|1):THREE.Group;dispose():void};

/** Shared geometry and stone material across all four towers. The crystal, inlaid rune
 * channels, and painted cornice band carry the team colour; energy elements join the bloom layer. */
export function createTowerRuins(lighting:LightingStyle,nbPack?:NanoBananaEnvironmentPack):TowerRuins{
  const stoneGeometry=ruinGeometry(),crystalGeometryValue=crystalGeometry(),veinGeometry=runeVeinsGeometry();
  ensureUv1Attribute(stoneGeometry);ensureUv1Attribute(crystalGeometryValue);ensureUv1Attribute(veinGeometry);
  const stoneMaterial=surfaceMaterial(lighting,{color:0xffffff,vertexColors:true});
  if(stoneMaterial instanceof THREE.MeshStandardMaterial){
    stoneMaterial.roughness=.76;stoneMaterial.metalness=.06;stoneMaterial.flatShading=false;
    stoneMaterial.emissive.set('#162623');stoneMaterial.emissiveIntensity=.22;
    if(nbPack){
      stoneMaterial.map=nbPack.stoneSlabs.baseColor;
      stoneMaterial.normalMap=nbPack.stoneSlabs.normal;
      stoneMaterial.normalScale.set(1.38,1.38);
      stoneMaterial.roughnessMap=nbPack.stoneSlabs.orm;
      stoneMaterial.aoMap=nbPack.stoneSlabs.orm;
      stoneMaterial.aoMapIntensity=.62;
      if(nbPack.pmremTexture){
        stoneMaterial.envMap=nbPack.pmremTexture;
        stoneMaterial.envMapIntensity=.78;
      }
    }
  }
  const crystals=[0,1].map(team=>{
    const tint=team===0?{surface:'#228f84',glow:'#4cf0ff'}:{surface:'#8f3c24',glow:'#ff8a4c'};
    const material=surfaceMaterial(lighting,{color:tint.surface});
    material.emissive.set(tint.glow);material.emissiveIntensity=1.55;
    if(material instanceof THREE.MeshStandardMaterial){material.roughness=.2;material.metalness=.14;material.flatShading=true;}
    return material;
  });
  const veins=[0,1].map(team=>{
    const tint=team===0?{color:'#66f6ff',glow:'#34e6ff'}:{color:'#ffb372',glow:'#ff7b3a'};
    const material=surfaceMaterial(lighting,{color:tint.color});
    material.emissive.set(tint.glow);material.emissiveIntensity=1.35;
    if(material instanceof THREE.MeshStandardMaterial){material.roughness=.24;material.metalness=.22;}
    return material;
  });
  // Matte, saturated band on the widest cornice: reads at the top-down camera without glowing.
  const bandGeometry=new THREE.CylinderGeometry(2.09,2.09,.28,8,1,true);bandGeometry.rotateY(Math.PI/8);ensureUv1Attribute(bandGeometry);
  const bands=['#29b3a0','#db5938'].map(color=>{
    const material=surfaceMaterial(lighting,{color});material.side=THREE.DoubleSide;
    if(material instanceof THREE.MeshStandardMaterial){
      material.roughness=.68;material.metalness=.10;
      if(nbPack){
        material.normalMap=nbPack.stoneSlabs.normal;
        material.normalScale.set(.85,.85);
        material.roughnessMap=nbPack.stoneSlabs.orm;
        material.aoMap=nbPack.stoneSlabs.orm;
        if(nbPack.pmremTexture){
          material.envMap=nbPack.pmremTexture;
          material.envMapIntensity=.65;
        }
      }
    }
    return material;
  });
  // Orbiting Arcane Rune Halo encircling the floating tower energy crystal
  const haloGeometry=new THREE.TorusGeometry(1.12,.048,8,32);ensureUv1Attribute(haloGeometry);
  const halos=[0,1].map(team=>{
    const tint=team===0?{color:'#7bf6ff',glow:'#42ecff'}:{color:'#ffb878',glow:'#ff8248'};
    const material=surfaceMaterial(lighting,{color:tint.color});
    material.emissive.set(tint.glow);material.emissiveIntensity=1.42;
    if(material instanceof THREE.MeshStandardMaterial){material.roughness=.2;material.metalness=.42;}
    return material;
  });
  let disposed=false;
  return {
    attach(root,team){
      const group=new THREE.Group();group.name='tower-ruin-architecture';
      const stone=new THREE.Mesh(stoneGeometry,stoneMaterial);stone.name='tower-buttresses-and-cornices';
      stone.castShadow=true;stone.receiveShadow=true;stone.raycast=()=>{};
      const veinMesh=new THREE.Mesh(veinGeometry,veins[team]!);veinMesh.name='tower-rune-veins';
      veinMesh.castShadow=false;veinMesh.receiveShadow=false;veinMesh.raycast=()=>{};
      veinMesh.layers.enable(CRYSTAL_BLOOM_LAYER);
      const crystal=new THREE.Mesh(crystalGeometryValue,crystals[team]!);crystal.name='tower-energy-crystal';
      crystal.position.y=5.76;crystal.castShadow=false;crystal.receiveShadow=false;crystal.raycast=()=>{};
      crystal.layers.enable(CRYSTAL_BLOOM_LAYER);
      const halo=new THREE.Mesh(haloGeometry,halos[team]!);halo.name='tower-arcane-halo';
      halo.position.y=6.72;halo.rotation.set(Math.PI*.38,0,.22);halo.castShadow=false;halo.receiveShadow=false;halo.raycast=()=>{};
      halo.layers.enable(CRYSTAL_BLOOM_LAYER);
      const band=new THREE.Mesh(bandGeometry,bands[team]!);band.name='tower-team-band';band.position.y=5.28;band.raycast=()=>{};
      const coreLight=new THREE.PointLight(team===0?'#5bf0ff':'#ff9654',3.8,11.5,1.65);
      coreLight.name='tower-crystal-light';coreLight.position.set(0,6.15,0);coreLight.castShadow=false;
      group.add(stone,veinMesh,band,crystal,halo,coreLight);root.add(group);return group;
    },
    dispose(){if(disposed)return;disposed=true;stoneGeometry.dispose();crystalGeometryValue.dispose();veinGeometry.dispose();stoneMaterial.dispose();for(const material of crystals)material.dispose();for(const material of veins)material.dispose();bandGeometry.dispose();for(const material of bands)material.dispose();haloGeometry.dispose();for(const material of halos)material.dispose();}
  };
}
