import type {AbilitySlot, ContentCatalog, Vec2} from '../content/types.js';
import type {HeroSnapshot, SimCommand, Snapshot} from '../sim/types.js';

export type Aim = {point:Vec2|null; entityId:number|null};
export function commandForCast(hero:HeroSnapshot, slot:AbilitySlot, aim:Aim, snapshot:Snapshot, catalog:ContentCatalog):SimCommand|null {
  const definition=catalog.heroes[hero.definitionId];
  const ability=definition && catalog.abilities[definition.abilities[slot]];
  if(!ability || !hero.alive) return null;
  const base={type:'cast' as const,heroId:hero.id,slot,targetId:null,direction:null,point:null};
  switch(ability.targetType){
    case 'self': return base;
    case 'enemyUnit': {
      const target=snapshot.entities.find(entity=>entity.id===aim.entityId && entity.team!==hero.team && entity.alive);
      return target?{...base,targetId:target.id}:null;
    }
    case 'point': return validPoint(aim.point)?{...base,point:{...aim.point}}:null;
    case 'direction': {
      if(!validPoint(aim.point))return null;
      const x=aim.point.x-hero.position.x,z=aim.point.z-hero.position.z,length=Math.hypot(x,z);
      return length>1e-6?{...base,direction:{x:x/length,z:z/length}}:null;
    }
  }
}
// Contextual right click: choose the picked enemy, never a nearest-target substitute.
// A stale/protected enemy click is a no-op, not a move into that enemy.
export function commandForRightClick(hero:HeroSnapshot,aim:Aim,snapshot:Snapshot):SimCommand|null {
  if(!hero.alive||snapshot.status!=='running')return null;
  if(aim.entityId!==null){
    const target=snapshot.entities.find(entity=>entity.id===aim.entityId);
    if(!target||!target.alive)return null;
    if(target.team!==hero.team)return target.invulnerable?null:{type:'attack',heroId:hero.id,targetId:target.id};
  }
  return moveCommand(hero.id,aim.point);
}
export function validPoint(point:Vec2|null):point is Vec2 {return point!==null && Number.isFinite(point.x)&&Number.isFinite(point.z);}
export function moveCommand(heroId:number,point:Vec2|null):SimCommand|null {return validPoint(point)?{type:'move',heroId,point:{...point}}:null;}
export function isInputElement(target:EventTarget|null):boolean {
  // Avoid requiring DOM globals in pure Node tests.
  const element=target as {tagName?:string;isContentEditable?:boolean;closest?:(selector:string)=>unknown}|null;
  // Native buttons/summary/links (and their descendants) own keyboard activation too.
  // Do not prevent their defaults merely because gameplay also listens on window.
  return Boolean(element?.isContentEditable || ['INPUT','TEXTAREA','SELECT','BUTTON','SUMMARY','A'].includes(element?.tagName??'') || element?.closest?.('input,textarea,select,button,summary,a[href],[contenteditable="true"]'));
}
