import {bindQuietGround,type QuietTextures,ROAD_SURFACE_Y,roadDistance,roadShoulderWidth,SHOULDER_FALLOFF,shoulderBankHeight,walkableRamp} from './quiet-family.js';
import {surfaceMaterial,type LightingStyle} from './lighting-style.js';
import {applyArcaneTerrainSplat,derivePbrMapsFromAlbedo} from './aaa-atmosphere.js';
import {acquireCc0NatureMeshes} from './cc0-nature-meshes.js';
import {bindNanoBananaTerrainSplat,ensureUv1Attribute,type NanoBananaEnvironmentPack} from './nano-banana-pbr.js';
import * as THREE from 'three';
import layout from '../../asset-pipeline/terrain-composition/source/layout.json';
import {buildArcaneLeylineArchitecture} from './arcane-leylines.js';
import {CANYON_APRON_END,CANYON_BANK_START,canyonHeightAbs,CANYON_PROFILE,canyonTerrainHeightAt} from './canyon-profile.js';

export {canyonTerrainHeightAt};

export type TerrainTextures={road:THREE.Texture;forest:THREE.Texture};
/** Visual surface only: grass is still walkable, and no simulation bounds change. */
export function roadCrossSection(x:number){
  const center=.35*Math.sin(x*.07);
  let south=center-layout.road.halfWidth-.22*Math.sin(x*.39),north=center+layout.road.halfWidth+.27*Math.sin(x*.31+1);
  for(const clearing of layout.clearings){
    const dx=x-clearing.x;
    if(Math.abs(dx)>=clearing.radius)continue;
    const radius=Math.sqrt(clearing.radius**2-dx**2);
    south=Math.min(south,-radius);north=Math.max(north,radius);
  }
  const cap=Math.min(1,Math.max(0,(110-Math.abs(x))/2));
  return {south:south*cap,north:north*cap};
}
interface TerrainPoint {z:number;y:number}
interface TerrainColumns {south:TerrainPoint[];north:TerrainPoint[]}
/** Equal row counts on every column keep the bank mesh a continuous strip while
 * the crest itself moves in and out with the low-frequency shoulder width. The
 * flat walkable surface stays at y=0; this bank is a decorative overlay that
 * rises from the road edge and settles back into it outside the falloff. */
function columns(x:number):TerrainColumns{
  const section=roadCrossSection(x),width=Math.max(.85,roadShoulderWidth(x));
  const distances=[0,width*.42,width,width+1.05,width+SHOULDER_FALLOFF*.55,width+SHOULDER_FALLOFF,width+SHOULDER_FALLOFF+12,layout.world.halfDepth];
  // The carved canyon owns everything past the apron; the shoulder overlay stays inside it.
  const at=(z:number,distance:number)=>{const zc=Math.sign(z)*Math.min(Math.abs(z),CANYON_APRON_END);return {z:zc,y:shoulderBankHeight(x,distance)*walkableRamp(zc)+.006};};
  return {
    south:distances.map(distance=>at(section.south-distance,distance)),
    north:distances.map(distance=>at(section.north+distance,distance)),
  };
}
/** Carved canyon cross-section for one column, south (z<0) and north (z>0):
 * walkable apron, curb, sunken canal, retaining wall, then terraced forest banks. */
function canyonBands(out:number[],x:number,next:number,a:{south:number;north:number},b:{south:number;north:number}){
  const inner=(e:number)=>Math.min(Math.abs(e),CANYON_APRON_END-.05);
  const rows=(edge:number,at:number)=>[inner(edge),...CANYON_PROFILE.map(([z])=>z)].map((z,index)=>({z,y:index===0?0:canyonHeightAbs(at,z)}));
  for(const side of [-1,1] as const){
    const edgeA=side<0?a.south:a.north,edgeB=side<0?b.south:b.north;
    const left=rows(edgeA,x),right=rows(edgeB,next);
    for(let row=0;row<left.length-1;row++){
      const pt=(r:{z:number;y:number}):TerrainPoint=>({z:side*r.z,y:r.y});
      // z-ascending order (outer row first on the south) keeps every face upward.
      if(side<0)stripQuad(out,x,next,pt(left[row+1]!),pt(right[row+1]!),pt(left[row]!),pt(right[row]!));
      else stripQuad(out,x,next,pt(left[row]!),pt(right[row]!),pt(left[row+1]!),pt(right[row+1]!));
    }
  }
}
/** Smooth analytic normals from the canyon height field (central differences). */
function canyonNormals(vertices:number[]){
  const normals:number[]=[],e=.12,h=(x:number,z:number)=>canyonHeightAbs(x,Math.abs(z));
  for(let i=0;i<vertices.length;i+=3){
    const x=vertices[i]!,z=vertices[i+2]!;
    const hx=(h(x+e,z)-h(x-e,z))/(2*e),hz=(h(x,z+e)-h(x,z-e))/(2*e),length=Math.hypot(hx,1,hz);
    normals.push(-hx/length,1/length,-hz/length);
  }
  return normals;
}
/** Flat base surfaces; the separate shoulder overlay carries the bank relief. */
function flatQuad(out:number[],x:number,next:number,left:number,right:number,nextLeft:number,nextRight:number,y:number){
  const a=[x,y,left],b=[next,y,nextLeft],c=[x,y,right],d=[next,y,nextRight];
  out.push(...a,...c,...b,...b,...c,...d);
}
function stripQuad(out:number[],x:number,next:number,leftAtX:TerrainPoint,leftAtNext:TerrainPoint,rightAtX:TerrainPoint,rightAtNext:TerrainPoint){
  const a=[x,leftAtX.y,leftAtX.z],b=[next,leftAtNext.y,leftAtNext.z],c=[x,rightAtX.y,rightAtX.z],d=[next,rightAtNext.y,rightAtNext.z];
  out.push(...a,...c,...b,...b,...c,...d);
}
/** `forestLane` selects the opt-in forest-lane relief (scene=forest-lane-v1); otherwise the reviewed flat composition. */
export function createTerrainComposition(textures:TerrainTextures,lighting:LightingStyle='baseline',quiet?:QuietTextures,forestLane=false,nbPack?:NanoBananaEnvironmentPack){
  if(forestLane)return createForestLaneTerrain(textures,lighting,quiet,nbPack);
  const root=new THREE.Group();root.name='TerrainComposition';
  const geometries:THREE.BufferGeometry[]=[],materials:Array<THREE.MeshStandardMaterial|THREE.MeshToonMaterial>=[];
  const road:number[]=[],forest:number[]=[];
  const triangle=(out:number[],a:number[],b:number[],c:number[])=>out.push(...a,...b,...c);
  const quad=(out:number[],x:number,next:number,left:number,right:number,nextLeft:number,nextRight:number,y:number)=>{
    const a=[x,y,left],b=[next,y,nextLeft],c=[x,y,right],d=[next,y,nextRight];
    triangle(out,a,c,b);triangle(out,b,c,d);
  };
  for(let x=layout.world.minX;x<layout.world.maxX;x+=layout.road.sampleMeters){
    const next=Math.min(x+layout.road.sampleMeters,layout.world.maxX),a=roadCrossSection(x),b=roadCrossSection(next);
    quad(road,x,next,a.south,a.north,b.south,b.north,0);
    quad(forest,x,next,-layout.world.halfDepth,a.south,-layout.world.halfDepth,b.south,0);
    quad(forest,x,next,a.north,layout.world.halfDepth,b.north,layout.world.halfDepth,0);
  }
  quad(forest,layout.world.minX-90,layout.world.minX,-90,90,-90,90,0);
  quad(forest,layout.world.maxX,layout.world.maxX+90,-90,90,-90,90,0);
  function add(name:string,vertices:number[],texture:THREE.Texture,period:number){
    const geometry=new THREE.BufferGeometry(),uv:number[]=[];
    for(let i=0;i<vertices.length;i+=3)uv.push(vertices[i]!/period,vertices[i+2]!/period);
    geometry.setAttribute('position',new THREE.Float32BufferAttribute(vertices,3));geometry.setAttribute('uv',new THREE.Float32BufferAttribute(uv,2));geometry.computeVertexNormals();geometry.computeBoundingSphere();
    const material=surfaceMaterial(lighting,{map:texture,color:0xffffff});
    if(quiet)bindQuietGround(material,quiet);
    const mesh=new THREE.Mesh(geometry,material);mesh.name=name;mesh.receiveShadow=true;mesh.raycast=()=>{};root.add(mesh);geometries.push(geometry);materials.push(material);
  }
  add('ContinuousRoadAndClearings',road,textures.road,layout.road.tileMeters);
  add('ContinuousForestFloor',forest,textures.forest,layout.forest.tileMeters);
  let disposed=false;return {root,dispose(){if(disposed)return;disposed=true;for(const x of [...geometries,...materials])x.dispose();root.clear();}};
}
function createForestLaneTerrain(textures:TerrainTextures,lighting:LightingStyle,quiet?:QuietTextures,nbPack?:NanoBananaEnvironmentPack){
  const root=new THREE.Group();root.name='TerrainComposition';
  const geometries:THREE.BufferGeometry[]=[],materials:THREE.Material[]=[],extras:{dispose():void}[]=[];
  const road:number[]=[],forest:number[]=[],bank:number[]=[];
  for(let x=layout.world.minX;x<layout.world.maxX;x+=layout.road.sampleMeters){
    const next=Math.min(x+layout.road.sampleMeters,layout.world.maxX),a=roadCrossSection(x),b=roadCrossSection(next);
    flatQuad(road,x,next,a.south,a.north,b.south,b.north,ROAD_SURFACE_Y);
    // The walkable/grass base stays flat. Height lives in the shoulder overlay.
    canyonBands(forest,x,next,a,b);
    const left=columns(x),right=columns(next);
    // South lies at smaller z: outer row first keeps every face upward.
    for(let row=0;row<5;row++)stripQuad(bank,x,next,left.south[row+1]!,right.south[row+1]!,left.south[row]!,right.south[row]!);
    for(let row=0;row<5;row++)stripQuad(bank,x,next,left.north[row]!,right.north[row]!,left.north[row+1]!,right.north[row+1]!);
  }
  // End caps continue the same carved cross-section (no lane, so the apron starts on the axis).
  const capSection={south:0,north:0};
  for(const [start,end] of [[layout.world.minX-90,layout.world.minX],[layout.world.maxX,layout.world.maxX+90]] as const)
    for(let x=start;x<end;x+=6)canyonBands(forest,x,Math.min(x+6,end),capSection,capSection);
  function geometryFor(vertices:number[],period:number,smoothCanyon=false){
    const geometry=new THREE.BufferGeometry(),uv:number[]=[];
    for(let i=0;i<vertices.length;i+=3)uv.push(vertices[i]!/period,vertices[i+2]!/period);
    const uvAttr=new THREE.Float32BufferAttribute(uv,2);
    geometry.setAttribute('position',new THREE.Float32BufferAttribute(vertices,3));geometry.setAttribute('uv',uvAttr);geometry.setAttribute('uv1',uvAttr);
    if(smoothCanyon)geometry.setAttribute('normal',new THREE.Float32BufferAttribute(canyonNormals(vertices),3));else geometry.computeVertexNormals();
    geometry.computeBoundingSphere();
    return geometry;
  }
  function add(name:string,vertices:number[],texture:THREE.Texture,period:number){
    const geometry=geometryFor(vertices,period,name==='ContinuousForestFloor');
    ensureUv1Attribute(geometry);
    const material=surfaceMaterial(lighting,{map:texture,color:0xffffff});
    const isRoad=name==='ContinuousRoadAndClearings';
    if(nbPack&&material instanceof THREE.MeshStandardMaterial){
      bindNanoBananaTerrainSplat(material,nbPack,isRoad?'road':'forest');
    }else{
      if(quiet)bindQuietGround(material,quiet);
      if(material instanceof THREE.MeshStandardMaterial){
        applyArcaneTerrainSplat(material,isRoad?'road':'forest');
        const pbr=derivePbrMapsFromAlbedo(texture,{
          normalStrength:isRoad?1.75:1.45,
          minRough:isRoad?0.76:0.82,
          maxRough:isRoad?0.95:0.98,
        });
        if(pbr){
          material.normalMap=pbr.normalMap;
          material.normalScale.set(0.72,0.72);
          material.roughnessMap=pbr.roughnessMap;
          material.roughness=0.94;
          material.needsUpdate=true;
          extras.push(pbr);
        }
      }
    }
    const mesh=new THREE.Mesh(geometry,material);mesh.name=name;mesh.receiveShadow=true;mesh.raycast=()=>{};root.add(mesh);geometries.push(geometry);materials.push(material);
    return mesh;
  }
  add('ContinuousRoadAndClearings',road,textures.road,layout.road.tileMeters);
  const forestMesh=add('ContinuousForestFloor',forest,textures.forest,layout.forest.tileMeters);
  // The bank is a child of the grass surface so direct surface readers still see
  // the flat, walkable base while the shoulder can carry its full relief.
  const bankGeometry=geometryFor(bank,layout.forest.tileMeters);
  const bankMesh=new THREE.Mesh(bankGeometry,forestMesh.material);bankMesh.name='ShoulderBank';
  bankMesh.receiveShadow=true;bankMesh.castShadow=false;bankMesh.raycast=()=>{};forestMesh.add(bankMesh);extras.push(bankGeometry);
  buildArcaneLeylineArchitecture(root,nbPack,roadCrossSection,{geometries,materials});
  const stones=addShoulderStones(lighting,nbPack);
  if(stones){forestMesh.add(stones.root);geometries.push(...stones.geometries);materials.push(...stones.materials);extras.push(stones.root);}
  let disposed=false;return {root,dispose(){if(disposed)return;disposed=true;for(const x of [...geometries,...materials,...extras])x.dispose();forestMesh.clear();root.clear();}};
}
/** A handful of grouped, flattened slabs at bends and the outer edge of tower
 * clearings. Uses Poly Haven CC0-1.0 rock_09 BufferGeometry (`AT-01`) outside the walkable strip. */
function addShoulderStones(lighting:LightingStyle,nbPack?:NanoBananaEnvironmentPack){
  const groups:{x:number;side:-1|1}[]=[];
  for(const [index,clearing] of layout.clearings.entries()){
    if(clearing.kind!=='tower'&&clearing.kind!=='barracks')continue;
    groups.push({x:clearing.x+(index%2===0?.62:-.62)*clearing.radius,side:index%2===0?-1:1});
    if(clearing.kind==='tower'&&index%3===0)groups.push({x:clearing.x-.7*clearing.radius,side:1});
  }
  for(const [index,x] of [-44,-12,8,44,68].entries())groups.push({x,side:index%2===0?-1:1});
  let seed=0x2c1b3d4f;
  const random=()=>{seed=(Math.imul(seed,1664525)+1013904223)>>>0;return seed/4294967296;};
  const nature=acquireCc0NatureMeshes();
  const geometry=nature.set.rockA;
  const material=surfaceMaterial(lighting,{color:0xffffff,vertexColors:true});
  if(material instanceof THREE.MeshStandardMaterial){
    material.roughness=0.82;material.metalness=0.05;material.flatShading=false;
    if(nbPack){
      material.map=nbPack.stoneSlabs.baseColor;
      material.normalMap=nbPack.stoneSlabs.normal;
      material.normalScale.set(1.15,1.15);
      material.roughnessMap=nbPack.stoneSlabs.orm;
      material.aoMap=nbPack.stoneSlabs.orm;
      material.aoMapIntensity=0.62;
      if(nbPack.pmremTexture){
        material.envMap=nbPack.pmremTexture;
        material.envMapIntensity=0.65;
      }
    }
  }
  const palette=['#d4cbb6','#c6bdab','#e3dac4','#bab2a0'].map(value=>new THREE.Color(value));
  const matrices:THREE.Matrix4[]=[],colors:THREE.Color[]=[];
  const position=new THREE.Vector3(),scale=new THREE.Vector3(),quaternion=new THREE.Quaternion(),euler=new THREE.Euler();
  for(const group of groups){
    const count=3+Math.floor(random()*3);
    for(let index=0;index<count;index++){
      const x=group.x+(random()-.5)*3.4;
      const section=roadCrossSection(x),width=Math.max(.85,roadShoulderWidth(x));
      const edge=group.side<0?section.south:section.north;
      // Pushed past the canal and its retaining wall: units never stand inside a stone.
      const z=group.side*Math.max(Math.abs(edge+group.side*(width+.18+random()*1.15)),CANYON_BANK_START+.45+random()*.5);
      if(roadDistance(x,z)>-.3)continue;
      const y=canyonTerrainHeightAt(x,z)-.035;
      position.set(x,y,z);
      euler.set(0,random()*Math.PI*2,(random()-.5)*.16);quaternion.setFromEuler(euler);
      scale.set(.68+random()*.72,.16+random()*.22,.58+random()*.65);
      matrices.push(new THREE.Matrix4().compose(position,quaternion,scale));
      colors.push(palette[Math.floor(random()*palette.length)]!);
    }
  }
  if(!matrices.length){for(const g of nature.owned)g.dispose();material.dispose();return null;}
  const mesh=new THREE.InstancedMesh(geometry,material,matrices.length);mesh.name='ShoulderStoneGroups';
  matrices.forEach((matrix,index)=>{mesh.setMatrixAt(index,matrix);mesh.setColorAt(index,colors[index]!);});
  mesh.instanceMatrix.needsUpdate=true;if(mesh.instanceColor)mesh.instanceColor.needsUpdate=true;
  mesh.castShadow=true;mesh.receiveShadow=true;mesh.raycast=()=>{};mesh.computeBoundingSphere();
  return {root:mesh,geometries:nature.owned,materials:[material]};
}
