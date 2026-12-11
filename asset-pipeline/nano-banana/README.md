# Nano Banana Stylized 3A PBR, HDRI & HUD Asset Pack

First-party stylized Arcane / LoL Arena visual benchmark, seamless PBR textures, 32-bit Radiance IBL environment, hero portraits, and `64x64` hand-painted ability icons generated with **Gemini 3 Nano Banana** and processed deterministically via `tools/nano_banana_aaa_pipeline.py` (`a1dbv` Wave AAA-1..3).

## Directory Layout

- `manifest.json` — Cryptographic SHA-256 manifest, photometric contract, unit-normal audit (`bad_unit_normal_ratio = 0.0000`), and sun-direction vector.
- `runtime/target-look/arcane_rune_bridge_target_look.webp` — `1280x720` 16:9 stylized Arcane battlefield Target Look (`P95/P5 = 20.45x`).
- `runtime/env/twilight_forest_env.hdr` — `512x256` 32-bit Radiance RGBE `.hdr` (`peak_linear_radiance >= 10.0`, `lower_hemisphere_p10 <= 0.02`).
- `runtime/env/twilight_forest_sky.webp` — `1024x512` horizon-locked equirectangular twilight sky backdrop.
- `runtime/pbr/{stone_slabs,emerald_moss,cracked_basalt,arcane_water}_{basecolor,normal,orm}.webp` — 4 seamless `512x512` PBR triplets (`sRGB` `q=90` basecolor + **lossless `VP8L`** linear OpenGL `+Y` normal and `R=AO, G=Roughness, B=Metallic` ORM).
- `runtime/portraits/{veyra,morrow,solen,kael}.webp` — `128x128` stylized hero portraits for the Match Setup Warband Tome and Combat HUD Medallion.
- `runtime/icons/{veyra,morrow,solen,kael}_{q,w,e,r}.webp` — 16 `64x64` hand-painted Q/W/E/R skill icons.
- `runtime/champions/{veyra,morrow,solen,kael}-{teal,rust}.glb` & `runtime/champions/manifest.json` — 4 distinct high-poly (`4,848..5,020` tris) 16-bit `KHR_mesh_quantization` isotropic-skinned champion GLBs embedding 6-band Nano Banana PBR trim atlases (`BaseColor` + linear OpenGL `+Y` `Normal` + linear `ORM` + `Emissive`, 1 draw call per hero), built via `tools/build_aaa_champions.py` and certified by `tools/audit_aaa_dynamic_glb_gate.py`.
