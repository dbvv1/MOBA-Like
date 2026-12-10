import type {AbilitySlot} from '../content/types.js';
import type {PresentationEvent,Snapshot} from '../sim/types.js';

export type BattleCueSemantic='default'|'skill-q'|'skill-w'|'skill-e'|'skill-r'|'hero-kill'|'structure-fall';
export type BattleCue={
  kind:'swing'|'cast'|'hit'|'shield';
  strength:number;
  pan:number;
  skillSlot?:AbilitySlot;
  semantic?:Exclude<BattleCueSemantic,'default'>;
};
type SampleKind=BattleCue['kind']|'skill-q'|'skill-w';

export interface CueVoiceProfile {
  semantic:BattleCueSemantic;
  playbackRate:number;
  filterType:BiquadFilterType|null;
  filterHz:number|null;
  filterQ:number;
  filterGainDb:number;
}

const COPRIME_PITCH_BINS=[-0.032,-0.015,0,0.016,0.031] as const;

/**
 * Deterministic 5-bin coprime pitch micro-variation (`index = (stepIndex * 3) % 5`).
 * Because gcd(3, 5) === 1, adjacent triggers never select the same pitch bin.
 */
export function coprimePitchDetune(stepIndex:number):number{
  const step=Math.trunc(stepIndex);
  const index=(((step*3)%5)+5)%5;
  return COPRIME_PITCH_BINS[index]!;
}

/** Cosmetic routing only: no hit inferred from an attack or a disappearing projectile. */
export function battleCue(event:PresentationEvent,snapshot:Snapshot,playerId:number):BattleCue|null{
  if(event.type==='minionDied')return null; // no invented minion death sound
  const player=snapshot.heroes.find(hero=>hero.id===playerId);if(!player)return null;
  if(event.type==='goldAwarded'){
    if(event.reason==='structureLastHit'){
      const distance=Math.hypot(event.position.x-player.position.x,event.position.z-player.position.z);
      if(distance>28&&event.recipientId!==playerId)return null;
      const strength=Math.max(.38,1-Math.min(distance,28)/36);
      const pan=Math.max(-.8,Math.min(.8,(event.position.x-player.position.x)/16));
      return {kind:'hit',strength:Math.min(1,strength*.98),pan,semantic:'structure-fall'};
    }
    if(event.reason!=='heroKill')return null;
    const distance=Math.hypot(event.position.x-player.position.x,event.position.z-player.position.z);
    if(distance>24&&event.recipientId!==playerId&&event.targetId!==playerId)return null;
    const strength=Math.max(.32,1-Math.min(distance,24)/32);
    const pan=Math.max(-.8,Math.min(.8,(event.position.x-player.position.x)/16));
    return {kind:'hit',strength:Math.min(1,strength*.95),pan,semantic:'hero-kill'};
  }
  if(event.type==='heroDamaged'&&event.abilityId===null&&snapshot.events.some(hit=>hit.type==='basicAttackHit'&&hit.sourceId===event.sourceId&&hit.targetId===event.targetId))return null;
  const id=event.type==='heroDamaged'||event.type==='basicAttackHit'?event.targetId:'heroId'in event?event.heroId:event.sourceId;
  const source=event.type==='basicAttackHit'?{position:event.position,kind:snapshot.entities.find(entity=>entity.id===id)?.kind??'minion'}:snapshot.entities.find(entity=>entity.id===id);if(!source)return null;
  const distance=Math.hypot(source.position.x-player.position.x,source.position.z-player.position.z);
  if(distance>24)return null;
  const strength=Math.max(.12,1-distance/30),pan=Math.max(-.8,Math.min(.8,(source.position.x-player.position.x)/16));
  if(event.type==='castResolved'&&event.action!=='basicAttack'){
    const semantic:BattleCue['semantic']=event.slot==='Q'?'skill-q':event.slot==='W'?'skill-w':event.slot==='E'?'skill-e':'skill-r';
    return {kind:'cast',strength,pan,skillSlot:event.slot,semantic};
  }
  if(event.type==='basicAttackHit')return {kind:event.hpDamage>0?'hit':'shield',strength:strength*(event.sourceId===playerId?.85:source.kind==='hero'?.65:.2),pan};
  if(event.type==='heroDamaged')return {kind:event.hpDamage>0?'hit':'shield',strength:strength*(event.hpDamage>0?.8:.4),pan};
  if(event.type==='basicAttack'&&source.kind==='hero')return {kind:'swing',strength:strength*.45,pan};
  return null;
}

const soundUrls={
  swing:new URL('../../assets/audio/battle/swing.ogg',import.meta.url).href,
  cast:new URL('../../assets/audio/battle/cast.ogg',import.meta.url).href,
  hit:new URL('../../assets/audio/battle/hit.ogg',import.meta.url).href,
  shield:new URL('../../assets/audio/battle/shield.ogg',import.meta.url).href,
};
const skillSoundUrls={
  'skill-q':new URL('../../assets/audio/battle/skill-q.ogg',import.meta.url).href,
  'skill-w':new URL('../../assets/audio/battle/skill-w.ogg',import.meta.url).href,
};

export function sampleForCue(cue:BattleCue,policy:AudioPolicy):SampleKind {
  return policy==='critical-v1'&&cue.kind==='cast'&&(cue.skillSlot==='Q'||cue.skillSlot==='W')
    ?(cue.skillSlot==='Q'?'skill-q':'skill-w')
    :cue.kind;
}

export function voiceProfileForCue(cue:BattleCue,policy:AudioPolicy):CueVoiceProfile{
  if(policy!=='critical-v1')return {semantic:'default',playbackRate:1,filterType:null,filterHz:null,filterQ:1,filterGainDb:0};
  if(cue.semantic==='hero-kill'){
    return {semantic:'hero-kill',playbackRate:1.18,filterType:'peaking',filterHz:1650,filterQ:1.4,filterGainDb:4};
  }
  if(cue.semantic==='structure-fall'){
    return {semantic:'structure-fall',playbackRate:.68,filterType:'lowpass',filterHz:620,filterQ:1.35,filterGainDb:0};
  }
  if(cue.kind==='cast'){
    switch(cue.skillSlot){
      case 'Q':return {semantic:'skill-q',playbackRate:1.16,filterType:'highshelf',filterHz:2400,filterQ:.9,filterGainDb:3.5};
      case 'W':return {semantic:'skill-w',playbackRate:1.02,filterType:'bandpass',filterHz:1150,filterQ:.85,filterGainDb:0};
      case 'E':return {semantic:'skill-e',playbackRate:.88,filterType:'lowpass',filterHz:1350,filterQ:1,filterGainDb:0};
      case 'R':return {semantic:'skill-r',playbackRate:.74,filterType:'lowpass',filterHz:780,filterQ:1.25,filterGainDb:0};
    }
  }
  return {semantic:'default',playbackRate:1,filterType:null,filterHz:null,filterQ:1,filterGainDb:0};
}

// Immutable page-owned downloads survive match restarts. A match owns its
// AudioContext/voices, not the shared HTTP transport. No abandoned-request errors
// are manufactured when Restart is clicked during the first audio gesture.
const sampleBytes=new Map<SampleKind,Promise<ArrayBuffer>>();
function readSample(kind:SampleKind,url:string){
  let pending=sampleBytes.get(kind);
  if(!pending){pending=fetch(url).then(response=>{if(!response.ok)throw new Error('Battle audio unavailable');return response.arrayBuffer();}).catch(error=>{sampleBytes.delete(kind);throw error;});sampleBytes.set(kind,pending);}
  return pending;
}
export type AudioPolicy='baseline'|'critical-v1';
export function audioPolicyFromSearch(search:string):AudioPolicy {
  const values=new URLSearchParams(search).getAll('audio');
  return values.length===1&&values[0]==='critical-v1'?'critical-v1':'baseline';
}
export const CRITICAL_AUDIO_LIMITS={gap:.025,maxAhead:.1,maxPending:4,maxVoices:8,maxEventAgeTicks:3} as const;
export interface AudioDecision {
  key:string;
  kind:BattleCue['kind'];
  sample?:SampleKind;
  semantic?:BattleCueSemantic;
  playbackRate?:number;
  critical:boolean;
  receivedAt:number|null;
  plannedAt:number|null;
  reason:string;
}
const priority={hit:4,shield:3,cast:2,swing:1};
function landmarkWeight(cue:BattleCue):number{
  return cue.semantic==='structure-fall'?.55:cue.semantic==='hero-kill'?.5:0;
}
function criticalEvent(event:PresentationEvent,playerId:number){
  if(event.type==='goldAwarded'){
    if(event.reason==='heroKill')return event.recipientId===playerId||event.targetId===playerId;
    if(event.reason==='structureLastHit')return event.recipientId===playerId||event.targetId===playerId;
    return false;
  }
  return event.type==='castResolved'?event.action!=='basicAttack'&&event.heroId===playerId:
    (event.type==='basicAttackHit'||event.type==='heroDamaged')&&(event.sourceId===playerId||event.targetId===playerId);
}

type DetunableVoice='swing'|'hit'|'skill-q';
function detunableVoiceKey(cue:BattleCue,profile:CueVoiceProfile):DetunableVoice|null{
  if(profile.semantic==='skill-q')return 'skill-q';
  if(cue.kind==='swing'&&profile.semantic==='default')return 'swing';
  if(cue.kind==='hit'&&profile.semantic==='default')return 'hit';
  return null;
}

/** Licensed sample palette. Audio unlock is gesture-only; it cannot stop the game. */
export function createBattleAudio(initiallyEnabled=true,policy:AudioPolicy='baseline'){
  let context:AudioContext|null=null,master:GainNode|null=null;
  let enabled=initiallyEnabled,disposed=false,lastTick=-1,lastOrdinal=-1,lastSound=-Infinity;
  let paused=false;
  // Step 4 mod 5 selects the neutral 0-detune bin first, then cycles all 4 non-zero
  // coprime bins on repeated triggers without ever repeating adjacent bins.
  const voiceSteps:Record<DetunableVoice,number>={swing:4,hit:4,'skill-q':4};
  const decisions:AudioDecision[]=[],scheduled=new Map<AudioBufferSourceNode,{at:number;decision:AudioDecision}>();
  function record(decision:AudioDecision){decisions.push(decision);if(decisions.length>64)decisions.shift();}
  function cancel(reason:string){
    for(const [voice,entry] of scheduled){
      if(entry.at>(context?.currentTime??Infinity))record({...entry.decision,reason,plannedAt:entry.at});
      try{voice.stop();}catch{/* already ended */}
    }
    scheduled.clear();lastSound=-Infinity;
  }
  let loading:Promise<void>|null=null;
  const buffers=new Map<SampleKind,AudioBuffer>(),voices=new Set<AudioBufferSourceNode>();
  async function unlock(){
    if(disposed||!enabled)return;
    try{
      if(!context){
        context=new AudioContext();
        if(policy==='critical-v1'&&typeof context.addEventListener==='function'){
          context.addEventListener('statechange',()=>{if(context?.state!=='running')cancel('device-reset');});
        }
      }
      const ctx=context;
      if(!master){master=ctx.createGain();master.gain.value=.32;master.connect(ctx.destination);}
      if(ctx.state==='suspended')await ctx.resume();
      if(disposed)return;
      loading??=(async()=>{
        const loads=Object.entries(policy==='critical-v1'?{...soundUrls,...skillSoundUrls}:soundUrls).map(async([key,url])=>{
          const bytes=await readSample(key as SampleKind,url);if(disposed)return;
          const buffer=await ctx.decodeAudioData(bytes.slice(0));
          if(!disposed)buffers.set(key as SampleKind,buffer);
        });
        for(const load of loads)load.catch(()=>{});
        for(const load of loads){
          try{await load;}catch{break;}
        }
      })();
      await loading;
    }catch{/* A failed or unsupported audio device does not interrupt play. */}
  }
  function play(cue:BattleCue,decision?:AudioDecision){
    const drop=(reason:string)=>{if(decision)record({...decision,reason});};
    if(!enabled||disposed||paused){drop('inactive');return;}
    if(!context||!master||context.state!=='running'){drop('device-unavailable');return;}
    const requested=sampleForCue(cue,policy);
    const actual=buffers.has(requested)?requested:cue.kind;
    const buffer=buffers.get(actual);if(!buffer){drop('sample-unavailable');return;}
    if(voices.size>=8){drop('voice-limit');return;}
    const now=context.currentTime;
    let at=now;
    if(decision?.critical){
      at=Math.max(now,lastSound+.025);
      if(at-now>CRITICAL_AUDIO_LIMITS.maxAhead+1e-9){drop('deadline');return;}
      if(at>now&&[...scheduled.values()].filter(v=>v.at>now).length>=CRITICAL_AUDIO_LIMITS.maxPending){drop('pending-limit');return;}
    }else if(now-lastSound<.025){drop('density');return;}
    lastSound=at;
    const profile=voiceProfileForCue(cue,policy);
    let playbackRate=profile.playbackRate;
    if(policy==='critical-v1'){
      const voiceKey=detunableVoiceKey(cue,profile);
      if(voiceKey!==null){
        const detune=coprimePitchDetune(voiceSteps[voiceKey]++);
        if(detune!==0){
          playbackRate=Number((profile.playbackRate*(1+detune)).toFixed(6));
        }
      }
    }
    const gain=context.createGain(),pan=context.createStereoPanner(),source=context.createBufferSource();
    source.buffer=buffer;pan.pan.value=cue.pan;
    if(playbackRate!==1&&source.playbackRate){
      if(typeof source.playbackRate.setValueAtTime==='function')source.playbackRate.setValueAtTime(playbackRate,at);
      else source.playbackRate.value=playbackRate;
    }
    let filter:BiquadFilterNode|null=null;
    const maybeCtx=context as Partial<AudioContext>;
    if(profile.filterType&&profile.filterHz!==null&&typeof maybeCtx.createBiquadFilter==='function'){
      filter=context.createBiquadFilter();
      filter.type=profile.filterType;
      if(filter.frequency){
        if(typeof filter.frequency.setValueAtTime==='function')filter.frequency.setValueAtTime(profile.filterHz,at);
        else filter.frequency.value=profile.filterHz;
      }
      if(filter.Q){
        if(typeof filter.Q.setValueAtTime==='function')filter.Q.setValueAtTime(profile.filterQ,at);
        else filter.Q.value=profile.filterQ;
      }
      if(profile.filterGainDb!==0&&filter.gain){
        if(typeof filter.gain.setValueAtTime==='function')filter.gain.setValueAtTime(profile.filterGainDb,at);
        else filter.gain.value=profile.filterGainDb;
      }
    }
    const duration=Math.min(buffer.duration,.6);
    gain.gain.setValueAtTime(cue.strength,at);
    gain.gain.setValueAtTime(cue.strength,at+Math.max(0,duration-.04));
    gain.gain.linearRampToValueAtTime(0,at+duration);
    if(filter){source.connect(filter);filter.connect(gain);}
    else source.connect(gain);
    gain.connect(pan);pan.connect(master);voices.add(source);
    source.onended=()=>{
      scheduled.delete(source);voices.delete(source);
      source.disconnect();filter?.disconnect();gain.disconnect();pan.disconnect();
    };
    if(decision){
      const accepted={...decision,sample:actual,semantic:profile.semantic,playbackRate,plannedAt:at,reason:'scheduled'};
      scheduled.set(source,{at,decision:accepted});
      record(accepted);
    }
    source.start(at);source.stop(at+duration);
  }
  return {
    unlock,
    inspect:()=>({
      policy,paused,voices:voices.size,
      pending:[...scheduled.values()].filter(v=>v.at>(context?.currentTime??Infinity)).length,
      decisions:decisions.map(d=>({...d})),
    }),
    setPaused(value:boolean){if(policy==='critical-v1'){paused=value;if(value)cancel('pause-reset');}},
    get enabled(){return enabled;},
    setEnabled(value:boolean){
      enabled=value;
      if(!value&&policy==='critical-v1')cancel('mute-reset');
      if(master)master.gain.value=value?.32:0;
      if(value)void unlock();
    },
    sync(snapshot:Snapshot,playerId:number){
      const entries:Array<{cue:BattleCue;decision:AudioDecision}>=[];
      for(const event of snapshot.events){
        if(event.tick<lastTick||(event.tick===lastTick&&event.ordinal<=lastOrdinal))continue;
        lastTick=event.tick;lastOrdinal=event.ordinal;
        if(policy==='baseline'&&event.type==='goldAwarded')continue;
        const cue=battleCue(event,snapshot,playerId);if(!cue)continue;
        const profile=voiceProfileForCue(cue,policy);
        const decision:AudioDecision={
          key:`${event.tick}:${event.ordinal}`,
          kind:cue.kind,
          sample:sampleForCue(cue,policy),
          semantic:profile.semantic,
          playbackRate:profile.playbackRate,
          critical:criticalEvent(event,playerId),
          receivedAt:context?.currentTime??null,
          plannedAt:null,
          reason:'candidate',
        };
        if(policy==='critical-v1'&&(event.tick>snapshot.tick||snapshot.tick-event.tick>CRITICAL_AUDIO_LIMITS.maxEventAgeTicks)){
          record({...decision,reason:'event-age'});
          continue;
        }
        entries.push({cue,decision});
      }
      // Stable weighted ranking preserves ties in event order. Baseline still picks one.
      entries.sort((a,b)=>(priority[b.cue.kind]+landmarkWeight(b.cue))*b.cue.strength-(priority[a.cue.kind]+landmarkWeight(a.cue))*a.cue.strength);
      if(policy==='baseline'){if(entries[0])play(entries[0].cue);return;}
      const retained=entries.filter((e,index)=>e.decision.critical||index===0);
      for(const entry of entries)if(!retained.includes(entry))record({...entry.decision,reason:'coalesced'});
      for(const entry of retained)play(entry.cue,entry.decision);
    },
    dispose(){
      if(disposed)return;
      disposed=true;enabled=false;
      if(policy==='critical-v1')cancel('dispose-reset');
      if(master)master.gain.value=0;
      for(const voice of voices){try{voice.stop();}catch{}}
      voices.clear();
      void context?.close().catch(()=>{});
      context=null;master=null;buffers.clear();
    },
  };
}
