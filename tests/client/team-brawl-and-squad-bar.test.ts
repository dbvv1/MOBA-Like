// @vitest-environment jsdom
import {readFileSync} from 'node:fs';
import {afterEach,describe,expect,it} from 'vitest';
import * as THREE from 'three';
import {getContent} from '../../src/content/catalog.js';
import {createHeroSelection,matchHeroes} from '../../src/ui/hero-selection.js';
import {LocalMatch,decodeMatchSave,restoreMatch} from '../../src/save/match.js';
import {HeroBot} from '../../src/sim/ai.js';
import {createDetourNavigation} from '../../src/sim/navigation.js';
import {Simulation} from '../../src/sim/simulation.js';
import {createHealthBars} from '../../src/render/health.js';
import {createImpacts} from '../../src/render/impact.js';
import {createSquadBar} from '../../src/ui/squad-bar.js';

const testNavigation=()=>createDetourNavigation(new Uint8Array(readFileSync('src/sim/nav/lane.navmesh')));

describe('Waves 12-13: Milestone B 2v2/3v3 Team Brawl, Multi-Hero Synergy Save/Restore, Allied Squad Bar & Full-Plate Order Ripple',()=>{
  afterEach(()=>{
    document.body.replaceChildren();
  });

  it('composes synergistic non-duplicate 1v1, 2v2, and 3v3 rosters and wires #mode-select cleanly',()=>{
    const catalog=getContent(11);
    expect(matchHeroes(catalog,'kael','solen',1)).toEqual([['kael'],['solen']]);
    const r2=matchHeroes(catalog,'kael','solen',2);
    expect(r2[0]).toHaveLength(2);
    expect(r2[1]).toHaveLength(2);
    expect(new Set(r2[0]).size).toBe(2);
    expect(new Set(r2[1]).size).toBe(2);

    const r3=matchHeroes(catalog,'kael','solen',3);
    expect(r3).toEqual([['kael','morrow','veyra'],['solen','kael','morrow']]);

    const heroSel=document.createElement('select');
    const oppSel=document.createElement('select');
    const modeSel=document.createElement('select');
    const details=document.createElement('div');
    const sel=createHeroSelection(heroSel,details,catalog,s=>s,oppSel,modeSel);
    expect(sel.read()).toEqual([['veyra'],['veyra']]);

    heroSel.value='kael';
    oppSel.value='solen';
    modeSel.value='3';
    modeSel.dispatchEvent(new Event('change'));
    expect(sel.read()).toEqual([['kael','morrow','veyra'],['solen','kael','morrow']]);
    expect(details.textContent).toContain('3v3');
    expect(details.textContent).toContain('Kael, Morrow, Veyra vs Solen, Kael, Morrow');
  });

  it('reproduces bit-identical 3v3 LocalMatch checkpoints across save/restore and rejects asymmetric rosters',async()=>{
    const nav=await testNavigation();
    const catalog=getContent(11);
    const roster=matchHeroes(catalog,'kael','solen',3);

    expect(()=>new LocalMatch({
      seed:5,contentVersion:11,heroIdsByTeam:[['kael','veyra'],['solen']],
      maxMatchSeconds:600,botSeed:1002,botDifficulty:'normal',
    },nav,'brawl-id')).toThrow(/symmetric/);

    const m1=new LocalMatch({
      seed:5,contentVersion:11,heroIdsByTeam:roster,
      maxMatchSeconds:catalog.rules.maxMatchSeconds,botSeed:2026,botDifficulty:'normal',
    },nav,'brawl-id');
    expect(m1.simulation.snapshot().heroes).toHaveLength(6);

    const playerBot=new HeroBot({team:0,slotIndex:0,difficulty:'high',seed:9001});
    for(let t=0;t<450&&!m1.simulation.isComplete();t++){
      m1.step(playerBot.think(m1.simulation));
    }
    const saved=decodeMatchSave(JSON.stringify(m1.checkpoint({cameraLocked:false})),'brawl-id');
    expect(saved.recipe.heroIdsByTeam).toEqual(roster);
    expect(saved.view.cameraLocked).toBe(false);

    const m2=await restoreMatch(saved,nav,'brawl-id');
    expect(m2.simulation.finalHash()).toBe(m1.simulation.finalHash());
    for(let t=0;t<180&&!m1.simulation.isComplete();t++){
      const cmds=t%30===0?[{type:'attackMove' as const,heroId:m1.playerId,point:{x:20,z:0}}]:[];
      m1.step(cmds);
      m2.step(cmds);
    }
    expect(m2.simulation.finalHash()).toBe(m1.simulation.finalHash());
  },30_000);

  it('renders cerulean-azure 3D bars for allied teammates distinct from player emerald, enemy crimson, and minion sage, plus full-plate ease-out order ripples',async()=>{
    const nav=await testNavigation();
    const catalog=getContent(11);
    const sim=new Simulation({
      seed:1,contentVersion:11,navigation:nav,heroesPerTeam:3,
      heroIdsByTeam:matchHeroes(catalog,'kael','solen',3),
    });
    const snap=sim.snapshot();
    const player=snap.heroes[0]!;
    const allyHero=snap.heroes[1]!;
    const enemyHero=snap.heroes[3]!;

    const scene=new THREE.Scene(),actors=new THREE.Group();
    scene.add(actors);
    for(const entity of snap.entities){
      const anchor=new THREE.Object3D();
      anchor.name=`${entity.kind==='hero'?'hero':'entity'}-${entity.id}`;
      anchor.position.set(entity.position.x,0,entity.position.z);
      actors.add(anchor);
    }
    actors.updateMatrixWorld(true);

    const bars=createHealthBars(scene,catalog);
    bars.sync(snap,actors,player.id);

    const fillHex=(id:number)=>((scene.getObjectByName(`health-${id}`)!.getObjectByName('health-fill') as THREE.Mesh).material as THREE.MeshBasicMaterial).color.getHex();
    expect(fillHex(player.id)).toBe(0x3ecf8e);
    expect(fillHex(allyHero.id)).toBe(0x4ec4eb);
    expect(fillHex(enemyHero.id)).toBe(0xe84d5b);
    bars.dispose();

    const impactScene=new THREE.Scene();
    const impacts=createImpacts(impactScene);
    impacts.spawnOrderRipple({x:3,z:1},'move');
    const group=impactScene.getObjectByName('battle-feedback')!.getObjectByName('order-move-ripple') as THREE.Group;
    const backdrop=group.getObjectByName('order-ripple-backdrop') as THREE.Mesh;
    const backdropMat=backdrop.material as THREE.MeshBasicMaterial;
    expect(backdropMat.opacity).toBeCloseTo(0.88,2);
    impacts.draw(0);
    impacts.draw(0.102); // progress = 0.30 -> quadratic ease-out 0.88 * (1 - 0.09) = 0.8008 > 0.78!
    expect(backdropMat.opacity).toBeGreaterThan(0.78);
    impacts.dispose();
  });

  it('auto-hides squad-bar in 1v1 and renders F2/F3 allied teammate cards with ultimate ready pip and camera focus in 3v3',async()=>{
    const nav=await testNavigation();
    const catalog=getContent(11);
    const host=document.createElement('div');
    const canvas=document.createElement('canvas');
    canvas.tabIndex=0;
    host.append(canvas);
    document.body.append(host);
    canvas.focus();

    const focused:Array<{x:number;z:number}>=[];
    const squad=createSquadBar(host,catalog,{onFocusAlly:(x,z)=>focused.push({x,z})});

    const sim1=new Simulation({seed:1,contentVersion:11,navigation:nav,heroesPerTeam:1,heroIdsByTeam:[['veyra'],['solen']]});
    squad.update(sim1.snapshot(),sim1.snapshot().heroes[0]!.id);
    expect(squad.element.hidden).toBe(true);

    const sim3=new Simulation({seed:1,contentVersion:11,navigation:nav,heroesPerTeam:3,heroIdsByTeam:matchHeroes(catalog,'kael','solen',3)});
    const snap3=sim3.snapshot();
    const p=snap3.heroes[0]!,a1=snap3.heroes[1]!,a2=snap3.heroes[2]!;
    squad.update({
      ...snap3,
      tick:300,
      heroes:snap3.heroes.map(h=>h.id===a1.id?{...h,level:5,cooldowns:{...h.cooldowns,R:0}}:h.id===a2.id?{...h,alive:false,hp:0,respawnAtTick:480,cooldowns:{...h.cooldowns,R:300}}:h),
    },p.id);

    expect(squad.element.hidden).toBe(false);
    const cards=[...squad.element.querySelectorAll<HTMLButtonElement>('.squad-ally-card')];
    expect(cards).toHaveLength(2);
    expect(cards[0]!.textContent).toContain('Morrow');
    expect(cards[0]!.textContent).toContain('F2');
    expect(cards[0]!.textContent).toContain('R Ready');
    expect(cards[0]!.querySelector<HTMLElement>('.squad-ult-pip')!.dataset['ready']).toBe('true');

    expect(cards[1]!.textContent).toContain('Veyra');
    expect(cards[1]!.textContent).toContain('F3');
    expect(cards[1]!.textContent).toContain('Respawning 6.0s');
    expect(cards[1]!.querySelector<HTMLElement>('.squad-ult-pip')!.dataset['ready']).toBe('false');

    // F2 pans to Ally 1; clicking Ally 2 pans to Ally 2.
    window.dispatchEvent(new KeyboardEvent('keydown',{key:'F2',bubbles:true,cancelable:true}));
    expect(focused).toHaveLength(1);
    expect(focused[0]).toEqual({x:a1.position.x,z:a1.position.z});

    cards[1]!.click();
    expect(focused).toHaveLength(2);
    expect(focused[1]).toEqual({x:a2.position.x,z:a2.position.z});

    squad.dispose();
  });

  it('supports Wave 14 5v5 ARAM with 10 distinct non-overlapping spawns, deterministic save/restore, and F2-F5 compact squad bar',async()=>{
    const nav=await testNavigation();
    const catalog=getContent(11);

    const r5=matchHeroes(catalog,'kael','solen',5);
    expect(r5[0]).toHaveLength(5);
    expect(r5[1]).toHaveLength(5);
    expect(new Set(r5[0]).size).toBe(4);
    expect(new Set(r5[1]).size).toBe(4);

    const heroSel=document.createElement('select');
    const oppSel=document.createElement('select');
    const modeSel=document.createElement('select');
    const details=document.createElement('div');
    const sel=createHeroSelection(heroSel,details,catalog,s=>s,oppSel,modeSel);
    modeSel.value='5';
    modeSel.dispatchEvent(new Event('change'));
    expect(sel.read()[0]).toHaveLength(5);
    expect(sel.read()[1]).toHaveLength(5);
    expect(details.textContent).toContain('5v5');

    // Reject unsupported 4v4 roster
    expect(()=>new LocalMatch({
      seed:7,contentVersion:11,heroIdsByTeam:[['kael','morrow','veyra','solen'],['solen','kael','morrow','veyra']],
      maxMatchSeconds:600,botSeed:1004,botDifficulty:'normal',
    },nav,'aram-id')).toThrow(/symmetric 1v1, 2v2, 3v3, or 5v5/);

    const m5=new LocalMatch({
      seed:7,contentVersion:11,heroIdsByTeam:r5,
      maxMatchSeconds:catalog.rules.maxMatchSeconds,botSeed:5050,botDifficulty:'normal',
    },nav,'aram-id');
    const snap5=m5.simulation.snapshot();
    expect(snap5.heroes).toHaveLength(10);

    // Every teammate on each side starts with clean separation (> 1.8m)
    for(const team of [0,1] as const){
      const teamHeroes=snap5.heroes.filter(h=>h.team===team);
      expect(teamHeroes).toHaveLength(5);
      for(let i=0;i<teamHeroes.length;i++){
        for(let j=i+1;j<teamHeroes.length;j++){
          const dx=teamHeroes[i]!.position.x-teamHeroes[j]!.position.x;
          const dz=teamHeroes[i]!.position.z-teamHeroes[j]!.position.z;
          expect(Math.hypot(dx,dz)).toBeGreaterThan(1.8);
        }
      }
    }

    const playerBot=new HeroBot({team:0,slotIndex:0,difficulty:'high',seed:9055});
    for(let t=0;t<360&&!m5.simulation.isComplete();t++){
      m5.step(playerBot.think(m5.simulation));
    }
    const saved=decodeMatchSave(JSON.stringify(m5.checkpoint({cameraLocked:false})),'aram-id');
    const restored=await restoreMatch(saved,nav,'aram-id');
    expect(restored.simulation.finalHash()).toBe(m5.simulation.finalHash());
    expect(restored.simulation.snapshot().heroes).toHaveLength(10);

    // Compact F2-F5 squad bar for 4 allied teammates
    const host=document.createElement('div');
    const canvas=document.createElement('canvas');
    canvas.tabIndex=0;
    host.append(canvas);
    document.body.append(host);
    canvas.focus();

    const focused:Array<{x:number;z:number}>=[];
    const squad=createSquadBar(host,catalog,{onFocusAlly:(x,z)=>focused.push({x,z})});
    const liveSnap=m5.simulation.snapshot();
    const player=liveSnap.heroes[0]!;
    const allies=liveSnap.heroes.filter(h=>h.team===player.team&&h.id!==player.id);
    expect(allies).toHaveLength(4);
    squad.update(liveSnap,player.id);
    expect(squad.element.hidden).toBe(false);
    expect(squad.element.dataset['compact']).toBe('true');

    const cards=[...squad.element.querySelectorAll<HTMLButtonElement>('.squad-ally-card')].filter(c=>!c.hidden);
    expect(cards).toHaveLength(4);
    expect(cards.map(c=>c.querySelector('.squad-ally-key')?.textContent)).toEqual(['F2','F3','F4','F5']);

    for(let idx=0;idx<4;idx++){
      window.dispatchEvent(new KeyboardEvent('keydown',{key:`F${idx+2}`,bubbles:true,cancelable:true}));
      expect(focused[idx]).toEqual({x:allies[idx]!.position.x,z:allies[idx]!.position.z});
    }
    squad.dispose();
  });
});
