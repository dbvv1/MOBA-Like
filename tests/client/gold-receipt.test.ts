import {describe,expect,it} from 'vitest';
import {Simulation} from '../../src/sim/simulation.js';
import type {MinionEntity,PresentationEvent} from '../../src/sim/types.js';
import {createGoldReceipt,GOLD_RECEIPT_LIFETIME_SECONDS} from '../../src/ui/gold-receipt.js';
import {hero,makeSim,place,stepMany,testNavigation} from '../helpers.js';

type GoldAward=Extract<PresentationEvent,{type:'goldAwarded'}>;

function award(overrides:Partial<GoldAward>&Pick<GoldAward,'tick'|'ordinal'|'amount'|'reason'>&{recipientId?:number}):GoldAward{
  return {type:'goldAwarded',recipientId:7,targetId:1,position:{x:0,z:0},...overrides} as GoldAward;
}

describe('player gold receipt consumes authoritative awards',()=>{
  it('shows the real minion last-hit bounty for the player only',async()=>{
    const sim=await makeSim(8);
    stepMany(sim,Math.ceil(sim.catalog.rules.waves.firstWaveTime*sim.tickRateHz)+1);
    const minion=sim.state.entities.find((entity):entity is MinionEntity=>entity.kind==='minion'&&entity.team===1&&entity.minionKind==='melee')!;
    sim.state.entities=sim.state.entities.filter(entity=>entity.kind!=='minion'||entity.id===minion.id);
    const blue=hero(sim,0);
    place(blue,{x:0,z:0});place(minion,{x:1,z:0});
    minion.hp=1;minion.targetId=null;minion.targetRefreshTick=10000;
    blue.gold=0;
    sim.step([{type:'attack',heroId:blue.id,targetId:minion.id}]);
    expect(minion.alive).toBe(false);
    const snapshot=sim.snapshot(),receipt=createGoldReceipt(blue.id);
    receipt.consume(snapshot.events,snapshot.timeSeconds);
    expect(receipt.read(snapshot.timeSeconds)).toBe('+24 gold · Last hit');
  });

  it('shows a real team reward even when the receiving player is dead',async()=>{
    const navigation=await testNavigation();
    const sim=new Simulation({seed:1,contentVersion:8,navigation,heroesPerTeam:2});
    const blueSecond=hero(sim,0,1),red=hero(sim,1,0);
    place(red,{x:-28,z:0});red.hp=1;
    blueSecond.alive=false;blueSecond.hp=0;blueSecond.respawnAtTick=10000;
    sim.step([]);
    expect(red.alive).toBe(false);
    const snapshot=sim.snapshot(),receipt=createGoldReceipt(blueSecond.id);
    receipt.consume(snapshot.events,snapshot.timeSeconds);
    expect(receipt.read(snapshot.timeSeconds)).toBe('+150 gold · Team takedown');
    expect(createGoldReceipt(red.id).read(snapshot.timeSeconds)).toBe('');
  });

  it('stays empty for real passive income and shopping',async()=>{
    const sim=await makeSim(8),blue=hero(sim,0),receipt=createGoldReceipt(blue.id);
    sim.step([]);
    receipt.consume(sim.snapshot().events,sim.timeSeconds);
    expect(receipt.read(sim.timeSeconds)).toBe('');
    blue.gold=1000;
    expect(sim.step([{type:'buyItem',heroId:blue.id,itemId:'wayfarer_boots'}])[0]?.accepted).toBe(true);
    receipt.consume(sim.snapshot().events,sim.timeSeconds);
    expect(receipt.read(sim.timeSeconds)).toBe('');
  });

  it('merges same-tick awards, drops replayed batches, and expires strictly on simulation time',()=>{
    const receipt=createGoldReceipt(7);
    const batch=[
      award({tick:12,ordinal:0,amount:24,reason:'minionLastHit'}),
      award({tick:12,ordinal:1,recipientId:8,amount:300,reason:'heroKill'}),
      award({tick:12,ordinal:2,amount:60,reason:'structureTeamReward'}),
    ];
    receipt.consume(batch,10);
    expect(GOLD_RECEIPT_LIFETIME_SECONDS).toBe(2);
    expect(receipt.read(10)).toBe('+84 gold · Multiple awards');
    receipt.consume(batch,10.5);
    expect(receipt.read(11.99)).toBe('+84 gold · Multiple awards');
    expect(receipt.read(12)).toBe('');
    receipt.reset();
    receipt.consume([award({tick:2,ordinal:0,amount:300,reason:'heroKill'})],2);
    expect(receipt.read(2)).toBe('+300 gold · Hero kill');
  });
});
