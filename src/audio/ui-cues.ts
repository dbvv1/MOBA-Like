import type {CommandResult,Snapshot} from '../sim/types.js';

export type UiCueKind='level-up'|'respawn-ready'|'purchase-ok'|'purchase-denied';
export type UiDeniedReason='notEnoughGold'|'alreadyOwned'|'unknownItem'|'cooldown'|'mana';

export const UI_CUE_URLS:Readonly<Record<UiCueKind,string>>={
  'level-up':new URL('../../asset-pipeline/ui-event-audio/level-up.wav',import.meta.url).href,
  'respawn-ready':new URL('../../asset-pipeline/ui-event-audio/respawn-ready.wav',import.meta.url).href,
  'purchase-ok':new URL('../../asset-pipeline/ui-event-audio/purchase-ok.wav',import.meta.url).href,
  'purchase-denied':new URL('../../asset-pipeline/ui-event-audio/purchase-denied.wav',import.meta.url).href,
};

export const UI_CUE_LIMITS={
  globalGap:.04,
  perCueGap:{
    'level-up':.25,
    'respawn-ready':.35,
    'purchase-ok':.08,
    'purchase-denied':.18,
  } as Readonly<Record<UiCueKind,number>>,
  maxVoices:4,
} as const;

export interface UiCueDecision {
  kind:UiCueKind;
  trigger:string;
  at:number|null;
  outcome:'played'|'throttled'|'inactive'|'device-unavailable'|'sample-unavailable'|'voice-limit';
}

export function uiCueForCommandResult(result:CommandResult,playerId:number):{kind:'level-up'|'purchase-ok'|'purchase-denied';trigger:string}|null{
  if(result.command.heroId!==playerId)return null;
  if(result.command.type==='buyItem'){
    if(result.accepted)return {kind:'purchase-ok',trigger:`buyItem:${result.command.itemId}`};
    return {kind:'purchase-denied',trigger:`buyItem:${result.reason??'rejected'}`};
  }
  if(result.command.type==='chooseAugment'){
    if(result.accepted)return {kind:'level-up',trigger:`chooseAugment:${result.command.augmentId}`};
    return {kind:'purchase-denied',trigger:`chooseAugment:${result.reason??'rejected'}`};
  }
  if(result.command.type==='cast'&&!result.accepted&&(result.reason==='cooldown'||result.reason==='mana')){
    return {kind:'purchase-denied',trigger:`cast:${result.reason}`};
  }
  return null;
}

const uiSampleBytes=new Map<UiCueKind,Promise<ArrayBuffer>>();
function readUiSample(kind:UiCueKind,url:string):Promise<ArrayBuffer>{
  let pending=uiSampleBytes.get(kind);
  if(!pending){
    pending=fetch(url)
      .then(response=>{
        if(!response.ok)throw new Error(`UI cue unavailable: ${kind}`);
        return response.arrayBuffer();
      })
      .catch(error=>{
        uiSampleBytes.delete(kind);
        throw error;
      });
    uiSampleBytes.set(kind,pending);
  }
  return pending;
}

/** Lightweight local-player UI event cues backed by deterministic CC0 WAV assets. */
export function createUiCues(initiallyEnabled=true){
  let context:AudioContext|null=null;
  let master:GainNode|null=null;
  let enabled=initiallyEnabled;
  let paused=false;
  let disposed=false;
  let loading:Promise<void>|null=null;
  let lastGlobalPlay=-Infinity;
  const lastCuePlay:Record<UiCueKind,number>={
    'level-up':-Infinity,
    'respawn-ready':-Infinity,
    'purchase-ok':-Infinity,
    'purchase-denied':-Infinity,
  };
  let trackedHeroId:number|null=null;
  let trackedTick=-1;
  let previousLevel:number|null=null;
  let previousAlive:boolean|null=null;

  const buffers=new Map<UiCueKind,AudioBuffer>();
  const voices=new Set<AudioBufferSourceNode>();
  const decisions:UiCueDecision[]=[];

  function record(decision:UiCueDecision){
    decisions.push(decision);
    if(decisions.length>64)decisions.shift();
  }

  function stopVoices(){
    for(const voice of voices){
      try{voice.stop();}catch{/* already ended */}
    }
    voices.clear();
  }

  async function unlock(){
    if(disposed||!enabled||typeof AudioContext!=='function')return;
    try{
      if(!context)context=new AudioContext();
      const ctx=context;
      if(!master){
        master=ctx.createGain();
        master.gain.value=.34;
        master.connect(ctx.destination);
      }
      if(ctx.state==='suspended')await ctx.resume();
      if(disposed)return;
      if(!loading){
        const tasks=(Object.entries(UI_CUE_URLS) as Array<[UiCueKind,string]>).map(async([kind,url])=>{
          const bytes=await readUiSample(kind,url);
          if(disposed)return;
          const decoded=await ctx.decodeAudioData(bytes.slice(0));
          if(!disposed)buffers.set(kind,decoded);
        });
        loading=Promise.allSettled(tasks).then(()=>{});
      }
      await loading;
    }catch{/* Audio device failure must never block gameplay. */}
  }

  function play(kind:UiCueKind,trigger:string){
    if(!enabled||disposed||paused){
      record({kind,trigger,at:context?.currentTime??null,outcome:'inactive'});
      return;
    }
    if(!context||!master||context.state!=='running'){
      record({kind,trigger,at:context?.currentTime??null,outcome:'device-unavailable'});
      return;
    }
    const buffer=buffers.get(kind);
    if(!buffer){
      record({kind,trigger,at:context.currentTime,outcome:'sample-unavailable'});
      return;
    }
    const now=context.currentTime;
    if(now-lastGlobalPlay<UI_CUE_LIMITS.globalGap||now-lastCuePlay[kind]<UI_CUE_LIMITS.perCueGap[kind]){
      record({kind,trigger,at:now,outcome:'throttled'});
      return;
    }
    if(voices.size>=UI_CUE_LIMITS.maxVoices){
      record({kind,trigger,at:now,outcome:'voice-limit'});
      return;
    }
    lastGlobalPlay=now;
    lastCuePlay[kind]=now;
    const gain=context.createGain();
    const source=context.createBufferSource();
    source.buffer=buffer;
    const strength=kind==='purchase-denied'?.72:kind==='level-up'?.95:.86;
    const duration=Math.min(buffer.duration,.75);
    gain.gain.setValueAtTime(strength,now);
    gain.gain.setValueAtTime(strength,now+Math.max(0,duration-.02));
    gain.gain.linearRampToValueAtTime(0,now+duration);
    source.connect(gain);
    gain.connect(master);
    voices.add(source);
    source.onended=()=>{
      voices.delete(source);
      source.disconnect();
      gain.disconnect();
    };
    record({kind,trigger,at:now,outcome:'played'});
    source.start(now);
    source.stop(now+duration);
  }

  return {
    unlock,
    get enabled(){return enabled;},
    setEnabled(value:boolean){
      if(disposed)return;
      enabled=value;
      if(!value)stopVoices();
      if(master)master.gain.value=value?.34:0;
      if(value)void unlock();
    },
    setPaused(value:boolean){
      if(disposed)return;
      paused=value;
      if(value)stopVoices();
    },
    notifyDenied(reason:UiDeniedReason){
      play('purchase-denied',`input:${reason}`);
    },
    syncResults(results:readonly CommandResult[],playerId:number){
      for(let i=0;i<results.length;i++){
        const routed=uiCueForCommandResult(results[i]!,playerId);
        if(routed)play(routed.kind,routed.trigger);
      }
    },
    syncSnapshot(snapshot:Snapshot,playerId:number){
      let hero=undefined;
      for(let i=0;i<snapshot.heroes.length;i++){
        const candidate=snapshot.heroes[i]!;
        if(candidate.id===playerId){hero=candidate;break;}
      }
      if(!hero)return;
      if(trackedHeroId!==hero.id||snapshot.tick<trackedTick||previousLevel===null||previousAlive===null){
        trackedHeroId=hero.id;
        trackedTick=snapshot.tick;
        previousLevel=hero.level;
        previousAlive=hero.alive;
        return;
      }
      if(snapshot.tick===trackedTick)return;
      trackedTick=snapshot.tick;
      const wasAlive=previousAlive;
      const wasLevel=previousLevel;
      previousAlive=hero.alive;
      previousLevel=hero.level;
      if(snapshot.status!=='running')return;
      if(!wasAlive&&hero.alive){
        play('respawn-ready','respawn');
      }
      if(hero.level>wasLevel){
        play('level-up',`level:${hero.level}`);
      }
    },
    inspect:()=>({
      enabled,
      paused,
      voices:voices.size,
      loadedSamples:[...buffers.keys()],
      decisions:decisions.map(entry=>({...entry})),
    }),
    dispose(){
      if(disposed)return;
      disposed=true;
      enabled=false;
      if(master)master.gain.value=0;
      stopVoices();
      void context?.close().catch(()=>{});
      context=null;
      master=null;
      buffers.clear();
    },
  };
}
