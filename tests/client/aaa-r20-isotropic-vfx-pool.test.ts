import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import * as THREE from 'three';
import { describe, expect, it, vi } from 'vitest';
import { getContent } from '../../src/content/catalog.js';
import {
  applyPineNeedleCutoutShader,
  createArcaneShieldWards,
} from '../../src/render/aaa-atmosphere.js';
import { createBattlefield } from '../../src/render/battlefield.js';
import { createEffects } from '../../src/render/effects.js';

describe('Round 20 AAA Leapfrog R19-1 & R19-2: R15 Isotropic GLBs, 56-Unique POT Atlases, GPU Skillshot/Shield Shaders & Wave Pool', () => {
  it('passes a1dbv Wave AAA-4 R15 audit-dir across all 14 runtime GLBs (0 normal shear, 56 unique 128x128 embedded PNGs)', () => {
    const out = execFileSync(
      'python',
      [
        resolve('tools/audit_aaa_dynamic_glb_gate.py'),
        'audit-dir',
        resolve('asset-pipeline/nano-banana/runtime'),
        '--max-total-mib',
        '10.0',
      ],
      { encoding: 'utf8' },
    );
    const report = JSON.parse(out) as {
      ok: boolean;
      glbCount: number;
      uniqueEmbeddedImages: number;
      wastedDuplicateImageBytes: number;
      violations: string[];
    };
    expect(report.ok).toBe(true);
    expect(report.glbCount).toBe(14);
    expect(report.uniqueEmbeddedImages).toBe(56);
    expect(report.wastedDuplicateImageBytes).toBe(0);
    expect(report.violations).toEqual([]);

    for (const rel of [
      'asset-pipeline/nano-banana/runtime/champions/solen-teal.glb',
      'asset-pipeline/nano-banana/runtime/minions/ranged-teal.glb',
      'asset-pipeline/nano-banana/runtime/minions/siege-teal.glb',
    ]) {
      const profile = rel.includes('/champions/') ? 'character' : 'horde_unit';
      const singleOut = execFileSync(
        'python',
        [
          resolve('tools/audit_aaa_dynamic_glb_gate.py'),
          'audit',
          resolve(rel),
          '--profile',
          profile,
          '--allow-custom-rig',
        ],
        { encoding: 'utf8' },
      );
      const single = JSON.parse(singleOut) as { ok: boolean; violations: string[]; triangles: number };
      expect(single.ok).toBe(true);
      expect(single.violations).toEqual([]);
      expect(single.triangles).toBeGreaterThanOrEqual(4000);
    }

    // Verify embedded PNGs are 128x128 power-of-two for hardware WebGL2 mipmaps
    const glb = readFileSync(resolve('asset-pipeline/nano-banana/runtime/minions/siege-teal.glb'));
    const jlen = glb.readUInt32LE(12);
    const gltf = JSON.parse(glb.subarray(20, 20 + jlen).toString('utf8'));
    const bin = glb.subarray(20 + jlen + 8);
    const hashes = new Set<string>();
    for (const im of gltf.images) {
      const bv = gltf.bufferViews[im.bufferView];
      const png = bin.subarray(bv.byteOffset ?? 0, (bv.byteOffset ?? 0) + bv.byteLength);
      expect(png.readUInt32BE(16)).toBe(128);
      expect(png.readUInt32BE(20)).toBe(128);
      hashes.add(createHash('sha256').update(png).digest('hex'));
    }
    expect(hashes.size).toBe(4);
  });

  it('assigns planar UVs, compiles fwidth() GPU skillshot shaders, and recycles pooled projectile visuals across casts', () => {
    const scene = new THREE.Scene();
    const effects = createEffects(scene);
    const baseSnap: any = {
      contentVersion: 11,
      tick: 10,
      timeSeconds: 10 / 30,
      status: 'running',
      heroes: [],
      entities: [],
      zones: [],
      delayedAreas: [],
      events: [],
    };

    effects.sync({
      ...baseSnap,
      projectiles: [
        { id: 1, team: 0, abilityId: 'veyra.q', position: { x: 0, z: 0 }, direction: { x: 1, z: 0 }, width: 0.7 },
        { id: 2, team: 0, abilityId: 'morrow.q', position: { x: 2, z: 0 }, direction: { x: 1, z: 0 }, width: 0.8 },
        { id: 3, team: 1, abilityId: 'solen.q', position: { x: 4, z: 0 }, direction: { x: -1, z: 0 }, width: 0.75 },
        { id: 4, team: 1, abilityId: 'kael.q', position: { x: 6, z: 0 }, direction: { x: -1, z: 0 }, width: 0.9 },
      ],
    });

    const firstMorrowGroup = effects.root.getObjectByName('projectile-2')!;
    for (const meshName of ['morrow-briar-core', 'solen-flare-core', 'kael-cleave-core', 'lancet-energy-body']) {
      const mesh = effects.root.getObjectByName(meshName) as THREE.Mesh;
      expect(mesh).toBeDefined();
      expect(mesh.geometry.getAttribute('uv')).toBeDefined();
      const mat = mesh.material as THREE.MeshBasicMaterial;
      expect(mat.toneMapped).toBe(false);
      expect(mat.customProgramCacheKey()).toContain('arcane-skillshot-');
      const mockShader = {
        uniforms: {} as Record<string, unknown>,
        vertexShader: '#include <common>\n#include <begin_vertex>\n',
        fragmentShader: '#include <common>\n#include <color_fragment>\n',
      };
      mat.onBeforeCompile(mockShader as unknown as THREE.WebGLProgramParametersWithUniforms, {} as THREE.WebGLRenderer);
      expect(mockShader.fragmentShader).toContain('fwidth(skR)');
    }

    // Expire projectile-2, then spawn a new morrow.q projectile-99 and verify exact Group instance reuse
    effects.sync({ ...baseSnap, tick: 11, projectiles: [] });
    expect(effects.root.children).toHaveLength(0);

    effects.sync({
      ...baseSnap,
      tick: 12,
      projectiles: [
        { id: 99, team: 0, abilityId: 'morrow.q', position: { x: -3, z: 1 }, direction: { x: 0, z: 1 }, width: 0.85 },
      ],
    });
    const recycledGroup = effects.root.getObjectByName('projectile-99')!;
    expect(recycledGroup).toBe(firstMorrowGroup);
    expect((recycledGroup.getObjectByName('morrow-briar-trail') as THREE.Mesh).visible).toBe(false);
    effects.dispose();
  });

  it('activates and pools 3D Fresnel Hexagonal Arcane Ward Shield Domes and pine needle cutout shaders', () => {
    const parent = new THREE.Group();
    const wards = createArcaneShieldWards(parent);
    wards.sync([
      { id: 7, team: 0, alive: true, shield: 140, x: -4, z: 1 },
      { id: 8, team: 1, alive: true, shield: 0, x: 4, z: -1 },
    ]);
    expect(wards.activeCount()).toBe(1);
    const dome = wards.root.getObjectByName('shield-ward-7') as THREE.Mesh;
    expect(dome).toBeDefined();
    const mat = dome.material as THREE.MeshBasicMaterial;
    expect(mat.toneMapped).toBe(false);
    const mockShader = {
      uniforms: {} as Record<string, unknown>,
      vertexShader: '#include <common>\n#include <begin_vertex>\n',
      fragmentShader: '#include <common>\nvec4 diffuseColor = vec4( diffuse, opacity );\n',
    };
    mat.onBeforeCompile(mockShader as unknown as THREE.WebGLProgramParametersWithUniforms, {} as THREE.WebGLRenderer);
    expect(mockShader.fragmentShader).toContain('fwidth(hexDist)');

    wards.sync([{ id: 7, team: 0, alive: true, shield: 0, x: -4, z: 1 }]);
    expect(wards.activeCount()).toBe(0);
    wards.sync([{ id: 9, team: 1, alive: true, shield: 95, x: 2, z: 2 }]);
    expect(wards.root.getObjectByName('shield-ward-9')).toBe(dome);
    wards.dispose();

    const pineMat = new THREE.MeshStandardMaterial();
    expect(applyPineNeedleCutoutShader(pineMat)).toBe(true);
    expect(pineMat.alphaTest).toBeCloseTo(0.42, 3);
    expect(pineMat.side).toBe(THREE.DoubleSide);
    pineMat.dispose();
  });

  it('recycles dead minion SkinnedMesh actors in forestLane freeMinionPool without re-cloning and disposes cleanly', () => {
    const catalog = getContent(11);
    const deathClip = new THREE.AnimationClip('death', 0.2, [
      new THREE.NumberKeyframeTrack('.position[1]', [0, 0.2], [0, -0.05]),
    ]);
    const idleClip = new THREE.AnimationClip('idle', 0.2, [
      new THREE.NumberKeyframeTrack('.position[1]', [0, 0.2], [0, 0]),
    ]);
    const walkClip = new THREE.AnimationClip('walk', 0.2, [
      new THREE.NumberKeyframeTrack('.position[1]', [0, 0.2], [0, 0]),
    ]);
    const attackClip = new THREE.AnimationClip('attack', 0.2, [
      new THREE.NumberKeyframeTrack('.position[1]', [0, 0.2], [0, 0]),
    ]);

    const skeletonDisposals: Array<ReturnType<typeof vi.spyOn>> = [];
    const makeDummy = () => {
      const scene = new THREE.Group();
      const bone = new THREE.Bone();
      bone.name = 'Root';
      const skel = new THREE.Skeleton([bone]);
      const sm = new THREE.SkinnedMesh(new THREE.BoxGeometry(0.4, 1, 0.4), new THREE.MeshStandardMaterial());
      sm.add(bone);
      sm.bind(skel);
      scene.add(sm);
      return { scene, animations: [deathClip, idleClip, walkClip, attackClip] } as any;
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

    const field = createBattlefield(catalog, { models, dispose() {} }, 'forest-light-v1', undefined, undefined, true);
    const baseSnap: any = {
      contentVersion: 11,
      tick: 1,
      timeSeconds: 1 / 30,
      status: 'running',
      heroes: [],
      projectiles: [],
      zones: [],
      delayedAreas: [],
      events: [],
      entities: [
        {
          id: 501,
          kind: 'minion',
          minionKind: 'melee',
          team: 0,
          alive: true,
          hp: 300,
          maxHp: 300,
          position: { x: -10, z: 0 },
          radius: 0.55,
        },
      ],
    };

    field.sync(baseSnap);
    const firstRoot = field.root.getObjectByName('entity-501')!;
    firstRoot.traverse((obj) => {
      if ((obj as THREE.SkinnedMesh).isSkinnedMesh) {
        skeletonDisposals.push(vi.spyOn((obj as THREE.SkinnedMesh).skeleton, 'dispose'));
      }
    });

    // Kill minion 501 and let death tail complete -> goes into freeMinionPool without disposing skeleton
    field.sync({
      ...baseSnap,
      tick: 2,
      timeSeconds: 2 / 30,
      entities: [],
      events: [{ type: 'minionDied', tick: 2, ordinal: 0, entityId: 501, team: 0, position: { x: -10, z: 0 } }],
    });
    field.advance(0.45, 1);
    expect(field.poolStats().pooledMinions).toBe(1);
    expect(skeletonDisposals.every((s) => s.mock.calls.length === 0)).toBe(true);

    // Spawn next-wave melee-teal minion 602 -> reuses exact firstRoot in O(1)!
    field.sync({
      ...baseSnap,
      tick: 3,
      timeSeconds: 3 / 30,
      entities: [
        {
          id: 602,
          kind: 'minion',
          minionKind: 'melee',
          team: 0,
          alive: true,
          hp: 300,
          maxHp: 300,
          position: { x: -18, z: 1 },
          radius: 0.55,
        },
      ],
    });
    expect(field.poolStats().pooledMinions).toBe(0);
    expect(field.root.getObjectByName('entity-602')).toBe(firstRoot);

    field.dispose();
    expect(skeletonDisposals.every((s) => s.mock.calls.length === 1)).toBe(true);
  });
});
