# AAA Rebuild Phase 1 Architecture — Stylized Arcane Target Look, Nano Banana PBR Pipeline & Zero-`<select>` HUD

## 1. Objective & Scope (`ms_mxhmiu1u_188f`)

This document defines the Phase 1 architectural rebuild of **Ashen Furrow (`MOBA-Like`)**, transitioning the presentation layer from prototype primitives and browser-native HTML form widgets to a stylized 3A fantasy MOBA visual baseline inspired by *League of Legends (Arena / Arcane)* and *Dota 2*, aligned with the `a1dbv/domains/game-dev/` Physical PBR & Anti-Toy (`AT-01..AT-06`) specification while keeping the deterministic 30 Hz simulation kernel (`src/sim/`) strictly decoupled.

## 2. Clean Simulation–Presentation Boundary

- **Untouched Simulation Kernel (`src/sim/`)**: All fixed-tick hero combat, minion wave pathing, tower aggro, Hex tactical augments, and replay hashing (`seed=1` Veyra golden hash `17c2da33c6a3b263`) remain pure TypeScript with zero DOM, WebGL, or asset-pipeline dependencies.
- **Walkable Strip Invariant**: Every botanical, rock, and architectural set-dressing mesh stands strictly outside `|z| <= WALKABLE_HALF_DEPTH` (`9.0 m`) or on explicit non-colliding tower plinths, guaranteeing 1:1 visual-to-navigation correspondence.

## 3. Target Look & Radiometric Photometric Contract

- **Target Look Benchmark**: `asset-pipeline/nano-banana/runtime/target-look/arcane_rune_bridge_target_look.webp` establishes a twilight-lit carved limestone rune bridge flanked by glowing cyan/amber arcane towers and lush emerald conifer woods.
- **World-Locked Sun & 32-bit Radiance HDRI (`AT-04`)**:
  - `asset-pipeline/nano-banana/runtime/env/twilight_forest_env.hdr` (`512x256` Radiance RGBE Adaptive RLE `.hdr`, `peak_linear_radiance >= 8.0`, `lower_hemisphere_p10 <= 0.05`) is loaded via Three.js `r186` `HDRLoader` (`HalfFloatType`) and prefiltered through `PMREMGenerator.fromEquirectangular()`.
  - Directional sun offset `(-18.0, 28.0, 11.5)` is world-locked (`cos_sun = 0.999987`) across all camera pans using a single unified `2048x2048` `THREE.PCFShadowMap` (`shadow.radius = 2.4`, `[-42, 42] x [-36, 36]` frustum) so zero shadow-box clamp stripes enter the oblique viewport.
  - Gameplay camera frames maintain `sRGB P5 <= 32`, `sRGB P95 - P5 >= 95`, low crushed-black ratio, `ACESFilmicToneMapping`, and layer-isolated `CRYSTAL_BLOOM_LAYER` selective bloom so ground telegraphs (`toneMapped = false`) never wash out.

## 4. Gemini 3 Nano Banana PBR, Botanical & Icon Asset Pipeline

1. **Five Seamless Hand-Painted PBR Material Triplets (`asset-pipeline/nano-banana/runtime/pbr/`)**:
   - `stone_slabs` (lane limestone ashlar & sculpted rune tower masonry, diffuse `P99 <= 196` sRGB to protect telegraph readability)
   - `emerald_moss` (forest floor & lane shoulder moss)
   - `cracked_basalt` (lane curbs, clearing aprons & mossy boulders)
   - `arcane_water` (carved glowing leyline channels)
   - `pine_canopy` (layered conifer needles & understory shrubs)
   - Each triplet undergoes corner-watermark healing prior to toroidal C1 cosine seam closure (`post_boundary_seam_rmse_u8 < 0.35`), FFT low-frequency delighting in linear space, OpenGL `+Y` toroidal Scharr normal derivation saved as **lossless `VP8L` WebP** (`THREE.NoColorSpace`, `webp_bad_unit_normal_ratio = 0.0`), and linear ORM packing (`R = AO`, `G = Roughness`, `B = Metallic`, lossless `VP8L` WebP) paired with `uv1` geometry attributes (`AT-02`, `AT-03`).
2. **WebGL2 `<= 16` Fragment Sampler Budget (`src/render/nano-banana-pbr.ts`)**:
   - Layer 0 (`stone_slabs`) reuses Three.js built-in `map`, `normalMap`, and `roughnessMap` (`aoMap = null`, reading `.r` for AO and `.g` for Roughness inside `onBeforeCompile`), keeping total fragment texture units well below the WebGL2 `MAX_TEXTURE_IMAGE_UNITS = 16` ceiling.
   - Legacy flat untextured `GroundShoulderPatches` polygon fans and toy `tree.glb` accent meshes are excluded in `forest-lane-v1` + Nano Banana mode so 100% of visible ground and foliage uses physical PBR + Poly Haven `CC0-1.0` `AAAM` quantized botanical/rock geometry (`asset-pipeline/cc0-nature/cc0-nature.bin`).
3. **Sculpted Arcane Rune Towers & Combat Arena Spotlights (`src/render/ruin-towers.ts`, `src/render/world.ts`)**:
   - Multi-buttress 24-flute Gothic-Arcane carved limestone towers (`rScale = 1.18..1.48`, 6 sculpted stone claw prongs) with tri-axial masonry UVs, `stone_slabs` PBR + PMREM IBL reflections, inlaid vertical glowing Arcane rune channels (`CRYSTAL_BLOOM_LAYER`), orbiting rune halos, local crystal core illumination, and mid-lane / sanctum Combat Arena Focal Spotlights.
4. **Four Distinct High-Poly 16-bit Quantized Skinned Champions & Bipolar SDF VFX (`src/render/aaa-champions.ts`, `src/render/effects.ts`)**:
   - Replaces shared 0-image low-poly hero proxies in `forest-lane-v1` with 4 distinct `4,848..5,020`-triangle 16-bit `KHR_mesh_quantization` skinned GLBs (`veyra`, `morrow`, `solen`, `kael` x `teal`/`rust`) using **isotropic skin dequantization** (`0.000-deg` LBS normal distortion) and embedded 6-band Nano Banana PBR trim atlases (`1` draw call per hero, passing `tools/audit_aaa_dynamic_glb_gate.py`).
   - Enforces `toneMapped: false` across all combat projectiles, telegraphs, zones, and impact bursts (`a1dbv` 09 §9), upgrading ground AoE zones with GLSL `fwidth()` screen-space derivative bipolar SDF Arcane rune rings.

## 5. Complete Elimination of Browser-Native `<select>` / `<input>` HUD (`AT-05`)

- **Zero Native Form Controls**: `index.html`, `candidate.html`, and `src/ui/hud.ts` render **0** `<select>`, `<input>`, or `<textarea>` tags in both live combat and open setup drawers, with strict `.match-setup-drawer:not([open]) .match-setup-body { display: none }` CSS guarding.
- **Game-Native Arcane HUD**:
  - `#match-setup-drawer` uses custom ARIA radiogroup **Arcane Warband Champion Portrait Cards** (`128x128` painted WebP portraits for `Veyra`, `Morrow`, `Solen`, `Kael`), **Rival Lead Chips**, and **Mode Rune Pills** (`1v1 Duel`, `2v2 Skirmish`, `3v3 Brawl`, `5v5 ARAM`), while `createHeroSelection` stays polymorphic for isolated `HTMLSelectElement` unit tests.
  - `#hud` displays the active champion portrait medallion, 16 hero-specific `64x64` hand-painted `Q/W/E/R` WebP ability icons (`asset-pipeline/nano-banana/runtime/icons/`) with `3.5-deg` golden radial cooldown sweeps, and a `<button data-lock role="switch">` camera lock toggle.
