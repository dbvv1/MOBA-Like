import * as THREE from 'three';
import { GLTFLoader, type GLTF } from 'three/addons/loaders/GLTFLoader.js';
import { MeshoptDecoder } from 'three/addons/libs/meshopt_decoder.module.js';
import { applyEnvironmentIblToRoot, applyHeroRimLight } from './aaa-atmosphere.js';
import { ensureUv1Attribute, ensureVertexTangents } from './nano-banana-pbr.js';

export interface AaaChampionPair {
  readonly blue: GLTF;
  readonly amber: GLTF;
  readonly motionOptions?: {
    readonly recoilLayer?: 'override' | 'torso-additive';
    readonly firstDrawRelease?: number;
  };
}

export interface AaaChampionsPack {
  readonly byDefinition: Readonly<Record<'veyra' | 'morrow' | 'solen' | 'kael', AaaChampionPair>>;
  readonly totalTriangles: number;
  readonly dispose: () => void;
}

const SHARED_TEXTURE_GLOB = import.meta.glob(
  '../../asset-pipeline/nano-banana/runtime/shared_textures/*.png',
  { query: '?url', import: 'default', eager: true },
) as Record<string, string>;

const SHARED_TEXTURE_BY_NAME = new Map<string, string>(
  Object.entries(SHARED_TEXTURE_GLOB).map(([relPath, assetUrl]) => [
    relPath.slice(relPath.lastIndexOf('/') + 1),
    assetUrl,
  ]),
);

export function createAaaSharedTextureManager(): THREE.LoadingManager {
  const manager = new THREE.LoadingManager();
  manager.setURLModifier((url) => {
    const clean = url.split('?')[0]!.split('#')[0]!;
    const base = clean.slice(clean.lastIndexOf('/') + 1);
    return SHARED_TEXTURE_BY_NAME.get(base) ?? url;
  });
  return manager;
}

const CHAMPION_URLS = {
  veyra: {
    blue: new URL('../../asset-pipeline/nano-banana/runtime/champions/veyra-teal.glb', import.meta.url).href,
    amber: new URL('../../asset-pipeline/nano-banana/runtime/champions/veyra-rust.glb', import.meta.url).href,
  },
  morrow: {
    blue: new URL('../../asset-pipeline/nano-banana/runtime/champions/morrow-teal.glb', import.meta.url).href,
    amber: new URL('../../asset-pipeline/nano-banana/runtime/champions/morrow-rust.glb', import.meta.url).href,
  },
  solen: {
    blue: new URL('../../asset-pipeline/nano-banana/runtime/champions/solen-teal.glb', import.meta.url).href,
    amber: new URL('../../asset-pipeline/nano-banana/runtime/champions/solen-rust.glb', import.meta.url).href,
  },
  kael: {
    blue: new URL('../../asset-pipeline/nano-banana/runtime/champions/kael-teal.glb', import.meta.url).href,
    amber: new URL('../../asset-pipeline/nano-banana/runtime/champions/kael-rust.glb', import.meta.url).href,
  },
} as const;

type HeroKey = keyof typeof CHAMPION_URLS;
const HERO_KEYS: readonly HeroKey[] = ['veyra', 'morrow', 'solen', 'kael'];

function collectResources(models: readonly GLTF[]): Set<{ dispose(): void }> {
  const resources = new Set<{ dispose(): void }>();
  for (const model of models) {
    model.scene.traverse((node) => {
      const mesh = node as THREE.Mesh;
      if (!mesh.isMesh) return;
      resources.add(mesh.geometry);
      if ((mesh as THREE.SkinnedMesh).isSkinnedMesh) {
        resources.add((mesh as THREE.SkinnedMesh).skeleton);
      }
      const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
      for (const mat of mats) {
        if (!mat) continue;
        resources.add(mat);
        for (const value of Object.values(mat)) {
          if (value instanceof THREE.Texture) resources.add(value);
        }
      }
    });
  }
  return resources;
}

function prepareChampionModel(model: GLTF, team: 0 | 1, envTexture?: THREE.Texture): number {
  let tris = 0;
  model.scene.traverse((node) => {
    const mesh = node as THREE.Mesh;
    if (!mesh.isMesh) return;
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    ensureUv1Attribute(mesh.geometry);
    ensureVertexTangents(mesh.geometry);
    const idx = mesh.geometry.index;
    const pos = mesh.geometry.getAttribute('position');
    tris += idx ? Math.floor(idx.count / 3) : pos ? Math.floor(pos.count / 3) : 0;
    const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
    for (const mat of mats) {
      if (mat instanceof THREE.MeshStandardMaterial) {
        // Stylized Arcane PBR: clamp metalness so diffuse hand-painted armor albedo never blacks out via (1 - metalness)
        mat.metalness = 0.14;
        mat.roughness = 0.72;
        mat.color.setRGB(1.38, 1.34, 1.28);
        mat.emissiveIntensity = 0.46;
        mat.aoMapIntensity = 0.55;
        mat.needsUpdate = true;
      }
    }
  });
  applyHeroRimLight(model.scene, team === 0 ? 0x7efaff : 0xffb366, 1.18);
  if (envTexture) {
    applyEnvironmentIblToRoot(model.scene, envTexture, 1.15);
  }
  return tris;
}

/**
 * Loads the 4 distinct high-poly (~5,000 tris each) 16-bit KHR_mesh_quantization
 * skinned champion GLBs (`veyra`, `morrow`, `solen`, `kael`) with Nano Banana PBR
 * trim atlases. Falls back gracefully to undefined if cancelled or unavailable.
 */
export async function loadAaaChampions(
  signal?: AbortSignal,
  envTexture?: THREE.Texture,
): Promise<AaaChampionsPack | undefined> {
  if (signal?.aborted) return undefined;
  await MeshoptDecoder.ready;
  const loader = new GLTFLoader(createAaaSharedTextureManager());
  loader.setMeshoptDecoder(MeshoptDecoder);
  const loadedModels: GLTF[] = [];
  try {
    const entries = await Promise.all(
      HERO_KEYS.map(async (heroKey) => {
        const [blue, amber] = await Promise.all([
          loader.loadAsync(CHAMPION_URLS[heroKey].blue),
          loader.loadAsync(CHAMPION_URLS[heroKey].amber),
        ]);
        loadedModels.push(blue, amber);
        if (signal?.aborted) throw new DOMException('AAA champion load aborted', 'AbortError');
        const blueTris = prepareChampionModel(blue, 0, envTexture);
        prepareChampionModel(amber, 1, envTexture);
        const pair: AaaChampionPair =
          heroKey === 'veyra'
            ? { blue, amber, motionOptions: { recoilLayer: 'torso-additive', firstDrawRelease: 0.1 } }
            : { blue, amber, motionOptions: { recoilLayer: 'torso-additive' } };
        return [heroKey, pair, blueTris] as const;
      }),
    );

    if (signal?.aborted) throw new DOMException('AAA champion load aborted', 'AbortError');

    const byDefinition = Object.fromEntries(entries.map(([k, pair]) => [k, pair])) as Record<HeroKey, AaaChampionPair>;
    const totalTriangles = entries.reduce((acc, [, , tris]) => acc + tris, 0);
    const resources = collectResources(loadedModels);
    let disposed = false;

    return {
      byDefinition,
      totalTriangles,
      dispose() {
        if (disposed) return;
        disposed = true;
        for (const res of resources) res.dispose();
        resources.clear();
      },
    };
  } catch (err) {
    for (const res of collectResources(loadedModels)) res.dispose();
    if (signal?.aborted) throw err;
    return undefined;
  }
}
