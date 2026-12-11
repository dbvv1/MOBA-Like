import * as THREE from 'three';
import { GLTFLoader, type GLTF } from 'three/addons/loaders/GLTFLoader.js';
import { MeshoptDecoder } from 'three/addons/libs/meshopt_decoder.module.js';
import { applyEnvironmentIblToRoot, applyHeroRimLight } from './aaa-atmosphere.js';
import { createAaaSharedTextureManager } from './aaa-champions.js';
import { ensureUv1Attribute, ensureVertexTangents } from './nano-banana-pbr.js';

export type AaaMinionKey =
  | 'melee-teal'
  | 'melee-rust'
  | 'ranged-teal'
  | 'ranged-rust'
  | 'siege-teal'
  | 'siege-rust';

export interface AaaMinionsPack {
  readonly models: Readonly<Record<AaaMinionKey, GLTF>>;
  readonly dispose: () => void;
}

const MINION_URLS: Readonly<Record<AaaMinionKey, string>> = {
  'melee-teal': new URL('../../asset-pipeline/nano-banana/runtime/minions/melee-teal.glb', import.meta.url).href,
  'melee-rust': new URL('../../asset-pipeline/nano-banana/runtime/minions/melee-rust.glb', import.meta.url).href,
  'ranged-teal': new URL('../../asset-pipeline/nano-banana/runtime/minions/ranged-teal.glb', import.meta.url).href,
  'ranged-rust': new URL('../../asset-pipeline/nano-banana/runtime/minions/ranged-rust.glb', import.meta.url).href,
  'siege-teal': new URL('../../asset-pipeline/nano-banana/runtime/minions/siege-teal.glb', import.meta.url).href,
  'siege-rust': new URL('../../asset-pipeline/nano-banana/runtime/minions/siege-rust.glb', import.meta.url).href,
};

const MINION_KEYS: readonly AaaMinionKey[] = [
  'melee-teal',
  'melee-rust',
  'ranged-teal',
  'ranged-rust',
  'siege-teal',
  'siege-rust',
];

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

function prepareMinionModel(model: GLTF, team: 0 | 1, envTexture?: THREE.Texture): void {
  model.scene.traverse((node) => {
    const mesh = node as THREE.Mesh;
    if (!mesh.isMesh) return;
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    ensureUv1Attribute(mesh.geometry);
    ensureVertexTangents(mesh.geometry);
    const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
    for (const mat of mats) {
      if (mat instanceof THREE.MeshStandardMaterial) {
        // Stylized Arcane PBR: keep minion diffuse armor/cloth texture readable without overblown cyan glow
        mat.metalness = 0.16;
        mat.roughness = 0.78;
        mat.color.setRGB(1.04, 1.02, 0.98);
        mat.emissiveIntensity = 0.22;
        mat.aoMapIntensity = 0.62;
        mat.needsUpdate = true;
      }
    }
  });
  applyHeroRimLight(model.scene, team === 0 ? 0x72f0ff : 0xffa666, 0.34);
  if (envTexture) {
    applyEnvironmentIblToRoot(model.scene, envTexture, 0.85);
  }
}

/**
 * Loads the 4 single-primitive high-poly (~2,500 tris each) EXT_meshopt_compression
 * PBR skinned minion GLBs (`melee-{teal,rust}`, `ranged-{teal,rust}`), cutting 12 visible
 * minions from 60 Draw Calls down to 12 Draw Calls.
 */
export async function loadAaaMinions(
  signal?: AbortSignal,
  envTexture?: THREE.Texture,
): Promise<AaaMinionsPack | undefined> {
  if (signal?.aborted) return undefined;
  await MeshoptDecoder.ready;
  const loader = new GLTFLoader(createAaaSharedTextureManager());
  loader.setMeshoptDecoder(MeshoptDecoder);
  const loadedModels: GLTF[] = [];
  try {
    const entries = await Promise.all(
      MINION_KEYS.map(async (key) => {
        const model = await loader.loadAsync(MINION_URLS[key]);
        loadedModels.push(model);
        if (signal?.aborted) throw new DOMException('AAA minion load aborted', 'AbortError');
        prepareMinionModel(model, key.endsWith('-teal') ? 0 : 1, envTexture);
        return [key, model] as const;
      }),
    );
    if (signal?.aborted) throw new DOMException('AAA minion load aborted', 'AbortError');
    const models = Object.fromEntries(entries) as Record<AaaMinionKey, GLTF>;
    const resources = collectResources(loadedModels);
    let disposed = false;
    return {
      models,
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
