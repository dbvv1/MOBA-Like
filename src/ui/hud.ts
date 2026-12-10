import {createCommandNotice} from './command-notice.js';
import {basicAttackStatus,battleMessage,matchResult} from './battle-state.js';
import {skillDescription} from './skill-description.js';
import {abilityViewModel} from '../../asset-pipeline/presentation/icons.js';
import {equipmentIconUrl} from './equipment-icons.js';
import {createMinimap} from './minimap.js';
import type {GoldReceipt} from './gold-receipt.js';
import type {AbilitySlot,ContentCatalog} from '../content/types.js';
import type {HeroSnapshot,SimCommand,Snapshot} from '../sim/types.js';
import type {KeyboardBindings} from '../input/bindings.js';

export interface HudCameraView {
  readonly x:number;
  readonly z:number;
  readonly locked:boolean;
}

export interface HudOptions {
  readonly onPanCamera?:((worldX:number,worldZ:number)=>void)|undefined;
  readonly heraldText?:(()=>string)|undefined;
}

type QueuedHeroHint=HeroSnapshot&{
  readonly queuedSlot?:AbilitySlot|null;
  readonly queuedCommand?:SimCommand|null;
};

const GHOST_HOLD_SECONDS=0.18;
const GHOST_DECAY_RATE=8.5;
const READY_FLASH_SECONDS=0.28;

function resolveQueuedSlot(hero:HeroSnapshot,explicitQueuedSlot?:AbilitySlot|null):AbilitySlot|null{
  if(!hero.alive||hero.stunned||(hero.castSlot===null&&!hero.basicAttack))return null;
  if(explicitQueuedSlot!==undefined)return explicitQueuedSlot;
  const hinted=hero as QueuedHeroHint;
  if(hinted.queuedSlot!==undefined)return hinted.queuedSlot;
  if(hinted.queuedCommand?.type==='cast')return hinted.queuedCommand.slot;
  return null;
}

function clamp01(value:number):number{
  return Math.max(0,Math.min(1,value));
}

export function createHud(
  root:HTMLElement,
  catalog:ContentCatalog,
  onSkill:(slot:AbilitySlot)=>void,
  onBuy:(item:string)=>void,
  onLock:(locked:boolean)=>void,
  bindings?:Pick<KeyboardBindings,'label'>,
  goldReceipt?:Pick<GoldReceipt,'read'>,
  options?:HudOptions,
){
  root.innerHTML='<div class="battle-status" data-status><strong data-objective></strong><span data-hint></span>'+(options?.heraldText?'<span class="battle-herald" data-herald></span>':'')+'</div><div class="combat-panel"><div class="hero-panel" data-hero><div class="hero-heading"><strong data-name></strong><span data-level></span></div><div class="resource health"><b data-health-ghost></b><i data-health-fill></i><u data-shield-fill data-active="false"></u><span data-health></span></div><div class="resource mana"><i data-mana-fill></i><span data-mana></span></div><span class="gold" data-gold></span>'+(goldReceipt?'<span class="gold gold-receipt" data-gold-receipt></span>':'')+'<span class="attack-status" data-attack></span></div><div class="skills" data-skills></div><div class="match"><span data-match></span><span class="tactical-kda" data-kda></span><label><input type="checkbox" data-lock checked> Lock camera</label></div></div><details class="shop-panel"><summary>Equipment <span>Spend your gold</span></summary><div class="shop" data-shop></div></details><div role="status" data-message></div>';
  const find=(selector:string)=>{const node=root.querySelector<HTMLElement>(selector);if(!node)throw new Error('Missing HUD element');return node;};
  const match=find('[data-match]'),kda=find('[data-kda]'),heroText=find('[data-hero]'),goldReceiptText=root.querySelector<HTMLElement>('[data-gold-receipt]'),heraldNode=root.querySelector<HTMLElement>('[data-herald]'),skills=find('[data-skills]'),shop=find('[data-shop]'),message=find('[data-message]');
  const healthGhost=find('[data-health-ghost]'),healthFill=find('[data-health-fill]'),shieldFill=find('[data-shield-fill]'),manaFill=find('[data-mana-fill]');
  // Keep the existing live region, but announce only actual text changes.
  const setMessage=(text:string)=>{if(message.textContent!==text)message.textContent=text;};
  const notices=createCommandNotice();let currentTime=0,matchEnded=false;
  const abort=new AbortController();root.querySelector<HTMLInputElement>('[data-lock]')!.addEventListener('change',event=>onLock((event.target as HTMLInputElement).checked),{signal:abort.signal});
  const skillButtons=new Map<AbilitySlot,HTMLButtonElement>();
  for(const slot of ['Q','W','E','R'] as const){const button=document.createElement('button');button.type='button';button.addEventListener('click',()=>onSkill(slot),{signal:abort.signal});skills.append(button);skillButtons.set(slot,button);}
  const itemButtons=new Map<string,HTMLButtonElement>();
  for(const item of Object.values(catalog.items)){
    const button=document.createElement('button');button.type='button';
    const icon=equipmentIconUrl(item.id,'dark');
    if(icon){const img=document.createElement('img');img.src=icon;img.alt='';img.width=28;img.height=28;button.append(img);}
    const span=document.createElement('span');span.textContent=`${item.name} · ${item.cost}g`;button.append(span);
    button.dataset['owned']='false';
    button.addEventListener('click',()=>onBuy(item.id),{signal:abort.signal});shop.append(button);itemButtons.set(item.id,button);
  }
  const minimap=createMinimap(root,catalog,options?.onPanCamera);

  let ghostRatio=-1,lastHpRatio=-1,ghostHoldUntil=0,lastGhostTime=0,trackedHeroId=-1,lastTrackedTick=-1;
  const prevCooldownTicks=new Map<AbilitySlot,number>();
  const readyFlashUntil=new Map<AbilitySlot,number>();

  function update(snapshot:Snapshot,playerId:number,queuedSlot?:AbilitySlot|null,cameraView?:HudCameraView){
    const hero=snapshot.heroes.find(h=>h.id===playerId);if(!hero)return;
    const result=matchResult(snapshot,hero.team);
    matchEnded=result!==null;
    currentTime=snapshot.timeSeconds;setMessage(result?.announcement??notices.read(hero,currentTime));
    match.textContent=`${Math.floor(snapshot.timeSeconds/60)}:${String(Math.floor(snapshot.timeSeconds%60)).padStart(2,'0')} · ${result?.label??'running'}`;

    let allyStructures=0,enemyStructures=0;
    for(const entity of snapshot.entities){
      if(entity.kind!=='structure'||!entity.alive)continue;
      if(entity.team===hero.team)allyStructures++;
      else enemyStructures++;
    }
    kda.textContent=`K/D ${hero.kills}/${hero.deaths} · Towers ${allyStructures}:${enemyStructures}`;

    heroText.querySelector<HTMLElement>('[data-name]')!.textContent=hero.name;
    heroText.querySelector<HTMLElement>('[data-level]')!.textContent=`Lv ${hero.level}`;
    const attack=heroText.querySelector<HTMLElement>('[data-attack]')!;
    const attackState=basicAttackStatus(snapshot,hero,catalog);attack.textContent=attackState.label;attack.title=attackState.hint;
    heroText.querySelector<HTMLElement>('[data-health]')!.textContent=`HP ${Math.ceil(hero.hp)} / ${hero.maxHp}`;
    heroText.querySelector<HTMLElement>('[data-mana]')!.textContent=`Mana ${Math.floor(hero.mana)} / ${hero.maxMana}`;
    heroText.querySelector<HTMLElement>('[data-gold]')!.textContent=`◆ ${Math.floor(hero.gold)} gold${hero.shield>0?` · Shield ${Math.ceil(hero.shield)}`:''}`;
    if(goldReceiptText)goldReceiptText.textContent=goldReceipt!.read(snapshot.timeSeconds);
    if(heraldNode)heraldNode.textContent=options?.heraldText?.()??'';

    const heroSwitchedOrReset=trackedHeroId!==hero.id||snapshot.tick<lastTrackedTick;
    if(heroSwitchedOrReset){
      prevCooldownTicks.clear();
      readyFlashUntil.clear();
    }

    const hpRatio=hero.maxHp>0?clamp01(hero.hp/hero.maxHp):0;
    const t=snapshot.timeSeconds;
    if(ghostRatio<0||heroSwitchedOrReset||snapshot.tick<=1||t<lastGhostTime||hpRatio>=ghostRatio){
      ghostRatio=hpRatio;
      ghostHoldUntil=t;
    }else{
      if(hpRatio<lastHpRatio-1e-6){
        ghostHoldUntil=t+GHOST_HOLD_SECONDS;
      }
      const decayDt=Math.max(0,t-Math.max(lastGhostTime,ghostHoldUntil));
      if(decayDt>0){
        ghostRatio=hpRatio+(ghostRatio-hpRatio)*Math.exp(-decayDt*GHOST_DECAY_RATE);
        if(ghostRatio-hpRatio<0.001)ghostRatio=hpRatio;
      }
    }
    lastHpRatio=hpRatio;
    lastGhostTime=t;
    trackedHeroId=hero.id;
    lastTrackedTick=snapshot.tick;

    healthFill.style.width=`${hpRatio*100}%`;
    healthGhost.style.width=`${ghostRatio*100}%`;

    const shieldRatio=hero.shield>0&&hero.maxHp>0?clamp01(hero.shield/hero.maxHp):0;
    const shieldWidthPct=shieldRatio*100;
    const shieldLeftPct=shieldRatio>0?Math.max(0,Math.min(100-shieldWidthPct,hpRatio*100)):hpRatio*100;
    shieldFill.style.left=`${shieldLeftPct}%`;
    shieldFill.style.width=`${shieldWidthPct}%`;
    shieldFill.dataset['active']=String(shieldRatio>0);

    manaFill.style.width=`${hero.maxMana>0?clamp01(hero.mana/hero.maxMana)*100:0}%`;

    const objective=battleMessage(snapshot,hero,catalog);find('[data-status]').dataset['tone']=objective.tone;find('[data-objective]').textContent=objective.label;find('[data-hint]').textContent=objective.hint;
    const activeQueued=snapshot.status==='running'?resolveQueuedSlot(hero,queuedSlot):null;

    const baseCooldownRate=catalog.heroes[hero.definitionId]?.baseStats.cooldownRate??0;
    let itemCooldownRate=0;
    for(const itemId of hero.items)itemCooldownRate+=catalog.items[itemId]?.cooldownRate??0;
    const cooldownRate=Math.max(0,baseCooldownRate+itemCooldownRate);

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

      const initialCooldownTicks=ability.cooldown>0
        ?Math.max(1,Math.ceil((ability.cooldown/(1+cooldownRate))*catalog.rules.tickRate))
        :1;
      const cooldownRatio=model.cooldownTicks>0?clamp01(model.cooldownTicks/initialCooldownTicks):0;
      button.style.setProperty('--cd-angle',`${Math.round(cooldownRatio*360)}deg`);

      const prevCd=prevCooldownTicks.get(model.slot)??0;
      if(prevCd>0&&model.cooldownTicks===0&&hero.alive&&snapshot.status==='running'){
        readyFlashUntil.set(model.slot,snapshot.timeSeconds+READY_FLASH_SECONDS);
      }
      if(model.cooldownTicks>0||!hero.alive||snapshot.status!=='running'){
        readyFlashUntil.delete(model.slot);
      }
      prevCooldownTicks.set(model.slot,model.cooldownTicks);
      const flashDeadline=readyFlashUntil.get(model.slot);
      const isReadyFlash=flashDeadline!==undefined&&snapshot.timeSeconds<flashDeadline-1e-6&&model.cooldownTicks===0&&hero.alive&&snapshot.status==='running';
      if(!isReadyFlash&&flashDeadline!==undefined)readyFlashUntil.delete(model.slot);

      button.dataset['cooling']=String(model.cooldownSeconds>0);
      button.dataset['oom']=String(isOom);
      button.dataset['casting']=String(model.casting);
      button.dataset['queued']=String(isQueued);
      button.dataset['readyFlash']=String(isReadyFlash);
    }

    for(const [id,button] of itemButtons){
      const item=catalog.items[id]!;
      const owned=hero.items.includes(id);
      button.dataset['owned']=String(owned);
      const span=button.querySelector('span');
      if(span)span.textContent=`${item.name} · ${owned?'Equipped':`${item.cost}g`}`;
      button.disabled=!hero.alive||snapshot.status!=='running'||hero.gold<item.cost||owned;
    }

    minimap.update(snapshot,playerId,cameraView);
  }
  return {
    update,
    minimap,
    disable(){for(const button of root.querySelectorAll('button'))button.disabled=true;},
    setLocked(value:boolean){root.querySelector<HTMLInputElement>('[data-lock]')!.checked=value;},
    say(text:string,onlyIfCurrent?:string){if(matchEnded||(onlyIfCurrent!==undefined&&message.textContent!==onlyIfCurrent))return;notices.say(text);setMessage(text);},
    reject(reason:string){if(matchEnded)return;notices.reject(reason,currentTime);setMessage(notices.current());},
    dispose(){minimap.dispose();abort.abort();root.replaceChildren();},
  };
}
