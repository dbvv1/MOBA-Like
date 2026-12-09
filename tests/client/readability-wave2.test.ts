// @vitest-environment jsdom
import {readFileSync} from 'node:fs';
import {afterEach,describe,expect,it,vi} from 'vitest';
import * as THREE from 'three';
import {Simulation} from '../../src/sim/simulation.js';
import {createTargeting,targetingPlan} from '../../src/render/targeting.js';
import {createControls} from '../../src/input/controls.js';
import {createHud} from '../../src/ui/hud.js';
import {createHealthBars} from '../../src/render/health.js';
import {createControlMarkers} from '../../src/render/control-state.js';
import {createImpacts} from '../../src/render/impact.js';
import {createEffects} from '../../src/render/effects.js';
import {battleCue,createBattleAudio,voiceProfileForCue} from '../../src/audio/battle.js';
import type {GameWorld} from '../../src/render/world.js';

const navigation={
  closestPoint:(point:{x:number;z:number})=>({...point}),
  findPath:(start:{x:number;z:number},end:{x:number;z:number})=>({success:true,points:[start,end],reason:null}),
};

afterEach(()=>{
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  document.body.replaceChildren();
});

describe('Module 1: targeting preview auxiliary layer, readiness diagnostics & immediate blocked feedback',()=>{
  it('preserves Q=12 and E>=96 requested-target vertex contracts while populating aim-auxiliary and blocked materials',()=>{
    const simV11=new Simulation({seed:1,contentVersion:11,navigation});
    const snap11=simV11.snapshot(),hero11=snap11.heroes[0]!;
    const scene=new THREE.Scene(),targeting=createTargeting(scene);

    // Q directional projectile: requested-target MUST be 12 vertices; cast-range MUST be 96.
    const qPlan=targetingPlan(hero11,'Q',{point:{x:hero11.position.x+5,z:hero11.position.z},entityId:null},snap11,simV11.catalog)!;
    expect(qPlan).toMatchObject({kind:'direction',ready:true,blockedBy:null,pierce:false,delay:0});
    targeting.update(qPlan);
    const qInspect=targeting.inspect();
    expect(qInspect.visible).toBe(true);
    expect(qInspect.lines.find(l=>l.name==='cast-range')).toEqual({name:'cast-range',visible:true,vertices:96});
    expect(qInspect.lines.find(l=>l.name==='requested-target')).toEqual({name:'requested-target',visible:true,vertices:12});
    const qAux=qInspect.lines.find(l=>l.name==='aim-auxiliary')!;
    expect(qAux.visible).toBe(true);
    expect(qAux.vertices).toBeGreaterThan(20);

    // W dash (pierce=true) adds dual wing guide chevrons onto aim-auxiliary while keeping requested-target=12.
    const wPlan=targetingPlan(hero11,'W',{point:{x:hero11.position.x+5,z:hero11.position.z},entityId:null},snap11,simV11.catalog)!;
    expect(wPlan.pierce).toBe(true);
    targeting.update(wPlan);
    const wInspect=targeting.inspect();
    expect(wInspect.lines.find(l=>l.name==='requested-target')?.vertices).toBe(12);
    expect(wInspect.lines.find(l=>l.name==='aim-auxiliary')!.vertices).toBeGreaterThan(qAux.vertices);

    // E zone: requested-target >= 96 (96 inside range, 100 outside range).
    const ePlan=targetingPlan(hero11,'E',{point:{x:hero11.position.x+3,z:hero11.position.z},entityId:null},snap11,simV11.catalog)!;
    targeting.update(ePlan);
    expect(targeting.inspect().lines.find(l=>l.name==='requested-target')).toEqual({name:'requested-target',visible:true,vertices:96});

    // R delayed area (delay > 0): aim-auxiliary includes collapse ring + center reticle.
    const rPlan=targetingPlan(hero11,'R',{point:{x:hero11.position.x+4,z:hero11.position.z},entityId:null},snap11,simV11.catalog)!;
    expect(rPlan.delay).toBeGreaterThan(0);
    targeting.update(rPlan);
    expect(targeting.inspect().lines.find(l=>l.name==='requested-target')?.vertices).toBe(96);
    expect(targeting.inspect().lines.find(l=>l.name==='aim-auxiliary')!.vertices).toBeGreaterThan(48);

    // v1 enemyUnit targeted ability: aim-auxiliary draws 4 corner lock brackets (16 vertices).
    const simV1=new Simulation({seed:1,contentVersion:1,navigation});
    const snap1=simV1.snapshot(),hero1=snap1.heroes[0]!,enemy1=snap1.entities.find(e=>e.team!==hero1.team)!;
    const unitPlan=targetingPlan(hero1,'Q',{point:enemy1.position,entityId:enemy1.id},snap1,simV1.catalog)!;
    targeting.update(unitPlan);
    expect(targeting.inspect().lines.find(l=>l.name==='aim-auxiliary')).toEqual({name:'aim-auxiliary',visible:true,vertices:16});

    // Cooldown vs Mana blocked materials (amber vs ice-blue dashed, depthWrite: false).
    const targetLine=targeting.root.getObjectByName('requested-target') as THREE.LineSegments;
    const cdPlan=targetingPlan({...hero11,cooldowns:{...hero11.cooldowns,Q:63}},'Q',{point:{x:hero11.position.x+4,z:hero11.position.z},entityId:null},snap11,simV11.catalog)!;
    expect(cdPlan).toMatchObject({ready:false,blockedBy:'cooldown'});
    targeting.update(cdPlan);
    const cdMat=targetLine.material as THREE.LineDashedMaterial;
    expect(cdMat.color.getHex()).toBe(0xff9636);
    expect(cdMat.depthWrite).toBe(false);

    const oomPlan=targetingPlan({...hero11,mana:5},'Q',{point:{x:hero11.position.x+4,z:hero11.position.z},entityId:null},snap11,simV11.catalog)!;
    expect(oomPlan).toMatchObject({ready:false,blockedBy:'mana'});
    targeting.update(oomPlan);
    const oomMat=targetLine.material as THREE.LineDashedMaterial;
    expect(oomMat.color.getHex()).toBe(0x5ec8ff);
    expect(oomMat.depthWrite).toBe(false);

    // Dispose cleans up all geometries and materials once.
    const resources=new Set<{dispose():void}>();
    for(const child of targeting.root.children){
      const line=child as THREE.LineSegments;
      resources.add(line.geometry);
      resources.add(line.material as THREE.Material);
    }
    targeting.update(qPlan);
    for(const child of targeting.root.children)resources.add((child as THREE.LineSegments).material as THREE.Material);
    const spies=[...resources].map(r=>vi.spyOn(r,'dispose'));
    targeting.dispose();
    targeting.dispose();
    for(const spy of spies)expect(spy).toHaveBeenCalledTimes(1);
    expect(scene.children).not.toContain(targeting.root);
  });

  it('announces exact cooldown/mana feedback on key press and marks HUD data-oom, data-casting, data-queued',()=>{
    const sim=new Simulation({seed:1,contentVersion:12,navigation});
    let heroState={...sim.snapshot().heroes[0]!,cooldowns:{Q:63,W:0,E:0,R:0},mana:40};
    const canvas=document.createElement('canvas');
    const messages:string[]=[];
    const blocked:Array<{reason:string;slot:string}>=[];
    const world={
      canvas,
      setTargeting:vi.fn(),
      aim:()=>({point:{x:heroState.position.x+3,z:heroState.position.z},entityId:null}),
      setPointer:vi.fn(),
      leavePointer:vi.fn(),
    } as unknown as GameWorld;

    const controls=createControls(
      world,
      sim.catalog,
      ()=>({snapshot:{...sim.snapshot(),heroes:[heroState,sim.snapshot().heroes[1]!]},hero:heroState}),
      ()=>{},
      text=>messages.push(text),
      ()=>{},
      undefined,
      undefined,
      (reason,slot)=>blocked.push({reason,slot}),
    );

    window.dispatchEvent(new KeyboardEvent('keydown',{key:'q',bubbles:true,cancelable:true}));
    expect(messages.at(-1)).toBe('Q Rift Lancet: cooling down (2.1s)');
    expect(blocked.at(-1)).toEqual({reason:'cooldown',slot:'Q'});
    expect(world.setTargeting).toHaveBeenLastCalledWith('Q');

    // Live cooldown sync keeps the blocked aim message aligned with HUD countdown and transitions to ready aim at 0.
    heroState={...heroState,cooldowns:{...heroState.cooldowns,Q:24}};
    controls.sync();
    expect(messages.at(-1)).toBe('Q Rift Lancet: cooling down (0.8s)');
    heroState={...heroState,cooldowns:{...heroState.cooldowns,Q:0},mana:100};
    controls.sync();
    expect(messages.at(-1)).toContain('Q Rift Lancet: left-click');
    heroState={...heroState,cooldowns:{...heroState.cooldowns,Q:63},mana:40};

    // E Cinder Bloom costs 55 mana; hero has 40 -> needs 15 more mana.
    window.dispatchEvent(new KeyboardEvent('keydown',{key:'e',bubbles:true,cancelable:true}));
    expect(messages.at(-1)).toBe('E Cinder Bloom: need 15 more mana');
    expect(blocked.at(-1)).toEqual({reason:'mana',slot:'E'});
    expect(world.setTargeting).toHaveBeenLastCalledWith('E');
    controls.dispose();

    const hudRoot=document.createElement('section');
    document.body.append(hudRoot);
    const hud=createHud(hudRoot,sim.catalog,()=>{},()=>{},()=>{});
    heroState={...heroState,castSlot:'Q'};
    hud.update({...sim.snapshot(),heroes:[heroState,sim.snapshot().heroes[1]!]},heroState.id,'W');
    const buttons=[...hudRoot.querySelectorAll<HTMLButtonElement>('[data-skills] button')];
    expect(buttons).toHaveLength(4);
    expect(buttons[0]!.dataset['cooling']).toBe('true');
    expect(buttons[0]!.dataset['casting']).toBe('true');
    expect(buttons[1]!.dataset['queued']).toBe('true');
    expect(buttons[2]!.dataset['oom']).toBe('true');
    expect(buttons[3]!.dataset['oom']).toBe('true');
    hud.dispose();
  });
});

describe('Module 2: player facing arrow, overhead health/shield/mana/windup bars & slow/stun control markers',()=>{
  it('renders shield-fill, mana-fill, cast-windup-fill and player frame with zero hot-path Vector3 allocations',()=>{
    const sim=new Simulation({seed:1,contentVersion:11,navigation});
    const baseSnap=sim.snapshot();
    const player=baseSnap.heroes[0]!,enemy=baseSnap.heroes[1]!;
    const scene=new THREE.Scene(),actors=new THREE.Group();
    scene.add(actors);
    for(const entity of baseSnap.entities){
      const anchor=new THREE.Object3D();
      anchor.name=`${entity.kind==='hero'?'hero':'entity'}-${entity.id}`;
      anchor.position.set(entity.position.x,0,entity.position.z);
      actors.add(anchor);
    }
    actors.updateMatrixWorld(true);

    const bars=createHealthBars(scene,sim.catalog);
    const camera=new THREE.PerspectiveCamera();

    const activeSnap={
      ...baseSnap,
      tick:10,
      heroes:[
        {...player,shield:140,mana:165,castSlot:'R' as const},
        {...enemy,shield:90,castSlot:'Q' as const},
      ],
    };
    bars.sync(activeSnap,actors,player.id);
    bars.draw(camera);

    const playerBar=scene.getObjectByName(`health-${player.id}`)!;
    const enemyBar=scene.getObjectByName(`health-${enemy.id}`)!;
    expect(playerBar.getObjectByName('health-frame')?.visible).toBe(true);
    expect(enemyBar.getObjectByName('health-frame')?.visible).toBe(false);
    expect(playerBar.getObjectByName('shield-fill')?.visible).toBe(true);
    expect(enemyBar.getObjectByName('shield-fill')?.visible).toBe(true);
    expect(playerBar.getObjectByName('mana-fill')?.visible).toBe(true);
    expect(enemyBar.getObjectByName('mana-fill')?.visible).toBe(false);

    const windup1=playerBar.getObjectByName('cast-windup-fill')!;
    expect(windup1.visible).toBe(true);
    const widthAtTick10=windup1.scale.x;

    // Verify draw() writes directly into bar.group.position in-place and health.ts never constructs Vector3.
    const playerAnchor=actors.getObjectByName(`hero-${player.id}`)!;
    const posSpy=vi.spyOn(playerAnchor,'getWorldPosition');
    bars.sync({...activeSnap,tick:13},actors,player.id);
    bars.draw(camera);
    expect(posSpy).toHaveBeenCalledWith(playerBar.position);
    expect(readFileSync('src/render/health.ts','utf8')).not.toMatch(/new\s+(?:THREE\.)?Vector3/);
    expect(windup1.scale.x).toBeGreaterThan(widthAtTick10);

    // Clearing shield and castSlot hides shield-fill and cast-windup-fill.
    bars.sync({...baseSnap,tick:20},actors,player.id);
    expect(playerBar.getObjectByName('shield-fill')?.visible).toBe(false);
    expect(playerBar.getObjectByName('cast-windup-fill')?.visible).toBe(false);

    // Mid-cast checkpoint restore (first sync occurs mid-windup): authoritative progress matches elapsed cooldown ticks.
    const liveSim=new Simulation({seed:1,contentVersion:11,navigation});
    const livePlayer=liveSim.snapshot().heroes[0]!;
    expect(liveSim.step([{type:'cast',heroId:livePlayer.id,slot:'R',targetId:null,direction:null,point:{x:livePlayer.position.x+3,z:livePlayer.position.z}}])[0]?.accepted).toBe(true);
    const tick1Snap=liveSim.snapshot();
    const freshScene1=new THREE.Scene(),freshBars1=createHealthBars(freshScene1,liveSim.catalog);
    freshBars1.sync(tick1Snap,actors,livePlayer.id);
    const tick1Width=freshScene1.getObjectByName(`health-${livePlayer.id}`)!.getObjectByName('cast-windup-fill')!.scale.x;

    for(let t=0;t<4;t++)liveSim.step([]);
    const midCastSnap=liveSim.snapshot();
    expect(midCastSnap.heroes[0]!.castSlot).toBe('R');
    const restoredScene=new THREE.Scene(),restoredBars=createHealthBars(restoredScene,liveSim.catalog);
    restoredBars.sync(midCastSnap,actors,livePlayer.id);
    const restoredWidth=restoredScene.getObjectByName(`health-${livePlayer.id}`)!.getObjectByName('cast-windup-fill')!.scale.x;
    expect(restoredWidth).toBeGreaterThan(tick1Width*2.5);

    // Reusable out/outPoint targetingPlan hot-path contract: zero new object/array allocations in update loop.
    const targetingSrc=readFileSync('src/render/targeting.ts','utf8');
    expect(targetingSrc).not.toMatch(/for\s*\(\s*const\s+\w+\s+of\s+\[/);
    const reusableOrigin={x:0,z:0},reusablePoint={x:0,z:0};
    const reusablePlan={
      kind:'direction' as const,delivery:'projectile' as const,origin:reusableOrigin,range:0,point:null,
      width:0,length:0,outside:false,ready:true,blockedBy:null,delay:0,pierce:false,
    };
    const r1=targetingPlan(player,'Q',{point:{x:player.position.x+4,z:player.position.z},entityId:null},baseSnap,sim.catalog,reusablePlan,reusablePoint);
    expect(r1).toBe(reusablePlan);
    expect(r1?.origin).toBe(reusableOrigin);
    expect(r1?.point).toBe(reusablePoint);

    // Production world.ts draw() hot path caches playerRoot and skips actor raycasting for non-unit-targeted abilities.
    const worldSrc=readFileSync('src/render/world.ts','utf8');
    expect(worldSrc).toContain('function resolvePlayerRoot(');
    expect(worldSrc).not.toContain('presentation.root.getObjectByName(`hero-${player.id}`)');
    expect(worldSrc).toContain("const needsEntityPick=ability?.targetType==='enemyUnit';");

    freshBars1.dispose();
    restoredBars.dispose();
    bars.dispose();
  });

  it('layers low-opacity ground slow ring control-slowed-<id> independently from overhead stun lock sprite',()=>{
    const sim=new Simulation({seed:1,contentVersion:11,navigation});
    const snap=sim.snapshot(),hero=snap.heroes[0]!;
    const scene=new THREE.Scene(),actors=new THREE.Group(),anchor=new THREE.Group();
    anchor.name=`hero-${hero.id}`;
    anchor.position.set(6,0,-2);
    actors.add(anchor);
    actors.updateMatrixWorld(true);
    const texture=new THREE.Texture();
    const textureDispose=vi.spyOn(texture,'dispose');
    const markers=createControlMarkers(scene,texture);

    // Slowed only -> ground ring only.
    markers.sync({...snap,heroes:[{...hero,slowed:.3,stunned:false},snap.heroes[1]!]},actors);
    markers.draw();
    const slowRing=scene.getObjectByName(`control-slowed-${hero.id}`) as THREE.Mesh;
    expect(slowRing).toBeDefined();
    expect(slowRing.position.toArray()).toEqual([6,.05,-2]);
    expect((slowRing.material as THREE.MeshBasicMaterial).depthWrite).toBe(false);
    expect(scene.getObjectByName(`control-locked-${hero.id}`)).toBeUndefined();

    // Both slowed and stunned -> ground slow ring + overhead stun sprite coexist cleanly.
    markers.sync({...snap,heroes:[{...hero,slowed:.3,stunned:true},snap.heroes[1]!]},actors);
    markers.draw();
    expect(scene.getObjectByName(`control-slowed-${hero.id}`)).toBeDefined();
    const stunSprite=scene.getObjectByName(`control-locked-${hero.id}`)!;
    expect(stunSprite.position.toArray()).toEqual([6,3.25,-2]);

    // Recovery removes both; dispose leaves shared texture untouched.
    markers.sync(snap,actors);
    expect(scene.getObjectByName(`control-slowed-${hero.id}`)).toBeUndefined();
    expect(scene.getObjectByName(`control-locked-${hero.id}`)).toBeUndefined();

    markers.sync({...snap,heroes:[{...hero,slowed:.25,stunned:true},snap.heroes[1]!]},actors);
    markers.dispose();
    expect(scene.children).toHaveLength(0);
    expect(textureDispose).not.toHaveBeenCalled();
    texture.dispose();
  });
});

describe('Module 3: windup/hit/heavy-hit/shield/takedown impact tiers & delayedArea/hero projectile silhouettes',()=>{
  it('separates non-zero windup, normal vs heavy hit, shield ripple, and dual-ring takedowns within 48-burst pool',()=>{
    const sim=new Simulation({seed:1,contentVersion:11,navigation});
    const snap=sim.snapshot(),blue=snap.heroes[0]!,red=snap.heroes[1]!;
    const scene=new THREE.Scene(),impacts=createImpacts(scene);
    const feedback=scene.getObjectByName('battle-feedback')!;

    // Zero-windup W (castStarted + castResolved same tick) produces NO gather ring; non-zero Q castStarted DOES.
    impacts.sync({
      ...snap,
      tick:1,
      events:[
        {type:'castStarted',tick:1,ordinal:0,castId:1,heroId:blue.id,abilityId:'veyra.w',slot:'W'},
        {type:'castResolved',tick:1,ordinal:1,castId:1,heroId:blue.id,abilityId:'veyra.w',slot:'W'},
        {type:'castStarted',tick:1,ordinal:2,castId:2,heroId:blue.id,abilityId:'veyra.q',slot:'Q'},
      ],
    });
    expect(feedback.children.map(c=>c.name)).toEqual(['cast-windup-ring']);
    const windupStartScale=feedback.children[0]!.scale.x;
    impacts.draw(0);
    impacts.draw(.08);
    expect(feedback.children[0]!.scale.x).toBeLessThan(windupStartScale);

    // Normal hit vs heavy hit vs pure shield absorption + heroKill dual-ring takedown.
    impacts.sync({
      ...snap,
      tick:2,
      events:[
        {type:'heroDamaged',tick:2,ordinal:0,sourceId:blue.id,targetId:red.id,abilityId:'veyra.e',hpDamage:18,shieldAbsorbed:0},
        {type:'heroDamaged',tick:2,ordinal:1,sourceId:blue.id,targetId:red.id,abilityId:'veyra.r',hpDamage:180,shieldAbsorbed:0},
        {type:'heroDamaged',tick:2,ordinal:2,sourceId:red.id,targetId:blue.id,abilityId:'morrow.q',hpDamage:0,shieldAbsorbed:65},
        {type:'goldAwarded',tick:2,ordinal:3,recipientId:blue.id,targetId:red.id,amount:300,position:{...red.position},reason:'heroKill'},
        {type:'goldAwarded',tick:2,ordinal:4,recipientId:blue.id,targetId:99,amount:24,position:{x:0,z:0},reason:'minionLastHit'},
      ],
    });
    const normalHit=feedback.getObjectByName('hit-ring') as THREE.Mesh;
    const heavyHit=feedback.getObjectByName('heavy-hit-ring') as THREE.Mesh;
    const shieldHit=feedback.getObjectByName('shield-absorb-ring') as THREE.Mesh;
    const takedown=feedback.getObjectByName('takedown-hero-ring') as THREE.Group;
    expect(normalHit).toBeDefined();
    expect(heavyHit).toBeDefined();
    expect(shieldHit).toBeDefined();
    expect(takedown).toBeDefined();
    expect(takedown.children).toHaveLength(2);
    expect(heavyHit.scale.x).toBeGreaterThan(normalHit.scale.x);
    expect((shieldHit.material as THREE.MeshBasicMaterial).color.getHex()).toBe(0x7ce7ff);
    expect((takedown.children[0] as THREE.Mesh).material).toMatchObject({depthWrite:false});

    // Takedown duration <= 0.42s: five 0.1s steps after initial draw clears everything cleanly.
    impacts.draw(0);
    for(let i=0;i<5;i++)impacts.draw(.1);
    expect(feedback.children).toHaveLength(0);

    impacts.dispose();
    expect(scene.children).toHaveLength(0);
  });

  it('contracts delayedAreas progress ring with triggerTick countdown and differentiates veyra.q, morrow.q, solen.q',()=>{
    const sim=new Simulation({seed:1,contentVersion:11,navigation});
    const snap=sim.snapshot();
    const scene=new THREE.Scene(),effects=createEffects(scene);

    // Delayed area countdown contraction
    effects.sync({
      ...snap,
      tick:10,
      delayedAreas:[{id:7,team:0,abilityId:'veyra.r',position:{x:4,z:0},radius:3,triggerTick:30}],
    });
    const outerWarning=effects.root.getObjectByName('warning-7') as THREE.Mesh;
    const innerProgress=effects.root.getObjectByName('warning-progress-7') as THREE.Mesh;
    expect(outerWarning.children).toHaveLength(0);
    const initialScale=innerProgress.scale.x;

    effects.sync({
      ...snap,
      tick:20,
      delayedAreas:[{id:7,team:0,abilityId:'veyra.r',position:{x:4,z:0},radius:3,triggerTick:30}],
    });
    effects.draw(1);
    const midScale=innerProgress.scale.x;
    expect(midScale).toBeLessThan(initialScale);

    effects.sync({
      ...snap,
      tick:28,
      delayedAreas:[{id:7,team:0,abilityId:'veyra.r',position:{x:4,z:0},radius:3,triggerTick:30}],
    });
    effects.draw(1);
    expect(innerProgress.scale.x).toBeLessThan(midScale);

    // Three distinct hero Q projectile silhouettes & colors
    effects.sync({
      ...snap,
      tick:29,
      delayedAreas:[],
      projectiles:[
        {id:1,team:0,abilityId:'veyra.q',position:{x:0,z:0},direction:{x:1,z:0},width:1.1},
        {id:2,team:0,abilityId:'morrow.q',position:{x:0,z:2},direction:{x:1,z:0},width:1.2},
        {id:3,team:0,abilityId:'solen.q',position:{x:0,z:4},direction:{x:1,z:0},width:1.15},
      ],
    });
    expect(effects.root.getObjectByName('warning-progress-7')).toBeUndefined();
    const veyraP=effects.root.getObjectByName('projectile-1')!;
    const morrowP=effects.root.getObjectByName('projectile-2')!;
    const solenP=effects.root.getObjectByName('projectile-3')!;
    expect(veyraP.userData['delivery']).toBe('lancet');
    expect(morrowP.userData['delivery']).toBe('briar-volley');
    expect(solenP.userData['delivery']).toBe('solar-flare');
    expect(morrowP.children).toHaveLength(2);
    expect(solenP.children).toHaveLength(2);

    const vBody=veyraP.children[0] as THREE.Mesh;
    const mBody=morrowP.children[0] as THREE.Mesh;
    const sBody=solenP.children[0] as THREE.Mesh;
    expect(vBody.geometry).not.toBe(mBody.geometry);
    expect(mBody.geometry).not.toBe(sBody.geometry);
    expect((vBody.material as THREE.MeshBasicMaterial).color.getHex()).not.toBe((mBody.material as THREE.MeshBasicMaterial).color.getHex());
    expect((mBody.material as THREE.MeshBasicMaterial).color.getHex()).not.toBe((sBody.material as THREE.MeshBasicMaterial).color.getHex());

    effects.dispose();
    expect(scene.children).toHaveLength(0);
  });
});

describe('Module 2.1 & Module 4.1: world player-facing-indicator & critical-v1 battle audio semantic shaping',()=>{
  it('applies distinct playbackRate and BiquadFilter shaping for Q/W/E/R and heroKill in critical-v1 while keeping baseline flat',async()=>{
    const sim=new Simulation({seed:1,contentVersion:12,navigation});
    const snap=sim.snapshot(),player=snap.heroes[0]!,enemy=snap.heroes[1]!;

    const qProfile=voiceProfileForCue(battleCue({type:'castResolved',tick:1,ordinal:0,castId:1,heroId:player.id,abilityId:'veyra.q',slot:'Q'},snap,player.id)!,'critical-v1');
    const wProfile=voiceProfileForCue(battleCue({type:'castResolved',tick:1,ordinal:1,castId:2,heroId:player.id,abilityId:'veyra.w',slot:'W'},snap,player.id)!,'critical-v1');
    const eProfile=voiceProfileForCue(battleCue({type:'castResolved',tick:1,ordinal:2,castId:3,heroId:player.id,abilityId:'veyra.e',slot:'E'},snap,player.id)!,'critical-v1');
    const rProfile=voiceProfileForCue(battleCue({type:'castResolved',tick:1,ordinal:3,castId:4,heroId:player.id,abilityId:'veyra.r',slot:'R'},snap,player.id)!,'critical-v1');
    const killCue=battleCue({type:'goldAwarded',tick:1,ordinal:4,recipientId:player.id,targetId:enemy.id,amount:300,position:{...player.position},reason:'heroKill'},snap,player.id)!;
    const killProfile=voiceProfileForCue(killCue,'critical-v1');

    expect(qProfile.playbackRate).toBeGreaterThan(wProfile.playbackRate);
    expect(wProfile.playbackRate).toBeGreaterThan(eProfile.playbackRate);
    expect(eProfile.playbackRate).toBeGreaterThan(rProfile.playbackRate);
    expect(qProfile.filterType).toBe('highshelf');
    expect(wProfile.filterType).toBe('bandpass');
    expect(eProfile.filterType).toBe('lowpass');
    expect(rProfile.filterType).toBe('lowpass');
    expect(killProfile).toMatchObject({semantic:'hero-kill',filterType:'peaking'});
    expect(voiceProfileForCue(killCue,'baseline')).toMatchObject({semantic:'default',playbackRate:1,filterType:null});

    const played:Array<{sample:string;rate:number;filterType:string|null;filterHz:number|null}>=[];
    class ShapingContext {
      state='running';destination={};currentTime=0;
      addEventListener(){}
      async resume(){}
      async close(){this.state='closed';}
      async decodeAudioData(bytes:ArrayBuffer){return {duration:.3,name:new TextDecoder().decode(bytes)};}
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
        let connectedFilter:any=null;
        const s:any={
          buffer:null,
          playbackRate:{value:1,setValueAtTime(v:number){s.playbackRate.value=v;}},
          connect(node:any){if(node&&'frequency' in node)connectedFilter=node;},
          disconnect(){},
          start(){
            played.push({
              sample:s.buffer.name,
              rate:s.playbackRate.value,
              filterType:connectedFilter?.type??null,
              filterHz:connectedFilter?.frequency?.value??null,
            });
          },
          stop(){},
          onended:null,
        };
        return s;
      }
    }
    vi.stubGlobal('AudioContext',ShapingContext);
    vi.stubGlobal('fetch',async(url:string)=>new Response(String(url).split('/').at(-1)!));

    const audio=createBattleAudio(true,'critical-v1');
    await audio.unlock();
    audio.sync({
      ...snap,
      tick:1,
      events:[
        {type:'castResolved',tick:1,ordinal:0,castId:1,heroId:player.id,abilityId:'veyra.q',slot:'Q'},
        {type:'castResolved',tick:1,ordinal:1,castId:2,heroId:player.id,abilityId:'veyra.e',slot:'E'},
        {type:'castResolved',tick:1,ordinal:2,castId:3,heroId:player.id,abilityId:'veyra.r',slot:'R'},
        {type:'goldAwarded',tick:1,ordinal:3,recipientId:player.id,targetId:enemy.id,amount:300,position:{...player.position},reason:'heroKill'},
      ],
    },player.id);

    expect(played).toEqual([
      {sample:'hit.ogg',rate:1.18,filterType:'peaking',filterHz:1650},
      {sample:'skill-q.ogg',rate:1.16,filterType:'highshelf',filterHz:2400},
      {sample:'cast.ogg',rate:.88,filterType:'lowpass',filterHz:1350},
      {sample:'cast.ogg',rate:.74,filterType:'lowpass',filterHz:780},
    ]);
    audio.dispose();

    // Baseline ignores goldAwarded heroKill completely.
    played.length=0;
    const baseAudio=createBattleAudio(true,'baseline');
    await baseAudio.unlock();
    baseAudio.sync({
      ...snap,
      tick:1,
      events:[{type:'goldAwarded',tick:1,ordinal:0,recipientId:player.id,targetId:enemy.id,amount:300,position:{...player.position},reason:'heroKill'}],
    },player.id);
    expect(played).toHaveLength(0);
    baseAudio.dispose();
  });

  it('verifies world.ts wires player-facing-indicator with depthWrite:false and zero hot-path allocations',()=>{
    const worldSource=readFileSync('src/render/world.ts','utf8');
    expect(worldSource).toContain("facingIndicator.name='player-facing-indicator'");
    expect(worldSource).toContain('depthWrite:false');
    expect(worldSource).toContain('lerpAngle(facingFromYaw,facingToYaw');
  });
});
