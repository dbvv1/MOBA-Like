import * as THREE from 'three';
import { groundHeightAt, roadDistance, roadShoulderWidth } from './quiet-family.js';
import { roadCrossSection } from './terrain-composition.js';
import { surfaceMaterial, type LightingStyle } from './lighting-style.js';
import type { BattleAssets } from './battle-assets.js';
import { acquireCc0NatureMeshes } from './cc0-nature-meshes.js';
import { ensureUv1Attribute, type NanoBananaEnvironmentPack } from './nano-banana-pbr.js';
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
  assets: BattleAssets,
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

  for (const side of [-1, 1] as const) {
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
    placeClusters(side, 13, 8, [4, 8], [2.2, 4.2], 7.6, (x, z) => {
      const height = 3.4 + random() * 1.6;
      const canopy = height * 0.31;
      if (!clearOfRoad(x, z, canopy) || !clearOfStructures(x, z, canopy, 2.1)) return;
      trees.push({ x, z, height, rotation: random() * Math.PI * 2, shade: random(), band: 'mid' });
    });
    placeClusters(side, 13, 7, [8, 16], [6, 11], 11, (x, z) => {
      const height = 5.4 + random() * 2.4;
      const canopy = height * 0.33;
      if (!clearOfRoad(x, z, canopy) || !clearOfStructures(x, z, canopy, 2.4)) return;
      trees.push({ x, z, height, rotation: random() * Math.PI * 2, shade: random(), band: 'back' });
    });
    placeClusters(side, 17, 10, [8, 16], [16, 30], 14, (x, z) => {
      const height = 5.8 + random() * 2.6;
      const canopy = height * 0.34;
      if (!clearOfRoad(x, z, canopy) || !clearOfStructures(x, z, canopy, 2.4)) return;
      trees.push({ x, z, height, rotation: random() * Math.PI * 2, shade: random(), band: 'back' });
    });
    placeClusters(side, 20, 10, [2, 5], [0.45, 1.6], 4.4, (x, z) => {
      const scale = 0.62 + random() * 0.58;
      if (!clearOfRoad(x, z, scale) || !clearOfStructures(x, z, scale, 0.9)) return;
      rocks.push({ x, z, scale, rotation: random() * Math.PI * 2, shade: random() });
    });
    placeClusters(side, 30, 15, [1, 3], [4.8, 8.5], 6, (x, z) => {
      const scale = 0.95 + random() * 0.42;
      if (!clearOfRoad(x, z, scale * 0.7) || !clearOfStructures(x, z, scale * 0.7, 2.4)) return;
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
        mat.map = nbPack.emeraldMoss.baseColor;
        mat.normalMap = nbPack.emeraldMoss.normal;
        mat.normalScale.set(0.75, 0.75);
        mat.roughnessMap = nbPack.emeraldMoss.orm;
        mat.aoMap = nbPack.emeraldMoss.orm;
        mat.aoMapIntensity = 0.65;
      }
    }
    owned.push(mat);
    return mat;
  };

  const makeBoulderMaterial = () => {
    const mat = surfaceMaterial(lighting, { color: 0xffffff, vertexColors: true });
    if (mat instanceof THREE.MeshStandardMaterial) {
      mat.roughness = 0.88;
      mat.metalness = 0.04;
      mat.flatShading = false;
      if (nbPack) {
        mat.map = nbPack.crackedBasalt.baseColor;
        mat.normalMap = nbPack.crackedBasalt.normal;
        mat.normalScale.set(1.05, 1.05);
        mat.roughnessMap = nbPack.crackedBasalt.orm;
        mat.aoMap = nbPack.crackedBasalt.orm;
        mat.aoMapIntensity = 0.82;
      }
    }
    owned.push(mat);
    return mat;
  };

  const pineMaterial = makeBotanicalMaterial(0xd7edd4, 0.86);
  const shrubMatA = makeBotanicalMaterial(0xcfe8ca, 0.88);
  const shrubMatB = makeBotanicalMaterial(0xdcebd0, 0.86);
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
    new THREE.Color('#2d583a'),
    new THREE.Color('#6ca15f'),
  ];
  const pinePalette: [THREE.Color, THREE.Color] = [
    new THREE.Color('#274e35'),
    new THREE.Color('#6a9b5e'),
  ];
  const rockPalette: [THREE.Color, THREE.Color] = [
    new THREE.Color('#6f7572'),
    new THREE.Color('#b6b09a'),
  ];
  const accentPalette: [THREE.Color, THREE.Color] = [
    new THREE.Color('#cbd8c6'),
    new THREE.Color('#ffffff'),
  ];

  const nearTrees = trees.filter((t) => Math.abs(t.z) <= 24);
  const farTrees = trees.filter((t) => Math.abs(t.z) > 24);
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
    const canopy = tree.height * (tree.band === 'mid' ? 0.31 : 0.34);
    const shade = tree.band === 'mid' ? 0.28 + tree.shade * 0.62 : 0.14 + tree.shade * 0.56;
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
    const canopy = tree.height * 0.34;
    const shade = 0.12 + tree.shade * 0.48;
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

  const accent = firstMesh(assets.models['tree']);
  if (accent && accents.length && !/icosahedron|sphere|box|cone|cylinder/i.test(accent.geometry.type)) {
    ensureUv1Attribute(accent.geometry);
    const mesh = new THREE.InstancedMesh(accent.geometry, accent.material, accents.length);
    accents.forEach((value, index) => {
      const baseY = groundHeightAt(value.x, value.z);
      transform(
        mesh,
        index,
        value.x,
        baseY,
        value.z,
        value.scale,
        value.scale,
        value.scale,
        value.rotation,
        value.shade,
        accentPalette,
      );
    });
    addInstanced('Forest-accent-trees', mesh, accents.length);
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

function firstMesh(model: { scene: THREE.Object3D } | undefined) {
  let found: { geometry: THREE.BufferGeometry; material: THREE.Material } | undefined;
  model?.scene.traverse((node) => {
    const mesh = node as THREE.Mesh;
    if (!found && mesh.isMesh && !Array.isArray(mesh.material)) {
      found = { geometry: mesh.geometry, material: mesh.material };
    }
  });
  return found;
}
