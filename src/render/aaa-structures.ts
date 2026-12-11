import * as THREE from 'three';
import { GLTFLoader, type GLTF } from 'three/addons/loaders/GLTFLoader.js';
import { MeshoptDecoder } from 'three/addons/libs/meshopt_decoder.module.js';
import { applyEnvironmentIblToRoot } from './aaa-atmosphere.js';
import { createAaaSharedTextureManager } from './aaa-champions.js';
import { ensureUv1Attribute, ensureVertexTangents } from './nano-banana-pbr.js';
import { CRYSTAL_BLOOM_LAYER } from './selective-bloom.js';

export type AaaStructureKey =
  | 'tower-teal'
  | 'tower-rust'
  | 'barracks-teal'
  | 'barracks-rust'
  | 'base-teal'
  | 'base-rust';

export interface AaaStructuresPack {
  readonly models: Readonly<Record<AaaStructureKey, GLTF>>;
  readonly totalTriangles: number;
  readonly dispose: () => void;
}

const STRUCTURE_URLS: Readonly<Record<AaaStructureKey, string>> = {
  'tower-teal': new URL('../../asset-pipeline/nano-banana/runtime/structures/tower-teal.glb', import.meta.url).href,
  'tower-rust': new URL('../../asset-pipeline/nano-banana/runtime/structures/tower-rust.glb', import.meta.url).href,
  'barracks-teal': new URL('../../asset-pipeline/nano-banana/runtime/structures/barracks-teal.glb', import.meta.url).href,
  'barracks-rust': new URL('../../asset-pipeline/nano-banana/runtime/structures/barracks-rust.glb', import.meta.url).href,
  'base-teal': new URL('../../asset-pipeline/nano-banana/runtime/structures/base-teal.glb', import.meta.url).href,
  'base-rust': new URL('../../asset-pipeline/nano-banana/runtime/structures/base-rust.glb', import.meta.url).href,
};

const STRUCTURE_KEYS: readonly AaaStructureKey[] = [
  'tower-teal',
  'tower-rust',
  'barracks-teal',
  'barracks-rust',
  'base-teal',
  'base-rust',
];

function collectResources(models: readonly GLTF[]): Set<{ dispose(): void }> {
  const resources = new Set<{ dispose(): void }>();
  for (const model of models) {
    model.scene.traverse((node) => {
      const mesh = node as THREE.Mesh;
      if (!mesh.isMesh) return;
      resources.add(mesh.geometry);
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

function prepareStructureModel(model: GLTF, team: 0 | 1, envTexture?: THREE.Texture): number {
  let tris = 0;
  model.scene.userData['aaaBlenderStructure'] = true;

  let crystalMesh: THREE.Mesh | null = null;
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

    if (node.name.includes('CrystalCore')) {
      crystalMesh = mesh;
      node.userData['baseCrystalY'] = node.position.y;
    }

    const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
    for (const mat of mats) {
      if (mat instanceof THREE.MeshStandardMaterial) {
        mat.emissive.set(0xffffff);
        mat.emissiveIntensity = node.name.includes('CrystalCore') ? 1.15 : 0.92;
        mat.aoMap = mat.roughnessMap ?? mat.aoMap;
        mat.aoMapIntensity = 0.82;
        mat.normalScale.set(1.25, 1.25);
        mat.needsUpdate = true;
      }
    }
  });

  // Add a slender inner selective-bloom energy core inside CrystalCore (zero outer wireframe rings!)
  if (crystalMesh) {
    const cMesh = crystalMesh as THREE.Mesh;
    const auraMat = new THREE.MeshBasicMaterial({
      color: team === 0 ? 0x62f4ff : 0xff8a3d,
      toneMapped: false,
    });
    const innerCore = new THREE.Mesh(cMesh.geometry, auraMat);
    innerCore.name = 'CrystalBloomCore';
    innerCore.scale.set(0.58, 0.72, 0.58);
    innerCore.layers.set(CRYSTAL_BLOOM_LAYER);
    innerCore.castShadow = false;
    innerCore.receiveShadow = false;
    innerCore.raycast = () => {};
    cMesh.add(innerCore);
  }

  if (envTexture) {
    applyEnvironmentIblToRoot(model.scene, envTexture, 0.92);
  }
  return tris;
}

/**
 * Loads the 6 Blender 4.5.16 LTS sculpted, beveled & displaced Gothic-Arcane Rune Sanctum GLBs
 * (`tower`, `barracks`, `base` x `teal`/`rust`) with 1024x1024 PBR stone/gold/crystal trim maps.
 */
export async function loadAaaStructures(
  signal?: AbortSignal,
  envTexture?: THREE.Texture,
): Promise<AaaStructuresPack | undefined> {
  if (signal?.aborted) return undefined;
  await MeshoptDecoder.ready;
  const loader = new GLTFLoader(createAaaSharedTextureManager());
  loader.setMeshoptDecoder(MeshoptDecoder);
  const loadedModels: GLTF[] = [];
  try {
    const entries = await Promise.all(
      STRUCTURE_KEYS.map(async (key) => {
        const model = await loader.loadAsync(STRUCTURE_URLS[key]);
        loadedModels.push(model);
        if (signal?.aborted) throw new DOMException('AAA structure load aborted', 'AbortError');
        const tris = prepareStructureModel(model, key.endsWith('-teal') ? 0 : 1, envTexture);
        return [key, model, tris] as const;
      }),
    );
    if (signal?.aborted) throw new DOMException('AAA structure load aborted', 'AbortError');
    const models = Object.fromEntries(entries.map(([k, m]) => [k, m])) as Record<AaaStructureKey, GLTF>;
    const totalTriangles = entries.reduce((acc, [, , t]) => acc + t, 0);
    const resources = collectResources(loadedModels);
    let disposed = false;
    return {
      models,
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
