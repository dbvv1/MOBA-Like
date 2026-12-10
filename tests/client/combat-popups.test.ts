// @vitest-environment jsdom
import {afterEach,describe,expect,it} from 'vitest';
import {Simulation} from '../../src/sim/simulation.js';
import {createCombatPopups} from '../../src/ui/combat-popups.js';

const navigation={
  closestPoint:(point:{x:number;z:number})=>({...point}),
  findPath:(start:{x:number;z:number},end:{x:number;z:number})=>({success:true,points:[start,end],reason:null}),
};

describe('Wave 11: Zero-GC 32-Slot 3D-Projected Floating Combat Numbers & Gold Popups',()=>{
  afterEach(()=>{
    document.body.replaceChildren();
  });

  it('projects gold last-hits, heavy ability damage, shield absorbs, and incoming hits within a fixed 32-node pool while filtering non-player noise and respecting capture/reduced-motion suppression',()=>{
    const sim=new Simulation({seed:1,contentVersion:11,navigation});
    const base=sim.snapshot();
    const player=base.heroes[0]!,enemy=base.heroes[1]!;
    const host=document.createElement('div');
    document.body.append(host);

    const project=(wx:number,wy:number,wz:number,out:{x:number;y:number;visible:boolean})=>{
      out.x=640+wx*18;
      out.y=450-wy*28+wz*10;
      out.visible=true;
      return true;
    };

    const popups=createCombatPopups(host,project);
    const layer=host.querySelector<HTMLElement>('[data-combat-popups]')!;
    expect(layer.children).toHaveLength(32);

    popups.sync({
      ...base,
      tick:30,
      events:[
        {tick:30,ordinal:1,type:'goldAwarded',recipientId:player.id,targetId:501,amount:24,position:{x:2,z:0},reason:'minionLastHit'},
        {tick:30,ordinal:2,type:'goldAwarded',recipientId:enemy.id,targetId:502,amount:24,position:{x:-2,z:0},reason:'minionLastHit'},
        {tick:30,ordinal:3,type:'heroDamaged',sourceId:player.id,targetId:enemy.id,hpDamage:142,shieldAbsorbed:0,abilityId:'veyra.q'},
        {tick:30,ordinal:4,type:'basicAttackHit',sourceId:player.id,targetId:enemy.id,attackId:1,position:enemy.position,targetTeam:1,hpDamage:58,shieldAbsorbed:0},
        {tick:30,ordinal:5,type:'heroDamaged',sourceId:player.id,targetId:enemy.id,hpDamage:58,shieldAbsorbed:0,abilityId:null},
        {tick:30,ordinal:6,type:'heroDamaged',sourceId:enemy.id,targetId:player.id,hpDamage:0,shieldAbsorbed:95,abilityId:'morrow.q'},
        {tick:30,ordinal:7,type:'heroDamaged',sourceId:enemy.id,targetId:player.id,hpDamage:110,shieldAbsorbed:0,abilityId:'morrow.r'},
      ],
    },player.id);

    expect(popups.activeCount()).toBe(5);
    popups.draw(0.05);

    const visible=[...layer.querySelectorAll<HTMLElement>('.combat-popup')].filter(el=>!el.hidden);
    expect(visible).toHaveLength(5);
    const texts=visible.map(el=>`${el.dataset['kind']}:${el.textContent}`);
    expect(texts).toEqual([
      'gold:+24g',
      'heavy:142!',
      'dealt:58',
      'shield:◈ 95',
      'taken:-110',
    ]);
    expect(layer.children).toHaveLength(32);

    const burstEvents=[];
    for(let i=0;i<44;i++){
      burstEvents.push({tick:31,ordinal:i+1,type:'goldAwarded' as const,recipientId:player.id,targetId:600+i,amount:22,position:{x:0,z:0},reason:'minionLastHit' as const});
    }
    popups.sync({...base,tick:31,events:burstEvents},player.id);
    expect(popups.activeCount()).toBe(32);
    expect(layer.children).toHaveLength(32);

    for(let step=0;step<14;step++)popups.draw(0.1);
    expect(popups.activeCount()).toBe(0);

    const suppressed=createCombatPopups(host,project,{captureMode:true});
    suppressed.sync({
      ...base,
      tick:40,
      events:[{tick:40,ordinal:1,type:'goldAwarded',recipientId:player.id,targetId:701,amount:300,position:{x:0,z:0},reason:'heroKill'}],
    },player.id);
    expect(suppressed.activeCount()).toBe(0);
    suppressed.dispose();
    popups.dispose();
  });
});
