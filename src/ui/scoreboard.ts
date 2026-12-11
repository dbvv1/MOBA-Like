import {AUGMENTS,isAugmentId} from '../content/augments.js';
import {augmentBadgeUrl,augmentIconUrl} from './augment-icons.js';
import {equipmentIconUrl,paintedEquipmentIconUrl} from './equipment-icons.js';
import {matchResult} from './battle-state.js';
import type {ContentCatalog,TeamId} from '../content/types.js';
import type {EntitySnapshot,HeroSnapshot,Snapshot} from '../sim/types.js';

export interface ScoreboardOptions {
  readonly onRestart?:(()=>void)|undefined;
  readonly captureMode?:boolean|undefined;
}

export interface ScoreboardController {
  readonly element:HTMLElement;
  readonly isOpen:()=>boolean;
  readonly setOpen:(open:boolean)=>void;
  readonly toggle:()=>void;
  readonly update:(snapshot:Snapshot,playerId:number)=>void;
  readonly dispose:()=>void;
}

interface HeroRowRefs {
  readonly row:HTMLElement;
  readonly badge:HTMLElement;
  readonly nameNode:HTMLElement;
  readonly titleNode:HTMLElement;
  readonly levelNode:HTMLElement;
  readonly kdNode:HTMLElement;
  readonly goldNode:HTMLElement;
  readonly vitalsBarFill:HTMLElement;
  readonly vitalsShieldFill:HTMLElement;
  readonly vitalsText:HTMLElement;
  readonly itemSlots:readonly {
    readonly slot:HTMLElement;
    readonly img:HTMLImageElement;
    lastItemId:string;
  }[];
  readonly augmentBadges:readonly {
    readonly img:HTMLImageElement;
    lastAugmentId:string;
  }[];
}

interface StructureChipRefs {
  readonly chip:HTMLElement;
  readonly label:HTMLElement;
  readonly state:HTMLElement;
  readonly fill:HTMLElement;
}

const HOLD_TAB_THRESHOLD_MS=220;
const MAX_ITEM_SLOTS=3;

const STRUCTURE_SPECS:readonly {readonly idSuffix:string;readonly label:string}[]=[
  {idSuffix:'outer',label:'Outer Tower'},
  {idSuffix:'inner',label:'Inner Tower'},
  {idSuffix:'barracks',label:'Barracks'},
  {idSuffix:'base',label:'Heartwood'},
];

function formatClock(seconds:number):string{
  const safe=Math.max(0,Math.floor(seconds));
  return `${Math.floor(safe/60)}:${String(safe%60).padStart(2,'0')}`;
}

function formatGold(gold:number):string{
  return `${Math.floor(gold).toLocaleString('en-US')}g`;
}

function classifyStructuresForTeam(entities:readonly EntitySnapshot[],team:TeamId):readonly (EntitySnapshot|null)[]{
  const teamStructures=entities.filter(e=>e.kind==='structure'&&e.team===team);
  const towers=teamStructures
    .filter(e=>e.structureKind==='tower')
    .sort((a,b)=>team===0?b.position.x-a.position.x:a.position.x-b.position.x);
  const outer=towers[0]??null;
  const inner=towers[1]??null;
  const barracks=teamStructures.find(e=>e.structureKind==='barracks')??null;
  const base=teamStructures.find(e=>e.structureKind==='base')??null;
  return [outer,inner,barracks,base];
}

function isInteractiveInputFocused():boolean{
  if(document.querySelector('dialog[open]'))return true;
  const active=document.activeElement as HTMLElement|null;
  if(!active||active===document.body||active===document.documentElement)return false;
  if(active.isContentEditable)return true;
  const tag=active.tagName;
  if(tag==='CANVAS')return false;
  if(active.closest('[data-scoreboard-host]'))return false;
  if(tag==='INPUT'||tag==='SELECT'||tag==='TEXTAREA'||tag==='BUTTON'||tag==='SUMMARY'||tag==='A')return true;
  return Boolean(active.closest('dialog,header,footer,#hud'));
}

export function createScoreboard(
  mountParent:HTMLElement,
  catalog:ContentCatalog,
  options?:ScoreboardOptions,
):ScoreboardController{
  const host=document.createElement('div');
  host.className='scoreboard-host';
  host.dataset['scoreboardHost']='true';
  if(options?.captureMode)host.dataset['capture']='true';

  const pill=document.createElement('button');
  pill.type='button';
  pill.className='scoreboard-pill';
  pill.dataset['scoreboardToggle']='true';
  pill.setAttribute('aria-expanded','false');
  pill.title='Toggle tactical scoreboard (Tab)';
  pill.textContent='Tab · Scoreboard';

  const panel=document.createElement('aside');
  panel.className='tactical-scoreboard';
  panel.dataset['scoreboard']='true';
  panel.dataset['outcome']='running';
  panel.setAttribute('role','region');
  panel.setAttribute('aria-label','Tactical scoreboard and battle summary');
  panel.hidden=true;

  panel.innerHTML=
    '<div class="sb-header">'+
      '<div class="sb-banner-block">'+
        '<strong class="sb-headline" data-sb-headline>ASHEN FURROW · TACTICAL TELEMETRY</strong>'+
        '<span class="sb-subline" data-sb-subline>0:00 · Match in progress</span>'+
      '</div>'+
      '<div class="sb-summary-pills">'+
        '<span class="sb-team-score sb-blue" data-sb-blue-score>Blue 0 Kills · 0g</span>'+
        '<span class="sb-vs">VS</span>'+
        '<span class="sb-team-score sb-red" data-sb-red-score>Red 0 Kills · 0g</span>'+
      '</div>'+
      '<button type="button" class="sb-close" data-sb-close aria-label="Close scoreboard">Esc</button>'+
    '</div>'+
    '<div class="sb-teams">'+
      '<section class="sb-team-card" data-sb-team="0">'+
        '<div class="sb-team-head"><strong>BLUE WARDENS</strong><span data-sb-structures-count="0">4 / 4 Fortifications</span></div>'+
        '<div class="sb-roster" data-sb-roster="0"></div>'+
        '<div class="sb-forts" data-sb-forts="0"></div>'+
      '</section>'+
      '<section class="sb-team-card" data-sb-team="1">'+
        '<div class="sb-team-head"><strong>RED INVADERS</strong><span data-sb-structures-count="1">4 / 4 Fortifications</span></div>'+
        '<div class="sb-roster" data-sb-roster="1"></div>'+
        '<div class="sb-forts" data-sb-forts="1"></div>'+
      '</section>'+
    '</div>'+
    '<div class="sb-footer" data-sb-footer>'+
      '<span class="sb-hint" data-sb-hint>Hold or tap Tab anytime to inspect live items, K/D, gold, and lane fortifications.</span>'+
      '<div class="sb-actions" data-sb-actions hidden>'+
        '<button type="button" class="sb-play-again" data-sb-restart>Play Again</button>'+
        '<button type="button" data-sb-dismiss>Dismiss</button>'+
      '</div>'+
    '</div>';

  host.append(pill,panel);
  mountParent.append(host);

  const headlineNode=panel.querySelector<HTMLElement>('[data-sb-headline]')!;
  const sublineNode=panel.querySelector<HTMLElement>('[data-sb-subline]')!;
  const blueScoreNode=panel.querySelector<HTMLElement>('[data-sb-blue-score]')!;
  const redScoreNode=panel.querySelector<HTMLElement>('[data-sb-red-score]')!;
  const actionsNode=panel.querySelector<HTMLElement>('[data-sb-actions]')!;
  const hintNode=panel.querySelector<HTMLElement>('[data-sb-hint]')!;
  const rosterContainers=[
    panel.querySelector<HTMLElement>('[data-sb-roster="0"]')!,
    panel.querySelector<HTMLElement>('[data-sb-roster="1"]')!,
  ] as const;
  const fortCountNodes=[
    panel.querySelector<HTMLElement>('[data-sb-structures-count="0"]')!,
    panel.querySelector<HTMLElement>('[data-sb-structures-count="1"]')!,
  ] as const;
  const fortContainers=[
    panel.querySelector<HTMLElement>('[data-sb-forts="0"]')!,
    panel.querySelector<HTMLElement>('[data-sb-forts="1"]')!,
  ] as const;

  const fortRefs:readonly (readonly StructureChipRefs[])[]=([0,1] as const).map(team=>{
    const container=fortContainers[team]!;
    return STRUCTURE_SPECS.map(spec=>{
      const chip=document.createElement('div');
      chip.className='sb-fort-chip';
      chip.dataset['fort']=spec.idSuffix;
      chip.dataset['alive']='true';
      const top=document.createElement('div');
      top.className='sb-fort-top';
      const label=document.createElement('span');
      label.textContent=spec.label;
      const state=document.createElement('strong');
      state.textContent='100%';
      top.append(label,state);
      const bar=document.createElement('div');
      bar.className='sb-fort-bar';
      const fill=document.createElement('i');
      fill.style.width='100%';
      bar.append(fill);
      chip.append(top,bar);
      container.append(chip);
      return {chip,label,state,fill};
    });
  });

  const heroRows=new Map<number,HeroRowRefs>();

  function ensureHeroRow(hero:HeroSnapshot):HeroRowRefs{
    const existing=heroRows.get(hero.id);
    if(existing)return existing;
    const row=document.createElement('div');
    row.className='sb-hero-row';
    row.dataset['heroId']=String(hero.id);

    const identity=document.createElement('div');
    identity.className='sb-hero-id';
    const titleLine=document.createElement('div');
    titleLine.className='sb-hero-name-line';
    const nameNode=document.createElement('strong');
    const badge=document.createElement('span');
    badge.className='sb-you-badge';
    badge.textContent='YOU';
    badge.hidden=true;
    const augWrap=document.createElement('span');
    augWrap.className='sb-augments';
    const augmentBadges:HeroRowRefs['augmentBadges'][number][]=[];
    for(let a=0;a<3;a++){
      const img=document.createElement('img');
      img.className='sb-aug-icon';
      img.width=16;
      img.height=16;
      img.alt='';
      img.hidden=true;
      augWrap.append(img);
      augmentBadges.push({img,lastAugmentId:''});
    }
    titleLine.append(nameNode,badge,augWrap);
    const titleNode=document.createElement('span');
    titleNode.className='sb-hero-title';
    identity.append(titleLine,titleNode);

    const stats=document.createElement('div');
    stats.className='sb-hero-stats';
    const levelNode=document.createElement('span');
    levelNode.className='sb-stat-lv';
    const kdNode=document.createElement('span');
    kdNode.className='sb-stat-kd';
    const goldNode=document.createElement('span');
    goldNode.className='sb-stat-gold';
    stats.append(levelNode,kdNode,goldNode);

    const vitals=document.createElement('div');
    vitals.className='sb-hero-vitals';
    const vitalsBar=document.createElement('div');
    vitalsBar.className='sb-vitals-bar';
    const vitalsBarFill=document.createElement('i');
    const vitalsShieldFill=document.createElement('u');
    vitalsBar.append(vitalsBarFill,vitalsShieldFill);
    const vitalsText=document.createElement('span');
    vitalsText.className='sb-vitals-text';
    vitals.append(vitalsBar,vitalsText);

    const itemsWrap=document.createElement('div');
    itemsWrap.className='sb-hero-items';
    const itemSlots:HeroRowRefs['itemSlots'][number][]=[];
    for(let s=0;s<MAX_ITEM_SLOTS;s++){
      const slot=document.createElement('div');
      slot.className='sb-item-slot';
      slot.dataset['filled']='false';
      const img=document.createElement('img');
      img.width=24;
      img.height=24;
      img.alt='';
      img.hidden=true;
      slot.append(img);
      itemsWrap.append(slot);
      itemSlots.push({slot,img,lastItemId:''});
    }

    row.append(identity,stats,vitals,itemsWrap);
    rosterContainers[hero.team]!.append(row);
    const created:HeroRowRefs={
      row,badge,nameNode,titleNode,levelNode,kdNode,goldNode,
      vitalsBarFill,vitalsShieldFill,vitalsText,itemSlots,augmentBadges,
    };
    heroRows.set(hero.id,created);
    return created;
  }

  let open=false;
  let tabDownAt:number|null=null;
  let openedByCurrentTabPress=false;
  let autoRevealedForTerminal=false;
  let lastStatus:Snapshot['status']='running';
  const abort=new AbortController();

  function setOpen(next:boolean){
    open=next;
    panel.hidden=!open;
    pill.setAttribute('aria-expanded',String(open));
    pill.dataset['active']=String(open);
  }

  function toggle(){
    setOpen(!open);
  }

  pill.addEventListener('click',()=>{
    tabDownAt=null;
    openedByCurrentTabPress=false;
    toggle();
  },{signal:abort.signal});

  panel.querySelector<HTMLButtonElement>('[data-sb-close]')!.addEventListener('click',()=>setOpen(false),{signal:abort.signal});
  panel.querySelector<HTMLButtonElement>('[data-sb-dismiss]')!.addEventListener('click',()=>setOpen(false),{signal:abort.signal});
  panel.querySelector<HTMLButtonElement>('[data-sb-restart]')!.addEventListener('click',()=>{
    setOpen(false);
    options?.onRestart?.();
  },{signal:abort.signal});

  window.addEventListener('keydown',event=>{
    if(event.key==='Tab'&&!event.altKey&&!event.ctrlKey&&!event.metaKey){
      if(isInteractiveInputFocused())return;
      event.preventDefault();
      if(event.repeat)return;
      tabDownAt=performance.now();
      if(!open){
        openedByCurrentTabPress=true;
        setOpen(true);
      }else{
        openedByCurrentTabPress=false;
      }
      return;
    }
    if(event.key==='Escape'&&open&&!document.querySelector('dialog[open]')){
      setOpen(false);
    }
  },{signal:abort.signal});

  window.addEventListener('keyup',event=>{
    if(event.key!=='Tab'||tabDownAt===null)return;
    const heldMs=performance.now()-tabDownAt;
    tabDownAt=null;
    if(openedByCurrentTabPress){
      if(heldMs>=HOLD_TAB_THRESHOLD_MS)setOpen(false);
    }else{
      setOpen(false);
    }
    openedByCurrentTabPress=false;
  },{signal:abort.signal});

  window.addEventListener('blur',()=>{
    if(tabDownAt!==null&&openedByCurrentTabPress){
      setOpen(false);
    }
    tabDownAt=null;
    openedByCurrentTabPress=false;
  },{signal:abort.signal});

  function update(snapshot:Snapshot,playerId:number){
    const player=snapshot.heroes.find(h=>h.id===playerId);
    const playerTeam:TeamId=player?.team??0;

    if(snapshot.status==='running'){
      autoRevealedForTerminal=false;
    }else if(lastStatus==='running'||!autoRevealedForTerminal){
      autoRevealedForTerminal=true;
      if(!options?.captureMode)setOpen(true);
    }
    lastStatus=snapshot.status;

    const result=matchResult(snapshot,playerTeam);
    const outcome=!result?'running':result.label==='VICTORY'?'victory':result.label==='DEFEAT'?'defeat':'draw';
    panel.dataset['outcome']=outcome;
    panel.dataset['compact']=snapshot.heroes.length>6?'true':'false';

    const clockText=formatClock(snapshot.timeSeconds);
    if(result){
      headlineNode.textContent=outcome==='victory'
        ?'VICTORY · ENEMY HEARTWOOD SHATTERED'
        :outcome==='defeat'
          ?'DEFEAT · YOUR HEARTWOOD HAS FALLEN'
          :`${result.label} · FINAL BATTLE SUMMARY`;
      sublineNode.textContent=`${clockText} · ${result.announcement}`;
      actionsNode.hidden=false;
      hintNode.textContent='Match complete. Review final build telemetry or launch a new match.';
    }else{
      headlineNode.textContent='ASHEN FURROW · TACTICAL SCOREBOARD';
      sublineNode.textContent=`${clockText} · Live Lane Telemetry`;
      actionsNode.hidden=true;
      hintNode.textContent='Hold or tap Tab anytime to inspect live items, K/D, gold, and lane fortifications.';
    }

    let blueKills=0,redKills=0,blueGold=0,redGold=0;
    const seenHeroes=new Set<number>();

    for(let i=0;i<snapshot.heroes.length;i++){
      const hero=snapshot.heroes[i]!;
      seenHeroes.add(hero.id);
      if(hero.team===0){blueKills+=hero.kills;blueGold+=hero.gold;}
      else{redKills+=hero.kills;redGold+=hero.gold;}

      const refs=ensureHeroRow(hero);
      const isYou=hero.id===playerId;
      refs.row.dataset['you']=String(isYou);
      refs.row.dataset['alive']=String(hero.alive);
      refs.badge.hidden=!isYou;
      refs.nameNode.textContent=hero.name;
      const def=catalog.heroes[hero.definitionId];
      refs.titleNode.textContent=def?.title??hero.definitionId;
      refs.levelNode.textContent=`Lv ${hero.level}`;
      refs.kdNode.textContent=`${hero.kills} / ${hero.deaths}`;
      refs.goldNode.textContent=formatGold(hero.gold);

      const hpPct=hero.alive&&hero.maxHp>0?Math.max(0,Math.min(100,(hero.hp/hero.maxHp)*100)):0;
      const shieldPct=hero.alive&&hero.shield>0&&hero.maxHp>0?Math.max(0,Math.min(100-hpPct,(hero.shield/hero.maxHp)*100)):0;
      refs.vitalsBarFill.style.width=`${hpPct}%`;
      refs.vitalsShieldFill.style.left=`${hpPct}%`;
      refs.vitalsShieldFill.style.width=`${shieldPct}%`;
      refs.vitalsText.textContent=hero.alive
        ?`HP ${Math.ceil(hero.hp)} / ${hero.maxHp}${hero.shield>0?` (+${Math.ceil(hero.shield)})`:''}`
        :`Respawning ${(Math.max(0,hero.respawnAtTick-snapshot.tick)/catalog.rules.tickRate).toFixed(1)}s`;

      for(let s=0;s<MAX_ITEM_SLOTS;s++){
        const slotRef=refs.itemSlots[s]!;
        const itemId=hero.items[s]??'';
        if(slotRef.lastItemId!==itemId){
          slotRef.lastItemId=itemId;
          if(itemId){
            const item=catalog.items[itemId];
            const icon=paintedEquipmentIconUrl(itemId)??equipmentIconUrl(itemId,'dark');
            slotRef.slot.dataset['filled']='true';
            slotRef.slot.title=item?`${item.name} (${item.cost}g)`:itemId;
            if(icon){
              slotRef.img.src=icon;
              slotRef.img.hidden=false;
            }else{
              slotRef.img.hidden=true;
            }
          }else{
            slotRef.slot.dataset['filled']='false';
            slotRef.slot.title='Empty equipment slot';
            slotRef.img.hidden=true;
          }
        }
      }

      const heroAugments=hero.augments??[];
      for(let a=0;a<refs.augmentBadges.length;a++){
        const augRef=refs.augmentBadges[a]!;
        const augId=heroAugments[a]??'';
        if(augRef.lastAugmentId!==augId){
          augRef.lastAugmentId=augId;
          if(augId&&isAugmentId(augId)){
            const augDef=AUGMENTS[augId];
            augRef.img.src=augmentBadgeUrl(augId)??augmentIconUrl(augId)??'';
            augRef.img.title=`${augDef.name} — ${augDef.summary}`;
            augRef.img.hidden=false;
          }else{
            augRef.img.hidden=true;
          }
        }
      }
    }

    for(const [id,refs] of heroRows){
      if(!seenHeroes.has(id)){
        refs.row.remove();
        heroRows.delete(id);
      }
    }

    blueScoreNode.textContent=`Blue ${blueKills} Kills · ${formatGold(blueGold)}`;
    redScoreNode.textContent=`Red ${redKills} Kills · ${formatGold(redGold)}`;

    for(const team of [0,1] as const){
      const structures=classifyStructuresForTeam(snapshot.entities,team);
      let standing=0;
      for(let i=0;i<STRUCTURE_SPECS.length;i++){
        const ent=structures[i]??null;
        const ref=fortRefs[team]![i]!;
        const alive=Boolean(ent?.alive);
        if(alive)standing++;
        ref.chip.dataset['alive']=String(alive);
        const pct=alive&&ent&&ent.maxHp>0?Math.max(1,Math.round((ent.hp/ent.maxHp)*100)):0;
        ref.fill.style.width=`${pct}%`;
        ref.state.textContent=alive?`${pct}%`:'RAZED';
      }
      fortCountNodes[team]!.textContent=`${standing} / ${STRUCTURE_SPECS.length} Standing`;
    }

    pill.textContent=outcome==='running'
      ?`Tab · Score (${blueKills}:${redKills})`
      :`Tab · ${outcome.toUpperCase()}`;
  }

  return {
    element:host,
    isOpen:()=>open,
    setOpen,
    toggle,
    update,
    dispose(){
      abort.abort();
      heroRows.clear();
      host.remove();
    },
  };
}
