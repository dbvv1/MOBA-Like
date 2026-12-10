// @vitest-environment jsdom
import {readFileSync} from 'node:fs';
import {afterEach,describe,expect,it,vi} from 'vitest';
import {getContent} from '../../src/content/catalog.js';
import {Simulation} from '../../src/sim/simulation.js';
import {createControls} from '../../src/input/controls.js';
import {createCommandNotice} from '../../src/ui/command-notice.js';
import {createHud} from '../../src/ui/hud.js';
import {createMinimap} from '../../src/ui/minimap.js';
import type {GameWorld} from '../../src/render/world.js';

const stubNav={
  closestPoint:(point:{x:number;z:number})=>({...point}),
  findPath:(start:{x:number;z:number},end:{x:number;z:number})=>({success:true,points:[start,end],reason:null}),
  destroy(){},
};

afterEach(()=>{
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  document.body.replaceChildren();
});

describe('Wave 5 Track E: dynamic live blocked-skill countdown & ready transition',()=>{
  it('ticks down aimed cooldown tenth-by-tenth, transitions through OOM deficit, and announces ready aim prompt on recovery',()=>{
    const sim=new Simulation({
      seed:1,
      contentVersion:12,
      navigation:stubNav,
      heroIdsByTeam:[['solen'],['veyra']],
    });
    const baseSnap=sim.snapshot();
    const solenDef=sim.catalog.heroes['solen']!;
    const qAbility=sim.catalog.abilities[solenDef.abilities.Q]!;
    let heroState={
      ...baseSnap.heroes[0]!,
      cooldowns:{Q:84,W:0,E:0,R:0},
      mana:qAbility.manaCost-12,
    };

    const hudRoot=document.createElement('section');
    const canvas=document.createElement('canvas');
    canvas.tabIndex=0;
    document.body.append(canvas,hudRoot);

    const hud=createHud(hudRoot,sim.catalog,slot=>controls.skill(slot),()=>{},()=>{});
    const saySpy=vi.fn((text:string,onlyIfCurrent?:string)=>hud.say(text,onlyIfCurrent));
    const setTargeting=vi.fn();
    const blocked:Array<{reason:string;slot:string}>=[];
    const world={
      canvas,
      setTargeting,
      aim:()=>({point:{x:heroState.position.x+4,z:heroState.position.z},entityId:null}),
      setPointer:vi.fn(),
      leavePointer:vi.fn(),
    } as unknown as GameWorld;

    let tick=10;
    const currentSnapshot=()=>({
      ...baseSnap,
      tick,
      timeSeconds:tick/sim.catalog.rules.tickRate,
      heroes:[heroState,baseSnap.heroes[1]!],
    });

    const controls=createControls(
      world,
      sim.catalog,
      ()=>({snapshot:currentSnapshot(),hero:heroState}),
      ()=>true,
      saySpy,
      ()=>{},
      undefined,
      undefined,
      (reason,slot)=>blocked.push({reason,slot}),
    );

    const liveMessage=()=>hudRoot.querySelector('[data-message]')!.textContent;

    // Press Q while cooling down at 84 ticks (2.8s).
    window.dispatchEvent(new KeyboardEvent('keydown',{key:'q',bubbles:true,cancelable:true}));
    expect(setTargeting).toHaveBeenLastCalledWith('Q');
    expect(blocked).toEqual([{reason:'cooldown',slot:'Q'}]);
    expect(liveMessage()).toBe(`Q ${qAbility.name}: cooling down (2.8s)`);
    const callsAfterPress=saySpy.mock.calls.length;

    // Same formatted tenth (83 ticks -> 2.8s) must not spam redundant say() calls.
    tick=11;
    heroState={...heroState,cooldowns:{...heroState.cooldowns,Q:83}};
    controls.sync();
    hud.update(currentSnapshot(),heroState.id);
    expect(saySpy.mock.calls.length).toBe(callsAfterPress);
    expect(liveMessage()).toBe(`Q ${qAbility.name}: cooling down (2.8s)`);

    // 24 ticks -> 0.8s live update.
    tick=70;
    heroState={...heroState,cooldowns:{...heroState.cooldowns,Q:24}};
    controls.sync();
    hud.update(currentSnapshot(),heroState.id);
    expect(liveMessage()).toBe(`Q ${qAbility.name}: cooling down (0.8s)`);

    // Cooldown reaches 0 while still 12 mana short -> live transition to OOM deficit, then 5 mana short.
    tick=94;
    heroState={...heroState,cooldowns:{...heroState.cooldowns,Q:0},mana:qAbility.manaCost-12};
    controls.sync();
    hud.update(currentSnapshot(),heroState.id);
    expect(liveMessage()).toBe(`Q ${qAbility.name}: need 12 more mana`);

    tick=100;
    heroState={...heroState,mana:qAbility.manaCost-4.2};
    controls.sync();
    hud.update(currentSnapshot(),heroState.id);
    expect(liveMessage()).toBe(`Q ${qAbility.name}: need 5 more mana`);

    // Mana finishes regenerating while player is still holding Q aim -> automatic ready prompt!
    tick=115;
    heroState={...heroState,mana:qAbility.manaCost};
    controls.sync();
    hud.update(currentSnapshot(),heroState.id);
    expect(liveMessage()).toBe(
      `Q ${qAbility.name}: left-click the ground; dashed lines show requested aim, not a guaranteed cast. Esc cancels.`,
    );

    controls.dispose();
    hud.dispose();
  });

  it('ticks down self-cast cooldown live and withdraws on ready without overwriting newer notices',()=>{
    const sim=new Simulation({
      seed:1,
      contentVersion:12,
      navigation:stubNav,
      heroIdsByTeam:[['morrow'],['veyra']],
    });
    const baseSnap=sim.snapshot();
    let heroState={...baseSnap.heroes[0]!,cooldowns:{Q:0,W:60,E:0,R:0}};
    let tick=30;

    const hudRoot=document.createElement('section');
    const canvas=document.createElement('canvas');
    document.body.append(canvas,hudRoot);

    const hud=createHud(hudRoot,sim.catalog,slot=>controls.skill(slot),()=>{},()=>{});
    const world={
      canvas,
      setTargeting:vi.fn(),
      aim:()=>({point:{x:heroState.position.x+2,z:heroState.position.z},entityId:null}),
      setPointer:vi.fn(),
      leavePointer:vi.fn(),
    } as unknown as GameWorld;

    const snap=()=>({
      ...baseSnap,
      tick,
      timeSeconds:tick/sim.catalog.rules.tickRate,
      heroes:[heroState,baseSnap.heroes[1]!],
    });

    const controls=createControls(
      world,
      sim.catalog,
      ()=>({snapshot:snap(),hero:heroState}),
      ()=>true,
      (text,only)=>hud.say(text,only),
      ()=>{},
    );

    const liveMessage=()=>hudRoot.querySelector('[data-message]')!.textContent;

    // Self-cast W (Barkguard) pressed while on 2.0s cooldown.
    controls.skill('W');
    expect(world.setTargeting).toHaveBeenLastCalledWith(null);
    expect(liveMessage()).toBe('W Barkguard: cooling down (2.0s)');

    // Advances to 0.9s (27 ticks).
    tick=63;
    heroState={...heroState,cooldowns:{...heroState.cooldowns,W:27}};
    controls.sync();
    hud.update(snap(),heroState.id);
    expect(liveMessage()).toBe('W Barkguard: cooling down (0.9s)');

    // Cooldown reaches 0 -> stale self-cast cooldown message is cleanly withdrawn.
    tick=90;
    heroState={...heroState,cooldowns:{...heroState.cooldowns,W:0}};
    controls.sync();
    hud.update(snap(),heroState.id);
    expect(liveMessage()).toBe('');

    // If another message replaces [data-message] while self-cast cooldown is active, sync() preserves the replacement.
    tick=100;
    heroState={...heroState,cooldowns:{...heroState.cooldowns,W:45}};
    controls.skill('W');
    expect(liveMessage()).toBe('W Barkguard: cooling down (1.5s)');
    hud.reject('stunned');
    expect(liveMessage()).toBe('Command rejected: stunned');

    tick=115;
    heroState={...heroState,stunned:true,cooldowns:{...heroState.cooldowns,W:0}};
    controls.sync();
    hud.update(snap(),heroState.id);
    expect(liveMessage()).toBe('Command rejected: stunned');

    const notice=createCommandNotice();
    expect(notice.say('first')).toBe(true);
    expect(notice.say('second','mismatch')).toBe(false);
    expect(notice.current()).toBe('first');
    expect(notice.say('second','first')).toBe(true);
    expect(notice.current()).toBe('second');

    // Multi-word camelCase rejections are humanized while single-word codes remain intact.
    hud.reject('alreadyCasting');
    expect(liveMessage()).toBe('Command rejected: ability cast in progress');
    hud.reject('notEnoughGold');
    expect(liveMessage()).toBe('Command rejected: not enough gold');
    hud.reject('cooldown');
    expect(liveMessage()).toBe('Command rejected: cooldown');

    controls.dispose();
    hud.dispose();
  });
});

describe('Wave 5 Track E: 180ms ghost HP bar, shield overlay, conic cooldown sweep, ready flash & equipped shop badges',()=>{
  it('holds ghost HP for 180ms, decays exponentially, snaps on heal/respawn, and anchors/clamps shield bar',()=>{
    const sim=new Simulation({seed:1,contentVersion:12,navigation:stubNav});
    const base=sim.snapshot();
    const player=base.heroes[0]!;
    const root=document.createElement('section');
    document.body.append(root);
    const hud=createHud(root,sim.catalog,()=>{},()=>{},()=>{},undefined,undefined,{heraldText:()=>'FIRST TOWER STANDS'});

    const ghostEl=root.querySelector<HTMLElement>('[data-health-ghost]')!;
    const fillEl=root.querySelector<HTMLElement>('[data-health-fill]')!;
    const shieldEl=root.querySelector<HTMLElement>('[data-shield-fill]')!;
    const heraldEl=root.querySelector<HTMLElement>('[data-herald]')!;

    const widthPct=(el:HTMLElement)=>Number.parseFloat(el.style.width);
    const leftPct=(el:HTMLElement)=>Number.parseFloat(el.style.left);

    // Baseline full HP at t=1.0s (tick 30).
    hud.update({...base,tick:30,timeSeconds:1.0,heroes:[{...player,hp:player.maxHp,shield:0},base.heroes[1]!]},player.id);
    expect(widthPct(fillEl)).toBeCloseTo(100,4);
    expect(widthPct(ghostEl)).toBeCloseTo(100,4);
    expect(shieldEl.dataset['active']).toBe('false');
    expect(heraldEl.textContent).toBe('FIRST TOWER STANDS');

    // Damage hit at t=2.00s: HP drops 100% -> 50%, shield = 20% of maxHp -> anchored at 50%..70%.
    hud.update({
      ...base,
      tick:60,
      timeSeconds:2.0,
      heroes:[{...player,hp:player.maxHp*0.5,shield:player.maxHp*0.2},base.heroes[1]!],
    },player.id);
    expect(widthPct(fillEl)).toBeCloseTo(50,4);
    expect(widthPct(ghostEl)).toBeCloseTo(100,4);
    expect(leftPct(shieldEl)).toBeCloseTo(50,4);
    expect(widthPct(shieldEl)).toBeCloseTo(20,4);
    expect(shieldEl.dataset['active']).toBe('true');

    // Still inside 180ms hold window at t=2.18s -> ghost stays at 100%.
    hud.update({
      ...base,
      tick:65,
      timeSeconds:2.18,
      heroes:[{...player,hp:player.maxHp*0.5,shield:player.maxHp*0.2},base.heroes[1]!],
    },player.id);
    expect(widthPct(ghostEl)).toBeCloseTo(100,4);

    // Decay at t=2.38s (0.20s past hold window): 50 + 50 * exp(-0.20 * 8.5).
    hud.update({
      ...base,
      tick:71,
      timeSeconds:2.38,
      heroes:[{...player,hp:player.maxHp*0.5,shield:0},base.heroes[1]!],
    },player.id);
    const expectedDecayed=(0.5+0.5*Math.exp(-0.2*8.5))*100;
    expect(widthPct(ghostEl)).toBeCloseTo(expectedDecayed,2);
    expect(shieldEl.dataset['active']).toBe('false');

    // Heal / respawn + over-max shield (100% HP + 25% shield) -> ghost snaps to 100% and shield right-clamps to 75%..100%.
    hud.update({
      ...base,
      tick:90,
      timeSeconds:3.0,
      heroes:[{...player,hp:player.maxHp,shield:player.maxHp*0.25},base.heroes[1]!],
    },player.id);
    expect(widthPct(fillEl)).toBeCloseTo(100,4);
    expect(widthPct(ghostEl)).toBeCloseTo(100,4);
    expect(leftPct(shieldEl)).toBeCloseTo(75,4);
    expect(widthPct(shieldEl)).toBeCloseTo(25,4);

    hud.dispose();
  });

  it('sets radial --cd-angle with item cooldownRate, triggers 280ms readyFlash, updates equipped shop badges & K/D towers while preserving skill button smoke invariants',()=>{
    const sim=new Simulation({seed:1,contentVersion:12,navigation:stubNav});
    const base=sim.snapshot();
    const player=base.heroes[0]!;
    const root=document.createElement('section');
    document.body.append(root);
    const hud=createHud(root,sim.catalog,()=>{},()=>{},()=>{});

    const qAbility=sim.catalog.abilities[sim.catalog.heroes[player.definitionId]!.abilities.Q]!;
    // Equip wayfarer_boots (cooldownRate: 0.1) and give 900 gold + 2 kills / 1 death.
    const cdRate=sim.catalog.items['wayfarer_boots']!.cooldownRate;
    const initialTicks=Math.max(1,Math.ceil((qAbility.cooldown/(1+cdRate))*sim.catalog.rules.tickRate));
    const halfTicks=Math.round(initialTicks*0.5);

    // Destroy one enemy tower in snapshot entities -> Towers 4:3.
    const entities=base.entities.map(e=>
      e.kind==='structure'&&e.team!==player.team&&e.structureKind==='tower'&&e.name.includes('Outer')
        ?{...e,alive:false,hp:0}
        :e,
    );

    hud.update({
      ...base,
      tick:30,
      timeSeconds:1.0,
      entities,
      heroes:[{
        ...player,
        gold:900,
        kills:2,
        deaths:1,
        items:['wayfarer_boots'],
        cooldowns:{Q:halfTicks,W:0,E:0,R:0},
      },base.heroes[1]!],
    },player.id);

    expect(root.querySelector('[data-kda]')!.textContent).toBe('K/D 2/1 · Towers 4:3');

    const skillButtons=[...root.querySelectorAll<HTMLButtonElement>('[data-skills] button')];
    expect(skillButtons).toHaveLength(4);
    for(const btn of skillButtons){
      // Browser smoke invariant: ONLY [<img>, <span>] inside each skill button!
      expect([...btn.children].map(c=>c.tagName)).toEqual(['IMG','SPAN']);
    }

    const qBtn=skillButtons[0]!;
    const expectedAngle=`${Math.round((halfTicks/initialTicks)*360)}deg`;
    expect(qBtn.style.getPropertyValue('--cd-angle')).toBe(expectedAngle);
    expect(qBtn.dataset['cooling']).toBe('true');
    expect(qBtn.dataset['readyFlash']).toBe('false');
    expect(qBtn.querySelector('span')!.textContent).toBe(`Q  ${qAbility.name} · ${(halfTicks/30).toFixed(1)}s`);

    // Q finishes cooling down at t=2.00s -> readyFlash pulses true until 2.28s, then false.
    hud.update({
      ...base,
      tick:60,
      timeSeconds:2.0,
      entities,
      heroes:[{
        ...player,
        gold:900,
        kills:2,
        deaths:1,
        items:['wayfarer_boots'],
        cooldowns:{Q:0,W:0,E:0,R:0},
      },base.heroes[1]!],
    },player.id);
    expect(qBtn.style.getPropertyValue('--cd-angle')).toBe('0deg');
    expect(qBtn.dataset['readyFlash']).toBe('true');
    expect(qBtn.querySelector('span')!.textContent).toBe(`Q  ${qAbility.name}`);

    hud.update({
      ...base,
      tick:66,
      timeSeconds:2.20,
      entities,
      heroes:[{...player,kills:2,deaths:1,items:['wayfarer_boots'],cooldowns:{Q:0,W:0,E:0,R:0}},base.heroes[1]!],
    },player.id);
    expect(qBtn.dataset['readyFlash']).toBe('true');

    hud.update({
      ...base,
      tick:69,
      timeSeconds:2.30,
      entities,
      heroes:[{...player,kills:2,deaths:1,items:['wayfarer_boots'],cooldowns:{Q:0,W:0,E:0,R:0}},base.heroes[1]!],
    },player.id);
    expect(qBtn.dataset['readyFlash']).toBe('false');

    // Tactical K/D & Towers strip + Equipped shop state.
    expect(root.querySelector('[data-kda]')!.textContent).toBe('K/D 2/1 · Towers 4:3');
    const shopButtons=[...root.querySelectorAll<HTMLButtonElement>('[data-shop] button')];
    const bootsBtn=shopButtons.find(b=>b.textContent?.includes('Wayfarer Boots'))!;
    const bladeBtn=shopButtons.find(b=>b.textContent?.includes('Sunsteel Blade'))!;
    expect(bootsBtn.dataset['owned']).toBe('true');
    expect(bootsBtn.querySelector('span')!.textContent).toBe('Wayfarer Boots · Equipped');
    expect(bootsBtn.disabled).toBe(true);
    expect(bladeBtn.dataset['owned']).toBe('false');
    expect(bladeBtn.querySelector('span')!.textContent).toBe('Sunsteel Blade · 800g');

    hud.dispose();
  });
});

describe('Wave 5 Track E: tactical interactive lane minimap & non-overlapping responsive CSS',()=>{
  it('projects pointer click/drag to clamped world coordinates, renders 2D lane tactical layers, and cleans up on dispose',()=>{
    const catalog=getContent(12);
    const sim=new Simulation({seed:1,contentVersion:12,navigation:stubNav});
    // Advance past first minion wave spawn (8s = 240 ticks) so minions, heroes, and structures are all active.
    for(let i=0;i<250;i++)sim.step([]);
    const snap=sim.snapshot();
    const player=snap.heroes[0]!;

    const host=document.createElement('section');
    document.body.append(host);
    const panned:Array<{x:number;z:number}>=[];
    const minimap=createMinimap(host,catalog,(worldX,worldZ)=>panned.push({x:worldX,z:worldZ}));

    expect(host.querySelector('[data-minimap]')).not.toBeNull();
    expect(host.querySelector('[data-minimap-title]')?.textContent).toBe('ASHEN LANE');
    const canvas=host.querySelector<HTMLCanvasElement>('.minimap-canvas')!;
    expect(canvas.width).toBe(196);
    expect(canvas.height).toBe(74);
    expect(canvas.getAttribute('aria-label')).toBe('Tactical lane minimap');

    // 1. Graceful jsdom fallback when getContext('2d') is unimplemented/null.
    minimap.update(snap,player.id);
    expect(minimap.inspect().allyStructures).toBe(4);
    expect(minimap.inspect().enemyStructures).toBe(4);
    expect(minimap.inspect().aliveMinions).toBeGreaterThan(0);
    expect(host.querySelector('[data-minimap-towers]')?.textContent).toBe('4:4');

    // 2. Full 2D canvas drawing path including structures, minions, hero facing + player ring, and camera frustum.
    const calls={fillRect:0,strokeRect:0,arc:0,lineTo:0};
    const fakeCtx={
      fillStyle:'',
      strokeStyle:'',
      lineWidth:1,
      clearRect:vi.fn(),
      fillRect:vi.fn(()=>{calls.fillRect++;}),
      strokeRect:vi.fn(()=>{calls.strokeRect++;}),
      beginPath:vi.fn(),
      closePath:vi.fn(),
      moveTo:vi.fn(),
      lineTo:vi.fn(()=>{calls.lineTo++;}),
      arc:vi.fn(()=>{calls.arc++;}),
      fill:vi.fn(),
      stroke:vi.fn(),
    } as unknown as CanvasRenderingContext2D;
    Object.defineProperty(canvas,'getContext',{configurable:true,value:()=>fakeCtx});

    minimap.update(snap,player.id,{x:-24,z:1.5,locked:false});
    expect(calls.fillRect).toBeGreaterThan(8);
    expect(calls.arc).toBeGreaterThan(6);
    expect(calls.lineTo).toBeGreaterThan(4);
    // Outer frame + 4 towers + 1 camera frustum rectangle
    const strokeRectsWithFrustum=calls.strokeRect;
    calls.strokeRect=0;
    minimap.update(snap,player.id);
    expect(strokeRectsWithFrustum).toBe(calls.strokeRect+1);

    // 3. Pointer left-click and drag projection via getBoundingClientRect().
    vi.spyOn(canvas,'getBoundingClientRect').mockReturnValue({
      left:100,
      top:200,
      right:296,
      bottom:274,
      width:196,
      height:74,
      x:100,
      y:200,
      toJSON:()=>({}),
    });

    // Right-click is ignored.
    canvas.dispatchEvent(new MouseEvent('pointerdown',{button:2,clientX:198,clientY:237,bubbles:true}));
    expect(panned).toHaveLength(0);

    // Left-click dead center -> (0, 0) in [-108..108, -9..9].
    canvas.dispatchEvent(new MouseEvent('pointerdown',{button:0,clientX:198,clientY:237,bubbles:true}));
    expect(panned).toHaveLength(1);
    expect(panned[0]!.x).toBeCloseTo(0,4);
    expect(panned[0]!.z).toBeCloseTo(0,4);

    // Drag past right/bottom bounds -> clamps cleanly to (maxX=108, maxZ=9).
    window.dispatchEvent(new MouseEvent('pointermove',{clientX:500,clientY:400,bubbles:true}));
    expect(panned).toHaveLength(2);
    expect(panned[1]).toEqual({x:catalog.map.world.maxX,z:catalog.map.world.maxZ});

    // Drag to top-left corner -> clamps cleanly to (minX=-108, minZ=-9).
    window.dispatchEvent(new MouseEvent('pointermove',{clientX:100,clientY:200,bubbles:true}));
    expect(panned[2]).toEqual({x:catalog.map.world.minX,z:catalog.map.world.minZ});

    // Pointer release ends dragging.
    window.dispatchEvent(new MouseEvent('pointerup',{clientX:100,clientY:200,bubbles:true}));
    window.dispatchEvent(new MouseEvent('pointermove',{clientX:150,clientY:220,bubbles:true}));
    expect(panned).toHaveLength(3);

    minimap.dispose();
    expect(host.querySelector('[data-minimap]')).toBeNull();
  });

  it('wires HudOptions.onPanCamera & cameraView through createHud and keeps responsive non-overlap rules in index.html & candidate.html',()=>{
    const sim=new Simulation({seed:1,contentVersion:12,navigation:stubNav});
    const root=document.createElement('section');
    document.body.append(root);
    const panned:Array<{x:number;z:number}>=[];
    const hud=createHud(root,sim.catalog,()=>{},()=>{},()=>{},undefined,undefined,{
      onPanCamera:(x,z)=>panned.push({x,z}),
    });
    const snap=sim.snapshot();
    hud.update(snap,snap.heroes[0]!.id,null,{x:12,z:-2,locked:true});
    expect(hud.minimap.inspect().cameraFocus).toEqual({x:12,z:-2,locked:true});

    const canvas=root.querySelector<HTMLCanvasElement>('.minimap-canvas')!;
    vi.spyOn(canvas,'getBoundingClientRect').mockReturnValue({
      left:0,top:0,right:196,bottom:74,width:196,height:74,x:0,y:0,toJSON:()=>({}),
    });
    canvas.dispatchEvent(new MouseEvent('pointerdown',{button:0,clientX:147,clientY:37,bubbles:true}));
    window.dispatchEvent(new MouseEvent('pointerup',{bubbles:true}));
    expect(panned).toHaveLength(1);
    expect(panned[0]!.x).toBeCloseTo(54,4);
    expect(panned[0]!.z).toBeCloseTo(0,4);
    hud.dispose();

    for(const file of ['index.html','candidate.html']){
      const html=readFileSync(file,'utf8');
      expect(html).toContain('.minimap-card{position:fixed;right:18px;bottom:18px;z-index:10');
      expect(html).toContain('@media(max-width:1220px){.minimap-card{top:112px;bottom:auto');
      expect(html).toContain('@media(max-width:820px){.minimap-card{display:none}}');
      expect(html).toContain('.skills button[data-cooling=true]::after');
      expect(html).toContain('.skills button[data-ready-flash=true]');
      expect(html).toContain('.shop button[data-owned=true]');
    }
  });
});
