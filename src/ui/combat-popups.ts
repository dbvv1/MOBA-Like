import type {EntitySnapshot,Snapshot} from '../sim/types.js';

export type PopupKind='gold'|'heavy'|'dealt'|'shield'|'taken';

export interface ScreenProjection {
  x:number;
  y:number;
  visible:boolean;
}

export type ProjectToScreenFn=(worldX:number,worldY:number,worldZ:number,out:ScreenProjection)=>boolean;

export interface CombatPopupsOptions {
  readonly captureMode?:boolean|undefined;
  readonly forceEnable?:boolean|undefined;
  readonly reducedMotion?:(()=>boolean)|undefined;
}

export interface CombatPopupsController {
  readonly element:HTMLElement;
  readonly activeCount:()=>number;
  readonly sync:(snapshot:Snapshot,playerId:number)=>void;
  readonly draw:(deltaSeconds:number)=>void;
  readonly clear:()=>void;
  readonly dispose:()=>void;
}

interface PopupSlot {
  readonly el:HTMLSpanElement;
  active:boolean;
  kind:PopupKind;
  worldX:number;
  worldY:number;
  worldZ:number;
  jitterX:number;
  age:number;
  duration:number;
  riseWorld:number;
}

const POOL_SIZE=32;

function findEntity(entities:readonly EntitySnapshot[],id:number):EntitySnapshot|undefined{
  for(let i=0;i<entities.length;i++){
    const entity=entities[i]!;
    if(entity.id===id)return entity;
  }
  return undefined;
}

function defaultReducedMotion():boolean{
  return typeof window!=='undefined'&&typeof window.matchMedia==='function'
    &&window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

export function createCombatPopups(
  mountParent:HTMLElement,
  projectToScreen:ProjectToScreenFn,
  options?:CombatPopupsOptions,
):CombatPopupsController{
  const layer=document.createElement('div');
  layer.className='combat-popups-layer';
  layer.dataset['combatPopups']='true';
  layer.setAttribute('aria-hidden','true');

  const slots:PopupSlot[]=[];
  for(let i=0;i<POOL_SIZE;i++){
    const el=document.createElement('span');
    el.className='combat-popup';
    el.hidden=true;
    layer.append(el);
    slots.push({
      el,
      active:false,
      kind:'dealt',
      worldX:0,
      worldY:0,
      worldZ:0,
      jitterX:0,
      age:0,
      duration:.75,
      riseWorld:.9,
    });
  }
  mountParent.append(layer);

  const checkReducedMotion=options?.reducedMotion??defaultReducedMotion;
  const scratchScreen:ScreenProjection={x:0,y:0,visible:false};
  let liveCount=0;
  let ringCursor=0;
  let spawnSeq=0;
  let lastTick=-1;
  let lastOrdinal=-1;

  function isSuppressed():boolean{
    if(options?.forceEnable)return false;
    if(options?.captureMode)return true;
    return checkReducedMotion();
  }

  function clear(){
    for(let i=0;i<POOL_SIZE;i++){
      const slot=slots[i]!;
      if(slot.active){
        slot.active=false;
        slot.el.hidden=true;
      }
    }
    liveCount=0;
    lastTick=-1;
    lastOrdinal=-1;
  }

  function spawn(
    kind:PopupKind,
    text:string,
    worldX:number,
    worldY:number,
    worldZ:number,
    duration:number,
    riseWorld:number,
  ){
    if(!Number.isFinite(worldX)||!Number.isFinite(worldZ))return;
    let chosen:PopupSlot|null=null;
    for(let probe=0;probe<POOL_SIZE;probe++){
      const idx=(ringCursor+probe)%POOL_SIZE;
      const candidate=slots[idx]!;
      if(!candidate.active){
        chosen=candidate;
        ringCursor=(idx+1)%POOL_SIZE;
        break;
      }
    }
    if(!chosen){
      chosen=slots[ringCursor]!;
      ringCursor=(ringCursor+1)%POOL_SIZE;
    }else{
      liveCount++;
    }

    let nearbyCount=0;
    for(let i=0;i<POOL_SIZE;i++){
      const other=slots[i]!;
      if(!other.active||other===chosen)continue;
      const dx=other.worldX-worldX,dz=other.worldZ-worldZ;
      if(dx*dx+dz*dz<5.5)nearbyCount++;
    }
    const fanLanes=[0,-46,46,-88,88];
    const laneIdx=nearbyCount>0?nearbyCount%fanLanes.length:((spawnSeq*37)%3);
    spawnSeq=(spawnSeq+1)&0x7fffffff;

    chosen.active=true;
    chosen.kind=kind;
    chosen.worldX=worldX;
    chosen.worldY=worldY+.65+Math.floor(nearbyCount/3)*.65;
    chosen.worldZ=worldZ;
    chosen.jitterX=fanLanes[laneIdx]??0;
    chosen.age=0;
    chosen.duration=duration;
    chosen.riseWorld=riseWorld;
    chosen.el.dataset['kind']=kind;
    chosen.el.textContent=text;
    chosen.el.hidden=true;
  }

  function positionSlot(slot:PopupSlot){
    const progress=Math.min(1,Math.max(0,slot.age/Math.max(.05,slot.duration)));
    const eased=1-(1-progress)*(1-progress);
    const ok=projectToScreen(slot.worldX,slot.worldY+slot.riseWorld*eased,slot.worldZ,scratchScreen);
    if(!ok||!scratchScreen.visible){
      slot.el.hidden=true;
      return;
    }
    const popScale=progress<.16
      ?.86+(progress/.16)*((slot.kind==='gold'||slot.kind==='heavy')?0.26:0.14)
      :1+((slot.kind==='gold'||slot.kind==='heavy')?0.12:0)*(1-progress);
    const alpha=progress<.66?1:Math.max(0,1-(progress-.66)/.34);
    slot.el.hidden=false;
    slot.el.style.opacity=alpha.toFixed(3);
    slot.el.style.transform=`translate3d(${(scratchScreen.x+slot.jitterX).toFixed(1)}px,${scratchScreen.y.toFixed(1)}px,0) translate(-50%,-50%) scale(${popScale.toFixed(3)})`;
  }

  function sync(snapshot:Snapshot,playerId:number){
    if(isSuppressed()){
      if(liveCount>0)clear();
      return;
    }
    if(snapshot.tick<lastTick){
      clear();
    }

    for(let i=0;i<snapshot.events.length;i++){
      const event=snapshot.events[i]!;
      if(event.tick<lastTick||(event.tick===lastTick&&event.ordinal<=lastOrdinal))continue;
      lastTick=event.tick;
      lastOrdinal=event.ordinal;

      if(event.type==='goldAwarded'){
        if(event.recipientId!==playerId||event.amount<=0)continue;
        const major=event.amount>=100;
        spawn(
          'gold',
          `+${Math.round(event.amount)}g`,
          event.position.x,
          major?2.35:1.65,
          event.position.z,
          major?1.08:.86,
          major?1.35:1.05,
        );
      }else if(event.type==='basicAttackHit'||event.type==='heroDamaged'){
        if(event.sourceId!==playerId&&event.targetId!==playerId)continue;
        if(event.type==='heroDamaged'&&event.abilityId===null){
          let coveredByAttackHit=false;
          for(let j=0;j<snapshot.events.length;j++){
            const other=snapshot.events[j]!;
            if(other.type==='basicAttackHit'&&other.sourceId===event.sourceId&&other.targetId===event.targetId){
              coveredByAttackHit=true;
              break;
            }
          }
          if(coveredByAttackHit)continue;
        }

        const targetEntity=findEntity(snapshot.entities,event.targetId);
        const pos=event.type==='basicAttackHit'?event.position:targetEntity?.position;
        if(!pos)continue;
        const baseY=targetEntity?.kind==='structure'?3.25:targetEntity?.kind==='hero'?2.15:1.35;

        if(event.hpDamage<=0&&event.shieldAbsorbed>0){
          spawn('shield',`◈ ${Math.max(1,Math.round(event.shieldAbsorbed))}`,pos.x,baseY,pos.z,.78,.95);
        }else if(event.sourceId===playerId&&event.hpDamage>0){
          const isHeavy=(event.type==='heroDamaged'&&event.abilityId!==null)||event.hpDamage>=85;
          const amount=Math.max(1,Math.round(event.hpDamage));
          spawn(
            isHeavy?'heavy':'dealt',
            isHeavy?`${amount}!`:`${amount}`,
            pos.x,
            baseY,
            pos.z,
            isHeavy?.90:.72,
            isHeavy?1.15:.88,
          );
        }else if(event.targetId===playerId&&event.hpDamage>=24){
          spawn('taken',`-${Math.round(event.hpDamage)}`,pos.x,baseY+.12,pos.z,.80,.96);
        }
      }
    }
  }

  function draw(deltaSeconds:number){
    if(liveCount===0)return;
    const dt=Math.min(Math.max(0,deltaSeconds),.1);
    for(let i=0;i<POOL_SIZE;i++){
      const slot=slots[i]!;
      if(!slot.active)continue;
      slot.age+=dt;
      if(slot.age>=slot.duration){
        slot.active=false;
        slot.el.hidden=true;
        liveCount=Math.max(0,liveCount-1);
        continue;
      }
      positionSlot(slot);
    }
  }

  return {
    element:layer,
    activeCount:()=>liveCount,
    sync,
    draw,
    clear,
    dispose(){
      clear();
      layer.remove();
    },
  };
}
