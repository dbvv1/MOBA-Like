// @vitest-environment jsdom
import {readFile} from 'node:fs/promises';
import * as THREE from 'three';
import {afterEach,describe,expect,it,vi} from 'vitest';
import {Simulation} from '../../src/sim/simulation.js';
import {createDetourNavigation} from '../../src/sim/navigation.js';
import {createControls,type CommandBufferDiscardedEvent} from '../../src/input/controls.js';
import {isInputElement} from '../../src/input/commands.js';
import {battleCue} from '../../src/audio/battle.js';
import {loadTerrainTexturePair} from '../../src/render/terrain-textures.js';
import {createHud} from '../../src/ui/hud.js';
import {createGoldReceipt,GOLD_RECEIPT_LIFETIME_SECONDS} from '../../src/ui/gold-receipt.js';
import {equipmentIconUrl} from '../../src/ui/equipment-icons.js';
import {hero,place} from '../helpers.js';
import type {PresentationEvent,SimCommand} from '../../src/sim/types.js';

// Real baked navigation, Simulation, Controls and HUD. DOM dispatch is CPU evidence,
// not a browser, screen/layout, audio or player-feel acceptance.
const disposers:Array<()=>void>=[];
afterEach(()=>{
  for(const dispose of disposers.splice(0))dispose();
  document.body.replaceChildren();
});

async function stunFixture(trial=true,rPoint=0){
  const navigation=await createDetourNavigation(await readFile('src/sim/nav/lane.navmesh'));
  disposers.push(()=>navigation.destroy());
  const sim=new Simulation({seed:1,contentVersion:12,navigation}),blue=hero(sim,0),red=hero(sim,1);
  place(blue,{x:0,z:0});place(red,{x:5,z:0});
  const root=document.createElement('div'),canvas=document.createElement('canvas');canvas.tabIndex=0;document.body.append(root,canvas);
  const pending:SimCommand[]=[];
  let targeting:string|null=null;
  const hud=createHud(root,sim.catalog,slot=>controls.skill(slot),()=>{},()=>{});
  const say=(text:string,onlyIfCurrent?:string)=>{
    if(onlyIfCurrent!==undefined&&root.querySelector('[data-message]')?.textContent!==onlyIfCurrent)return;
    hud.say(text);
  };
  const controls=createControls(
    {canvas,setTargeting(slot){targeting=slot;},aim:()=>({point:{x:2,z:0},entityId:null}),setPointer(){},leavePointer(){}},
    sim.catalog,
    ()=>({snapshot:sim.snapshot(),hero:sim.snapshot().heroes[0]!}),
    command=>{if(pending.length>=32)return false;pending.push(command);return true;},
    say,
    ()=>{},
    undefined,
    undefined,
    trial,
  );
  disposers.push(()=>{controls.dispose();hud.dispose();});
  function step(extra:SimCommand[]=[]){
    const issued=[...pending.splice(0),...extra];
    const results=sim.step(sim.commandFrame(issued));
    controls.sync(issued);hud.update(sim.snapshot(),blue.id);
    const rejection=results.find(result=>result.command.heroId===blue.id&&!result.accepted);
    if(rejection)hud.reject(rejection.reason!);
    return results;
  }
  function until(tick:number){while(sim.state.tick<tick)step();}
  function cast(key:string){
    canvas.focus();
    canvas.dispatchEvent(new KeyboardEvent('keydown',{key,bubbles:true}));
    canvas.dispatchEvent(new MouseEvent('pointerdown',{button:0,bubbles:true}));
  }
  step([{type:'cast',heroId:red.id,slot:'R',targetId:null,direction:null,point:{x:rPoint,z:0}}]);
  return {
    sim,blue,red,controls,hud,pending,canvas,step,until,cast,
    targeting:()=>targeting,
    message:()=>root.querySelector('[data-message]')!.textContent,
  };
}

async function revalidationFixture({trial=true,lethal=true}={}){
  const navigation=await createDetourNavigation(await readFile('src/sim/nav/lane.navmesh'));
  disposers.push(()=>navigation.destroy());
  const sim=new Simulation({seed:1,contentVersion:12,navigation}),blue=hero(sim,0),red=hero(sim,1);
  place(blue,{x:0,z:0});place(red,{x:5,z:0});if(lethal)red.hp=1;
  const canvas=document.createElement('canvas'),root=document.createElement('div');canvas.tabIndex=0;document.body.append(canvas,root);
  const pending:SimCommand[]=[];
  const hud=createHud(root,sim.catalog,slot=>controls.skill(slot),()=>{},()=>{});
  const say=(text:string,onlyIfCurrent?:string)=>{
    if(onlyIfCurrent!==undefined&&root.querySelector('[data-message]')?.textContent!==onlyIfCurrent)return;
    hud.say(text);
  };
  const controls=createControls(
    {canvas,setTargeting(){},aim:()=>({point:{x:5,z:0},entityId:red.id}),setPointer(){},leavePointer(){}},
    sim.catalog,
    ()=>({snapshot:sim.snapshot(),hero:sim.snapshot().heroes[0]!}),
    command=>{pending.push(command);return true;},
    say,
    ()=>{},
    undefined,
    undefined,
    trial,
  );
  disposers.push(()=>{controls.dispose();hud.dispose();});
  function step(extra:SimCommand[]=[]){
    const issued=[...pending.splice(0),...extra];
    const results=sim.step(sim.commandFrame(issued));
    controls.sync(issued);hud.update(sim.snapshot(),blue.id);
    const rejected=results.find(result=>result.command.heroId===blue.id&&!result.accepted);
    if(rejected)hud.reject(rejected.reason!);
    return results;
  }
  function until(tick:number){while(sim.state.tick<tick)step();}
  function key(value:string){canvas.focus();canvas.dispatchEvent(new KeyboardEvent('keydown',{key:value,bubbles:true}));}
  function click(button=0){canvas.dispatchEvent(new MouseEvent('pointerdown',{button,bubbles:true}));}
  function cast(){key('q');click();}
  click(2);step();until(13);cast();step();
  return {sim,blue,red,hud,controls,step,until,key,click,cast,message:()=>root.querySelector('[data-message]')!.textContent};
}

describe('v12 stunned buffer discard withdraws only its own receipt while preserving state hashes',()=>{
  it('withdraws W only when real R cancels the buffer, and stays clear after recovery',async()=>{
    const f=await stunFixture();f.until(25);f.cast('q');f.step();f.cast('w');
    expect(f.step()[0]).toMatchObject({accepted:true,queued:true});
    expect(f.blue.queuedCommand).toMatchObject({type:'cast',slot:'W'});expect(f.message()).toBe('Command queued.');
    f.step();expect(f.sim.snapshot().heroes[0]!.stunned).toBe(true);expect(f.blue.queuedCommand).toBeUndefined();expect(f.message()).toBe('');
    f.until(80);expect(f.sim.snapshot().heroes[0]!.stunned).toBe(false);expect(f.message()).toBe('');expect(f.blue.cooldowns.W).toBe(0);
    // Exact authoritative v12 state hash preserved unchanged.
    expect(f.sim.finalHash()).toBe('5278d90046e0b73e');
  });

  it('preserves a W released on the same tick before R stuns its landing position',async()=>{
    const f=await stunFixture(true,7);f.until(23);f.cast('q');f.step();f.cast('w');
    expect(f.step()[0]).toMatchObject({accepted:true,queued:true});f.until(27);
    expect(f.blue.queuedCommand).toMatchObject({slot:'W'});expect(f.message()).toBe('Command queued.');
    f.step();const snapshot=f.sim.snapshot();expect(snapshot.heroes[0]!.stunned).toBe(true);expect(f.blue.queuedCommand).toBeUndefined();
    expect(snapshot.events).toContainEqual(expect.objectContaining({type:'castResolved',heroId:f.blue.id,slot:'W'}));
    expect(f.message()).toBe('Command queued.');
  });

  it('preserves the newer real cooldown rejection when the older W is discarded',async()=>{
    const f=await stunFixture();f.until(25);f.cast('q');f.step();f.cast('w');f.cast('q');
    const results=f.step();expect(results[0]).toMatchObject({accepted:true,queued:true});expect(results[1]).toMatchObject({accepted:false,reason:'cooldown'});
    expect(f.message()).toBe('Command rejected: cooldown');f.step();expect(f.blue.queuedCommand).toBeUndefined();expect(f.message()).toBe('Command rejected: cooldown');
  });

  it('does not retract an earlier unbuffered movement receipt or another producer receipt',async()=>{
    const move=await stunFixture();
    move.canvas.dispatchEvent(new MouseEvent('pointerdown',{button:2,bubbles:true}));move.step();
    move.until(28);expect(move.sim.snapshot().heroes[0]!.stunned).toBe(true);expect(move.message()).toBe('Command queued.');

    const external=await stunFixture();external.until(25);external.cast('q');external.step();
    external.step([{type:'cast',heroId:external.blue.id,slot:'W',targetId:null,point:null,direction:{x:1,z:0}}]);
    external.step();expect(external.blue.queuedCommand).toBeUndefined();expect(external.message()).toBe('Command queued.');
  });

  it('keeps the explicit non-trial consumer unchanged when opted out',async()=>{
    const f=await stunFixture(false);f.until(25);f.cast('q');f.step();f.cast('w');f.step();f.step();
    expect(f.blue.queuedCommand).toBeUndefined();expect(f.sim.snapshot().heroes[0]!.stunned).toBe(true);expect(f.message()).toBe('Command queued.');
  });
});

describe('v12 Stop and release revalidation feedback through real consumers',()=>{
  it('withdraws the attack receipt when its target dies before release and preserves finalHash',async()=>{
    const f=await revalidationFixture();f.click(2);expect(f.step()[0]).toMatchObject({accepted:true,queued:true});
    expect(f.message()).toBe('Command queued.');f.step();expect(f.red.alive).toBe(false);
    expect(f.blue.queuedCommand).toMatchObject({type:'attack'});expect(f.message()).toBe('Command queued.');
    f.until(18);expect(f.blue.queuedCommand).toBeUndefined();expect(f.sim.state.diagnostics.rejectionReasons.targetDead).toBe(1);
    expect(f.message()).toBe('');
    f.until(80);expect(f.message()).toBe('');
    expect(f.sim.finalHash()).toBe('89f20b3eadb19a97');
  });

  it('preserves a successfully released attack when the target survives and lets W replace an older attack',async()=>{
    const alive=await revalidationFixture({lethal:false});alive.click(2);expect(alive.step()[0]).toMatchObject({accepted:true,queued:true});alive.until(30);
    expect(alive.red.alive).toBe(true);expect(alive.blue.queuedCommand).toBeUndefined();expect(alive.blue.targetId).toBe(alive.red.id);
    expect(alive.message()).toBe('Command queued.');

    const replaced=await revalidationFixture();replaced.click(2);replaced.step();replaced.key('w');replaced.click();
    expect(replaced.step()[0]).toMatchObject({accepted:true,queued:true});replaced.until(18);
    expect(replaced.blue.cooldowns.W).toBeGreaterThan(0);expect(replaced.message()).toBe('Command queued.');
  });

  it('withdraws a buffered attack only after Stop drops it, while preserving same-tick post-Stop reissues',async()=>{
    const stopped=await revalidationFixture({lethal:false});stopped.click(2);stopped.step();stopped.key('s');
    expect(stopped.message()).toBe('Command queued.');expect(stopped.step()[0]).toMatchObject({accepted:true});
    expect(stopped.blue.queuedCommand).toBeUndefined();expect(stopped.message()).toBe('');

    for(const stopTick of [16,18]){
      const reissued=await revalidationFixture({lethal:false});reissued.click(2);reissued.step();reissued.until(stopTick-1);
      reissued.key('s');reissued.click(2);reissued.step();
      expect(reissued.message()).toBe('Command queued.');
      reissued.until(19);expect(reissued.blue.queuedCommand).toBeUndefined();expect(reissued.blue.targetId).toBe(reissued.red.id);
      expect(reissued.message()).toBe('Command queued.');
    }

    const doubleStop=await revalidationFixture({lethal:false});doubleStop.click(2);doubleStop.step();
    doubleStop.key('s');doubleStop.click(2);doubleStop.key('s');doubleStop.step();
    expect(doubleStop.message()).toBe('');expect(doubleStop.blue.queuedCommand).toBeUndefined();
  });

  it('does not let Stop ownership protection hide a reissued attack failing revalidation later',async()=>{
    const f=await revalidationFixture();f.click(2);f.step();f.key('s');f.click(2);f.step();
    expect(f.red.alive).toBe(false);expect(f.message()).toBe('Command queued.');
    f.until(18);expect(f.message()).toBe('');
  });

  it('consumes authoritative commandBufferDiscarded events directly and produces no battle audio cue',async()=>{
    const f=await stunFixture();
    const discarded:CommandBufferDiscardedEvent={
      type:'commandBufferDiscarded',
      command:{type:'cast',heroId:f.blue.id,slot:'W',targetId:null,point:null,direction:{x:1,z:0}},
      reason:'stunned',
      tick:28,
      ordinal:0,
    };
    expect(battleCue(discarded as unknown as PresentationEvent,f.sim.snapshot(),f.blue.id)).toBeNull();

    // Verify direct commandBufferDiscarded event handling and Stop reissue protection.
    const canvas=document.createElement('canvas');document.body.append(canvas);
    let currentMessage='';
    const queued:SimCommand[]=[];
    let events:PresentationEvent[]=[];
    const controls=createControls(
      {canvas,setTargeting(){},aim:()=>({point:{x:2,z:0},entityId:null}),setPointer(){},leavePointer(){}},
      f.sim.catalog,
      ()=>({snapshot:{...f.sim.snapshot(),events},hero:f.sim.snapshot().heroes[0]!}),
      cmd=>{queued.push(cmd);return true;},
      (text,only)=>{if(only!==undefined&&currentMessage!==only)return;currentMessage=text;},
      ()=>{},
    );
    disposers.push(()=>controls.dispose());
    canvas.dispatchEvent(new MouseEvent('pointerdown',{button:2,bubbles:true}));
    expect(currentMessage).toBe('Command queued.');
    const firstMove=queued[0]!;
    const stopCmd:SimCommand={type:'stop',heroId:f.blue.id};
    canvas.dispatchEvent(new MouseEvent('pointerdown',{button:2,bubbles:true}));
    const reissuedMove=queued[1]!;
    events=[{type:'commandBufferDiscarded',command:structuredClone(firstMove),reason:'stop',tick:2,ordinal:0} as unknown as PresentationEvent];
    controls.sync([firstMove,stopCmd,reissuedMove]);
    expect(currentMessage).toBe('Command queued.');
    controls.sync([reissuedMove,stopCmd]);
    expect(currentMessage).toBe('');
  });
});

describe('aim lifecycle, native UI key protection, AbortSignal terrain cancellation and purified UI modules',()=>{
  it('withdraws unconfirmed aim on blur/death/terminal and dropped pre-step orders via discardQueued',async()=>{
    const f=await stunFixture();
    f.canvas.focus();f.canvas.dispatchEvent(new KeyboardEvent('keydown',{key:'q',bubbles:true}));
    expect(f.targeting()).toBe('Q');expect(f.message()).toContain('left-click');
    window.dispatchEvent(new Event('blur'));
    expect(f.targeting()).toBeNull();expect(f.message()).toBe('');

    f.cast('q');expect(f.message()).toBe('Command queued.');
    f.controls.discardQueued(f.pending);f.pending.length=0;
    expect(f.message()).toBe('');

    f.canvas.focus();f.canvas.dispatchEvent(new KeyboardEvent('keydown',{key:'a',bubbles:true}));
    expect(f.message()).toContain('Attack-move');
    f.blue.alive=false;f.blue.hp=0;f.controls.sync();
    expect(f.message()).toBe('');
  });

  it('protects descendants inside native UI elements in isInputElement',()=>{
    const button=document.createElement('button'),span=document.createElement('span');
    button.append(span);
    const link=document.createElement('a');link.href='/';const icon=document.createElement('i');link.append(icon);
    expect(isInputElement(span)).toBe(true);
    expect(isInputElement(icon)).toBe(true);
    expect(isInputElement(document.createElement('canvas'))).toBe(false);
  });

  it('stops terrain texture pair loading on AbortSignal without requesting forest texture',async()=>{
    const controller=new AbortController(),created:THREE.Texture[]=[];
    const load=vi.fn(async()=>{
      const texture=new THREE.Texture();vi.spyOn(texture,'dispose');
      created.push(texture);controller.abort();return texture;
    });
    expect(await loadTerrainTexturePair({road:'road',forest:'forest'},load,controller.signal)).toBeUndefined();
    expect(load).toHaveBeenCalledTimes(1);
    expect(created[0]!.dispose).toHaveBeenCalledTimes(1);
  });

  it('computes player gold receipts and equipment SVG icon URLs deterministically',async()=>{
    const f=await stunFixture();
    const receipt=createGoldReceipt(f.blue.id);
    const batch:PresentationEvent[]=[
      {type:'goldAwarded',tick:5,ordinal:0,recipientId:f.blue.id,targetId:f.red.id,amount:300,position:{x:0,z:0},reason:'heroKill'},
    ];
    receipt.consume(batch,10);
    expect(receipt.read(10)).toBe('+300 gold · Hero kill');
    receipt.consume(batch,10.5);
    expect(receipt.read(10+GOLD_RECEIPT_LIFETIME_SECONDS-.01)).toBe('+300 gold · Hero kill');
    expect(receipt.read(10+GOLD_RECEIPT_LIFETIME_SECONDS)).toBe('');

    for(const itemId of ['sunsteel_blade','warden_plate','wayfarer_boots']){
      expect(equipmentIconUrl(itemId,'dark')).toMatch(/(\.svg$|^data:image\/svg\+xml)/);
    }
    expect(equipmentIconUrl('unknown_future_item')).toBeNull();
  });
});
