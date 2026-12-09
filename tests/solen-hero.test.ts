import { describe, expect, it } from 'vitest';
import { abilitySemantic, abilityViewModel } from '../asset-pipeline/presentation/icons.js';
import { getContent } from '../src/content/catalog.js';
import { Simulation } from '../src/sim/simulation.js';
import type { MinionEntity } from '../src/sim/types.js';
import { hero, makeSim, perform, place, stepMany, testNavigation } from './helpers.js';

describe('Solen, the Astral Warder (v11+ distinct playable hero)', () => {
  it('registers Solen exclusively in contentVersion >= 11 and maps all four slots to valid semantic icons', async () => {
    const navigation = await testNavigation();
    for (const legacyVersion of [1, 2, 7, 8, 9, 10] as const) {
      const legacy = getContent(legacyVersion);
      expect(legacy.heroes['solen']).toBeUndefined();
      expect(legacy.abilities['solen.q']).toBeUndefined();
      expect(() =>
        new Simulation({
          seed: 1,
          contentVersion: legacyVersion,
          navigation,
          heroIdsByTeam: [['solen'], ['veyra']],
        }),
      ).toThrow(/no hero 'solen'/);
    }

    for (const version of [11, 12] as const) {
      const catalog = getContent(version);
      const solen = catalog.heroes['solen'];
      expect(solen).toBeDefined();
      expect(solen?.title).toBe('the Astral Warder');
      expect(solen?.baseStats.attackRange).toBe(5.5);
      expect(solen?.baseStats.attackInterval).toBe(0.9);
      expect(catalog.basicAttacks?.heroes['solen']).toEqual({
        windupFraction: 0.26,
        projectileSpeed: 19,
      });

      expect(abilitySemantic(catalog.abilities['solen.q']!)).toBe('directional-projectile');
      expect(abilitySemantic(catalog.abilities['solen.w']!)).toBe('displacement');
      expect(abilitySemantic(catalog.abilities['solen.e']!)).toBe('control');
      expect(abilitySemantic(catalog.abilities['solen.r']!)).toBe('persistent-effect');

      const sim = await makeSim(version, 7, { blueHero: 'solen', redHero: 'veyra' });
      const view = abilityViewModel(sim.snapshot().heroes[0]!, catalog);
      expect(view.map((entry) => [entry.slot, entry.semantic])).toEqual([
        ['Q', 'directional-projectile'],
        ['W', 'displacement'],
        ['E', 'control'],
        ['R', 'persistent-effect'],
      ]);
      expect(view.every((entry) => typeof entry.icon === 'string' && entry.icon.endsWith('.svg'))).toBe(
        true,
      );
    }
  });

  it('pierces frontline minions to hit backline heroes with 65% falloff, never hits a target twice, and flies full maxDistance', async () => {
    const sim = await makeSim(11, 21, { blueHero: 'solen', redHero: 'veyra' });
    // Spawn wave 1 (t = 8s -> tick 240) so we have a real enemy melee minion.
    stepMany(sim, 241);
    const solen = hero(sim, 0);
    const enemyHero = hero(sim, 1);
    const frontMinion = sim.state.entities.find(
      (candidate): candidate is MinionEntity =>
        candidate.kind === 'minion' && candidate.team === 1 && candidate.alive,
    )!;
    expect(frontMinion).toBeDefined();

    // Freeze extraneous minions away from the test line and zero out hpRegen for exact damage verification.
    for (const entity of sim.state.entities) {
      if (entity.kind === 'minion' && entity.id !== frontMinion.id) {
        place(entity, { x: entity.team === 0 ? -75 : 75, z: -4 });
      }
    }
    enemyHero.stats = { ...enemyHero.stats, hpRegen: 0 };
    place(solen, { x: -4, z: 0 });
    place(frontMinion, { x: -1, z: 0 });
    place(enemyHero, { x: 4.5, z: 0 });

    const minionHpBefore = frontMinion.hp;
    const heroHpBefore = enemyHero.hp;

    const castResult = perform(sim, {
      type: 'cast',
      heroId: solen.id,
      slot: 'Q',
      targetId: null,
      direction: { x: 1, z: 0 },
      point: null,
    });
    expect(castResult.accepted).toBe(true);

    let heroDamagedEvents = 0;
    let sawAliveAfterMinionHit = false;
    for (let i = 0; i < 24; i += 1) {
      sim.step([]);
      if (frontMinion.hp < minionHpBefore && enemyHero.hp === heroHpBefore && sim.state.projectiles.length === 1) {
        sawAliveAfterMinionHit = true;
        expect(sim.state.projectiles[0]?.pierce).toBe(true);
        expect(sim.state.projectiles[0]?.hitEntityIds).toContain(frontMinion.id);
      }
      heroDamagedEvents += sim
        .snapshot()
        .events.filter(
          (event) =>
            event.type === 'heroDamaged' &&
            event.targetId === enemyHero.id &&
            event.abilityId === 'solen.q',
        ).length;
    }

    // Projectile must survive piercing frontMinion, hit enemyHero exactly once, and dissipate after maxDistance.
    expect(sawAliveAfterMinionHit).toBe(true);
    expect(heroDamagedEvents).toBe(1);
    expect(sim.state.projectiles).toHaveLength(0);

    // Level 1 Solen AD = 52; Solar Lance raw damage = 54 + 0.5 * 52 = 80.
    // Front minion MR = 0 -> takes 100% = 80 magic damage.
    // Backline Veyra MR = 24 -> takes 65% * 80 * (100 / 124) = 52 * 100 / 124 = 41.93548...
    const rawDamage = 54 + 0.5 * solen.stats.attackDamage;
    const expectedMinionLoss = rawDamage * (100 / (100 + frontMinion.magicResist));
    const expectedHeroLoss = rawDamage * 0.65 * (100 / (100 + enemyHero.magicResist));

    expect(minionHpBefore - frontMinion.hp).toBeCloseTo(expectedMinionLoss, 5);
    expect(heroHpBefore - enemyHero.hp).toBeCloseTo(expectedHeroLoss, 5);
    expect(frontMinion.statuses.some((status) => status.kind === 'slow')).toBe(true);
    expect(enemyHero.statuses.some((status) => status.kind === 'slow')).toBe(true);

    const qStats = sim.getAbilityStats('solen.q');
    expect(qStats?.casts).toBe(1);
    expect(qStats?.hitCasts).toBe(1);
    expect(qStats?.heroHits).toBe(1);
  });

  it('dashes up to 5.2m with Astral Surge (W), grants shield + speed, deals arrival pulse damage, and absorbs incoming damage', async () => {
    const sim = await makeSim(11, 22, { blueHero: 'solen', redHero: 'veyra' });
    const solen = hero(sim, 0);
    const enemy = hero(sim, 1);
    solen.stats = { ...solen.stats, hpRegen: 0 };
    enemy.stats = { ...enemy.stats, hpRegen: 0 };

    place(solen, { x: -5, z: 0 });
    // Enemy positioned near landing point (-5 + 5.2 = +0.2; enemy at +1.6 -> distance 1.4 <= radius 2.2 + 0.55)
    place(enemy, { x: 1.6, z: 0 });
    const enemyHpBefore = enemy.hp;

    const wResult = perform(sim, {
      type: 'cast',
      heroId: solen.id,
      slot: 'W',
      targetId: null,
      direction: { x: 1, z: 0 },
      point: null,
    });
    expect(wResult.accepted).toBe(true);
    expect(solen.position.x).toBeCloseTo(0.2, 2);
    expect(solen.shield).toBeCloseTo(75 + 0.12 * solen.maxHp, 4);
    expect(solen.statuses.some((status) => status.kind === 'speed' && status.percent === 0.18)).toBe(
      true,
    );
    expect(enemy.hp).toBeLessThan(enemyHpBefore);

    // Enemy fires Rift Lancet (Q) back into Solen's shield; verify shield absorbs damage before HP.
    const solenHpBeforeHit = solen.hp;
    const shieldBeforeHit = solen.shield;
    expect(
      perform(sim, {
        type: 'cast',
        heroId: enemy.id,
        slot: 'Q',
        targetId: null,
        direction: { x: -1, z: 0 },
        point: null,
      }).accepted,
    ).toBe(true);

    let absorbedTotal = 0;
    for (let i = 0; i < 12; i += 1) {
      sim.step([]);
      for (const event of sim.snapshot().events) {
        if (event.type === 'heroDamaged' && event.targetId === solen.id) {
          absorbedTotal += event.shieldAbsorbed;
        }
      }
    }
    expect(absorbedTotal).toBeGreaterThan(50);
    expect(solen.shield).toBeLessThan(shieldBeforeHit);
    expect(solen.hp).toBe(solenHpBeforeHit);
  });

  it('detonates Singularity Seal (E) after 0.55s for 0.95s stun, pulses Eclipse Bastion (R) with 35% slow, and scales stats on level up', async () => {
    const sim = await makeSim(11, 23, { blueHero: 'solen', redHero: 'morrow' });
    const solen = hero(sim, 0);
    const enemy = hero(sim, 1);
    enemy.stats = { ...enemy.stats, hpRegen: 0 };
    place(solen, { x: -3, z: 0 });
    place(enemy, { x: 3, z: 0 });

    const enemyHpStart = enemy.hp;
    expect(
      perform(sim, {
        type: 'cast',
        heroId: solen.id,
        slot: 'E',
        targetId: null,
        direction: null,
        point: { x: 3, z: 0 },
      }).accepted,
    ).toBe(true);

    stepMany(sim, 15);
    expect(sim.state.delayedAreas).toHaveLength(1);
    expect(enemy.statuses.some((status) => status.kind === 'stun')).toBe(false);

    stepMany(sim, 10);
    expect(sim.state.delayedAreas).toHaveLength(0);
    expect(enemy.hp).toBeLessThan(enemyHpStart);
    expect(enemy.statuses.some((status) => status.kind === 'stun')).toBe(true);
    expect(perform(sim, { type: 'move', heroId: enemy.id, point: { x: 6, z: 0 } }).reason).toBe(
      'stunned',
    );

    // Wait for 0.95s stun (~29 ticks) to expire
    stepMany(sim, 32);
    expect(enemy.statuses.some((status) => status.kind === 'stun')).toBe(false);

    // Cast R (Eclipse Bastion: radius 3.6, duration 3.5s, tickInterval 0.5s, 35% slow)
    const hpBeforeR = enemy.hp;
    expect(
      perform(sim, {
        type: 'cast',
        heroId: solen.id,
        slot: 'R',
        targetId: null,
        direction: null,
        point: { x: 3, z: 0 },
      }).accepted,
    ).toBe(true);

    stepMany(sim, 25);
    expect(sim.state.zones).toHaveLength(1);
    expect(sim.state.zones[0]?.radius).toBe(3.6);
    const enemySnapMid = sim.snapshot().heroes.find((h) => h.id === enemy.id)!;
    expect(enemySnapMid.slowed).toBeCloseTo(0.35, 5);
    const hpMidR = enemy.hp;
    expect(hpMidR).toBeLessThan(hpBeforeR);

    // Run until zone finishes its 3.5s duration (105 ticks)
    stepMany(sim, 100);
    expect(sim.state.zones).toHaveLength(0);
    expect(enemy.hp).toBeLessThan(hpMidR);
    expect(sim.getAbilityStats('solen.r')?.heroHits).toBeGreaterThanOrEqual(6);

    // Verify level growth and item purchase scaling
    const baseMaxHp = solen.stats.maxHp;
    const baseMaxMana = solen.stats.maxMana;
    const baseAd = solen.stats.attackDamage;
    solen.gold = 2500;
    expect(perform(sim, { type: 'buyItem', heroId: solen.id, itemId: 'wayfarer_boots' }).accepted).toBe(
      true,
    );
    stepMany(sim, 2400);
    expect(solen.level).toBeGreaterThanOrEqual(2);
    expect(solen.stats.maxHp).toBe(760 + 84 * (solen.level - 1) + 100);
    expect(solen.stats.maxMana).toBe(350 + 30 * (solen.level - 1));
    expect(solen.stats.attackDamage).toBeCloseTo(52 + 4.4 * (solen.level - 1), 5);
    expect(solen.stats.maxHp).toBeGreaterThan(baseMaxHp);
    expect(solen.stats.maxMana).toBeGreaterThan(baseMaxMana);
    expect(solen.stats.attackDamage).toBeGreaterThan(baseAd);
  });
});
