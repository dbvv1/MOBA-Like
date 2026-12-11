#!/usr/bin/env python3
"""Zero-dependency offline gate for 3A Web3D rebuild pitfalls & 2026 3D/audio commercial licensing."""
from __future__ import annotations

import argparse
import json
import math
from pathlib import Path
import sys
import tempfile
from typing import Any

CLOSEUP_ROLES = {"character", "vehicle", "first_person_weapon", "hero_landmark"}
FORBIDDEN_CLOSEUP_SOURCES = {"primitive_kitbash", "procedural_loft", "raw_primitive"}
LOSSY_NORMAL_CODECS = {"vp8_lossy", "etc1s", "jpeg"}
# Complete EU-27 ISO-3166-1 alpha-2 codes + EL/EEA/EU + UK/GB + South Korea (KR)
EU_27_CODES = {
    "AT", "BE", "BG", "HR", "CY", "CZ", "DK", "EE", "FI", "FR", "DE", "GR", "HU",
    "IE", "IT", "LV", "LT", "LU", "MT", "NL", "PL", "PT", "RO", "SK", "SI", "ES", "SE",
}
HUNYUAN3D_21_EXCLUDED_REGIONS = EU_27_CODES | {"EL", "EU", "EEA", "UK", "GB", "KR"}


def _to_finite_float(val: Any) -> float | None:
    if isinstance(val, bool) or not isinstance(val, (int, float)):
        return None
    try:
        fval = float(val)
    except OverflowError:
        return None
    return fval if math.isfinite(fval) else None


def _num(obj: dict[str, Any], key: str, default: float | None, errors: list[str], path: str) -> float | None:
    if key not in obj or obj[key] is None:
        return default
    val = obj[key]
    fval = _to_finite_float(val)
    if fval is None:
        errors.append(f"SCHEMA_ERROR[{path}.{key}]: expected finite number, got {type(val).__name__}")
        return None
    return fval


def _int_val(obj: dict[str, Any], key: str, default: int, errors: list[str], path: str) -> int | None:
    if key not in obj or obj[key] is None:
        return default
    val = obj[key]
    if isinstance(val, bool) or not isinstance(val, int):
        errors.append(f"SCHEMA_ERROR[{path}.{key}]: expected integer, got {type(val).__name__}")
        return None
    return val


def _bool_val(obj: dict[str, Any], key: str, default: bool, errors: list[str], path: str) -> bool:
    if key not in obj or obj[key] is None:
        return default
    val = obj[key]
    if not isinstance(val, bool):
        errors.append(f"SCHEMA_ERROR[{path}.{key}]: expected boolean, got {type(val).__name__}")
        return default
    return val


def _list_of_dicts(obj: dict[str, Any], key: str, errors: list[str], path: str) -> list[dict[str, Any]]:
    raw = obj.get(key, [])
    if not isinstance(raw, list):
        errors.append(f"SCHEMA_ERROR[{path}.{key}]: expected list, got {type(raw).__name__}")
        return []
    out: list[dict[str, Any]] = []
    for idx, item in enumerate(raw):
        if not isinstance(item, dict):
            errors.append(f"SCHEMA_ERROR[{path}.{key}[{idx}]]: expected object, got {type(item).__name__}")
        else:
            out.append(item)
    return out


def _vec3(obj: dict[str, Any], key: str, errors: list[str], path: str) -> list[float] | None:
    if key not in obj or obj[key] is None:
        return None
    raw = obj[key]
    if not isinstance(raw, list) or len(raw) != 3:
        errors.append(f"SCHEMA_ERROR[{path}.{key}]: expected 3-element numeric list")
        return None
    vec: list[float] = []
    for idx, v in enumerate(raw):
        fv = _to_finite_float(v)
        if fv is None:
            errors.append(f"SCHEMA_ERROR[{path}.{key}[{idx}]]: expected finite number")
            return None
        vec.append(fv)
    return vec


def _dot_cos(a: list[float], b: list[float]) -> float:
    na = math.sqrt(sum(x * x for x in a))
    nb = math.sqrt(sum(y * y for y in b))
    if na <= 1e-9 or nb <= 1e-9:
        return -1.0
    return sum(x * y for x, y in zip(a, b)) / (na * nb)


def audit_manifest(data: Any, rubric_text: str | None = None) -> list[str]:
    if not isinstance(data, dict):
        return ["SCHEMA_ERROR[root]: root manifest must be a JSON object"]
    errors: list[str] = []
    for section in ("release", "rendering", "assets", "audio"):
        if not isinstance(data.get(section), dict):
            errors.append(f"SCHEMA_ERROR[{section}]: missing required object section '{section}'")
    if errors:
        return errors

    rel = data["release"]
    rnd = data["rendering"]
    ast = data["assets"]
    aud = data["audio"]

    commercial = _bool_val(rel, "commercial", True, errors, "release")
    attr_bundled = _bool_val(rel, "attributionBundled", True, errors, "release")
    raw_regions = rel.get("targetRegions", ["GLOBAL"])
    if not isinstance(raw_regions, list) or not raw_regions or not all(isinstance(r, str) and r.strip() for r in raw_regions):
        errors.append("SCHEMA_ERROR[release.targetRegions]: expected non-empty strings list")
        regions: set[str] = {"GLOBAL"}
    else:
        regions = {r.strip().upper() for r in raw_regions}
    hits_eu_uk_kr = "GLOBAL" in regions or "WORLDWIDE" in regions or bool(regions & HUNYUAN3D_21_EXCLUDED_REGIONS)

    org_rev = _num(rel, "annualOrgRevenueUsd", 0.0, errors, "release")
    game_rev = _num(rel, "cumulativeTitleNetRevenueUsd", 0.0, errors, "release")
    worker_limit = _num(rel, "edgeWorkerMaxMiB", None, errors, "release")
    bundle_mib = _num(rel, "bundleSizeMiB", 0.0, errors, "release")
    if worker_limit is not None and bundle_mib is not None and bundle_mib > worker_limit:
        errors.append(
            f"WORKER_BUNDLE_OVERFLOW: bundleSizeMiB={bundle_mib:.2f} > edgeWorkerMaxMiB={worker_limit:.2f}"
        )

    # 1. Rendering, HDRLoader flipY, world-locked sun & multi-camera photometrics
    if _bool_val(rnd, "manualHdrDataTexture", False, errors, "rendering") and (
        rnd.get("hdrFlipY") is not True or rnd.get("hdrTextureType") != "HalfFloatType"
    ):
        errors.append("HDR_DATATEXTURE_CONTRACT: manual HDRLoader DataTexture requires hdrFlipY=true & HalfFloatType")
    if _bool_val(rnd, "cameraRelativeSun", False, errors, "rendering"):
        errors.append("CAMERA_RELATIVE_SUN_FORBIDDEN: directional sun light must be world-locked to skybox/HDRI")
    sky_sun = _vec3(rnd, "skySunDir", errors, "rendering")
    light_sun = _vec3(rnd, "directionalLightDir", errors, "rendering")
    if sky_sun is not None and light_sun is not None:
        cos_sun = _dot_cos(sky_sun, light_sun)
        if cos_sun < 0.98:
            errors.append(f"SUN_VECTOR_DESYNC: cos_sun={cos_sun:.4f} < 0.98 between sky/HDRI and DirectionalLight")
    matte_cov = _num(rnd, "matteTerrainCoverage", 0.0, errors, "rendering")
    global_ibl = _bool_val(rnd, "globalSceneEnvironment", False, errors, "rendering")
    if str(rnd.get("gpuBackend", "")).lower() == "swiftshader" and global_ibl and (matte_cov or 0.0) >= 0.5:
        errors.append(
            "SWIFTSHADER_GLOBAL_IBL_TIMEOUT_RISK: bind PMREM selectively to hero/structure materials on software CI"
        )
    vis_sel = _int_val(rnd, "visibleNativeSelects", 0, errors, "rendering")
    if vis_sel is not None and vis_sel > 0:
        errors.append(
            f"AT05_VISIBLE_NATIVE_FORM_HUD: visibleNativeSelects={vis_sel} (guard <details>:not([open]))"
        )
    for idx, cam in enumerate(_list_of_dicts(rnd, "cameras", errors, "rendering")):
        cid = str(cam.get("id", f"cam_{idx}"))
        p5 = _num(cam, "srgbP5", 999.0, errors, f"rendering.cameras[{idx}]")
        p95 = _num(cam, "srgbP95", 0.0, errors, f"rendering.cameras[{idx}]")
        if p5 is not None and p95 is not None and (p5 > 32.0 or (p95 - p5) < 95.0):
            errors.append(
                f"AT04_CAMERA_WASHOUT[{cid}]: srgbP5={p5:.2f} (<=32 req), span={p95 - p5:.2f} (>=95 req)"
            )

    # 2. Nano Banana PBR textures & 3D meshes / commercial licensing
    for idx, tex in enumerate(_list_of_dicts(ast, "pbrMaps", errors, "assets")):
        tid = str(tex.get("id", f"tex_{idx}"))
        tpath = f"assets.pbrMaps[{idx}]"
        if tex.get("role") == "normal":
            codec = str(tex.get("codec", "")).lower()
            bad_ratio = _num(tex, "badUnitNormalRatio", 0.0, errors, tpath)
            if codec in LOSSY_NORMAL_CODECS or (bad_ratio is not None and bad_ratio > 0.02):
                errors.append(
                    f"AT03_LOSSY_NORMAL[{tid}]: codec={codec}, badUnitNormalRatio={(bad_ratio or 0.0):.4f} (>0.02)"
                )
        if tex.get("source") == "nano-banana-2k":
            c_max = _num(tex, "cornerMaxLuma", 0.0, errors, tpath)
            p99 = _num(tex, "p99Luma", 255.0, errors, tpath)
            healed = _bool_val(tex, "watermarkHealedBeforeSeam", False, errors, tpath)
            if c_max is not None and p99 is not None and c_max > p99 + 16.0 and not healed:
                errors.append(f"NB_CORNER_WATERMARK_UNHEALED[{tid}]: heal bottom-right 180x180 before C1 seam closure")
            long_tile = _bool_val(tex, "longStraightTiling", False, errors, tpath)
            delight_exp = _num(tex, "delightExponent", 1.0, errors, tpath)
            if long_tile and delight_exp is not None and delight_exp < 0.85:
                errors.append(f"NB_CONCENTRIC_RIPPLE_RISK[{tid}]: long-straight tiling requires high-pass delight >=0.85")

    for idx, mesh in enumerate(_list_of_dicts(ast, "meshes", errors, "assets")):
        mid = str(mesh.get("id", f"mesh_{idx}"))
        mpath = f"assets.meshes[{idx}]"
        role = str(mesh.get("role", ""))
        src = str(mesh.get("geometrySource", ""))
        prov = str(mesh.get("provider", "")).lower()
        lic = str(mesh.get("license", "")).upper()
        if role in CLOSEUP_ROLES and src in FORBIDDEN_CLOSEUP_SOURCES:
            errors.append(f"PROCEDURAL_CLOSEUP_CEILING[{mid}]: role={role} forbids {src} (caps at 4.5-5.8/10 FAIL)")
        if lic == "CC-BY-4.0":
            if not _bool_val(mesh, "trademarkNodesStripped", False, errors, mpath):
                errors.append(f"TRADEMARK_NODE_LEAK[{mid}]: CC-BY-4.0 mesh must strip license-plate/emblem nodes")
            if not attr_bundled:
                errors.append(f"ATTRIBUTION_MISSING[{mid}]: CC-BY-4.0 requires attribution in THIRD_PARTY_NOTICES")
        if commercial:
            if prov == "hunyuan3d-2.1" and hits_eu_uk_kr:
                errors.append(f"LICENSE_TERRITORY_FORBIDDEN[{mid}]: Hunyuan3D-2.1 excludes all EU-27 states, UK, and KR")
            if prov == "trellis.2" and not _bool_val(mesh, "nonCommercialBakeReplaced", False, errors, mpath):
                errors.append(
                    f"NON_COMMERCIAL_BAKE_DEPENDENCY[{mid}]: TRELLIS.2 default to_glb uses nvdiffrast + RMBG-2.0 CC-BY-NC"
                )
            if prov in {"meshy-free", "tripo-free"}:
                errors.append(f"FREE_TIER_3D_COMMERCIAL_BLOCK[{mid}]: {prov} forbids closed commercial release without paid tier")

    # 3. Audio assets & slot / licensing gates
    for idx, clip in enumerate(_list_of_dicts(aud, "clips", errors, "audio")):
        aid = str(clip.get("id", f"clip_{idx}"))
        apath = f"audio.clips[{idx}]"
        prov = str(clip.get("provider", "")).lower()
        dur = _num(clip, "durationSec", 0.0, errors, apath)
        slot = _num(clip, "slotWidthSec", 0.0, errors, apath)
        if dur is not None and slot is not None and slot > 0.0 and dur < slot:
            errors.append(f"AUDIO_SLOT_UNDERRUN_NAN[{aid}]: durationSec={dur:.3f} < slotWidthSec={slot:.3f}")
        if commercial:
            if prov in {"mmaudio-pretrained", "yue2-3b"}:
                errors.append(f"NON_COMMERCIAL_WEIGHTS_CC_BY_NC[{aid}]: {prov} pretrained weights are CC-BY-NC 4.0")
            if prov == "udio" and not _bool_val(clip, "verifiedLicensedExport", False, errors, apath):
                errors.append(f"UDIO_DOWNLOAD_DISABLED[{aid}]: Udio audio downloads disabled without verified export")
            ent_lic = _bool_val(clip, "enterpriseLicense", False, errors, apath)
            if prov == "stable-audio-3.0-large" and not ent_lic:
                errors.append(f"STABLE_AUDIO_LARGE_EXCLUDED[{aid}]: 3.0 Large is excluded from free Core Models list")
            if prov in {"stable-audio-3.0-small", "stable-audio-3.0-medium", "stable-audio-open-1.0"}:
                if org_rev is not None and org_rev >= 1_000_000.0 and not ent_lic:
                    errors.append(f"REVENUE_CAP_EXCEEDED[{aid}]: Stability Community License requires org revenue < $1M")
            if prov == "elevenlabs-music-indie" and (
                (org_rev is not None and org_rev >= 1_000_000.0) or (game_rev is not None and game_rev >= 500_000.0)
            ):
                errors.append(f"ELEVEN_MUSIC_INDIE_CAP[{aid}]: exceeds $500k title or $1M entity game net revenue cap")

    # 4. Blind-eval payload & rubric anti-truncation gate
    if "blindEval" in data and data["blindEval"] is not None:
        be = data["blindEval"]
        if not isinstance(be, dict):
            errors.append("SCHEMA_ERROR[blindEval]: expected object")
        else:
            payload_bytes = _int_val(be, "telemetryPayloadBytes", 0, errors, "blindEval")
            if payload_bytes is not None and payload_bytes > 6144:
                errors.append(f"BLIND_EVAL_PAYLOAD_TOO_LARGE: {payload_bytes} bytes > 6144-byte compact cap")
    if rubric_text is not None:
        stripped = [ln.strip() for ln in rubric_text.splitlines() if ln.strip()]
        if any(ln in {"[", "]"} or ln.startswith("[{") for ln in stripped):
            errors.append("BLIND_EVAL_RUBRIC_JSON_BRACKET: @rubric file must use plain '- ' single-line bullets")
        if not any(ln.startswith("- ") for ln in stripped):
            errors.append("BLIND_EVAL_RUBRIC_EMPTY: @rubric file contains no '- ' bullet criteria")
    return errors


def _expect(cond: bool, msg: str) -> None:
    if not cond:
        raise RuntimeError(f"SELFTEST_ASSERTION_FAILED: {msg}")


def run_selftest() -> int:
    good_manifest = {
        "release": {
            "commercial": True,
            "attributionBundled": True,
            "targetRegions": ["US", "IT", "UK", "KR", "JP"],
            "annualOrgRevenueUsd": 180_000,
            "cumulativeTitleNetRevenueUsd": 90_000,
            "edgeWorkerMaxMiB": 10.0,
            "bundleSizeMiB": 9.76,
        },
        "rendering": {
            "gpuBackend": "angle-d3d11-rtx5070",
            "manualHdrDataTexture": True,
            "hdrFlipY": True,
            "hdrTextureType": "HalfFloatType",
            "cameraRelativeSun": False,
            "skySunDir": [-0.233, 0.122, -0.965],
            "directionalLightDir": [-0.232, 0.284, -0.930],
            "globalSceneEnvironment": True,
            "matteTerrainCoverage": 0.45,
            "visibleNativeSelects": 0,
            "cameras": [
                {"id": "front-chase", "srgbP5": 16.57, "srgbP95": 192.0},
                {"id": "coast-full-bend-backlit", "srgbP5": 18.2, "srgbP95": 176.4},
            ],
        },
        "assets": {
            "pbrMaps": [
                {
                    "id": "asphalt",
                    "source": "nano-banana-2k",
                    "role": "normal",
                    "codec": "vp8l_lossless_2lsb",
                    "badUnitNormalRatio": 0.0,
                    "cornerMaxLuma": 215,
                    "p99Luma": 171,
                    "watermarkHealedBeforeSeam": True,
                    "longStraightTiling": True,
                    "delightExponent": 0.98,
                }
            ],
            "meshes": [
                {
                    "id": "car_concept_body",
                    "role": "vehicle",
                    "geometrySource": "quantized_glb_16bit",
                    "provider": "khronos-carconcept",
                    "license": "CC-BY-4.0",
                    "trademarkNodesStripped": True,
                },
                {
                    "id": "coast_rock_09",
                    "role": "hero_landmark",
                    "geometrySource": "photogrammetry_glb_16bit",
                    "provider": "polyhaven",
                    "license": "CC0-1.0",
                },
            ],
        },
        "audio": {
            "clips": [
                {"id": "footstep_concrete", "provider": "cc0-foley", "durationSec": 1.0, "slotWidthSec": 0.5},
                {"id": "coast_theme_bgm", "provider": "ace-step-1.5", "durationSec": 96.0, "slotWidthSec": 0.0},
                {"id": "courtyard_wind", "provider": "stable-audio-3.0-medium", "durationSec": 45.0, "slotWidthSec": 0.0},
            ]
        },
        "blindEval": {"telemetryPayloadBytes": 4280},
    }
    good_rubric = "- C1: World-metre PBR relief without stretched stickers\n- C2: Sculpted quantized GLB silhouettes\n"
    _expect(audit_manifest(good_manifest, good_rubric) == [], "valid 3A hybrid manifest must pass with 0 errors")

    # Trap suite 1: Star-Rush pitfalls (VP8 lossy normal, backlit washout, camera-rel sun, ripple, loft car, >10MiB, flipY, CC-BY)
    star_trap = json.loads(json.dumps(good_manifest))
    star_trap["release"]["bundleSizeMiB"] = 13.59
    star_trap["release"]["attributionBundled"] = False
    star_trap["rendering"]["hdrFlipY"] = False
    star_trap["rendering"]["cameraRelativeSun"] = True
    star_trap["rendering"]["directionalLightDir"] = [0.85, 0.20, 0.48]
    star_trap["rendering"]["cameras"][1] = {"id": "coast-full-bend-backlit", "srgbP5": 24.0, "srgbP95": 78.5}
    star_trap["assets"]["pbrMaps"][0]["codec"] = "vp8_lossy"
    star_trap["assets"]["pbrMaps"][0]["badUnitNormalRatio"] = 0.0581
    star_trap["assets"]["pbrMaps"][0]["delightExponent"] = 0.65
    star_trap["assets"]["meshes"][0]["geometrySource"] = "procedural_loft"
    star_trap["assets"]["meshes"][0]["trademarkNodesStripped"] = False
    star_errs = audit_manifest(star_trap, good_rubric)
    for code in (
        "WORKER_BUNDLE_OVERFLOW",
        "HDR_DATATEXTURE_CONTRACT",
        "CAMERA_RELATIVE_SUN_FORBIDDEN",
        "SUN_VECTOR_DESYNC",
        "AT04_CAMERA_WASHOUT",
        "AT03_LOSSY_NORMAL",
        "NB_CONCENTRIC_RIPPLE_RISK",
        "PROCEDURAL_CLOSEUP_CEILING",
        "TRADEMARK_NODE_LEAK",
        "ATTRIBUTION_MISSING",
    ):
        _expect(any(code in e for e in star_errs), f"Star-Rush trap must detect {code}, got {star_errs}")

    # Trap suite 2: FPS-LIke & MOBA-Like pitfalls (kitbash operator, unhealed watermark, 1.4MB payload, SwiftShader IBL, <details> select)
    fps_moba_trap = json.loads(json.dumps(good_manifest))
    fps_moba_trap["rendering"]["gpuBackend"] = "swiftshader"
    fps_moba_trap["rendering"]["matteTerrainCoverage"] = 0.85
    fps_moba_trap["rendering"]["visibleNativeSelects"] = 2
    fps_moba_trap["assets"]["pbrMaps"][0]["watermarkHealedBeforeSeam"] = False
    fps_moba_trap["assets"]["meshes"][0] = {
        "id": "operator_mannequin",
        "role": "character",
        "geometrySource": "primitive_kitbash",
        "provider": "procedural",
        "license": "MIT",
    }
    fps_moba_trap["blindEval"]["telemetryPayloadBytes"] = 1_468_006
    fm_errs = audit_manifest(fps_moba_trap, "[\n  {\"id\": \"C1\"}\n]")
    for code in (
        "SWIFTSHADER_GLOBAL_IBL_TIMEOUT_RISK",
        "AT05_VISIBLE_NATIVE_FORM_HUD",
        "NB_CORNER_WATERMARK_UNHEALED",
        "PROCEDURAL_CLOSEUP_CEILING",
        "BLIND_EVAL_PAYLOAD_TOO_LARGE",
        "BLIND_EVAL_RUBRIC_JSON_BRACKET",
        "BLIND_EVAL_RUBRIC_EMPTY",
    ):
        _expect(any(code in e for e in fm_errs), f"FPS/MOBA trap must detect {code}, got {fm_errs}")

    # Trap suite 3: Complete 2026 3D/Audio commercial licensing (incl. non-DE/FR EU state IT/NL, YuE2-3B, Udio, ElevenLabs, Large, Free 3D)
    lic_trap = json.loads(json.dumps(good_manifest))
    lic_trap["release"]["targetRegions"] = ["IT", "NL"]
    lic_trap["release"]["annualOrgRevenueUsd"] = 1_250_000
    lic_trap["release"]["cumulativeTitleNetRevenueUsd"] = 620_000
    lic_trap["assets"]["meshes"] = [
        {"id": "prop_eu", "role": "hero_landmark", "geometrySource": "glb", "provider": "hunyuan3d-2.1", "license": "CUSTOM"},
        {"id": "prop_tr", "role": "vehicle", "geometrySource": "glb", "provider": "trellis.2", "license": "MIT"},
        {"id": "prop_mf", "role": "character", "geometrySource": "glb", "provider": "meshy-free", "license": "CC-BY"},
    ]
    lic_trap["audio"]["clips"] = [
        {"id": "step_short", "provider": "cc0", "durationSec": 0.4, "slotWidthSec": 0.5},
        {"id": "foley_mm", "provider": "mmaudio-pretrained", "durationSec": 8.0, "slotWidthSec": 0.0},
        {"id": "vocal_yue", "provider": "yue2-3b", "durationSec": 30.0, "slotWidthSec": 0.0},
        {"id": "song_udio", "provider": "udio", "durationSec": 45.0, "slotWidthSec": 0.0},
        {"id": "bgm_large", "provider": "stable-audio-3.0-large", "durationSec": 60.0, "slotWidthSec": 0.0},
        {"id": "bgm_rev", "provider": "stable-audio-3.0-medium", "durationSec": 60.0, "slotWidthSec": 0.0},
        {"id": "bgm_el", "provider": "elevenlabs-music-indie", "durationSec": 60.0, "slotWidthSec": 0.0},
    ]
    lic_errs = audit_manifest(lic_trap, good_rubric)
    for code in (
        "LICENSE_TERRITORY_FORBIDDEN[prop_eu]",
        "NON_COMMERCIAL_BAKE_DEPENDENCY[prop_tr]",
        "FREE_TIER_3D_COMMERCIAL_BLOCK[prop_mf]",
        "AUDIO_SLOT_UNDERRUN_NAN[step_short]",
        "NON_COMMERCIAL_WEIGHTS_CC_BY_NC[foley_mm]",
        "NON_COMMERCIAL_WEIGHTS_CC_BY_NC[vocal_yue]",
        "UDIO_DOWNLOAD_DISABLED[song_udio]",
        "STABLE_AUDIO_LARGE_EXCLUDED[bgm_large]",
        "REVENUE_CAP_EXCEEDED[bgm_rev]",
        "ELEVEN_MUSIC_INDIE_CAP[bgm_el]",
    ):
        _expect(any(code in e for e in lic_errs), f"Licensing trap must detect {code}, got {lic_errs}")
    _expect(len(EU_27_CODES) == 27, f"EU_27_CODES must have 27 members, got {len(EU_27_CODES)}")
    for rc in ("IT", "NL", "EL", "EU", "EEA", "UK", "GB", "KR"):
        reg_probe = json.loads(json.dumps(good_manifest))
        reg_probe["release"]["targetRegions"] = [rc]
        reg_probe["assets"]["meshes"] = [{"id": "prop_eu", "role": "hero_landmark", "geometrySource": "glb", "provider": "hunyuan3d-2.1", "license": "CUSTOM"}]
        _expect(any("LICENSE_TERRITORY_FORBIDDEN[prop_eu]" in e for e in audit_manifest(reg_probe, good_rubric)), f"Region {rc} must block Hunyuan3D-2.1")

    # Trap suite 4: Missing / corrupted / malformed field-type regressions (all exit 2 cleanly without uncaught traceback)
    _expect(any("SCHEMA_ERROR" in e for e in audit_manifest([])), "non-dict root must fail schema check")
    _expect(any("SCHEMA_ERROR" in e for e in audit_manifest({"release": {}})), "missing sections must fail schema check")
    type_bad = json.loads(json.dumps(good_manifest))
    type_bad["release"]["bundleSizeMiB"] = "not-a-number"
    type_bad["release"]["targetRegions"] = []
    type_bad["release"]["annualOrgRevenueUsd"] = 10**400
    type_bad["rendering"]["visibleNativeSelects"] = True
    type_bad["rendering"]["cameras"] = ["not-a-dict"]
    type_bad["rendering"]["skySunDir"] = ["bad", 0.0, 1.0]
    type_bad["rendering"]["directionalLightDir"] = [10**400, 0.0, 1.0]
    type_errs = audit_manifest(type_bad, good_rubric)
    _expect(sum("SCHEMA_ERROR" in e for e in type_errs) >= 7, f"malformed field types must yield >=7 SCHEMA_ERRORs: {type_errs}")

    with tempfile.TemporaryDirectory() as tmp:
        bad_json = Path(tmp) / "broken.json"
        bad_json.write_text("{not-valid-json", encoding="utf-8")
        bad_types_json = Path(tmp) / "bad_types.json"
        bad_types_json.write_text(json.dumps(type_bad), encoding="utf-8")
        missing_json = Path(tmp) / "missing.json"
        _expect(run_cli_file(missing_json, None) == 2, "missing manifest file must exit 2")
        _expect(run_cli_file(bad_json, None) == 2, "corrupted JSON file must exit 2")
        _expect(run_cli_file(bad_types_json, None) == 2, "schema/type-invalid manifest must exit 2")

    print(
        json.dumps(
            {
                "selftest": "PASS",
                "eu27Count": len(EU_27_CODES),
                "verifiedSuites": [
                    "valid_3a_hybrid_pass",
                    "star_rush_vp8_backlit_loft_ccby_traps",
                    "fps_moba_watermark_kitbash_swiftshader_hud_traps",
                    "licensing_2026_eu27_3d_audio_and_slot_nan_traps",
                    "missing_corrupted_and_type_invalid_exit2_regressions",
                ],
            },
            ensure_ascii=False,
        )
    )
    return 0


def run_cli_file(manifest_path: Path, rubric_path: Path | None) -> int:
    try:
        payload = json.loads(manifest_path.read_text(encoding="utf-8"))
        rubric_text = rubric_path.read_text(encoding="utf-8") if rubric_path is not None else None
    except (OSError, UnicodeError, json.JSONDecodeError) as exc:
        print(f"AAA_PIPELINE_INPUT_ERROR: {exc}", file=sys.stderr)
        return 2
    errs = audit_manifest(payload, rubric_text)
    if errs:
        has_schema_err = any(err.startswith("SCHEMA_ERROR") for err in errs)
        for err in errs:
            print(f"AAA_PIPELINE_GATE_FAIL: {err}", file=sys.stderr)
        return 2 if has_schema_err else 1
    print("AAA_PIPELINE_GATE_OK: 3A geometry, Nano Banana PBR/HDRI, 2026 3D/audio licensing & blind-eval budget passed.")
    return 0


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("manifest", nargs="?", type=Path, help="Path to AAA rebuild & asset/audio pipeline manifest JSON")
    ap.add_argument("--rubric", type=Path, default=None, help="Optional plain-text '- ' bullet rubric file")
    ap.add_argument("--selftest", action="store_true", help="Run 5 deterministic regression suites")
    args = ap.parse_args()
    if args.selftest:
        return run_selftest()
    if args.manifest is None:
        ap.error("Provide manifest JSON path or --selftest")
    return run_cli_file(args.manifest, args.rubric)


if __name__ == "__main__":
    raise SystemExit(main())
