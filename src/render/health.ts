import * as THREE from 'three';
import type {AbilityDefinition,AbilitySlot,ContentCatalog} from '../content/types.js';
import type {HeroSnapshot,Snapshot} from '../sim/types.js';

interface BarEntry {
  entityId:number;
  priorityRank:number;
  halfWidthWorld:number;
  stackThicknessWorld:number;
  group:THREE.Group;
  bezel:THREE.Mesh|null;
  frame:THREE.Mesh|null;
  back:THREE.Mesh;
  ghostFill:THREE.Mesh|null;
  fill:THREE.Mesh;
  shieldFill:THREE.Mesh|null;
  ticks:THREE.Group|null;
  manaBack:THREE.Mesh|null;
  manaFill:THREE.Mesh|null;
  windupBack:THREE.Mesh|null;
  windupFill:THREE.Mesh|null;
  anchor:THREE.Object3D;
  height:number;
  target:THREE.Group;
  castSlot:AbilitySlot|null;
  castId:number;
  castStartTick:number;
  lastRatio:number;
  ghostRatio:number;
  ghostHoldUntil:number;
  lastTimeSeconds:number;
}

const TARGET_SIDES=[-1,1] as const;
const MAX_HERO_HP_TICKS=12;
const HERO_HP_TICK_STEP=250;
const STRUCTURE_HP_TICK_STEP=500;
const GHOST_HOLD_SECONDS=.16;
const GHOST_DECAY_RATE=8.5;
const MAX_DEOVERLAP_WORLD_LIFT=1.85;
const DEOVERLAP_VERTICAL_PAD_NDC=.011;
const DEOVERLAP_HORIZONTAL_FACTOR=.94;

function findHero(heroes:readonly HeroSnapshot[],id:number|undefined):HeroSnapshot|undefined{
  if(id===undefined)return undefined;
  for(let i=0;i<heroes.length;i++){
    const hero=heroes[i]!;
    if(hero.id===id)return hero;
  }
  return undefined;
}

function resolveHeroAbility(hero:HeroSnapshot,slot:AbilitySlot,catalog?:ContentCatalog):AbilityDefinition|undefined{
  if(!catalog)return undefined;
  const def=catalog.heroes[hero.definitionId];
  return def?catalog.abilities[def.abilities[slot]]:undefined;
}

function initialAbilityCooldownTicks(hero:HeroSnapshot,ability:AbilityDefinition,catalog:ContentCatalog):number{
  let cooldownRate=0;
  for(let i=0;i<hero.items.length;i++){
    const item=catalog.items[hero.items[i]!];
    if(item)cooldownRate+=item.cooldownRate;
  }
  return Math.max(1,Math.ceil((ability.cooldown/(1+cooldownRate))*catalog.rules.tickRate));
}

function computeCastWindupProgress(hero:HeroSnapshot,slot:AbilitySlot,snapshot:Snapshot,bar:BarEntry,catalog?:ContentCatalog):number{
  const ability=resolveHeroAbility(hero,slot,catalog);
  const totalTicks=ability&&catalog
    ?Math.max(1,Math.ceil(ability.castTime*catalog.rules.tickRate))
    :(slot==='R'?8:5);

  // Track explicit castStarted events so back-to-back casts of the same slot update castId/castStartTick.
  for(let i=0;i<snapshot.events.length;i++){
    const ev=snapshot.events[i]!;
    if(ev.type==='castStarted'&&ev.action!=='basicAttack'&&ev.heroId===hero.id&&ev.slot===slot&&ev.castId!==bar.castId){
      bar.castId=ev.castId;
      bar.castSlot=slot;
      bar.castStartTick=ev.tick;
    }
  }

  // Authoritative progress from remaining slot cooldown: simulation decrements cooldowns[slot] and
  // cast.remainingTicks in lockstep on every tick, so initialCooldown - cooldowns[slot] yields exact
  // elapsed windup ticks even when restoring a saved match mid-cast or skipping intermediate frames.
  if(ability&&catalog){
    const currentCd=hero.cooldowns[slot];
    if(currentCd>0){
      const initialCd=initialAbilityCooldownTicks(hero,ability,catalog);
      if(currentCd<=initialCd){
        bar.castSlot=slot;
        const elapsed=initialCd-currentCd;
        return THREE.MathUtils.clamp(elapsed/totalTicks,.08,1);
      }
    }
  }

  // Fallback for synthetic test snapshots where cooldowns[slot] is left at 0.
  if(bar.castSlot!==slot||snapshot.tick<bar.castStartTick){
    bar.castSlot=slot;
    bar.castStartTick=snapshot.tick;
  }
  const elapsed=Math.max(1,snapshot.tick-bar.castStartTick+1);
  return THREE.MathUtils.clamp(elapsed/totalTicks,.08,1);
}

/** Geometry-only HUD markers in the real Three scene; no alternate renderer. */
export function createHealthBars(scene:THREE.Scene,catalog?:ContentCatalog){
  const geometry=new THREE.PlaneGeometry(1,1);
  const background=new THREE.MeshBasicMaterial({color:0x172026,depthTest:false,depthWrite:false,toneMapped:false});
  const subBackground=new THREE.MeshBasicMaterial({color:0x10181d,depthTest:false,depthWrite:false,toneMapped:false});
  const playerFrameMaterial=new THREE.MeshBasicMaterial({color:0xf0cf7b,depthTest:false,depthWrite:false,toneMapped:false});
  const allyBezelMaterial=new THREE.MeshBasicMaterial({color:0x0c2420,depthTest:false,depthWrite:false,toneMapped:false});
  const enemyBezelMaterial=new THREE.MeshBasicMaterial({color:0x140a0e,depthTest:false,depthWrite:false,toneMapped:false});
  const playerFillMaterial=new THREE.MeshBasicMaterial({color:0x3ecf8e,depthTest:false,depthWrite:false,toneMapped:false});
  const allyHeroFillMaterial=new THREE.MeshBasicMaterial({color:0x4ec4eb,depthTest:false,depthWrite:false,toneMapped:false});
  const allyUnitFillMaterial=new THREE.MeshBasicMaterial({color:0x86ccb0,depthTest:false,depthWrite:false,toneMapped:false});
  const enemyHeroFillMaterial=new THREE.MeshBasicMaterial({color:0xe84d5b,depthTest:false,depthWrite:false,toneMapped:false});
  const enemyUnitFillMaterial=new THREE.MeshBasicMaterial({color:0xde826c,depthTest:false,depthWrite:false,toneMapped:false});
  const allyGhostMaterial=new THREE.MeshBasicMaterial({color:0xffdfb8,depthTest:false,depthWrite:false,toneMapped:false});
  const enemyGhostMaterial=new THREE.MeshBasicMaterial({color:0xffb899,depthTest:false,depthWrite:false,toneMapped:false});
  const shieldMaterial=new THREE.MeshBasicMaterial({color:0x6ce7ff,depthTest:false,depthWrite:false,toneMapped:false});
  const manaMaterial=new THREE.MeshBasicMaterial({color:0x4eb5ea,depthTest:false,depthWrite:false,toneMapped:false});
  const allyWindupMaterial=new THREE.MeshBasicMaterial({color:0xffe57f,depthTest:false,depthWrite:false,toneMapped:false});
  const enemyWindupMaterial=new THREE.MeshBasicMaterial({color:0xff9e4a,depthTest:false,depthWrite:false,toneMapped:false});
  const tickMaterial=new THREE.MeshBasicMaterial({color:0x0b1317,transparent:true,opacity:.72,depthTest:false,depthWrite:false,toneMapped:false});
  const targetMaterial=new THREE.MeshBasicMaterial({color:0xffe4a3,depthTest:false,depthWrite:false,toneMapped:false});
  const globalOpaqueMaterial=new THREE.MeshBasicMaterial({color:0xffffff,transparent:true,opacity:1,depthTest:false,depthWrite:false,toneMapped:false});
  const HEALTH_PROXY_LAYER=31;
  const GLOBAL_OPAQUE_CAP=512;
  const GLOBAL_TICK_CAP=256;
  const globalOpaqueBars=new THREE.InstancedMesh(geometry,globalOpaqueMaterial,GLOBAL_OPAQUE_CAP);
  globalOpaqueBars.name='health-bars-global-instanced';
  globalOpaqueBars.count=0;
  globalOpaqueBars.visible=false;
  globalOpaqueBars.frustumCulled=false;
  globalOpaqueBars.renderOrder=40;
  globalOpaqueBars.raycast=()=>{};
  const globalTickBars=new THREE.InstancedMesh(geometry,tickMaterial,GLOBAL_TICK_CAP);
  globalTickBars.name='health-ticks-global-instanced';
  globalTickBars.count=0;
  globalTickBars.visible=false;
  globalTickBars.frustumCulled=false;
  globalTickBars.renderOrder=41;
  globalTickBars.raycast=()=>{};
  scene.add(globalOpaqueBars);
  scene.add(globalTickBars);

  const allMaterials=[
    background,subBackground,playerFrameMaterial,allyBezelMaterial,enemyBezelMaterial,
    playerFillMaterial,allyHeroFillMaterial,allyUnitFillMaterial,enemyHeroFillMaterial,enemyUnitFillMaterial,
    allyGhostMaterial,enemyGhostMaterial,shieldMaterial,manaMaterial,
    allyWindupMaterial,enemyWindupMaterial,tickMaterial,targetMaterial,globalOpaqueMaterial,
  ];
  const bars=new Map<number,BarEntry>();
  const seen=new Set<number>();
  const barWorldMatrix=new THREE.Matrix4();
  const partLocalMatrix=new THREE.Matrix4();
  const instFinalMatrix=new THREE.Matrix4();
  const drawSortOrder:BarEntry[]=[];

  // Zero-GC screen-space vertical de-overlapping scratch buffers.
  const activeOrder:BarEntry[]=[];
  let projCap=64;
  let projNdcX=new Float64Array(projCap);
  let projNdcY=new Float64Array(projCap);
  let projBaseNdcY=new Float64Array(projCap);
  let projHalfW=new Float64Array(projCap);
  let projHalfH=new Float64Array(projCap);
  let projNdcPerWorldY=new Float64Array(projCap);
  let projClipW=new Float64Array(projCap);
  let projSorted=new Int32Array(projCap);

  function ensureProjectionCapacity(required:number){
    if(required<=projCap)return;
    while(projCap<required)projCap*=2;
    projNdcX=new Float64Array(projCap);
    projNdcY=new Float64Array(projCap);
    projBaseNdcY=new Float64Array(projCap);
    projHalfW=new Float64Array(projCap);
    projHalfH=new Float64Array(projCap);
    projNdcPerWorldY=new Float64Array(projCap);
    projClipW=new Float64Array(projCap);
    projSorted=new Int32Array(projCap);
  }

  function precedes(aIdx:number,bIdx:number):boolean{
    const a=activeOrder[aIdx]!,b=activeOrder[bIdx]!;
    if(a.priorityRank!==b.priorityRank)return a.priorityRank>b.priorityRank;
    const dw=projClipW[aIdx]!-projClipW[bIdx]!;
    if(Math.abs(dw)>1e-4)return dw<0;
    return a.entityId<b.entityId;
  }

  function sync(snapshot:Snapshot,root:THREE.Object3D,playerId?:number){
    seen.clear();
    const player=findHero(snapshot.heroes,playerId);
    const playerTeam=player?.team??0;
    const active=!!player?.alive&&snapshot.status==='running';
    const selected=active?player.targetId:null;
    const tickRate=catalog?.rules.tickRate??30;
    const now=Number.isFinite(snapshot.timeSeconds)&&snapshot.timeSeconds>0?snapshot.timeSeconds:snapshot.tick/tickRate;

    for(let i=0;i<snapshot.entities.length;i++){
      const entity=snapshot.entities[i]!;
      if(!entity.alive)continue;
      const isHero=entity.kind==='hero';
      const isStructure=entity.kind==='structure';
      const hasGhost=isHero||isStructure;
      const anchor=root.getObjectByName(`${isHero?'hero':'entity'}-${entity.id}`);
      if(!anchor)continue;
      seen.add(entity.id);
      let bar=bars.get(entity.id);
      const isPlayer=entity.id===playerId;
      const priorityRank=isPlayer?3:isHero?2:isStructure?1:0;
      const width=isHero?2.12:entity.kind==='minion'?.9:1.78;
      const inner=isHero?2.03:width-.07;
      const thickness=isHero?.25:entity.kind==='minion'?.105:.18;
      const fillHeight=thickness-.055;
      const order=isPlayer?48:isHero?40:entity.kind==='minion'?18:24;
      const rawVisualHeight=anchor.userData['visualHeight'];
      const height=typeof rawVisualHeight==='number'
        ?(isStructure&&entity.structureKind==='barracks'
          ?Math.max(rawVisualHeight,4.85)
          :isStructure&&entity.structureKind==='base'
            ?Math.max(rawVisualHeight,7.15)
            :rawVisualHeight)+.35
        :isHero?2.5:entity.radius*(entity.kind==='minion'?.75:entity.structureKind==='barracks'?.5:1)+.5;
      const ratio=THREE.MathUtils.clamp(entity.hp/Math.max(entity.maxHp,1),0,1);

      if(!bar){
        const group=new THREE.Group();group.name=`health-${entity.id}`;
        const back=new THREE.Mesh(geometry,background);back.name='health-background';back.layers.set(HEALTH_PROXY_LAYER);
        const fill=new THREE.Mesh(geometry,isPlayer?playerFillMaterial:isHero?(entity.team===playerTeam?allyHeroFillMaterial:enemyHeroFillMaterial):(entity.team===playerTeam?allyUnitFillMaterial:enemyUnitFillMaterial));
        fill.name='health-fill';fill.layers.set(HEALTH_PROXY_LAYER);
        const target=new THREE.Group();target.name='current-attack-target';
        for(let s=0;s<TARGET_SIDES.length;s++){
          const mark=new THREE.Mesh(geometry,targetMaterial);
          mark.layers.set(HEALTH_PROXY_LAYER);
          mark.userData['side']=TARGET_SIDES[s]!;
          target.add(mark);
        }

        let bezel:THREE.Mesh|null=null;
        let frame:THREE.Mesh|null=null;
        let ghostFill:THREE.Mesh|null=null;
        let shieldFill:THREE.Mesh|null=null;
        let ticks:THREE.Group|null=null;
        let manaBack:THREE.Mesh|null=null;
        let manaFill:THREE.Mesh|null=null;
        let windupBack:THREE.Mesh|null=null;
        let windupFill:THREE.Mesh|null=null;

        if(hasGhost){
          ghostFill=new THREE.Mesh(geometry,entity.team===0?allyGhostMaterial:enemyGhostMaterial);
          ghostFill.name='health-ghost-fill';
          ghostFill.layers.set(HEALTH_PROXY_LAYER);
          ghostFill.visible=false;

          bezel=new THREE.Mesh(geometry,entity.team===0?allyBezelMaterial:enemyBezelMaterial);
          bezel.name='health-bezel';
          bezel.layers.set(HEALTH_PROXY_LAYER);
          bezel.visible=true;

          ticks=new THREE.Group();
          ticks.name='health-ticks';
          for(let t=0;t<MAX_HERO_HP_TICKS;t++){
            const divider=new THREE.Object3D();
            divider.name=`health-tick-${t+1}`;
            divider.visible=false;
            ticks.add(divider);
          }
        }

        if(isHero){
          frame=new THREE.Mesh(geometry,playerFrameMaterial);
          frame.name='health-frame';
          frame.layers.set(HEALTH_PROXY_LAYER);
          frame.visible=false;

          shieldFill=new THREE.Mesh(geometry,shieldMaterial);
          shieldFill.name='shield-fill';
          shieldFill.layers.set(HEALTH_PROXY_LAYER);
          shieldFill.visible=false;

          manaBack=new THREE.Mesh(geometry,subBackground);
          manaBack.name='mana-background';
          manaBack.layers.set(HEALTH_PROXY_LAYER);
          manaBack.visible=false;
          manaFill=new THREE.Mesh(geometry,manaMaterial);
          manaFill.name='mana-fill';
          manaFill.layers.set(HEALTH_PROXY_LAYER);
          manaFill.visible=false;

          windupBack=new THREE.Mesh(geometry,subBackground);
          windupBack.name='cast-windup-background';
          windupBack.layers.set(HEALTH_PROXY_LAYER);
          windupBack.visible=false;
          windupFill=new THREE.Mesh(geometry,entity.team===0?allyWindupMaterial:enemyWindupMaterial);
          windupFill.name='cast-windup-fill';
          windupFill.layers.set(HEALTH_PROXY_LAYER);
          windupFill.visible=false;

          group.add(bezel!,frame,back,ghostFill!,fill,shieldFill,ticks!,manaBack,manaFill,windupBack,windupFill,target);
        }else if(ghostFill&&bezel&&ticks){
          group.add(bezel,back,ghostFill,fill,ticks,target);
        }else{
          group.add(back,fill,target);
        }

        scene.add(group);
        bar={
          entityId:entity.id,
          priorityRank,
          halfWidthWorld:(isHero?2.24:isStructure?width+.11:width)*.5,
          stackThicknessWorld:isStructure?thickness+.075:thickness,
          group,bezel,frame,back,ghostFill,fill,shieldFill,ticks,manaBack,manaFill,windupBack,windupFill,
          anchor,height,target,castSlot:null,castId:-1,castStartTick:snapshot.tick,
          lastRatio:ratio,ghostRatio:ratio,ghostHoldUntil:now,lastTimeSeconds:now,
        };
        bars.set(entity.id,bar);
      }

      bar.entityId=entity.id;
      bar.priorityRank=priorityRank;
      bar.halfWidthWorld=(isHero?2.24:isStructure?width+.11:width)*.5;
      bar.stackThicknessWorld=isStructure?thickness+.075:thickness;
      bar.anchor=anchor;
      bar.height=height;
      bar.fill.material=isPlayer?playerFillMaterial:isHero?(entity.team===playerTeam?allyHeroFillMaterial:enemyHeroFillMaterial):(entity.team===playerTeam?allyUnitFillMaterial:enemyUnitFillMaterial);
      bar.target.visible=active&&entity.id===selected&&entity.team!==player!.team&&!entity.invulnerable;
      for(let c=0;c<bar.target.children.length;c++){
        const child=bar.target.children[c]!;
        child.position.set(child.userData['side']*(width/2+.11),0,.025);
        child.scale.set(.072,thickness+.12,1);
        child.renderOrder=order+4;
      }

      bar.back.scale.set(width,thickness,1);
      bar.back.renderOrder=order;
      bar.fill.renderOrder=order+2;
      bar.group.userData['priority']=isPlayer?'player':entity.kind;

      bar.fill.scale.set(inner*ratio,fillHeight,1);
      bar.fill.position.set(-inner/2+inner/2*ratio,0,.01);

      if(bar.ghostFill){
        const dt=now>bar.lastTimeSeconds?now-bar.lastTimeSeconds:0;
        bar.lastTimeSeconds=now;
        if(ratio>=bar.ghostRatio||ratio>bar.lastRatio+.015){
          bar.ghostRatio=ratio;
          bar.ghostHoldUntil=now;
        }else if(ratio<bar.lastRatio-1e-5){
          if(bar.lastRatio>bar.ghostRatio)bar.ghostRatio=bar.lastRatio;
          bar.ghostHoldUntil=now+GHOST_HOLD_SECONDS;
        }
        if(bar.ghostRatio>ratio&&now>bar.ghostHoldUntil&&dt>0){
          const decayStart=bar.ghostHoldUntil>now-dt?bar.ghostHoldUntil:now-dt;
          const decayDt=now-decayStart;
          if(decayDt>0){
            bar.ghostRatio=ratio+(bar.ghostRatio-ratio)*Math.exp(-decayDt*GHOST_DECAY_RATE);
            if(bar.ghostRatio-ratio<.002)bar.ghostRatio=ratio;
          }
        }
        bar.lastRatio=ratio;

        bar.ghostFill.material=isPlayer||entity.team===0?allyGhostMaterial:enemyGhostMaterial;
        if(bar.ghostRatio>ratio+.001){
          bar.ghostFill.visible=true;
          bar.ghostFill.scale.set(inner*bar.ghostRatio,fillHeight,1);
          bar.ghostFill.position.set(-inner/2+inner/2*bar.ghostRatio,0,.006);
          bar.ghostFill.renderOrder=order+1;
        }else{
          bar.ghostFill.visible=false;
        }
      }

      if(bar.ticks){
        const maxHp=Math.max(entity.maxHp,1);
        const step=isHero?HERO_HP_TICK_STEP:STRUCTURE_HP_TICK_STEP;
        const activeTicks=Math.min(MAX_HERO_HP_TICKS,Math.max(0,Math.floor((maxHp-1)/step)));
        for(let t=0;t<MAX_HERO_HP_TICKS;t++){
          const divider=bar.ticks.children[t]!;
          if(t<activeTicks){
            const k=t+1;
            const frac=(step*k)/maxHp;
            const isMajor=k%4===0;
            const tickH=isMajor?fillHeight:fillHeight*.62;
            const tickY=isMajor?0:(fillHeight-tickH)*.5;
            const tickW=isMajor?.026:.018;
            const tickX=-inner/2+inner*frac;
            divider.visible=true;
            divider.scale.set(tickW,tickH,1);
            divider.position.set(tickX,tickY,.02);
            divider.renderOrder=order+4;
          }else{
            divider.visible=false;
          }
        }
      }

      if(isStructure&&bar.bezel){
        bar.bezel.visible=true;
        bar.bezel.material=entity.team===0?allyBezelMaterial:enemyBezelMaterial;
        bar.bezel.scale.set(width+.11,thickness+.075,1);
        bar.bezel.position.set(0,0,-.008);
        bar.bezel.renderOrder=order-2;
      }

      if(isHero){
        const hero=findHero(snapshot.heroes,entity.id);
        const showMana=Boolean(isPlayer&&hero&&hero.maxMana>0);
        const activeSlot=hero?.castSlot??null;
        const showWindup=Boolean(activeSlot!==null&&hero);
        const manaY=-(thickness/2+.046);
        const windupY=thickness/2+.052;
        const stackTop=showWindup?windupY+.045:thickness/2;
        const stackBottom=showMana?manaY-.041:-thickness/2;
        const stackHeight=stackTop-stackBottom;
        const stackCenterY=(stackTop+stackBottom)*.5;
        bar.stackThicknessWorld=stackHeight+.09;

        if(bar.bezel){
          bar.bezel.visible=true;
          bar.bezel.material=entity.team===0?allyBezelMaterial:enemyBezelMaterial;
          bar.bezel.scale.set(2.24,stackHeight+.09,1);
          bar.bezel.position.set(0,stackCenterY,-.008);
          bar.bezel.renderOrder=order-2;
        }
        if(bar.frame){
          bar.frame.visible=isPlayer;
          bar.frame.scale.set(2.19,stackHeight+.055,1);
          bar.frame.position.set(0,stackCenterY,-.005);
          bar.frame.renderOrder=order-1;
        }
        if(bar.shieldFill){
          const shieldAmount=hero?.shield??0;
          if(shieldAmount>0){
            const shieldRatio=THREE.MathUtils.clamp(shieldAmount/Math.max(entity.maxHp,1),0,1);
            const shieldSpan=Math.max(.02,inner*shieldRatio);
            const hpEnd=-inner/2+inner*ratio;
            const start=Math.min(hpEnd,inner/2-shieldSpan);
            bar.shieldFill.visible=true;
            bar.shieldFill.scale.set(shieldSpan,fillHeight,1);
            bar.shieldFill.position.set(start+shieldSpan/2,0,.016);
            bar.shieldFill.renderOrder=order+3;
          }else{
            bar.shieldFill.visible=false;
          }
        }
        if(bar.manaBack&&bar.manaFill){
          if(showMana&&hero){
            const manaRatio=THREE.MathUtils.clamp(hero.mana/Math.max(hero.maxMana,1),0,1);
            bar.manaBack.visible=true;
            bar.manaBack.scale.set(width,.082,1);
            bar.manaBack.position.set(0,manaY,0);
            bar.manaBack.renderOrder=order;
            bar.manaFill.visible=true;
            bar.manaFill.scale.set(inner*manaRatio,.060,1);
            bar.manaFill.position.set(-inner/2+inner/2*manaRatio,manaY,.01);
            bar.manaFill.renderOrder=order+2;
          }else{
            bar.manaBack.visible=false;
            bar.manaFill.visible=false;
          }
        }
        if(bar.windupBack&&bar.windupFill){
          if(activeSlot!==null&&hero){
            const progress=computeCastWindupProgress(hero,activeSlot,snapshot,bar,catalog);
            bar.windupBack.visible=true;
            bar.windupBack.scale.set(width,.090,1);
            bar.windupBack.position.set(0,windupY,0);
            bar.windupBack.renderOrder=order;
            bar.windupFill.visible=true;
            bar.windupFill.material=isPlayer||entity.team===0?allyWindupMaterial:enemyWindupMaterial;
            bar.windupFill.scale.set(inner*progress,.066,1);
            bar.windupFill.position.set(-inner/2+inner/2*progress,windupY,.012);
            bar.windupFill.renderOrder=order+3;
          }else{
            bar.castSlot=null;
            bar.castId=-1;
            bar.windupBack.visible=false;
            bar.windupFill.visible=false;
          }
        }
      }
    }

    for(const [id,bar] of bars){
      if(!seen.has(id)){
        scene.remove(bar.group);
        bars.delete(id);
      }
    }
  }

  function packGlobalInstancedBars(){
    drawSortOrder.length=0;
    for(let i=0;i<activeOrder.length;i++)drawSortOrder.push(activeOrder[i]!);
    drawSortOrder.sort((a,b)=>(a.priorityRank-b.priorityRank)||(a.entityId-b.entityId));

    let opaqueIdx=0;
    let tickIdx=0;
    const emitMesh=(mesh:THREE.Mesh|null)=>{
      if(!mesh||!mesh.visible||opaqueIdx>=GLOBAL_OPAQUE_CAP)return;
      partLocalMatrix.makeScale(mesh.scale.x,mesh.scale.y,mesh.scale.z);
      partLocalMatrix.setPosition(mesh.position.x,mesh.position.y,mesh.position.z);
      instFinalMatrix.multiplyMatrices(barWorldMatrix,partLocalMatrix);
      globalOpaqueBars.setMatrixAt(opaqueIdx,instFinalMatrix);
      globalOpaqueBars.setColorAt(opaqueIdx,(mesh.material as THREE.MeshBasicMaterial).color);
      opaqueIdx++;
    };

    for(let i=0;i<drawSortOrder.length;i++){
      const bar=drawSortOrder[i]!;
      barWorldMatrix.makeRotationFromQuaternion(bar.group.quaternion);
      barWorldMatrix.setPosition(bar.group.position.x,bar.group.position.y,bar.group.position.z);
      emitMesh(bar.bezel);
      emitMesh(bar.frame);
      emitMesh(bar.back);
      emitMesh(bar.ghostFill);
      emitMesh(bar.fill);
      emitMesh(bar.shieldFill);
      emitMesh(bar.manaBack);
      emitMesh(bar.manaFill);
      emitMesh(bar.windupBack);
      emitMesh(bar.windupFill);
      if(bar.target.visible){
        for(let t=0;t<bar.target.children.length;t++){
          emitMesh(bar.target.children[t] as THREE.Mesh);
        }
      }
      if(bar.ticks){
        for(let t=0;t<bar.ticks.children.length;t++){
          const divider=bar.ticks.children[t]!;
          if(!divider.visible||tickIdx>=GLOBAL_TICK_CAP)continue;
          partLocalMatrix.makeScale(divider.scale.x,divider.scale.y,divider.scale.z);
          partLocalMatrix.setPosition(divider.position.x,divider.position.y,divider.position.z);
          instFinalMatrix.multiplyMatrices(barWorldMatrix,partLocalMatrix);
          globalTickBars.setMatrixAt(tickIdx,instFinalMatrix);
          tickIdx++;
        }
      }
    }

    globalOpaqueBars.count=opaqueIdx;
    globalOpaqueBars.visible=opaqueIdx>0;
    if(opaqueIdx>0){
      globalOpaqueBars.instanceMatrix.needsUpdate=true;
      if(globalOpaqueBars.instanceColor)globalOpaqueBars.instanceColor.needsUpdate=true;
    }
    globalTickBars.count=tickIdx;
    globalTickBars.visible=tickIdx>0;
    if(tickIdx>0){
      globalTickBars.instanceMatrix.needsUpdate=true;
    }
  }

  return {
    sync,
    draw(camera:THREE.Camera){
      activeOrder.length=0;
      for(const bar of bars.values()){
        let visible=true;
        for(let object:THREE.Object3D|null=bar.anchor;object;object=object.parent){
          if(!object.visible){visible=false;break;}
        }
        bar.group.visible=visible;
        bar.anchor.getWorldPosition(bar.group.position);
        bar.group.position.y+=bar.height;
        bar.group.quaternion.copy(camera.quaternion);
        if(visible)activeOrder.push(bar);
      }

      const total=activeOrder.length;
      if(total>=2){
      ensureProjectionCapacity(total);

      const vi=camera.matrixWorldInverse.elements;
      const pr=camera.projectionMatrix.elements;
      const dyClip=pr[1]!*vi[4]!+pr[5]!*vi[5]!+pr[9]!*vi[6]!+pr[13]!*vi[7]!;
      const dwClip=pr[3]!*vi[4]!+pr[7]!*vi[5]!+pr[11]!*vi[6]!+pr[15]!*vi[7]!;
      let validCount=0;

      for(let i=0;i<total;i++){
        const bar=activeOrder[i]!;
        const px=bar.group.position.x,py=bar.group.position.y,pz=bar.group.position.z;
        const cx=vi[0]!*px+vi[4]!*py+vi[8]!*pz+vi[12]!;
        const cy=vi[1]!*px+vi[5]!*py+vi[9]!*pz+vi[13]!;
        const cz=vi[2]!*px+vi[6]!*py+vi[10]!*pz+vi[14]!;
        const cw=vi[3]!*px+vi[7]!*py+vi[11]!*pz+vi[15]!;
        const clipW=pr[3]!*cx+pr[7]!*cy+pr[11]!*cz+pr[15]!*cw;
        if(!(clipW>.25)||!Number.isFinite(clipW))continue;
        const clipX=pr[0]!*cx+pr[4]!*cy+pr[8]!*cz+pr[12]!*cw;
        const clipY=pr[1]!*cx+pr[5]!*cy+pr[9]!*cz+pr[13]!*cw;
        const nx=clipX/clipW,ny=clipY/clipW;
        if(nx<-1.25||nx>1.25||ny<-1.25||ny>1.25)continue;
        const w1=clipW+dwClip;
        const ndcPerY=w1>.25?((clipY+dyClip)/w1)-ny:0;
        if(!(ndcPerY>1e-4))continue;

        projNdcX[i]=nx;
        projNdcY[i]=ny;
        projBaseNdcY[i]=ny;
        projClipW[i]=clipW;
        projNdcPerWorldY[i]=ndcPerY;
        projHalfW[i]=Math.abs(pr[0]!*bar.halfWidthWorld/clipW);
        projHalfH[i]=Math.abs(pr[5]!*(bar.stackThicknessWorld*.5)/clipW);

        // Zero-closure insertion sort by priorityRank desc -> clipW asc -> entityId asc.
        let ins=validCount;
        while(ins>0&&precedes(i,projSorted[ins-1]!)){
          projSorted[ins]=projSorted[ins-1]!;
          ins--;
        }
        projSorted[ins]=i;
        validCount++;
      }

      if(validCount>=2){

      for(let s=1;s<validCount;s++){
        const idx=projSorted[s]!;
        const bar=activeOrder[idx]!;
        if(bar.priorityRank>=3)continue;
        let curY=projBaseNdcY[idx]!;
        const maxY=curY+MAX_DEOVERLAP_WORLD_LIFT*projNdcPerWorldY[idx]!;
        for(let pass=0;pass<2;pass++){
          let bumped=false;
          for(let p=0;p<s;p++){
            const prev=projSorted[p]!;
            const dx=Math.abs(projNdcX[idx]!-projNdcX[prev]!);
            const minX=(projHalfW[idx]!+projHalfW[prev]!)*DEOVERLAP_HORIZONTAL_FACTOR;
            if(dx>=minX)continue;
            const minY=projHalfH[idx]!+projHalfH[prev]!+DEOVERLAP_VERTICAL_PAD_NDC;
            if(Math.abs(curY-projNdcY[prev]!)<minY){
              const candidateY=Math.min(maxY,projNdcY[prev]!+minY);
              if(candidateY>curY+1e-6){
                curY=candidateY;
                bumped=true;
              }
            }
          }
          if(!bumped)break;
        }
        projNdcY[idx]=curY;
        const deltaNdcY=curY-projBaseNdcY[idx]!;
        if(deltaNdcY>1e-6){
          bar.group.position.y+=deltaNdcY/projNdcPerWorldY[idx]!;
        }
      }
      }
      }
      packGlobalInstancedBars();
    },
    dispose(){
      for(const bar of bars.values()){
        scene.remove(bar.group);
      }
      scene.remove(globalOpaqueBars);
      scene.remove(globalTickBars);
      globalOpaqueBars.dispose();
      globalTickBars.dispose();
      bars.clear();
      seen.clear();
      activeOrder.length=0;
      drawSortOrder.length=0;
      geometry.dispose();
      for(const material of allMaterials)material.dispose();
    },
  };
}
