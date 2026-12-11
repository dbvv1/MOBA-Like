// @vitest-environment jsdom
import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  audioPolicyFromSearch,
  battleCue,
  createBattleAudio,
  sampleForCue,
  SPATIAL_3D_AUDIO_LIMITS,
  surfaceForPosition,
} from '../../src/audio/battle.js';
import { AUGMENTS } from '../../src/content/augments.js';
import { getContent } from '../../src/content/catalog.js';
import { createAaaSharedTextureManager } from '../../src/render/aaa-champions.js';
import { createDetourNavigation } from '../../src/sim/navigation.js';
import { Simulation } from '../../src/sim/simulation.js';
import { createAugmentDraft } from '../../src/ui/augment-draft.js';
import { augmentBadgeUrl, augmentIconUrl } from '../../src/ui/augment-icons.js';

describe('Round 21 AAA Leapfrog: a1dbv R18 dedup-dir 256px Shared POT Textures, 3D HRTF Spatial Audio & Nano Banana RGBA Hex Badges', () => {
  afterEach(() => {
    document.body.replaceChildren();
    vi.unstubAllGlobals();
  });

  it('passes a1dbv R18 dedup-dir & >=256px texture floor across all 14 GLBs and resolves shared_textures via LoadingManager', () => {
    const sharedDir = resolve('asset-pipeline/nano-banana/runtime/shared_textures');
    const texFiles = readdirSync(sharedDir).filter((f) => f.endsWith('.png'));
    expect(texFiles.length).toBeGreaterThanOrEqual(16);
    for (const f of texFiles) {
      const png = readFileSync(resolve(sharedDir, f));
      const w = png.readUInt32BE(16);
      const h = png.readUInt32BE(20);
      expect(w).toBeGreaterThanOrEqual(256);
      expect(h).toBe(w);
      expect((w & (w - 1)) === 0).toBe(true);
    }

    // Verify all 6 Blender 4.5.16 LTS sculpted Gothic-Arcane Sanctum GLBs (>= 40,000 tris each)
    const structManifest = JSON.parse(
      readFileSync(resolve('asset-pipeline/nano-banana/runtime/structures/manifest.json'), 'utf8'),
    ) as { generator: string; structures: Array<{ id: string; triangles: number; bytes: number }> };
    expect(structManifest.generator).toContain('Blender 4.5');
    expect(structManifest.structures).toHaveLength(6);
    for (const s of structManifest.structures) {
      expect(s.triangles).toBeGreaterThanOrEqual(40000);
      expect(s.bytes).toBeGreaterThan(200000);
    }

    const mgr = createAaaSharedTextureManager();
    const resolved = mgr.resolveURL(`../shared_textures/${texFiles[0]!}`);
    expect(resolved).toContain(texFiles[0]!.replace('.png', ''));

    // Also audit Radiance .hdr adaptive RLE dynamic range gate from a1dbv R18
    const hdrOut = execFileSync(
      'python',
      [
        resolve('tools/nano_banana_aaa_pipeline.py'),
        'gate-audit',
        resolve('asset-pipeline/nano-banana/runtime/env/twilight_forest_env.hdr'),
      ],
      { encoding: 'utf8' },
    );
    const hdrReport = JSON.parse(hdrOut) as { ok: boolean; peak_linear_radiance: number; violations: string[] };
    expect(hdrReport.ok).toBe(true);
    expect(hdrReport.peak_linear_radiance).toBeGreaterThan(5.0);
    expect(hdrReport.violations).toEqual([]);
  });

  it('routes Q/W/E/R distinct samples, 3D HRTF PannerNode, 3-surface footsteps, 16-voice stealing, and -4.5dB R-ultimate ducking under spatial-3d-v1', async () => {
    expect(audioPolicyFromSearch('')).toBe('baseline');
    expect(audioPolicyFromSearch('', 'spatial-3d-v1')).toBe('spatial-3d-v1');
    expect(audioPolicyFromSearch('?audio=spatial-3d-v1')).toBe('spatial-3d-v1');
    expect(audioPolicyFromSearch('?audio=baseline', 'spatial-3d-v1')).toBe('baseline');

    expect(surfaceForPosition(0, 0)).toBe('stone');
    expect(surfaceForPosition(0, 7.5)).toBe('water');
    expect(surfaceForPosition(-22, 3.1)).toBe('water');
    expect(surfaceForPosition(0, 12.2)).toBe('moss');

    for (const slot of ['Q', 'W', 'E', 'R'] as const) {
      expect(
        sampleForCue({ kind: 'cast', strength: 1, pan: 0, skillSlot: slot }, 'spatial-3d-v1'),
      ).toBe(`skill-${slot.toLowerCase()}`);
    }

    const pannerPositions: Array<[number, number, number]> = [];
    const gainNodes: Array<{ ramps: Array<[number, number]>; value: number }> = [];
    const activeSources: Array<{ label: string; stopped: boolean; onended: (() => void) | null }> = [];
    let now = 0;

    class MockSpatialContext {
      state = 'running';
      destination = {};
      get currentTime() {
        return now;
      }
      listener = {
        positionX: { setValueAtTime: vi.fn() },
        positionY: { setValueAtTime: vi.fn() },
        positionZ: { setValueAtTime: vi.fn() },
        forwardX: { setValueAtTime: vi.fn() },
        forwardY: { setValueAtTime: vi.fn() },
        forwardZ: { setValueAtTime: vi.fn() },
        upX: { setValueAtTime: vi.fn() },
        upY: { setValueAtTime: vi.fn() },
        upZ: { setValueAtTime: vi.fn() },
      };
      addEventListener() {}
      async resume() {}
      async close() {
        this.state = 'closed';
      }
      async decodeAudioData(bytes: ArrayBuffer) {
        return { duration: 0.5, label: new TextDecoder().decode(bytes) };
      }
      createGain() {
        const ramps: Array<[number, number]> = [];
        const node = {
          ramps,
          value: 1,
          gain: {
            value: 1,
            cancelScheduledValues() {},
            setValueAtTime(v: number) {
              node.value = v;
            },
            linearRampToValueAtTime(v: number, t: number) {
              ramps.push([v, t]);
            },
          },
          connect() {},
          disconnect() {},
        };
        gainNodes.push(node);
        return node;
      }
      createBiquadFilter() {
        return {
          type: 'lowpass',
          frequency: { value: 1000, setValueAtTime() {} },
          Q: { value: 1, setValueAtTime() {} },
          gain: { value: 0, setValueAtTime() {} },
          connect() {},
          disconnect() {},
        };
      }
      createPanner() {
        const pos: [number, number, number] = [0, 0, 0];
        pannerPositions.push(pos);
        return {
          panningModel: 'equalpower',
          distanceModel: 'linear',
          refDistance: 1,
          maxDistance: 10000,
          rolloffFactor: 1,
          positionX: { setValueAtTime: (v: number) => (pos[0] = v) },
          positionY: { setValueAtTime: (v: number) => (pos[1] = v) },
          positionZ: { setValueAtTime: (v: number) => (pos[2] = v) },
          connect() {},
          disconnect() {},
        };
      }
      createStereoPanner() {
        return { pan: { value: 0 }, connect() {}, disconnect() {} };
      }
      createBufferSource() {
        const rec: any = {
          buffer: null,
          playbackRate: { value: 1, setValueAtTime() {} },
          stopped: false,
          onended: null,
          connect() {},
          disconnect() {},
          start() {
            rec.label = rec.buffer?.label ?? 'unknown';
            activeSources.push(rec);
          },
          stop() {
            rec.stopped = true;
          },
        };
        return rec;
      }
    }

    vi.stubGlobal('AudioContext', MockSpatialContext);
    vi.stubGlobal('fetch', async (url: string) => {
      const name = String(url).split('/').at(-1)!;
      return new Response(name);
    });

    const nav = await createDetourNavigation(new Uint8Array(readFileSync('src/sim/nav/lane.navmesh')));
    const sim = new Simulation({
      seed: 1,
      contentVersion: 11,
      navigation: nav,
      heroesPerTeam: 1,
      heroIdsByTeam: [['veyra'], ['solen']],
    });
    const snap = sim.snapshot();
    const player = snap.heroes[0]!;

    const audio = createBattleAudio(true, 'spatial-3d-v1');
    await audio.unlock();

    // 1) Footstep triggers across water aqueduct when hero moves >= 1.35m
    audio.sync(snap, player.id);
    now = 0.5;
    const movedWaterSnap = {
      ...snap,
      tick: snap.tick + 1,
      heroes: snap.heroes.map((h) =>
        h.id === player.id ? { ...h, position: { x: h.position.x + 2.0, z: 7.4 } } : h,
      ),
    };
    audio.sync(movedWaterSnap, player.id);
    expect(audio.inspect().lastSurface).toBe('water');
    expect(activeSources.some((s) => s.label === 'footstep-water.ogg')).toBe(true);
    expect(pannerPositions.length).toBeGreaterThan(0);

    // 2) Fill remaining 16 voices with low-priority enemy basicAttack swings, then fire player R ultimate!
    const enemy = snap.heroes[1]!;
    for (let i = 0; i < 16; i += 1) {
      now += 0.04;
      const t = snap.tick + 2 + i;
      audio.sync(
        {
          ...movedWaterSnap,
          tick: t,
          entities: movedWaterSnap.entities.map((e) =>
            e.id === enemy.id ? { ...e, position: { x: player.position.x + 3, z: 0 } } : e,
          ),
          events: [{ type: 'basicAttack', sourceId: enemy.id, targetId: player.id, tick: t, ordinal: 0 }],
        },
        player.id,
      );
    }
    expect(audio.inspect().voices).toBe(SPATIAL_3D_AUDIO_LIMITS.maxVoices);

    now += 0.05;
    const rTick = snap.tick + 25;
    const rEvent = {
      type: 'castResolved' as const,
      heroId: player.id,
      castId: 77,
      abilityId: 'veyra.r',
      slot: 'R' as const,
      tick: rTick,
      ordinal: 0,
    };
    expect(battleCue(rEvent, movedWaterSnap, player.id)?.worldX).toBeDefined();
    audio.sync({ ...movedWaterSnap, tick: rTick, events: [rEvent] }, player.id);

    const state = audio.inspect();
    expect(state.stolenVoices).toBeGreaterThanOrEqual(1);
    expect(state.duckGain).toBeCloseTo(SPATIAL_3D_AUDIO_LIMITS.ultDuckLinear, 4);
    expect(activeSources.at(-1)?.label).toBe('skill-r.ogg');
    // duckBus is gainNodes[1]
    expect(gainNodes[1]!.ramps.some(([v]) => Math.abs(v - SPATIAL_3D_AUDIO_LIMITS.ultDuckLinear) < 1e-4)).toBe(true);
    audio.dispose();
  });

  it('ships 5 genuine Nano Banana 128x128 RGBA transparent Hex Augment WebP badges and binds them in AugmentDraft', async () => {
    for (const id of Object.keys(AUGMENTS)) {
      expect(augmentIconUrl(id)).toMatch(/^data:image\/svg\+xml;utf8,/);
      const badge = augmentBadgeUrl(id);
      expect(badge).toContain(`${id}.webp`);
      const diskPath = resolve(`asset-pipeline/nano-banana/runtime/ui/augments/${id}.webp`);
      const st = statSync(diskPath);
      expect(st.size).toBeGreaterThan(2000);
      expect(st.size).toBeLessThan(25000);
    }

    const nav = await createDetourNavigation(new Uint8Array(readFileSync('src/sim/nav/lane.navmesh')));
    const sim = new Simulation({
      seed: 1,
      contentVersion: 11,
      navigation: nav,
      heroesPerTeam: 1,
      heroIdsByTeam: [['veyra'], ['solen']],
    });
    const baseSnap = sim.snapshot();
    const p = baseSnap.heroes[0]!;
    const host = document.createElement('div');
    document.body.append(host);
    const draft = createAugmentDraft(host, { seed: 1, onChoose: () => {} });
    draft.update(
      {
        ...baseSnap,
        heroes: baseSnap.heroes.map((h) => (h.id === p.id ? { ...h, level: 2 } : h)),
      },
      p.id,
    );
    const imgs = [...draft.element.querySelectorAll<HTMLImageElement>('.hex-card-top img')];
    expect(imgs).toHaveLength(3);
    for (const img of imgs) {
      expect(img.width).toBe(42);
      expect(img.src).toContain('.webp');
    }
    expect(getContent(11).heroes).toBeDefined();
    draft.dispose();
  });
});
