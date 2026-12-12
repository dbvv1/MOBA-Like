import * as THREE from 'three';
import { roadDistance, roadShoulderWidth } from './quiet-family.js';
import { canyonTerrainHeightAt, roadCrossSection } from './terrain-composition.js';
import { surfaceMaterial, type LightingStyle } from './lighting-style.js';
import { applyPineNeedleCutoutShader } from './aaa-atmosphere.js';
import type { BattleAssets } from './battle-assets.js';
import { acquireCc0NatureMeshes } from './cc0-nature-meshes.js';
import type { NanoBananaEnvironmentPack } from './nano-banana-pbr.js';
import layout from '../../asset-pipeline/terrain-composition/source/layout.json';

const CANYON_PLANT_MIN_Z = 11.6;

interface TreePlacement {
  x: number;
  z: number;
  height: number;
  rotation: number;
  shade: number;
  band: 'mid' | 'back';
}
interface ShrubPlacement {
  x: number;
  z: number;
  width: number;
  height: number;
  rotation: number;
  shade: number;
}
interface RockPlacement {
  x: number;
  z: number;
  scale: number;
  rotation: number;
  shade: number;
}
interface AccentPlacement {
  x: number;
  z: number;
  scale: number;
  rotation: number;
  shade: number;
}

/**
 * Deterministic clumped Arcane twilight forest belt using Poly Haven CC0-1.0
 * botanical & photogrammetry geometries (`pine_tree_cc0`, `shrub_02`, `shrub_03`,
 * `rock_09`, `rock_face_01`) — ZERO primitive Icosahedron/Cylinder/Sphere meshes (`AT-01`).
 * Every instance stands strictly outside `|z| <= walkableHalfDepth`.
 */
export function createForest(
  lighting: LightingStyle,
  _assets: BattleAssets,
  walkableHalfDepth: number,
  nbPack?: NanoBananaEnvironmentPack,
) {
  const root = new THREE.Group();
  root.name = 'ForestBelt';
  root.userData['renderRole'] = 'world';
  root.userData['skipCueDepthPrepass'] = true;
  const owned: Array<{ dispose(): void }> = [];

  let seed = 0x6d2b79f5;
  const random = () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed / 4294967296;
  };
  const southwest = (x: number, side: number) =>
    side < 0 ? roadCrossSection(x).south : roadCrossSection(x).north;
  const edgeZ = (x: number, side: number) =>
    southwest(x, side) + side * Math.max(0.85, roadShoulderWidth(x));

  const clearOfStructures = (x: number, z: number, radius: number, extra = 1.6) =>
    layout.clearings.every(
      (clearing) => Math.hypot(x - clearing.x, z) >= clearing.radius + radius + extra,
    );
  // Nothing roots inside the carved aqueduct canal or its retaining wall (|z| < CANYON_PLANT_MIN_Z).
  const clearOfRoad = (x: number, z: number, radius: number) =>
    Math.abs(z) > Math.max(walkableHalfDepth + radius + 0.15, CANYON_PLANT_MIN_Z + radius * 0.35) &&
    roadDistance(x, z) < -(radius + 0.5);

  const trees: TreePlacement[] = [];
  const shrubs: ShrubPlacement[] = [];
  const rocks: RockPlacement[] = [];
  const accents: AccentPlacement[] = [];

  const placeClusters = (
    side: -1 | 1,
    step: number,
    jitter: number,
    countRange: [number, number],
    depthRange: [number, number],
    spread: number,
    emit: (x: number, z: number) => void,
  ) => {
    for (
      let anchor = layout.world.minX - 18 + random() * 6;
      anchor <= layout.world.maxX + 18;
      anchor += step + (random() - 0.35) * jitter
    ) {
      if (random() < 0.18) continue;
      const centerX = anchor + (random() - 0.5) * jitter;
      const centerDepth = depthRange[0] + random() * (depthRange[1] - depthRange[0]);
      const count = countRange[0] + Math.floor(random() * (countRange[1] - countRange[0] + 1));
      for (let i = 0; i < count; i++) {
        const angle = random() * Math.PI * 2;
        const radial = Math.pow(random(), 0.72) * spread;
        const x = centerX + Math.cos(angle) * radial;
        const z = edgeZ(x, side) + side * (centerDepth + Math.sin(angle) * radial * 0.45);
        emit(
          x,
          side *
            Math.max(
              Math.abs(z),
              walkableHalfDepth + 0.6 + (Math.abs(z) - Math.abs(edgeZ(x, side))) * 0.35,
            ),
        );
      }
    }
  };

  // Dedicated lane-border Arcane Conifer Vanguard row at |z| = 11.8..14.6m:
  // full, lush, overlapping painterly woodland canopies strictly outside WALKABLE_HALF_DEPTH (9.0m).
  for (const side of [-1, 1] as const) {
    for (let x = layout.world.minX - 6; x <= layout.world.maxX + 6; x += 4.6) {
      const jx = x + (random() - 0.5) * 1.9;
      const height = 4.6 + random() * 2.0;
      const canopy = 1.95 + random() * 0.52;
      const minSafeZ = walkableHalfDepth + canopy * 1.38 + 0.28;
      const z = side * Math.max(minSafeZ, Math.abs(edgeZ(jx, side)) + 1.85 + random() * 1.65);
      if (!clearOfRoad(jx, z, canopy) || !clearOfStructures(jx, z, canopy, 1.35)) continue;
      trees.push({ x: jx, z, height, rotation: random() * Math.PI * 2, shade: random(), band: 'mid' });
    }
    placeClusters(side, 9, 6, [6, 11], [0.45, 1.55], 5.4, (x, z) => {
      const width = 1.05 + random() * 0.95;
      const height = 0.72 + random() * 0.68;
      if (!clearOfRoad(x, z, width * 1.2) || !clearOfStructures(x, z, width, 1.2)) return;
      shrubs.push({ x, z, width, height, rotation: random() * Math.PI * 2, shade: random() });
    });
    placeClusters(side, 13, 7, [4, 8], [2.4, 5.6], 7.0, (x, z) => {
      const width = 1.15 + random() * 1.05;
      const height = 0.85 + random() * 0.75;
      if (!clearOfRoad(x, z, width * 1.2) || !clearOfStructures(x, z, width, 1.5)) return;
      shrubs.push({ x, z, width, height, rotation: random() * Math.PI * 2, shade: random() });
    });
    placeClusters(side, 9.5, 5.0, [6, 10], [1.6, 4.2], 6.8, (x, z) => {
      const height = 4.8 + random() * 2.2;
      const canopy = height * 0.44;
      if (!clearOfRoad(x, z, canopy) || !clearOfStructures(x, z, canopy, 1.65)) return;
      trees.push({ x, z, height, rotation: random() * Math.PI * 2, shade: random(), band: 'mid' });
    });
    placeClusters(side, side < 0 ? 15 : 22, 6, side < 0 ? [4, 7] : [2, 4], [5.5, 10.5], 11, (x, z) => {
      const height = 5.6 + random() * 2.6;
      const canopy = height * 0.45;
      if (!clearOfRoad(x, z, canopy) || !clearOfStructures(x, z, canopy, 2.1)) return;
      trees.push({ x, z, height, rotation: random() * Math.PI * 2, shade: random(), band: 'back' });
    });
    if (side < 0) {
      placeClusters(side, 26, 10, [3, 5], [15, 24], 12, (x, z) => {
        const height = 8.0 + random() * 3.2;
        const canopy = height * 0.31;
        if (!clearOfRoad(x, z, canopy) || !clearOfStructures(x, z, canopy, 2.4)) return;
        trees.push({ x, z, height, rotation: random() * Math.PI * 2, shade: random(), band: 'back' });
      });
    }
    placeClusters(side, 18, 9, [2, 5], [0.45, 1.65], 4.4, (x, z) => {
      const scale = 0.72 + random() * 0.66;
      if (!clearOfRoad(x, z, scale) || !clearOfStructures(x, z, scale, 0.9)) return;
      rocks.push({ x, z, scale, rotation: random() * Math.PI * 2, shade: random() });
    });
    placeClusters(side, 24, 11, [1, 3], [3.2, 6.8], 6, (x, z) => {
      const scale = 1.05 + random() * 0.45;
      if (!clearOfRoad(x, z, scale * 1.25) || !clearOfStructures(x, z, scale * 1.25, 2.0)) return;
      accents.push({ x, z, scale, rotation: random() * Math.PI * 2, shade: random() });
    });
  }

  const nature = acquireCc0NatureMeshes();
  owned.push(...nature.owned);
  root.userData['cc0NatureSource'] = nature.set.source;

  const makeBotanicalMaterial = (tintHex: number, rough: number, usePineNeedleRelief = false) => {
    const mat = surfaceMaterial(lighting, { color: tintHex, vertexColors: true });
    if (mat instanceof THREE.MeshStandardMaterial) {
      mat.roughness = rough;
      mat.metalness = 0.02;
      mat.flatShading = false;
      if (nbPack) {
        const needleTriplet = usePineNeedleRelief && nbPack.pineCanopy ? nbPack.pineCanopy : nbPack.emeraldMoss;
        if (usePineNeedleRelief && nbPack.pineCanopy) {
          mat.map = nbPack.pineCanopy.baseColor;
          applyPineNeedleCutoutShader(mat);
        }
        mat.normalMap = needleTriplet.normal;
        mat.normalScale.set(usePineNeedleRelief ? 0.92 : 0.62, usePineNeedleRelief ? 0.92 : 0.62);
        mat.roughnessMap = needleTriplet.orm;
        if (nbPack.pmremTexture) {
          mat.envMap = nbPack.pmremTexture;
          mat.envMapIntensity = 0.82;
        }
      }
    }
    owned.push(mat);
    return mat;
  };

  const makeBoulderMaterial = () => {
    const mat = surfaceMaterial(lighting, { color: 0xffffff, vertexColors: true });
    if (mat instanceof THREE.MeshStandardMaterial) {
      mat.roughness = 0.84;
      mat.metalness = 0.04;
      mat.flatShading = false;
      if (nbPack) {
        mat.map = nbPack.stoneSlabs.baseColor;
        mat.normalMap = nbPack.stoneSlabs.normal;
        mat.normalScale.set(1.12, 1.12);
        mat.roughnessMap = nbPack.stoneSlabs.orm;
        mat.aoMap = nbPack.stoneSlabs.orm;
        mat.aoMapIntensity = 0.72;
        if (nbPack.pmremTexture) {
          mat.envMap = nbPack.pmremTexture;
          mat.envMapIntensity = 0.72;
        }
      }
    }
    owned.push(mat);
    return mat;
  };

  const pineMaterial = makeBotanicalMaterial(0xffffff, 0.78, true);
  const shrubMatA = makeBotanicalMaterial(0xe2f4da, 0.84, false);
  const shrubMatB = makeBotanicalMaterial(0xeaf7e2, 0.82, false);
  const boulderMat = makeBoulderMaterial();

  const matrix = new THREE.Matrix4();
  const quaternion = new THREE.Quaternion();
  const position = new THREE.Vector3();
  const scale = new THREE.Vector3();
  const color = new THREE.Color();
  const euler = new THREE.Euler();

  const transform = (
    mesh: THREE.InstancedMesh,
    slot: number,
    x: number,
    y: number,
    z: number,
    sx: number,
    sy: number,
    sz: number,
    rotation: number,
    shade: number,
    palette: [THREE.Color, THREE.Color],
  ) => {
    euler.set(0, rotation, 0);
    quaternion.setFromEuler(euler);
    position.set(x, y, z);
    scale.set(sx, sy, sz);
    matrix.compose(position, quaternion, scale);
    mesh.setMatrixAt(slot, matrix);
    mesh.setColorAt(slot, color.copy(palette[0]).lerp(palette[1], shade));
  };

  const shrubPalette: [THREE.Color, THREE.Color] = [
    new THREE.Color('#54945a'),
    new THREE.Color('#98d47e'),
  ];
  // Rich sunlit painterly modulation when Nano Banana pineCanopy brush albedo is bound
  const pinePalette: [THREE.Color, THREE.Color] = [
    new THREE.Color('#c8e8c8'),
    new THREE.Color('#ffffff'),
  ];
  const rockPalette: [THREE.Color, THREE.Color] = [
    new THREE.Color('#c2bba8'),
    new THREE.Color('#f0e8d5'),
  ];
  const accentPalette: [THREE.Color, THREE.Color] = [
    new THREE.Color('#c8e2c6'),
    new THREE.Color('#fff9e8'),
  ];

  // North-bank pines (z < 0) cast crisp woodland shadows onto the north moss bank without smearing dark shadow patches across the sunlit lane
  const nearTrees = trees.filter((t) => Math.abs(t.z) <= 22 && t.z < 0);
  const farTrees = trees.filter((t) => !(Math.abs(t.z) <= 22 && t.z < 0));
  const shrubMeshA = new THREE.InstancedMesh(nature.set.shrubA, shrubMatA, Math.max(1, shrubs.length));
  const shrubMeshB = new THREE.InstancedMesh(nature.set.shrubB, shrubMatB, Math.max(1, shrubs.length));

  let shrubIdxA = 0;
  let shrubIdxB = 0;
  for (const shrub of shrubs) {
    const baseY = canyonTerrainHeightAt(shrub.x, shrub.z);
    transform(
      shrubMeshA,
      shrubIdxA++,
      shrub.x,
      baseY,
      shrub.z,
      shrub.width,
      shrub.height,
      shrub.width,
      shrub.rotation,
      shrub.shade,
      shrubPalette,
    );
    const angle = shrub.rotation + Math.PI * 0.66;
    transform(
      shrubMeshB,
      shrubIdxB++,
      shrub.x + Math.cos(angle) * shrub.width * 0.46,
      baseY,
      shrub.z + Math.sin(angle) * shrub.width * 0.46,
      shrub.width * 0.66,
      shrub.height * 0.85,
      shrub.width * 0.66,
      shrub.rotation + 1.9,
      Math.min(1, shrub.shade + 0.22),
      shrubPalette,
    );
  }

  const addInstanced = (name: string, mesh: THREE.InstancedMesh, count: number, castShadow = true) => {
    if (count <= 0) {
      mesh.dispose();
      return;
    }
    mesh.name = name;
    mesh.count = count;
    mesh.instanceMatrix.needsUpdate = true;
    if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
    mesh.castShadow = castShadow;
    mesh.receiveShadow = true;
    mesh.frustumCulled = true;
    mesh.raycast = () => {};
    mesh.computeBoundingBox();
    mesh.computeBoundingSphere();
    root.add(mesh);
    owned.push(mesh);
  };

  // Spatial X-axis chunking (6 zones) enables tight GPU frustum culling of off-screen conifer wings
  const addChunkedPines = (prefix: string, list: readonly TreePlacement[], castShadow: boolean, isNear: boolean) => {
    const buckets: Array<{ suffix: string; items: TreePlacement[] }> = [
      { suffix: 'far-west', items: [] },
      { suffix: 'west', items: [] },
      { suffix: 'mid-west', items: [] },
      { suffix: 'mid-east', items: [] },
      { suffix: 'east', items: [] },
      { suffix: 'far-east', items: [] },
    ];
    for (const tree of list) {
      if (tree.x < -38) buckets[0]!.items.push(tree);
      else if (tree.x < -20) buckets[1]!.items.push(tree);
      else if (tree.x < 0) buckets[2]!.items.push(tree);
      else if (tree.x < 20) buckets[3]!.items.push(tree);
      else if (tree.x < 38) buckets[4]!.items.push(tree);
      else buckets[5]!.items.push(tree);
    }
    for (const bucket of buckets) {
      if (bucket.items.length === 0) continue;
      const mesh = new THREE.InstancedMesh(nature.set.pineTree, pineMaterial, bucket.items.length);
      if (!isNear) mesh.userData['skipWorldAo'] = true;
      for (let i = 0; i < bucket.items.length; i++) {
        const tree = bucket.items[i]!;
        const baseY = canyonTerrainHeightAt(tree.x, tree.z);
        const canopy = Math.max(
          0.5,
          Math.min(tree.height * (isNear ? 0.46 : 0.48), (Math.abs(tree.z) - walkableHalfDepth - 0.22) / 1.38),
        );
        const shade = isNear
          ? (tree.band === 'mid' ? 0.35 + tree.shade * 0.65 : 0.22 + tree.shade * 0.58)
          : 0.28 + tree.shade * 0.65;
        transform(mesh, i, tree.x, baseY, tree.z, canopy, tree.height, canopy, tree.rotation, shade, pinePalette);
      }
      addInstanced(`${prefix}-${bucket.suffix}`, mesh, bucket.items.length, castShadow);
    }
  };

  addInstanced('Forest-understory-a', shrubMeshA, shrubIdxA, false);
  addInstanced('Forest-understory-b', shrubMeshB, shrubIdxB, false);
  addChunkedPines('Forest-pines-cc0', nearTrees, true, true);
  addChunkedPines('Forest-horizon-pines-cc0', farTrees, false, false);

  if (rocks.length > 0) {
    const rocksA = rocks.filter((_, idx) => idx % 2 === 0);
    const rocksB = rocks.filter((_, idx) => idx % 2 === 1);
    const meshA = new THREE.InstancedMesh(nature.set.rockA, boulderMat, Math.max(1, rocksA.length));
    rocksA.forEach((value, index) => {
      const baseY = canyonTerrainHeightAt(value.x, value.z);
      transform(
        meshA,
        index,
        value.x,
        baseY - 0.04,
        value.z,
        value.scale * 1.45,
        value.scale * 1.05,
        value.scale * 1.35,
        value.rotation,
        value.shade,
        rockPalette,
      );
    });
    addInstanced('Forest-boulders-cc0-a', meshA, rocksA.length);

    if (rocksB.length > 0) {
      const meshB = new THREE.InstancedMesh(nature.set.rockB, boulderMat, rocksB.length);
      rocksB.forEach((value, index) => {
        const baseY = canyonTerrainHeightAt(value.x, value.z);
        transform(
          meshB,
          index,
          value.x,
          baseY - 0.04,
          value.z,
          value.scale * 1.5,
          value.scale * 1.1,
          value.scale * 1.35,
          value.rotation,
          value.shade,
          rockPalette,
        );
      });
      addInstanced('Forest-boulders-cc0-b', meshB, rocksB.length);
    }
  }

  // Towering elder Poly Haven CC0 conifer pines — NEVER instantiate legacy low-poly battle tree.glb (`AT-01`)
  if (accents.length > 0) {
    const mesh = new THREE.InstancedMesh(nature.set.pineTree, pineMaterial, accents.length);
    mesh.userData['skipWorldAo'] = true;
    accents.forEach((value, index) => {
      const baseY = canyonTerrainHeightAt(value.x, value.z);
      const h = 6.2 + value.scale * 1.8;
      const w = Math.max(0.5, Math.min(h * 0.46, (Math.abs(value.z) - walkableHalfDepth - 0.22) / 1.38));
      transform(
        mesh,
        index,
        value.x,
        baseY,
        value.z,
        w,
        h,
        w,
        value.rotation,
        0.35 + value.shade * 0.65,
        accentPalette,
      );
    });
    addInstanced('Forest-elder-pines-cc0', mesh, accents.length, false);
  }

  let disposed = false;
  return {
    root,
    dispose() {
      if (disposed) return;
      disposed = true;
      for (const resource of owned) resource.dispose();
      root.clear();
    },
  };
}
