import * as THREE from 'three';
import { HDRLoader } from 'three/addons/loaders/HDRLoader.js';
import layout from '../../asset-pipeline/terrain-composition/source/layout.json';

export interface PbrTriplet {
  readonly baseColor: THREE.Texture;
  readonly normal: THREE.Texture;
  readonly orm: THREE.Texture;
}

export interface NanoBananaEnvironmentPack {
  readonly stoneSlabs: PbrTriplet;
  readonly emeraldMoss: PbrTriplet;
  readonly crackedBasalt: PbrTriplet;
  readonly arcaneWater: PbrTriplet;
  readonly pineCanopy?: PbrTriplet;
  readonly pmremTexture: THREE.Texture | null;
  readonly skyTexture: THREE.Texture | null;
  readonly sunDirection: readonly [number, number, number];
  readonly sunOffset: readonly [number, number, number];
  readonly dispose: () => void;
}

/** World-locked SW 52.6-deg twilight sun offset aligned with `twilight_forest_env.hdr` (cos_sun >= 0.999). */
export const ARCANE_WORLD_SUN_OFFSET: readonly [number, number, number] = [-18.0, 28.0, 11.5];
const SUN_LEN = Math.hypot(ARCANE_WORLD_SUN_OFFSET[0], ARCANE_WORLD_SUN_OFFSET[1], ARCANE_WORLD_SUN_OFFSET[2]);
export const ARCANE_WORLD_SUN_DIRECTION: readonly [number, number, number] = [
  ARCANE_WORLD_SUN_OFFSET[0] / SUN_LEN,
  ARCANE_WORLD_SUN_OFFSET[1] / SUN_LEN,
  ARCANE_WORLD_SUN_OFFSET[2] / SUN_LEN,
];

/**
 * Ensures `uv1` is bound whenever `aoMap` is attached (`AT-02` Three.js r152+ AO channel contract).
 */
export function ensureUv1Attribute(geometry: THREE.BufferGeometry): void {
  if (!geometry.getAttribute('uv1')) {
    const uv = geometry.getAttribute('uv');
    if (uv) geometry.setAttribute('uv1', uv);
  }
}

/**
 * Ensures smooth vertex tangents (`tangent` vec4) exist on indexed normal-mapped GLB meshes,
 * preventing WebGL2 screen-space `dFdx/dFdy` faceting when GLBs omit prebaked `TANGENT` attributes.
 */
export function ensureVertexTangents(geometry: THREE.BufferGeometry): void {
  if (geometry.getAttribute('tangent')) return;
  if (
    geometry.index &&
    geometry.getAttribute('position') &&
    geometry.getAttribute('normal') &&
    geometry.getAttribute('uv')
  ) {
    geometry.computeTangents();
  }
}

function configurePbrTexture(tex: THREE.Texture, isSrgb: boolean, anisotropy = 8): THREE.Texture {
  tex.colorSpace = isSrgb ? THREE.SRGBColorSpace : THREE.NoColorSpace;
  tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
  tex.minFilter = THREE.LinearMipmapLinearFilter;
  tex.magFilter = THREE.LinearFilter;
  tex.anisotropy = anisotropy;
  tex.needsUpdate = true;
  return tex;
}

const PBR_TEXTURE_URLS = {
  stone_slabs: {
    baseColor: new URL('../../asset-pipeline/nano-banana/runtime/pbr/stone_slabs_basecolor.webp', import.meta.url).href,
    normal: new URL('../../asset-pipeline/nano-banana/runtime/pbr/stone_slabs_normal.webp', import.meta.url).href,
    orm: new URL('../../asset-pipeline/nano-banana/runtime/pbr/stone_slabs_orm.webp', import.meta.url).href,
  },
  emerald_moss: {
    baseColor: new URL('../../asset-pipeline/nano-banana/runtime/pbr/emerald_moss_basecolor.webp', import.meta.url).href,
    normal: new URL('../../asset-pipeline/nano-banana/runtime/pbr/emerald_moss_normal.webp', import.meta.url).href,
    orm: new URL('../../asset-pipeline/nano-banana/runtime/pbr/emerald_moss_orm.webp', import.meta.url).href,
  },
  cracked_basalt: {
    baseColor: new URL('../../asset-pipeline/nano-banana/runtime/pbr/cracked_basalt_basecolor.webp', import.meta.url).href,
    normal: new URL('../../asset-pipeline/nano-banana/runtime/pbr/cracked_basalt_normal.webp', import.meta.url).href,
    orm: new URL('../../asset-pipeline/nano-banana/runtime/pbr/cracked_basalt_orm.webp', import.meta.url).href,
  },
  arcane_water: {
    baseColor: new URL('../../asset-pipeline/nano-banana/runtime/pbr/arcane_water_basecolor.webp', import.meta.url).href,
    normal: new URL('../../asset-pipeline/nano-banana/runtime/pbr/arcane_water_normal.webp', import.meta.url).href,
    orm: new URL('../../asset-pipeline/nano-banana/runtime/pbr/arcane_water_orm.webp', import.meta.url).href,
  },
  pine_canopy: {
    baseColor: new URL('../../asset-pipeline/nano-banana/runtime/pbr/pine_canopy_basecolor.webp', import.meta.url).href,
    normal: new URL('../../asset-pipeline/nano-banana/runtime/pbr/pine_canopy_normal.webp', import.meta.url).href,
    orm: new URL('../../asset-pipeline/nano-banana/runtime/pbr/pine_canopy_orm.webp', import.meta.url).href,
  },
} as const;

export async function loadNanoBananaEnvironmentPack(
  renderer: THREE.WebGLRenderer,
  signal?: AbortSignal,
): Promise<NanoBananaEnvironmentPack | undefined> {
  if (signal?.aborted) return undefined;
  const texLoader = new THREE.TextureLoader();
  const ownedTextures: THREE.Texture[] = [];
  let pmremTarget: THREE.WebGLRenderTarget | null = null;
  const maxAniso = Math.min(16, renderer.capabilities.getMaxAnisotropy() || 8);

  const loadTexUrl = async (url: string, isSrgb: boolean) => {
    const tex = await texLoader.loadAsync(url);
    ownedTextures.push(tex);
    if (signal?.aborted) throw new Error('Nano Banana PBR load aborted');
    return configurePbrTexture(tex, isSrgb, maxAniso);
  };

  const loadTriplet = async (name: keyof typeof PBR_TEXTURE_URLS): Promise<PbrTriplet> => {
    const urls = PBR_TEXTURE_URLS[name];
    const [baseColor, normal, orm] = await Promise.all([
      loadTexUrl(urls.baseColor, true),
      loadTexUrl(urls.normal, false),
      loadTexUrl(urls.orm, false),
    ]);
    return { baseColor, normal, orm };
  };

  try {
    const [stoneSlabs, emeraldMoss, crackedBasalt, arcaneWater, pineCanopy, skyTexture] = await Promise.all([
      loadTriplet('stone_slabs'),
      loadTriplet('emerald_moss'),
      loadTriplet('cracked_basalt'),
      loadTriplet('arcane_water'),
      loadTriplet('pine_canopy'),
      texLoader.loadAsync(
        new URL('../../asset-pipeline/nano-banana/runtime/env/twilight_forest_sky.webp', import.meta.url).href,
      ),
    ]);
    ownedTextures.push(skyTexture);
    skyTexture.colorSpace = THREE.SRGBColorSpace;
    skyTexture.mapping = THREE.EquirectangularReflectionMapping;
    skyTexture.minFilter = THREE.LinearFilter;
    skyTexture.magFilter = THREE.LinearFilter;
    skyTexture.needsUpdate = true;

    // Load 32-bit Radiance RGBE .hdr via Three.js HDRLoader -> HalfFloatType PMREMGenerator (`AT-04`)
    let pmremTexture: THREE.Texture | null = null;
    let pmrem: THREE.PMREMGenerator | null = null;
    let hdrTex: THREE.DataTexture | null = null;
    try {
      const hdrLoader = new HDRLoader().setDataType(THREE.HalfFloatType);
      hdrTex = await hdrLoader.loadAsync(
        new URL('../../asset-pipeline/nano-banana/runtime/env/twilight_forest_env.hdr', import.meta.url).href,
      );
      hdrTex.flipY = true;
      hdrTex.mapping = THREE.EquirectangularReflectionMapping;
      hdrTex.colorSpace = THREE.LinearSRGBColorSpace;
      hdrTex.needsUpdate = true;
      pmrem = new THREE.PMREMGenerator(renderer);
      pmrem.compileEquirectangularShader();
      pmremTarget = pmrem.fromEquirectangular(hdrTex);
      pmremTexture = pmremTarget.texture;
    } finally {
      pmrem?.dispose();
      hdrTex?.dispose();
    }

    if (signal?.aborted) throw new Error('Nano Banana PBR load aborted');

    let disposed = false;
    return {
      stoneSlabs,
      emeraldMoss,
      crackedBasalt,
      arcaneWater,
      pineCanopy,
      pmremTexture,
      skyTexture,
      sunDirection: ARCANE_WORLD_SUN_DIRECTION,
      sunOffset: ARCANE_WORLD_SUN_OFFSET,
      dispose() {
        if (disposed) return;
        disposed = true;
        for (const t of new Set(ownedTextures)) t.dispose();
        pmremTarget?.dispose();
      },
    };
  } catch {
    for (const t of new Set(ownedTextures)) t.dispose();
    pmremTarget?.dispose();
    return undefined;
  }
}

const f = (n: number) => (Number.isInteger(n) ? `${n}.0` : String(n));

const GLSL_ROAD_SDF = `
vec2 nbLaneEdge(float x) {
  float center = 0.35 * sin(x * 0.07);
  float south = center - ${f(layout.road.halfWidth)} - 0.22 * sin(x * 0.39);
  float north = center + ${f(layout.road.halfWidth)} + 0.27 * sin(x * 0.31 + 1.0);
  ${layout.clearings
    .map(
      (c) =>
        `{ float dx = x - (${f(c.x)}); if (abs(dx) < ${f(c.radius)}) { float r = sqrt(max(0.0, ${f(
          c.radius * c.radius,
        )} - dx * dx)); south = min(south, -r); north = max(north, r); } }`,
    )
    .join('\n  ')}
  float cap = clamp((110.0 - abs(x)) / 2.0, 0.0, 1.0);
  return vec2(south, north) * cap;
}

float nbRoadSignedDist(vec2 p) {
  if (p.x < -110.0 || p.x > 110.0) return -90.0;
  float x = min(109.0, floor(p.x));
  vec2 e = mix(nbLaneEdge(x), nbLaneEdge(x + 1.0), p.x - x);
  return min(p.y - e.x, e.y - p.y);
}

float nbClearingPlinthGroove(vec2 p) {
  float groove = 0.0;
  ${layout.clearings
    .map((c) => {
      const plinthR = c.kind === 'base' ? 4.42 : c.kind === 'barracks' ? 3.78 : 3.22;
      return `{ float dist = length(p - vec2(${f(c.x)}, 0.0)); groove = max(groove, exp(-pow((dist - ${f(
        plinthR,
      )}) / 0.36, 2.0)) * 0.42); }`;
    })
    .join('\n  ')}
  return clamp(groove, 0.0, 1.0);
}

float nbClearingBasaltApron(vec2 p) {
  float apron = 0.0;
  ${layout.clearings
    .map((c) => {
      const plinthR = c.kind === 'base' ? 4.55 : c.kind === 'barracks' ? 3.90 : 3.35;
      return `{ float dist = length(p - vec2(${f(c.x)}, 0.0)); apron = max(apron, smoothstep(${f(
        plinthR + 1.15,
      )}, ${f(plinthR - 0.35)}, dist)); }`;
    })
    .join('\n  ')}
  return clamp(apron, 0.0, 1.0);
}

// Dark basalt shoulder + occluded margin hugging the 3D carved canal banks (|z| 9.15..11.4),
// each octagonal foundation moat and its radial feeder channel.
float nbLeylineMargin(vec2 p) {
  float az = abs(p.y);
  float margin = smoothstep(8.7, 9.35, az) * (1.0 - smoothstep(11.15, 11.95, az));
  ${layout.clearings
    .map((c) => {
      const moatR = c.kind === 'base' ? 4.85 : c.kind === 'barracks' ? 4.15 : 3.55;
      return `{ float dist = length(p - vec2(${f(c.x)}, 0.0)); float ring = (dist - ${f(moatR)}) / 0.95; margin = max(margin, exp(-ring * ring)); float feeder = (1.0 - smoothstep(0.45, 1.05, abs(p.x - (${f(
        c.x,
      )})))) * smoothstep(${f(moatR)}, ${f(moatR + 0.6)}, az) * (1.0 - smoothstep(9.2, 9.9, az)); margin = max(margin, feeder); }`;
    })
    .join('\n  ')}
  return clamp(margin, 0.0, 1.0);
}

float nbHash(vec2 p) {
  return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453123);
}

float nbNoise(vec2 p) {
  vec2 i = floor(p);
  vec2 f2 = fract(p);
  f2 = f2 * f2 * (3.0 - 2.0 * f2);
  return mix(
    mix(nbHash(i), nbHash(i + vec2(1.0, 0.0)), f2.x),
    mix(nbHash(i + vec2(0.0, 1.0)), nbHash(i + vec2(1.0, 1.0)), f2.x),
    f2.y
  );
}

vec2 nbRotUv(vec2 p, float scale, float rad) {
  float c = cos(rad), s = sin(rad);
  return mat2(c, -s, s, c) * (p * scale);
}

vec2 nbOrthoTransform(vec2 uv, float h) {
  vec2 q = uv;
  float rot = floor(fract(h * 13.73) * 4.0);
  if (rot > 2.5) q = vec2(q.y, -q.x);
  else if (rot > 1.5) q = vec2(-q.x, -q.y);
  else if (rot > 0.5) q = vec2(-q.y, q.x);
  if (fract(h * 29.17) > 0.5) q.x = -q.x;
  return q + vec2(fract(h * 7.31), fract(h * 19.47));
}
`;

/**
 * Binds the 4-layer Gemini 3 Nano Banana hand-painted splatmap PBR shader
 * (`stone_slabs` + `emerald_moss` + `cracked_basalt` + `arcane_water` leyline channels)
 * onto terrain `MeshStandardMaterial`s with physical normal, roughness, AO, and emissive runes.
 */
export function bindNanoBananaTerrainSplat(
  material: THREE.MeshStandardMaterial,
  pack: NanoBananaEnvironmentPack,
  kind: 'road' | 'forest',
): void {
  // Bind stoneSlabs to built-in map/normalMap/roughnessMap slots so we use 0 duplicate samplers
  // (total fragment samplers = 3 built-in + 7 splat + 2 CSM shadow maps = 12 <= 16 WebGL2 limit!)
  material.map = pack.stoneSlabs.baseColor;
  material.normalMap = pack.stoneSlabs.normal;
  material.normalScale.set(1.55, 1.55);
  material.roughnessMap = pack.stoneSlabs.orm;
  material.aoMap = null;
  material.aoMapIntensity = 0.92;
  material.roughness = 1.0;
  material.metalness = 0.06;
  if (pack.pmremTexture) {
    material.envMap = pack.pmremTexture;
    material.envMapIntensity = 0.28;
  }

  const tag = `nb-splat-v3-${kind}`;
  if (material.userData['nbSplatTag'] === tag) return;
  material.userData['nbSplatTag'] = tag;

  const prevCompile = material.onBeforeCompile;
  const prevKey = material.customProgramCacheKey?.bind(material);
  material.customProgramCacheKey = () => `${prevKey ? prevKey() : ''}|${tag}`;

  material.onBeforeCompile = (shader, renderer) => {
    prevCompile?.call(material, shader, renderer);
    shader.uniforms['uNbMossBase'] = { value: pack.emeraldMoss.baseColor };
    shader.uniforms['uNbMossNorm'] = { value: pack.emeraldMoss.normal };
    shader.uniforms['uNbMossOrm'] = { value: pack.emeraldMoss.orm };
    shader.uniforms['uNbBasaltBase'] = { value: pack.crackedBasalt.baseColor };
    shader.uniforms['uNbBasaltNorm'] = { value: pack.crackedBasalt.normal };
    shader.uniforms['uNbBasaltOrm'] = { value: pack.crackedBasalt.orm };
    shader.uniforms['uNbWaterBase'] = { value: pack.arcaneWater.baseColor };

    shader.vertexShader = shader.vertexShader.replace(
      '#include <common>',
      '#include <common>\nvarying vec3 vNbWorldPos;',
    );
    shader.vertexShader = shader.vertexShader.replace(
      '#include <worldpos_vertex>',
      '#include <worldpos_vertex>\nvNbWorldPos = (modelMatrix * vec4(transformed, 1.0)).xyz;',
    );

    shader.fragmentShader = shader.fragmentShader.replace(
      '#include <common>',
      `#include <common>
varying vec3 vNbWorldPos;
uniform sampler2D uNbMossBase;
uniform sampler2D uNbMossNorm;
uniform sampler2D uNbMossOrm;
uniform sampler2D uNbBasaltBase;
uniform sampler2D uNbBasaltNorm;
uniform sampler2D uNbBasaltOrm;
uniform sampler2D uNbWaterBase;
uniform float uNbAoIntensity;
${GLSL_ROAD_SDF}
`,
    );
    shader.uniforms['uNbAoIntensity'] = { value: 1.0 };

    // Replace diffuse, roughness, AO, normal micro-perturbation, and carved arcane rune emissive
    shader.fragmentShader = shader.fragmentShader.replace(
      '#include <map_fragment>',
      `
      vec2 nbP = vNbWorldPos.xz;
      float nbDist = nbRoadSignedDist(nbP);
      float nbMacro = nbNoise(nbP * 0.052 + vec2(4.2, 9.1));
      float nbMacro2 = nbNoise(nbP * 0.047 + vec2(19.4, 3.6));
      float nbDetail = nbNoise(nbP * 0.24 + vec2(13.7, 2.8));

      // Stochastic cell-hashed orthogonal tile bombing (0/90/180/270 deg + flip + random offset)
      // Masked out before cell boundaries onto continuous rotated uvStoneB so zero mipmap seams occur!
      vec2 stoneCellA = floor(nbP / 5.8);
      float hCellA = nbHash(stoneCellA + vec2(11.3, 4.7));
      vec2 stoneWarp = (vec2(nbMacro, nbMacro2) - 0.5) * 0.08;
      vec2 uvStoneA = nbOrthoTransform(nbP / 5.8 + stoneWarp, hCellA);
      vec2 uvStoneB = nbRotUv(nbP + vec2(17.3, 29.1), 1.0 / 6.7, 0.52) - stoneWarp * 0.5;
      vec2 fCellA = abs(fract(nbP / 5.8) - 0.5) * 2.0;
      float borderA = smoothstep(0.62, 0.90, max(fCellA.x, fCellA.y));
      float stonePatchAB = clamp(max(borderA, smoothstep(0.40, 0.60, nbMacro2 * 0.65 + nbDetail * 0.35)), 0.0, 1.0);
      vec2 uvMossA = nbP / 6.8 + stoneWarp * 0.6;
      vec2 uvMossB = nbRotUv(nbP + vec2(5.1, 21.7), 1.0 / 12.4, -0.68);
      vec2 uvBasalt = nbRotUv(nbP + vec2(3.7, 11.2), 1.0 / 6.4, 0.37) + stoneWarp * 0.4;
      vec2 uvWater = nbRotUv(nbP, 1.0 / 5.4, -0.35);

      float mossVar = smoothstep(0.36, 0.64, nbMacro2);
      vec3 stoneRaw = mix(texture2D(map, uvStoneA).rgb, texture2D(map, uvStoneB).rgb, stonePatchAB);
      // Macro 80m battlefield weathering & territory patina (blue cool slate -> midlane worn dust -> red warm ochre)
      float nbBroad = nbNoise(nbP * 0.024 + vec2(7.1, 15.3));
      float sideMix = smoothstep(-24.0, 24.0, nbP.x);
      float midClashWear = exp(-pow(nbP.x / 14.0, 2.0)) * (0.55 + 0.45 * nbDetail);
      vec3 territoryTint = mix(vec3(0.84, 0.91, 1.02), vec3(1.06, 0.93, 0.84), sideMix);
      vec3 stoneMacroTint = territoryTint * mix(vec3(0.84, 0.87, 0.94), vec3(1.08, 1.01, 0.92), nbMacro * 0.6 + nbBroad * 0.4);
      stoneMacroTint = mix(stoneMacroTint, stoneMacroTint * vec3(1.05, 0.99, 0.92), midClashWear * 0.35);
      vec3 stoneOrm = mix(texture2D(roughnessMap, uvStoneA).rgb, texture2D(roughnessMap, uvStoneB).rgb, stonePatchAB);
      // Crisp beveled stone relief & darkened mortar crevices
      float slabRelief = mix(0.72, 1.16, smoothstep(0.30, 0.85, stoneOrm.r));
      vec3 stoneCol = stoneRaw * stoneMacroTint * slabRelief;

      vec3 mossCol = mix(texture2D(uNbMossBase, uvMossA).rgb, texture2D(uNbMossBase, uvMossB).rgb, mossVar * 0.36);
      vec3 basaltCol = texture2D(uNbBasaltBase, uvBasalt).rgb;
      vec3 waterCol = texture2D(uNbWaterBase, uvWater).rgb;

      vec3 mossOrm = mix(texture2D(uNbMossOrm, uvMossA).rgb, texture2D(uNbMossOrm, uvMossB).rgb, mossVar * 0.36);
      vec3 basaltOrm = texture2D(uNbBasaltOrm, uvBasalt).rgb;
      vec3 waterOrm = vec3(0.95, 0.18, 0.08);

      // Height-Map Winner-Takes-All Splat Blending (ZERO ghosted semi-transparent stone/crack overlays!)
      // Proud limestone flagstones stay 100% solid stone; basalt & moss emerge cleanly inside recessed mortar & road shoulders.
      float edgeWarp = (nbMacro - 0.5) * 1.25 + (nbDetail - 0.5) * 0.68;
      float roadMask = smoothstep(-0.95 + edgeWarp, 0.55 + edgeWarp * 0.40, nbDist);
      float curbMask = exp(-pow((nbDist + 0.12 + edgeWarp * 0.30) / 0.78, 2.0));
      float plinthApron = nbClearingBasaltApron(nbP);
      float plinthGroove = nbClearingPlinthGroove(nbP);
      float leyMargin = nbLeylineMargin(nbP);

      float hStone = roadMask * (0.72 + stoneOrm.r * 0.58) - plinthApron * 0.18 - leyMargin * 0.22;
      float hBasalt = (curbMask * 0.82 + plinthApron * 0.74 + leyMargin * 1.30 + (1.0 - roadMask) * smoothstep(0.55, 0.85, nbMacro) * 0.52) * (0.56 + basaltOrm.r * 0.48);
      float hMoss = ((1.0 - roadMask) * 0.96 + smoothstep(1.65, -0.25, nbDist) * smoothstep(0.42, 0.76, nbDetail) * 0.54) * (0.58 + mossOrm.r * 0.46) * (1.0 - leyMargin * 0.72);

      float maxH = max(hStone, max(hBasalt, hMoss));
      float sharpness = 0.085;
      float wStone = exp((hStone - maxH) / sharpness);
      float wBasalt = exp((hBasalt - maxH) / sharpness);
      float wMoss = exp((hMoss - maxH) / sharpness);
      // Eliminate residual ghosting when a layer loses the height contest
      wStone *= step(maxH - 0.18, hStone);
      wBasalt *= step(maxH - 0.18, hBasalt);
      wMoss *= step(maxH - 0.18, hMoss);
      float wSum = max(0.0001, wStone + wMoss + wBasalt);
      wStone /= wSum; wMoss /= wSum; wBasalt /= wSum;

      // Narrow carved Arcane plinth rune seam strictly hugging monument bases
      float mortarCrevice = smoothstep(0.64, 0.32, stoneOrm.r);
      float wLeyline = clamp(plinthGroove * (0.60 + 0.40 * mortarCrevice), 0.0, 0.82);

      // Stylized Arcane twilight hierarchy: cool dusk slate road so warm sunset highlights & bright hero silhouettes pop
      float deepForestShade = mix(0.68, 1.0, smoothstep(-16.0, -0.5, nbDist));
      vec3 blendedBase = (stoneCol * vec3(0.78, 0.82, 0.92) * wStone)
                       + (mossCol * vec3(0.78, 0.94, 0.86) * deepForestShade * wMoss)
                       + (basaltCol * vec3(0.74, 0.79, 0.90) * wBasalt);
      blendedBase *= (1.0 - plinthGroove * 0.25) * (1.0 - leyMargin * 0.28);
      blendedBase = mix(blendedBase, waterCol * vec3(0.74, 1.12, 1.24), wLeyline * 0.65);
      diffuseColor.rgb *= blendedBase;

      vec3 nbBlendedOrm = stoneOrm * wStone + mossOrm * wMoss + basaltOrm * wBasalt;
      nbBlendedOrm = mix(nbBlendedOrm, waterOrm, wLeyline * 0.68);
      nbBlendedOrm.r *= (1.0 - leyMargin * 0.48);
      `,
    );

    shader.fragmentShader = shader.fragmentShader.replace(
      '#include <roughnessmap_fragment>',
      `float roughnessFactor = roughness * clamp(nbBlendedOrm.g * 0.88, 0.18, 0.96);`,
    );

    shader.fragmentShader = shader.fragmentShader.replace(
      '#include <aomap_fragment>',
      `
      float ambientOcclusion = (nbBlendedOrm.r - 1.0) * uNbAoIntensity + 1.0;
      reflectedLight.indirectDiffuse *= ambientOcclusion;
      `,
    );

    shader.fragmentShader = shader.fragmentShader.replace(
      '#include <normal_fragment_maps>',
      `
      #ifdef USE_NORMALMAP_TANGENTSPACE
      vec3 nbNStone = mix(texture2D(normalMap, uvStoneA).xyz, texture2D(normalMap, uvStoneB).xyz, stonePatchAB) * 2.0 - 1.0;
      vec3 nbNMoss = texture2D(uNbMossNorm, uvMossA).xyz * 2.0 - 1.0;
      vec3 nbNBasalt = texture2D(uNbBasaltNorm, uvBasalt).xyz * 2.0 - 1.0;
      vec3 nbTangentN = normalize(nbNStone * wStone + nbNMoss * wMoss + nbNBasalt * wBasalt);
      nbTangentN.xy *= normalScale;
      normal = normalize(tbn * nbTangentN);
      #endif
      `,
    );

    shader.fragmentShader = shader.fragmentShader.replace(
      '#include <emissivemap_fragment>',
      `
      #include <emissivemap_fragment>
      vec3 nbTeamTint = nbP.x < 0.0 ? vec3(0.12, 0.78, 0.84) : vec3(0.96, 0.42, 0.18);
      totalEmissiveRadiance += nbTeamTint * (wLeyline * 0.18);
      `,
    );
  };
  material.needsUpdate = true;
}

/**
 * Upgrades structure/rock/foliage `MeshStandardMaterial`s with physical normal, ORM roughness/AO, and `uv1`.
 */
export function applyNanoBananaSurfacePbr(
  root: THREE.Object3D,
  triplet: PbrTriplet,
  options: { normalScale?: number; roughness?: number; aoIntensity?: number; assignBaseColor?: boolean } = {},
): number {
  let count = 0;
  const nScale = options.normalScale ?? 0.95;
  const rough = options.roughness ?? 0.88;
  const aoInt = options.aoIntensity ?? 0.72;
  root.traverse((node) => {
    const mesh = node as THREE.Mesh;
    if (!mesh.isMesh || !mesh.geometry) return;
    ensureUv1Attribute(mesh.geometry);
    const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
    for (const mat of mats) {
      if (!(mat instanceof THREE.MeshStandardMaterial)) continue;
      if (options.assignBaseColor && !mat.map) mat.map = triplet.baseColor;
      mat.normalMap = triplet.normal;
      mat.normalScale.set(nScale, nScale);
      mat.roughnessMap = triplet.orm;
      mat.aoMap = triplet.orm;
      mat.aoMapIntensity = aoInt;
      mat.roughness = rough;
      mat.flatShading = false;
      mat.needsUpdate = true;
      count++;
    }
  });
  return count;
}
