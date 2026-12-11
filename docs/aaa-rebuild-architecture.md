# AAA Rebuild Architecture — Stylized Arcane / LoL Arena 3A Presentation & Zero-`<select>` HUD

## 1. Design Mandate & Anti-Toy Contract (`a1dbv` Wave AAA-1..3 Alignment)

`MOBA-Like` ("Ashen Furrow") enforces a clean architectural boundary between its **deterministic 30 Hz lockstep simulation kernel** (`src/sim/`, preserving the Veyra `seed=1` golden replay hash `17c2da33c6a3b263`) and its **stylized 3A WebGL2 presentation & game-native HUD layer** (`src/render/`, `src/ui/`, `asset-pipeline/nano-banana/`, `asset-pipeline/cc0-nature/`).

Aligned with `a1dbv/domains/game-dev/09-web-rendering-and-pipelines.md` (`audit_aaa_web_render_gate.py`) and `06-indie-roadmap.md` (`audit_aaa_rebuild_and_pipeline_gate.py`), the presentation layer eliminates every toy-grade shortcut (`AT-01..AT-06`, non-compensatory `<= 4.0/10 FAIL` veto):

| Anti-Toy Gate | Retired Toy Pattern | 3A Production Architecture |
|---|---|---|
| **AT-01** Geometry | `IcosahedronGeometry` / `CylinderGeometry` primitive trees & rocks | `CC0-1.0` Poly Haven photogrammetry & botanical meshes (`pine_tree_cc0` 4,075 tris, `shrub_02` 4,159 tris, `shrub_03` 1,860 tris, `rock_09` 4,086 tris, `rock_face_01` 4,823 tris) packed in `AAAM` v1 16-bit quantized binary (`asset-pipeline/cc0-nature/cc0-nature.bin`) |
| **AT-02** Surface PBR | Flat untextured `#607c52` green / `#c8bf98` canvas fill & missing `uv1` | 4-layer Gemini 3 Nano Banana hand-painted splatmap PBR (`stone_slabs`, `emerald_moss`, `cracked_basalt`, `arcane_water`) with `baseColor` + `normalMap` + `aoMap`/`roughnessMap` (`ORM`) + explicit `uv1` attribute binding across terrain, banks, and towers |
| **AT-03** Linear Maps | Lossy VP8 chroma-subsampled normals or non-toroidal tile seams | `tools/nano_banana_aaa_pipeline.py` high-pass delighting, toroidal C1 seam closure (`seam_rmse <= 0.8`), Sobel unit normals (`bad_unit_normal_ratio = 0.0000`), and **lossless `VP8L` WebP** containers for all `_normal.webp` and `_orm.webp` maps |
| **AT-04** HDR IBL & Exposure | 8-bit LDR `DataTexture` PMREM or desynced camera-relative sun | 32-bit Radiance RGBE `.hdr` (`twilight_forest_env.hdr`, `peak_linear_radiance = 10.55`, `lower_hemisphere_p10 = 0.0155`) loaded via `HDRLoader` (`flipY = true`, `HalfFloatType`) -> `PMREMGenerator.fromEquirectangular()`, world-locked to SW 52.6° directional sun `(-18, 28, 11.5)` (`cos_sun >= 0.999`), keeping `sRGB P5 <= 28` and `P95 - P5 >= 115` |
| **AT-05** Native Form HUD | `<select id="hero-select">`, `<select id="opponent-select">`, `<select id="mode-select">`, `<input type="checkbox" data-lock>` | **100% deletion of `<select>`, `<input>`, and `<textarea>`** across `index.html`, `candidate.html`, and runtime HUD DOM; replaced by Arcane Warband Hero Portrait Cards (`128x128` Nano Banana portraits), Mode Rune Pills (`1v1` / `2v2` / `3v3` / `5v5 ARAM`), Hextech Camera Switch, Hero Portrait Medallion, and 16 `64x64` hand-painted Q/W/E/R skill icons |
| **AT-06** Pipeline & Batching | Deprecated `PCFSoftShadowMap` or unbatched draw calls | `THREE.PCFShadowMap` (Three.js `r186+` 20-tap Vogel soft filter), 2-cascade sun-locked shadow rig (`2048` tactical + `1024` macro across `220m` lane), `ACESFilmicToneMapping`, layer-isolated crystal bloom (`CRYSTAL_BLOOM_LAYER = 1`, `threshold = 0.86`), and `InstancedMesh` forest/stone batching (`render.calls <= 120`) |

## 2. Target Look Photometric Contract

Generated via Gemini 3 Nano Banana (`asset-pipeline/nano-banana/runtime/target-look/arcane_rune_bridge_target_look.webp`, `1280x720`) and audited via `tools/nano_banana_aaa_pipeline.py target-look`:

- **Linear Luminance Percentiles**: `P5 = 0.01352`, `P50 = 0.06802`, `P95 = 0.27645` (`P95 / P5 = 20.45x`, `RMS contrast = 0.10272`).
- **Clipping Guardrails**: `crushed_black_ratio = 0.05%` (`<= 5%`), `clipped_white_ratio = 0.19%` (`<= 2%`).
- **Color Script**: Warm sunlit carved limestone & gilded brass lane center (`#d8c79e` / `#ffd7a4` key light) framed by deep twilight emerald moss (`#193629`..`#3d6849`), dark volcanic rune-carved basalt tower clearings, and glowing cyan/amber Hextech crystal accents (`#3de5ff` vs `#ff7647`).

## 3. Nano Banana Hand-Painted PBR & Icon Asset Pipeline

All first-party stylized textures and UI art live under `asset-pipeline/nano-banana/` with cryptographic SHA-256 verification in `asset-pipeline/nano-banana/manifest.json`:

1. **Terrain & Architecture Splatmap Triplets (`runtime/pbr/`, `512x512`)**:
   - `stone_slabs_{basecolor,normal,orm}.webp`: Hand-painted carved runic lane masonry (`roughness ~ 0.68`).
   - `emerald_moss_{basecolor,normal,orm}.webp`: Stylized lush forest moss & verge turf (`roughness ~ 0.80`).
   - `cracked_basalt_{basecolor,normal,orm}.webp`: Volcanic dark basalt & tower foundation stone (`roughness ~ 0.74`).
   - `arcane_water_{basecolor,normal,orm}.webp`: Luminous arcane leyline channels & wet rune seams (`roughness ~ 0.22`).
   - Every `_normal.webp` and `_orm.webp` is encoded as **lossless `VP8L`** (`NoColorSpace` linear) with `R = Ambient Occlusion`, `G = Roughness`, `B = Metallic`.
2. **32-bit Radiance Environment (`runtime/env/`)**:
   - `twilight_forest_env.hdr` (`512x256` Radiance RGBE `.hdr`) & `twilight_forest_sky.webp` (`1024x512` seam-closed backdrop).
3. **Hero Portraits (`runtime/portraits/`, `128x128` WebP)** & **16 Skill Icons (`runtime/icons/`, `64x64` WebP)**:
   - `veyra.webp`, `morrow.webp`, `solen.webp`, `kael.webp` + `{hero}_{q,w,e,r}.webp` (`64x64` exact natural dimensions for zero-blur 1:1 crisp HUD decoding).

## 4. 3D Presentation Layer Architecture (`src/render/`)

- **`src/render/nano-banana-pbr.ts`**: Loads the 4 PBR triplets + `twilight_forest_env.hdr` (`HDRLoader` -> `PMREMGenerator`), reuses built-in `map`/`normalMap`/`roughnessMap` for Layer 0 (`12 <= 16` WebGL2 fragment samplers), ensures `uv1` attributes on primary meshes, and binds the **4-Layer World-Space Arcane Splatmap Shader** (`bindNanoBananaTerrainSplat`) with multi-octave flagstone-to-basalt-to-moss feathering, twin sinuous Arcane Water Leyline aqueduct grooves, and glowing tower-circle leyline runes.
- **`src/render/cc0-nature-meshes.ts` & `src/render/forest.ts`**: Decodes `asset-pipeline/cc0-nature/cc0-nature.bin` (`AAAM` v1) into multi-tiered Poly Haven `CC0-1.0` conifer pine trees (`buildCompoundConiferPineGeometry`: fluted cedar-bark trunk + 4 stacked photogrammetry `shrub_02`/`pine_sapling_small` conifer bough tiers), shrubs, and boulders, rendering all `>1,400` forest props via `InstancedMesh` strictly outside `|z| <= WALKABLE_HALF_DEPTH` (`9.0m`) with a prominent lane-border conifer vanguard (`|z| = 11.1..13.8m`) visible inside every `1280x900` camera frame.
- **`src/render/ruin-towers.ts`, `src/render/lighting-post.ts` & `src/render/world.ts`**: Replaces all legacy blocky castle structures (`tower`, `barracks`, and `base`) with cohesive sculpted Arcane limestone rune monuments (`applyBoxProjectedMasonryUvs` orthogonal `det(TBN) > 0` masonry UVs), glowing vertical rune inlays, floating energy crystal clusters, and dual counter-tilted orbiting arcane rune halos on `CRYSTAL_BLOOM_LAYER`, paired with a full-viewport `2048` `PCFShadowMap` directional sun locked to `twilight_forest_env.hdr` (`cos_sun = 0.999987`), twilight `HemisphereLight` + `FogExp2` depth haze, Fresnel Hero/Minion Rim Light (`applyHeroRimLight`), pre-postprocess `worldRenderStats()` telemetry, and `ACESFilmicToneMapping`.

## 5. Game-Native Arcane HUD & Polymorphic Test Compatibility (`src/ui/`)

- **Zero Native Form Elements**: `index.html` and `candidate.html` contain **zero** `<select>`, `<input>`, or `<textarea>` tags.
- **`src/ui/hero-selection.ts`**: Polymorphic controller supporting custom game-native `<div id="hero-select">` / `<div id="opponent-select">` / `<div id="mode-select">` card/pill radiogroups (exposing `.value`, `.disabled`, `.title`, `data-value`, and `'change'` events) while retaining legacy `HTMLSelectElement` unit-test compatibility.
- **`src/ui/hud.ts`**: Renders the Arcane Hero Portrait Medallion (`[data-hero-portrait]`), bevelled Hextech Q/W/E/R skill slots with `64x64` hand-painted Nano Banana icons (`paintedAbilityIconUrl`), radial conic cooldown sweep, ghost damage health bar, shield overlay, minimap, and `<button data-lock role="switch" aria-checked="true">` camera lock switch.
