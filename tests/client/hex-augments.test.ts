// @vitest-environment jsdom
import {readFileSync} from 'node:fs';
import {afterEach,describe,expect,it} from 'vitest';
import * as THREE from 'three';
import {
  AUGMENTS,
  augmentChoicesForHero,
  availableAugmentSlots,
  pickArchetypeAugment,
} from '../../src/content/augments.js';
import {getContent} from '../../src/content/catalog.js';
import {uiCueForCommandResult} from '../../src/audio/ui-cues.js';
import {createImpacts} from '../../src/render/impact.js';
import {LocalMatch,decodeMatchSave,restoreMatch} from '../../src/save/match.js';
import {HeroBot} from '../../src/sim/ai.js';
import {createDetourNavigation} from '../../src/sim/navigation.js';
import {Simulation} from '../../src/sim/simulation.js';
import {createAugmentDraft} from '../../src/ui/augment-draft.js';
import {augmentIconUrl} from '../../src/ui/augment-icons.js';
import {createScoreboard} from '../../src/ui/scoreboard.js';

const testNavigation=()=>createDetourNavigation(new Uint8Array(readFileSync('src/sim/nav/lane.navmesh')));

describe('Wave 15: Milestone C Hex Tactical Augments (sim, bot drafting, save/restore, HUD, VFX, audio & scoreboard)',()=>{
  afterEach(()=>{
    document.body.replaceChildren();
  });

  it('unlocks slots at Lv 2/5/8, generates deterministic 3-card offers, and selects archetype-appropriate bot augments',()=>{
    expect(availableAugmentSlots(1)).toBe(0);
    expect(availableAugmentSlots(2)).toBe(1);
    expect(availableAugmentSlots(4)).toBe(1);
    expect(availableAugmentSlots(5)).toBe(2);
    expect(availableAugmentSlots(8)).toBe(3);

    const a=augmentChoicesForHero(1,9,0,[]);
    const b=augmentChoicesForHero(1,9,0,[]);
    expect(a).toEqual(b);
    expect(a).toHaveLength(3);
    expect(new Set(a).size).toBe(3);

    // Melee vanguard prefers bastion_aegis over stormstride_surge; ranged Solen prefers stormstride_surge
    expect(pickArchetypeAugment(['stormstride_surge','bastion_aegis','spellblade_resonance'],2.35,'kael')).toBe('bastion_aegis');
    expect(pickArchetypeAugment(['stormstride_surge','bastion_aegis','spellblade_resonance'],5.4,'solen')).toBe('stormstride_surge');

    for(const id of Object.keys(AUGMENTS)){
      const url=augmentIconUrl(id);
      expect(url).toMatch(/^data:image\/svg\+xml;utf8,/);
    }
  });

  it('enforces chooseAugment rules, applies stat deltas + combat passives, emits augmentChosen, and reproduces exact save/restore hash',async()=>{
    const nav=await testNavigation();
    const catalog=getContent(11);

    // v10 rejects augments cleanly
    const sim10=new Simulation({seed:1,contentVersion:10,navigation:nav,heroesPerTeam:1,heroIdsByTeam:[['veyra'],['veyra']]});
    const h10=sim10.snapshot().heroes[0]!;
    const v10Res=sim10.step([{type:'chooseAugment',heroId:h10.id,augmentId:'bastion_aegis'}]);
    expect(v10Res[0]!.accepted).toBe(false);
    expect(v10Res[0]!.reason).toBe('augmentsUnavailable');

    // v11 rejects at Lv 1, then accepts offered augment once Lv 2 is reached
    const match=new LocalMatch({
      seed:7,contentVersion:11,heroIdsByTeam:[['kael','veyra'],['solen','morrow']],
      maxMatchSeconds:catalog.rules.maxMatchSeconds,botSeed:3030,botDifficulty:'normal',
    },nav,'hex-save-id');
    const sim=match.simulation;
    const playerId=match.playerId;

    const earlyRes=match.step([{type:'chooseAugment',heroId:playerId,augmentId:'bastion_aegis'}]);
    expect(earlyRes[0]!.accepted).toBe(false);
    expect(earlyRes[0]!.reason).toBe('noAugmentSlot');

    // Advance until player reaches Lv 2 (passive XP is 2.5/s -> ~72s = 2160 ticks)
    const helperBot=new HeroBot({team:0,slotIndex:0,difficulty:'normal',seed:777});
    for(let t=0;t<2400&&!sim.isComplete();t++){
      const snap=sim.snapshot();
      const hero=snap.heroes.find(h=>h.id===playerId)!;
      if(hero.level>=2&&hero.alive)break;
      const cmds=helperBot.think(sim).filter(c=>c.type!=='chooseAugment');
      match.step(cmds);
    }

    const beforeSnap=sim.snapshot();
    const beforeHero=beforeSnap.heroes.find(h=>h.id===playerId)!;
    expect(beforeHero.level).toBeGreaterThanOrEqual(2);
    const offered=augmentChoicesForHero(sim.seed,playerId,0,beforeHero.augments??[]);
    expect(offered).toHaveLength(3);

    const pick=offered[0]!;
    const pickRes=match.step([{type:'chooseAugment',heroId:playerId,augmentId:pick}]);
    expect(pickRes[0]!.accepted).toBe(true);
    expect(uiCueForCommandResult(pickRes[0]!,playerId)?.kind).toBe('level-up');

    const afterSnap=sim.snapshot();
    const afterHero=afterSnap.heroes.find(h=>h.id===playerId)!;
    expect(afterHero.augments).toEqual([pick]);
    expect(afterHero.maxHp).toBe(beforeHero.maxHp+AUGMENTS[pick].maxHp);
    expect(afterSnap.events.some(ev=>ev.type==='augmentChosen'&&ev.heroId===playerId&&ev.augmentId===pick)).toBe(true);

    // Bots in 2v2 also autonomously draft augments once Lv 2+
    for(let t=0;t<600&&!sim.isComplete();t++){
      const s=sim.snapshot();
      if(s.heroes.some(h=>h.id!==playerId&&(h.augments?.length??0)>=1))break;
      match.step([]);
    }
    const postBotSnap=sim.snapshot();
    const botHeroes=postBotSnap.heroes.filter(h=>h.id!==playerId&&h.level>=2);
    expect(botHeroes.length).toBeGreaterThan(0);
    expect(botHeroes.some(h=>(h.augments?.length??0)>=1)).toBe(true);

    // Save/restore reproduces bit-identical hash including drafted augments
    const saved=decodeMatchSave(JSON.stringify(match.checkpoint({cameraLocked:true})),'hex-save-id');
    const restored=await restoreMatch(saved,nav,'hex-save-id');
    expect(restored.simulation.finalHash()).toBe(sim.finalHash());
    expect(restored.simulation.snapshot().heroes.find(h=>h.id===playerId)?.augments).toEqual([pick]);
  });

  it('renders non-blocking [1]/[2]/[3] Hex Draft HUD, Scoreboard augment badges, and 3D hex rune burst VFX',async()=>{
    const nav=await testNavigation();
    const catalog=getContent(11);
    const sim=new Simulation({seed:1,contentVersion:11,navigation:nav,heroesPerTeam:1,heroIdsByTeam:[['veyra'],['solen']]});
    const baseSnap=sim.snapshot();
    const p=baseSnap.heroes[0]!;

    const host=document.createElement('div');
    const canvas=document.createElement('canvas');
    canvas.tabIndex=0;
    host.append(canvas);
    document.body.append(host);
    canvas.focus();

    const drafted:string[]=[];
    const draft=createAugmentDraft(host,{seed:1,onChoose:id=>drafted.push(id)});

    // Hidden at Lv 1
    draft.update(baseSnap,p.id);
    expect(draft.element.hidden).toBe(true);

    // Visible at Lv 2 with 3 cards and hotkey [2] selects second offered augment
    const lv2Snap={
      ...baseSnap,
      heroes:baseSnap.heroes.map(h=>h.id===p.id?{...h,level:2}:h),
    };
    draft.update(lv2Snap,p.id);
    expect(draft.element.hidden).toBe(false);
    const cards=[...draft.element.querySelectorAll<HTMLButtonElement>('.hex-draft-card')].filter(c=>!c.hidden);
    expect(cards).toHaveLength(3);

    const expectedOffers=augmentChoicesForHero(1,p.id,0,[]);
    window.dispatchEvent(new KeyboardEvent('keydown',{key:'2',bubbles:true,cancelable:true}));
    expect(drafted).toEqual([expectedOffers[1]]);

    // Hides once augment is owned at Lv 2
    const ownedSnap={
      ...lv2Snap,
      heroes:lv2Snap.heroes.map(h=>h.id===p.id?{...h,augments:[expectedOffers[1]!]}:h),
    };
    draft.update(ownedSnap,p.id);
    expect(draft.element.hidden).toBe(true);
    draft.dispose();

    // Scoreboard renders Hex augment badge for the hero
    const sb=createScoreboard(host,catalog);
    sb.update(ownedSnap,p.id);
    const visibleAugIcons=[...sb.element.querySelectorAll<HTMLImageElement>('.sb-aug-icon')].filter(img=>!img.hidden);
    expect(visibleAugIcons).toHaveLength(1);
    expect(visibleAugIcons[0]!.title).toContain(AUGMENTS[expectedOffers[1]!].name);
    sb.dispose();

    // 3D Hex Rune Burst spawns on augmentChosen event
    const scene=new THREE.Scene();
    const impacts=createImpacts(scene);
    impacts.sync({
      ...ownedSnap,
      tick:10,
      events:[{tick:10,ordinal:0,type:'augmentChosen',heroId:p.id,augmentId:expectedOffers[1]!,position:{x:0,z:0}}],
    });
    const burst=scene.getObjectByName('battle-feedback')!.getObjectByName('hex-augment-burst');
    expect(burst).toBeTruthy();
    impacts.dispose();
  });
});
