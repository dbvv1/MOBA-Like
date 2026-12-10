// @vitest-environment jsdom
import {readFileSync} from 'node:fs';
import {describe,expect,it,vi} from 'vitest';
import * as THREE from 'three';
import {Simulation} from '../../src/sim/simulation.js';
import {createTargeting,targetingPlan} from '../../src/render/targeting.js';
import {createHealthBars} from '../../src/render/health.js';
import {createImpacts} from '../../src/render/impact.js';
import {createEffects} from '../../src/render/effects.js';

const navigation={
  closestPoint:(point:{x:number;z:number})=>({...point}),
  findPath:(start:{x:number;z:number},end:{x:number;z:number})=>({success:true,points:[start,end],reason:null}),
};

describe('Wave 6 Track F: AAA 3D World Readability',()=>{
  it('renders dual-contrast skill-targeting-backdrop beneath LineSegments while preserving inspect() vertex contracts and zero-GC hot path',()=>{
    const sim=new Simulation({seed:1,contentVersion:11,navigation});
    const snap=sim.snapshot(),hero=snap.heroes[0]!;
    const scene=new THREE.Scene();
    const targeting=createTargeting(scene);

    const backdrop=scene.getObjectByName('skill-targeting-backdrop') as THREE.Group;
    expect(backdrop).toBeDefined();
    expect(backdrop.visible).toBe(false);

    // Ready directional skillshot: range halo + corridor fill + twin dark rails + arrowhead tip.
    const qPlan=targetingPlan(hero,'Q',{point:{x:hero.position.x+6,z:hero.position.z},entityId:null},snap,sim.catalog)!;
    targeting.update(qPlan);
    expect(backdrop.visible).toBe(true);
    expect(targeting.inspect().lines).toEqual([
      {name:'cast-range',visible:true,vertices:96},
      {name:'requested-target',visible:true,vertices:12},
      expect.objectContaining({name:'aim-auxiliary',visible:true}),
    ]);

    const rangeHalo=backdrop.getObjectByName('range-contrast-halo') as THREE.Mesh;
    const corridorGroup=backdrop.getObjectByName('direction-corridor-backdrop') as THREE.Group;
    const discGroup=backdrop.getObjectByName('target-disc-backdrop') as THREE.Group;
    expect(rangeHalo.renderOrder).toBe(4);
    expect((targeting.root.getObjectByName('requested-target') as THREE.LineSegments).renderOrder).toBe(6);
    expect((rangeHalo.material as THREE.MeshBasicMaterial).color.getHex()).toBe(0x0d211d);
    expect(rangeHalo.scale.x).toBeCloseTo(qPlan.range);
    expect(corridorGroup.visible).toBe(true);
    expect(discGroup.visible).toBe(false);

    const corridorFill=corridorGroup.getObjectByName('corridor-fill') as THREE.Mesh;
    const leftRail=corridorGroup.getObjectByName('corridor-rail-left') as THREE.Mesh;
    const rightRail=corridorGroup.getObjectByName('corridor-rail-right') as THREE.Mesh;
    const arrowhead=corridorGroup.getObjectByName('corridor-arrowhead') as THREE.Mesh;
    expect((corridorFill.material as THREE.MeshBasicMaterial).color.getHex()).toBe(0xf5f0ae);
    expect((leftRail.material as THREE.MeshBasicMaterial).color.getHex()).toBe(0x10221e);
    expect((rightRail.material as THREE.MeshBasicMaterial).color.getHex()).toBe(0x10221e);
    expect(leftRail.position.x).toBeCloseTo(-qPlan.width);
    expect(rightRail.position.x).toBeCloseTo(qPlan.width);
    expect(arrowhead.position.z).toBeCloseTo(qPlan.length);

    // Cooldown & Mana OOM switch backdrop fill + dark edge rail contrast palettes without allocating new meshes/geometries.
    const fillGeom=corridorFill.geometry;
    const cdPlan=targetingPlan({...hero,cooldowns:{...hero.cooldowns,Q:45}},'Q',{point:{x:hero.position.x+6,z:hero.position.z},entityId:null},snap,sim.catalog)!;
    targeting.update(cdPlan);
    expect(corridorFill.geometry).toBe(fillGeom);
    expect((corridorFill.material as THREE.MeshBasicMaterial).color.getHex()).toBe(0xffa733);
    expect((leftRail.material as THREE.MeshBasicMaterial).color.getHex()).toBe(0x2a1405);
    expect((arrowhead.material as THREE.MeshBasicMaterial).color.getHex()).toBe(0xffb84d);

    const oomPlan=targetingPlan({...hero,mana:0},'Q',{point:{x:hero.position.x+6,z:hero.position.z},entityId:null},snap,sim.catalog)!;
    targeting.update(oomPlan);
    expect((corridorFill.material as THREE.MeshBasicMaterial).color.getHex()).toBe(0x6fd0ff);
    expect((leftRail.material as THREE.MeshBasicMaterial).color.getHex()).toBe(0x081d30);
    expect((arrowhead.material as THREE.MeshBasicMaterial).color.getHex()).toBe(0x7fd4ff);

    // Point / AoE target switches cleanly to target-disc-backdrop + dark contrast rim.
    const ePlan=targetingPlan(hero,'E',{point:{x:hero.position.x+3,z:hero.position.z+1},entityId:null},snap,sim.catalog)!;
    targeting.update(ePlan);
    expect(corridorGroup.visible).toBe(false);
    expect(discGroup.visible).toBe(true);
    const discFill=discGroup.getObjectByName('target-disc-fill') as THREE.Mesh;
    const discRim=discGroup.getObjectByName('target-disc-rim') as THREE.Mesh;
    expect(discFill.scale.x).toBeCloseTo(ePlan.width);
    expect(discRim.scale.x).toBeCloseTo(ePlan.width);
    expect((discFill.material as THREE.MeshBasicMaterial).depthTest).toBe(false);
    expect((discRim.material as THREE.MeshBasicMaterial).depthWrite).toBe(false);

    targeting.update(null);
    expect(backdrop.visible).toBe(false);
    expect(targeting.root.visible).toBe(false);

    const haloDispose=vi.spyOn(rangeHalo.geometry,'dispose');
    const haloMatDispose=vi.spyOn(rangeHalo.material as THREE.Material,'dispose');
    targeting.dispose();
    targeting.dispose();
    expect(haloDispose).toHaveBeenCalledTimes(1);
    expect(haloMatDispose).toHaveBeenCalledTimes(1);
    expect(scene.children).toHaveLength(0);
  });

  it('elevates anti-occlusion hero bars with all-hero bezels, 0.16s hold + exponential ghost damage decay, and 250-HP/1000-HP tick dividers',()=>{
    const sim=new Simulation({seed:1,contentVersion:11,navigation});
    const base=sim.snapshot();
    const player=base.heroes[0]!,enemy=base.heroes[1]!;
    const scene=new THREE.Scene(),actors=new THREE.Group();
    scene.add(actors);
    for(const entity of base.entities){
      const anchor=new THREE.Object3D();
      anchor.name=`${entity.kind==='hero'?'hero':'entity'}-${entity.id}`;
      anchor.position.set(entity.position.x,0,entity.position.z);
      actors.add(anchor);
    }
    actors.updateMatrixWorld(true);

    const bars=createHealthBars(scene,sim.catalog);
    const snap0={
      ...base,
      tick:30,
      timeSeconds:1.0,
      entities:base.entities.map(e=>e.id===player.id?{...e,hp:1250,maxHp:1250}:e.id===enemy.id?{...e,hp:2100,maxHp:2100}:e),
      heroes:[
        {...player,hp:1250,maxHp:1250,mana:160,shield:180,castSlot:'Q' as const},
        {...enemy,hp:2100,maxHp:2100},
      ],
    };
    bars.sync(snap0,actors,player.id);

    const playerBar=scene.getObjectByName(`health-${player.id}`)!;
    const enemyBar=scene.getObjectByName(`health-${enemy.id}`)!;
    const towerEntity=base.entities.find(e=>e.kind==='structure'&&e.structureKind==='tower')!;
    const towerBar=scene.getObjectByName(`health-${towerEntity.id}`)!;

    // Anti-occlusion renderOrder hierarchy and all-hero high-contrast bezels.
    expect(playerBar.getObjectByName('health-background')!.renderOrder).toBe(48);
    expect(enemyBar.getObjectByName('health-background')!.renderOrder).toBe(40);
    expect(towerBar.getObjectByName('health-background')!.renderOrder).toBe(24);
    const towerBezel=towerBar.getObjectByName('health-bezel') as THREE.Mesh;
    expect(towerBezel.visible).toBe(true);
    expect(towerBar.getObjectByName('health-ticks')!.children.filter(c=>c.visible).length).toBeGreaterThan(0);

    // Barracks visualHeight roof clearance lifts overhead bar cleanly above isometric rear roof turrets (>= 5.20m).
    const barracksEntity=base.entities.find(e=>e.kind==='structure'&&e.structureKind==='barracks')!;
    const barracksAnchor=actors.getObjectByName(`entity-${barracksEntity.id}`)!;
    barracksAnchor.userData['visualHeight']=3.0;
    bars.sync(snap0,actors,player.id);
    bars.draw(new THREE.PerspectiveCamera());
    expect(scene.getObjectByName(`health-${barracksEntity.id}`)!.position.y).toBeCloseTo(5.20);

    const playerBezel=playerBar.getObjectByName('health-bezel') as THREE.Mesh;
    const enemyBezel=enemyBar.getObjectByName('health-bezel') as THREE.Mesh;
    const playerFrame=playerBar.getObjectByName('health-frame') as THREE.Mesh;
    expect(playerBezel.visible).toBe(true);
    expect(enemyBezel.visible).toBe(true);
    expect(playerFrame.visible).toBe(true);
    expect((playerFrame.material as THREE.MeshBasicMaterial).color.getHex()).toBe(0xf0cf7b);
    expect((playerBezel.material as THREE.MeshBasicMaterial).color.getHex()).toBe(0x0c2420);
    expect((enemyBezel.material as THREE.MeshBasicMaterial).color.getHex()).toBe(0x140a0e);

    // 250-HP scale dividers: 1250 maxHp -> floor(1249/250)=4 active ticks (4th tick = 1000 HP full height).
    const playerTicks=playerBar.getObjectByName('health-ticks')!;
    expect(playerTicks.children).toHaveLength(12);
    const visiblePlayerTicks=playerTicks.children.filter(c=>c.visible);
    expect(visiblePlayerTicks).toHaveLength(4);
    expect(visiblePlayerTicks[3]!.scale.y).toBeGreaterThan(visiblePlayerTicks[0]!.scale.y*1.5);
    expect(visiblePlayerTicks[0]!.position.y).toBeGreaterThan(0);
    expect(visiblePlayerTicks[3]!.position.y).toBeCloseTo(0);

    // 2100 maxHp -> floor(2099/250)=8 active ticks (4th=1000 HP, 8th=2000 HP full height).
    const enemyTicks=enemyBar.getObjectByName('health-ticks')!;
    expect(enemyTicks.children.filter(c=>c.visible)).toHaveLength(8);
    expect(enemyTicks.children[3]!.scale.y).toBeCloseTo(enemyTicks.children[7]!.scale.y);

    // Ghost damage trail: holds for 0.16s after damage, decays deterministically, and snaps down on heal.
    const ghostMesh=playerBar.getObjectByName('health-ghost-fill') as THREE.Mesh;
    const hpMesh=playerBar.getObjectByName('health-fill') as THREE.Mesh;
    expect(ghostMesh.visible).toBe(false);

    // Take 500 damage at t=1.10s (1250 -> 750, ratio 1.0 -> 0.6).
    const damagedSnap={
      ...snap0,
      tick:33,
      timeSeconds:1.1,
      entities:snap0.entities.map(e=>e.id===player.id?{...e,hp:750}:e),
      heroes:[{...snap0.heroes[0]!,hp:750},snap0.heroes[1]!],
    };
    bars.sync(damagedSnap,actors,player.id);
    expect(ghostMesh.visible).toBe(true);
    expect(ghostMesh.renderOrder).toBe(49);
    expect(hpMesh.renderOrder).toBe(50);
    const heldGhostWidth=ghostMesh.scale.x;
    expect(heldGhostWidth).toBeGreaterThan(hpMesh.scale.x*1.5);

    // At t=1.22s (+0.12s < 0.16s hold window): ghostRatio still holds intact.
    bars.sync({...damagedSnap,tick:37,timeSeconds:1.22},actors,player.id);
    expect(ghostMesh.scale.x).toBeCloseTo(heldGhostWidth,4);

    // At t=1.45s (past 0.16s hold window): ghostRatio decays smoothly toward current HP ratio.
    bars.sync({...damagedSnap,tick:44,timeSeconds:1.45},actors,player.id);
    const decayedWidth=ghostMesh.scale.x;
    expect(decayedWidth).toBeLessThan(heldGhostWidth);
    expect(decayedWidth).toBeGreaterThan(hpMesh.scale.x);

    // Heal to 1100 HP at t=1.50s -> ghost snaps down immediately to healed ratio (hiding trailing ghost).
    bars.sync({
      ...damagedSnap,
      tick:45,
      timeSeconds:1.5,
      entities:damagedSnap.entities.map(e=>e.id===player.id?{...e,hp:1100}:e),
      heroes:[{...damagedSnap.heroes[0]!,hp:1100},damagedSnap.heroes[1]!],
    },actors,player.id);
    expect(ghostMesh.visible).toBe(false);

    expect(readFileSync('src/render/health.ts','utf8')).not.toMatch(/new\s+(?:THREE\.)?Vector3/);
    bars.dispose();
  });

  it('spawns pooled move and attackMove ground confirmation ripples within the 48-burst zero-GC pool',()=>{
    const scene=new THREE.Scene();
    const impacts=createImpacts(scene);
    const feedback=scene.getObjectByName('battle-feedback')!;

    impacts.spawnOrderRipple({x:4.5,z:-2.25},'move');
    impacts.spawnOrderRipple({x:-3.0,z:6.5},'attackMove');
    expect(feedback.children).toHaveLength(2);

    const moveGroup=feedback.getObjectByName('order-move-ripple') as THREE.Group;
    const attackGroup=feedback.getObjectByName('order-attack-move-ripple') as THREE.Group;
    expect(moveGroup.position.toArray()).toEqual([4.5,.07,-2.25]);
    expect(attackGroup.position.toArray()).toEqual([-3,.07,6.5]);

    const moveOuter=moveGroup.getObjectByName('order-ripple-outer') as THREE.Mesh;
    const moveInner=moveGroup.getObjectByName('order-ripple-inner') as THREE.Mesh;
    const attackOuter=attackGroup.getObjectByName('order-ripple-outer') as THREE.Mesh;
    expect((moveOuter.material as THREE.MeshBasicMaterial).color.getHex()).toBe(0x7ef5d4);
    expect((attackOuter.material as THREE.MeshBasicMaterial).color.getHex()).toBe(0xff8460);
    expect((moveOuter.material as THREE.MeshBasicMaterial).depthWrite).toBe(false);
    expect((moveOuter.material as THREE.MeshBasicMaterial).depthTest).toBe(false);
    expect(moveOuter.renderOrder).toBe(14);
    expect(moveInner.renderOrder).toBe(15);

    const outerStart=moveOuter.scale.x;
    const innerStart=moveInner.scale.x;
    impacts.draw(0);
    impacts.draw(.1);
    // Outer ring contracts inward while inner core expands outward.
    expect(moveOuter.scale.x).toBeLessThan(outerStart);
    expect(moveInner.scale.x).toBeGreaterThan(innerStart);

    // Duration is 0.34s: four 0.1s steps total expire and recycle materials cleanly.
    for(let i=0;i<3;i++)impacts.draw(.1);
    expect(feedback.children).toHaveLength(0);

    // Exceeding MAX_BURSTS=48 recycles pooled materials and bounds live objects at 48.
    for(let i=0;i<56;i++)impacts.spawnOrderRipple({x:i,z:0},i%2===0?'move':'attackMove');
    expect(feedback.children).toHaveLength(48);

    impacts.dispose();
    expect(scene.children).toHaveLength(0);
  });

  it('animates observed-travel wake trails on morrow.q, solen.q, and kael.q and rotates inner concentric zone runes',()=>{
    const sim=new Simulation({seed:1,contentVersion:11,navigation});
    const base=sim.snapshot();
    const scene=new THREE.Scene();
    const effects=createEffects(scene);

    // Spawn frame: trails MUST be hidden (observed travel = 0, never inventing launch history).
    effects.sync({
      ...base,
      tick:5,
      projectiles:[
        {id:11,team:0,abilityId:'morrow.q',position:{x:0,z:0},direction:{x:1,z:0},width:1.1},
        {id:12,team:0,abilityId:'solen.q',position:{x:0,z:2},direction:{x:1,z:0},width:1.15},
        {id:13,team:0,abilityId:'kael.q',position:{x:0,z:4},direction:{x:1,z:0},width:1.3},
      ],
      zones:[
        {id:21,team:0,abilityId:'veyra.e',position:{x:3,z:-1},radius:2.8,expiresTick:90},
      ],
    });
    effects.draw(1);

    const morrowTrail=effects.root.getObjectByName('morrow-briar-trail') as THREE.Mesh;
    const solenTrail=effects.root.getObjectByName('solen-flare-trail') as THREE.Mesh;
    const kaelCore=effects.root.getObjectByName('kael-cleave-core') as THREE.Mesh;
    const kaelTrail=effects.root.getObjectByName('kael-cleave-trail') as THREE.Mesh;
    expect(kaelCore).toBeDefined();
    expect(morrowTrail.visible).toBe(false);
    expect(solenTrail.visible).toBe(false);
    expect(kaelTrail.visible).toBe(false);
    expect(effects.root.getObjectByName('projectile-13')!.scale.x).toBeCloseTo(1.3);

    const zoneGroup=effects.root.getObjectByName('zone-21')!;
    const zoneRune=zoneGroup.getObjectByName('zone-inner-rune') as THREE.Mesh;
    expect(zoneRune).toBeDefined();
    expect(zoneGroup.getObjectByName('zone-backdrop-rim')).toBeDefined();
    expect((zoneRune.material as THREE.MeshBasicMaterial).opacity).toBeCloseTo(.62);
    expect((zoneRune.material as THREE.MeshBasicMaterial).depthWrite).toBe(false);
    const inspectedZone=effects.inspect().find(item=>item.name==='zone-21')!;
    expect(inspectedZone.meshes).toBe(4);
    expect(inspectedZone.position).toEqual({x:3,y:.055,z:-1});
    const spin0=zoneRune.rotation.z;

    // Advance one simulation tick: trails extend strictly by observed travel and zone rune rotates deterministically.
    effects.sync({
      ...base,
      tick:8,
      projectiles:[
        {id:11,team:0,abilityId:'morrow.q',position:{x:1.4,z:0},direction:{x:1,z:0},width:1.1},
        {id:12,team:0,abilityId:'solen.q',position:{x:1.5,z:2},direction:{x:1,z:0},width:1.15},
        {id:13,team:0,abilityId:'kael.q',position:{x:1.6,z:4},direction:{x:1,z:0},width:1.3},
      ],
      zones:[
        {id:21,team:0,abilityId:'veyra.e',position:{x:3,z:-1},radius:2.8,expiresTick:90},
      ],
    });
    effects.draw(.5);
    expect(morrowTrail.visible).toBe(true);
    expect(solenTrail.visible).toBe(true);
    expect(kaelTrail.visible).toBe(true);
    expect(morrowTrail.scale.z*1.1).toBeCloseTo(.7);
    expect(solenTrail.scale.z*1.15).toBeCloseTo(.75);
    expect(kaelTrail.scale.z*1.3).toBeCloseTo(.8);
    const spinHalf=zoneRune.rotation.z;
    expect(spinHalf).toBeGreaterThan(spin0);

    effects.draw(1);
    expect(morrowTrail.scale.z*1.1).toBeCloseTo(1.4);
    expect(zoneRune.rotation.z).toBeGreaterThan(spinHalf);

    effects.dispose();
    expect(scene.children).toHaveLength(0);
  });
});
