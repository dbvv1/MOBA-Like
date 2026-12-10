// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { iconUrl } from '../../asset-pipeline/presentation/icons.js';
import { getContent } from '../../src/content/catalog.js';
import { KeyboardBindings } from '../../src/input/bindings.js';
import { commandForCast } from '../../src/input/commands.js';
import { LocalMatch, decodeMatchSave, restoreMatch, type MatchRecipe } from '../../src/save/match.js';
import { createDetourNavigation, type DetourNavigation } from '../../src/sim/navigation.js';
import { Simulation } from '../../src/sim/simulation.js';
import { createHeroSelection, heroChoices, matchHeroes } from '../../src/ui/hero-selection.js';
import { createHud } from '../../src/ui/hud.js';

describe('three-hero selection, HUD icon sync, AI opponent selection, and save/continue closed loop', () => {
  let navigation: DetourNavigation;

  beforeAll(async () => {
    const navBytes = readFileSync(resolve('src/sim/nav/lane.navmesh'));
    navigation = await createDetourNavigation(navBytes);
  });

  afterAll(() => {
    navigation?.destroy();
  });

  it('populates player and optional opponent dropdowns with veyra, morrow and solen while keeping default veyra compatibility', () => {
    const catalog = getContent(11);
    const choices = heroChoices(catalog);
    expect(choices.map((choice) => choice.id)).toEqual(['veyra', 'morrow', 'solen', 'kael']);

    // Default 2-argument call remains 100% compatible with existing tests and smoke checks.
    expect(matchHeroes(catalog, 'solen')).toEqual([['solen'], ['veyra']]);
    expect(matchHeroes(catalog, 'veyra', 'solen')).toEqual([['veyra'], ['solen']]);
    expect(matchHeroes(catalog, 'solen', 'morrow')).toEqual([['solen'], ['morrow']]);

    for (const invalid of ['', 'unknown', '__proto__', 'constructor']) {
      expect(() => matchHeroes(catalog, invalid)).toThrow(/Unknown player hero/);
      expect(() => matchHeroes(catalog, 'solen', invalid)).toThrow(/Unknown opponent hero/);
    }

    const playerSelect = document.createElement('select');
    const opponentSelect = document.createElement('select');
    const details = document.createElement('div');
    const selection = createHeroSelection(
      playerSelect,
      details,
      catalog,
      (slot) => slot,
      opponentSelect,
    );

    expect([...playerSelect.options].map((opt) => opt.value)).toEqual(['veyra', 'morrow', 'solen', 'kael']);
    expect([...opponentSelect.options].map((opt) => opt.value)).toEqual(['veyra', 'morrow', 'solen', 'kael']);
    expect(playerSelect.value).toBe('veyra');
    expect(opponentSelect.value).toBe('veyra');
    expect(selection.read()).toEqual([['veyra'], ['veyra']]);

    const liveSim = new Simulation({
      seed: 1,
      contentVersion: 11,
      navigation,
      heroIdsByTeam: selection.read(),
    });

    // Changing dropdowns updates preview details without mutating the running match.
    playerSelect.value = 'solen';
    playerSelect.dispatchEvent(new Event('change'));
    expect(details.textContent).toBe('the Astral Warder · Selection applies on New match.');
    expect(playerSelect.title).toContain('Q: Solar Lance');
    expect(selection.read()).toEqual([['solen'], ['veyra']]);

    opponentSelect.value = 'morrow';
    opponentSelect.dispatchEvent(new Event('change'));
    expect(details.textContent).toBe('the Astral Warder vs Morrow · Selection applies on New match.');
    expect(opponentSelect.title).toContain('Opponent AI: Morrow');
    expect(selection.read()).toEqual([['solen'], ['morrow']]);

    selection.setBusy(true);
    expect(playerSelect.disabled).toBe(true);
    expect(opponentSelect.disabled).toBe(true);
    selection.setBusy(false);
    expect(playerSelect.disabled).toBe(false);
    expect(opponentSelect.disabled).toBe(false);

    expect(liveSim.snapshot().heroes.map((h) => h.definitionId)).toEqual(['veyra', 'veyra']);
  });

  it('dynamically synchronizes all four HUD skill icon URLs and labels across Veyra, Morrow and Solen', () => {
    const catalog = getContent(11);
    const bindings = new KeyboardBindings(() => window.localStorage);

    const expectedByHero: Record<
      string,
      { names: string[]; semantics: string[] }
    > = {
      veyra: {
        names: ['Rift Lancet', 'Slipstream', 'Cinder Bloom', 'Skyfall Seal'],
        semantics: [
          'directional-projectile',
          'displacement',
          'persistent-effect',
          'control',
        ],
      },
      morrow: {
        names: ['Briar Volley', 'Barkguard', 'Rootsong', 'Verdant Grasp'],
        semantics: [
          'directional-projectile',
          'self-shield',
          'persistent-effect',
          'control',
        ],
      },
      solen: {
        names: ['Solar Lance', 'Astral Surge', 'Singularity Seal', 'Eclipse Bastion'],
        semantics: [
          'directional-projectile',
          'displacement',
          'control',
          'persistent-effect',
        ],
      },
      kael: {
        names: ['Sundering Cleave', 'Aegis Temper', 'Vaultbreaker', 'Anvil Cataclysm'],
        semantics: [
          'directional-projectile',
          'self-shield',
          'displacement',
          'control',
        ],
      },
    };

    const root = document.createElement('section');
    const hud = createHud(root, catalog, () => {}, () => {}, () => {}, bindings);
    try {
      for (const heroId of ['veyra', 'morrow', 'solen', 'kael'] as const) {
        const sim = new Simulation({
          seed: 3,
          contentVersion: 11,
          navigation,
          heroIdsByTeam: matchHeroes(catalog, heroId, 'solen'),
        });
        const snapshot = sim.snapshot();
        const player = snapshot.heroes.find((h) => h.team === 0)!;
        hud.update(snapshot, player.id);

        expect(root.querySelector('[data-name]')?.textContent).toBe(catalog.heroes[heroId]!.name);
        const buttons = [...root.querySelectorAll<HTMLButtonElement>('[data-skills] button')];
        expect(buttons).toHaveLength(4);
        const expected = expectedByHero[heroId]!;
        const urls = new Set<string>();
        buttons.forEach((button, index) => {
          const img = button.querySelector('img');
          const span = button.querySelector('span');
          const expectedIcon = iconUrl(expected.semantics[index]!, 'dark');
          expect(img, `${heroId} slot ${index} icon`).not.toBeNull();
          expect(img!.src).toBe(expectedIcon);
          expect(button.dataset['icon']).toBe(expectedIcon);
          urls.add(img!.src);
          expect(span?.textContent).toContain(expected.names[index]!);
          expect(button.title).toContain(expected.names[index]!);
        });
        expect(urls.size).toBe(4);
      }
    } finally {
      hud.dispose();
    }
  });

  it.each([
    { contentVersion: 11 as const, roster: [['solen'], ['morrow']] as const },
    { contentVersion: 12 as const, roster: [['veyra'], ['solen']] as const },
    { contentVersion: 11 as const, roster: [['kael'], ['solen']] as const },
  ])(
    'restores mid-match checkpoint (Continue saved match) on v$contentVersion for $roster with identical cooldowns, AI memory and terminal state hash',
    async ({ contentVersion, roster }) => {
      const catalog = getContent(contentVersion);
      const compatId = `solen-closed-loop-v${contentVersion}`;
      const recipe: MatchRecipe = {
        seed: 5,
        contentVersion,
        heroIdsByTeam: roster,
        maxMatchSeconds: 90,
        botSeed: 1002,
        botDifficulty: 'normal',
      };

      const continuous = new LocalMatch(recipe, navigation, compatId);
      const scriptedCastAt = new Set([15, 60, 120, 310, 420]);

      const scriptedInput = (match: LocalMatch) => {
        const nextTick = match.simulation.state.tick + 1;
        const snap = match.simulation.snapshot();
        const player = snap.heroes.find((h) => h.id === match.playerId)!;
        if (!player.alive) return [];
        if (nextTick % 75 === 1) {
          return [{ type: 'move' as const, heroId: match.playerId, point: { x: -6, z: 0.4 } }];
        }
        if (scriptedCastAt.has(nextTick)) {
          const slot = nextTick === 15 ? 'Q' : nextTick === 60 ? 'W' : nextTick === 120 ? 'E' : 'R';
          const cmd = commandForCast(
            player,
            slot,
            { point: { x: player.position.x + 5, z: 0 }, entityId: null },
            snap,
            catalog,
          );
          return cmd ? [cmd] : [];
        }
        return [];
      };

      for (let tick = 1; tick <= 330; tick += 1) {
        continuous.step(scriptedInput(continuous));
      }

      // Save checkpoint mid-combat with active cooldowns and AI engagement memory.
      const rawBytes = JSON.stringify(continuous.checkpoint({ cameraLocked: false }));
      const decoded = decodeMatchSave(rawBytes, compatId);
      expect(decoded.view.cameraLocked).toBe(false);
      expect(decoded.recipe.heroIdsByTeam).toEqual(roster);

      const resumed = await restoreMatch(decoded, navigation, compatId);
      expect(resumed.simulation.finalHash()).toBe(continuous.simulation.finalHash());
      expect(resumed.simulation.snapshot().heroes).toEqual(continuous.simulation.snapshot().heroes);

      // Advance both continuous and resumed matches to completion and verify 100% hash parity.
      while (!continuous.simulation.isComplete()) {
        const cInput = scriptedInput(continuous);
        const rInput = scriptedInput(resumed);
        expect(rInput).toEqual(cInput);
        continuous.step(cInput);
        resumed.step(rInput);
        if (continuous.simulation.state.tick % 90 === 0) {
          expect(resumed.simulation.finalHash()).toBe(continuous.simulation.finalHash());
        }
      }

      expect(resumed.simulation.isComplete()).toBe(true);
      expect(resumed.simulation.status).toBe(continuous.simulation.status);
      expect(resumed.simulation.finalHash()).toBe(continuous.simulation.finalHash());
    },
  );
});
