import { describe, expect, it } from 'vitest';
import type { AbilityDefinition, MatchRules } from '../src/content/types.js';
import { HeroBot } from '../src/sim/ai.js';
import { distance } from '../src/sim/math.js';
import { Simulation } from '../src/sim/simulation.js';
import type { HeroEntity, MinionEntity, SimCommand, StructureEntity } from '../src/sim/types.js';
import { testNavigation } from './helpers.js';

type TacticalRules = MatchRules & { tacticalUtilityAi?: boolean };
type TacticalAbility = AbilityDefinition & { pierce?: boolean };

function spawnTestMinion(
  sim: Simulation,
  team: 0 | 1,
  kind: 'melee' | 'ranged' | 'siege',
  x: number,
  z: number,
  hp?: number,
): MinionEntity {
  const def = sim.catalog.minions[kind];
  const maxHp = def.maxHp;
  const id = sim.state.nextEntityId++;
  const minion: MinionEntity = {
    id,
    kind: 'minion',
    definitionId: `${team === 0 ? 'blue' : 'red'}-${kind}-test-${id}`,
    minionKind: kind,
    name: def.name,
    team,
    wave: 1,
    position: { x, z },
    facing: { x: team === 0 ? 1 : -1, z: 0 },
    radius: def.radius,
    hp: hp ?? maxHp,
    maxHp,
    armor: def.armor,
    magicResist: def.magicResist,
    alive: true,
    targetId: null,
    moveGoal: null,
    path: [],
    pathIndex: 0,
    pathRefreshTick: 0,
    targetRefreshTick: 0,
    attackCooldown: 30,
    statuses: [],
  };
  sim.state.entities.push(minion);
  return minion;
}

function findStructure(sim: Simulation, definitionId: string): StructureEntity {
  const found = sim.state.entities.find(
    (e): e is StructureEntity => e.kind === 'structure' && e.definitionId === definitionId,
  );
  if (!found) {
    throw new Error(`missing structure ${definitionId}`);
  }
  return found;
}

function primeBotReaction(bot: HeroBot, sim: Simulation, hero: HeroEntity, enemy: HeroEntity): void {
  sim.state.tick = 100;
  hero.position = { x: 0, z: 0 };
  enemy.position = { x: 8, z: 0 };
  // Step tick forward past reactionTicks so enemy is reaction-ready on the next evaluation.
  bot.think(sim);
  sim.state.tick = 120;
}

describe('Utility AI v11+ tactical decision suite', () => {
  it('gates tactical utility improvements strictly behind contentVersion >= 11 or explicit tacticalUtilityAi rule toggle', async () => {
    const nav = await testNavigation();

    // Under enemy tower at x=21 (red-outer-tower at x=28, attackRange=8.5, hero.radius=0.55 => reach=9.05)
    // with 0 allied minions: v10 legacy AI chooses push/attack on the tower, whereas v11 tactical AI retreats.
    const simV10 = new Simulation({
      seed: 42,
      contentVersion: 10,
      navigation: nav,
      heroIdsByTeam: [['veyra'], ['veyra']],
    });
    const heroV10 = simV10.getHero(0, 0)!;
    const enemyV10 = simV10.getHero(1, 0)!;
    heroV10.position = { x: 21, z: 0 };
    enemyV10.position = { x: 90, z: 0 };
    simV10.state.tick = 30;
    const botV10 = new HeroBot({ team: 0, slotIndex: 0, difficulty: 'high', seed: 777 });
    const cmdsV10 = botV10.think(simV10);
    expect(cmdsV10.some((c) => c.type === 'attack')).toBe(true);

    const simV11 = new Simulation({
      seed: 42,
      contentVersion: 11,
      navigation: nav,
      heroIdsByTeam: [['veyra'], ['veyra']],
    });
    const heroV11 = simV11.getHero(0, 0)!;
    const enemyV11 = simV11.getHero(1, 0)!;
    heroV11.position = { x: 21, z: 0 };
    enemyV11.position = { x: 90, z: 0 };
    simV11.state.tick = 30;
    const botV11 = new HeroBot({ team: 0, slotIndex: 0, difficulty: 'high', seed: 777 });
    const cmdsV11 = botV11.think(simV11);
    expect(cmdsV11.some((c) => c.type === 'attack')).toBe(false);
    const retreatMove = cmdsV11.find((c): c is Extract<SimCommand, { type: 'move' }> => c.type === 'move');
    expect(retreatMove).toBeDefined();
    expect(retreatMove!.point.x).toBeLessThan(28 - 8.5);

    // Explicit rule toggle tacticalUtilityAi = false restores legacy behavior even on v11.
    const simV11Legacy = new Simulation({
      seed: 42,
      contentVersion: 11,
      navigation: nav,
      heroIdsByTeam: [['veyra'], ['veyra']],
    });
    (simV11Legacy.catalog.rules as TacticalRules).tacticalUtilityAi = false;
    simV11Legacy.getHero(0, 0)!.position = { x: 21, z: 0 };
    simV11Legacy.getHero(1, 0)!.position = { x: 90, z: 0 };
    simV11Legacy.state.tick = 30;
    const botV11Legacy = new HeroBot({ team: 0, slotIndex: 0, difficulty: 'high', seed: 777 });
    const cmdsV11Legacy = botV11Legacy.think(simV11Legacy);
    expect(cmdsV11Legacy).toEqual(cmdsV10);
  });

  it('enforces tower aggro & dive discipline: retreats when locked or alliedMinionsInTowerRange <= 1, and permits brief dive execute on critically low enemy when healthy', async () => {
    const nav = await testNavigation();
    const sim = new Simulation({
      seed: 101,
      contentVersion: 11,
      navigation: nav,
      heroIdsByTeam: [['veyra'], ['veyra']],
    });
    const hero = sim.getHero(0, 0)!;
    const enemy = sim.getHero(1, 0)!;
    const redOuter = findStructure(sim, 'red-outer-tower'); // x = 28, attackRange = 8.5

    // 1. Only 1 allied minion in tower range (alliedMinionsInTowerRange <= 1) and hero inside tower reach => retreat out of tower range!
    hero.position = { x: 20.5, z: 0 };
    enemy.position = { x: 90, z: 0 };
    const loneMinion = spawnTestMinion(sim, 0, 'melee', 24, 0, 300);
    redOuter.targetId = loneMinion.id;
    sim.state.tick = 60;

    const bot = new HeroBot({ team: 0, slotIndex: 0, difficulty: 'high', seed: 9001 });
    const oneMinionCmds = bot.think(sim);
    expect(oneMinionCmds.some((c) => c.type === 'attack')).toBe(false);
    const disengageMove = oneMinionCmds.find(
      (c): c is Extract<SimCommand, { type: 'move' }> => c.type === 'move',
    );
    expect(disengageMove).toBeDefined();
    expect(distance(redOuter.position, disengageMove!.point)).toBeGreaterThan(
      redOuter.attackRange + hero.radius,
    );

    // 2. Active tower lock (tower.targetId === hero.id) even with 3 allied minions => immediate escape (plus dash away when W is ready)!
    spawnTestMinion(sim, 0, 'melee', 24.5, 0.9, 360);
    spawnTestMinion(sim, 0, 'melee', 24.5, -0.9, 360);
    redOuter.targetId = hero.id;
    redOuter.aggroHeroId = hero.id;
    sim.state.tick = 90;

    const lockedCmds = bot.think(sim);
    expect(lockedCmds.some((c) => c.type === 'attack')).toBe(false);
    const dashCast = lockedCmds.find(
      (c): c is Extract<SimCommand, { type: 'cast' }> => c.type === 'cast' && c.slot === 'W',
    );
    expect(dashCast).toBeDefined();
    expect(dashCast!.direction!.x).toBeLessThan(0);
    const escapeMove = lockedCmds.find(
      (c): c is Extract<SimCommand, { type: 'move' }> => c.type === 'move',
    );
    expect(escapeMove).toBeDefined();
    expect(escapeMove!.point.x).toBeLessThan(hero.position.x);

    // 3. Dive-execute exception: own hero healthy (100% HP), enemy hero critically low (60 HP <= 22% maxHp & burst-killable) => executes enemy!
    hero.cooldowns.W = 120;
    enemy.position = { x: 24.5, z: 0 };
    enemy.hp = 60;
    sim.state.tick = 110;
    bot.think(sim); // observe enemy
    sim.state.tick = 130;
    const diveCmds = bot.think(sim);
    const executesEnemy = diveCmds.some(
      (c) =>
        (c.type === 'attack' && c.targetId === enemy.id) ||
        (c.type === 'cast' && (c.slot === 'Q' || c.slot === 'E' || c.slot === 'R')),
    );
    expect(executesEnemy).toBe(true);
  });

  it('prioritizes 1-hit killable last-hit minions over closer healthy minions and kites during ranged attack cooldown without cancelling active windups', async () => {
    const nav = await testNavigation();
    const sim = new Simulation({
      seed: 17,
      contentVersion: 11,
      navigation: nav,
      heroIdsByTeam: [['veyra'], ['veyra']],
    });
    const hero = sim.getHero(0, 0)!;
    const enemy = sim.getHero(1, 0)!;
    hero.position = { x: 0, z: 0 };
    enemy.position = { x: 90, z: 0 };

    // Healthy melee minion right in front (x = 3.2, hp = 360) vs 1-hit killable minion slightly farther (x = 4.6, hp = 42)
    const healthyMinion = spawnTestMinion(sim, 1, 'melee', 3.2, 0, 360);
    const lastHitMinion = spawnTestMinion(sim, 1, 'ranged', 4.6, 0.5, 42);
    sim.state.tick = 60;

    const bot = new HeroBot({ team: 0, slotIndex: 0, difficulty: 'high', seed: 2026 });
    const farmCmds = bot.think(sim);
    // Must not waste mana on spells for a 1-hit basic-attackable minion, and must attack lastHitMinion!
    expect(farmCmds.some((c) => c.type === 'cast')).toBe(false);
    expect(farmCmds).toContainEqual({
      type: 'attack',
      heroId: hero.id,
      targetId: lastHitMinion.id,
    });
    expect(farmCmds.some((c) => c.type === 'attack' && c.targetId === healthyMinion.id)).toBe(false);

    // Step 1 tick so v11 basicAttack windup starts on lastHitMinion; verify bot preserves the windup!
    const stepRes = sim.step(sim.commandFrame(farmCmds));
    expect(stepRes.every((r) => r.accepted)).toBe(true);
    expect(hero.basicAttack?.targetId).toBe(lastHitMinion.id);

    sim.state.tick = 70;
    const duringWindupCmds = bot.think(sim);
    expect(duringWindupCmds).toEqual([]);

    // Now test ranged spacing / kiting when attackCooldown > decisionTicks and !hero.basicAttack with enemy threat point-blank:
    delete hero.basicAttack;
    hero.attackCooldown = 20;
    healthyMinion.position = { x: 1.2, z: 0 };
    lastHitMinion.alive = false;
    enemy.position = { x: 1.8, z: 0 };
    sim.state.tick = 80;
    bot.think(sim); // observe enemy
    sim.state.tick = 92;
    hero.cooldowns = { Q: 90, W: 90, E: 90, R: 90 };
    const kiteCmds = bot.think(sim);
    const kiteMove = kiteCmds.find((c): c is Extract<SimCommand, { type: 'move' }> => c.type === 'move');
    expect(kiteMove).toBeDefined();
    expect(distance(kiteMove!.point, enemy.position)).toBeGreaterThan(
      distance(hero.position, enemy.position),
    );
  });

  it('enforces manaReserve floor: never dumps abilities on a single healthy minion or drains mana below survival/control reserve', async () => {
    const nav = await testNavigation();
    const sim = new Simulation({
      seed: 55,
      contentVersion: 11,
      navigation: nav,
      heroIdsByTeam: [['veyra'], ['veyra']],
    });
    const hero = sim.getHero(0, 0)!;
    const enemy = sim.getHero(1, 0)!;
    hero.position = { x: -4, z: 0 };
    enemy.position = { x: 90, z: 0 };

    // Case 1: Full mana (330), single full-HP enemy melee minion => basic attack only, 0 spell casts!
    const soloMinion = spawnTestMinion(sim, 1, 'melee', 0, 0, 360);
    sim.state.tick = 60;
    const bot = new HeroBot({ team: 0, slotIndex: 0, difficulty: 'high', seed: 303 });
    const soloCmds = bot.think(sim);
    expect(soloCmds.some((c) => c.type === 'cast')).toBe(false);
    expect(soloCmds).toContainEqual({ type: 'attack', heroId: hero.id, targetId: soloMinion.id });

    // Case 2: Multiple clustered minions (4 minions), but hero.mana is near manaReserve (120 mana; casting E costs 55 -> 65 < manaReserve ~110)
    spawnTestMinion(sim, 1, 'melee', 0.4, 0.8, 360);
    spawnTestMinion(sim, 1, 'melee', 0.4, -0.8, 360);
    spawnTestMinion(sim, 1, 'ranged', 1.0, 0, 260);
    hero.mana = 120; // >= E manaCost (55) and Q manaCost (40), so usable, but hero.mana - manaCost < manaReserve!
    sim.state.tick = 90;
    const lowManaCmds = bot.think(sim);
    expect(lowManaCmds.some((c) => c.type === 'cast')).toBe(false);
    expect(lowManaCmds.some((c) => c.type === 'attack')).toBe(true);
  });

  it('chains delayedArea ultimate (R) onto stunned/slowed enemy heroes while holding raw R when uncontrolled and non-lethal', async () => {
    const nav = await testNavigation();
    const sim = new Simulation({
      seed: 88,
      contentVersion: 11,
      navigation: nav,
      heroIdsByTeam: [['veyra'], ['morrow']],
    });
    const hero = sim.getHero(0, 0)!;
    const enemy = sim.getHero(1, 0)!;
    const bot = new HeroBot({ team: 0, slotIndex: 0, difficulty: 'high', seed: 404 });
    primeBotReaction(bot, sim, hero, enemy);

    // Distance 10.2m: inside R range (12m) and Q range (11.5m), outside E range (9m).
    // Put Q on cooldown so R decision is isolated. Enemy is at 80% HP and NOT stunned/slowed => holds raw R!
    hero.position = { x: 0, z: 0 };
    enemy.position = { x: 10.2, z: 0 };
    enemy.hp = enemy.stats.maxHp * 0.8;
    hero.cooldowns.Q = 90;
    hero.cooldowns.W = 90;
    sim.state.tick = 140;
    const uncontrolledCmds = bot.think(sim);
    expect(
      uncontrolledCmds.some((c) => c.type === 'cast' && c.slot === 'R'),
    ).toBe(false);

    // Apply active slow/stun to enemy at the exact same 80% HP & distance => immediately chains R!
    enemy.statuses = [{ kind: 'stun', percent: 0, expiresTick: 185, sourceId: hero.id }];
    sim.state.tick = 160;
    const controlledCmds = bot.think(sim);
    const ultCast = controlledCmds.find(
      (c): c is Extract<SimCommand, { type: 'cast' }> => c.type === 'cast' && c.slot === 'R',
    );
    expect(ultCast).toBeDefined();
    expect(ultCast!.point).not.toBeNull();
    expect(distance(ultCast!.point!, enemy.position)).toBeLessThan(1.5);
  });

  it('detects minion occlusion for non-piercing projectiles, exploits 2-for-1 lineups for piercing projectiles, and activates shield / dash+shield skills', async () => {
    const nav = await testNavigation();
    const sim = new Simulation({
      seed: 123,
      contentVersion: 11,
      navigation: nav,
      heroIdsByTeam: [['morrow'], ['veyra']],
    });
    const morrow = sim.getHero(0, 0)!;
    const veyra = sim.getHero(1, 0)!;
    const bot = new HeroBot({ team: 0, slotIndex: 0, difficulty: 'high', seed: 505 });
    primeBotReaction(bot, sim, morrow, veyra);

    // 1. Self-shield (morrow.w Barkguard) activates in close trade when incoming threat / chipped HP
    morrow.position = { x: 0, z: 0 };
    veyra.position = { x: 5.5, z: 0 };
    morrow.hp = morrow.stats.maxHp * 0.78;
    sim.state.tick = 140;
    const shieldCmds = bot.think(sim);
    expect(shieldCmds).toContainEqual({
      type: 'cast',
      heroId: morrow.id,
      slot: 'W',
      targetId: null,
      direction: null,
      point: null,
    });

    // 2. Non-piercing projectile (morrow.q, pierce undefined/false) occluded by enemy minion wall:
    // Put W, E, R on cooldown and place 3 enemy minions blocking the centerline at x = 4.0, z = -1.2 / 0 / +1.2
    morrow.hp = morrow.stats.maxHp;
    morrow.cooldowns = { Q: 0, W: 180, E: 180, R: 600 };
    veyra.position = { x: 8.5, z: 0 };
    const b1 = spawnTestMinion(sim, 1, 'melee', 4.2, 0, 360);
    const b2 = spawnTestMinion(sim, 1, 'melee', 4.2, 1.3, 360);
    const b3 = spawnTestMinion(sim, 1, 'melee', 4.2, -1.3, 360);
    sim.state.tick = 160;
    const blockedCmds = bot.think(sim);
    expect(blockedCmds.some((c) => c.type === 'cast' && c.slot === 'Q')).toBe(false);

    // 3. Piercing projectile adaptation (ability.pierce = true): actively fires Q through the minion line to hit both minions and enemy hero!
    sim.catalog.abilities['morrow.q'] = {
      ...sim.catalog.abilities['morrow.q']!,
      pierce: true,
    } as TacticalAbility;
    sim.state.tick = 180;
    const pierceCmds = bot.think(sim);
    const pierceCast = pierceCmds.find(
      (c): c is Extract<SimCommand, { type: 'cast' }> => c.type === 'cast' && c.slot === 'Q',
    );
    expect(pierceCast).toBeDefined();
    expect(pierceCast!.direction!.x).toBeGreaterThan(0.9);

    // Cleanup blockers and test generic dash+shield ability adaptation
    b1.alive = false;
    b2.alive = false;
    b3.alive = false;
    const simDashShield = new Simulation({
      seed: 124,
      contentVersion: 11,
      navigation: nav,
      heroIdsByTeam: [['veyra'], ['morrow']],
    });
    const vHero = simDashShield.getHero(0, 0)!;
    const mEnemy = simDashShield.getHero(1, 0)!;
    simDashShield.catalog.abilities['veyra.w'] = {
      ...simDashShield.catalog.abilities['veyra.w']!,
      effects: [{ type: 'shield', amount: 110, perLevel: 12, maxHpRatio: 0.1, duration: 2.5 }],
    };
    const dsBot = new HeroBot({ team: 0, slotIndex: 0, difficulty: 'high', seed: 606 });
    primeBotReaction(dsBot, simDashShield, vHero, mEnemy);
    vHero.position = { x: 0, z: 0 };
    mEnemy.position = { x: 8.2, z: 0 }; // outside Veyra 5.2 attackRange, within dash(7)+attackRange(5.2)
    vHero.hp = vHero.stats.maxHp * 0.8;
    simDashShield.state.tick = 150;
    const dsCmds = dsBot.think(simDashShield);
    const dsCast = dsCmds.find(
      (c): c is Extract<SimCommand, { type: 'cast' }> => c.type === 'cast' && c.slot === 'W',
    );
    expect(dsCast).toBeDefined();
    expect(dsCast!.direction).not.toBeNull();
  });

  it('upholds the zero-stat-cheating difficulty contract across low, normal, and high bots', async () => {
    const nav = await testNavigation();
    const simLow = new Simulation({
      seed: 512,
      contentVersion: 11,
      navigation: nav,
      heroIdsByTeam: [['veyra'], ['morrow']],
    });
    const simHigh = new Simulation({
      seed: 512,
      contentVersion: 11,
      navigation: nav,
      heroIdsByTeam: [['veyra'], ['morrow']],
    });

    const lowBot = new HeroBot({ team: 0, slotIndex: 0, difficulty: 'low', seed: 1111 });
    const highBot = new HeroBot({ team: 0, slotIndex: 0, difficulty: 'high', seed: 1111 });
    const redLow = new HeroBot({ team: 1, slotIndex: 0, difficulty: 'low', seed: 2222 });
    const redHigh = new HeroBot({ team: 1, slotIndex: 0, difficulty: 'high', seed: 2222 });

    // Initial hero stats, growth, abilities, items, and match rules are 100% identical
    expect(simLow.getHero(0, 0)!.stats).toEqual(simHigh.getHero(0, 0)!.stats);
    expect(simLow.getHero(1, 0)!.stats).toEqual(simHigh.getHero(1, 0)!.stats);
    expect(simLow.catalog.rules).toEqual(simHigh.catalog.rules);
    expect(simLow.catalog.items).toEqual(simHigh.catalog.items);

    // Verify think() never mutates authoritative state directly and emits zero rejected commands over 600 ticks
    const hashBeforeThink = simHigh.finalHash();
    const firstCmds = highBot.think(simHigh);
    expect(simHigh.finalHash()).toBe(hashBeforeThink);
    expect(firstCmds.length).toBeGreaterThan(0);

    for (let t = 0; t < 600; t++) {
      simLow.step(simLow.commandFrame([...lowBot.think(simLow), ...redLow.think(simLow)]));
      simHigh.step(simHigh.commandFrame([...highBot.think(simHigh), ...redHigh.think(simHigh)]));
    }

    expect(simLow.state.diagnostics.commandRejections).toBe(0);
    expect(simHigh.state.diagnostics.commandRejections).toBe(0);

    // Only behavioral tuning parameters differ (reaction delay, cadence, aim error, skip/combo/mistake probabilities)
    expect(highBot.tuning.reactionTicks).toBeLessThan(lowBot.tuning.reactionTicks);
    expect(highBot.tuning.decisionTicks).toBeLessThan(lowBot.tuning.decisionTicks);
    expect(highBot.tuning.aimErrorRadians).toBeLessThan(lowBot.tuning.aimErrorRadians);
    expect(highBot.tuning.comboChance).toBeGreaterThan(lowBot.tuning.comboChance);

    // At identical level & item set, hero stats have zero hidden difficulty multiplier
    const hLow = simLow.getHero(0, 0)!;
    const hHigh = simHigh.getHero(0, 0)!;
    if (hLow.level === hHigh.level && JSON.stringify(hLow.items) === JSON.stringify(hHigh.items)) {
      expect(hLow.stats).toEqual(hHigh.stats);
    }
  });

  it('adapts natively to Solen: fires piercing Solar Lance (Q) through minion walls and chains Singularity Seal (E) onto slowed targets', async () => {
    const nav = await testNavigation();
    const sim = new Simulation({
      seed: 314,
      contentVersion: 11,
      navigation: nav,
      heroIdsByTeam: [['solen'], ['veyra']],
    });
    const solen = sim.getHero(0, 0)!;
    const veyra = sim.getHero(1, 0)!;
    const bot = new HeroBot({ team: 0, slotIndex: 0, difficulty: 'high', seed: 808 });
    primeBotReaction(bot, sim, solen, veyra);

    // 1. Place 3 enemy melee minions blocking centerline between Solen (0,0) and Veyra (8.5,0); Solen Q is piercing -> fires Q!
    solen.position = { x: 0, z: 0 };
    veyra.position = { x: 8.5, z: 0 };
    solen.cooldowns = { Q: 0, W: 180, E: 180, R: 600 };
    spawnTestMinion(sim, 1, 'melee', 4.2, 0, 360);
    spawnTestMinion(sim, 1, 'melee', 4.2, 1.3, 360);
    spawnTestMinion(sim, 1, 'melee', 4.2, -1.3, 360);
    sim.state.tick = 160;
    const qCmds = bot.think(sim);
    const qCast = qCmds.find((c): c is Extract<SimCommand, { type: 'cast' }> => c.type === 'cast' && c.slot === 'Q');
    expect(qCast).toBeDefined();
    expect(qCast!.direction!.x).toBeGreaterThan(0.9);

    // 2. Once Veyra is slowed (e.g., from Solar Lance / Eclipse Bastion) and E is off cooldown, Solen chains delayed stun E!
    solen.cooldowns = { Q: 90, W: 180, E: 0, R: 600 };
    veyra.hp = veyra.stats.maxHp * 0.75;
    veyra.statuses = [{ kind: 'slow', percent: 0.22, expiresTick: 210, sourceId: solen.id }];
    sim.state.tick = 180;
    const eCmds = bot.think(sim);
    const eCast = eCmds.find((c): c is Extract<SimCommand, { type: 'cast' }> => c.type === 'cast' && c.slot === 'E');
    expect(eCast).toBeDefined();
    expect(eCast!.point).not.toBeNull();
    expect(distance(eCast!.point!, veyra.position)).toBeLessThan(1.5);
  });

  it('threads non-piercing projectiles past a single offset frontline minion when an angled ray is clear', async () => {
    const nav = await testNavigation();
    const sim = new Simulation({
      seed: 909,
      contentVersion: 11,
      navigation: nav,
      heroIdsByTeam: [['veyra'], ['morrow']],
    });
    const veyra = sim.getHero(0, 0)!;
    const morrow = sim.getHero(1, 0)!;
    const bot = new HeroBot({ team: 0, slotIndex: 0, difficulty: 'high', seed: 1 });
    veyra.position = { x: 0, z: 0 };
    veyra.facing = { x: 1, z: 0 };
    morrow.position = { x: 3.0, z: 0 };
    sim.state.tick = 100;
    bot.think(sim);
    sim.state.tick = 130;
    veyra.position = { x: 0, z: 0 };
    veyra.facing = { x: 1, z: 0 };
    morrow.position = { x: 3.0, z: 0 };
    veyra.cooldowns = { Q: 0, W: 180, E: 180, R: 600 };
    // Offset melee minion (radius 0.45) clips the z=0 centerline (|z|=1.48 <= 1.1+0.45=1.55) while leaving the +0.18 rad ray clear!
    spawnTestMinion(sim, 1, 'melee', 1.25, -1.48, 360);
    const cmds = bot.think(sim);
    const qCast = cmds.find((c): c is Extract<SimCommand, { type: 'cast' }> => c.type === 'cast' && c.slot === 'Q');
    expect(qCast).toBeDefined();
    expect(qCast!.direction!.z).toBeGreaterThan(0.05);
  });
});
