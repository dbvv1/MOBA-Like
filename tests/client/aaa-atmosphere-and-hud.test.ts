// @vitest-environment jsdom
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import * as THREE from 'three';
import { describe, expect, it } from 'vitest';
import { getContent } from '../../src/content/catalog.js';
import {
  applyArcaneTerrainSplat,
  applyHeroRimLight,
  buildToroidalPbrBuffers,
} from '../../src/render/aaa-atmosphere.js';
import { decodeCc0NatureBinary } from '../../src/render/cc0-nature-meshes.js';
import { createForest } from '../../src/render/forest.js';
import {
  ARCANE_WORLD_SUN_DIRECTION,
  bindNanoBananaTerrainSplat,
  type NanoBananaEnvironmentPack,
} from '../../src/render/nano-banana-pbr.js';
import { WALKABLE_HALF_DEPTH } from '../../src/render/quiet-family.js';
import { createTowerRuins } from '../../src/render/ruin-towers.js';
import { createTerrainComposition } from '../../src/render/terrain-composition.js';
import type { BattleAssets } from '../../src/render/battle-assets.js';
import { createHeroSelection } from '../../src/ui/hero-selection.js';
import { createHud } from '../../src/ui/hud.js';
import { Simulation } from '../../src/sim/simulation.js';
import { createDetourNavigation } from '../../src/sim/navigation.js';

describe('AAA Rebuild Phase 1 — Stylized Arcane Target Look, Nano Banana VP8L PBR, CC0 Forest & Zero-<select> HUD', () => {
  it('generates neutral OpenGL +Y normals and calibrated roughness for flat albedo', () => {
    const w = 8;
    const h = 8;
    const rgba = new Uint8Array(w * h * 4);
    for (let i = 0; i < w * h; i++) {
      rgba[i * 4] = 128;
      rgba[i * 4 + 1] = 128;
      rgba[i * 4 + 2] = 128;
      rgba[i * 4 + 3] = 255;
    }
    const { normalBytes, roughnessBytes } = buildToroidalPbrBuffers(rgba, w, h, {
      normalStrength: 1.5,
      minRough: 0.76,
      maxRough: 0.95,
    });
    for (let i = 0; i < w * h; i++) {
      expect(normalBytes[i * 4]).toBe(128);
      expect(normalBytes[i * 4 + 1]).toBe(128);
      expect(normalBytes[i * 4 + 2]).toBe(255);
      expect(normalBytes[i * 4 + 3]).toBe(255);
      const r = roughnessBytes[i * 4]! / 255;
      expect(r).toBeGreaterThanOrEqual(0.75);
      expect(r).toBeLessThanOrEqual(0.96);
    }
  });

  it('patches hero MeshStandardMaterial with Fresnel Rim Light and unique cache key idempotently', () => {
    const group = new THREE.Group();
    const mat = new THREE.MeshStandardMaterial({ color: 0x4488aa });
    const mesh = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), mat);
    group.add(mesh);
    applyHeroRimLight(group, 0x7ceeff, 0.4);
    const key1 = mat.customProgramCacheKey();
    expect(key1).toContain('hero-rim');
    const shader = {
      uniforms: {} as Record<string, unknown>,
      fragmentShader: '#include <common>\n#include <dithering_fragment>\n',
    };
    mat.onBeforeCompile(shader as unknown as THREE.WebGLProgramParametersWithUniforms, {} as THREE.WebGLRenderer);
    expect(shader.fragmentShader).toContain('heroRimFresnel');
    expect(shader.uniforms['uHeroRimStrength']).toEqual({ value: 0.4 });
    applyHeroRimLight(group, 0x7ceeff, 0.4);
    expect(mat.customProgramCacheKey()).toBe(key1);
    mesh.geometry.dispose();
    mat.dispose();
  });

  it.each(['index.html', 'candidate.html'])(
    '%s completely eliminates native <select>, <input>, and <textarea> controls (AT-05)',
    (file) => {
      const html = readFileSync(resolve(process.cwd(), file), 'utf8');
      expect(html).not.toMatch(/<select\b/i);
      expect(html).not.toMatch(/<input\b/i);
      expect(html).not.toMatch(/<textarea\b/i);
      const drawerMatch = html.match(/<details\b[^>]*id="match-setup-drawer"[^>]*>([\s\S]*?)<\/details>/);
      expect(drawerMatch).not.toBeNull();
      const drawerInner = drawerMatch![1]!;
      expect(drawerInner).toContain('id="hero-select"');
      expect(drawerInner).toContain('id="opponent-select"');
      expect(drawerInner).toContain('id="mode-select"');
      expect(drawerInner).toContain('id="hero-choice-details"');
      expect(html).toContain('.match-setup-drawer:not([open]) .match-setup-body{display:none}');
      expect(html).toContain('.scoreboard-pill{position:fixed;top:12px;right:218px;');
      const panelCss = readFileSync(resolve(process.cwd(), 'src/save/panel.css'), 'utf8');
      expect(panelCss).toContain('.runtime-status{position:absolute;z-index:12;right:18px;left:auto;');
    },
  );

  it('renders Arcane Warband hero portrait cards, mode pills, painted 64x64 skill icons, and zero-<input> HUD switch', async () => {
    const catalog = getContent(11);
    const heroHost = document.createElement('div');
    const oppHost = document.createElement('div');
    const modeHost = document.createElement('div');
    const details = document.createElement('div');
    const selection = createHeroSelection(heroHost, details, catalog, (s) => s, oppHost, modeHost);

    const heroCards = [...heroHost.querySelectorAll<HTMLButtonElement>('[data-choice-value]')];
    expect(heroCards.map((b) => b.dataset['choiceValue'])).toEqual(['veyra', 'morrow', 'solen', 'kael']);
    expect(heroCards.every((b) => b.querySelector('img') !== null)).toBe(true);

    heroCards.find((b) => b.dataset['choiceValue'] === 'kael')!.click();
    modeHost.querySelector<HTMLButtonElement>('[data-choice-value="5"]')!.click();
    expect(heroHost.dataset['value']).toBe('kael');
    expect(selection.read()[0]).toHaveLength(5);
    expect(details.textContent).toContain('5v5');

    const nav = await createDetourNavigation(new Uint8Array(readFileSync(resolve('src/sim/nav/lane.navmesh'))));
    try {
      const sim = new Simulation({ seed: 1, contentVersion: 11, navigation: nav });
      const hudRoot = document.createElement('section');
      let lockedVal = true;
      const hud = createHud(
        hudRoot,
        catalog,
        () => {},
        () => {},
        (v) => {
          lockedVal = v;
        },
        undefined,
        undefined,
        { paintedIcons: true },
      );
      const snap = sim.snapshot();
      hud.update(snap, snap.heroes[0]!.id);
      expect(hudRoot.innerHTML).not.toMatch(/<(select|input|textarea)\b/i);
      const portrait = hudRoot.querySelector<HTMLImageElement>('[data-hero-portrait]');
      expect(portrait).not.toBeNull();
      expect(portrait!.src).toContain('veyra.webp');
      const skillImgs = [...hudRoot.querySelectorAll<HTMLImageElement>('[data-skills] button img')];
      expect(skillImgs).toHaveLength(4);
      expect(skillImgs.map((img) => img.src).every((src) => src.endsWith('.webp'))).toBe(true);

      const lockSwitch = hudRoot.querySelector<HTMLButtonElement>('[data-lock]')!;
      expect(lockSwitch.getAttribute('aria-checked')).toBe('true');
      lockSwitch.click();
      expect(lockedVal).toBe(false);
      expect(lockSwitch.getAttribute('aria-checked')).toBe('false');
      hud.dispose();
    } finally {
      nav.destroy();
    }
  });

  it('decodes Poly Haven CC0-1.0 binary meshes and builds ForestBelt & Terrain without primitive Icosahedron/Dodecahedron geometries (AT-01/AT-02)', () => {
    const binBytes = readFileSync(resolve('asset-pipeline/cc0-nature/cc0-nature.bin'));
    const set = decodeCc0NatureBinary(binBytes);
    expect(set.source).toBe('polyhaven-cc0-aaam');
    for (const geom of [set.pineTree, set.shrubA, set.shrubB, set.rockA, set.rockB]) {
      expect(geom.type).toBe('BufferGeometry');
      expect(geom.getAttribute('position').count).toBeGreaterThan(120);
      expect(geom.getAttribute('uv1')).toBeDefined();
    }

    const forest = createForest('forest-light-v1', { models: {} } as unknown as BattleAssets, WALKABLE_HALF_DEPTH);
    let instancedCount = 0;
    forest.root.traverse((obj) => {
      if (obj instanceof THREE.InstancedMesh) {
        instancedCount++;
        expect(obj.geometry.type).toBe('BufferGeometry');
        expect(obj.geometry.getAttribute('uv1')).toBeDefined();
      }
    });
    expect(instancedCount).toBeGreaterThanOrEqual(3);
    forest.dispose();

    const terrain = createTerrainComposition(
      { road: new THREE.Texture(), forest: new THREE.Texture() },
      'forest-light-v1',
      undefined,
      true,
    );
    terrain.root.traverse((obj) => {
      if ((obj as THREE.Mesh).isMesh) {
        const mesh = obj as THREE.Mesh;
        expect(mesh.geometry.type).toBe('BufferGeometry');
        expect(mesh.geometry.getAttribute('uv1')).toBeDefined();
      }
    });
    terrain.dispose();
  });

  it('verifies Nano Banana lossless VP8L PBR maps, Radiance .hdr sun lock, and 4-layer splatmap shader (AT-03/AT-04)', () => {
    const manifest = JSON.parse(readFileSync(resolve('asset-pipeline/nano-banana/manifest.json'), 'utf8'));
    const hdrInfo = manifest.environment.hdri;
    const hdrBytes = readFileSync(resolve('asset-pipeline/nano-banana', hdrInfo.path));
    expect(hdrBytes.subarray(0, 11).toString('ascii')).toBe('#?RADIANCE\n');
    expect(createHash('sha256').update(hdrBytes).digest('hex')).toBe(hdrInfo.sha256);
    expect(hdrInfo.peak_linear_radiance).toBeGreaterThanOrEqual(8.0);
    expect(hdrInfo.lower_hemisphere_p10).toBeLessThanOrEqual(0.05);

    const recSun = hdrInfo.recommended_sun_direction as [number, number, number];
    const cosSun =
      recSun[0] * ARCANE_WORLD_SUN_DIRECTION[0] +
      recSun[1] * ARCANE_WORLD_SUN_DIRECTION[1] +
      recSun[2] * ARCANE_WORLD_SUN_DIRECTION[2];
    expect(cosSun).toBeGreaterThanOrEqual(0.99);

    for (const [matName, entry] of Object.entries<any>(manifest.pbrMaterials)) {
      expect(entry.webp_bad_unit_normal_ratio).toBeLessThanOrEqual(0.02);
      for (const slot of ['normal', 'orm'] as const) {
        const fileBytes = readFileSync(resolve('asset-pipeline/nano-banana', entry.files[slot].path));
        expect(fileBytes.subarray(12, 16).toString('ascii'), `${matName} ${slot} must be lossless VP8L`).toBe('VP8L');
      }
    }

    const dummyTriplet = {
      baseColor: new THREE.Texture(),
      normal: new THREE.Texture(),
      orm: new THREE.Texture(),
    };
    const dummyPack: NanoBananaEnvironmentPack = {
      stoneSlabs: dummyTriplet,
      emeraldMoss: dummyTriplet,
      crackedBasalt: dummyTriplet,
      arcaneWater: dummyTriplet,
      pineCanopy: dummyTriplet,
      pmremTexture: null,
      skyTexture: null,
      sunDirection: ARCANE_WORLD_SUN_DIRECTION,
      sunOffset: [-18, 28, 11.5],
      dispose: () => {},
    };
    expect(Object.keys(manifest.pbrMaterials)).toContain('pine_canopy');
    const mat = new THREE.MeshStandardMaterial({ color: 0xffffff });
    bindNanoBananaTerrainSplat(mat, dummyPack, 'road');
    expect(mat.customProgramCacheKey()).toContain('nb-splat-v3-road');
    const shader = {
      uniforms: {} as Record<string, unknown>,
      vertexShader: '#include <common>\n#include <worldpos_vertex>\n',
      fragmentShader:
        '#include <common>\n#include <map_fragment>\n#include <roughnessmap_fragment>\n#include <aomap_fragment>\n#include <normal_fragment_maps>\n#include <emissivemap_fragment>\n',
    };
    mat.onBeforeCompile(shader as unknown as THREE.WebGLProgramParametersWithUniforms, {} as THREE.WebGLRenderer);
    expect(shader.fragmentShader).toContain('uNbMossBase');
    expect(shader.fragmentShader).toContain('nbBlendedOrm');
    mat.dispose();

    const fallbackMat = new THREE.MeshStandardMaterial({ color: 0xffffff });
    expect(applyArcaneTerrainSplat(fallbackMat, 'road')).toBe(true);
    fallbackMat.dispose();

    const ruins = createTowerRuins('forest-light-v1', dummyPack);
    const host = new THREE.Group();
    const attached = ruins.attach(host, 0);
    const halo = attached.getObjectByName('tower-arcane-halo') as THREE.Mesh | undefined;
    const veins = attached.getObjectByName('tower-rune-veins') as THREE.Mesh | undefined;
    const crystalGlow = attached.getObjectByName('tower-crystal-light') as THREE.PointLight | undefined;
    expect(halo).toBeDefined();
    expect(veins).toBeDefined();
    expect(crystalGlow?.isPointLight).toBe(true);
    expect(halo!.position.y).toBeCloseTo(6.72 * 1.12, 2);
    ruins.dispose();
  });
});
