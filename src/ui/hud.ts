import {createCommandNotice} from './command-notice.js';
import {basicAttackStatus,battleMessage,matchResult} from './battle-state.js';
import {skillDescription} from './skill-description.js';
import {abilityViewModel} from '../../asset-pipeline/presentation/icons.js';
import {equipmentIconUrl} from './equipment-icons.js';
import type {GoldReceipt} from './gold-receipt.js';
import type {AbilitySlot,ContentCatalog} from '../content/types.js';
import type {HeroSnapshot,SimCommand,Snapshot} from '../sim/types.js';
import type {KeyboardBindings} from '../input/bindings.js';

type QueuedHeroHint=HeroSnapshot&{
  readonly queuedSlot?:AbilitySlot|null;
  readonly queuedCommand?:SimCommand|null;
};

function resolveQueuedSlot(hero:HeroSnapshot,explicitQueuedSlot?:AbilitySlot|null):AbilitySlot|null{
  if(!hero.alive||hero.stunned||(hero.castSlot===null&&!hero.basicAttack))return null;
  if(explicitQueuedSlot!==undefined)return explicitQueuedSlot;
  const hinted=hero as QueuedHeroHint;
  if(hinted.queuedSlot!==undefined)return hinted.queuedSlot;
  if(hinted.queuedCommand?.type==='cast')return hinted.queuedCommand.slot;
  return null;
}

export function createHud(root:HTMLElement,catalog:ContentCatalog,onSkill:(slot:AbilitySlot)=>void,onBuy:(item:string)=>void,onLock:(locked:boolean)=>void,bindings?:Pick<KeyboardBindings,'label'>,goldReceipt?:Pick<GoldReceipt,'read'>){
  root.innerHTML='<div class="battle-status" data-status><strong data-objective></strong><span data-hint></span></div><div class="combat-panel"><div class="hero-panel" data-hero><div class="hero-heading"><strong data-name></strong><span data-level></span></div><div class="resource health"><i data-health-fill></i><span data-health></span></div><div class="resource mana"><i data-mana-fill></i><span data-mana></span></div><span class="gold" data-gold></span>'+(goldReceipt?'<span class="gold gold-receipt" data-gold-receipt></span>':'')+'<span class="attack-status" data-attack></span></div><div class="skills" data-skills></div><div class="match"><span data-match></span><label><input type="checkbox" data-lock checked> Lock camera</label></div></div><details class="shop-panel"><summary>Equipment <span>Spend your gold</span></summary><div class="shop" data-shop></div></details><div role="status" data-message></div>';
  const find=(selector:string)=>{const node=root.querySelector<HTMLElement>(selector);if(!node)throw new Error('Missing HUD element');return node;};
  const match=find('[data-match]'),heroText=find('[data-hero]'),goldReceiptText=root.querySelector<HTMLElement>('[data-gold-receipt]'),skills=find('[data-skills]'),shop=find('[data-shop]'),message=find('[data-message]');
  // Keep the existing live region, but announce only actual text changes.
  const setMessage=(text:string)=>{if(message.textContent!==text)message.textContent=text;};
  const notices=createCommandNotice();let currentTime=0,matchEnded=false;
  const abort=new AbortController();root.querySelector<HTMLInputElement>('[data-lock]')!.addEventListener('change',event=>onLock((event.target as HTMLInputElement).checked),{signal:abort.signal});
  const skillButtons=new Map<AbilitySlot,HTMLButtonElement>();
  for(const slot of ['Q','W','E','R'] as const){const button=document.createElement('button');button.type='button';button.addEventListener('click',()=>onSkill(slot),{signal:abort.signal});skills.append(button);skillButtons.set(slot,button);}
  const itemButtons=new Map<string,HTMLButtonElement>();
  for(const item of Object.values(catalog.items)){
    const button=document.createElement('button');button.type='button';
    const icon=equipmentIconUrl(item.id,'bright');
    if(icon){const img=document.createElement('img');img.src=icon;img.alt='';img.width=28;img.height=28;button.append(img);}
    const span=document.createElement('span');span.textContent=`${item.name} · ${item.cost}g`;button.append(span);
    button.addEventListener('click',()=>onBuy(item.id),{signal:abort.signal});shop.append(button);itemButtons.set(item.id,button);
  }
  function update(snapshot:Snapshot,playerId:number,queuedSlot?:AbilitySlot|null){
    const hero=snapshot.heroes.find(h=>h.id===playerId);if(!hero)return;
    const result=matchResult(snapshot,hero.team);
    matchEnded=result!==null;
    currentTime=snapshot.timeSeconds;setMessage(result?.announcement??notices.read(hero,currentTime));
    match.textContent=`${Math.floor(snapshot.timeSeconds/60)}:${String(Math.floor(snapshot.timeSeconds%60)).padStart(2,'0')} · ${result?.label??'running'}`;
    heroText.querySelector<HTMLElement>('[data-name]')!.textContent=hero.name;
    heroText.querySelector<HTMLElement>('[data-level]')!.textContent=`Lv ${hero.level}`;
    const attack=heroText.querySelector<HTMLElement>('[data-attack]')!;
    const attackState=basicAttackStatus(snapshot,hero,catalog);attack.textContent=attackState.label;attack.title=attackState.hint;
    heroText.querySelector<HTMLElement>('[data-health]')!.textContent=`HP ${Math.ceil(hero.hp)} / ${hero.maxHp}`;
    heroText.querySelector<HTMLElement>('[data-mana]')!.textContent=`Mana ${Math.floor(hero.mana)} / ${hero.maxMana}`;
    heroText.querySelector<HTMLElement>('[data-gold]')!.textContent=`◆ ${Math.floor(hero.gold)} gold${hero.shield>0?` · Shield ${Math.ceil(hero.shield)}`:''}`;
    if(goldReceiptText)goldReceiptText.textContent=goldReceipt!.read(snapshot.timeSeconds);
    heroText.querySelector<HTMLElement>('[data-health-fill]')!.style.width=`${Math.max(0,Math.min(100,hero.hp/hero.maxHp*100))}%`;
    heroText.querySelector<HTMLElement>('[data-mana-fill]')!.style.width=`${Math.max(0,Math.min(100,hero.mana/hero.maxMana*100))}%`;
    const objective=battleMessage(snapshot,hero,catalog);find('[data-status]').dataset['tone']=objective.tone;find('[data-objective]').textContent=objective.label;find('[data-hint]').textContent=objective.hint;
    const activeQueued=snapshot.status==='running'?resolveQueuedSlot(hero,queuedSlot):null;
    for(const model of abilityViewModel(hero,catalog)){
      const ability=catalog.abilities[model.abilityId]!;
      const button=skillButtons.get(model.slot)!;
      const isOom=hero.mana<ability.manaCost;
      const isQueued=activeQueued===model.slot;
      const reasons=snapshot.status==='running'?model.reasons:[...model.reasons,'match ended'];
      button.disabled=model.disabled||snapshot.status!=='running';
      button.title=`${bindings?.label(model.slot)??model.slot}: `+skillDescription(model.name,ability.targetType,isQueued?[...reasons,'queued next']:reasons);
      // Names are text, and the optional icon URL is generated from our fixed semantic set.
      if(button.dataset['icon']!==(model.icon??'')){
        button.dataset['icon']=model.icon??'';button.replaceChildren();
        if(model.icon){const image=document.createElement('img');image.src=model.icon;image.alt='';image.width=32;image.height=32;button.append(image);}
      }
      let label=button.querySelector('span');if(!label){label=document.createElement('span');button.append(label);}
      label.textContent=`${bindings?.label(model.slot)??model.slot}  ${model.name}${model.cooldownSeconds>0?' · '+model.cooldownSeconds.toFixed(1)+'s':''}`;
      button.dataset['cooling']=String(model.cooldownSeconds>0);
      button.dataset['oom']=String(isOom);
      button.dataset['casting']=String(model.casting);
      button.dataset['queued']=String(isQueued);
    }
    for(const [id,button]of itemButtons){const item=catalog.items[id]!;button.disabled=!hero.alive||snapshot.status!=='running'||hero.gold<item.cost||hero.items.includes(id);}
  }
  return {update,disable(){for(const button of root.querySelectorAll('button'))button.disabled=true;},setLocked(value:boolean){root.querySelector<HTMLInputElement>('[data-lock]')!.checked=value;},say(text:string,onlyIfCurrent?:string){if(matchEnded||(onlyIfCurrent!==undefined&&message.textContent!==onlyIfCurrent))return;notices.say(text);setMessage(text);},reject(reason:string){if(matchEnded)return;notices.reject(reason,currentTime);setMessage(`Command rejected: ${reason}`);},dispose(){abort.abort();root.replaceChildren();}};
}
