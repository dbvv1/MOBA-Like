import {
  AUGMENTS,
  augmentChoicesForHero,
  availableAugmentSlots,
  type AugmentId,
} from '../content/augments.js';
import type {Snapshot} from '../sim/types.js';
import {augmentBadgeUrl,augmentIconUrl} from './augment-icons.js';

export interface AugmentDraftOptions {
  readonly seed:number;
  readonly onChoose:(augmentId:AugmentId)=>void;
  readonly captureMode?:boolean|undefined;
}

export interface AugmentDraftController {
  readonly element:HTMLElement;
  readonly update:(snapshot:Snapshot,playerId:number)=>void;
  readonly dispose:()=>void;
}

interface CardRef {
  readonly button:HTMLButtonElement;
  readonly keyBadge:HTMLElement;
  readonly icon:HTMLImageElement;
  readonly name:HTMLElement;
  readonly tag:HTMLElement;
  readonly summary:HTMLElement;
  augmentId:AugmentId|null;
}

function isInteractiveInputFocused():boolean{
  if(document.querySelector('dialog[open]'))return true;
  const active=document.activeElement as HTMLElement|null;
  if(!active||active===document.body||active===document.documentElement)return false;
  if(active.isContentEditable)return true;
  const tag=active.tagName;
  if(tag==='CANVAS')return false;
  if(active.closest('[data-augment-draft]'))return false;
  return tag==='INPUT'||tag==='SELECT'||tag==='TEXTAREA';
}

export function createAugmentDraft(
  mountParent:HTMLElement,
  options:AugmentDraftOptions,
):AugmentDraftController{
  const root=document.createElement('section');
  root.className='hex-draft-bar';
  root.dataset['augmentDraft']='true';
  if(options.captureMode)root.dataset['capture']='true';
  root.setAttribute('aria-label','Hex tactical augment draft');
  root.hidden=true;

  const header=document.createElement('div');
  header.className='hex-draft-head';
  const title=document.createElement('strong');
  title.textContent='HEX AUGMENT READY';
  const hint=document.createElement('span');
  hint.textContent='Press 1 / 2 / 3 or click to draft';
  header.append(title,hint);

  const cardsWrap=document.createElement('div');
  cardsWrap.className='hex-draft-cards';

  const cards:CardRef[]=[];
  const abort=new AbortController();
  let lastTierKey='';

  function chooseIndex(idx:number){
    const ref=cards[idx];
    if(!ref||ref.button.hidden||!ref.augmentId)return;
    options.onChoose(ref.augmentId);
  }

  for(let i=0;i<3;i+=1){
    const button=document.createElement('button');
    button.type='button';
    button.className='hex-draft-card';
    button.dataset['draftIndex']=String(i+1);

    const top=document.createElement('div');
    top.className='hex-card-top';
    const icon=document.createElement('img');
    icon.alt='';
    icon.width=42;
    icon.height=42;
    const titleWrap=document.createElement('div');
    titleWrap.className='hex-card-titles';
    const name=document.createElement('strong');
    const tag=document.createElement('span');
    tag.className='hex-card-tag';
    titleWrap.append(name,tag);
    const keyBadge=document.createElement('span');
    keyBadge.className='hex-card-key';
    keyBadge.textContent=String(i+1);
    top.append(icon,titleWrap,keyBadge);

    const summary=document.createElement('div');
    summary.className='hex-card-summary';

    button.append(top,summary);
    button.addEventListener('click',()=>chooseIndex(i),{signal:abort.signal});
    cardsWrap.append(button);
    cards.push({button,keyBadge,icon,name,tag,summary,augmentId:null});
  }

  root.append(header,cardsWrap);
  mountParent.append(root);

  window.addEventListener('keydown',event=>{
    if(root.hidden||event.altKey||event.ctrlKey||event.metaKey)return;
    if(event.key!=='1'&&event.key!=='2'&&event.key!=='3')return;
    if(isInteractiveInputFocused())return;
    const idx=Number(event.key)-1;
    if(idx>=0&&idx<cards.length&&!cards[idx]!.button.hidden&&cards[idx]!.augmentId){
      event.preventDefault();
      chooseIndex(idx);
    }
  },{signal:abort.signal});

  function update(snapshot:Snapshot,playerId:number){
    if(options.captureMode||snapshot.status!=='running'||snapshot.contentVersion<11){
      root.hidden=true;
      return;
    }
    const hero=snapshot.heroes.find(h=>h.id===playerId);
    if(!hero||!hero.alive){
      root.hidden=true;
      return;
    }
    const owned=hero.augments??[];
    const unlocked=availableAugmentSlots(hero.level);
    if(owned.length>=unlocked){
      root.hidden=true;
      return;
    }

    const tierIndex=owned.length;
    const tierKey=`${hero.id}:${tierIndex}:${owned.join(',')}`;
    root.hidden=false;
    if(tierKey===lastTierKey)return;
    lastTierKey=tierKey;

    title.textContent=`HEX AUGMENT ${tierIndex+1}/3 · LV ${hero.level}`;
    const choices=augmentChoicesForHero(options.seed,hero.id,tierIndex,owned);
    for(let i=0;i<cards.length;i+=1){
      const ref=cards[i]!;
      const id=choices[i]??null;
      ref.augmentId=id;
      if(!id){
        ref.button.hidden=true;
        continue;
      }
      const def=AUGMENTS[id];
      ref.button.hidden=false;
      ref.button.style.borderTopColor=def.accent;
      ref.icon.src=augmentBadgeUrl(id)??augmentIconUrl(id)??'';
      ref.name.textContent=def.name;
      ref.tag.textContent=def.tag;
      ref.summary.textContent=def.summary;
      ref.button.title=`Draft ${def.name} (${def.summary}) — Hotkey ${i+1}`;
    }
  }

  return {
    element:root,
    update,
    dispose(){
      abort.abort();
      root.remove();
    },
  };
}
