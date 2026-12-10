// @vitest-environment jsdom
import {readFileSync} from 'node:fs';
import {describe,expect,it} from 'vitest';
import * as THREE from 'three';
import {Simulation} from '../../src/sim/simulation.js';
import {createHealthBars} from '../../src/render/health.js';
import {createImpacts} from '../../src/render/impact.js';

const navigation={
  closestPoint:(point:{x:number;z:number})=>({...point}),
  findPath:(start:{x:number;z:number},end:{x:number;z:number})=>({success:true,points:[start,end],reason:null}),
};

describe('Wave 9: Zero-GC 3D Health Bar De-Overlapping, Dual-Contrast Order Ripples, and HUD Pill Contrast',()=>{
  it('separates overlapping 3D overhead bars in screen space with strict priority (player > hero > structure > minion) and zero Vector3 allocations',()=>{
    const sim=new Simulation({seed:1,contentVersion:11,navigation});
    const base=sim.snapshot();
    const player=base.heroes[0]!,enemy=base.heroes[1]!;
    const scene=new THREE.Scene(),actors=new THREE.Group();
    scene.add(actors);

    const clusteredEntities=[
      {...base.entities.find(e=>e.id===player.id)!,position:{x:0,z:0}},
      {...base.entities.find(e=>e.id===enemy.id)!,position:{x:0.15,z:0.10}},
      {id:9001,kind:'minion' as const,team:0 as const,alive:true,invulnerable:false,position:{x:0.10,z:-0.08},radius:0.55,hp:320,maxHp:360},
      {id:9002,kind:'minion' as const,team:1 as const,alive:true,invulnerable:false,position:{x:-0.12,z:0.06},radius:0.55,hp:290,maxHp:360},
      {id:9003,kind:'minion' as const,team:1 as const,alive:true,invulnerable:false,position:{x:0.05,z:0.14},radius:0.55,hp:240,maxHp:360},
    ];

    for(const entity of clusteredEntities){
      const anchor=new THREE.Object3D();
      anchor.name=`${entity.kind==='hero'?'hero':'entity'}-${entity.id}`;
      anchor.position.set(entity.position.x,0,entity.position.z);
      actors.add(anchor);
    }
    actors.updateMatrixWorld(true);

    const camera=new THREE.PerspectiveCamera(45,1280/900,0.5,200);
    camera.position.set(0,22,19);
    camera.lookAt(0,0,0);
    camera.updateMatrixWorld(true);
    camera.updateProjectionMatrix();

    const bars=createHealthBars(scene,sim.catalog);
    bars.sync({
      ...base,
      tick:30,
      timeSeconds:1.0,
      entities:clusteredEntities,
      heroes:[
        {...player,position:{x:0,z:0}},
        {...enemy,position:{x:0.15,z:0.10}},
      ],
    },actors,player.id);
    bars.draw(camera);

    const playerBar=scene.getObjectByName(`health-${player.id}`)!;
    const enemyBar=scene.getObjectByName(`health-${enemy.id}`)!;
    const minion1Bar=scene.getObjectByName('health-9001')!;
    const minion2Bar=scene.getObjectByName('health-9002')!;
    const minion3Bar=scene.getObjectByName('health-9003')!;

    expect(playerBar.position.y).toBeCloseTo(2.5,5);
    expect(enemyBar.position.y).toBeGreaterThan(playerBar.position.y+0.25);

    const projectNdcY=(pos:THREE.Vector3)=>pos.clone().project(camera).y;
    expect(projectNdcY(enemyBar.position)-projectNdcY(playerBar.position)).toBeGreaterThan(0.02);

    const minionNaturalY=0.55*0.75+0.5;
    for(const mBar of [minion1Bar,minion2Bar,minion3Bar]){
      expect(mBar.position.y).toBeGreaterThanOrEqual(minionNaturalY-1e-5);
      expect(mBar.position.y).toBeLessThanOrEqual(minionNaturalY+1.85+1e-4);
    }
    const sortedMinionNdcY=[minion1Bar,minion2Bar,minion3Bar].map(b=>projectNdcY(b.position)).sort((a,b)=>a-b);
    expect(sortedMinionNdcY[2]!-sortedMinionNdcY[0]!).toBeGreaterThan(0.02);

    expect(readFileSync('src/render/health.ts','utf8')).not.toMatch(/new\s+(?:THREE\.)?Vector3/);
    bars.dispose();
  });

  it('adds dark contrast order-ripple-backdrop beneath move and attackMove ground confirmation rings and recycles pooled backdrop materials',()=>{
    const scene=new THREE.Scene();
    const impacts=createImpacts(scene);
    const feedback=scene.getObjectByName('battle-feedback')!;

    impacts.spawnOrderRipple({x:2,z:-1},'move');
    impacts.spawnOrderRipple({x:-4,z:3},'attackMove');

    const moveGroup=feedback.getObjectByName('order-move-ripple') as THREE.Group;
    const attackGroup=feedback.getObjectByName('order-attack-move-ripple') as THREE.Group;
    const moveBackdrop=moveGroup.getObjectByName('order-ripple-backdrop') as THREE.Mesh;
    const moveOuter=moveGroup.getObjectByName('order-ripple-outer') as THREE.Mesh;
    const attackBackdrop=attackGroup.getObjectByName('order-ripple-backdrop') as THREE.Mesh;

    expect(moveBackdrop).toBeDefined();
    expect(attackBackdrop).toBeDefined();
    expect(moveBackdrop.renderOrder).toBe(13);
    expect(moveOuter.renderOrder).toBe(14);
    expect((moveBackdrop.material as THREE.MeshBasicMaterial).color.getHex()).toBe(0x07211c);
    expect((attackBackdrop.material as THREE.MeshBasicMaterial).color.getHex()).toBe(0x240c06);
    expect((moveBackdrop.material as THREE.MeshBasicMaterial).depthTest).toBe(false);
    expect(moveBackdrop.scale.x).toBeGreaterThan(moveOuter.scale.x);

    const startScale=moveBackdrop.scale.x;
    const startOpacity=(moveBackdrop.material as THREE.MeshBasicMaterial).opacity;
    impacts.draw(0);
    impacts.draw(0.12);
    expect(moveBackdrop.scale.x).toBeLessThan(startScale);
    expect((moveBackdrop.material as THREE.MeshBasicMaterial).opacity).toBeLessThan(startOpacity);

    for(let i=0;i<4;i++)impacts.draw(0.1);
    expect(feedback.children).toHaveLength(0);
    impacts.dispose();
  });

  it('equips both index.html and candidate.html with dark skill-label pills above the 3.5deg cooldown ray and deep dark shield-digit halos',()=>{
    for(const htmlFile of ['index.html','candidate.html']){
      const html=readFileSync(htmlFile,'utf8');
      expect(html).toContain('background:#061417c8');
      expect(html).toContain('text-shadow:0 1px 2px #000,0 0 5px #031014,0 0 2px #000');
    }
  });
});
