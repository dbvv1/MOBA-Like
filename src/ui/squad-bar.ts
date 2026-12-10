import type {ContentCatalog} from '../content/types.js';
import type {HeroSnapshot,Snapshot} from '../sim/types.js';

export interface SquadBarOptions {
  readonly onFocusAlly?:((worldX:number,worldZ:number)=>void)|undefined;
  readonly captureMode?:boolean|undefined;
}

export interface SquadBarController {
  readonly element:HTMLElement;
  readonly update:(snapshot:Snapshot,playerId:number)=>void;
  readonly dispose:()=>void;
}

interface AllyCardRefs {
  readonly card:HTMLButtonElement;
  readonly keyBadge:HTMLElement;
  readonly nameNode:HTMLElement;
  readonly levelNode:HTMLElement;
  readonly ultDot:HTMLElement;
  readonly hpFill:HTMLElement;
  readonly shieldFill:HTMLElement;
  readonly manaFill:HTMLElement;
  readonly stateText:HTMLElement;
  heroId:number;
  worldX:number;
  worldZ:number;
}

function isInteractiveInputFocused():boolean{
  if(document.querySelector('dialog[open]'))return true;
  const active=document.activeElement as HTMLElement|null;
  if(!active||active===document.body||active===document.documentElement)return false;
  if(active.isContentEditable)return true;
  const tag=active.tagName;
  if(tag==='CANVAS')return false;
  if(active.closest('[data-squad-bar]'))return false;
  return tag==='INPUT'||tag==='SELECT'||tag==='TEXTAREA';
}

export function createSquadBar(
  mountParent:HTMLElement,
  catalog:ContentCatalog,
  options?:SquadBarOptions,
):SquadBarController{
  const bar=document.createElement('aside');
  bar.className='squad-bar';
  bar.dataset['squadBar']='true';
  if(options?.captureMode)bar.dataset['capture']='true';
  bar.setAttribute('aria-label','Allied squad status');
  bar.hidden=true;
  mountParent.append(bar);

  const cards:AllyCardRefs[]=[];
  const abort=new AbortController();

  function focusIndex(idx:number){
    const entry=cards[idx];
    if(!entry||entry.card.hidden)return;
    options?.onFocusAlly?.(entry.worldX,entry.worldZ);
  }

  function ensureCard(idx:number):AllyCardRefs{
    const existing=cards[idx];
    if(existing)return existing;
    const card=document.createElement('button');
    card.type='button';
    card.className='squad-ally-card';
    card.dataset['allySlot']=String(idx+1);

    const top=document.createElement('div');
    top.className='squad-ally-top';
    const ultDot=document.createElement('span');
    ultDot.className='squad-ult-pip';
    ultDot.dataset['ready']='true';
    const nameNode=document.createElement('strong');
    nameNode.className='squad-ally-name';
    const levelNode=document.createElement('span');
    levelNode.className='squad-ally-lv';
    const keyBadge=document.createElement('span');
    keyBadge.className='squad-ally-key';
    keyBadge.textContent=`F${idx+2}`;
    top.append(ultDot,nameNode,levelNode,keyBadge);

    const hpTrack=document.createElement('div');
    hpTrack.className='squad-mini-bar squad-hp';
    const hpFill=document.createElement('i');
    const shieldFill=document.createElement('u');
    hpTrack.append(hpFill,shieldFill);

    const manaTrack=document.createElement('div');
    manaTrack.className='squad-mini-bar squad-mana';
    const manaFill=document.createElement('i');
    manaTrack.append(manaFill);

    const stateText=document.createElement('span');
    stateText.className='squad-ally-state';

    card.append(top,hpTrack,manaTrack,stateText);
    card.addEventListener('click',()=>focusIndex(idx),{signal:abort.signal});
    bar.append(card);

    const refs:AllyCardRefs={
      card,keyBadge,nameNode,levelNode,ultDot,
      hpFill,shieldFill,manaFill,stateText,
      heroId:-1,worldX:0,worldZ:0,
    };
    cards.push(refs);
    return refs;
  }

  window.addEventListener('keydown',event=>{
    if(bar.hidden||event.altKey||event.ctrlKey||event.metaKey)return;
    const fMatch=/^F([2-5])$/.exec(event.key);
    if(!fMatch)return;
    if(isInteractiveInputFocused())return;
    const idx=Number(fMatch[1])-2;
    if(idx>=0&&idx<cards.length&&!cards[idx]!.card.hidden){
      event.preventDefault();
      focusIndex(idx);
    }
  },{signal:abort.signal});

  function update(snapshot:Snapshot,playerId:number){
    const player=snapshot.heroes.find(h=>h.id===playerId);
    const playerTeam=player?.team??0;
    const allies:HeroSnapshot[]=[];
    for(let i=0;i<snapshot.heroes.length;i++){
      const h=snapshot.heroes[i]!;
      if(h.team===playerTeam&&h.id!==playerId)allies.push(h);
    }

    if(allies.length===0){
      bar.hidden=true;
      bar.dataset['compact']='false';
      return;
    }
    bar.hidden=false;
    bar.dataset['compact']=allies.length>=3?'true':'false';

    for(let i=0;i<allies.length;i++){
      const ally=allies[i]!;
      const refs=ensureCard(i);
      refs.card.hidden=false;
      refs.card.dataset['alive']=String(ally.alive);
      refs.heroId=ally.id;
      refs.worldX=ally.position.x;
      refs.worldZ=ally.position.z;

      refs.nameNode.textContent=ally.name;
      refs.levelNode.textContent=`Lv ${ally.level}`;

      const ultCdSec=ally.cooldowns.R/catalog.rules.tickRate;
      const ultReady=ally.alive&&ally.cooldowns.R<=0;
      refs.ultDot.dataset['ready']=String(ultReady);
      refs.ultDot.title=ultReady?'Ultimate ready':`Ultimate ${ultCdSec.toFixed(0)}s`;

      const hpPct=ally.alive&&ally.maxHp>0?Math.max(0,Math.min(100,(ally.hp/ally.maxHp)*100)):0;
      const shieldPct=ally.alive&&ally.shield>0&&heroMaxHpSafe(ally)>0?Math.max(0,Math.min(100-hpPct,(ally.shield/ally.maxHp)*100)):0;
      const manaPct=ally.alive&&ally.maxMana>0?Math.max(0,Math.min(100,(ally.mana/ally.maxMana)*100)):0;
      refs.hpFill.style.width=`${hpPct}%`;
      refs.shieldFill.style.left=`${hpPct}%`;
      refs.shieldFill.style.width=`${shieldPct}%`;
      refs.manaFill.style.width=`${manaPct}%`;

      if(ally.alive){
        const ultTag=ultReady?'R Ready':`R ${Math.ceil(ultCdSec)}s`;
        refs.stateText.textContent=`HP ${Math.ceil(ally.hp)}/${ally.maxHp} · ${ultTag}`;
      }else{
        const respSec=Math.max(0,(ally.respawnAtTick-snapshot.tick)/catalog.rules.tickRate);
        refs.stateText.textContent=`Respawning ${respSec.toFixed(1)}s`;
      }
      refs.card.title=`Pan camera to ${ally.name} (F${i+2})`;
    }

    for(let i=allies.length;i<cards.length;i++){
      cards[i]!.card.hidden=true;
    }
  }

  return {
    element:bar,
    update,
    dispose(){
      abort.abort();
      cards.length=0;
      bar.remove();
    },
  };
}

function heroMaxHpSafe(h:HeroSnapshot):number{
  return h.maxHp>0?h.maxHp:0;
}
