import type {TeamId} from '../content/types.js';
import type {EntitySnapshot,HeroSnapshot,Snapshot} from '../sim/types.js';

export type CombatCalloutKind='first-blood'|'takedown'|'spree'|'shutdown'|'structure';
export type CombatCalloutTone='ally'|'enemy';

export interface CombatCallout {
  readonly id:number;
  readonly kind:CombatCalloutKind;
  readonly tone:CombatCalloutTone;
  readonly headline:string;
  readonly detail:string;
  readonly expiresAt:number;
}

export type Callout=CombatCallout;

export interface CombatFeedView {
  readonly activeBanner:CombatCallout|null;
  readonly recent:readonly CombatCallout[];
}

export const COMBAT_FEED_DURATIONS={
  firstBlood:3.6,
  shutdown:3.4,
  spree:3.4,
  structure:3.2,
  takedown:3.0,
} as const;

export const COMBAT_FEED_MAX_RECENT=3;

export interface CombatFeed {
  sync(snapshot:Snapshot,playerId?:number):void;
  read(timeSeconds:number):CombatFeedView;
  getStreak(heroId:number):number;
  reset():void;
}

const EMPTY_RECENT:readonly CombatCallout[]=Object.freeze([]);
const IDLE_VIEW:CombatFeedView=Object.freeze({activeBanner:null,recent:EMPTY_RECENT});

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

function totalMatchHeroKills(heroes:readonly HeroSnapshot[]):number{
  let sum=0;
  for(let i=0;i<heroes.length;i++){
    sum+=heroes[i]!.kills;
  }
  return sum;
}

function spreeHeadline(streak:number):{headline:string;label:string}{
  if(streak===3)return {headline:'KILLING SPREE',label:'Killing Spree'};
  if(streak===4)return {headline:'DOMINATING',label:'Dominating'};
  return {headline:'UNSTOPPABLE',label:'Unstoppable'};
}

/**
 * Authoritative MOBA combat herald & kill-feed state machine derived strictly
 * from Snapshot presentation events and entity/hero snapshots.
 */
export function createCombatFeed(initialPlayerId?:number):CombatFeed{
  const streaks=new Map<number,number>();
  const active:CombatCallout[]=[];
  let lastTick=-1;
  let lastOrdinal=-1;
  let firstBloodClaimed=false;
  let nextId=1;
  let dirty=false;
  let cachedView:CombatFeedView=IDLE_VIEW;

  function reset():void{
    streaks.clear();
    active.length=0;
    lastTick=-1;
    lastOrdinal=-1;
    firstBloodClaimed=false;
    nextId=1;
    dirty=false;
    cachedView=IDLE_VIEW;
  }

  function pushCallout(
    kind:CombatCalloutKind,
    tone:CombatCalloutTone,
    headline:string,
    detail:string,
    expiresAt:number,
  ):void{
    active.push({
      id:nextId++,
      kind,
      tone,
      headline,
      detail,
      expiresAt,
    });
    dirty=true;
  }

  function sync(snapshot:Snapshot,playerId?:number):void{
    if(snapshot.tick<lastTick){
      reset();
    }
    const resolvedPlayerId=playerId??initialPlayerId??snapshot.heroes[0]?.id;
    const playerHero=resolvedPlayerId!==undefined?findHero(snapshot.heroes,resolvedPlayerId):undefined;
    const playerTeam:TeamId=playerHero?playerHero.team:0;
    const totalKills=totalMatchHeroKills(snapshot.heroes);
    const timeSeconds=snapshot.timeSeconds;
    const events=snapshot.events;

    for(let i=0;i<events.length;i++){
      const event=events[i]!;
      if(event.tick<lastTick||(event.tick===lastTick&&event.ordinal<=lastOrdinal))continue;
      lastTick=event.tick;
      lastOrdinal=event.ordinal;

      if(event.type!=='goldAwarded')continue;

      if(event.reason==='heroTeamReward'){
        streaks.set(event.targetId,0);
        continue;
      }

      if(event.reason==='heroKill'){
        const victimPrevStreak=streaks.get(event.targetId)??0;
        streaks.set(event.targetId,0);
        const killerStreak=(streaks.get(event.recipientId)??0)+1;
        streaks.set(event.recipientId,killerStreak);

        const killerHero=findHero(snapshot.heroes,event.recipientId);
        const killerEntity=killerHero??findEntity(snapshot.entities,event.recipientId);
        const victimHero=findHero(snapshot.heroes,event.targetId);
        const victimEntity=victimHero??findEntity(snapshot.entities,event.targetId);

        const killerName=killerEntity?.name??`Hero #${event.recipientId}`;
        const victimName=victimEntity?.name??`Hero #${event.targetId}`;
        const killerTeam:TeamId=killerEntity?killerEntity.team:(victimEntity?(victimEntity.team===0?1:0):playerTeam);
        const tone:CombatCalloutTone=killerTeam===playerTeam?'ally':'enemy';

        if(!firstBloodClaimed&&totalKills<=1){
          firstBloodClaimed=true;
          pushCallout(
            'first-blood',
            tone,
            'FIRST BLOOD',
            `${killerName} drew First Blood on ${victimName}`,
            timeSeconds+COMBAT_FEED_DURATIONS.firstBlood,
          );
        }else{
          firstBloodClaimed=true;
          if(victimPrevStreak>=2){
            pushCallout(
              'shutdown',
              tone,
              'SHUT DOWN',
              `${killerName} shut down ${victimName}`,
              timeSeconds+COMBAT_FEED_DURATIONS.shutdown,
            );
          }else if(killerStreak>=3){
            const spree=spreeHeadline(killerStreak);
            pushCallout(
              'spree',
              tone,
              spree.headline,
              `${killerName} defeated ${victimName} · ${spree.label}`,
              timeSeconds+COMBAT_FEED_DURATIONS.spree,
            );
          }else{
            pushCallout(
              'takedown',
              tone,
              tone==='ally'?'ALLY TAKEDOWN':'HERO FALLEN',
              `${killerName} defeated ${victimName}`,
              timeSeconds+COMBAT_FEED_DURATIONS.takedown,
            );
          }
        }
        continue;
      }

      if(event.reason==='structureLastHit'){
        const killerHero=findHero(snapshot.heroes,event.recipientId);
        const killerEntity=killerHero??findEntity(snapshot.entities,event.recipientId);
        const structureEntity=findEntity(snapshot.entities,event.targetId);
        const killerName=killerEntity?.name??`Hero #${event.recipientId}`;
        const structureName=structureEntity?.name??'Structure';
        const isAllyObjective=structureEntity
          ?structureEntity.team!==playerTeam
          :(killerEntity?killerEntity.team===playerTeam:event.recipientId===resolvedPlayerId);
        const tone:CombatCalloutTone=isAllyObjective?'ally':'enemy';
        pushCallout(
          'structure',
          tone,
          tone==='ally'?'TOWER DESTROYED':'STRUCTURE FALLEN',
          `${killerName} destroyed ${structureName}`,
          timeSeconds+COMBAT_FEED_DURATIONS.structure,
        );
      }
    }

    if(totalKills>1){
      firstBloodClaimed=true;
    }
  }

  function read(timeSeconds:number):CombatFeedView{
    if(active.length===0){
      cachedView=IDLE_VIEW;
      dirty=false;
      return IDLE_VIEW;
    }

    let hasExpired=false;
    for(let i=0;i<active.length;i++){
      if(timeSeconds>=active[i]!.expiresAt){
        hasExpired=true;
        break;
      }
    }

    if(!dirty&&!hasExpired){
      return cachedView;
    }

    if(hasExpired){
      let writeIdx=0;
      for(let i=0;i<active.length;i++){
        const item=active[i]!;
        if(timeSeconds<item.expiresAt){
          active[writeIdx++]=item;
        }
      }
      active.length=writeIdx;
    }

    dirty=false;
    if(active.length===0){
      cachedView=IDLE_VIEW;
      return IDLE_VIEW;
    }

    const start=Math.max(0,active.length-COMBAT_FEED_MAX_RECENT);
    const recent=active.slice(start);
    const activeBanner=active[active.length-1]!;
    cachedView={activeBanner,recent};
    return cachedView;
  }

  function getStreak(heroId:number):number{
    return streaks.get(heroId)??0;
  }

  return {
    sync,
    read,
    getStreak,
    reset,
  };
}
