import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { abilitySemantic, abilityViewModel } from '../asset-pipeline/presentation/icons.js';
import { getContent } from '../src/content/catalog.js';
import { commandForCast } from '../src/input/commands.js';
import { LocalMatch, decodeMatchSave, restoreMatch, type MatchRecipe } from '../src/save/match.js';
import { HeroBot } from '../src/sim/ai.js';
import { distance } from '../src/sim/math.js';
import { replayMatch, runBotMatch } from '../src/sim/runner.js';
import { Simulation } from '../src/sim/simulation.js';
import type { MinionEntity, SimCommand } from '../src/sim/types.js';
import { hero, makeSim, perform, place, stepMany, testNavigation } from './helpers.js';

describe('Kael, the Iron Vanguard (v11+ fourth playable melee hero & tactical melee AI)', () => {
  it('registers Kael exclusively in contentVersion >= 11 after Veyra/Morrow/Solen, keeps defaultHeroId = veyra, and maps all 4 slots to distinct 64x64 semantic SVG icons', async () => {
    const navigation = await testNavigation();
    for (const legacyVersion of [1, 2, 7, 8, 9, 10] as const) {
      const legacy = getContent(legacyVersion);
      expect(legacy.defaultHeroId).toBe('veyra');
      expect(Object.keys(legacy.heroes)[0]).toBe('veyra');
      expect(legacy.heroes['kael']).toBeUndefined();
      expect(legacy.abilities['kael.q']).toBeUndefined();
      expect(legacy.abilities['kael.w']).toBeUndefined();
      expect(legacy.abilities['kael.e']).toBeUndefined();
      expect(legacy.abilities['kael.r']).toBeUndefined();
      expect(() =>
        new Simulation({
          seed: 1,
          contentVersion: legacyVersion,
          navigation,
          heroIdsByTeam: [['kael'], ['veyra']],
        }),
      ).toThrow(/no hero 'kael'/);
    }

    for (const version of [11, 12] as const) {
      const catalog = getContent(version);
      expect(catalog.defaultHeroId).toBe('veyra');
      expect(Object.keys(catalog.heroes)).toEqual(['veyra', 'morrow', 'solen', 'kael']);

      const kael = catalog.heroes['kael'];
      expect(kael).toBeDefined();
      expect(kael?.name).toBe('Kael');
      expect(kael?.title).toBe('the Iron Vanguard');
      expect(kael?.baseStats.attackRange).toBe(2.35);
      expect(kael?.itemBuild).toEqual(['wayfarer_boots', 'warden_plate', 'sunsteel_blade']);
      expect(catalog.basicAttacks?.heroes['kael']).toEqual({
        windupFraction: 0.24,
        projectileSpeed: 0,
      });

      expect(abilitySemantic(catalog.abilities['kael.q']!)).toBe('directional-projectile');
      expect(abilitySemantic(catalog.abilities['kael.w']!)).toBe('self-shield');
      expect(abilitySemantic(catalog.abilities['kael.e']!)).toBe('displacement');
      expect(abilitySemantic(catalog.abilities['kael.r']!)).toBe('control');

      const sim = await makeSim(version, 11, { blueHero: 'kael', redHero: 'solen' });
      const view = abilityViewModel(sim.snapshot().heroes[0]!, catalog);
      expect(view.map((entry) => [entry.slot, entry.semantic])).toEqual([
        ['Q', 'directional-projectile'],
        ['W', 'self-shield'],
        ['E', 'displacement'],
        ['R', 'control'],
      ]);
      const distinctIcons = new Set(view.map((entry) => entry.icon));
      expect(distinctIcons.size).toBe(4);
      for (const entry of view) {
        expect(typeof entry.icon).toBe('string');
        expect(entry.icon!.endsWith('.svg')).toBe(true);
        const svgText = readFileSync(fileURLToPath(entry.icon!), 'utf8');
        expect(svgText).toContain('viewBox="0 0 64 64"');
        expect(svgText).toContain('width="64"');
        expect(svgText).toContain('height="64"');
      }
    }
  });

  it('executes Sundering Cleave (Q) with physical damage, 72% pierce falloff, and 24% slow, plus melee-contact basic attacks', async () => {
    const sim = await makeSim(11, 31, { blueHero: 'kael', redHero: 'veyra' });
    stepMany(sim, 241);
    const kael = hero(sim, 0);
    const enemyHero = hero(sim, 1);
    const frontMinion = sim.state.entities.find(
      (candidate): candidate is MinionEntity =>
        candidate.kind === 'minion' && candidate.team === 1 && candidate.alive,
    )!;
    expect(frontMinion).toBeDefined();

    for (const entity of sim.state.entities) {
      if (entity.kind === 'minion' && entity.id !== frontMinion.id) {
        place(entity, { x: entity.team === 0 ? -75 : 75, z: -4 });
      }
    }
    enemyHero.stats = { ...enemyHero.stats, hpRegen: 0 };
    place(kael, { x: -2, z: 0 });
    place(frontMinion, { x: 0, z: 0 });
    place(enemyHero, { x: 2.6, z: 0 });

    const minionHpBefore = frontMinion.hp;
    const heroHpBefore = enemyHero.hp;

    expect(
      perform(sim, {
        type: 'cast',
        heroId: kael.id,
        slot: 'Q',
        targetId: null,
        direction: { x: 1, z: 0 },
        point: null,
      }).accepted,
    ).toBe(true);

    let heroDamagedEvents = 0;
    for (let i = 0; i < 25; i += 1) {
      sim.step([]);
      heroDamagedEvents += sim
        .snapshot()
        .events.filter(
          (event) =>
            event.type === 'heroDamaged' &&
            event.targetId === enemyHero.id &&
            event.abilityId === 'kael.q',
        ).length;
    }

    expect(heroDamagedEvents).toBe(1);
    expect(sim.state.projectiles).toHaveLength(0);

    const rawDamage = 54 + 0.58 * kael.stats.attackDamage;
    const expectedMinionLoss = rawDamage * (100 / (100 + frontMinion.armor));
    const expectedHeroLoss = rawDamage * 0.72 * (100 / (100 + enemyHero.armor));
    expect(minionHpBefore - frontMinion.hp).toBeCloseTo(expectedMinionLoss, 5);
    expect(heroHpBefore - enemyHero.hp).toBeCloseTo(expectedHeroLoss, 5);
    expect(
      enemyHero.statuses.some((status) => status.kind === 'slow' && status.percent === 0.24),
    ).toBe(true);

    // Verify Kael's v11+ basic attack resolves via direct melee contact without spawning a projectile.
    place(enemyHero, { x: -0.2, z: 0 });
    const hpBeforeMelee = enemyHero.hp;
    expect(perform(sim, { type: 'attack', heroId: kael.id, targetId: enemyHero.id }).accepted).toBe(
      true,
    );
    let sawMeleeDelivery = false;
    for (let i = 0; i < 12; i += 1) {
      sim.step([]);
      expect(sim.state.projectiles.some((p) => p.basicAttack?.source.id === kael.id)).toBe(false);
      for (const event of sim.snapshot().events) {
        if (event.type === 'basicAttack' && event.sourceId === kael.id && event.delivery === 'melee') {
          sawMeleeDelivery = true;
        }
      }
    }
    expect(sawMeleeDelivery).toBe(true);
    expect(enemyHero.hp).toBeLessThan(hpBeforeMelee);
  });

  it('activates Aegis Temper (W) shield + 24% speed, leaps 5.4m with Vaultbreaker (E) for 0.65s arrival stun, and detonates Anvil Cataclysm (R) for 1.0s stun + 35% slow', async () => {
    const sim = await makeSim(11, 32, { blueHero: 'kael', redHero: 'morrow' });
    const kael = hero(sim, 0);
    const enemy = hero(sim, 1);
    kael.stats = { ...kael.stats, hpRegen: 0 };
    enemy.stats = { ...enemy.stats, hpRegen: 0 };

    place(kael, { x: -5, z: 0 });
    place(enemy, { x: 1.2, z: 0 });

    // 1. W: Aegis Temper (instant self shield + 24% haste)
    expect(
      perform(sim, {
        type: 'cast',
        heroId: kael.id,
        slot: 'W',
        targetId: null,
        direction: null,
        point: null,
      }).accepted,
    ).toBe(true);
    expect(kael.shield).toBeCloseTo(86 + 0.11 * kael.maxHp, 4);
    expect(kael.statuses.some((status) => status.kind === 'speed' && status.percent === 0.24)).toBe(
      true,
    );

    // 2. E: Vaultbreaker (0.1s castTime -> 5.4m dash -> landing x = 0.4, within 2.35 + 0.55m of enemy at 1.2 -> physical damage + 0.65s stun)
    const enemyHpBeforeE = enemy.hp;
    expect(
      perform(sim, {
        type: 'cast',
        heroId: kael.id,
        slot: 'E',
        targetId: null,
        direction: { x: 1, z: 0 },
        point: null,
      }).accepted,
    ).toBe(true);
    stepMany(sim, 4);
    expect(kael.position.x).toBeCloseTo(0.4, 2);
    expect(enemy.hp).toBeLessThan(enemyHpBeforeE);
    expect(enemy.statuses.some((status) => status.kind === 'stun')).toBe(true);
    expect(perform(sim, { type: 'move', heroId: enemy.id, point: { x: 5, z: 0 } }).reason).toBe(
      'stunned',
    );

    // 3. R: Anvil Cataclysm (0.2s castTime + 0.50s delay -> heavy burst + 1.0s stun + 35% slow)
    const enemyHpBeforeR = enemy.hp;
    expect(
      perform(sim, {
        type: 'cast',
        heroId: kael.id,
        slot: 'R',
        targetId: null,
        direction: null,
        point: { x: 1.2, z: 0 },
      }).accepted,
    ).toBe(true);
    stepMany(sim, 12);
    expect(sim.state.delayedAreas).toHaveLength(1);
    expect(sim.state.delayedAreas[0]?.abilityId).toBe('kael.r');
    expect(sim.state.delayedAreas[0]?.radius).toBe(3.15);

    stepMany(sim, 14);
    expect(sim.state.delayedAreas).toHaveLength(0);
    expect(enemy.hp).toBeLessThan(enemyHpBeforeR);
    const enemySnap = sim.snapshot().heroes.find((h) => h.id === enemy.id)!;
    expect(enemySnap.stunned).toBe(true);
    expect(enemySnap.slowed).toBeCloseTo(0.35, 5);
  });

  it('drives melee HeroBot through the W -> E -> R -> Q vanguard engage combo with 0 command rejections and refuses unsafe tower dives', async () => {
    const navigation = await testNavigation();
    const sim = new Simulation({
      seed: 44,
      contentVersion: 11,
      navigation,
      heroIdsByTeam: [['kael'], ['veyra']],
    });
    const kael = sim.getHero(0, 0)!;
    const veyra = sim.getHero(1, 0)!;
    const bot = new HeroBot({ team: 0, slotIndex: 0, difficulty: 'high', seed: 901 });

    // Place Kael 5.8m from Veyra in mid-lane (inside W 8.2m approach & E 6.92m leap-stun reach)
    place(kael, { x: -3.0, z: 0 });
    place(veyra, { x: 2.8, z: 0 });
    sim.state.tick = 60;
    bot.think(sim); // prime enemy observation
    sim.state.tick = 70;

    const castOrder: string[] = [];
    for (let step = 0; step < 65; step += 1) {
      const cmds = bot.think(sim);
      for (const cmd of cmds) {
        if (cmd.type === 'cast') {
          castOrder.push(cmd.slot);
        }
      }
      const results = sim.step(cmds);
      for (const res of results) {
        expect(res.accepted).toBe(true);
      }
    }

    expect(sim.state.diagnostics.commandRejections).toBe(0);
    expect(castOrder.slice(0, 4)).toEqual(['W', 'E', 'R', 'Q']);
    expect(distance(kael.position, veyra.position)).toBeLessThanOrEqual(
      kael.stats.attackRange + veyra.radius + 0.5,
    );
    expect(veyra.hp).toBeLessThan(veyra.maxHp * 0.52);

    // Unsafe tower check: when healthy enemy sits deep under red-outer-tower (x = 28) with 0 allied minions, Kael must NOT leap E into tower range.
    kael.cooldowns = { Q: 0, W: 0, E: 0, R: 0 };
    kael.mana = kael.stats.maxMana;
    veyra.hp = veyra.maxHp;
    place(kael, { x: 18.2, z: 0 });
    place(veyra, { x: 23.6, z: 0 });
    const towerSafeCmds: SimCommand[] = bot.think(sim);
    expect(towerSafeCmds.some((c) => c.type === 'cast' && c.slot === 'E')).toBe(false);
  });

  it.each([11 as const, 12 as const])(
    'restores mid-match LocalMatch checkpoint for [["kael"], ["solen"]] on v%i with identical terminal state hash',
    async (contentVersion) => {
      const navigation = await testNavigation();
      const catalog = getContent(contentVersion);
      const compatId = `kael-solen-checkpoint-v${contentVersion}`;
      const recipe: MatchRecipe = {
        seed: 9,
        contentVersion,
        heroIdsByTeam: [['kael'], ['solen']],
        maxMatchSeconds: 90,
        botSeed: 2026,
        botDifficulty: 'normal',
      };

      const continuous = new LocalMatch(recipe, navigation, compatId);
      const scriptedCastAt = new Set([18, 66, 126, 300]);

      const scriptedInput = (match: LocalMatch): SimCommand[] => {
        const nextTick = match.simulation.state.tick + 1;
        const snap = match.simulation.snapshot();
        const player = snap.heroes.find((h) => h.id === match.playerId)!;
        if (!player.alive || player.stunned) return [];
        if (scriptedCastAt.has(nextTick)) {
          const slot = nextTick === 18 ? 'W' : nextTick === 66 ? 'E' : nextTick === 126 ? 'Q' : 'R';
          const cmd = commandForCast(
            player,
            slot,
            { point: { x: player.position.x + 4.5, z: 0 }, entityId: null },
            snap,
            catalog,
          );
          return cmd ? [cmd] : [];
        }
        if (nextTick % 80 === 1) {
          return [{ type: 'move', heroId: match.playerId, point: { x: -4, z: 0.2 } }];
        }
        return [];
      };

      for (let tick = 1; tick <= 320; tick += 1) {
        continuous.step(scriptedInput(continuous));
      }

      const rawBytes = JSON.stringify(continuous.checkpoint({ cameraLocked: true }));
      const decoded = decodeMatchSave(rawBytes, compatId);
      expect(decoded.recipe.heroIdsByTeam).toEqual([['kael'], ['solen']]);

      const resumed = await restoreMatch(decoded, navigation, compatId);
      expect(resumed.simulation.finalHash()).toBe(continuous.simulation.finalHash());

      while (!continuous.simulation.isComplete()) {
        const cInput = scriptedInput(continuous);
        const rInput = scriptedInput(resumed);
        expect(rInput).toEqual(cInput);
        continuous.step(cInput);
        resumed.step(rInput);
      }

      expect(resumed.simulation.status).toBe(continuous.simulation.status);
      expect(resumed.simulation.finalHash()).toBe(continuous.simulation.finalHash());
    },
    120_000,
  );

  it('preserves bit-identical seed=1 veyra vs veyra golden match hash 17c2da33c6a3b263 and deterministic Kael bot replay parity', async () => {
    const navigation = await testNavigation();

    const veyraBaseline = runBotMatch({
      seed: 1,
      contentVersion: 11,
      navigation,
      heroIdsByTeam: [['veyra'], ['veyra']],
      blueDifficulty: 'normal',
      redDifficulty: 'normal',
    });
    expect(veyraBaseline.replay.finalHash).toBe('17c2da33c6a3b263');
    expect(veyraBaseline.simulation.state.diagnostics.commandRejections).toBe(0);
    expect(veyraBaseline.simulation.state.diagnostics.stuckEvents).toHaveLength(0);
    const veyraReplayed = replayMatch(veyraBaseline.replay, navigation);
    expect(veyraReplayed.hashMatches).toBe(true);
    expect(veyraReplayed.actualHash).toBe('17c2da33c6a3b263');

    const kaelMatch = runBotMatch({
      seed: 1,
      contentVersion: 11,
      navigation,
      heroIdsByTeam: [['kael'], ['veyra']],
      blueDifficulty: 'normal',
      redDifficulty: 'normal',
    });
    expect(kaelMatch.replay.status).not.toBe('timeout');
    expect(kaelMatch.simulation.state.diagnostics.commandRejections).toBe(0);
    expect(kaelMatch.simulation.state.diagnostics.stuckEvents).toHaveLength(0);
    const kaelReplayed = replayMatch(kaelMatch.replay, navigation);
    expect(kaelReplayed.hashMatches).toBe(true);
    expect(kaelReplayed.actualHash).toBe(kaelMatch.replay.finalHash);
  }, 120_000);
});
