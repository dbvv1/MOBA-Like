import type {EntitySnapshot,HeroSnapshot,PresentationEvent,Snapshot} from '../sim/types.js';

export const CAMERA_TRAUMA_MAX_OFFSET=0.26;
export const CAMERA_TRAUMA_DECAY_PER_SECOND=3.6;

const HEAVY_HIT_DAMAGE_FLOOR=95;
const HEAVY_HIT_RATIO_FLOOR=0.12;
const HERO_KILL_RADIUS=20;
const STRUCTURE_FALL_RADIUS=26;
const TRAUMA_EPSILON=1e-4;

export interface CameraTraumaOffset {
  x:number;
  z:number;
}

export interface CameraTrauma {
  readonly trauma:number;
  sync(snapshot:Snapshot,playerId:number):void;
  sample(seconds:number,outOffset:CameraTraumaOffset,disabled?:boolean):CameraTraumaOffset;
  reset():void;
}

function clamp01(value:number):number{
  return value<=0?0:value>=1?1:value;
}

function findHero(heroes:readonly HeroSnapshot[],id:number):HeroSnapshot|undefined{
  for(let i=0;i<heroes.length;i++){
    const hero=heroes[i]!;
    if(hero.id===id)return hero;
  }
  return undefined;
}

function findEntity(entities:readonly EntitySnapshot[],id:number):EntitySnapshot|undefined{
  for(let i=0;i<entities.length;i++){
    const entity=entities[i]!;
    if(entity.id===id)return entity;
  }
  return undefined;
}

function hasPairedBasicAttackHit(events:readonly PresentationEvent[],tick:number,sourceId:number,targetId:number):boolean{
  for(let i=0;i<events.length;i++){
    const candidate=events[i]!;
    if(candidate.tick===tick&&candidate.type==='basicAttackHit'&&candidate.sourceId===sourceId&&candidate.targetId===targetId){
      return true;
    }
  }
  return false;
}

/**
 * Deterministic zero-allocation Trauma^3 micro-camera impulse driven strictly
 * by authoritative Snapshot presentation events.
 */
export function createCameraTrauma():CameraTrauma{
  let trauma=0;
  let phase=0;
  let lastTick=-1;
  let lastOrdinal=-1;
  let axisX=0.8;
  let axisZ=0.6;

  function reset():void{
    trauma=0;
    phase=0;
    lastTick=-1;
    lastOrdinal=-1;
    axisX=0.8;
    axisZ=0.6;
  }

  function steerAxis(dx:number,dz:number):void{
    const len=Math.hypot(dx,dz);
    if(len>1e-5&&Number.isFinite(len)){
      axisX=dx/len;
      axisZ=dz/len;
    }
  }

  function addImpulse(amount:number,dx:number,dz:number):void{
    if(amount<=0)return;
    steerAxis(dx,dz);
    trauma=clamp01(trauma+amount);
  }

  function sync(snapshot:Snapshot,playerId:number):void{
    if(snapshot.tick<lastTick){
      reset();
    }
    const player=findHero(snapshot.heroes,playerId);
    const px=player?player.position.x:0;
    const pz=player?player.position.z:0;
    const events=snapshot.events;

    for(let i=0;i<events.length;i++){
      const event=events[i]!;
      if(event.tick<lastTick||(event.tick===lastTick&&event.ordinal<=lastOrdinal))continue;
      lastTick=event.tick;
      lastOrdinal=event.ordinal;

      if(event.type==='castResolved'&&event.action!=='basicAttack'){
        if(event.heroId===playerId&&event.slot==='R'){
          const fx=player?player.facing.x:axisX;
          const fz=player?player.facing.z:axisZ;
          addImpulse(0.34,fx,fz);
        }
        continue;
      }

      if(event.type==='heroDamaged'||event.type==='basicAttackHit'){
        if(event.sourceId!==playerId&&event.targetId!==playerId)continue;
        if(event.hpDamage<=0)continue;
        if(
          event.type==='heroDamaged'&&
          event.abilityId===null&&
          hasPairedBasicAttackHit(events,event.tick,event.sourceId,event.targetId)
        ){
          continue;
        }
        const targetHero=findHero(snapshot.heroes,event.targetId);
        const targetEntity=targetHero?undefined:findEntity(snapshot.entities,event.targetId);
        if(!targetHero&&targetEntity?.kind!=='hero')continue;

        const maxHp=Math.max(1,targetHero?targetHero.maxHp:targetEntity!.maxHp);
        const damageRatio=event.hpDamage/maxHp;
        if(damageRatio<HEAVY_HIT_RATIO_FLOOR&&event.hpDamage<HEAVY_HIT_DAMAGE_FLOOR)continue;

        const effectiveRatio=Math.max(damageRatio,event.hpDamage/750);
        const t=clamp01((effectiveRatio-HEAVY_HIT_RATIO_FLOOR)/0.28);
        const delta=0.28+t*(0.46-0.28);

        let tx=px;
        let tz=pz;
        if(event.type==='basicAttackHit'){
          tx=event.position.x;
          tz=event.position.z;
        }else if(targetHero){
          tx=targetHero.position.x;
          tz=targetHero.position.z;
        }else if(targetEntity){
          tx=targetEntity.position.x;
          tz=targetEntity.position.z;
        }
        const otherId=event.targetId===playerId?event.sourceId:event.targetId;
        const other=findEntity(snapshot.entities,otherId);
        const dx=other?other.position.x-px:tx-px;
        const dz=other?other.position.z-pz:tz-pz;
        addImpulse(delta,dx,dz);
        continue;
      }

      if(event.type==='goldAwarded'){
        const dx=event.position.x-px;
        const dz=event.position.z-pz;
        const dist=player?Math.hypot(dx,dz):Infinity;
        if(event.reason==='heroKill'){
          if(event.recipientId===playerId||event.targetId===playerId||dist<=HERO_KILL_RADIUS){
            addImpulse(0.56,dx,dz);
          }
        }else if(event.reason==='structureLastHit'){
          if(event.recipientId===playerId||dist<=STRUCTURE_FALL_RADIUS){
            addImpulse(0.62,dx,dz);
          }
        }
      }
    }
  }

  function sample(seconds:number,outOffset:CameraTraumaOffset,disabled=false):CameraTraumaOffset{
    const dt=Number.isFinite(seconds)&&seconds>0?seconds:0;
    if(dt>0&&trauma>0){
      phase+=dt;
      trauma=Math.max(0,trauma-dt*CAMERA_TRAUMA_DECAY_PER_SECOND);
      if(trauma<=TRAUMA_EPSILON){
        trauma=0;
        phase=0;
      }
    }
    if(disabled||trauma<=TRAUMA_EPSILON){
      outOffset.x=0;
      outOffset.z=0;
      return outOffset;
    }
    const amp=trauma*trauma*trauma*CAMERA_TRAUMA_MAX_OFFSET;
    const longitudinal=0.82*Math.cos(phase*37);
    const transverse=0.57*Math.sin(phase*59);
    const ox=(axisX*longitudinal-axisZ*transverse)*amp;
    const oz=(axisZ*longitudinal+axisX*transverse)*amp;
    outOffset.x=ox===0?0:ox;
    outOffset.z=oz===0?0:oz;
    return outOffset;
  }

  return {
    get trauma(){
      return trauma;
    },
    sync,
    sample,
    reset,
  };
}
