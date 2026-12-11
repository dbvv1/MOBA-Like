// @vitest-environment jsdom
import {afterEach,describe,expect,it,vi} from 'vitest';
import {Simulation} from '../../src/sim/simulation.js';
import {createScoreboard} from '../../src/ui/scoreboard.js';

const navigation={
  closestPoint:(point:{x:number;z:number})=>({...point}),
  findPath:(start:{x:number;z:number},end:{x:number;z:number})=>({success:true,points:[start,end],reason:null}),
};

describe('Wave 10: Tactical [Tab] Scoreboard & Post-Match Battle Summary',()=>{
  afterEach(()=>{
    document.body.replaceChildren();
    vi.restoreAllMocks();
  });

  it('supports tap-Tab sticky toggle, hold-Tab peek auto-close, input/dialog focus suppression, live equipment icons, and 4-tier fortifications',()=>{
    let now=1000;
    vi.spyOn(performance,'now').mockImplementation(()=>now);

    const sim=new Simulation({seed:1,contentVersion:11,heroIdsByTeam:[['kael'],['solen']],navigation});
    const base=sim.snapshot();
    const player=base.heroes[0]!,enemy=base.heroes[1]!;
    const itemIds=Object.keys(sim.catalog.items);

    const stageWrap=document.createElement('div');
    const canvas=document.createElement('canvas');
    canvas.tabIndex=0;
    stageWrap.append(canvas);
    document.body.append(stageWrap);
    canvas.focus();

    let restarted=0;
    const sb=createScoreboard(stageWrap,sim.catalog,{onRestart:()=>{restarted++;}});
    const richSnap={
      ...base,
      tick:900,
      timeSeconds:30,
      heroes:[
        {...player,level:4,kills:2,deaths:0,gold:1450,shield:140,items:[itemIds[0]!,itemIds[1]!]},
        {...enemy,level:3,kills:0,deaths:2,gold:820,alive:false,hp:0,respawnAtTick:1080,items:[itemIds[0]!]},
      ],
      entities:base.entities.map((e,idx)=>e.kind==='structure'&&e.team===1&&e.structureKind==='tower'&&idx===base.entities.findIndex(x=>x.kind==='structure'&&x.team===1&&x.structureKind==='tower')
        ?{...e,alive:false,hp:0}
        :e),
    };
    sb.update(richSnap,player.id);

    const panel=stageWrap.querySelector<HTMLElement>('[data-scoreboard]')!;
    const pill=stageWrap.querySelector<HTMLButtonElement>('[data-scoreboard-toggle]')!;
    expect(panel.hidden).toBe(true);
    expect(pill.textContent).toBe('Tab · Score (2:0)');

    // 1. Quick tap Tab (< 220ms) toggles sticky open, second quick tap closes.
    window.dispatchEvent(new KeyboardEvent('keydown',{key:'Tab',bubbles:true,cancelable:true}));
    expect(panel.hidden).toBe(false);
    now+=60;
    window.dispatchEvent(new KeyboardEvent('keyup',{key:'Tab',bubbles:true}));
    expect(panel.hidden).toBe(false);

    // Verify roster telemetry, dark-variant SVG item icons, respawn countdown, and RAZED structure state.
    expect(panel.textContent).toContain('Kael');
    expect(panel.textContent).toContain('YOU');
    expect(panel.textContent).toContain('2 / 0');
    expect(panel.textContent).toContain('1,450g');
    expect(panel.textContent).toContain('Respawning 6.0s');
    expect(panel.textContent).toContain('3 / 4 Standing');
    expect(panel.textContent).toContain('RAZED');
    const filledSlots=panel.querySelectorAll('[data-filled="true"] img');
    expect(filledSlots.length).toBe(3);
    for(const img of filledSlots){
      expect((img as HTMLImageElement).hidden).toBe(false);
      expect((img as HTMLImageElement).src).toMatch(/(\.webp$|data:image\/svg\+xml)/);
    }

    // Second quick tap closes.
    now+=100;
    window.dispatchEvent(new KeyboardEvent('keydown',{key:'Tab',bubbles:true,cancelable:true}));
    now+=50;
    window.dispatchEvent(new KeyboardEvent('keyup',{key:'Tab',bubbles:true}));
    expect(panel.hidden).toBe(true);

    // 2. Hold Tab (>= 220ms) peeks while held and auto-closes on release.
    now+=100;
    window.dispatchEvent(new KeyboardEvent('keydown',{key:'Tab',bubbles:true,cancelable:true}));
    expect(panel.hidden).toBe(false);
    now+=340;
    window.dispatchEvent(new KeyboardEvent('keyup',{key:'Tab',bubbles:true}));
    expect(panel.hidden).toBe(true);

    // 3. Focused select/input or open dialog suppresses Tab hijack.
    const header=document.createElement('header');
    const select=document.createElement('select');
    header.append(select);
    document.body.append(header);
    select.focus();
    const tabOnSelect=new KeyboardEvent('keydown',{key:'Tab',bubbles:true,cancelable:true});
    window.dispatchEvent(tabOnSelect);
    expect(tabOnSelect.defaultPrevented).toBe(false);
    expect(panel.hidden).toBe(true);

    // 4. Terminal match outcome auto-reveals Victory Battle Summary and wires Play Again.
    canvas.focus();
    sb.update({...richSnap,status:'completed',winner:0,endReason:'redBaseDestroyed',timeSeconds:485},player.id);
    expect(panel.hidden).toBe(false);
    expect(panel.dataset['outcome']).toBe('victory');
    expect(panel.textContent).toContain('VICTORY · ENEMY HEARTWOOD SHATTERED');
    panel.querySelector<HTMLButtonElement>('[data-sb-restart]')!.click();
    expect(restarted).toBe(1);
    expect(panel.hidden).toBe(true);

    sb.dispose();
    expect(stageWrap.querySelector('[data-scoreboard-host]')).toBeNull();
  });
});
