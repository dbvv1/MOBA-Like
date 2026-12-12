import * as THREE from 'three';
import type {AbilityDelivery,AbilitySlot,AbilityTargetType,ContentCatalog,Vec2} from '../content/types.js';
import type {EntitySnapshot,HeroSnapshot,Snapshot} from '../sim/types.js';
import type {Aim} from '../input/commands.js';
import {validPoint} from '../input/commands.js';

export type TargetingBlockedReason='cooldown'|'mana'|null;

export interface TargetingPlan {
  kind:AbilityTargetType;
  delivery:AbilityDelivery;
  origin:Vec2;
  range:number;
  point:Vec2|null;
  width:number;
  length:number;
  outside:boolean;
  ready:boolean;
  blockedBy:TargetingBlockedReason;
  delay:number;
  pierce:boolean;
  sectorAngle?:number|undefined;
}

type ExtendedAbilityMeta={pierce?:boolean;sectorAngle?:number};

const SIDES=[-1,1] as const;
const TICK_FRACS=[.33,.66] as const;
const PIERCE_FRACS=[.48,.78] as const;

function findEnemyUnitTarget(entities:readonly EntitySnapshot[],entityId:number|null,heroTeam:number):EntitySnapshot|undefined{
  if(entityId===null)return undefined;
  for(let i=0;i<entities.length;i++){
    const entity=entities[i]!;
    if(entity.id===entityId&&entity.alive&&entity.team!==heroTeam)return entity;
  }
  return undefined;
}

// Requested aim only, never a promise of navigation snapping, hit, or cast acceptance.
// Pass reusable `out` and `outPoint` buffers on render hot paths to run with zero heap allocations.
export function targetingPlan(
  hero:HeroSnapshot,
  slot:AbilitySlot,
  aim:Aim,
  snapshot:Snapshot,
  catalog:ContentCatalog,
  out?:TargetingPlan,
  outPoint?:Vec2,
):TargetingPlan|null{
  const definition=catalog.heroes[hero.definitionId];
  const ability=definition&&catalog.abilities[definition.abilities[slot]];
  if(!ability||ability.targetType==='self'||!hero.alive||snapshot.status!=='running')return null;

  const ox=hero.position.x,oz=hero.position.z;
  let hasPoint=false,px=0,pz=0,width=0,length=0,outside=false;

  if(ability.targetType==='enemyUnit'){
    const target=findEnemyUnitTarget(snapshot.entities,aim.entityId,hero.team);
    if(target){
      hasPoint=true;px=target.position.x;pz=target.position.z;
      width=target.radius;
      outside=Math.hypot(px-ox,pz-oz)>ability.range+target.radius;
    }
  }else if(ability.targetType==='point'&&validPoint(aim.point)){
    hasPoint=true;px=aim.point.x;pz=aim.point.z;
    width=ability.radius;
    outside=Math.hypot(px-ox,pz-oz)>ability.range;
  }else if(ability.targetType==='direction'&&validPoint(aim.point)){
    const dx=aim.point.x-ox,dz=aim.point.z-oz,dist=Math.hypot(dx,dz);
    if(dist>1e-6){
      hasPoint=true;
      length=ability.maxDistance||ability.range;
      width=ability.width;
      px=ox+(dx/dist)*length;
      pz=oz+(dz/dist)*length;
    }
  }

  const blockedBy:TargetingBlockedReason=hero.cooldowns[slot]>0?'cooldown':hero.mana<ability.manaCost?'mana':null;
  const ready=blockedBy===null&&!hero.stunned;
  const meta=ability as ExtendedAbilityMeta;
  const pierce=meta.pierce!==undefined?Boolean(meta.pierce):(ability.delivery==='dash'||ability.description.indexOf('pierc')!==-1||ability.description.indexOf('Pierc')!==-1);
  const sectorAngle=meta.sectorAngle??(ability.targetType==='direction'?(ability.delivery==='dash'?.42:.52):undefined);

  if(out){
    out.kind=ability.targetType;
    out.delivery=ability.delivery;
    out.origin.x=ox;
    out.origin.z=oz;
    out.range=ability.range;
    if(hasPoint){
      const targetPoint=outPoint??(out.point??{x:0,z:0});
      targetPoint.x=px;
      targetPoint.z=pz;
      out.point=targetPoint;
    }else{
      out.point=null;
    }
    out.width=width;
    out.length=length;
    out.outside=outside;
    out.ready=ready;
    out.blockedBy=blockedBy;
    out.delay=ability.delay;
    out.pierce=pierce;
    out.sectorAngle=sectorAngle;
    return out;
  }

  return {
    kind:ability.targetType,
    delivery:ability.delivery,
    origin:{x:ox,z:oz},
    range:ability.range,
    point:hasPoint?{x:px,z:pz}:null,
    width,
    length,
    outside,
    ready,
    blockedBy,
    delay:ability.delay,
    pierce,
    ...(sectorAngle!==undefined?{sectorAngle}:{}),
  };
}

interface LineBuffer {
  line:THREE.LineSegments;
  positions:THREE.BufferAttribute;
  distances:THREE.BufferAttribute;
  posArray:Float32Array;
  distArray:Float32Array;
  vertexCount:number;
  distance:number;
  reset():void;
  segment(ax:number,ay:number,az:number,bx:number,by:number,bz:number):void;
  commit():void;
}

function createArrowheadGeometry():THREE.BufferGeometry{
  const vertices=new Float32Array([
    -1,0,-1,
     1,0,-1,
     0,0, 0,
  ]);
  const geometry=new THREE.BufferGeometry();
  geometry.setAttribute('position',new THREE.BufferAttribute(vertices,3));
  return geometry;
}

export function createTargeting(scene:THREE.Scene){
  const backdrop=new THREE.Group();backdrop.name='skill-targeting-backdrop';backdrop.visible=false;scene.add(backdrop);
  const root=new THREE.Group();root.name='skill-targeting-preview';root.visible=false;scene.add(root);

  const material=new THREE.LineDashedMaterial({color:0xfff6be,dashSize:.28,gapSize:.18,depthTest:false,depthWrite:false,transparent:true,opacity:.94,toneMapped:false});
  const danger=new THREE.LineDashedMaterial({color:0xffa36f,dashSize:.28,gapSize:.18,depthTest:false,depthWrite:false,transparent:true,opacity:.92,toneMapped:false});
  const auxMaterial=new THREE.LineDashedMaterial({color:0xf0e9ad,dashSize:.22,gapSize:.16,depthTest:false,depthWrite:false,transparent:true,opacity:.80,toneMapped:false});
  const cooldownMaterial=new THREE.LineDashedMaterial({color:0xff5c26,dashSize:.26,gapSize:.18,depthTest:false,depthWrite:false,transparent:true,opacity:.94,toneMapped:false});
  const manaMaterial=new THREE.LineDashedMaterial({color:0x5ec8ff,dashSize:.24,gapSize:.20,depthTest:false,depthWrite:false,transparent:true,opacity:.94,toneMapped:false});

  // Dual-contrast ground backdrop geometries & materials (renderOrder = 4 beneath renderOrder = 6 LineSegments).
  const rangeHaloGeometry=new THREE.RingGeometry(.988,1.012,64);rangeHaloGeometry.rotateX(-Math.PI/2);
  const corridorFillGeometry=new THREE.PlaneGeometry(2,1);corridorFillGeometry.rotateX(-Math.PI/2);corridorFillGeometry.translate(0,0,.5);
  const corridorRailGeometry=new THREE.PlaneGeometry(1,1);corridorRailGeometry.rotateX(-Math.PI/2);corridorRailGeometry.translate(0,0,.5);
  const corridorTipGeometry=createArrowheadGeometry();
  const targetDiscGeometry=new THREE.CircleGeometry(1,48);targetDiscGeometry.rotateX(-Math.PI/2);
  const targetRimGeometry=new THREE.RingGeometry(.955,1.035,48);targetRimGeometry.rotateX(-Math.PI/2);

  const rangeHaloMaterial=new THREE.MeshBasicMaterial({color:0x0d211d,transparent:true,opacity:.36,depthTest:true,depthWrite:false,polygonOffset:true,polygonOffsetFactor:-2,polygonOffsetUnits:-2,side:THREE.DoubleSide,toneMapped:false});
  const readyFillMaterial=new THREE.MeshBasicMaterial({color:0xf5f0ae,transparent:true,opacity:.13,depthTest:true,depthWrite:false,polygonOffset:true,polygonOffsetFactor:-2,polygonOffsetUnits:-2,side:THREE.DoubleSide,toneMapped:false});
  const cooldownFillMaterial=new THREE.MeshBasicMaterial({color:0xffa733,transparent:true,opacity:.18,depthTest:true,depthWrite:false,polygonOffset:true,polygonOffsetFactor:-2,polygonOffsetUnits:-2,side:THREE.DoubleSide,toneMapped:false});
  const manaFillMaterial=new THREE.MeshBasicMaterial({color:0x6fd0ff,transparent:true,opacity:.18,depthTest:true,depthWrite:false,polygonOffset:true,polygonOffsetFactor:-2,polygonOffsetUnits:-2,side:THREE.DoubleSide,toneMapped:false});
  const dangerFillMaterial=new THREE.MeshBasicMaterial({color:0xffa36f,transparent:true,opacity:.15,depthTest:true,depthWrite:false,polygonOffset:true,polygonOffsetFactor:-2,polygonOffsetUnits:-2,side:THREE.DoubleSide,toneMapped:false});

  const readyTipMaterial=new THREE.MeshBasicMaterial({color:0xfff6be,transparent:true,opacity:.26,depthTest:true,depthWrite:false,polygonOffset:true,polygonOffsetFactor:-2,polygonOffsetUnits:-2,side:THREE.DoubleSide,toneMapped:false});
  const cooldownTipMaterial=new THREE.MeshBasicMaterial({color:0xffb84d,transparent:true,opacity:.32,depthTest:true,depthWrite:false,polygonOffset:true,polygonOffsetFactor:-2,polygonOffsetUnits:-2,side:THREE.DoubleSide,toneMapped:false});
  const manaTipMaterial=new THREE.MeshBasicMaterial({color:0x7fd4ff,transparent:true,opacity:.32,depthTest:true,depthWrite:false,polygonOffset:true,polygonOffsetFactor:-2,polygonOffsetUnits:-2,side:THREE.DoubleSide,toneMapped:false});

  const readyRailMaterial=new THREE.MeshBasicMaterial({color:0x10221e,transparent:true,opacity:.48,depthTest:true,depthWrite:false,polygonOffset:true,polygonOffsetFactor:-2,polygonOffsetUnits:-2,side:THREE.DoubleSide,toneMapped:false});
  const cooldownRailMaterial=new THREE.MeshBasicMaterial({color:0x2a1405,transparent:true,opacity:.48,depthTest:true,depthWrite:false,polygonOffset:true,polygonOffsetFactor:-2,polygonOffsetUnits:-2,side:THREE.DoubleSide,toneMapped:false});
  const manaRailMaterial=new THREE.MeshBasicMaterial({color:0x081d30,transparent:true,opacity:.48,depthTest:true,depthWrite:false,polygonOffset:true,polygonOffsetFactor:-2,polygonOffsetUnits:-2,side:THREE.DoubleSide,toneMapped:false});
  const dangerRailMaterial=new THREE.MeshBasicMaterial({color:0x2a120a,transparent:true,opacity:.48,depthTest:true,depthWrite:false,polygonOffset:true,polygonOffsetFactor:-2,polygonOffsetUnits:-2,side:THREE.DoubleSide,toneMapped:false});

  const rangeHalo=new THREE.Mesh(rangeHaloGeometry,rangeHaloMaterial);
  rangeHalo.name='range-contrast-halo';rangeHalo.frustumCulled=false;rangeHalo.renderOrder=4;

  const corridorGroup=new THREE.Group();corridorGroup.name='direction-corridor-backdrop';corridorGroup.visible=false;
  const corridorFill=new THREE.Mesh(corridorFillGeometry,readyFillMaterial);
  corridorFill.name='corridor-fill';corridorFill.frustumCulled=false;corridorFill.renderOrder=4;
  const corridorRailLeft=new THREE.Mesh(corridorRailGeometry,readyRailMaterial);
  corridorRailLeft.name='corridor-rail-left';corridorRailLeft.frustumCulled=false;corridorRailLeft.renderOrder=4;
  const corridorRailRight=new THREE.Mesh(corridorRailGeometry,readyRailMaterial);
  corridorRailRight.name='corridor-rail-right';corridorRailRight.frustumCulled=false;corridorRailRight.renderOrder=4;
  const corridorArrowhead=new THREE.Mesh(corridorTipGeometry,readyTipMaterial);
  corridorArrowhead.name='corridor-arrowhead';corridorArrowhead.frustumCulled=false;corridorArrowhead.renderOrder=4;
  corridorGroup.add(corridorFill,corridorRailLeft,corridorRailRight,corridorArrowhead);

  const discGroup=new THREE.Group();discGroup.name='target-disc-backdrop';discGroup.visible=false;
  const targetDiscFill=new THREE.Mesh(targetDiscGeometry,readyFillMaterial);
  targetDiscFill.name='target-disc-fill';targetDiscFill.frustumCulled=false;targetDiscFill.renderOrder=4;
  const targetDiscRim=new THREE.Mesh(targetRimGeometry,readyRailMaterial);
  targetDiscRim.name='target-disc-rim';targetDiscRim.frustumCulled=false;targetDiscRim.renderOrder=4;
  discGroup.add(targetDiscFill,targetDiscRim);

  backdrop.add(rangeHalo,corridorGroup,discGroup);

  const ownedGeometries=[
    rangeHaloGeometry,corridorFillGeometry,corridorRailGeometry,corridorTipGeometry,
    targetDiscGeometry,targetRimGeometry,
  ];
  const ownedMaterials:THREE.Material[]=[
    material,danger,auxMaterial,cooldownMaterial,manaMaterial,
    rangeHaloMaterial,readyFillMaterial,cooldownFillMaterial,manaFillMaterial,dangerFillMaterial,
    readyTipMaterial,cooldownTipMaterial,manaTipMaterial,
    readyRailMaterial,cooldownRailMaterial,manaRailMaterial,dangerRailMaterial,
  ];

  function make(name:string,maxVertices=120):LineBuffer{
    const posArray=new Float32Array(maxVertices*3);
    const distArray=new Float32Array(maxVertices);
    const geometry=new THREE.BufferGeometry();
    const positions=new THREE.BufferAttribute(posArray,3).setUsage(THREE.DynamicDrawUsage);
    const distances=new THREE.BufferAttribute(distArray,1).setUsage(THREE.DynamicDrawUsage);
    geometry.setAttribute('position',positions);
    geometry.setAttribute('lineDistance',distances);
    geometry.setDrawRange(0,0);
    const line=new THREE.LineSegments(geometry,material);
    line.frustumCulled=false;line.name=name;line.renderOrder=6;root.add(line);
    const state:LineBuffer={
      line,positions,distances,posArray,distArray,vertexCount:0,distance:0,
      reset(){
        if(state.vertexCount>0){
          posArray.fill(0,0,state.vertexCount*3);
          distArray.fill(0,0,state.vertexCount);
        }
        state.vertexCount=0;state.distance=0;
      },
      segment(ax,ay,az,bx,by,bz){
        const vi=state.vertexCount;
        if(vi+2>maxVertices)return;
        const pi=vi*3;
        posArray[pi]=ax;posArray[pi+1]=ay;posArray[pi+2]=az;
        posArray[pi+3]=bx;posArray[pi+4]=by;posArray[pi+5]=bz;
        distArray[vi]=state.distance;
        state.distance+=Math.hypot(bx-ax,by-ay,bz-az);
        distArray[vi+1]=state.distance;
        state.vertexCount=vi+2;
      },
      commit(){
        positions.needsUpdate=true;
        distances.needsUpdate=true;
        geometry.setDrawRange(0,state.vertexCount);
      },
    };
    return state;
  }

  const range=make('cast-range',104);
  const target=make('requested-target',108);
  const auxiliary=make('aim-auxiliary',240);

  function writeRing(buf:LineBuffer,x:number,z:number,r:number,steps=48,y=.09){
    for(let i=0;i<steps;i++){
      const a=i/steps*Math.PI*2,b=(i+1)/steps*Math.PI*2;
      buf.segment(x+Math.cos(a)*r,y,z+Math.sin(a)*r,x+Math.cos(b)*r,y,z+Math.sin(b)*r);
    }
  }

  let hasCached=false,cKind='',cDelivery='',cOx=0,cOz=0,cHasPoint=false,cPx=0,cPz=0;
  let cRange=0,cWidth=0,cLength=0,cOutside=false,cBlocked:TargetingBlockedReason=null,cDelay=0,cPierce=false,cSector=0;
  let disposed=false;

  return {
    root,
    backdrop,
    update(plan:TargetingPlan|null){
      if(disposed)throw new Error('Targeting disposed');
      const active=plan!==null;
      root.visible=active;
      backdrop.visible=active;
      if(!plan){hasCached=false;return;}
      const hasPoint=plan.point!==null;
      const px=plan.point?.x??0,pz=plan.point?.z??0;
      const sector=plan.kind==='direction'?(plan.sectorAngle??0):0;
      if(
        hasCached&&
        cKind===plan.kind&&
        cDelivery===plan.delivery&&
        cOx===plan.origin.x&&
        cOz===plan.origin.z&&
        cHasPoint===hasPoint&&
        cPx===px&&
        cPz===pz&&
        cRange===plan.range&&
        cWidth===plan.width&&
        cLength===plan.length&&
        cOutside===plan.outside&&
        cBlocked===plan.blockedBy&&
        cDelay===plan.delay&&
        cPierce===plan.pierce&&
        cSector===sector
      )return;
      hasCached=true;cKind=plan.kind;cDelivery=plan.delivery;cOx=plan.origin.x;cOz=plan.origin.z;
      cHasPoint=hasPoint;cPx=px;cPz=pz;cRange=plan.range;cWidth=plan.width;cLength=plan.length;
      cOutside=plan.outside;cBlocked=plan.blockedBy;cDelay=plan.delay;cPierce=plan.pierce;cSector=sector;

      const blockedMat=plan.blockedBy==='cooldown'?cooldownMaterial:plan.blockedBy==='mana'?manaMaterial:null;
      const fillMat=plan.blockedBy==='cooldown'?cooldownFillMaterial:plan.blockedBy==='mana'?manaFillMaterial:(plan.outside?dangerFillMaterial:readyFillMaterial);
      const railMat=plan.blockedBy==='cooldown'?cooldownRailMaterial:plan.blockedBy==='mana'?manaRailMaterial:(plan.outside?dangerRailMaterial:readyRailMaterial);
      const tipMat=plan.blockedBy==='cooldown'?cooldownTipMaterial:plan.blockedBy==='mana'?manaTipMaterial:readyTipMaterial;

      const safeRange=Math.max(plan.range,.15);
      rangeHalo.position.set(plan.origin.x,.082,plan.origin.z);
      rangeHalo.scale.set(safeRange,1,safeRange);

      range.line.material=blockedMat??material;
      range.reset();
      writeRing(range,plan.origin.x,plan.origin.z,plan.range,48,.09);
      range.commit();

      target.line.visible=hasPoint;
      auxiliary.line.visible=false;
      if(!plan.point){
        corridorGroup.visible=false;
        discGroup.visible=false;
        target.reset();target.commit();
        auxiliary.reset();auxiliary.commit();
        return;
      }

      const p=plan.point,o=plan.origin;
      target.reset();
      auxiliary.reset();

      if(plan.kind==='direction'){
        const len=Math.max(plan.length,1e-5);
        const dx=(p.x-o.x)/len,dz=(p.z-o.z)/len,w=plan.width;
        const ax=o.x-dz*w,az=o.z+dx*w,bx=o.x+dz*w,bz=o.z-dx*w;
        const cx=p.x-dz*w,cz=p.z+dx*w,ddx=p.x+dz*w,ddz=p.z-dx*w;
        // Exact 12-vertex contract for requested-target on direction skills.
        target.segment(ax,.1,az,cx,.1,cz);
        target.segment(bx,.1,bz,ddx,.1,ddz);
        target.segment(cx,.1,cz,ddx,.1,ddz);
        target.segment(o.x,.1,o.z,p.x,.1,p.z);
        const size=Math.min(.8,len*.2);
        target.segment(p.x-dx*size-dz*size,.1,p.z-dz*size+dx*size,p.x,.1,p.z);
        target.segment(p.x-dx*size+dz*size,.1,p.z-dz*size-dx*size,p.x,.1,p.z);

        // Dual-contrast directional corridor backdrop + dark edge rails + arrowhead tip.
        const halfW=Math.max(w,.06);
        corridorGroup.visible=true;
        discGroup.visible=false;
        corridorGroup.position.set(o.x,.084,o.z);
        corridorGroup.rotation.y=Math.atan2(dx,dz);
        corridorFill.material=fillMat;
        corridorFill.scale.set(halfW,1,len);
        corridorRailLeft.material=railMat;
        corridorRailLeft.position.set(-halfW,-.001,0);
        corridorRailLeft.scale.set(.085,1,len);
        corridorRailRight.material=railMat;
        corridorRailRight.position.set(halfW,-.001,0);
        corridorRailRight.scale.set(.085,1,len);
        corridorArrowhead.material=tipMat;
        corridorArrowhead.position.set(0,.001,len);
        corridorArrowhead.scale.set(Math.max(size,halfW*.65),1,Math.max(size,.12));

        // Auxiliary layer: origin sector guide arc + range ticks (+ pierce wing markers).
        const centerAngle=Math.atan2(dz,dx);
        const halfAngle=Math.max(.14,(plan.sectorAngle??.52)*.5);
        const arcR=Math.min(1.65,Math.max(.75,len*.26));
        const arcSteps=10;
        for(let i=0;i<arcSteps;i++){
          const a0=centerAngle-halfAngle+(i/arcSteps)*halfAngle*2;
          const a1=centerAngle-halfAngle+((i+1)/arcSteps)*halfAngle*2;
          auxiliary.segment(o.x+Math.cos(a0)*arcR,.095,o.z+Math.sin(a0)*arcR,o.x+Math.cos(a1)*arcR,.095,o.z+Math.sin(a1)*arcR);
        }
        for(let s=0;s<SIDES.length;s++){
          const side=SIDES[s]!;
          const ang=centerAngle+side*halfAngle;
          const ca=Math.cos(ang),sa=Math.sin(ang);
          auxiliary.segment(o.x+ca*arcR*.58,.095,o.z+sa*arcR*.58,o.x+ca*arcR,.095,o.z+sa*arcR);
        }
        const tickHalf=Math.max(.22,w*.45);
        for(let t=0;t<TICK_FRACS.length;t++){
          const frac=TICK_FRACS[t]!;
          const tx=o.x+dx*len*frac,tz=o.z+dz*len*frac;
          auxiliary.segment(tx-dz*tickHalf,.095,tz+dx*tickHalf,tx+dz*tickHalf,.095,tz-dx*tickHalf);
        }
        if(plan.pierce){
          const wingSpan=Math.max(.34,w+.24);
          const wingBack=Math.min(.55,len*.08);
          for(let f=0;f<PIERCE_FRACS.length;f++){
            const frac=PIERCE_FRACS[f]!;
            const wx=o.x+dx*len*frac,wz=o.z+dz*len*frac;
            auxiliary.segment(wx,.095,wz,wx-dx*wingBack-dz*wingSpan,.095,wz-dz*wingBack+dx*wingSpan);
            auxiliary.segment(wx,.095,wz,wx-dx*wingBack+dz*wingSpan,.095,wz-dz*wingBack-dx*wingSpan);
          }
        }
      }else{
        const radius=Math.max(plan.width,.15);
        // Exact 96-vertex (or 100-vertex when outside) contract for requested-target.
        writeRing(target,p.x,p.z,radius,48,.09);
        if(plan.outside){
          target.segment(p.x-.35,.1,p.z-.35,p.x+.35,.1,p.z+.35);
          target.segment(p.x-.35,.1,p.z+.35,p.x+.35,.1,p.z-.35);
        }

        // Dual-contrast point / enemyUnit target disc + dark contrast rim.
        corridorGroup.visible=false;
        discGroup.visible=true;
        discGroup.position.set(p.x,.084,p.z);
        targetDiscFill.material=fillMat;
        targetDiscFill.scale.set(radius,1,radius);
        targetDiscRim.material=railMat;
        targetDiscRim.position.set(0,-.001,0);
        targetDiscRim.scale.set(radius,1,radius);

        if(plan.kind==='enemyUnit'){
          const lockR=Math.max(radius,.32)*1.32;
          const arm=Math.max(.18,lockR*.42);
          for(let ix=0;ix<SIDES.length;ix++){
            const sx=SIDES[ix]!;
            for(let iz=0;iz<SIDES.length;iz++){
              const sz=SIDES[iz]!;
              const cx=p.x+sx*lockR,cz=p.z+sz*lockR;
              auxiliary.segment(cx,.095,cz,cx-sx*arm,.095,cz);
              auxiliary.segment(cx,.095,cz,cx,.095,cz-sz*arm);
            }
          }
        }else if(plan.delay>0){
          const innerR=Math.max(.25,radius*.54);
          writeRing(auxiliary,p.x,p.z,innerR,24,.095);
          const reticleInner=.1,reticleOuter=Math.min(.42,innerR*.72);
          auxiliary.segment(p.x-reticleOuter,.095,p.z,p.x-reticleInner,.095,p.z);
          auxiliary.segment(p.x+reticleInner,.095,p.z,p.x+reticleOuter,.095,p.z);
          auxiliary.segment(p.x,.095,p.z-reticleOuter,p.x,.095,p.z-reticleInner);
          auxiliary.segment(p.x,.095,p.z+reticleInner,p.x,.095,p.z+reticleOuter);
          const spokeOuter=Math.max(innerR+.14,radius*.86);
          auxiliary.segment(p.x+spokeOuter,.095,p.z,p.x+innerR,.095,p.z);
          auxiliary.segment(p.x-spokeOuter,.095,p.z,p.x-innerR,.095,p.z);
          auxiliary.segment(p.x,.095,p.z+spokeOuter,p.x,.095,p.z+innerR);
          auxiliary.segment(p.x,.095,p.z-spokeOuter,p.x,.095,p.z-innerR);
        }else{
          const reticleInner=.1,reticleOuter=Math.min(.36,radius*.35);
          auxiliary.segment(p.x-reticleOuter,.095,p.z,p.x-reticleInner,.095,p.z);
          auxiliary.segment(p.x+reticleInner,.095,p.z,p.x+reticleOuter,.095,p.z);
          auxiliary.segment(p.x,.095,p.z-reticleOuter,p.x,.095,p.z-reticleInner);
          auxiliary.segment(p.x,.095,p.z+reticleInner,p.x,.095,p.z+reticleOuter);
        }
      }

      target.line.material=blockedMat??(plan.outside?danger:material);
      target.commit();
      auxiliary.line.material=blockedMat??(plan.outside?danger:auxMaterial);
      auxiliary.commit();
      auxiliary.line.visible=auxiliary.vertexCount>0;
    },
    inspect(){
      return {
        visible:root.parent===scene&&root.visible,
        lines:root.children.map(object=>{
          const line=object as THREE.LineSegments;
          return {name:line.name,visible:line.visible,vertices:line.geometry.drawRange.count};
        }),
      };
    },
    dispose(){
      if(disposed)return;
      disposed=true;
      scene.remove(root);
      scene.remove(backdrop);
      range.line.geometry.dispose();
      target.line.geometry.dispose();
      auxiliary.line.geometry.dispose();
      for(let i=0;i<ownedGeometries.length;i++)ownedGeometries[i]!.dispose();
      for(let i=0;i<ownedMaterials.length;i++)ownedMaterials[i]!.dispose();
    },
  };
}
