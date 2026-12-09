import {existsSync,statSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {afterEach,describe,expect,it,vi} from 'vitest';
import {Simulation} from '../../src/sim/simulation.js';
import {UI_CUE_LIMITS,UI_CUE_URLS,uiCueForCommandResult} from '../../src/audio/ui-cues.js';

const navigation={
  closestPoint:(point:{x:number;z:number})=>({...point}),
  findPath:(start:{x:number;z:number},end:{x:number;z:number})=>({success:true,points:[start,end],reason:null}),
};

afterEach(()=>{
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('UI event audio semantic routing, deterministic WAV assets, throttling & lifecycle',()=>{
  it('connects all four verified deterministic WAV assets from asset-pipeline/ui-event-audio',()=>{
    for(const [kind,href] of Object.entries(UI_CUE_URLS)){
      const path=fileURLToPath(href);
      expect(existsSync(path),`missing WAV asset for ${kind}: ${path}`).toBe(true);
      expect(statSync(path).size).toBeGreaterThan(1000);
      expect(path.endsWith(`${kind}.wav`)).toBe(true);
    }
  });

  it('routes local-player purchase-ok and gold/mana/cooldown rejections while ignoring AI commands',()=>{
    const playerId=9,botId=10;
    expect(uiCueForCommandResult({
      command:{type:'buyItem',heroId:playerId,itemId:'wayfarer_boots'},
      accepted:true,
      reason:null,
    },playerId)).toEqual({kind:'purchase-ok',trigger:'buyItem:wayfarer_boots'});

    expect(uiCueForCommandResult({
      command:{type:'buyItem',heroId:playerId,itemId:'sunsteel_blade'},
      accepted:false,
      reason:'notEnoughGold',
    },playerId)).toEqual({kind:'purchase-denied',trigger:'buyItem:notEnoughGold'});

    expect(uiCueForCommandResult({
      command:{type:'cast',heroId:playerId,slot:'Q',targetId:null,direction:{x:1,z:0},point:null},
      accepted:false,
      reason:'cooldown',
    },playerId)).toEqual({kind:'purchase-denied',trigger:'cast:cooldown'});

    expect(uiCueForCommandResult({
      command:{type:'cast',heroId:playerId,slot:'E',targetId:null,direction:null,point:{x:2,z:0}},
      accepted:false,
      reason:'mana',
    },playerId)).toEqual({kind:'purchase-denied',trigger:'cast:mana'});

    // AI commands and non-resource rejections stay silent.
    expect(uiCueForCommandResult({
      command:{type:'buyItem',heroId:botId,itemId:'wayfarer_boots'},
      accepted:true,
      reason:null,
    },playerId)).toBeNull();
    expect(uiCueForCommandResult({
      command:{type:'move',heroId:playerId,point:{x:0,z:0}},
      accepted:false,
      reason:'stunned',
    },playerId)).toBeNull();
  });

  it('plays level-up, respawn-ready, purchase-ok, and purchase-denied with independent throttling, mute sync, and zero-leak dispose',async()=>{
    vi.resetModules();
    const {createUiCues:freshCreateUiCues}=await import('../../src/audio/ui-cues.js');
    let clock=0;
    const played:Array<{file:string;at:number}>=[];
    const contexts:any[]=[];
    let pendingDelayedResolve:((buf:ArrayBuffer)=>void)|null=null;
    let holdRespawn=false;

    class FakeAudioContext {
      state='running';
      destination={};
      masterGain=0;
      get currentTime(){return clock;}
      constructor(){contexts.push(this);}
      async resume(){this.state='running';}
      async close(){this.state='closed';}
      async decodeAudioData(bytes:ArrayBuffer){
        return {duration:.25,file:new TextDecoder().decode(bytes)};
      }
      createGain(){
        const ctx=this;
        const node:any={
          gain:{
            _v:0,
            get value(){return this._v;},
            set value(v:number){this._v=v;ctx.masterGain=v;},
            setValueAtTime(){},
            linearRampToValueAtTime(){},
          },
          connect(){},
          disconnect(){},
        };
        return node;
      }
      createBufferSource(){
        const src:any={
          buffer:null,
          onended:null,
          stopped:false,
          connect(){},
          disconnect(){},
          start(at:number){played.push({file:src.buffer.file,at});},
          stop(){src.stopped=true;src.onended?.();},
        };
        return src;
      }
    }

    vi.stubGlobal('AudioContext',FakeAudioContext);
    vi.stubGlobal('fetch',vi.fn(async(url:string)=>{
      const file=String(url).split('/').at(-1)!;
      if(holdRespawn&&file==='respawn-ready.wav'){
        return {ok:true,arrayBuffer:()=>new Promise<ArrayBuffer>(resolve=>{pendingDelayedResolve=resolve;})};
      }
      return new Response(file);
    }));

    const sim=new Simulation({seed:1,contentVersion:11,navigation});
    const base=sim.snapshot(),player=base.heroes[0]!,enemy=base.heroes[1]!;
    const cues=freshCreateUiCues(true);
    await cues.unlock();
    expect(cues.inspect().loadedSamples).toHaveLength(4);

    // Initial snapshot establishes baseline without fabricating level-up or respawn-ready.
    cues.syncSnapshot(base,player.id);
    expect(played).toHaveLength(0);

    // Enemy level-up does NOT trigger player level-up cue; local multi-level jump triggers once.
    clock=1;
    cues.syncSnapshot({...base,tick:1,heroes:[player,{...enemy,level:3}]},player.id);
    expect(played).toHaveLength(0);

    clock=2;
    cues.syncSnapshot({...base,tick:2,heroes:[{...player,level:3},enemy]},player.id);
    expect(played.at(-1)).toEqual({file:'level-up.wav',at:2});

    // Death -> alive respawn transition triggers respawn-ready once.
    clock=3;
    cues.syncSnapshot({...base,tick:3,heroes:[{...player,level:3,alive:false},enemy]},player.id);
    expect(played).toHaveLength(1);
    clock=4;
    cues.syncSnapshot({...base,tick:4,heroes:[{...player,level:3,alive:true},enemy]},player.id);
    expect(played.at(-1)).toEqual({file:'respawn-ready.wav',at:4});

    // Purchase accepted -> purchase-ok.wav
    clock=5;
    cues.syncResults([{command:{type:'buyItem',heroId:player.id,itemId:'wayfarer_boots'},accepted:true,reason:null}],player.id);
    expect(played.at(-1)).toEqual({file:'purchase-ok.wav',at:5});

    // Denied spam inside perCueGap (0.18s) is throttled; after gap it plays again.
    clock=6;
    cues.notifyDenied('cooldown');
    expect(played.at(-1)).toEqual({file:'purchase-denied.wav',at:6});
    clock=6.05;
    cues.notifyDenied('mana');
    cues.syncResults([{command:{type:'buyItem',heroId:player.id,itemId:'sunsteel_blade'},accepted:false,reason:'notEnoughGold'}],player.id);
    expect(played.filter(p=>p.file==='purchase-denied.wav')).toHaveLength(1);
    expect(cues.inspect().decisions.at(-1)?.outcome).toBe('throttled');

    clock=6+UI_CUE_LIMITS.perCueGap['purchase-denied']+.02;
    cues.syncResults([{command:{type:'buyItem',heroId:player.id,itemId:'sunsteel_blade'},accepted:false,reason:'notEnoughGold'}],player.id);
    expect(played.filter(p=>p.file==='purchase-denied.wav')).toHaveLength(2);

    // Mute and pause suppress playback; unmute restores playback.
    cues.setEnabled(false);
    expect(cues.enabled).toBe(false);
    clock=8;
    cues.notifyDenied('cooldown');
    expect(cues.inspect().decisions.at(-1)?.outcome).toBe('inactive');

    cues.setEnabled(true);
    cues.setPaused(true);
    clock=9;
    cues.notifyDenied('cooldown');
    expect(cues.inspect().decisions.at(-1)?.outcome).toBe('inactive');
    cues.setPaused(false);
    clock=10;
    cues.notifyDenied('cooldown');
    expect(played.at(-1)).toEqual({file:'purchase-denied.wav',at:10});

    // Dispose closes AudioContext and ignores any subsequent calls.
    cues.dispose();
    cues.dispose();
    expect(contexts[0].state).toBe('closed');
    clock=12;
    cues.notifyDenied('mana');
    expect(played.at(-1)?.at).toBe(10);

    // Late download completion after dispose does not decode into dead context.
    vi.resetModules();
    holdRespawn=true;
    const {createUiCues:lateCreate}=await import('../../src/audio/ui-cues.js');
    const late=lateCreate(true);
    const pendingUnlock=late.unlock();
    await vi.waitFor(()=>expect(pendingDelayedResolve).not.toBeNull());
    late.dispose();
    (pendingDelayedResolve as unknown as (buf:ArrayBuffer)=>void)(new TextEncoder().encode('respawn-ready.wav').buffer);
    await pendingUnlock;
    expect(late.inspect().loadedSamples).toHaveLength(0);
  });
});
