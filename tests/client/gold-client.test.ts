// @vitest-environment jsdom
import {readFile} from 'node:fs/promises';
import ts from 'typescript';
import {afterEach,describe,expect,it,vi} from 'vitest';
import {getContent} from '../../src/content/catalog.js';
import {LocalMatch} from '../../src/save/match.js';
import {FixedClock} from '../../src/render/clock.js';
import {createLifetime} from '../../src/render/lifetime.js';
import {cameraFollowPolicy} from '../../src/render/camera-follow.js';
import {entryLightingSearch} from '../../src/ui/entry-lighting.js';
import {audioPolicyFromSearch} from '../../src/audio/battle.js';
import {createHud} from '../../src/ui/hud.js';
import {createGoldReceipt} from '../../src/ui/gold-receipt.js';
import type {SimCommand} from '../../src/sim/types.js';
import {place} from '../helpers.js';

const navigation={closestPoint:(point:{x:number;z:number})=>({...point}),findPath:(from:{x:number;z:number},to:{x:number;z:number})=>({success:true,points:[from,to],reason:null}),destroy(){}};

async function host(){
  document.body.innerHTML=['stage','notice','hud','restart','hero-select','hero-choice-details','sound-toggle','controls-help','keyboard-settings','keyboard-dialog','debug-state'].map(id=>`<div id="${id}"></div>`).join('');
  let hidden=false;
  Object.defineProperty(document,'hidden',{configurable:true,get:()=>hidden});
  let now=0;
  const frames=new Map<number,(time:number)=>void>();
  let nextFrame=0;
  let match:LocalMatch|undefined;
  let enqueue:((command:SimCommand)=>void)|undefined;
  class CapturedMatch extends LocalMatch{
    constructor(...args:ConstructorParameters<typeof LocalMatch>){super(...args);match=this;}
  }
  const world={setLocked(){},lightingState:()=>({}),materialState:()=>({configured:'baseline',active:'baseline'}),leavePointer(){},cameraState:()=>({locked:true}),sync(){},draw(){},effectState:()=>({}),targetingState:()=>({}),motionState:()=>({}),dispose(){}};
  const sound={enabled:true,setEnabled(value:boolean){sound.enabled=value;},dispose(){},unlock:async()=>{},sync(){},setPaused(){}};
  const panel={button:document.createElement('button'),say(){},dispose(){}};
  const bindings={
    cameraFollowPolicy,entryLightingSearch,audioPolicyFromSearch,getContent,
    LocalMatch:CapturedMatch,restoreMatch:async()=>{throw new Error('No saved match in this test');},
    createSaveSlot:()=>({read:()=>({status:'empty'}),write:()=>({status:'unavailable'}),clear:()=>({status:'unavailable'})}),
    acquireSaveOwnership:async()=>null,chooseSavedMatch:async()=> 'new',createSavePanel:()=>panel,SAVE_COMPATIBILITY_ID:'test-rules',
    createDetourNavigation:async()=>navigation,
    createPlayableWorld:async()=>({world,backend:'three-webgl2',fallbackReason:'',cameraPolicy:'baseline'}),
    MINIMUM_ACCEPTANCE_TICKS:300,FixedClock,createLifetime,
    createControls:(_world:unknown,_catalog:unknown,_player:unknown,enqueueCommand:(command:SimCommand)=>void)=>{enqueue=enqueueCommand;return {sync(){},discardQueued(){},setEnabled(){},skill(){},dispose(){},inspectPointer(){}};},
    createHud,createGoldReceipt,createUiCues:()=>null,KeyboardBindings:class{label(value:string){return value;}},controlsHelp:()=>'',createKeyboardSettings:()=>({dispose(){}}),
    createHeroSelection:()=>({read:()=>[['veyra'],['veyra']] as [string[],string[]],setBusy(){},refresh(){}}),
    createBattleAudio:()=>sound,window,document,location,performance:{now:()=>now},
    requestAnimationFrame:(callback:(time:number)=>void)=>{frames.set(++nextFrame,callback);return nextFrame;},
    cancelAnimationFrame:(id:number)=>{frames.delete(id);},
    fetch:async()=>({ok:true,status:200,arrayBuffer:async()=>new ArrayBuffer(1)}),
    SOURCE_URL:'http://localhost/src/client.ts',
  };
  const source=await readFile('src/client.ts','utf8');
  const executable=ts.transpileModule(source.replace(/^import .*;\r?\n/gm,'').replaceAll('import.meta.url','SOURCE_URL'),{compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.ESNext}}).outputText;
  new Function(...Object.keys(bindings),executable)(...Object.values(bindings));
  const runFrame=(deltaMs:number)=>{
    now+=deltaMs;
    const entry=[...frames.entries()].at(-1);if(!entry)throw new Error('No animation frame scheduled');
    frames.delete(entry[0]);entry[1](now);
  };
  await vi.waitFor(()=>{if(!window.mobaClient)throw new Error(`boot failed: ${document.getElementById('notice')?.textContent}`);expect(frames.size).toBe(1);});
  const setHidden=(value:boolean)=>{hidden=value;};
  return {match:()=>{if(!match)throw new Error('No match');return match;},enqueue:()=>{if(!enqueue)throw new Error('No control enqueue');return enqueue;},runFrame,setHidden,restart:()=>document.getElementById('restart')!.dispatchEvent(new Event('click')),q:(selector:string)=>document.querySelector<HTMLElement>(selector)!};
}

function armKill(app:Awaited<ReturnType<typeof host>>){
  const sim=app.match().simulation,player=sim.getHero(0,0)!,enemy=sim.getHero(1,0)!;
  place(player,{x:0,z:0});place(enemy,{x:1,z:0});enemy.hp=1;
  enemy.stats={...enemy.stats,moveSpeed:0,manaRegen:0};enemy.mana=0;
  app.enqueue()({type:'attack',heroId:player.id,targetId:enemy.id});
  return {sim,player,enemy};
}

afterEach(()=>{window.dispatchEvent(new Event('pagehide'));document.body.replaceChildren();});

describe('client gold receipt follows real steps, not one rendered frame',()=>{
  it('keeps a tick-8 award readable across multi-step frames, freezes while hidden, and clears on restart',async()=>{
    const app=await host(),{sim,enemy}=armKill(app);
    app.runFrame(250);app.runFrame(250);
    expect(enemy.alive).toBe(false);
    expect(sim.snapshot().events.some(event=>event.type==='goldAwarded')).toBe(false);
    expect(app.q('[data-gold-receipt]').textContent).toBe('+300 gold · Hero kill');
    const tickBefore=sim.snapshot().tick;
    app.setHidden(true);app.runFrame(5000);
    expect(sim.snapshot().tick).toBe(tickBefore);
    expect(app.q('[data-gold-receipt]').textContent).toBe('+300 gold · Hero kill');
    app.setHidden(false);
    for(let frame=0;frame<11;frame++)app.runFrame(250);
    expect(app.q('[data-gold-receipt]').textContent).toBe('');

    const {sim:oldSim}=armKill(app);
    app.runFrame(250);app.runFrame(250);
    app.restart();
    await vi.waitFor(()=>{expect(app.match().simulation).not.toBe(oldSim);});
    expect(app.q('[data-gold-receipt]').textContent).toBe('');
  });
});
