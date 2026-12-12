import {cameraFollowPolicy} from './render/camera-follow.js';
import {entryLightingSearch} from './ui/entry-lighting.js';
import {createBattleAudio,audioPolicyFromSearch} from './audio/battle.js';
import {createUiCues} from './audio/ui-cues.js';
import {getContent} from './content/catalog.js';
import type {AbilitySlot} from './content/types.js';
import {createHeroSelection} from './ui/hero-selection.js';
import {LocalMatch,restoreMatch,type MatchSave} from './save/match.js';
import {createSaveSlot} from './save/storage.js';
import {acquireSaveOwnership,chooseSavedMatch,createSavePanel,SAVE_COMPATIBILITY_ID} from './save/browser.js';
import {createDetourNavigation} from './sim/navigation.js';
import type {SimCommand} from './sim/types.js';
import {createPlayableWorld,MINIMUM_ACCEPTANCE_TICKS} from './render/playable-world.js';
import {FixedClock} from './render/clock.js';
import {createLifetime} from './render/lifetime.js';
import {createControls} from './input/controls.js';
import {createHud} from './ui/hud.js';
import {createGoldReceipt} from './ui/gold-receipt.js';
import {createCombatFeed} from './ui/combat-feed.js';
import {createScoreboard} from './ui/scoreboard.js';
import {createCombatPopups} from './ui/combat-popups.js';
import {createSquadBar} from './ui/squad-bar.js';
import {createAugmentDraft} from './ui/augment-draft.js';
import {KeyboardBindings} from './input/bindings.js';
import {controlsHelp,createKeyboardSettings} from './ui/keyboard-settings.js';

function element<T extends HTMLElement>(id:string):T {const result=document.getElementById(id);if(!result)throw new Error(`Missing ${id}`);return result as T;}
const stage=element<HTMLElement>('stage'),notice=element<HTMLElement>('notice'),hudRoot=element<HTMLElement>('hud'),restart=element<HTMLButtonElement>('restart');
const setupDrawer=document.getElementById('match-setup-drawer') as HTMLDetailsElement|null;
const helpDetails=(typeof document.querySelector==='function'?document.querySelector('footer details'):null) as HTMLDetailsElement|null;
let activeScoreboardClose:(()=>void)|null=null;
const syncDrawerLayout=()=>{
  const ds=document.documentElement?.dataset;
  if(!ds)return;
  ds['setupDrawerOpen']=String(Boolean(setupDrawer?.open));
  ds['helpOpen']=String(Boolean(helpDetails?.open));
};
if(setupDrawer){
  setupDrawer.addEventListener('toggle',()=>{
    if(setupDrawer.open){
      if(helpDetails?.open)helpDetails.open=false;
      activeScoreboardClose?.();
    }
    syncDrawerLayout();
  });
  setupDrawer.addEventListener('keydown',event=>{
    if(event.key==='Escape'){setupDrawer.open=false;event.stopPropagation();return;}
    event.stopPropagation();
  });
}
if(helpDetails){
  helpDetails.addEventListener('toggle',()=>{
    if(helpDetails.open&&setupDrawer?.open)setupDrawer.open=false;
    syncDrawerLayout();
  });
}
stage.addEventListener('pointerdown',()=>{
  let changed=false;
  if(setupDrawer?.open){setupDrawer.open=false;changed=true;}
  if(helpDetails?.open){helpDetails.open=false;changed=true;}
  const shopPanel=hudRoot.querySelector<HTMLDetailsElement>('.shop-panel');
  if(shopPanel?.open)shopPanel.open=false;
  if(changed)syncDrawerLayout();
});
syncDrawerLayout();
const diagnostic=document.getElementById('debug-state');
const showDiagnostic=(value:unknown)=>{if(diagnostic)diagnostic.textContent=JSON.stringify(value,null,2);};
const contentVersion=new URLSearchParams(location.search).get('commands')==='buffer-v1'?12:11;
const cameraPolicy=cameraFollowPolicy(location.search);
let activeCameraPolicy=cameraPolicy;
const bindings=new KeyboardBindings(()=>window.localStorage);
const heroSelection=createHeroSelection(element<HTMLElement>('hero-select'),element<HTMLElement>('hero-choice-details'),getContent(contentVersion),slot=>bindings.label(slot),document.getElementById('opponent-select'),document.getElementById('mode-select'));
const help=element<HTMLElement>('controls-help'),settingsTrigger=element<HTMLButtonElement>('keyboard-settings');
const refreshHelp=()=>{help.textContent=controlsHelp(bindings,activeCameraPolicy==='hold-follow-v1');heroSelection.refresh();};refreshHelp();
let cleanup:()=>void=()=>{};let saveBeforeLeave:()=>void=()=>{};let booting=false;let bootGeneration=0;let soundEnabled=true;
restart.textContent='New match';restart.title='Start a new match and replace the local checkpoint';
async function boot(mode:'prompt'|'new'='prompt'){
  if(booting)return;if(mode==='new'&&setupDrawer)setupDrawer.open=false;notice.setAttribute('data-recovery','false');booting=true;restart.disabled=true;settingsTrigger.disabled=true;heroSelection.setBusy(true);const release=cleanup;cleanup=()=>{};release();showDiagnostic({ready:false,phase:'loading'});Reflect.deleteProperty(window,'mobaClient');notice.hidden=false;notice.textContent='Loading simulation and Three.js assets…';
  const generation=++bootGeneration,abort=new AbortController();
  const current=()=>{if(abort.signal.aborted||generation!==bootGeneration)throw new DOMException('Match loading cancelled.','AbortError');};
  const lifetime=createLifetime();const dispose=()=>{abort.abort();const errors=lifetime.dispose();if(errors.length)console.warn('Client cleanup failed',errors);};cleanup=dispose;
  try{
    const panel=createSavePanel();lifetime.defer(()=>panel.dispose());
    const releaseSave=await acquireSaveOwnership(abort.signal);if(releaseSave)lifetime.defer(releaseSave);
    current();
    const slot=createSaveSlot(()=>contentVersion===12?{getItem:(key:string)=>window.localStorage.getItem(key+'-buffer-v1'),setItem:(key:string,value:string)=>window.localStorage.setItem(key+'-buffer-v1',value),removeItem:(key:string)=>window.localStorage.removeItem(key+'-buffer-v1')}:window.localStorage,SAVE_COMPATIBILITY_ID);
    let saving=releaseSave!==null,saved:MatchSave|undefined,replacePending=false;
    if(saving){
      const read=slot.read();
      if(mode==='new'){
        replacePending=read.status!=='empty';
      }else if(read.status!=='empty'){
        const choice=await chooseSavedMatch(read,abort.signal);current();
        if(choice==='resume'&&read.status==='ready')saved=read.save;
        else if(choice==='preserve')saving=false;
        else replacePending=true;
      }
    }
    if(!saving)releaseSave?.();
    panel.say(saving?'Autosaves every 10 seconds. Only this browser keeps the checkpoint.':'Playing without saving. Any old checkpoint is kept; another tab or browser storage may own it.');
    const heroIdsByTeam=heroSelection.read();
    const response=await fetch(new URL('./sim/nav/lane.navmesh',import.meta.url),{signal:abort.signal});current();
    if(!response.ok)throw new Error(`Navigation asset failed: HTTP ${response.status}`);
    const navBytes=await response.arrayBuffer();current();
    const navigation=await createDetourNavigation(new Uint8Array(navBytes));lifetime.defer(()=>navigation.destroy());current();
    const match=saved?await restoreMatch(saved,navigation,SAVE_COMPATIBILITY_ID,async(tick,total)=>{
      current();
      notice.textContent=`Restoring saved match… ${Math.floor(tick/total*100)}%`;
      await new Promise<void>(resolve=>setTimeout(resolve,0));current();
    }):new LocalMatch({seed:1,contentVersion,heroIdsByTeam,maxMatchSeconds:getContent(contentVersion).rules.maxMatchSeconds,botSeed:1002,botDifficulty:'normal'},navigation,SAVE_COMPATIBILITY_ID);
    current();const sim=match.simulation;
    const audioPolicy=audioPolicyFromSearch(location.search,document.documentElement.dataset['defaultAudio']);
    const sound=createBattleAudio(soundEnabled,audioPolicy);lifetime.defer(()=>sound.dispose());
    const uiCues=typeof createUiCues==='function'?createUiCues(soundEnabled):null;
    if(uiCues)lifetime.defer(()=>uiCues.dispose());
    const soundButton=element<HTMLButtonElement>('sound-toggle');const soundEvents=new AbortController();lifetime.defer(()=>soundEvents.abort());
    soundButton.textContent=soundEnabled?'Sound on':'Sound off';soundButton.setAttribute('aria-pressed',String(soundEnabled));
    soundButton.addEventListener('click',()=>{soundEnabled=!sound.enabled;sound.setEnabled(soundEnabled);uiCues?.setEnabled(soundEnabled);soundButton.textContent=sound.enabled?'Sound on':'Sound off';soundButton.setAttribute('aria-pressed',String(sound.enabled));},{signal:soundEvents.signal});
    window.addEventListener('pointerdown',()=>{void sound.unlock();void uiCues?.unlock();},{signal:soundEvents.signal});
    window.addEventListener('keydown',()=>{void sound.unlock();void uiCues?.unlock();},{signal:soundEvents.signal});
    const rendered=await createPlayableWorld(stage,sim.catalog,{cameraFollow:cameraPolicy,search:entryLightingSearch(location.search,document.documentElement.dataset['defaultLighting'],document.documentElement.dataset['defaultMaterials'],document.documentElement.dataset['defaultScene']),defaultLightingSearch:'?lighting=forest-light-v1',signal:abort.signal});const world=rendered.world;lifetime.defer(()=>world.dispose());current();
    const initialTick=sim.snapshot().tick;activeCameraPolicy=rendered.cameraPolicy;refreshHelp();
    // Recovered historical events must not play again. Live events start with the next real tick.
    let snapshot={...sim.snapshot(),events:[] as ReturnType<typeof sim.snapshot>['events']};const playerId=snapshot.heroes.find(hero=>hero.team===0)?.id;
    if(playerId===undefined)throw new Error('No player hero in snapshot');
    const goldReceipt=createGoldReceipt(playerId);
    const combatFeed=typeof createCombatFeed==='function'?createCombatFeed(playerId):null;
    const scoreboard=typeof createScoreboard==='function'&&stage.parentElement
      ?createScoreboard(stage.parentElement,sim.catalog,{onRestart:()=>void boot('new'),captureMode:new URLSearchParams(location.search).has('capture')})
      :null;
    if(scoreboard){
      activeScoreboardClose=()=>{if(scoreboard.isOpen())scoreboard.setOpen(false);};
      lifetime.defer(()=>{activeScoreboardClose=null;scoreboard.dispose();});
    }
    const searchParams=new URLSearchParams(location.search);
    const combatPopups=typeof createCombatPopups==='function'&&stage.parentElement
      ?createCombatPopups(stage.parentElement,(wx,wy,wz,out)=>'projectToScreen' in world&&typeof world.projectToScreen==='function'?world.projectToScreen(wx,wy,wz,out):false,{captureMode:searchParams.has('capture'),forceEnable:searchParams.get('popups')==='1'})
      :null;
    if(combatPopups)lifetime.defer(()=>combatPopups.dispose());
    const panToWorld=(worldX:number,worldZ:number)=>{if(!settingsOpen){world.setLocked(false);hud.setLocked(false);if('panCamera' in world&&typeof world.panCamera==='function')world.panCamera(worldX,worldZ);world.canvas.focus();}};
    const squadBar=typeof createSquadBar==='function'&&stage.parentElement
      ?createSquadBar(stage.parentElement,sim.catalog,{onFocusAlly:panToWorld,captureMode:searchParams.has('capture')})
      :null;
    if(squadBar)lifetime.defer(()=>squadBar.dispose());
    const augmentDraft=typeof createAugmentDraft==='function'&&stage.parentElement
      ?createAugmentDraft(stage.parentElement,{seed:sim.seed,onChoose:augmentId=>{enqueue({type:'chooseAugment',heroId:playerId,augmentId});world.canvas.focus();},captureMode:searchParams.has('capture')})
      :null;
    if(augmentDraft)lifetime.defer(()=>augmentDraft.dispose());
    const player=()=>{const hero=snapshot.heroes.find(value=>value.id===playerId);if(!hero)throw new Error('Player snapshot missing');return {snapshot,hero};};
    const commands:SimCommand[]=[];let controls:ReturnType<typeof createControls>;lifetime.defer(()=>{controls?.discardQueued?.(commands);commands.length=0;});
    let settingsOpen=false;
    let queuedSlot:AbilitySlot|null=null;
    const enqueue=(command:SimCommand)=>{if(!settingsOpen&&commands.length<32&&snapshot.status==='running'){commands.push(command);return true;}return false;};
    // Activating a HUD skill returns input ownership to the playable canvas, including Escape.
    const readCameraView=()=>{const cs=world.cameraState() as {locked?:boolean;position?:{x:number;z:number}};const fp='focusPoint' in world&&typeof world.focusPoint==='function'?world.focusPoint():(cs.position??player().hero.position);return {x:fp.x,z:fp.z,locked:Boolean(cs.locked)};};
    const hud=createHud(hudRoot,sim.catalog,slot=>{controls.skill(slot);world.canvas.focus();},itemId=>enqueue({type:'buyItem',heroId:playerId,itemId}),locked=>{if(!settingsOpen)world.setLocked(locked);},bindings,goldReceipt,{paintedIcons:true,onPanCamera:panToWorld,heraldText:()=>{const banner=combatFeed?.read(snapshot.timeSeconds).activeBanner??null;return banner?`★ ${banner.headline} — ${banner.detail}`:'';}});
    hud.setLocked(saved?.view.cameraLocked??true);
    lifetime.defer(()=>hud.dispose());
    controls=createControls(world,sim.catalog,player,enqueue,(text,onlyIfCurrent)=>hud.say(text,onlyIfCurrent),()=>{world.setLocked(true);hud.setLocked(true);},bindings,rendered.cameraPolicy==='hold-follow-v1'?held=>world.setFocusHeld(held):undefined,reason=>{uiCues?.notifyDenied(reason);});
    lifetime.defer(()=>controls.dispose());
    const clock=new FixedClock(1/sim.tickRateHz);let previous=performance.now(),animation=0,stopped=false;
    const definition=sim.catalog.heroes[player().hero.definitionId]!;
    const settings=createKeyboardSettings(element<HTMLDialogElement>('keyboard-dialog'),settingsTrigger,bindings,{
      Q:`Skill 1 · ${sim.catalog.abilities[definition.abilities.Q]!.name}`,
      W:`Skill 2 · ${sim.catalog.abilities[definition.abilities.W]!.name}`,
      E:`Skill 3 · ${sim.catalog.abilities[definition.abilities.E]!.name}`,
      R:`Ultimate · ${sim.catalog.abilities[definition.abilities.R]!.name}`,
      attackMove:'Attack-move',stop:'Stop',focusCamera:rendered.cameraPolicy==='hold-follow-v1'?'Hold to follow':'Lock camera',
    },open=>{
      settingsOpen=open;if(audioPolicy==='critical-v1')sound.setPaused(open||document.hidden);uiCues?.setPaused(open||document.hidden);controls.discardQueued?.(commands);commands.length=0;controls.setEnabled(!open&&!document.hidden&&!stopped&&snapshot.status==='running');
      world.leavePointer();clock.reset();previous=performance.now();
    },()=>{refreshHelp();hud.update(snapshot,playerId,queuedSlot,readCameraView());});
    lifetime.defer(()=>settings.dispose());
    const lifecycle=new AbortController();lifetime.defer(()=>lifecycle.abort());
    lifetime.defer(()=>{stopped=true;cancelAnimationFrame(animation);});
    let lastAttemptTick=saved?.tick??0,terminalCleared=false;
    const save=()=>{
      if(!saving)return;
      lastAttemptTick=sim.state.tick;
      try{
        const result=sim.isComplete()?slot.clear():slot.write(match.checkpoint({cameraLocked:world.cameraState().locked}));
        if(result.status==='saved'){
          panel.say(`Saved at ${Math.floor(result.tick/30/60)}:${String(Math.floor(result.tick/30)%60).padStart(2,'0')}. Safe to refresh; choose Continue to return.`);
        }else if(result.status==='cleared'){
          terminalCleared=true;panel.button.disabled=true;panel.say('Match finished. The local checkpoint has been cleared.');
        }else{
          if(result.status==='conflict'||result.status==='invalid'||result.status==='incompatible'||result.status==='limit'){saving=false;panel.button.disabled=true;}
          panel.say(`Not saved (${result.status}). The previous checkpoint is unchanged.${saving?' Use Save match to retry.':''}`);
        }
      }catch(error){saving=false;panel.button.disabled=true;panel.say(`Not saved: ${error instanceof Error?error.message:String(error)} The previous checkpoint is unchanged.`);}
    };
    saveBeforeLeave=save;lifetime.defer(()=>{saveBeforeLeave=()=>{};});
    panel.button.disabled=!saving;panel.button.addEventListener('click',save,{signal:lifecycle.signal});
    document.addEventListener('visibilitychange',()=>{if(audioPolicy==='critical-v1')sound.setPaused(document.hidden||settingsOpen);uiCues?.setPaused(document.hidden||settingsOpen);clock.reset();previous=performance.now();if(document.hidden){controls.discardQueued?.(commands);commands.length=0;controls.setEnabled(false);save();}else controls.setEnabled(!settingsOpen&&!stopped&&snapshot.status==='running');},{signal:lifecycle.signal});
    // Start on the recovered hero even when the saved preference is free camera.
    // A zero-time draw uses the existing camera path without advancing gameplay.
    world.sync(snapshot,playerId);world.draw(0,1);world.setLocked(saved?.view.cameraLocked??true);
    hud.update(snapshot,playerId,queuedSlot,readCameraView());scoreboard?.update(snapshot,playerId);squadBar?.update(snapshot,playerId);augmentDraft?.update(snapshot,playerId);uiCues?.syncSnapshot(snapshot,playerId);notice.hidden=!rendered.fallbackReason;notice.setAttribute('data-recovery',String(Boolean(rendered.fallbackReason)));if(rendered.fallbackReason)notice.textContent=rendered.backend==='canvas2d'?'3D is unavailable. The match can continue in 2D.':'Some visual settings could not load. The match can continue with fallback rendering.';restart.disabled=false;
    window.addEventListener('blur',()=>{controls.discardQueued?.(commands);commands.length=0;},{signal:lifecycle.signal});
    const readMinimumState=()=>({ready:!stopped,backend:rendered.backend,fallbackReason:rendered.fallbackReason,acceptance:{requiredTicks:MINIMUM_ACCEPTANCE_TICKS,initialTick,advancedTicks:snapshot.tick-initialTick,reached:snapshot.tick-initialTick>=MINIMUM_ACCEPTANCE_TICKS},contentVersion,tick:snapshot.tick,status:snapshot.status});
    showDiagnostic(readMinimumState());lifetime.defer(()=>showDiagnostic({ready:false,phase:'disposed'}));
    const frame=(now:number)=>{
      if(stopped)return;
      try{
        const delta=Math.max(0,(now-previous)/1000);previous=now;
        // Background tabs are paused: never drain minutes of hidden simulation on return.
        if(!document.hidden&&!settingsOpen){
          const alpha=clock.advance(delta,()=>{
            if(sim.isComplete())return;
            const issued=commands.splice(0);const results=match.step(issued);
            snapshot=sim.snapshot();
            for(let i=0;i<results.length;i++){
              const res=results[i]!;
              if(res.command.heroId!==playerId||!res.accepted)continue;
              if(res.queued){
                queuedSlot=res.command.type==='cast'?res.command.slot:null;
              }else{
                if(res.command.type==='stop')queuedSlot=null;
                else if((res.command.type==='move'||res.command.type==='attackMove')&&'spawnOrderRipple' in world&&typeof world.spawnOrderRipple==='function'){
                  world.spawnOrderRipple(res.command.point,res.command.type);
                }
              }
            }
            if(queuedSlot!==null){
              const currentHero=player().hero;
              const released=snapshot.events.some(ev=>ev.type==='castStarted'&&ev.heroId===playerId&&ev.slot===queuedSlot);
              if(released||!currentHero.alive||currentHero.stunned||(currentHero.castSlot===null&&!currentHero.basicAttack)){
                queuedSlot=null;
              }
            }
            controls.sync(issued);goldReceipt.consume(snapshot.events,snapshot.timeSeconds);combatFeed?.sync(snapshot,playerId);combatPopups?.sync(snapshot,playerId);world.sync(snapshot,playerId);hud.update(snapshot,playerId,queuedSlot,readCameraView());scoreboard?.update(snapshot,playerId);squadBar?.update(snapshot,playerId);augmentDraft?.update(snapshot,playerId);sound.sync(snapshot,playerId);
            uiCues?.syncResults(results,playerId);uiCues?.syncSnapshot(snapshot,playerId);
            if((sim.isComplete()&&!terminalCleared)||(!sim.isComplete()&&snapshot.tick-lastAttemptTick>=300))save();
            const rejection=results.find(result=>result.command.heroId===playerId&&!result.accepted);
            if(rejection)hud.reject(rejection.reason??'unknown reason');
          });
          const clampedDelta=Math.min(delta,.25);world.draw(clampedDelta,sim.isComplete()?1:alpha);combatPopups?.draw(clampedDelta);
        }else clock.reset();
        showDiagnostic(readMinimumState());animation=requestAnimationFrame(frame);
      }catch(error){if(audioPolicy==='critical-v1')sound.setPaused(true);uiCues?.setPaused(true);stopped=true;notice.setAttribute('data-recovery','false');saving=false;panel.button.disabled=true;settings.dispose();controls.dispose();hud.disable();notice.hidden=false;notice.textContent=`Client stopped: ${error instanceof Error?error.message:String(error)}. The previous checkpoint is unchanged.`;showDiagnostic(readMinimumState());}
    };
    animation=requestAnimationFrame(frame);

    // Explicit read-only, structured diagnostic snapshot for a future real browser smoke.
    Object.defineProperty(window,'mobaClient',{configurable:true,value:{snapshot:()=>sim.snapshot(),state:()=>({...readMinimumState(),lighting:world.lightingState(),materials:world.materialState(),scene:'sceneState' in world?world.sceneState():null,aaaTelemetry:'aaaTelemetry' in world&&typeof world.aaaTelemetry==='function'?world.aaaTelemetry():null,camera:world.cameraState(),pointer:controls.inspectPointer(),effects:world.effectState(),targeting:world.targetingState(),motions:world.motionState(),tick:sim.snapshot().tick,status:sim.status}),panCamera:panToWorld,setCameraLocked:(locked:boolean)=>{if(!settingsOpen){world.setLocked(locked);hud.setLocked(locked);}}}});
    // Commit replacement only after all startup consumers and diagnostics succeed.
    // write() compares the exact originally read bytes; conflicts keep the newer save.
    if(replacePending)save();
  }catch(error){dispose();if(generation!==bootGeneration)return;showDiagnostic({ready:false,phase:'failed',error:error instanceof Error?error.message:String(error)});stage.replaceChildren();hudRoot.replaceChildren();notice.textContent=error instanceof Error?error.message:String(error);notice.hidden=false;restart.disabled=false;}
  finally{if(generation===bootGeneration){booting=false;heroSelection.setBusy(false);}}
}
restart.addEventListener('click',()=>void boot('new'));
window.addEventListener('pagehide',()=>{saveBeforeLeave();++bootGeneration;cleanup();booting=false;});
window.addEventListener('pageshow',event=>{if(event.persisted)void boot('prompt');});
void boot();
