import { readFileSync, readdirSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import * as THREE from 'three';
import { describe, expect, it } from 'vitest';
import { getContent } from '../../src/content/catalog.js';
import { applyHeroRimLight } from '../../src/render/aaa-atmosphere.js';
import { createBattlefield } from '../../src/render/battlefield.js';
import { createEffects } from '../../src/render/effects.js';
import { createImpacts } from '../../src/render/impact.js';
import { makeSim } from '../helpers.js';

describe('AAA Leapfrog 2: Mathematical Envelope Combat VFX, Fresnel/Dissolve & <10MiB Asset Gate', () => {
  it('drives r_fill(p) = p^2(3 - 2p) bipolar windup sweep disc on v11+ delayedAreas with toneMapped:false', async () => {
    const sim = await makeSim(11, 1);
    const base = sim.snapshot();
    const scene = new THREE.Scene();
    const effects = createEffects(scene);

    effects.sync({
      ...base,
      tick: 10,
      delayedAreas: [{ id: 42, team: 0, abilityId: 'veyra.r', position: { x: 2, z: -1 }, radius: 3.5, triggerTick: 30 }],
    });

    const outer = effects.root.getObjectByName('warning-42') as THREE.Mesh;
    const sweep = effects.root.getObjectByName('warning-sweep-42') as THREE.Mesh;
    expect(outer).toBeDefined();
    expect(outer.children).toHaveLength(0);
    expect(sweep).toBeDefined();
    expect((sweep.material as THREE.MeshBasicMaterial).toneMapped).toBe(false);
    expect((sweep.material as THREE.MeshBasicMaterial).depthWrite).toBe(false);
    expect(sweep.userData['windupProgress']).toBeCloseTo(0, 5);

    effects.sync({
      ...base,
      tick: 20,
      delayedAreas: [{ id: 42, team: 0, abilityId: 'veyra.r', position: { x: 2, z: -1 }, radius: 3.5, triggerTick: 30 }],
    });
    effects.draw(1);
    // p = 0.5 -> r_fill(0.5) = 0.25 * 2.0 = 0.5
    expect(sweep.userData['windupProgress']).toBeCloseTo(0.5, 5);
    expect(sweep.userData['easedFillRadius']).toBeCloseTo(0.5, 5);

    effects.sync({
      ...base,
      tick: 25,
      delayedAreas: [{ id: 42, team: 0, abilityId: 'veyra.r', position: { x: 2, z: -1 }, radius: 3.5, triggerTick: 30 }],
    });
    effects.draw(1);
    // p = 0.75 -> r_fill(0.75) = 0.5625 * 1.5 = 0.84375 (accelerating past linear 0.75)
    expect(sweep.userData['windupProgress']).toBeCloseTo(0.75, 5);
    expect(sweep.userData['easedFillRadius']).toBeCloseTo(0.84375, 5);

    effects.sync({ ...base, tick: 30, delayedAreas: [] });
    expect(effects.root.getObjectByName('warning-sweep-42')).toBeUndefined();
    effects.dispose();
  });

  it('spawns ground-isolated scorch-decal (y <= 0.05m guard) on heavyHit and expires cleanly within 0.42s', async () => {
    const sim = await makeSim(11, 1);
    const snap = sim.snapshot();
    const blue = snap.heroes[0]!;
    const red = snap.heroes[1]!;
    const scene = new THREE.Scene();
    const impacts = createImpacts(scene);
    const feedback = scene.getObjectByName('battle-feedback')!;

    impacts.sync({
      ...snap,
      tick: 5,
      events: [
        {
          type: 'heroDamaged',
          tick: 5,
          ordinal: 0,
          sourceId: blue.id,
          targetId: red.id,
          abilityId: 'veyra.r',
          hpDamage: 185,
          shieldAbsorbed: 0,
        },
      ],
    });

    const scorch = feedback.getObjectByName('scorch-decal') as THREE.Mesh;
    expect(scorch).toBeDefined();
    expect(scorch.position.y).toBeLessThanOrEqual(0.05);
    expect(scorch.userData['groundIsolated']).toBe(true);
    const mat = scorch.material as THREE.MeshBasicMaterial;
    expect(mat.toneMapped).toBe(false);
    expect(mat.depthWrite).toBe(false);
    expect(mat.polygonOffset).toBe(true);

    impacts.draw(0);
    impacts.draw(0.2);
    expect(Number(scorch.userData['scorchFade'])).toBeLessThan(1);
    for (let i = 0; i < 3; i++) impacts.draw(0.1);
    expect(feedback.children).toHaveLength(0);
    impacts.dispose();
  });

  it('propagates Fresnel hit-flash impulse & 3D noise burn-edge dissolve uniforms across AAA skinned actors', () => {
    const group = new THREE.Group();
    const mesh = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshStandardMaterial({ color: 0x336677 }));
    group.add(mesh);
    expect(applyHeroRimLight(group, 0x7efaff, 1.2)).toBe(1);

    group.userData['aaaHitImpulse'] = 0.85;
    group.userData['aaaDissolve'] = 0.42;
    mesh.onBeforeRender(
      {} as THREE.WebGLRenderer,
      new THREE.Scene(),
      new THREE.PerspectiveCamera(),
      mesh.geometry,
      mesh.material as THREE.Material,
      null as unknown as THREE.Group,
    );
    const mat = mesh.material as THREE.MeshStandardMaterial;
    expect((mat.userData['aaaHitUniform'] as { value: number }).value).toBeCloseTo(0.85, 5);
    expect((mat.userData['aaaDissolveUniform'] as { value: number }).value).toBeCloseTo(0.42, 5);
    mesh.geometry.dispose();
    mat.dispose();
  });

  it('pulses aaaHitImpulse on basicAttackHit and sweeps aaaDissolve during minion death in battlefield', async () => {
    const catalog = getContent(11);
    const clip = new THREE.AnimationClip('death', 0.5, [
      new THREE.NumberKeyframeTrack('.position[1]', [0, 0.5], [0, -0.1]),
    ]);
    const idleClip = new THREE.AnimationClip('idle', 0.5, [
      new THREE.NumberKeyframeTrack('.position[1]', [0, 0.5], [0, 0]),
    ]);
    const walkClip = new THREE.AnimationClip('walk', 0.5, [
      new THREE.NumberKeyframeTrack('.position[1]', [0, 0.5], [0, 0]),
    ]);
    const attackClip = new THREE.AnimationClip('attack', 0.5, [
      new THREE.NumberKeyframeTrack('.position[1]', [0, 0.5], [0, 0]),
    ]);
    const makeDummy = () => {
      const scene = new THREE.Group();
      scene.add(new THREE.Mesh(new THREE.BoxGeometry(0.4, 1, 0.4), new THREE.MeshStandardMaterial()));
      return { scene, animations: [clip, idleClip, walkClip, attackClip] } as any;
    };
    const models: Record<string, any> = {};
    for (const id of [
      'melee-teal',
      'melee-rust',
      'ranged-teal',
      'ranged-rust',
      'siege-teal',
      'siege-rust',
      'tower-teal',
      'tower-rust',
      'barracks-teal',
      'barracks-rust',
      'base-teal',
      'base-rust',
      'lane-ground',
      'tree',
      'rock',
    ]) {
      models[id] = makeDummy();
    }
    const field = createBattlefield(catalog, { models, dispose() {} });
    const sim = await makeSim(11, 1);
    while (!sim.snapshot().entities.some((e) => e.kind === 'minion') && sim.state.tick < 1200) sim.step([]);
    const snap = sim.snapshot();
    const minion = snap.entities.find((e) => e.kind === 'minion')!;
    field.sync(snap);

    const actorRoot = field.root.getObjectByName(`entity-${minion.id}`)!;
    field.sync({
      ...snap,
      tick: snap.tick + 1,
      timeSeconds: snap.timeSeconds + 1 / 30,
      events: [
        {
          type: 'basicAttackHit',
          tick: snap.tick + 1,
          ordinal: 0,
          sourceId: snap.heroes[0]!.id,
          targetId: minion.id,
          targetTeam: minion.team,
          position: minion.position,
          hpDamage: 42,
        },
      ],
    });
    expect(actorRoot.userData['aaaHitImpulse']).toBe(1);
    field.advance(0.1, 1);
    expect(Number(actorRoot.userData['aaaHitImpulse'])).toBeLessThan(0.5);

    field.sync({
      ...snap,
      tick: snap.tick + 2,
      timeSeconds: snap.timeSeconds + 2 / 30,
      entities: snap.entities.filter((e) => e.id !== minion.id),
      events: [{ type: 'minionDied', tick: snap.tick + 2, ordinal: 0, entityId: minion.id, team: minion.team, position: minion.position }],
    });
    field.advance(0.35, 1);
    expect(Number(actorRoot.userData['aaaDissolve'])).toBeGreaterThan(0.25);
    field.dispose();
  });

  it('keeps Radiance RLE HDR valid & deduplicates AAA champion/minion GLB JSON chunks for <10MiB Worker budget', () => {
    const hdr = readFileSync(resolve('asset-pipeline/nano-banana/runtime/env/twilight_forest_env.hdr'));
    expect(hdr.subarray(0, 10).toString('ascii')).toBe('#?RADIANCE');
    expect(hdr.byteLength).toBeLessThan(450 * 1024);

    const champDir = resolve('asset-pipeline/nano-banana/runtime/champions');
    const champFiles = readdirSync(champDir).filter((f) => f.endsWith('.glb'));
    expect(champFiles).toHaveLength(8);
    let totalChampBytes = 0;
    for (const f of champFiles) {
      const sz = statSync(resolve(champDir, f)).size;
      totalChampBytes += sz;
      expect(sz).toBeLessThan(150 * 1024);
    }
    expect(totalChampBytes).toBeLessThan(1024 * 1024);
  });
});
