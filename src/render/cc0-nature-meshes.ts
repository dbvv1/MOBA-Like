import * as THREE from 'three';

export interface Cc0NatureMeshSet {
  readonly pineTree: THREE.BufferGeometry;
  readonly shrubA: THREE.BufferGeometry;
  readonly shrubB: THREE.BufferGeometry;
  readonly rockA: THREE.BufferGeometry;
  readonly rockB: THREE.BufferGeometry;
  readonly source: 'polyhaven-cc0-aaam' | 'sculpted-botanical-fallback';
}

interface RawDecodedMesh {
  readonly positions: Float32Array;
  readonly normals: Float32Array;
  readonly colors: Float32Array;
  readonly uvs: Float32Array;
  readonly indices: Uint16Array;
  readonly min: readonly [number, number, number];
  readonly max: readonly [number, number, number];
}

let cachedBinaryGeometries: Cc0NatureMeshSet | null = null;
let loadingPromise: Promise<Cc0NatureMeshSet | null> | null = null;

/**
 * Normalizes a decoded BufferGeometry into a predictable footprint:
 * - X and Z centered around 0, scaled uniformly so horizontal radius <= maxRadius
 * - Y grounded at 0 and normalized to [0, 1] height
 * Ensures InstancedMesh bounding boxes in `createForest` strictly respect WALKABLE_HALF_DEPTH.
 */
function buildNormalizedBufferGeometry(raw: RawDecodedMesh, maxRadius: number): THREE.BufferGeometry {
  const count = raw.positions.length / 3;
  const cx = (raw.min[0] + raw.max[0]) * 0.5;
  const cz = (raw.min[2] + raw.max[2]) * 0.5;
  const minY = raw.min[1];
  const spanY = Math.max(1e-4, raw.max[1] - raw.min[1]);
  let maxHoriz = 1e-4;
  for (let i = 0; i < count; i++) {
    const dx = raw.positions[i * 3]! - cx;
    const dz = raw.positions[i * 3 + 2]! - cz;
    const r = Math.hypot(dx, dz);
    if (r > maxHoriz) maxHoriz = r;
  }
  const horizScale = maxRadius / maxHoriz;
  const pos = new Float32Array(raw.positions.length);
  const uvs = new Float32Array(count * 2);
  for (let i = 0; i < count; i++) {
    const px = (raw.positions[i * 3]! - cx) * horizScale;
    const py = (raw.positions[i * 3 + 1]! - minY) / spanY;
    const pz = (raw.positions[i * 3 + 2]! - cz) * horizScale;
    pos[i * 3] = px;
    pos[i * 3 + 1] = py;
    pos[i * 3 + 2] = pz;
    // Planar + vertical wrap UV for micro-normal & ORM roughness/AO detail
    uvs[i * 2] = px * 0.85 + py * 0.35;
    uvs[i * 2 + 1] = pz * 0.85 + py * 0.65;
  }
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  geometry.setAttribute('normal', new THREE.BufferAttribute(raw.normals, 3));
  geometry.setAttribute('color', new THREE.BufferAttribute(raw.colors, 3));
  const uvAttr = new THREE.BufferAttribute(uvs, 2);
  geometry.setAttribute('uv', uvAttr);
  geometry.setAttribute('uv1', uvAttr);
  geometry.setIndex(new THREE.BufferAttribute(raw.indices, 1));
  geometry.computeBoundingBox();
  geometry.computeBoundingSphere();
  geometry.userData['assetLicense'] = 'CC0-1.0';
  geometry.userData['assetProvider'] = 'Poly Haven';
  return geometry;
}

/**
 * Decodes `asset-pipeline/cc0-nature/cc0-nature.bin` (`AAAM` v1 16-bit quantized binary).
 */
export function decodeCc0NatureBinary(buffer: ArrayBuffer | Uint8Array): Cc0NatureMeshSet {
  const bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (
    bytes.byteLength < 16 ||
    bytes[0] !== 65 ||
    bytes[1] !== 65 ||
    bytes[2] !== 65 ||
    bytes[3] !== 77 ||
    dv.getUint16(4, true) !== 1
  ) {
    throw new Error('Invalid AAAM v1 CC0 nature mesh pack header');
  }
  const meshCount = dv.getUint16(6, true);
  const palCount = dv.getUint16(8, true);
  let ptr = 12;

  const palette = new Float32Array(palCount * 3);
  for (let i = 0; i < palCount; i++, ptr += 4) {
    // Store linear RGB vertex color for Three.js vertexColors
    palette[i * 3] = Math.pow(bytes[ptr]! / 255, 2.2);
    palette[i * 3 + 1] = Math.pow(bytes[ptr + 1]! / 255, 2.2);
    palette[i * 3 + 2] = Math.pow(bytes[ptr + 2]! / 255, 2.2);
  }

  const decoded: Record<string, RawDecodedMesh> = {};
  const inv65535 = 1 / 65535;

  for (let m = 0; m < meshCount; m++) {
    const nameLen = bytes[ptr++]!;
    let name = '';
    for (let j = 0; j < nameLen; j++) name += String.fromCharCode(bytes[ptr++]!);
    while ((ptr & 3) !== 0) ptr++;

    const minX = dv.getFloat32(ptr, true);
    const minY = dv.getFloat32(ptr + 4, true);
    const minZ = dv.getFloat32(ptr + 8, true);
    const spanX = dv.getFloat32(ptr + 12, true);
    const spanY = dv.getFloat32(ptr + 16, true);
    const spanZ = dv.getFloat32(ptr + 20, true);
    ptr += 24;

    const vcnt = dv.getUint16(ptr, true);
    const tcnt = dv.getUint16(ptr + 2, true);
    ptr += 4;

    const posOff = ptr;
    ptr += vcnt * 6;
    const nrmOff = ptr;
    ptr += vcnt * 4;
    if ((ptr & 1) !== 0) ptr++;
    const idxOff = ptr;
    ptr += tcnt * 6;
    while ((ptr & 3) !== 0) ptr++;

    const positions = new Float32Array(vcnt * 3);
    const normals = new Float32Array(vcnt * 3);
    const colors = new Float32Array(vcnt * 3);
    const uvs = new Float32Array(vcnt * 2);

    for (let v = 0, po = posOff, no = nrmOff; v < vcnt; v++, po += 6, no += 4) {
      const px = minX + dv.getUint16(po, true) * inv65535 * spanX;
      const py = minY + dv.getUint16(po + 2, true) * inv65535 * spanY;
      const pz = minZ + dv.getUint16(po + 4, true) * inv65535 * spanZ;
      positions[v * 3] = px;
      positions[v * 3 + 1] = py;
      positions[v * 3 + 2] = pz;

      const qnx = dv.getInt8(no);
      const qny = dv.getInt8(no + 1);
      const qnz = dv.getInt8(no + 2);
      const nl = Math.hypot(qnx, qny, qnz) || 1;
      normals[v * 3] = qnx / nl;
      normals[v * 3 + 1] = qny / nl;
      normals[v * 3 + 2] = qnz / nl;

      const pi = bytes[no + 3]! * 3;
      // Neutral-bright linear vertex albedo so foliage/rock PBR & lighting preserve crisp detail
      colors[v * 3] = Math.min(1, 0.58 + palette[pi]! * 0.56);
      colors[v * 3 + 1] = Math.min(1, 0.62 + palette[pi + 1]! * 0.58);
      colors[v * 3 + 2] = Math.min(1, 0.56 + palette[pi + 2]! * 0.52);
    }

    const indices = new Uint16Array(tcnt * 3);
    for (let t = 0, io = idxOff; t < tcnt * 3; t++, io += 2) {
      indices[t] = dv.getUint16(io, true);
    }

    decoded[name] = {
      positions,
      normals,
      colors,
      uvs,
      indices,
      min: [minX, minY, minZ],
      max: [minX + spanX, minY + spanY, minZ + spanZ],
    };
  }

  const pineRaw = decoded['pine_tree_cc0'];
  const shrub2Raw = decoded['shrub_02'];
  const shrub3Raw = decoded['shrub_03'];
  const rock9Raw = decoded['rock_09'];
  const rockFaceRaw = decoded['rock_face_01'];
  if (!pineRaw || !shrub2Raw || !shrub3Raw || !rock9Raw || !rockFaceRaw) {
    throw new Error('CC0 nature binary missing required Poly Haven botanical/rock entries');
  }

  return {
    pineTree: buildCompoundConiferPineGeometry(pineRaw, shrub2Raw, 0.92),
    shrubA: buildNormalizedBufferGeometry(shrub2Raw, 0.82),
    shrubB: buildNormalizedBufferGeometry(shrub3Raw, 0.80),
    rockA: buildNormalizedBufferGeometry(rock9Raw, 0.50),
    rockB: buildNormalizedBufferGeometry(rockFaceRaw, 0.50),
    source: 'polyhaven-cc0-aaam',
  };
}

/**
 * Assembles a dense, unmistakable multi-tiered Conifer Pine Tree from Poly Haven CC0-1.0
 * photogrammetry botanical boughs (`shrub_02` + `pine_sapling_small`) anchored onto an
 * organic fluted cedar-bark trunk, strictly bounded within horizontal `maxRadius` and `y in [0, 1]`.
 */
function buildCompoundConiferPineGeometry(
  pineRaw: RawDecodedMesh,
  boughRaw: RawDecodedMesh,
  maxRadius: number,
): THREE.BufferGeometry {
  const positions: number[] = [];
  const normals: number[] = [];
  const colors: number[] = [];
  const uvs: number[] = [];
  const indices: number[] = [];

  // 1. Organic fluted cedar-bark trunk (y in [0, 0.74])
  const radialSegs = 10;
  const stemRings = 5;
  for (let r = 0; r <= stemRings; r++) {
    const v = r / stemRings;
    const y = v * 0.74;
    const twist = v * 0.48;
    const baseRad = maxRadius * (0.17 * (1 - v * 0.68));
    for (let s = 0; s <= radialSegs; s++) {
      const u = s / radialSegs;
      const ang = u * Math.PI * 2 + twist;
      const flute = 1 + (1 - v) * 0.26 * Math.cos(ang * 4);
      const rad = baseRad * flute;
      const nx = Math.cos(ang);
      const nz = Math.sin(ang);
      positions.push(nx * rad, y, nz * rad);
      normals.push(nx, 0.12, nz);
      // Warm reddish-brown cedar bark (contrasts clearly against emerald conifer boughs)
      colors.push(0.29 + 0.05 * v, 0.17 + 0.03 * v, 0.10 + 0.02 * v);
      uvs.push(u, v * 0.8);
    }
  }
  const stride = radialSegs + 1;
  for (let r = 0; r < stemRings; r++) {
    for (let s = 0; s < radialSegs; s++) {
      const a = r * stride + s;
      const b = a + 1;
      const c = a + stride;
      const d = c + 1;
      indices.push(a, c, b, b, c, d);
    }
  }

  // Helper to normalize & stamp a CC0 photogrammetry botanical tier with 50% triangle subsampling
  const appendCc0BotanicalTier = (
    src: RawDecodedMesh,
    yBase: number,
    yHeight: number,
    tierRadius: number,
    yaw: number,
    tintLow: readonly [number, number, number],
    tintHigh: readonly [number, number, number],
    triStep: number,
  ) => {
    const vCount = src.positions.length / 3;
    const cx = (src.min[0] + src.max[0]) * 0.5;
    const cz = (src.min[2] + src.max[2]) * 0.5;
    const minY = src.min[1];
    const spanY = Math.max(1e-4, src.max[1] - src.min[1]);
    let maxH = 1e-4;
    for (let i = 0; i < vCount; i++) {
      const r = Math.hypot(src.positions[i * 3]! - cx, src.positions[i * 3 + 2]! - cz);
      if (r > maxH) maxH = r;
    }
    const hScale = tierRadius / maxH;
    const cosY = Math.cos(yaw);
    const sinY = Math.sin(yaw);
    const remap = new Int32Array(vCount).fill(-1);
    const triCount = Math.floor(src.indices.length / 3);

    for (let t = 0; t < triCount; t += triStep) {
      const i0 = src.indices[t * 3]!;
      const i1 = src.indices[t * 3 + 1]!;
      const i2 = src.indices[t * 3 + 2]!;
      for (const vi of [i0, i1, i2]) {
        if (remap[vi]! >= 0) continue;
        const lx = (src.positions[vi * 3]! - cx) * hScale;
        const ly = (src.positions[vi * 3 + 1]! - minY) / spanY;
        const lz = (src.positions[vi * 3 + 2]! - cz) * hScale;
        // Conifer taper within tier so each bough tier forms a crisp pointed pine crown
        const taper = 1.0 - ly * 0.34;
        const rx = (lx * cosY - lz * sinY) * taper;
        const rz = (lx * sinY + lz * cosY) * taper;
        const ry = Math.min(1.0, Math.max(0.0, yBase + ly * yHeight));

        const nx0 = src.normals[vi * 3]!;
        const ny0 = src.normals[vi * 3 + 1]!;
        const nz0 = src.normals[vi * 3 + 2]!;
        // Blend photogrammetry leaf normal with outward spherical crown normal for lush painterly shading
        const outLen = Math.hypot(rx, (ly - 0.3) * 0.65, rz) || 1;
        const onx = rx / outLen;
        const ony = ((ly - 0.3) * 0.65) / outLen;
        const onz = rz / outLen;
        const fnx = (nx0 * cosY - nz0 * sinY) * 0.45 + onx * 0.55;
        const fny = ny0 * 0.45 + ony * 0.55 + 0.22;
        const fnz = (nx0 * sinY + nz0 * cosY) * 0.45 + onz * 0.55;
        const fnLen = Math.hypot(fnx, fny, fnz) || 1;

        const radialFactor = Math.min(1, Math.hypot(rx, rz) / Math.max(0.1, tierRadius));
        const g = Math.min(1, Math.max(0, ly * 0.65 + radialFactor * 0.35));
        const cr = tintLow[0] + (tintHigh[0] - tintLow[0]) * g;
        const cg = tintLow[1] + (tintHigh[1] - tintLow[1]) * g;
        const cb = tintLow[2] + (tintHigh[2] - tintLow[2]) * g;

        const newIdx = positions.length / 3;
        remap[vi] = newIdx;
        positions.push(rx, ry, rz);
        normals.push(fnx / fnLen, fny / fnLen, fnz / fnLen);
        colors.push(cr, cg, cb);
        uvs.push(rx * 0.9 + ry * 0.35, rz * 0.9 + ry * 0.65);
      }
      indices.push(remap[i0]!, remap[i1]!, remap[i2]!);
    }
  };

  // 4 overlapping rotated Poly Haven CC0 botanical bough & pine-needle tiers (100% triangle density)
  appendCc0BotanicalTier(boughRaw, 0.18, 0.34, maxRadius * 0.95, 0.0, [0.11, 0.28, 0.17], [0.26, 0.54, 0.28], 1);
  appendCc0BotanicalTier(boughRaw, 0.38, 0.32, maxRadius * 0.78, 2.399, [0.13, 0.33, 0.19], [0.32, 0.62, 0.31], 1);
  appendCc0BotanicalTier(boughRaw, 0.56, 0.28, maxRadius * 0.58, 4.798, [0.16, 0.38, 0.21], [0.38, 0.70, 0.34], 1);
  appendCc0BotanicalTier(pineRaw, 0.68, 0.32, maxRadius * 0.44, 1.15, [0.18, 0.42, 0.23], [0.44, 0.76, 0.37], 1);

  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geometry.setAttribute('normal', new THREE.Float32BufferAttribute(normals, 3));
  geometry.setAttribute('color', new THREE.Float32BufferAttribute(colors, 3));
  const uvAttr = new THREE.Float32BufferAttribute(uvs, 2);
  geometry.setAttribute('uv', uvAttr);
  geometry.setAttribute('uv1', uvAttr);
  geometry.setIndex(indices);
  geometry.computeBoundingBox();
  geometry.computeBoundingSphere();
  geometry.userData['assetLicense'] = 'CC0-1.0';
  geometry.userData['assetProvider'] = 'Poly Haven';
  return geometry;
}

/**
 * Preloads `asset-pipeline/cc0-nature/cc0-nature.bin` asynchronously before world creation.
 */
export async function preloadCc0NatureMeshes(signal?: AbortSignal): Promise<Cc0NatureMeshSet | null> {
  if (cachedBinaryGeometries) return cachedBinaryGeometries;
  if (signal?.aborted) return null;
  if (!loadingPromise) {
    loadingPromise = (async () => {
      try {
        const url = new URL('../../asset-pipeline/cc0-nature/cc0-nature.bin', import.meta.url).href;
        const res = await fetch(url);
        if (!res.ok) return null;
        const buf = await res.arrayBuffer();
        cachedBinaryGeometries = decodeCc0NatureBinary(buf);
        return cachedBinaryGeometries;
      } catch {
        return null;
      } finally {
        loadingPromise = null;
      }
    })();
  }
  return loadingPromise;
}

/**
 * Organic sculpted multi-tier botanical BufferGeometry used ONLY when synchronous Node unit tests
 * invoke `createForest` directly without calling `preloadCc0NatureMeshes()`.
 * Zero primitive `IcosahedronGeometry` / `CylinderGeometry` / `SphereGeometry` classes are ever instantiated.
 */
function createSculptedOrganicFallback(tiers: number, maxRadius: number, gnarl: number): THREE.BufferGeometry {
  const positions: number[] = [];
  const colors: number[] = [];
  const uvs: number[] = [];
  const indices: number[] = [];
  const radialSegs = 11;

  // Sculpted flared root & twisted bark stem (y in [0, 0.42])
  const stemRings = 5;
  for (let r = 0; r <= stemRings; r++) {
    const v = r / stemRings;
    const y = v * 0.42;
    const twist = v * 0.65;
    const baseRad = maxRadius * (0.22 * (1 - v * 0.52));
    for (let s = 0; s <= radialSegs; s++) {
      const u = s / radialSegs;
      const ang = u * Math.PI * 2 + twist;
      const rootFlute = 1 + (1 - v) * 0.28 * Math.cos(ang * 4);
      const rad = baseRad * rootFlute;
      positions.push(Math.cos(ang) * rad, y, Math.sin(ang) * rad);
      colors.push(0.38, 0.28, 0.20);
      uvs.push(u, v * 0.5);
    }
  }
  const stride = radialSegs + 1;
  for (let r = 0; r < stemRings; r++) {
    for (let s = 0; s < radialSegs; s++) {
      const a = r * stride + s;
      const b = a + 1;
      const c = a + stride;
      const d = c + 1;
      indices.push(a, c, b, b, c, d);
    }
  }

  // Layered serrated botanical bough skirts (y in [0.24, 1.0])
  for (let t = 0; t < tiers; t++) {
    const baseIdx = positions.length / 3;
    const tNorm = t / Math.max(1, tiers - 1);
    const yLow = 0.22 + tNorm * 0.48;
    const yPeak = Math.min(1.0, yLow + 0.34 * (1 - tNorm * 0.35));
    const skirtR = maxRadius * (0.94 - tNorm * 0.46);
    const phase = t * 1.37;

    // Apex vertex
    positions.push(Math.cos(phase) * gnarl * 0.03, yPeak, Math.sin(phase) * gnarl * 0.03);
    const shade = 0.62 + tNorm * 0.34;
    colors.push(0.24 * shade, 0.52 * shade, 0.32 * shade);
    uvs.push(0.5, 1.0);

    for (let s = 0; s <= radialSegs; s++) {
      const u = s / radialSegs;
      const ang = u * Math.PI * 2 + phase;
      const frondWave = 0.82 + 0.18 * Math.sin(ang * 5 + t * 2.1);
      const r = skirtR * frondWave;
      const droop = 0.035 * Math.cos(ang * 5);
      positions.push(Math.cos(ang) * r, yLow + droop, Math.sin(ang) * r);
      colors.push(0.18 * shade, 0.44 * shade, 0.27 * shade);
      uvs.push(u, 0.2 + tNorm * 0.6);
    }
    for (let s = 0; s < radialSegs; s++) {
      indices.push(baseIdx, baseIdx + 1 + s + 1, baseIdx + 1 + s);
    }
  }

  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geometry.setAttribute('color', new THREE.Float32BufferAttribute(colors, 3));
  const uvAttr = new THREE.Float32BufferAttribute(uvs, 2);
  geometry.setAttribute('uv', uvAttr);
  geometry.setAttribute('uv1', uvAttr);
  geometry.setIndex(indices);
  geometry.computeVertexNormals();
  geometry.computeBoundingBox();
  geometry.computeBoundingSphere();
  return geometry;
}

export function acquireCc0NatureMeshes(): { readonly set: Cc0NatureMeshSet; readonly owned: THREE.BufferGeometry[] } {
  if (cachedBinaryGeometries) {
    // Shared cached geometries across world lifetimes; do not dispose cached singletons
    return { set: cachedBinaryGeometries, owned: [] };
  }
  const pineTree = createSculptedOrganicFallback(4, 0.92, 1.0);
  const shrubA = createSculptedOrganicFallback(2, 0.80, 0.6);
  const shrubB = createSculptedOrganicFallback(2, 0.76, 0.4);
  const rockA = createSculptedOrganicFallback(1, 0.48, 0.8);
  const rockB = createSculptedOrganicFallback(1, 0.48, 0.5);
  return {
    set: {
      pineTree,
      shrubA,
      shrubB,
      rockA,
      rockB,
      source: 'sculpted-botanical-fallback',
    },
    owned: [pineTree, shrubA, shrubB, rockA, rockB],
  };
}
