import * as THREE from 'three';
import { groundHeightAt, roadDistance, roadShoulderWidth } from './quiet-family.js';
import { roadCrossSection } from './terrain-composition.js';
import { surfaceMaterial, type LightingStyle } from './lighting-style.js';
import type { BattleAssets } from './battle-assets.js';
import { acquireCc0NatureMeshes } from './cc0-nature-meshes.js';
import { type NanoBananaEnvironmentPack } from './nano-banana-pbr.js';
import layout from '../../asset-pipeline/terrain-composition/source/layout.json';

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
  const clearOfRoad = (x: number, z: number, radius: number) =>
    roadDistance(x, z) <= -(radius + 0.35) && Math.abs(z) >= walkableHalfDepth + radius + 0.25;
  const clearOfStructures = (x: number, z: number, radius: number, extra = 2.2) =>
    layout.clearings.every(
      (clearing) => Math.hypot(x - clearing.x, z) >= clearing.radius + radius + extra,
    );

  const trees: TreePlacement[] = [];
  const shrubs: ShrubPlacement[] = [];
  const rocks: RockPlacement[] = [];
  const accents: AccentPlacement[] = [];

  const placeClusters = (
    side: -1 | 1,
    step: number,
    jitter: number,
    count: [number, number],
    offset: [number, number],
    spread: number,
    place: (x: number, z: number) => void,
  ) => {
    let cursor = layout.world.minX - 12;
    while (cursor < layout.world.maxX + 12) {
      cursor += step + random() * jitter;
      if (random() < 0.17) continue;
      const centerX = cursor + (random() - 0.5) * 5;
      const close = random() < 0.4;
      const n = count[0] + Math.floor(random() * (count[1] - count[0] + 1));
      for (let index = 0; index < n; index++) {
        const x = centerX + (random() - 0.5) * spread * (close ? 0.72 : 1.18);
        const width = Math.max(0.85, roadShoulderWidth(x));
        const outward =
          width +
          (close ? offset[0] : offset[1]) +
          random() * (close ? offset[0] * 0.55 : offset[1] * 0.55);
        const z = edgeZ(x, side) + side * outward;
        place(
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

  // Dedicated lane-border Arcane Conifer Vanguard row at |z| = 11.1..13.8m:
  // strictly outside WALKABLE_HALF_DEPTH (9.0m) with zero bounding-box intrusion,
  // yet prominently visible inside both the top and bottom borders of every 1280x900 gameplay camera frame!
  for (const side of [-1, 1] as const) {
    for (let x = layout.world.minX - 6; x <= layout.world.maxX + 6; x += 6.4) {
      const jx = x + (random() - 0.5) * 2.4;
      const height = 6.6 + random() * 2.6;
      const canopy = 1.55 + random() * 0.35;
      const minSafeZ = walkableHalfDepth + canopy * 1.42 + 0.22;
      const z = side * Math.max(minSafeZ, Math.abs(edgeZ(jx, side)) + 1.65 + random() * 1.65);
      if (!clearOfRoad(jx, z, canopy) || !clearOfStructures(jx, z, canopy, 1.4)) continue;
      trees.push({ x: jx, z, height, rotation: random() * Math.PI * 2, shade: random(), band: 'mid' });
    }
    placeClusters(side, 10, 7, [6, 12], [0.4, 1.4], 5.6, (x, z) => {
      const width = 1.0 + random() * 0.9;
      const height = 0.65 + random() * 0.65;
      if (!clearOfRoad(x, z, width * 1.25) || !clearOfStructures(x, z, width, 1.2)) return;
      shrubs.push({ x, z, width, height, rotation: random() * Math.PI * 2, shade: random() });
    });
    placeClusters(side, 14, 8, [3, 8], [2.6, 5.8], 7.2, (x, z) => {
      const width = 1.05 + random() * 0.95;
      const height = 0.75 + random() * 0.7;
      if (!clearOfRoad(x, z, width * 1.25) || !clearOfStructures(x, z, width, 1.5)) return;
      shrubs.push({ x, z, width, height, rotation: random() * Math.PI * 2, shade: random() });
    });
    placeClusters(side, 11, 6, [5, 9], [1.4, 3.6], 7.2, (x, z) => {
      const height = 6.0 + random() * 2.8;
      const canopy = height * 0.28;
      if (!clearOfRoad(x, z, canopy) || !clearOfStructures(x, z, canopy, 1.8)) return;
      trees.push({ x, z, height, rotation: random() * Math.PI * 2, shade: random(), band: 'mid' });
    });
    placeClusters(side, 13, 7, [8, 15], [5.5, 10.5], 11, (x, z) => {
      const height = 7.2 + random() * 3.0;
      const canopy = height * 0.30;
      if (!clearOfRoad(x, z, canopy) || !clearOfStructures(x, z, canopy, 2.2)) return;
      trees.push({ x, z, height, rotation: random() * Math.PI * 2, shade: random(), band: 'back' });
    });
    placeClusters(side, 17, 10, [8, 15], [15, 28], 14, (x, z) => {
      const height = 7.8 + random() * 3.2;
      const canopy = height * 0.31;
      if (!clearOfRoad(x, z, canopy) || !clearOfStructures(x, z, canopy, 2.4)) return;
      trees.push({ x, z, height, rotation: random() * Math.PI * 2, shade: random(), band: 'back' });
    });
    placeClusters(side, 20, 10, [2, 5], [0.45, 1.6], 4.4, (x, z) => {
      const scale = 0.68 + random() * 0.62;
      if (!clearOfRoad(x, z, scale) || !clearOfStructures(x, z, scale, 0.9)) return;
      rocks.push({ x, z, scale, rotation: random() * Math.PI * 2, shade: random() });
    });
    placeClusters(side, 26, 12, [1, 3], [3.6, 7.2], 6, (x, z) => {
      const scale = 1.05 + random() * 0.45;
      if (!clearOfRoad(x, z, scale * 1.25) || !clearOfStructures(x, z, scale * 1.25, 2.0)) return;
      accents.push({ x, z, scale, rotation: random() * Math.PI * 2, shade: random() });
    });
  }

  const nature = acquireCc0NatureMeshes();
  owned.push(...nature.owned);
  root.userData['cc0NatureSource'] = nature.set.source;

  const makeBotanicalMaterial = (tintHex: number, rough: number) => {
    const mat = surfaceMaterial(lighting, { color: tintHex, vertexColors: true });
    if (mat instanceof THREE.MeshStandardMaterial) {
      mat.roughness = rough;
      mat.metalness = 0.02;
      mat.flatShading = false;
      if (nbPack) {
        mat.normalMap = nbPack.emeraldMoss.normal;
        mat.normalScale.set(0.62, 0.62);
        mat.roughnessMap = nbPack.emeraldMoss.orm;
        if (nbPack.pmremTexture) {
          mat.envMap = nbPack.pmremTexture;
          mat.envMapIntensity = 0.78;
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
        mat.normalScale.set(1.08, 1.08);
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

  const pineMaterial = makeBotanicalMaterial(0xffffff, 0.80);
  const shrubMatA = makeBotanicalMaterial(0xe2f4da, 0.84);
  const shrubMatB = makeBotanicalMaterial(0xeaf7e2, 0.82);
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
  // Neutral-warm-to-cool modulation so brown cedar bark & emerald conifer vertex colors both read cleanly
  const pinePalette: [THREE.Color, THREE.Color] = [
    new THREE.Color('#b6d4be'),
    new THREE.Color('#fff7e2'),
  ];
  const rockPalette: [THREE.Color, THREE.Color] = [
    new THREE.Color('#bcb5a3'),
    new THREE.Color('#eee6d2'),
  ];
  const accentPalette: [THREE.Color, THREE.Color] = [
    new THREE.Color('#c6e0c4'),
    new THREE.Color('#fff9e6'),
  ];

  // North-bank pines cast scenic dappled shadows southward without throwing hard dark stripes across the lane
  const nearTrees = trees.filter((t) => Math.abs(t.z) <= 22 && t.z < 0);
  const farTrees = trees.filter((t) => !(Math.abs(t.z) <= 22 && t.z < 0));
  const shrubMeshA = new THREE.InstancedMesh(nature.set.shrubA, shrubMatA, Math.max(1, shrubs.length));
  const shrubMeshB = new THREE.InstancedMesh(nature.set.shrubB, shrubMatB, Math.max(1, shrubs.length));
  const pineNearMesh = new THREE.InstancedMesh(nature.set.pineTree, pineMaterial, Math.max(1, nearTrees.length));
  const pineFarMesh = new THREE.InstancedMesh(nature.set.pineTree, pineMaterial, Math.max(1, farTrees.length));

  let shrubIdxA = 0;
  let shrubIdxB = 0;
  for (const shrub of shrubs) {
    const baseY = groundHeightAt(shrub.x, shrub.z);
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

  let pineNearIdx = 0;
  for (const tree of nearTrees) {
    const baseY = groundHeightAt(tree.x, tree.z);
    const canopy = Math.max(0.5, Math.min(tree.height * 0.28, (Math.abs(tree.z) - walkableHalfDepth - 0.22) / 1.42));
    const shade = tree.band === 'mid' ? 0.35 + tree.shade * 0.65 : 0.20 + tree.shade * 0.58;
    transform(
      pineNearMesh,
      pineNearIdx++,
      tree.x,
      baseY,
      tree.z,
      canopy,
      tree.height,
      canopy,
      tree.rotation,
      shade,
      pinePalette,
    );
  }

  let pineFarIdx = 0;
  for (const tree of farTrees) {
    const baseY = groundHeightAt(tree.x, tree.z);
    const canopy = Math.max(0.5, Math.min(tree.height * 0.30, (Math.abs(tree.z) - walkableHalfDepth - 0.22) / 1.42));
    const shade = 0.25 + tree.shade * 0.65;
    transform(
      pineFarMesh,
      pineFarIdx++,
      tree.x,
      baseY,
      tree.z,
      canopy,
      tree.height,
      canopy,
      tree.rotation,
      shade,
      pinePalette,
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
    mesh.raycast = () => {};
    mesh.computeBoundingSphere();
    root.add(mesh);
    owned.push(mesh);
  };

  addInstanced('Forest-understory-a', shrubMeshA, shrubIdxA, false);
  addInstanced('Forest-understory-b', shrubMeshB, shrubIdxB, false);
  addInstanced('Forest-pines-cc0', pineNearMesh, pineNearIdx, true);
  addInstanced('Forest-horizon-pines-cc0', pineFarMesh, pineFarIdx, false);

  if (rocks.length > 0) {
    const rocksA = rocks.filter((_, idx) => idx % 2 === 0);
    const rocksB = rocks.filter((_, idx) => idx % 2 === 1);
    const meshA = new THREE.InstancedMesh(nature.set.rockA, boulderMat, Math.max(1, rocksA.length));
    rocksA.forEach((value, index) => {
      const baseY = groundHeightAt(value.x, value.z);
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
        const baseY = groundHeightAt(value.x, value.z);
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
    accents.forEach((value, index) => {
      const baseY = groundHeightAt(value.x, value.z);
      const h = 7.5 + value.scale * 2.2;
      const w = Math.max(0.6, Math.min(h * 0.29, (Math.abs(value.z) - walkableHalfDepth - 0.22) / 1.42));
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
    addInstanced('Forest-tall-pines-cc0', mesh, accents.length, false);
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
