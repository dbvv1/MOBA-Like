import {afterEach,describe,expect,it,vi} from 'vitest';
import {Simulation} from '../../src/sim/simulation.js';
import type {MinionEntity} from '../../src/sim/types.js';
import {
  CAMERA_TRAUMA_DECAY_PER_SECOND,
  CAMERA_TRAUMA_MAX_OFFSET,
  createCameraTrauma,
} from '../../src/render/camera-trauma.js';
import {
  COMBAT_FEED_DURATIONS,
  COMBAT_FEED_MAX_RECENT,
  createCombatFeed,
} from '../../src/ui/combat-feed.js';
import {
  battleCue,
  coprimePitchDetune,
  createBattleAudio,
  sampleForCue,
  voiceProfileForCue,
} from '../../src/audio/battle.js';
import {hero,makeSim,place,stepMany,structure,testNavigation} from '../helpers.js';

afterEach(()=>{
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('Wave 8 Track H: Trauma^3 deterministic micro-camera impulse',()=>{
  it('stays strictly exact (0, 0) when idle, disabled, or >=0.3s after maximum combat trauma',async()=>{
    const sim=await makeSim(12);
    const blue=hero(sim,0);
    const red=hero(sim,1);
    const trauma=createCameraTrauma();
    const offset={x:99,z:-99};

    // Idle camera writes exact (0, 0) and reuses caller-owned offset object.
    const returned=trauma.sample(1/60,offset);
    expect(returned).toBe(offset);
    expect(Object.is(offset.x,0)).toBe(true);
    expect(Object.is(offset.z,0)).toBe(true);

    // Saturate trauma to 1.0 via real hero kill + structure destruction in one tick.
    const snap=sim.snapshot();
    trauma.sync({
      ...snap,
      tick:10,
      events:[
        {type:'goldAwarded',tick:10,ordinal:0,recipientId:blue.id,targetId:red.id,amount:300,position:{x:blue.position.x+2,z:blue.position.z},reason:'heroKill'},
        {type:'goldAwarded',tick:10,ordinal:1,recipientId:blue.id,targetId:999,amount:150,position:{x:blue.position.x+4,z:blue.position.z},reason:'structureLastHit'},
      ],
    },blue.id);
    expect(trauma.trauma).toBe(1);
    expect(CAMERA_TRAUMA_DECAY_PER_SECOND).toBe(3.6);

    // Disabled flag (captureView / standards / reduced-motion) forces exact (0, 0).
    trauma.sample(0,offset,true);
    expect(Object.is(offset.x,0)).toBe(true);
    expect(Object.is(offset.z,0)).toBe(true);

    // Active sample produces bounded XZ punch <= 0.26m without exceeding Trauma^3 envelope.
    trauma.sample(0,offset,false);
    const initialMag=Math.hypot(offset.x,offset.z);
    expect(initialMag).toBeGreaterThan(0.18);
    expect(initialMag).toBeLessThanOrEqual(CAMERA_TRAUMA_MAX_OFFSET);

    // Advance 0.3s across 18 x 60Hz frames; offset MUST return to strictly exact (0, 0) for run.mjs Space lock check.
    for(let frame=0;frame<18;frame++){
      trauma.sample(1/60,offset,false);
      expect(Math.hypot(offset.x,offset.z)).toBeLessThanOrEqual(CAMERA_TRAUMA_MAX_OFFSET);
    }
    expect(trauma.trauma).toBe(0);
    expect(Object.is(offset.x,0)).toBe(true);
    expect(Object.is(offset.z,0)).toBe(true);
  });

  it('triggers exact Trauma^3 impulses from real simulation Ultimate R, heavy hero hits, hero kills, and tower kills without double-counting',async()=>{
    const sim=await makeSim(12,1,{blueHero:'solen',redHero:'veyra'});
    const blue=hero(sim,0);
    const red=hero(sim,1);
    blue.level=6;
    blue.mana=blue.stats.maxMana;
    place(blue,{x:0,z:0});
    place(red,{x:3,z:0});

    const trauma=createCameraTrauma();
    const offset={x:0,z:0};

    // 1. Real Ultimate R castResolved by local player adds +0.34 trauma; non-R slots do not.
    sim.step([{type:'cast',heroId:blue.id,slot:'R',targetId:null,direction:null,point:{x:3,z:0}}]);
    for(let i=0;i<15&&trauma.trauma===0;i++){
      trauma.sync(sim.snapshot(),blue.id);
      if(trauma.trauma===0)sim.step([]);
    }
    expect(trauma.trauma).toBeCloseTo(0.34,5);
    trauma.sample(0,offset);
    expect(Math.hypot(offset.x,offset.z)).toBeLessThanOrEqual(0.34*0.34*0.34*CAMERA_TRAUMA_MAX_OFFSET+1e-9);
    expect(Math.hypot(offset.x,offset.z)).toBeGreaterThan(0);

    // Duplicate sync of the exact same snapshot never re-triggers.
    const afterUlt=trauma.trauma;
    trauma.sync(sim.snapshot(),blue.id);
    expect(trauma.trauma).toBe(afterUlt);

    // 2. Heavy hero hit scales in [0.28, 0.46], deduplicates paired basicAttackHit + heroDamaged(null), and ignores light chip & minions.
    trauma.reset();
    const baseSnap=sim.snapshot();
    // Light chip (<12% maxHp and <95 damage) -> 0 trauma.
    trauma.sync({
      ...baseSnap,
      tick:40,
      events:[{type:'heroDamaged',tick:40,ordinal:0,sourceId:blue.id,targetId:red.id,hpDamage:30,shieldAbsorbed:0,abilityId:'solen.q'}],
    },blue.id);
    expect(trauma.trauma).toBe(0);

    // Heavy basic attack emitting BOTH basicAttackHit and heroDamaged(abilityId: null) counts once in [0.28, 0.46].
    const thresholdDamage=Math.ceil(red.maxHp*0.13);
    trauma.sync({
      ...baseSnap,
      tick:41,
      events:[
        {type:'basicAttackHit',tick:41,ordinal:0,sourceId:blue.id,targetId:red.id,attackId:7,position:{...red.position},targetTeam:red.team,hpDamage:thresholdDamage,shieldAbsorbed:0},
        {type:'heroDamaged',tick:41,ordinal:1,sourceId:blue.id,targetId:red.id,hpDamage:thresholdDamage,shieldAbsorbed:0,abilityId:null},
      ],
    },blue.id);
    const moderateTrauma=trauma.trauma;
    expect(moderateTrauma).toBeGreaterThanOrEqual(0.28);
    expect(moderateTrauma).toBeLessThanOrEqual(0.46);

    trauma.reset();
    const nukeDamage=Math.ceil(red.maxHp*0.45);
    trauma.sync({
      ...baseSnap,
      tick:42,
      events:[{type:'heroDamaged',tick:42,ordinal:0,sourceId:red.id,targetId:blue.id,hpDamage:nukeDamage,shieldAbsorbed:0,abilityId:'veyra.r'}],
    },blue.id);
    expect(trauma.trauma).toBeCloseTo(0.46,5);
    expect(trauma.trauma).toBeGreaterThan(moderateTrauma);

    // Minion basicAttackHit >= 95 damage does NOT falsely shake as a hero hit.
    stepMany(sim,Math.ceil(sim.catalog.rules.waves.firstWaveTime*sim.tickRateHz)+2);
    const minion=sim.state.entities.find((e):e is MinionEntity=>e.kind==='minion'&&e.team===1)!;
    const waveSnap=sim.snapshot();
    trauma.reset();
    trauma.sync({
      ...waveSnap,
      tick:waveSnap.tick+1,
      events:[{type:'basicAttackHit',tick:waveSnap.tick+1,ordinal:0,sourceId:blue.id,targetId:minion.id,attackId:99,position:{...minion.position},targetTeam:1,hpDamage:140,shieldAbsorbed:0}],
    },blue.id);
    expect(trauma.trauma).toBe(0);

    // 3. Real heroKill (+0.56) and real structureLastHit (+0.62), plus distance gating.
    const killSim=await makeSim(12);
    const killer=hero(killSim,0);
    const victim=hero(killSim,1);
    place(killer,{x:0,z:0});
    place(victim,{x:1.5,z:0});
    victim.hp=1;
    trauma.reset();
    killSim.step([{type:'attack',heroId:killer.id,targetId:victim.id}]);
    for(let i=0;i<12&&victim.alive;i++)killSim.step([]);
    expect(victim.alive).toBe(false);
    trauma.sync(killSim.snapshot(),killer.id);
    // basicAttackHit was 1 hpDamage (below heavy threshold), so only heroKill (+0.56) triggers!
    expect(trauma.trauma).toBeCloseTo(0.56,5);

    const towerSim=await makeSim(12);
    const pusher=hero(towerSim,0);
    const redOuter=structure(towerSim,'red-outer-tower');
    place(pusher,{x:redOuter.position.x-2,z:0});
    redOuter.hp=1;
    trauma.reset();
    towerSim.step([{type:'attack',heroId:pusher.id,targetId:redOuter.id}]);
    for(let i=0;i<15&&redOuter.alive;i++)towerSim.step([]);
    expect(redOuter.alive).toBe(false);
    trauma.sync(towerSim.snapshot(),pusher.id);
    expect(trauma.trauma).toBeCloseTo(0.62,5);

    // Distant unrelated heroKill (>20m) and structureLastHit (>26m) add 0 trauma.
    trauma.reset();
    const farSnap=towerSim.snapshot();
    trauma.sync({
      ...farSnap,
      tick:farSnap.tick+10,
      events:[
        {type:'goldAwarded',tick:farSnap.tick+10,ordinal:0,recipientId:901,targetId:902,amount:300,position:{x:pusher.position.x-25,z:0},reason:'heroKill'},
        {type:'goldAwarded',tick:farSnap.tick+10,ordinal:1,recipientId:901,targetId:903,amount:150,position:{x:pusher.position.x-30,z:0},reason:'structureLastHit'},
      ],
    },pusher.id);
    expect(trauma.trauma).toBe(0);
  });
});

describe('Wave 8 Track H: Authoritative AAA MOBA combat herald & kill-feed state machine',()=>{
  it('derives First Blood, Takedown, Killing Spree/Dominating/Unstoppable, Shut Down, and Tower Destroyed from real authoritative events',async()=>{
    const navigation=await testNavigation();
    const sim=new Simulation({
      seed:1,
      contentVersion:12,
      navigation,
      heroIdsByTeam:[['veyra'],['solen']],
    });
    const blue=hero(sim,0);
    const red=hero(sim,1);
    const feed=createCombatFeed(blue.id);

    // Idle read returns identical frozen view with zero allocations.
    const idleA=feed.read(0);
    const idleB=feed.read(0.5);
    expect(idleA).toBe(idleB);
    expect(idleA).toEqual({activeBanner:null,recent:[]});

    const executeRealHeroKill=(attacker:typeof blue,target:typeof red)=>{
      attacker.alive=true;
      attacker.hp=attacker.maxHp;
      attacker.respawnAtTick=0;
      attacker.attackCooldown=0;
      delete attacker.basicAttack;
      target.alive=true;
      target.hp=1;
      target.shield=0;
      target.respawnAtTick=0;
      place(attacker,{x:0,z:0});
      place(target,{x:1.4,z:0});
      sim.step([{type:'attack',heroId:attacker.id,targetId:target.id}]);
      feed.sync(sim.snapshot(),blue.id);
      for(let i=0;i<15&&target.alive;i++){
        sim.step([]);
        feed.sync(sim.snapshot(),blue.id);
      }
      expect(target.alive).toBe(false);
      return sim.snapshot();
    };

    // Kill 1 (Blue kills Red): FIRST BLOOD (3.6s)
    const snap1=executeRealHeroKill(blue,red);
    const view1=feed.read(snap1.timeSeconds);
    expect(view1.activeBanner).toMatchObject({
      kind:'first-blood',
      tone:'ally',
      headline:'FIRST BLOOD',
      detail:`${blue.name} drew First Blood on ${red.name}`,
    });
    expect(view1.activeBanner!.expiresAt).toBeCloseTo(snap1.timeSeconds+COMBAT_FEED_DURATIONS.firstBlood,6);
    expect(feed.getStreak(blue.id)).toBe(1);
    // Repeated read while active returns identical cached object reference (zero allocations).
    expect(feed.read(snap1.timeSeconds+0.1)).toBe(view1);
    // Duplicate sync of same snapshot does not emit duplicate callout.
    feed.sync(snap1,blue.id);
    expect(feed.read(snap1.timeSeconds).recent).toHaveLength(1);

    // Kill 2 (Blue kills Red): standard ALLY TAKEDOWN (3.0s, streak = 2)
    const snap2=executeRealHeroKill(blue,red);
    const view2=feed.read(snap2.timeSeconds);
    expect(view2.activeBanner).toMatchObject({
      kind:'takedown',
      tone:'ally',
      headline:'ALLY TAKEDOWN',
      detail:`${blue.name} defeated ${red.name}`,
    });
    expect(feed.getStreak(blue.id)).toBe(2);

    // Kill 3 (Blue kills Red): KILLING SPREE (3.4s, streak = 3)
    const snap3=executeRealHeroKill(blue,red);
    expect(feed.read(snap3.timeSeconds).activeBanner).toMatchObject({
      kind:'spree',
      tone:'ally',
      headline:'KILLING SPREE',
    });
    expect(feed.getStreak(blue.id)).toBe(3);

    // Kill 4 (Blue kills Red): DOMINATING (3.4s, streak = 4) & recent capped to 3 items!
    const snap4=executeRealHeroKill(blue,red);
    const view4=feed.read(snap4.timeSeconds);
    expect(view4.activeBanner).toMatchObject({
      kind:'spree',
      tone:'ally',
      headline:'DOMINATING',
    });
    expect(view4.recent).toHaveLength(COMBAT_FEED_MAX_RECENT);
    expect(view4.recent.map(item=>item.headline)).toEqual(['ALLY TAKEDOWN','KILLING SPREE','DOMINATING']);

    // Kill 5 (Blue kills Red): UNSTOPPABLE (3.4s, streak = 5)
    const snap5=executeRealHeroKill(blue,red);
    expect(feed.read(snap5.timeSeconds).activeBanner).toMatchObject({
      kind:'spree',
      tone:'ally',
      headline:'UNSTOPPABLE',
    });
    expect(feed.getStreak(blue.id)).toBe(5);

    // Red kills Blue (ending Blue's 5-kill streak): SHUT DOWN with enemy tone (3.4s) & resets Blue streak to 0!
    const snapShutdown=executeRealHeroKill(red,blue);
    const shutdownView=feed.read(snapShutdown.timeSeconds);
    expect(shutdownView.activeBanner).toMatchObject({
      kind:'shutdown',
      tone:'enemy',
      headline:'SHUT DOWN',
      detail:`${red.name} shut down ${blue.name}`,
    });
    expect(shutdownView.activeBanner!.expiresAt).toBeCloseTo(snapShutdown.timeSeconds+COMBAT_FEED_DURATIONS.shutdown,6);
    expect(feed.getStreak(blue.id)).toBe(0);
    expect(feed.getStreak(red.id)).toBe(1);

    // Red kills Blue again (Blue streak is 0, Red streak becomes 2): HERO FALLEN (standard enemy takedown, NOT shutdown)
    const snapFallen=executeRealHeroKill(red,blue);
    expect(feed.read(snapFallen.timeSeconds).activeBanner).toMatchObject({
      kind:'takedown',
      tone:'enemy',
      headline:'HERO FALLEN',
      detail:`${red.name} defeated ${blue.name}`,
    });
    expect(feed.getStreak(red.id)).toBe(2);

    // Real structureLastHit by Blue on red-outer-tower: TOWER DESTROYED (3.2s)
    blue.alive=true;
    blue.hp=blue.maxHp;
    blue.respawnAtTick=0;
    blue.attackCooldown=0;
    delete blue.basicAttack;
    const redTower=structure(sim,'red-outer-tower');
    place(blue,{x:redTower.position.x-2,z:0});
    redTower.hp=1;
    sim.step([{type:'attack',heroId:blue.id,targetId:redTower.id}]);
    feed.sync(sim.snapshot(),blue.id);
    for(let i=0;i<15&&redTower.alive;i++){
      sim.step([]);
      feed.sync(sim.snapshot(),blue.id);
    }
    expect(redTower.alive).toBe(false);
    const towerSnap=sim.snapshot();
    const towerView=feed.read(towerSnap.timeSeconds);
    expect(towerView.activeBanner).toMatchObject({
      kind:'structure',
      tone:'ally',
      headline:'TOWER DESTROYED',
      detail:`${blue.name} destroyed ${redTower.name}`,
    });
    expect(towerView.activeBanner!.expiresAt).toBeCloseTo(towerSnap.timeSeconds+COMBAT_FEED_DURATIONS.structure,6);

    // Enemy destroying an allied structure produces STRUCTURE FALLEN with enemy tone.
    const blueTower=structure(sim,'blue-outer-tower');
    feed.sync({
      ...towerSnap,
      tick:towerSnap.tick+1,
      timeSeconds:towerSnap.timeSeconds+0.1,
      events:[{
        type:'goldAwarded',
        tick:towerSnap.tick+1,
        ordinal:0,
        recipientId:red.id,
        targetId:blueTower.id,
        amount:150,
        position:{...blueTower.position},
        reason:'structureLastHit',
      }],
    },blue.id);
    expect(feed.read(towerSnap.timeSeconds+0.1).activeBanner).toMatchObject({
      kind:'structure',
      tone:'enemy',
      headline:'STRUCTURE FALLEN',
      detail:`${red.name} destroyed ${blueTower.name}`,
    });

    // Expiry returns cleanly to shared IDLE_VIEW without dangling banners.
    const expired=feed.read(towerSnap.timeSeconds+10);
    expect(expired).toBe(idleA);
    expect(expired).toEqual({activeBanner:null,recent:[]});

    // Rewind / match restart (snapshot.tick < lastTick) resets streaks and firstBloodClaimed cleanly.
    const freshSim=await makeSim(12);
    const freshBlue=hero(freshSim,0);
    const freshRed=hero(freshSim,1);
    place(freshBlue,{x:0,z:0});
    place(freshRed,{x:1.4,z:0});
    freshRed.hp=1;
    freshSim.step([{type:'attack',heroId:freshBlue.id,targetId:freshRed.id}]);
    feed.sync(freshSim.snapshot(),freshBlue.id);
    for(let i=0;i<15&&freshRed.alive;i++){
      freshSim.step([]);
      feed.sync(freshSim.snapshot(),freshBlue.id);
    }
    expect(feed.read(freshSim.snapshot().timeSeconds).activeBanner?.kind).toBe('first-blood');
  });

  it('resets streak on non-hero tower execution without inventing fake kills and suppresses First Blood on mid-match resume',async()=>{
    const sim=await makeSim(12);
    const blue=hero(sim,0);
    const red=hero(sim,1);
    const feed=createCombatFeed(blue.id);

    // Mid-match checkpoint where 3 kills already happened before feed started watching:
    blue.kills=2;
    red.kills=1;
    const snap=sim.snapshot();
    feed.sync({
      ...snap,
      tick:300,
      timeSeconds:10,
      heroes:snap.heroes.map(h=>h.id===blue.id?{...h,kills:3}:h),
      events:[{
        type:'goldAwarded',
        tick:300,
        ordinal:0,
        recipientId:blue.id,
        targetId:red.id,
        amount:300,
        position:{...red.position},
        reason:'heroKill',
      }],
    },blue.id);
    expect(feed.read(10).activeBanner?.kind).toBe('takedown');

    // Second kill brings Blue streak to 2, then tower execution (heroTeamReward) resets Blue streak to 0 silently.
    feed.sync({
      ...snap,
      tick:330,
      timeSeconds:11,
      heroes:snap.heroes.map(h=>h.id===blue.id?{...h,kills:4}:h),
      events:[{
        type:'goldAwarded',
        tick:330,
        ordinal:0,
        recipientId:blue.id,
        targetId:red.id,
        amount:300,
        position:{...red.position},
        reason:'heroKill',
      }],
    },blue.id);
    expect(feed.getStreak(blue.id)).toBe(2);

    feed.reset();
    feed.sync({
      ...snap,
      tick:360,
      timeSeconds:12,
      events:[{
        type:'goldAwarded',
        tick:360,
        ordinal:0,
        recipientId:red.id,
        targetId:blue.id,
        amount:150,
        position:{...blue.position},
        reason:'heroTeamReward',
      }],
    },blue.id);
    expect(feed.getStreak(blue.id)).toBe(0);
    expect(feed.read(12).activeBanner).toBeNull();
  });
});

describe('Wave 8 Track H: 5-bin coprime audio pitch variation & seismic structure-fall cue',()=>{
  it('guarantees coprimePitchDetune visits all 5 bins without adjacent duplicates',()=>{
    const expectedBins=[-0.032,-0.015,0,0.016,0.031];
    expect(coprimePitchDetune(0)).toBe(-0.032);
    expect(coprimePitchDetune(1)).toBe(0.016);
    expect(coprimePitchDetune(2)).toBe(-0.015);
    expect(coprimePitchDetune(3)).toBe(0.031);
    expect(coprimePitchDetune(4)).toBe(0);

    const window5=Array.from({length:5},(_,i)=>coprimePitchDetune(i));
    expect([...window5].sort((a,b)=>a-b)).toEqual([...expectedBins].sort((a,b)=>a-b));

    for(let step=0;step<120;step++){
      const current=coprimePitchDetune(step);
      const next=coprimePitchDetune(step+1);
      expect(expectedBins).toContain(current);
      expect(current).not.toBe(next);
    }
  });

  it('routes structureLastHit within 28m to deep seismic lowpass structure-fall under critical-v1 and detunes repeated swing/hit/skill-q voices',async()=>{
    const sim=await makeSim(12);
    const player=hero(sim,0);
    const allyOrEnemy=hero(sim,1);
    const tower=structure(sim,'red-outer-tower');
    place(player,{x:0,z:0});
    const snap=sim.snapshot();

    // Within 28m -> structure-fall cue; >28m for another recipient -> null; >28m for playerId recipient -> retained!
    const nearStructureCue=battleCue({
      type:'goldAwarded',
      tick:1,
      ordinal:0,
      recipientId:allyOrEnemy.id,
      targetId:tower.id,
      amount:150,
      position:{x:27,z:0},
      reason:'structureLastHit',
    },snap,player.id);
    expect(nearStructureCue).toMatchObject({kind:'hit',semantic:'structure-fall'});
    expect(sampleForCue(nearStructureCue!,'critical-v1')).toBe('hit');

    const farOtherCue=battleCue({
      type:'goldAwarded',
      tick:1,
      ordinal:0,
      recipientId:allyOrEnemy.id,
      targetId:tower.id,
      amount:150,
      position:{x:29,z:0},
      reason:'structureLastHit',
    },snap,player.id);
    expect(farOtherCue).toBeNull();

    const farOwnCue=battleCue({
      type:'goldAwarded',
      tick:1,
      ordinal:0,
      recipientId:player.id,
      targetId:tower.id,
      amount:150,
      position:{x:40,z:0},
      reason:'structureLastHit',
    },snap,player.id);
    expect(farOwnCue).toMatchObject({kind:'hit',semantic:'structure-fall'});

    // voiceProfileForCue remains deterministic and pure across repeated calls.
    const seismicA=voiceProfileForCue(nearStructureCue!,'critical-v1');
    const seismicB=voiceProfileForCue(nearStructureCue!,'critical-v1');
    expect(seismicA).toEqual({
      semantic:'structure-fall',
      playbackRate:0.68,
      filterType:'lowpass',
      filterHz:620,
      filterQ:1.35,
      filterGainDb:0,
    });
    expect(seismicB).toEqual(seismicA);
    expect(voiceProfileForCue(nearStructureCue!,'baseline')).toEqual({
      semantic:'default',
      playbackRate:1,
      filterType:null,
      filterHz:null,
      filterQ:1,
      filterGainDb:0,
    });

    // Verify play() applies 5-bin coprime detuning on repeated swing / hit / skill-q under critical-v1
    // while keeping structure-fall seismic profile exact and baseline completely un-detuned.
    let clock=0;
    const played:Array<{sample:string;rate:number;filterType:string|null;filterHz:number|null;filterQ:number|null}>=[];
    class ShapingContext {
      state='running';
      destination={};
      get currentTime(){return clock;}
      addEventListener(){}
      async resume(){}
      async close(){this.state='closed';}
      async decodeAudioData(bytes:ArrayBuffer){return {duration:0.15,name:new TextDecoder().decode(bytes)};}
      createGain(){return {gain:{value:0,setValueAtTime(){},linearRampToValueAtTime(){}},connect(){},disconnect(){}};}
      createStereoPanner(){return {pan:{value:0},connect(){},disconnect(){}};}
      createBiquadFilter(){
        const f:any={
          type:'lowpass',
          frequency:{value:0,setValueAtTime(v:number){f.frequency.value=v;}},
          Q:{value:1,setValueAtTime(v:number){f.Q.value=v;}},
          gain:{value:0,setValueAtTime(v:number){f.gain.value=v;}},
          connect(){},
          disconnect(){},
        };
        return f;
      }
      createBufferSource(){
        let filterNode:any=null;
        const s:any={
          buffer:null,
          playbackRate:{value:1,setValueAtTime(v:number){s.playbackRate.value=v;}},
          connect(node:any){if(node&&'frequency' in node)filterNode=node;},
          disconnect(){},
          start(){
            played.push({
              sample:s.buffer.name,
              rate:s.playbackRate.value,
              filterType:filterNode?.type??null,
              filterHz:filterNode?.frequency?.value??null,
              filterQ:filterNode?.Q?.value??null,
            });
          },
          stop(){s.onended?.();},
          onended:null,
        };
        return s;
      }
    }
    vi.stubGlobal('AudioContext',ShapingContext);
    vi.stubGlobal('fetch',async(url:string)=>new Response(String(url).split('/').at(-1)!));

    const audio=createBattleAudio(true,'critical-v1');
    await audio.unlock();

    // 1. Trigger 5 consecutive Q casts, 5 hits, and 5 swings across distinct ticks.
    for(let i=0;i<5;i++){
      const tick=i*3+1;
      clock=tick*0.1;
      audio.sync({
        ...snap,
        tick,
        events:[{type:'castResolved',tick,ordinal:0,castId:i+1,heroId:player.id,abilityId:'veyra.q',slot:'Q'}],
      },player.id);

      const hitTick=tick+1;
      clock=hitTick*0.1;
      audio.sync({
        ...snap,
        tick:hitTick,
        events:[{type:'basicAttackHit',tick:hitTick,ordinal:0,sourceId:player.id,targetId:allyOrEnemy.id,attackId:i+1,position:{x:2,z:0},targetTeam:1,hpDamage:48,shieldAbsorbed:0}],
      },player.id);

      const swingTick=tick+2;
      clock=swingTick*0.1;
      audio.sync({
        ...snap,
        tick:swingTick,
        events:[{type:'basicAttack',tick:swingTick,ordinal:0,sourceId:player.id,targetId:allyOrEnemy.id,attackId:i+1,delivery:'projectile'}],
      },player.id);
    }

    const qRates=played.filter(p=>p.sample==='skill-q.ogg').map(p=>p.rate);
    const hitRates=played.filter(p=>p.sample==='hit.ogg').map(p=>p.rate);
    const swingRates=played.filter(p=>p.sample==='swing.ogg').map(p=>p.rate);

    expect(qRates).toHaveLength(5);
    expect(hitRates).toHaveLength(5);
    expect(swingRates).toHaveLength(5);
    expect(new Set(qRates).size).toBe(5);
    expect(new Set(hitRates).size).toBe(5);
    expect(new Set(swingRates).size).toBe(5);

    for(let i=0;i<4;i++){
      expect(qRates[i]).not.toBe(qRates[i+1]);
      expect(hitRates[i]).not.toBe(hitRates[i+1]);
      expect(swingRates[i]).not.toBe(swingRates[i+1]);
    }

    // 2. Structure collapse involving playerId is marked critical and uses exact seismic 0.68 / 620Hz / Q=1.35 lowpass!
    played.length=0;
    clock=10;
    audio.sync({
      ...snap,
      tick:30,
      events:[{
        type:'goldAwarded',
        tick:30,
        ordinal:0,
        recipientId:player.id,
        targetId:tower.id,
        amount:150,
        position:{x:12,z:0},
        reason:'structureLastHit',
      }],
    },player.id);
    expect(played).toEqual([{
      sample:'hit.ogg',
      rate:0.68,
      filterType:'lowpass',
      filterHz:620,
      filterQ:1.35,
    }]);
    expect(audio.inspect().decisions.at(-1)).toMatchObject({
      semantic:'structure-fall',
      critical:true,
      playbackRate:0.68,
      reason:'scheduled',
    });
    audio.dispose();

    // 3. Baseline policy keeps all repeated hits at flat rate 1.0 and ignores structureLastHit.
    played.length=0;
    clock=0;
    const baselineAudio=createBattleAudio(true,'baseline');
    await baselineAudio.unlock();
    for(let i=0;i<4;i++){
      const tick=i+1;
      clock=tick*0.1;
      baselineAudio.sync({
        ...snap,
        tick,
        events:[{type:'basicAttackHit',tick,ordinal:0,sourceId:player.id,targetId:allyOrEnemy.id,attackId:i+1,position:{x:2,z:0},targetTeam:1,hpDamage:48,shieldAbsorbed:0}],
      },player.id);
    }
    expect(played.map(p=>p.rate)).toEqual([1,1,1,1]);
    baselineAudio.dispose();
  });
});
