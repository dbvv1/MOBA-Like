#!/usr/bin/env python3
"""Zero-dependency dynamic GLB 16-bit quantizer, trademark cleaner & AAA offline gate CLI."""
from __future__ import annotations

import argparse
import copy
import json
import math
from pathlib import Path
import re
import struct
import sys
import tempfile
from typing import Any

MAX_GLB_BYTES = 64 << 20
EU_27_CODES = {
    "AT", "BE", "BG", "HR", "CY", "CZ", "DK", "EE", "FI", "FR", "DE", "GR", "HU",
    "IE", "IT", "LV", "LT", "LU", "MT", "NL", "PL", "PT", "RO", "SK", "SI", "ES", "SE",
}
HUNYUAN3D_21_EXCLUDED_REGIONS = EU_27_CODES | {"EL", "EU", "EEA", "UK", "GB", "KR"}
TRELLIS2_NC_DEPS = {"nvdiffrast", "nvdiffrec", "rmbg-2.0", "briaai/rmbg-2.0", "cubvh", "cumesh_cubvh"}
TRADEMARK_RE = re.compile(
    r"(?:^|[^a-z0-9])(trademark|brand_logo|car_logo|logo_badge|badge_logo|emblem|hood_ornament|license_plate|number_plate|reg_plate|manufacturer_badge)(?:$|[^a-z0-9])",
    re.I,
)
MIXAMO_CORE = {"hips", "spine", "head", "leftupleg", "rightupleg", "leftarm", "rightarm"}
UE5_CORE = {"pelvis", "spine_01", "head", "thigh_l", "thigh_r", "upperarm_l", "upperarm_r"}
WEAPON_SOCKETS = ("Muzzle_Socket", "Sight_Aim_Socket", "Grip_R_Socket", "Mag_Grab_Socket")
ROLE_MIN_TRIS = {"character": 4000, "fp_weapon": 4000, "vehicle": 8000, "landmark": 2000, "static": 12}
CLOSEUP_PROFILES = {"character", "fp_weapon", "vehicle", "landmark"}
TEXTURE_REQUIRED_PROFILES = {"character", "fp_weapon", "vehicle"}
COMP_BYTES = {5120: 1, 5121: 1, 5122: 2, 5123: 2, 5125: 4, 5126: 4}
COMP_FMT = {5120: "b", 5121: "B", 5122: "h", 5123: "H", 5125: "I", 5126: "f"}
TYPE_ARITY = {"SCALAR": 1, "VEC2": 2, "VEC3": 3, "VEC4": 4, "MAT2": 4, "MAT3": 9, "MAT4": 16}


class SchemaInputError(ValueError):
    """Raised on CLI usage, malformed JSON/GLB schema, or type violations (exit code 2)."""


def _is_int(val: Any) -> bool:
    return isinstance(val, int) and not isinstance(val, bool)


def _to_finite_float(val: Any) -> float | None:
    if isinstance(val, bool) or not isinstance(val, (int, float)):
        return None
    try:
        fval = float(val)
    except OverflowError:
        return None
    return fval if math.isfinite(fval) else None


def _no_dup_pairs(pairs: list[tuple[str, Any]]) -> dict[str, Any]:
    out: dict[str, Any] = {}
    for k, v in pairs:
        if k in out:
            raise ValueError(f"duplicate JSON key: {k}")
        out[k] = v
    return out


def _strict_json_loads(raw: bytes) -> Any:
    return json.loads(
        raw.decode("utf-8"),
        parse_constant=lambda tok: (_ for _ in ()).throw(ValueError(f"non-finite JSON constant: {tok}")),
        parse_float=lambda tok: float(tok) if math.isfinite(float(tok)) else (_ for _ in ()).throw(ValueError(tok)),
        object_pairs_hook=_no_dup_pairs,
    )


def _read_bounded_file(path: Path, max_bytes: int = MAX_GLB_BYTES) -> bytes:
    if not path.is_file() or path.is_symlink():
        raise SchemaInputError(f"NOT_A_REGULAR_FILE: {path.name}")
    if path.stat().st_size > max_bytes:
        raise SchemaInputError(f"FILE_EXCEEDS_MAX_SCAN_BYTES: {path.name}")
    data = path.read_bytes()
    if len(data) > max_bytes:
        raise SchemaInputError(f"FILE_EXCEEDS_MAX_SCAN_BYTES: {path.name}")
    return data


def _dequant(raw: float, ct: int, norm: bool) -> float:
    if not norm or ct == 5126:
        return float(raw)
    if ct == 5120:
        return max(raw / 127.0, -1.0)
    if ct == 5121:
        return raw / 255.0
    if ct == 5122:
        return max(raw / 32767.0, -1.0)
    if ct == 5123:
        return raw / 65535.0
    return float(raw)


def _canon_bone(name: str) -> str:
    low = name.lower().strip()
    for pfx in ("mixamorig:", "mixamorig_", "bip01_", "def-", "cc_base_"):
        if low.startswith(pfx):
            low = low[len(pfx) :]
    return low


def _mat4_identity() -> list[list[float]]:
    return [[1.0 if r == c else 0.0 for c in range(4)] for r in range(4)]


def _mat4_mul(a: list[list[float]], b: list[list[float]]) -> list[list[float]]:
    return [[sum(a[r][k] * b[k][c] for k in range(4)) for c in range(4)] for r in range(4)]


def _mat4_det3(m: list[list[float]]) -> float:
    return (
        m[0][0] * (m[1][1] * m[2][2] - m[1][2] * m[2][1])
        - m[0][1] * (m[1][0] * m[2][2] - m[1][2] * m[2][0])
        + m[0][2] * (m[1][0] * m[2][1] - m[1][1] * m[2][0])
    )


def _mat4_det4(m: list[list[float]]) -> float:
    def _d3(rows: tuple[int, int, int], cols: tuple[int, int, int]) -> float:
        r0, r1, r2 = rows
        c0, c1, c2 = cols
        return (
            m[r0][c0] * (m[r1][c1] * m[r2][c2] - m[r1][c2] * m[r2][c1])
            - m[r0][c1] * (m[r1][c0] * m[r2][c2] - m[r1][c2] * m[r2][c0])
            + m[r0][c2] * (m[r1][c0] * m[r2][c1] - m[r1][c1] * m[r2][c0])
        )

    return (
        m[0][0] * _d3((1, 2, 3), (1, 2, 3))
        - m[0][1] * _d3((1, 2, 3), (0, 2, 3))
        + m[0][2] * _d3((1, 2, 3), (0, 1, 3))
        - m[0][3] * _d3((1, 2, 3), (0, 1, 2))
    )


def _mat4_from_col_major(cm: list[float]) -> list[list[float]]:
    return [[cm[c * 4 + r] for c in range(4)] for r in range(4)]


def _mat4_to_col_major(m: list[list[float]]) -> list[float]:
    return [m[r][c] for c in range(4) for r in range(4)]


def _node_local_mat4(nd: dict[str, Any], ni: int, viols: list[str]) -> list[list[float]]:
    if "matrix" in nd:
        raw_m = nd["matrix"]
        if not isinstance(raw_m, list) or len(raw_m) != 16:
            viols.append(f"INVALID_NODE_MATRIX:{ni}")
            return _mat4_identity()
        vals = [_to_finite_float(x) for x in raw_m]
        if any(v is None for v in vals):
            viols.append(f"NON_FINITE_NODE_MATRIX:{ni}")
            return _mat4_identity()
        mat = _mat4_from_col_major([float(v) for v in vals if v is not None])
        if abs(_mat4_det3(mat)) <= 1e-8:
            viols.append(f"SINGULAR_NODE_TRANSFORM:{ni}")
        return mat

    tx, ty, tz = 0.0, 0.0, 0.0
    if "translation" in nd:
        tr = nd["translation"]
        if not isinstance(tr, list) or len(tr) != 3 or any(_to_finite_float(x) is None for x in tr):
            viols.append(f"INVALID_NODE_TRANSLATION:{ni}")
        else:
            tx, ty, tz = float(tr[0]), float(tr[1]), float(tr[2])

    qx, qy, qz, qw = 0.0, 0.0, 0.0, 1.0
    if "rotation" in nd:
        rt = nd["rotation"]
        if not isinstance(rt, list) or len(rt) != 4 or any(_to_finite_float(x) is None for x in rt):
            viols.append(f"INVALID_NODE_ROTATION:{ni}")
        else:
            qx, qy, qz, qw = float(rt[0]), float(rt[1]), float(rt[2]), float(rt[3])
            nrm = math.sqrt(qx * qx + qy * qy + qz * qz + qw * qw)
            if abs(nrm - 1.0) > 1e-3 or nrm <= 1e-8:
                viols.append(f"NON_UNIT_ROTATION_QUATERNION:{ni}")
            if nrm > 1e-8:
                qx, qy, qz, qw = qx / nrm, qy / nrm, qz / nrm, qw / nrm

    sx, sy, sz = 1.0, 1.0, 1.0
    if "scale" in nd:
        sc = nd["scale"]
        if not isinstance(sc, list) or len(sc) != 3 or any(_to_finite_float(x) is None for x in sc):
            viols.append(f"INVALID_NODE_SCALE:{ni}")
        else:
            sx, sy, sz = float(sc[0]), float(sc[1]), float(sc[2])
            if abs(sx * sy * sz) <= 1e-8:
                viols.append(f"SINGULAR_NODE_TRANSFORM:{ni}")

    r00 = 1.0 - 2.0 * (qy * qy + qz * qz)
    r01 = 2.0 * (qx * qy - qw * qz)
    r02 = 2.0 * (qx * qz + qw * qy)
    r10 = 2.0 * (qx * qy + qw * qz)
    r11 = 1.0 - 2.0 * (qx * qx + qz * qz)
    r12 = 2.0 * (qy * qz - qw * qx)
    r20 = 2.0 * (qx * qz - qw * qy)
    r21 = 2.0 * (qy * qz + qw * qx)
    r22 = 1.0 - 2.0 * (qx * qx + qy * qy)
    return [
        [r00 * sx, r01 * sy, r02 * sz, tx],
        [r10 * sx, r11 * sy, r12 * sz, ty],
        [r20 * sx, r21 * sy, r22 * sz, tz],
        [0.0, 0.0, 0.0, 1.0],
    ]


def _transform_pt(m: list[list[float]], p: tuple[float, float, float]) -> tuple[float, float, float]:
    return (
        m[0][0] * p[0] + m[0][1] * p[1] + m[0][2] * p[2] + m[0][3],
        m[1][0] * p[0] + m[1][1] * p[1] + m[1][2] * p[2] + m[1][3],
        m[2][0] * p[0] + m[2][1] * p[1] + m[2][2] * p[2] + m[2][3],
    )


def _transform_dir(m: list[list[float]], n: tuple[float, float, float]) -> tuple[float, float, float]:
    nx = m[0][0] * n[0] + m[0][1] * n[1] + m[0][2] * n[2]
    ny = m[1][0] * n[0] + m[1][1] * n[1] + m[1][2] * n[2]
    nz = m[2][0] * n[0] + m[2][1] * n[1] + m[2][2] * n[2]
    ln = math.sqrt(nx * nx + ny * ny + nz * nz)
    return (nx / ln, ny / ln, nz / ln) if ln > 1e-9 else (0.0, 1.0, 0.0)


def _parse_glb(data: bytes) -> tuple[dict[str, Any], bytes, list[str]]:
    viols: list[str] = []
    if len(data) < 20:
        return {}, b"", ["TRUNCATED_GLB_HEADER"]
    magic, ver, total_len = struct.unpack("<4sII", data[:12])
    if magic != b"glTF" or ver != 2 or total_len != len(data):
        return {}, b"", ["INVALID_GLB_HEADER"]
    c0_len, c0_type = struct.unpack("<II", data[12:20])
    if c0_type != 0x4E4F534A or (c0_len % 4) != 0 or 20 + c0_len > len(data):
        return {}, b"", ["INVALID_GLB_JSON_CHUNK"]
    try:
        gltf = _strict_json_loads(data[20 : 20 + c0_len])
    except (UnicodeDecodeError, ValueError, RecursionError) as exc:
        return {}, b"", [f"INVALID_GLB_JSON:{type(exc).__name__}"]
    if not isinstance(gltf, dict):
        return {}, b"", ["GLB_JSON_NOT_OBJECT"]
    pos = 20 + c0_len
    bin_blob = b""
    if pos < len(data):
        if pos + 8 > len(data):
            viols.append("TRUNCATED_GLB_BIN_HEADER")
        else:
            blen, btype = struct.unpack("<II", data[pos : pos + 8])
            if btype != 0x004E4942 or (blen % 4) != 0 or pos + 8 + blen != len(data):
                viols.append("INVALID_GLB_BIN_CHUNK")
            else:
                bin_blob = data[pos + 8 : pos + 8 + blen]
    return gltf, bin_blob, viols


def _build_glb_bytes(gltf: dict[str, Any], bin_blob: bytes) -> bytes:
    jb = json.dumps(gltf, separators=(",", ":"), ensure_ascii=False).encode("utf-8")
    jb += b" " * ((4 - (len(jb) % 4)) % 4)
    bb = bin_blob + b"\x00" * ((4 - (len(bin_blob) % 4)) % 4)
    total = 12 + 8 + len(jb) + (8 + len(bb) if bb else 0)
    out = bytearray(struct.pack("<4sII", b"glTF", 2, total))
    out.extend(struct.pack("<II", len(jb), 0x4E4F534A))
    out.extend(jb)
    if bb:
        out.extend(struct.pack("<II", len(bb), 0x004E4942))
        out.extend(bb)
    return bytes(out)


def audit_manifest_licensing(manifest: Any) -> tuple[list[str], list[str]]:
    """Returns (schema_errors, policy_violations)."""
    if not isinstance(manifest, dict):
        return ["SCHEMA_ERROR[manifest]: root must be a JSON object"], []
    schema_errs: list[str] = []
    viols: list[str] = []
    rel = manifest.get("release")
    assets = manifest.get("assets")
    if not isinstance(rel, dict):
        schema_errs.append("SCHEMA_ERROR[release]: missing required object 'release'")
    if not isinstance(assets, list) or not assets:
        schema_errs.append("SCHEMA_ERROR[assets]: expected non-empty list of asset records")
    if schema_errs:
        return schema_errs, []

    commercial = rel.get("commercial", True)
    if not isinstance(commercial, bool):
        schema_errs.append("SCHEMA_ERROR[release.commercial]: expected boolean")
        commercial = True
    attr_bundled = rel.get("attributionBundled", True)
    if not isinstance(attr_bundled, bool):
        schema_errs.append("SCHEMA_ERROR[release.attributionBundled]: expected boolean")
        attr_bundled = True
    raw_regions = rel.get("targetRegions")
    if not isinstance(raw_regions, list) or not raw_regions or not all(isinstance(r, str) and r.strip() for r in raw_regions):
        schema_errs.append("SCHEMA_ERROR[release.targetRegions]: expected non-empty list of region codes")
        regions: set[str] = {"GLOBAL"}
    else:
        regions = {r.strip().upper() for r in raw_regions}

    expected_mau = 0.0
    if "expectedMau" in rel and rel["expectedMau"] is not None:
        fm = _to_finite_float(rel["expectedMau"])
        if fm is None or fm < 0.0:
            schema_errs.append("SCHEMA_ERROR[release.expectedMau]: expected non-negative finite number")
        else:
            expected_mau = fm

    worker_max = None
    if "edgeWorkerMaxMiB" in rel and rel["edgeWorkerMaxMiB"] is not None:
        wm = _to_finite_float(rel["edgeWorkerMaxMiB"])
        if wm is None or wm <= 0.0:
            schema_errs.append("SCHEMA_ERROR[release.edgeWorkerMaxMiB]: expected positive finite number")
        else:
            worker_max = wm
    bundle_mib = 0.0
    if "bundleSizeMiB" in rel and rel["bundleSizeMiB"] is not None:
        bm = _to_finite_float(rel["bundleSizeMiB"])
        if bm is None or bm < 0.0:
            schema_errs.append("SCHEMA_ERROR[release.bundleSizeMiB]: expected non-negative finite number")
        else:
            bundle_mib = bm

    if schema_errs:
        return schema_errs, []

    if worker_max is not None and bundle_mib > worker_max:
        viols.append(f"WORKER_BUNDLE_OVERFLOW:{bundle_mib:.2f}>{worker_max:.2f}")

    hits_eu_uk_kr = "GLOBAL" in regions or "WORLDWIDE" in regions or bool(regions & HUNYUAN3D_21_EXCLUDED_REGIONS)

    for idx, item in enumerate(assets):
        if not isinstance(item, dict):
            schema_errs.append(f"SCHEMA_ERROR[assets[{idx}]]: expected object")
            continue
        aid = item.get("id")
        prov = item.get("provider")
        lic = item.get("license")
        if not (isinstance(aid, str) and aid.strip() and isinstance(prov, str) and prov.strip() and isinstance(lic, str) and lic.strip()):
            schema_errs.append(f"SCHEMA_ERROR[assets[{idx}]]: id, provider, and license must be non-empty strings")
            continue
        p_low = prov.strip().lower()
        l_up = lic.strip().upper()
        tier = str(item.get("tier", "paid")).strip().lower()

        for bkey in ("trademarkNodesStripped", "textureBaked", "mitReplacementStack", "tencentEnterpriseApproval", "usedForAiTraining"):
            if bkey in item and item[bkey] is not None and not isinstance(item[bkey], bool):
                schema_errs.append(f"SCHEMA_ERROR[assets[{idx}].{bkey}]: expected boolean")

        nc_deps_raw = item.get("nonCommercialDepsUsed", [])
        if not isinstance(nc_deps_raw, list) or not all(isinstance(d, str) for d in nc_deps_raw):
            schema_errs.append(f"SCHEMA_ERROR[assets[{idx}].nonCommercialDepsUsed]: expected string list")
            continue
        nc_deps = {d.strip().lower() for d in nc_deps_raw if d.strip()}

        if "hunyuan3d-2.1" in p_low or "HUNYUAN3D-2.1" in l_up:
            if hits_eu_uk_kr:
                viols.append(f"HUNYUAN3D_21_REGION_FORBIDDEN:{aid}")
            if expected_mau > 1_000_000 and item.get("tencentEnterpriseApproval") is not True:
                viols.append(f"HUNYUAN3D_21_MAU_APPROVAL_REQUIRED:{aid}")
            if item.get("usedForAiTraining") is True:
                viols.append(f"HUNYUAN3D_21_AI_TRAINING_FORBIDDEN:{aid}")

        if ("trellis.2" in p_low or "trellis2" in p_low) and commercial:
            tainted = nc_deps & TRELLIS2_NC_DEPS
            tex_baked = item.get("textureBaked", False) is True
            mit_clean = item.get("mitReplacementStack", False) is True
            if tainted or (tex_baked and not mit_clean):
                viols.append(f"TRELLIS2_NONCOMMERCIAL_DEP_TAINT:{aid}")

        if commercial and (("meshy" in p_low or "tripo" in p_low) and tier == "free" or "NC" in l_up or "NON-COMMERCIAL" in l_up):
            viols.append(f"FREE_OR_NC_COMMERCIAL_FORBIDDEN:{aid}")

        if "CC-BY" in l_up and "CC0" not in l_up:
            if not attr_bundled:
                viols.append(f"CC_BY_ATTRIBUTION_MISSING:{aid}")
            if item.get("trademarkNodesStripped") is False:
                viols.append(f"CC_BY_TRADEMARK_UNSTRIPPED:{aid}")

    return schema_errs, viols


def audit_dynamic_glb(
    glb_path: Path,
    *,
    profile: str = "character",
    manifest_path: Path | None = None,
    max_mib: float = 10.0,
    min_triangles: int | None = None,
    allow_custom_rig: bool = False,
) -> dict[str, Any]:
    if profile not in ROLE_MIN_TRIS:
        raise SchemaInputError(f"UNSUPPORTED_PROFILE:{profile}")
    if _to_finite_float(max_mib) is None or max_mib <= 0.0:
        raise SchemaInputError("INVALID_MAX_MIB")
    if min_triangles is not None and (not _is_int(min_triangles) or min_triangles < 1):
        raise SchemaInputError("INVALID_MIN_TRIANGLES")

    raw = _read_bounded_file(glb_path)
    viols: list[str] = []
    if manifest_path is not None:
        m_bytes = _read_bounded_file(manifest_path, max_bytes=4 << 20)
        try:
            m_obj = _strict_json_loads(m_bytes)
        except (UnicodeDecodeError, ValueError, RecursionError) as exc:
            raise SchemaInputError(f"SCHEMA_ERROR[manifest]: invalid JSON ({exc})") from exc
        s_errs, m_viols = audit_manifest_licensing(m_obj)
        if s_errs:
            raise SchemaInputError("; ".join(s_errs))
        viols.extend(m_viols)

    size_mib = len(raw) / float(1 << 20)
    if size_mib > max_mib:
        viols.append(f"GLB_BUDGET_EXCEEDED:{size_mib:.2f}MiB>{max_mib:.2f}MiB")

    gltf, bin_blob, parse_viols = _parse_glb(raw)
    viols.extend(parse_viols)
    if not gltf:
        return {"ok": False, "profile": profile, "sizeMiB": round(size_mib, 4), "violations": viols}

    raw_used = gltf.get("extensionsUsed", [])
    raw_req = gltf.get("extensionsRequired", [])
    if not isinstance(raw_used, list) or not isinstance(raw_req, list):
        viols.append("INVALID_EXTENSIONS_DECLARATION")
        used_exts, req_exts = set(), set()
    else:
        used_exts = {e for e in raw_used if isinstance(e, str)}
        req_exts = {e for e in raw_req if isinstance(e, str)}
        if not req_exts.issubset(used_exts):
            viols.append("EXTENSION_REQUIRED_NOT_IN_USED")

    bufs = gltf.get("buffers") if isinstance(gltf.get("buffers"), list) else []
    meshopt_dummy_bufs: set[int] = set()
    for bi, bobj in enumerate(bufs):
        if not isinstance(bobj, dict) or not _is_int(bobj.get("byteLength")) or bobj["byteLength"] < 0:
            viols.append(f"INVALID_BUFFER:{bi}")
        elif bi == 0 and "uri" not in bobj and bobj["byteLength"] > len(bin_blob):
            viols.append("GLB_BUFFER0_EXCEEDS_BIN")
        elif bi > 0 and "uri" not in bobj:
            ext_b = bobj.get("extensions") if isinstance(bobj.get("extensions"), dict) else {}
            if "EXT_meshopt_compression" in ext_b or "KHR_meshopt_compression" in ext_b:
                meshopt_dummy_bufs.add(bi)
            else:
                viols.append(f"SECONDARY_BUFFER_MISSING_URI:{bi}")

    bvs = gltf.get("bufferViews") if isinstance(gltf.get("bufferViews"), list) else []
    meshopt_bvs: set[int] = set()
    for bi_v, bv in enumerate(bvs):
        if not isinstance(bv, dict):
            viols.append(f"INVALID_BUFFER_VIEW:{bi_v}")
            continue
        buf_i, bo, bl = bv.get("buffer", -1), bv.get("byteOffset", 0), bv.get("byteLength", -1)
        if not (_is_int(buf_i) and 0 <= buf_i < len(bufs) and _is_int(bo) and bo >= 0 and _is_int(bl) and bl >= 0):
            viols.append(f"INVALID_BUFFER_VIEW_BOUNDS:{bi_v}")
            continue
        decl_len = bufs[buf_i].get("byteLength", -1) if isinstance(bufs[buf_i], dict) else -1
        if _is_int(decl_len) and bo + bl > decl_len:
            viols.append(f"BUFFER_VIEW_OVERFLOW:{bi_v}")
        ext_bv = bv.get("extensions") if isinstance(bv.get("extensions"), dict) else {}
        m_ext = "EXT_meshopt_compression" if "EXT_meshopt_compression" in ext_bv else ("KHR_meshopt_compression" if "KHR_meshopt_compression" in ext_bv else None)
        if m_ext is not None:
            meshopt_bvs.add(bi_v)
            if m_ext not in used_exts or m_ext not in req_exts:
                viols.append(f"MISSING_MESHOPT_REQUIRED:{m_ext}")
            mo = ext_bv.get(m_ext)
            if not (
                isinstance(mo, dict)
                and _is_int(mo.get("buffer"))
                and 0 <= mo["buffer"] < len(bufs)
                and _is_int(mo.get("byteOffset", 0))
                and mo.get("byteOffset", 0) >= 0
                and _is_int(mo.get("byteLength"))
                and mo["byteLength"] > 0
                and _is_int(mo.get("byteStride"))
                and 2 <= mo["byteStride"] <= 256
                and _is_int(mo.get("count"))
                and mo["count"] > 0
                and mo.get("mode") in ("ATTRIBUTES", "TRIANGLES", "INDICES")
            ):
                viols.append(f"INVALID_MESHOPT_VIEW:{bi_v}")
            elif mo["buffer"] == 0 and mo.get("byteOffset", 0) + mo["byteLength"] > len(bin_blob):
                viols.append(f"MESHOPT_BIN_OVERFLOW:{bi_v}")
        elif buf_i == 0 and "uri" not in (bufs[0] if isinstance(bufs[0], dict) else {}) and bo + bl > len(bin_blob):
            viols.append(f"GLB_BIN_VIEW_OVERFLOW:{bi_v}")
        if "byteStride" in bv and not (_is_int(bv["byteStride"]) and 4 <= bv["byteStride"] <= 252 and (bv["byteStride"] % 4) == 0):
            viols.append(f"INVALID_BUFFER_VIEW_STRIDE:{bi_v}")

    accs = gltf.get("accessors") if isinstance(gltf.get("accessors"), list) else []
    for ai, acc in enumerate(accs):
        if not isinstance(acc, dict):
            viols.append(f"INVALID_ACCESSOR:{ai}")
            continue
        ct, atp, cnt, abo, norm = acc.get("componentType"), acc.get("type"), acc.get("count"), acc.get("byteOffset", 0), acc.get("normalized", False)
        if not (_is_int(ct) and ct in COMP_BYTES and isinstance(atp, str) and atp in TYPE_ARITY and _is_int(cnt) and cnt > 0 and _is_int(abo) and abo >= 0 and (abo % COMP_BYTES[ct]) == 0 and isinstance(norm, bool)):
            viols.append(f"INVALID_ACCESSOR_SCHEMA:{ai}")
            continue
        if "bufferView" in acc:
            abv = acc.get("bufferView")
            if not (_is_int(abv) and 0 <= abv < len(bvs) and isinstance(bvs[abv], dict)):
                viols.append(f"INVALID_ACCESSOR_VIEW:{ai}")
            else:
                esz = COMP_BYTES[ct] * TYPE_ARITY[atp]
                st = bvs[abv].get("byteStride")
                if st is not None and (not _is_int(st) or st < esz):
                    viols.append(f"ACCESSOR_STRIDE_TOO_SMALL:{ai}")
                step = st if (_is_int(st) and st >= esz) else esz
                bvl = bvs[abv].get("byteLength", -1)
                if _is_int(bvl) and abo + (cnt - 1) * step + esz > bvl:
                    viols.append(f"ACCESSOR_VIEW_OVERFLOW:{ai}")

    def _raw_accessor(ai: int) -> tuple[dict[str, Any], int, int] | None:
        if not (_is_int(ai) and 0 <= ai < len(accs) and isinstance(accs[ai], dict)):
            return None
        ac = accs[ai]
        abv = ac.get("bufferView")
        if not (_is_int(abv) and 0 <= abv < len(bvs) and abv not in meshopt_bvs and isinstance(bvs[abv], dict)):
            return None
        bv0 = bvs[abv]
        if bv0.get("buffer") != 0 or bv0.get("buffer") in meshopt_dummy_bufs or not bufs or "uri" in bufs[0]:
            return None
        ct0, atp0, cnt0, abo0 = ac["componentType"], ac["type"], ac["count"], ac.get("byteOffset", 0)
        esz0 = COMP_BYTES[ct0] * TYPE_ARITY[atp0]
        bvo0, st0 = bv0.get("byteOffset", 0), bv0.get("byteStride")
        step0 = st0 if (_is_int(st0) and st0 >= esz0 and (st0 % 4) == 0) else (esz0 if st0 is None else -1)
        if not (_is_int(bvo0) and bvo0 >= 0 and step0 >= esz0):
            return None
        base0 = bvo0 + abo0
        if base0 < 0 or base0 + (cnt0 - 1) * step0 + esz0 > len(bin_blob):
            return None
        return ac, base0, step0

    nodes = gltf.get("nodes") if isinstance(gltf.get("nodes"), list) else []
    meshes = gltf.get("meshes") if isinstance(gltf.get("meshes"), list) else []
    mats = gltf.get("materials") if isinstance(gltf.get("materials"), list) else []
    textures = gltf.get("textures") if isinstance(gltf.get("textures"), list) else []
    images = gltf.get("images") if isinstance(gltf.get("images"), list) else []
    skins = gltf.get("skins") if isinstance(gltf.get("skins"), list) else []

    # 1. Trademark & badge residue gate
    for kind, seq in (("node", nodes), ("mesh", meshes), ("material", mats), ("texture", textures), ("image", images)):
        for item in seq:
            nm = item.get("name", "") if isinstance(item, dict) else ""
            if isinstance(nm, str) and TRADEMARK_RE.search(nm):
                viols.append(f"TRADEMARK_NODE_UNSTRIPPED:{kind}:{nm}")

    # 2. Indirect texture -> image chain gate
    for ii, im in enumerate(images):
        if not isinstance(im, dict):
            viols.append(f"INVALID_IMAGE:{ii}")
        elif "bufferView" in im and not (_is_int(im.get("bufferView")) and 0 <= im["bufferView"] < len(bvs)):
            viols.append(f"INVALID_IMAGE_BUFFER_VIEW:{ii}")
        elif "bufferView" not in im and not (isinstance(im.get("uri"), str) and im["uri"].strip()):
            viols.append(f"IMAGE_MISSING_SOURCE:{ii}")

    for ti, tx in enumerate(textures):
        if not isinstance(tx, dict):
            viols.append(f"INVALID_TEXTURE:{ti}")
            continue
        ext_t = tx.get("extensions") if isinstance(tx.get("extensions"), dict) else {}
        basisu = ext_t.get("KHR_texture_basisu") if isinstance(ext_t.get("KHR_texture_basisu"), dict) else {}
        src_i = basisu.get("source") if "source" in basisu else tx.get("source")
        if not (_is_int(src_i) and 0 <= src_i < len(images)):
            viols.append(f"INVALID_TEXTURE_IMAGE_SOURCE:{ti}")

    if profile in TEXTURE_REQUIRED_PROFILES and len(images) == 0:
        viols.append(f"AT02_ZERO_IMAGE_CLOSEUP_ASSET:{profile}")

    # 3. Node DAG & exact world matrices
    parents: dict[int, int] = {}
    local_mats: list[list[list[float]]] = []
    for ni, nd in enumerate(nodes):
        if not isinstance(nd, dict):
            viols.append(f"INVALID_NODE:{ni}")
            local_mats.append(_mat4_identity())
            continue
        local_mats.append(_node_local_mat4(nd, ni, viols))
        ch = nd.get("children", [])
        if not isinstance(ch, list):
            viols.append(f"INVALID_NODE_CHILDREN:{ni}")
            continue
        for ci in ch:
            if not (_is_int(ci) and 0 <= ci < len(nodes)):
                viols.append(f"NODE_CHILD_OUT_OF_RANGE:{ni}->{ci}")
            elif ci in parents:
                viols.append(f"NODE_MULTIPLE_PARENTS:{ci}")
            else:
                parents[ci] = ni

    world_mats: list[list[list[float]]] = [_mat4_identity() for _ in range(len(nodes))]
    state = [0] * len(nodes)

    def _resolve_world(ni: int) -> list[list[float]]:
        if state[ni] == 2:
            return world_mats[ni]
        if state[ni] == 1:
            viols.append(f"NODE_HIERARCHY_CYCLE:{ni}")
            state[ni] = 2
            return _mat4_identity()
        state[ni] = 1
        p_idx = parents.get(ni)
        wm = local_mats[ni] if p_idx is None else _mat4_mul(_resolve_world(p_idx), local_mats[ni])
        world_mats[ni] = wm
        state[ni] = 2
        return wm

    for ni in range(len(nodes)):
        _resolve_world(ni)

    node_by_name: dict[str, int] = {}
    mesh_instances: dict[int, list[int]] = {}
    skinned_mesh_skins: dict[int, list[int]] = {}
    for ni, nd in enumerate(nodes):
        if not isinstance(nd, dict):
            continue
        nm = nd.get("name")
        if isinstance(nm, str) and nm:
            node_by_name[nm] = ni
        m_idx = nd.get("mesh")
        if _is_int(m_idx) and 0 <= m_idx < len(meshes):
            mesh_instances.setdefault(m_idx, []).append(ni)
            sk_idx = nd.get("skin")
            if _is_int(sk_idx):
                if 0 <= sk_idx < len(skins):
                    skinned_mesh_skins.setdefault(m_idx, []).append(sk_idx)
                else:
                    viols.append(f"INVALID_NODE_SKIN_INDEX:{ni}")

    # 4. Skins, standard humanoid skeleton & IBM validation
    skin_joint_counts: dict[int, int] = {}
    for si, sk in enumerate(skins):
        if not isinstance(sk, dict) or not isinstance(sk.get("joints"), list) or not sk["joints"]:
            viols.append(f"INVALID_SKIN:{si}")
            continue
        jts = sk["joints"]
        if not all(_is_int(j) and 0 <= j < len(nodes) for j in jts):
            viols.append(f"SKIN_JOINT_NODE_OUT_OF_RANGE:{si}")
            continue
        skin_joint_counts[si] = len(jts)
        if profile == "character" and not allow_custom_rig:
            bnames = {_canon_bone(str(nodes[j].get("name", ""))) for j in jts if isinstance(nodes[j], dict)}
            if not (MIXAMO_CORE.issubset(bnames) or UE5_CORE.issubset(bnames)):
                viols.append(f"NON_STANDARD_HUMANOID_SKELETON:{si}")
        if "inverseBindMatrices" in sk:
            ibm_i = sk.get("inverseBindMatrices")
            ibm_raw = _raw_accessor(ibm_i) if _is_int(ibm_i) else None
            if not (_is_int(ibm_i) and 0 <= ibm_i < len(accs) and isinstance(accs[ibm_i], dict) and accs[ibm_i].get("type") == "MAT4" and accs[ibm_i].get("componentType") == 5126 and accs[ibm_i].get("count") == len(jts)):
                viols.append(f"INVALID_IBM_ACCESSOR:{si}")
            elif ibm_raw is not None:
                _, base_ibm, step_ibm = ibm_raw
                for j_ord in range(len(jts)):
                    vals16 = struct.unpack_from("<16f", bin_blob, base_ibm + j_ord * step_ibm)
                    if not all(math.isfinite(x) for x in vals16) or abs(_mat4_det4(_mat4_from_col_major(list(vals16)))) <= 1e-8:
                        viols.append(f"SINGULAR_INVERSE_BIND_MATRIX:{si},{j_ord}")
                        break

    # 5. Meshes, quantization, UV degeneracy, skin weights & silhouette sampling
    if not meshes:
        viols.append("GLB_CONTAINS_NO_MESHES")
    total_tris = 0
    needs_quant_ext = False
    has_skinned_prim = False
    sampled_world_pts: list[tuple[float, float, float]] = []
    sampled_world_nrms: list[tuple[float, float, float]] = []
    local_mesh_pts: dict[int, list[tuple[float, float, float]]] = {}

    for mi, mesh in enumerate(meshes):
        prims = mesh.get("primitives") if isinstance(mesh, dict) and isinstance(mesh.get("primitives"), list) else []
        if not prims:
            viols.append(f"EMPTY_MESH_PRIMITIVES:{mi}")
            continue
        inst_nodes = mesh_instances.get(mi, [])
        inst_mats = [world_mats[ni] for ni in inst_nodes] if inst_nodes else [_mat4_identity()]
        skin_list = skinned_mesh_skins.get(mi, [])
        max_j_for_mesh = max((skin_joint_counts.get(s, 0) for s in skin_list), default=max(skin_joint_counts.values(), default=0))

        for pi, pr in enumerate(prims):
            if not isinstance(pr, dict) or pr.get("mode", 4) != 4 or isinstance(pr.get("mode", 4), bool):
                viols.append(f"NON_TRIANGLE_PRIMITIVE:{mi},{pi}")
                continue
            at = pr.get("attributes") if isinstance(pr.get("attributes"), dict) else {}

            for aname, aidx in at.items():
                if _is_int(aidx) and 0 <= aidx < len(accs) and isinstance(accs[aidx], dict) and "bufferView" in accs[aidx]:
                    abv_a = accs[aidx]["bufferView"]
                    ct_a, atp_a, cnt_a = accs[aidx].get("componentType"), accs[aidx].get("type"), accs[aidx].get("count", 0)
                    if _is_int(abv_a) and 0 <= abv_a < len(bvs) and isinstance(bvs[abv_a], dict) and ct_a in COMP_BYTES and atp_a in TYPE_ARITY and _is_int(cnt_a) and cnt_a > 1:
                        esz_a = COMP_BYTES[ct_a] * TYPE_ARITY[atp_a]
                        if bvs[abv_a].get("byteStride") is None and (esz_a % 4) != 0:
                            viols.append(f"UNALIGNED_VERTEX_ATTRIBUTE_STRIDE:{mi},{pi},{aname}")

            pa_i, na_i = at.get("POSITION"), at.get("NORMAL")
            pos_cnt = 0
            if not (_is_int(pa_i) and 0 <= pa_i < len(accs) and isinstance(accs[pa_i], dict) and accs[pa_i].get("type") == "VEC3"):
                viols.append(f"INVALID_POSITION:{mi},{pi}")
            else:
                pct, pnorm = accs[pa_i].get("componentType"), accs[pa_i].get("normalized", False)
                if pct == 5126 and not pnorm:
                    pass
                elif pct in (5120, 5121, 5122, 5123) and isinstance(pnorm, bool):
                    needs_quant_ext = True
                else:
                    viols.append(f"INVALID_POSITION_TYPE:{mi},{pi}")
                pc = accs[pa_i].get("count", 0)
                pos_cnt = pc if _is_int(pc) and pc > 0 else 0

            if not (_is_int(na_i) and 0 <= na_i < len(accs) and isinstance(accs[na_i], dict) and accs[na_i].get("type") == "VEC3" and (not pos_cnt or accs[na_i].get("count") == pos_cnt)):
                viols.append(f"INVALID_NORMAL:{mi},{pi}")
            else:
                nct, nnorm = accs[na_i].get("componentType"), accs[na_i].get("normalized", False)
                if nct == 5126 and not nnorm:
                    pass
                elif nct in (5120, 5122) and nnorm is True:
                    needs_quant_ext = True
                else:
                    viols.append(f"INVALID_NORMAL_TYPE:{mi},{pi}")

            if "TANGENT" in at:
                tgi = at.get("TANGENT")
                if not (_is_int(tgi) and 0 <= tgi < len(accs) and isinstance(accs[tgi], dict) and accs[tgi].get("type") == "VEC4" and (not pos_cnt or accs[tgi].get("count") == pos_cnt)):
                    viols.append(f"INVALID_TANGENT:{mi},{pi}")
                else:
                    tgct, tgnorm = accs[tgi].get("componentType"), accs[tgi].get("normalized", False)
                    if tgct == 5126 and not tgnorm:
                        pass
                    elif tgct in (5120, 5122) and tgnorm is True:
                        needs_quant_ext = True
                    else:
                        viols.append(f"INVALID_TANGENT_TYPE:{mi},{pi}")

            if "COLOR_0" in at and profile in CLOSEUP_PROFILES:
                ci = at.get("COLOR_0")
                if _is_int(ci) and 0 <= ci < len(accs) and isinstance(accs[ci], dict) and accs[ci].get("componentType") == 5121:
                    viols.append(f"LINEAR_COLOR0_8BIT_CRUSH:{mi},{pi}")

            if profile in TEXTURE_REQUIRED_PROFILES:
                uvi = at.get("TEXCOORD_0")
                if not (_is_int(uvi) and 0 <= uvi < len(accs) and isinstance(accs[uvi], dict) and accs[uvi].get("type") == "VEC2" and (not pos_cnt or accs[uvi].get("count") == pos_cnt)):
                    viols.append(f"MISSING_TEXCOORD_0:{mi},{pi}")
                else:
                    uct, unorm = accs[uvi].get("componentType"), accs[uvi].get("normalized", False)
                    if (uct == 5126 and not unorm) or (uct in (5121, 5123) and unorm is True):
                        pass
                    elif uct in (5120, 5121, 5122, 5123) and isinstance(unorm, bool):
                        needs_quant_ext = True
                    else:
                        viols.append(f"INVALID_TEXCOORD_0_TYPE:{mi},{pi}")
                    uv_raw = _raw_accessor(uvi)
                    if uv_raw is not None and pos_cnt >= 3 and uct in COMP_FMT:
                        ac_u, base_u, step_u = uv_raw
                        ufmt = "<2" + COMP_FMT[uct]
                        umin = vmin = math.inf
                        umax = vmax = -math.inf
                        stride_k = max(1, pos_cnt // 50000)
                        for k in range(0, pos_cnt, stride_k):
                            ru, rv = struct.unpack_from(ufmt, bin_blob, base_u + k * step_u)
                            fu = _dequant(ru, uct, bool(ac_u.get("normalized", False)))
                            fv = _dequant(rv, uct, bool(ac_u.get("normalized", False)))
                            umin, umax = min(umin, fu), max(umax, fu)
                            vmin, vmax = min(vmin, fv), max(vmax, fv)
                        if (umax - umin) <= 1e-5 or (vmax - vmin) <= 1e-5:
                            viols.append(f"DEGENERATE_ZERO_AREA_UV:{mi},{pi}")

                pm = pr.get("material")
                if not (_is_int(pm) and 0 <= pm < len(mats) and isinstance(mats[pm], dict)):
                    viols.append(f"MISSING_OR_INVALID_PBR_MATERIAL:{mi},{pi}")
                else:
                    mat = mats[pm]
                    pbr = mat.get("pbrMetallicRoughness") if isinstance(mat.get("pbrMetallicRoughness"), dict) else {}
                    bc_t = pbr.get("baseColorTexture")
                    mr_t = pbr.get("metallicRoughnessTexture")
                    nm_t = mat.get("normalTexture")
                    bc_ok = isinstance(bc_t, dict) and _is_int(bc_t.get("index")) and 0 <= bc_t["index"] < len(textures)
                    mr_ok = isinstance(mr_t, dict) and _is_int(mr_t.get("index")) and 0 <= mr_t["index"] < len(textures)
                    nm_ok = isinstance(nm_t, dict) and _is_int(nm_t.get("index")) and 0 <= nm_t["index"] < len(textures)
                    if not bc_ok:
                        viols.append(f"UNTEXTURED_TOY_MATERIAL_FORBIDDEN:{pm}")
                    if not (mr_ok or nm_ok):
                        viols.append(f"FLAT_STICKER_MISSING_NORMAL_AND_MR:{pm}")

            if "JOINTS_0" in at or "WEIGHTS_0" in at:
                ja_i, wa_i = at.get("JOINTS_0"), at.get("WEIGHTS_0")
                j_ok = _is_int(ja_i) and 0 <= ja_i < len(accs) and isinstance(accs[ja_i], dict) and accs[ja_i].get("type") == "VEC4" and accs[ja_i].get("componentType") in (5121, 5123) and not accs[ja_i].get("normalized", False) and (not pos_cnt or accs[ja_i].get("count") == pos_cnt)
                w_ok = _is_int(wa_i) and 0 <= wa_i < len(accs) and isinstance(accs[wa_i], dict) and accs[wa_i].get("type") == "VEC4" and ((accs[wa_i].get("componentType") == 5126 and not accs[wa_i].get("normalized", False)) or (accs[wa_i].get("componentType") in (5121, 5123) and accs[wa_i].get("normalized") is True)) and (not pos_cnt or accs[wa_i].get("count") == pos_cnt)
                if not (j_ok and w_ok):
                    viols.append(f"INVALID_SKINNING_ATTRIBUTES:{mi},{pi}")
                else:
                    has_skinned_prim = True
                    j_raw, w_raw = _raw_accessor(ja_i), _raw_accessor(wa_i)
                    if j_raw is not None and w_raw is not None and pos_cnt > 0:
                        ac_j, base_j, step_j = j_raw
                        ac_w, base_w, step_w = w_raw
                        jct, wct, wnorm = ac_j["componentType"], ac_w["componentType"], bool(ac_w.get("normalized", False))
                        jfmt, wfmt = "<4" + COMP_FMT[jct], "<4" + COMP_FMT[wct]
                        bad_w = bad_j = False
                        for k in range(pos_cnt):
                            jv = struct.unpack_from(jfmt, bin_blob, base_j + k * step_j)
                            wv = [_dequant(x, wct, wnorm) for x in struct.unpack_from(wfmt, bin_blob, base_w + k * step_w)]
                            if any(not math.isfinite(x) or x < -1e-5 for x in wv) or abs(sum(wv) - 1.0) > 2e-3:
                                bad_w = True
                            if max_j_for_mesh > 0 and any(jv[c] >= max_j_for_mesh for c in range(4) if wv[c] > 0.0):
                                bad_j = True
                            if bad_w and bad_j:
                                break
                        if bad_w:
                            viols.append(f"SKIN_WEIGHT_NOT_NORMALIZED:{mi},{pi}")
                        if bad_j:
                            viols.append(f"JOINT_INDEX_OUT_OF_RANGE:{mi},{pi}")

            if "indices" in pr:
                ia = pr.get("indices")
                if not (_is_int(ia) and 0 <= ia < len(accs) and isinstance(accs[ia], dict) and accs[ia].get("type") == "SCALAR" and accs[ia].get("componentType") in (5121, 5123, 5125)):
                    viols.append(f"INVALID_INDICES:{mi},{pi}")
                else:
                    icnt = accs[ia].get("count", 0)
                    if not (_is_int(icnt) and icnt > 0 and (icnt % 3) == 0):
                        viols.append(f"NON_MULTIPLE_OF_3_TRIANGLES:{mi},{pi}")
                    else:
                        total_tris += icnt // 3
                        i_raw = _raw_accessor(ia)
                        if i_raw is not None and pos_cnt > 0 and icnt <= 300000:
                            ac_i, base_i, step_i = i_raw
                            ifmt = "<" + COMP_FMT[ac_i["componentType"]]
                            if any(struct.unpack_from(ifmt, bin_blob, base_i + k * step_i)[0] >= pos_cnt for k in range(icnt)):
                                viols.append(f"INDEX_OUT_OF_RANGE:{mi},{pi}")
            elif pos_cnt > 0:
                if (pos_cnt % 3) != 0:
                    viols.append(f"NON_MULTIPLE_OF_3_TRIANGLES:{mi},{pi}")
                else:
                    total_tris += pos_cnt // 3

            p_raw = _raw_accessor(pa_i) if _is_int(pa_i) else None
            n_raw = _raw_accessor(na_i) if _is_int(na_i) else None
            if p_raw is not None and pos_cnt > 0:
                ac_p, base_p, step_p = p_raw
                pct0, pnorm0 = ac_p["componentType"], bool(ac_p.get("normalized", False))
                pfmt = "<3" + COMP_FMT[pct0]
                step_k = max(1, pos_cnt // 4096)
                lpts = local_mesh_pts.setdefault(mi, [])
                # Reconstruct exact world-space bind/rest silhouette via glTF 2.0 Linear Blend Skinning (or joint-0 fallback)
                joint_skin_mats: list[list[list[float]]] = []
                j_lbs_raw = _raw_accessor(at["JOINTS_0"]) if (skin_list and _is_int(at.get("JOINTS_0"))) else None
                w_lbs_raw = _raw_accessor(at["WEIGHTS_0"]) if (skin_list and _is_int(at.get("WEIGHTS_0"))) else None
                if skin_list and skins and isinstance(skins[skin_list[0]], dict):
                    sk0 = skins[skin_list[0]]
                    jts0 = sk0.get("joints") if isinstance(sk0.get("joints"), list) else []
                    ibm0_i = sk0.get("inverseBindMatrices")
                    ibm0_raw = _raw_accessor(ibm0_i) if _is_int(ibm0_i) else None
                    for j_ord, j_node in enumerate(jts0):
                        wm_j = world_mats[j_node] if (_is_int(j_node) and 0 <= j_node < len(world_mats)) else _mat4_identity()
                        if ibm0_raw is not None and j_ord < ibm0_raw[0]["count"]:
                            ibm_j = _mat4_from_col_major(list(struct.unpack_from("<16f", bin_blob, ibm0_raw[1] + j_ord * ibm0_raw[2])))
                            joint_skin_mats.append(_mat4_mul(wm_j, ibm_j))
                        else:
                            joint_skin_mats.append(wm_j)
                skin_deq = joint_skin_mats[0] if joint_skin_mats else _mat4_identity()
                for k in range(0, pos_cnt, step_k):
                    rx, ry, rz = struct.unpack_from(pfmt, bin_blob, base_p + k * step_p)
                    lp = (_dequant(rx, pct0, pnorm0), _dequant(ry, pct0, pnorm0), _dequant(rz, pct0, pnorm0))
                    lpts.append(lp)
                    if skin_list and joint_skin_mats and j_lbs_raw is not None and w_lbs_raw is not None:
                        ac_jl, b_jl, st_jl = j_lbs_raw
                        ac_wl, b_wl, st_wl = w_lbs_raw
                        jv_k = struct.unpack_from("<4" + COMP_FMT[ac_jl["componentType"]], bin_blob, b_jl + k * st_jl)
                        wv_k = [
                            _dequant(x, ac_wl["componentType"], bool(ac_wl.get("normalized", False)))
                            for x in struct.unpack_from("<4" + COMP_FMT[ac_wl["componentType"]], bin_blob, b_wl + k * st_wl)
                        ]
                        sx_p = sy_p = sz_p = 0.0
                        for c_i in range(4):
                            wc = wv_k[c_i]
                            if wc > 0.0 and 0 <= jv_k[c_i] < len(joint_skin_mats):
                                tp = _transform_pt(joint_skin_mats[jv_k[c_i]], lp)
                                sx_p += wc * tp[0]
                                sy_p += wc * tp[1]
                                sz_p += wc * tp[2]
                        sampled_world_pts.append((sx_p, sy_p, sz_p))
                    elif skin_list:
                        sampled_world_pts.append(_transform_pt(skin_deq, lp))
                    else:
                        for wm in inst_mats:
                            sampled_world_pts.append(_transform_pt(wm, lp))
                if n_raw is not None:
                    ac_n, base_n, step_n = n_raw
                    nct0, nnorm0 = ac_n["componentType"], bool(ac_n.get("normalized", False))
                    nfmt = "<3" + COMP_FMT[nct0]
                    wm0 = skin_deq if skin_list else inst_mats[0]
                    for k in range(0, pos_cnt, step_k):
                        nx, ny, nz = struct.unpack_from(nfmt, bin_blob, base_n + k * step_n)
                        ln = (_dequant(nx, nct0, nnorm0), _dequant(ny, nct0, nnorm0), _dequant(nz, nct0, nnorm0))
                        sampled_world_nrms.append(_transform_dir(wm0, ln))

    if needs_quant_ext and ("KHR_mesh_quantization" not in used_exts or "KHR_mesh_quantization" not in req_exts):
        viols.append("MISSING_KHR_MESH_QUANTIZATION_DECLARATION")

    req_tris = min_triangles if min_triangles is not None else ROLE_MIN_TRIS[profile]
    if total_tris < req_tris:
        viols.append(f"AT01_TRIANGLE_FLOOR_BELOW_AAA:{total_tris}<{req_tris}")

    # 6. AT-01 close-up silhouette complexity (blocks high-subdivision spheres, icosahedra & uniform boxes)
    if profile in CLOSEUP_PROFILES and len(sampled_world_pts) >= 24:
        xs = [p[0] for p in sampled_world_pts]
        ys = [p[1] for p in sampled_world_pts]
        zs = [p[2] for p in sampled_world_pts]
        cx, cy, cz = 0.5 * (min(xs) + max(xs)), 0.5 * (min(ys) + max(ys)), 0.5 * (min(zs) + max(zs))
        sx, sy, sz = max(xs) - min(xs), max(ys) - min(ys), max(zs) - min(zs)
        if min(sx, sy, sz) <= 1e-4:
            viols.append("AT01_DEGENERATE_FLAT_AABB")
        else:
            octants = {((1 if p[0] >= cx else 0), (1 if p[1] >= cy else 0), (1 if p[2] >= cz else 0)) for p in sampled_world_pts}
            radii = [math.sqrt(((p[0] - cx) / (0.5 * sx)) ** 2 + ((p[1] - cy) / (0.5 * sy)) ** 2 + ((p[2] - cz) / (0.5 * sz)) ** 2) for p in sampled_world_pts]
            r_mean = sum(radii) / len(radii)
            r_cv = math.sqrt(sum((r - r_mean) ** 2 for r in radii) / len(radii)) / max(r_mean, 1e-6)

            n_buckets: set[tuple[int, int, int]] = set()
            for n in sampled_world_nrms:
                n_buckets.add((int(round(n[0] * 3.0)), int(round(n[1] * 3.0)), int(round(n[2] * 3.0))))

            # Compute cross-sectional span CV along the major axis
            maj = 0 if (sx >= sy and sx >= sz) else (1 if sy >= sz else 2)
            c_min, c_max = min(p[maj] for p in sampled_world_pts), max(p[maj] for p in sampled_world_pts)
            spans: list[float] = []
            for bi_s in range(8):
                lo = c_min + (c_max - c_min) * (bi_s / 8.0)
                hi = c_min + (c_max - c_min) * ((bi_s + 1) / 8.0) + 1e-7
                s_pts = [p for p in sampled_world_pts if lo <= p[maj] <= hi]
                if len(s_pts) >= 3:
                    a1, a2 = (1, 2) if maj == 0 else ((0, 2) if maj == 1 else (0, 1))
                    w1 = max(p[a1] for p in s_pts) - min(p[a1] for p in s_pts)
                    w2 = max(p[a2] for p in s_pts) - min(p[a2] for p in s_pts)
                    spans.append(w1 + w2)
            sp_mean = (sum(spans) / len(spans)) if spans else 0.0
            sp_cv = (math.sqrt(sum((s - sp_mean) ** 2 for s in spans) / len(spans)) / max(sp_mean, 1e-6)) if len(spans) >= 4 else 0.0

            if len(octants) < 6 or r_cv < 0.035 or (len(n_buckets) <= 8 and sp_cv < 0.03):
                viols.append(f"AT01_PRIMITIVE_SILHOUETTE_DETECTED:octants={len(octants)},r_cv={r_cv:.3f},nbuckets={len(n_buckets)},sp_cv={sp_cv:.3f}")

    # 7. Role-specific dynamic contracts (character skinning / fp_weapon sockets / vehicle wheels)
    if profile == "character":
        if not skins or not has_skinned_prim:
            viols.append("CHARACTER_MISSING_SKINNING")

    elif profile == "fp_weapon":
        for req_s in WEAPON_SOCKETS:
            if req_s not in node_by_name:
                viols.append(f"MISSING_REQUIRED_SOCKET:{req_s}")
        if all(s in node_by_name for s in ("Muzzle_Socket", "Sight_Aim_Socket", "Grip_R_Socket")):
            pm = _transform_pt(world_mats[node_by_name["Muzzle_Socket"]], (0.0, 0.0, 0.0))
            ps = _transform_pt(world_mats[node_by_name["Sight_Aim_Socket"]], (0.0, 0.0, 0.0))
            pg = _transform_pt(world_mats[node_by_name["Grip_R_Socket"]], (0.0, 0.0, 0.0))
            d_ms = math.dist(pm, ps)
            d_mg = math.dist(pm, pg)
            d_sg = math.dist(ps, pg)
            if d_ms < 0.12 or d_mg <= d_sg + 0.08:
                viols.append(f"WEAPON_SOCKET_AXIS_MISALIGNED:d_ms={d_ms:.3f},d_mg={d_mg:.3f},d_sg={d_sg:.3f}")

    elif profile == "vehicle":
        wheel_nodes = [ni for nm, ni in node_by_name.items() if nm in ("Wheel_FL", "Wheel_FR", "Wheel_RL", "Wheel_RR")]
        has_all4 = all(w in node_by_name for w in ("Wheel_FL", "Wheel_FR", "Wheel_RL", "Wheel_RR"))
        has_mirror_pair = ("Wheel_FR" in node_by_name and "Wheel_RR" in node_by_name) or ("Wheel_FL" in node_by_name and "Wheel_RL" in node_by_name)
        if not (has_all4 or has_mirror_pair):
            viols.append("VEHICLE_MISSING_WHEEL_NODES")
        else:
            for w_ni in wheel_nodes:
                sub_q = [w_ni]
                w_pts: list[tuple[float, float, float]] = []
                seen_sub: set[int] = set()
                while sub_q:
                    cur_n = sub_q.pop()
                    if cur_n in seen_sub or not isinstance(nodes[cur_n], dict):
                        continue
                    seen_sub.add(cur_n)
                    m_i = nodes[cur_n].get("mesh")
                    if _is_int(m_i) and m_i in local_mesh_pts:
                        for lp in local_mesh_pts[m_i]:
                            w_pts.append(_transform_pt(world_mats[cur_n], lp))
                    for ch_i in nodes[cur_n].get("children", []):
                        if _is_int(ch_i) and 0 <= ch_i < len(nodes):
                            sub_q.append(ch_i)
                if len(w_pts) >= 4:
                    dims = sorted((
                        max(p[0] for p in w_pts) - min(p[0] for p in w_pts),
                        max(p[1] for p in w_pts) - min(p[1] for p in w_pts),
                        max(p[2] for p in w_pts) - min(p[2] for p in w_pts),
                    ))
                    if dims[2] <= 0.25 or (dims[0] / dims[2]) < 0.22:
                        w_nm = str(nodes[w_ni].get("name", w_ni))
                        viols.append(f"VEHICLE_PAPER_WHEEL_SQUASH:{w_nm}:{dims[0]/max(dims[2],1e-6):.3f}")

    return {
        "ok": not viols,
        "profile": profile,
        "sizeMiB": round(size_mib, 4),
        "triangles": total_tris,
        "meshes": len(meshes),
        "materials": len(mats),
        "images": len(images),
        "skins": len(skins),
        "quantized": needs_quant_ext,
        "violations": viols,
    }


def quantize_pack_glb(in_path: Path, out_path: Path, *, strip_trademark_nodes: bool = False) -> dict[str, Any]:
    """Pure-Python float32 -> 16-bit KHR_mesh_quantization repacker preserving skinning, sockets & hard-edge normals."""
    raw = _read_bounded_file(in_path)
    gltf_in, bin_in, p_viols = _parse_glb(raw)
    if p_viols or not gltf_in:
        raise SchemaInputError(f"INVALID_INPUT_GLB:{p_viols}")
    gltf = copy.deepcopy(gltf_in)
    bvs_in = gltf.get("bufferViews") if isinstance(gltf.get("bufferViews"), list) else []
    accs_in = gltf.get("accessors") if isinstance(gltf.get("accessors"), list) else []
    nodes = gltf.get("nodes") if isinstance(gltf.get("nodes"), list) else []
    meshes = gltf.get("meshes") if isinstance(gltf.get("meshes"), list) else []
    skins = gltf.get("skins") if isinstance(gltf.get("skins"), list) else []
    mats = gltf.get("materials") if isinstance(gltf.get("materials"), list) else []

    if strip_trademark_nodes:
        drop_nodes = {ni for ni, nd in enumerate(nodes) if isinstance(nd, dict) and TRADEMARK_RE.search(str(nd.get("name", "")))}
        if drop_nodes:
            old_to_new = {}
            kept_nodes = []
            for ni, nd in enumerate(nodes):
                if ni not in drop_nodes:
                    old_to_new[ni] = len(kept_nodes)
                    kept_nodes.append(nd)
            for nd in kept_nodes:
                if isinstance(nd, dict) and isinstance(nd.get("children"), list):
                    nd["children"] = [old_to_new[c] for c in nd["children"] if c in old_to_new]
            for sc in gltf.get("scenes", []):
                if isinstance(sc, dict) and isinstance(sc.get("nodes"), list):
                    sc["nodes"] = [old_to_new[c] for c in sc["nodes"] if c in old_to_new]
            for sk in skins:
                if isinstance(sk, dict):
                    if isinstance(sk.get("joints"), list):
                        sk["joints"] = [old_to_new[j] for j in sk["joints"] if j in old_to_new]
                    if sk.get("skeleton") in old_to_new:
                        sk["skeleton"] = old_to_new[sk["skeleton"]]
                    elif "skeleton" in sk:
                        del sk["skeleton"]
            for anim in gltf.get("animations", []):
                if isinstance(anim, dict) and isinstance(anim.get("channels"), list):
                    anim["channels"] = [
                        ch for ch in anim["channels"]
                        if isinstance(ch, dict) and isinstance(ch.get("target"), dict) and ch["target"].get("node") in old_to_new
                    ]
                    for ch in anim["channels"]:
                        ch["target"]["node"] = old_to_new[ch["target"]["node"]]
            gltf["nodes"] = nodes = kept_nodes
        ref_meshes = {nd["mesh"] for nd in nodes if isinstance(nd, dict) and _is_int(nd.get("mesh"))}
        kept_meshes = []
        mesh_remap = {}
        for mi, m_obj in enumerate(meshes):
            m_nm = str(m_obj.get("name", "")) if isinstance(m_obj, dict) else ""
            if mi not in ref_meshes and TRADEMARK_RE.search(m_nm):
                continue
            if isinstance(m_obj, dict) and TRADEMARK_RE.search(m_nm):
                m_obj["name"] = TRADEMARK_RE.sub("_stripped_", m_nm)
            mesh_remap[mi] = len(kept_meshes)
            kept_meshes.append(m_obj)
        for nd in nodes:
            if isinstance(nd, dict) and nd.get("mesh") in mesh_remap:
                nd["mesh"] = mesh_remap[nd["mesh"]]
        gltf["meshes"] = meshes = kept_meshes
        for seq_key in ("materials", "textures", "images"):
            for item in gltf.get(seq_key, []):
                if isinstance(item, dict) and isinstance(item.get("name"), str) and TRADEMARK_RE.search(item["name"]):
                    item["name"] = TRADEMARK_RE.sub("_stripped_", item["name"])

    def _read_acc_floats(ai: int) -> list[tuple[float, ...]]:
        ac = accs_in[ai]
        bv = bvs_in[ac["bufferView"]]
        ct, atp, cnt, abo = ac["componentType"], ac["type"], ac["count"], ac.get("byteOffset", 0)
        norm = bool(ac.get("normalized", False))
        ar = TYPE_ARITY[atp]
        esz = COMP_BYTES[ct] * ar
        step = bv.get("byteStride", esz)
        base = bv.get("byteOffset", 0) + abo
        fmt = f"<{ar}{COMP_FMT[ct]}"
        out: list[tuple[float, ...]] = []
        for k in range(cnt):
            vals = struct.unpack_from(fmt, bin_in, base + k * step)
            out.append(tuple(_dequant(v, ct, norm) for v in vals))
        return out

    new_bin = bytearray()
    new_bvs: list[dict[str, Any]] = []
    new_accs: list[dict[str, Any]] = []

    def _append_bv(payload: bytes, *, stride: int | None = None, target: int | None = None) -> int:
        pad = (4 - (len(new_bin) % 4)) % 4
        if pad:
            new_bin.extend(b"\x00" * pad)
        bo = len(new_bin)
        new_bin.extend(payload)
        bv_obj: dict[str, Any] = {"buffer": 0, "byteOffset": bo, "byteLength": len(payload)}
        if stride is not None:
            bv_obj["byteStride"] = stride
        if target is not None:
            bv_obj["target"] = target
        new_bvs.append(bv_obj)
        return len(new_bvs) - 1

    def _copy_raw_acc(ai: int, *, target: int | None = None) -> int:
        ac = copy.deepcopy(accs_in[ai])
        bv = bvs_in[ac["bufferView"]]
        ct, atp, cnt, abo = ac["componentType"], ac["type"], ac["count"], ac.get("byteOffset", 0)
        esz = COMP_BYTES[ct] * TYPE_ARITY[atp]
        step = bv.get("byteStride", esz)
        base = bv.get("byteOffset", 0) + abo
        chunks = bytearray()
        for k in range(cnt):
            chunks.extend(bin_in[base + k * step : base + k * step + esz])
        bvi = _append_bv(bytes(chunks), stride=(esz if target == 34962 and (esz % 4) == 0 else None), target=target)
        ac["bufferView"] = bvi
        ac["byteOffset"] = 0
        new_accs.append(ac)
        return len(new_accs) - 1

    # Preserve embedded bufferView images
    for im in gltf.get("images", []):
        if isinstance(im, dict) and _is_int(im.get("bufferView")):
            bv_im = bvs_in[im["bufferView"]]
            bo_im, bl_im = bv_im.get("byteOffset", 0), bv_im["byteLength"]
            im["bufferView"] = _append_bv(bin_in[bo_im : bo_im + bl_im])

    # Map meshes -> skins so multi-mesh shared skins get one unified dequantization box
    mesh_to_skin: dict[int, int] = {}
    for nd in nodes:
        if isinstance(nd, dict) and _is_int(nd.get("mesh")) and _is_int(nd.get("skin")):
            mesh_to_skin[nd["mesh"]] = nd["skin"]

    skin_pos_bounds: dict[int, list[float]] = {}
    mesh_pos_bounds: dict[int, list[float]] = {}
    for mi, mesh in enumerate(meshes):
        for pr in mesh.get("primitives", []):
            pa_i = pr.get("attributes", {}).get("POSITION")
            if _is_int(pa_i):
                pts = _read_acc_floats(pa_i)
                if pts:
                    b_box = [
                        min(p[0] for p in pts), min(p[1] for p in pts), min(p[2] for p in pts),
                        max(p[0] for p in pts), max(p[1] for p in pts), max(p[2] for p in pts),
                    ]
                    target_dict = skin_pos_bounds if mi in mesh_to_skin else mesh_pos_bounds
                    t_key = mesh_to_skin[mi] if mi in mesh_to_skin else mi
                    if t_key not in target_dict:
                        target_dict[t_key] = b_box
                    else:
                        cur = target_dict[t_key]
                        for d in range(3):
                            cur[d] = min(cur[d], b_box[d])
                            cur[d + 3] = max(cur[d + 3], b_box[d + 3])

    def _box_ch(bb: list[float], *, isotropic: bool = False) -> tuple[tuple[float, float, float], tuple[float, float, float]]:
        cx, cy, cz = 0.5 * (bb[0] + bb[3]), 0.5 * (bb[1] + bb[4]), 0.5 * (bb[2] + bb[5])
        hx, hy, hz = max(0.5 * (bb[3] - bb[0]), 1e-6), max(0.5 * (bb[4] - bb[1]), 1e-6), max(0.5 * (bb[5] - bb[2]), 1e-6)
        if isotropic:
            h_iso = max(hx, hy, hz)
            return (cx, cy, cz), (h_iso, h_iso, h_iso)
        return (cx, cy, cz), (hx, hy, hz)

    used_uv_transform = False
    for mi, mesh in enumerate(meshes):
        sk_i = mesh_to_skin.get(mi)
        c_pos, h_pos = _box_ch(skin_pos_bounds[sk_i], isotropic=True) if sk_i is not None else _box_ch(mesh_pos_bounds[mi])
        for pr in mesh.get("primitives", []):
            at = pr.get("attributes", {})
            if _is_int(pr.get("indices")):
                pr["indices"] = _copy_raw_acc(pr["indices"], target=34963)
            for aname in list(at.keys()):
                ai = at[aname]
                if aname == "POSITION":
                    pts = _read_acc_floats(ai)
                    buf_p = bytearray()
                    qmin = [32767, 32767, 32767]
                    qmax = [-32767, -32767, -32767]
                    for x, y, z in pts:
                        qx = max(-32767, min(32767, int(round(((x - c_pos[0]) / h_pos[0]) * 32767.0))))
                        qy = max(-32767, min(32767, int(round(((y - c_pos[1]) / h_pos[1]) * 32767.0))))
                        qz = max(-32767, min(32767, int(round(((z - c_pos[2]) / h_pos[2]) * 32767.0))))
                        for d, qv in enumerate((qx, qy, qz)):
                            qmin[d] = min(qmin[d], qv)
                            qmax[d] = max(qmax[d], qv)
                        buf_p.extend(struct.pack("<4h", qx, qy, qz, 0))
                    bvi = _append_bv(bytes(buf_p), stride=8, target=34962)
                    new_accs.append({
                        "bufferView": bvi,
                        "componentType": 5122,
                        "normalized": True,
                        "count": len(pts),
                        "type": "VEC3",
                        "min": [round(q / 32767.0, 6) for q in qmin],
                        "max": [round(q / 32767.0, 6) for q in qmax],
                    })
                    at[aname] = len(new_accs) - 1
                elif aname == "NORMAL":
                    nrms = _read_acc_floats(ai)
                    buf_n = bytearray()
                    for nx, ny, nz in nrms:
                        ln = math.sqrt(nx * nx + ny * ny + nz * nz) or 1.0
                        buf_n.extend(struct.pack(
                            "<4h",
                            max(-32767, min(32767, int(round((nx / ln) * 32767.0)))),
                            max(-32767, min(32767, int(round((ny / ln) * 32767.0)))),
                            max(-32767, min(32767, int(round((nz / ln) * 32767.0)))),
                            0,
                        ))
                    bvi = _append_bv(bytes(buf_n), stride=8, target=34962)
                    new_accs.append({"bufferView": bvi, "componentType": 5122, "normalized": True, "count": len(nrms), "type": "VEC3"})
                    at[aname] = len(new_accs) - 1
                elif aname == "TANGENT":
                    tgs = _read_acc_floats(ai)
                    buf_t = bytearray()
                    for tx, ty, tz, tw in tgs:
                        buf_t.extend(struct.pack(
                            "<4h",
                            max(-32767, min(32767, int(round(max(-1.0, min(1.0, tx)) * 32767.0)))),
                            max(-32767, min(32767, int(round(max(-1.0, min(1.0, ty)) * 32767.0)))),
                            max(-32767, min(32767, int(round(max(-1.0, min(1.0, tz)) * 32767.0)))),
                            32767 if tw >= 0.0 else -32767,
                        ))
                    bvi = _append_bv(bytes(buf_t), stride=8, target=34962)
                    new_accs.append({"bufferView": bvi, "componentType": 5122, "normalized": True, "count": len(tgs), "type": "VEC4"})
                    at[aname] = len(new_accs) - 1
                elif aname in ("TEXCOORD_0", "TEXCOORD_1"):
                    uvs = _read_acc_floats(ai)
                    umin, vmin = min(u[0] for u in uvs), min(u[1] for u in uvs)
                    umax, vmax = max(u[0] for u in uvs), max(u[1] for u in uvs)
                    needs_xform = umin < 0.0 or vmin < 0.0 or umax > 1.0 or vmax > 1.0
                    u_off, v_off = (umin, vmin) if needs_xform else (0.0, 0.0)
                    u_scl, v_scl = (max(umax - umin, 1e-6), max(vmax - vmin, 1e-6)) if needs_xform else (1.0, 1.0)
                    buf_u = bytearray()
                    for u0, v0 in uvs:
                        qu = max(0, min(65535, int(round(((u0 - u_off) / u_scl) * 65535.0))))
                        qv = max(0, min(65535, int(round(((v0 - v_off) / v_scl) * 65535.0))))
                        buf_u.extend(struct.pack("<2H", qu, qv))
                    bvi = _append_bv(bytes(buf_u), stride=4, target=34962)
                    new_accs.append({"bufferView": bvi, "componentType": 5123, "normalized": True, "count": len(uvs), "type": "VEC2"})
                    at[aname] = len(new_accs) - 1
                    if needs_xform and aname == "TEXCOORD_0" and _is_int(pr.get("material")) and 0 <= pr["material"] < len(mats):
                        used_uv_transform = True
                        mat_obj = mats[pr["material"]]
                        pbr_m = mat_obj.get("pbrMetallicRoughness", {})
                        for tinfo in (pbr_m.get("baseColorTexture"), pbr_m.get("metallicRoughnessTexture"), mat_obj.get("normalTexture"), mat_obj.get("occlusionTexture"), mat_obj.get("emissiveTexture")):
                            if isinstance(tinfo, dict):
                                tinfo.setdefault("extensions", {})["KHR_texture_transform"] = {"offset": [u_off, v_off], "scale": [u_scl, v_scl]}
                elif aname == "COLOR_0":
                    cols = _read_acc_floats(ai)
                    buf_c = bytearray()
                    for cv in cols:
                        r, g, b_c = cv[0], cv[1], cv[2]
                        a_c = cv[3] if len(cv) >= 4 else 1.0
                        buf_c.extend(struct.pack(
                            "<4H",
                            max(0, min(65535, int(round(max(0.0, min(1.0, r)) * 65535.0)))),
                            max(0, min(65535, int(round(max(0.0, min(1.0, g)) * 65535.0)))),
                            max(0, min(65535, int(round(max(0.0, min(1.0, b_c)) * 65535.0)))),
                            max(0, min(65535, int(round(max(0.0, min(1.0, a_c)) * 65535.0)))),
                        ))
                    bvi = _append_bv(bytes(buf_c), stride=8, target=34962)
                    new_accs.append({"bufferView": bvi, "componentType": 5123, "normalized": True, "count": len(cols), "type": "VEC4"})
                    at[aname] = len(new_accs) - 1
                elif aname == "JOINTS_0":
                    jts_v = _read_acc_floats(ai)
                    max_j = max((int(round(max(v))) for v in jts_v), default=0)
                    use_u8 = max_j <= 255
                    buf_j = bytearray()
                    for j0, j1, j2, j3 in jts_v:
                        ij = (max(0, int(round(j0))), max(0, int(round(j1))), max(0, int(round(j2))), max(0, int(round(j3))))
                        buf_j.extend(struct.pack("<4B" if use_u8 else "<4H", *ij))
                    bvi = _append_bv(bytes(buf_j), stride=(4 if use_u8 else 8), target=34962)
                    new_accs.append({"bufferView": bvi, "componentType": (5121 if use_u8 else 5123), "count": len(jts_v), "type": "VEC4"})
                    at[aname] = len(new_accs) - 1
                elif aname == "WEIGHTS_0":
                    wts = _read_acc_floats(ai)
                    buf_w = bytearray()
                    for w_raw in wts:
                        pos_w = [max(0.0, float(x)) for x in w_raw]
                        sw = sum(pos_w)
                        nw = [x / sw for x in pos_w] if sw > 1e-8 else [1.0, 0.0, 0.0, 0.0]
                        exact_f = [x * 65535.0 for x in nw]
                        qw = [int(math.floor(x)) for x in exact_f]
                        rem = 65535 - sum(qw)
                        order = sorted(range(4), key=lambda c: exact_f[c] - qw[c], reverse=True)
                        for c_idx in order[: max(0, rem)]:
                            qw[c_idx] += 1
                        buf_w.extend(struct.pack("<4H", *qw))
                    bvi = _append_bv(bytes(buf_w), stride=8, target=34962)
                    new_accs.append({"bufferView": bvi, "componentType": 5123, "normalized": True, "count": len(wts), "type": "VEC4"})
                    at[aname] = len(new_accs) - 1
                else:
                    at[aname] = _copy_raw_acc(ai, target=34962)

    # Right-multiply skin IBMs by M_dequant(skin) and wrap unskinned mesh nodes with child dequantization TRS
    for si, sk in enumerate(skins):
        if not isinstance(sk, dict) or not isinstance(sk.get("joints"), list):
            continue
        jcnt = len(sk["joints"])
        if _is_int(sk.get("inverseBindMatrices")):
            old_ibms = [_mat4_from_col_major(list(vals)) for vals in _read_acc_floats(sk["inverseBindMatrices"])]
        else:
            old_ibms = [_mat4_identity() for _ in range(jcnt)]
        if si in skin_pos_bounds:
            c_s, h_s = _box_ch(skin_pos_bounds[si], isotropic=True)
            m_deq = [
                [h_s[0], 0.0, 0.0, c_s[0]],
                [0.0, h_s[1], 0.0, c_s[1]],
                [0.0, 0.0, h_s[2], c_s[2]],
                [0.0, 0.0, 0.0, 1.0],
            ]
            old_ibms = [_mat4_mul(ibm, m_deq) for ibm in old_ibms]
        buf_ibm = bytearray()
        for ibm_m in old_ibms:
            buf_ibm.extend(struct.pack("<16f", *_mat4_to_col_major(ibm_m)))
        bvi = _append_bv(bytes(buf_ibm))
        new_accs.append({"bufferView": bvi, "componentType": 5126, "count": len(old_ibms), "type": "MAT4"})
        sk["inverseBindMatrices"] = len(new_accs) - 1

    orig_node_count = len(nodes)
    for ni in range(orig_node_count):
        nd = nodes[ni]
        if isinstance(nd, dict) and _is_int(nd.get("mesh")) and "skin" not in nd and nd["mesh"] in mesh_pos_bounds:
            mi = nd.pop("mesh")
            c_m, h_m = _box_ch(mesh_pos_bounds[mi])
            child_idx = len(nodes)
            nodes.append({
                "name": f"{nd.get('name', f'mesh_{mi}')}_q16",
                "mesh": mi,
                "translation": [c_m[0], c_m[1], c_m[2]],
                "scale": [h_m[0], h_m[1], h_m[2]],
            })
            nd.setdefault("children", []).append(child_idx)

    # Copy animation sampler accessors intact
    for anim in gltf.get("animations", []):
        if isinstance(anim, dict):
            for smp in anim.get("samplers", []):
                if isinstance(smp, dict):
                    if _is_int(smp.get("input")):
                        smp["input"] = _copy_raw_acc(smp["input"])
                    if _is_int(smp.get("output")):
                        smp["output"] = _copy_raw_acc(smp["output"])

    used_l = list(dict.fromkeys([*(gltf.get("extensionsUsed") or []), "KHR_mesh_quantization", *(["KHR_texture_transform"] if used_uv_transform else [])]))
    req_l = list(dict.fromkeys([*(gltf.get("extensionsRequired") or []), "KHR_mesh_quantization", *(["KHR_texture_transform"] if used_uv_transform else [])]))
    gltf["extensionsUsed"] = used_l
    gltf["extensionsRequired"] = req_l
    gltf["buffers"] = [{"byteLength": len(new_bin)}]
    gltf["bufferViews"] = new_bvs
    gltf["accessors"] = new_accs

    out_bytes = _build_glb_bytes(gltf, bytes(new_bin))
    out_path.write_bytes(out_bytes)
    return {
        "ok": True,
        "inBytes": len(raw),
        "outBytes": len(out_bytes),
        "ratio": round(len(out_bytes) / max(1, len(raw)), 4),
    }


def _synth_lobed_tube(
    cx: float, cy: float, cz: float, rx: float, ry: float, length: float, axis: int, rings: int, segs: int, taper: float = 0.25
) -> tuple[list[tuple[float, float, float]], list[tuple[float, float, float]], list[tuple[float, float]], list[tuple[int, int, int]]]:
    pts: list[tuple[float, float, float]] = []
    nrms: list[tuple[float, float, float]] = []
    uvs: list[tuple[float, float]] = []
    tris: list[tuple[int, int, int]] = []
    for ri in range(rings + 1):
        t = ri / float(rings)
        flare = 1.0 - taper * math.sin(math.pi * t) + 0.12 * math.cos(3.0 * math.pi * t)
        along = (t - 0.5) * length
        for si in range(segs + 1):
            u = si / float(segs)
            ang = 2.0 * math.pi * u
            lobe = 1.0 + 0.14 * math.cos(3.0 * ang)
            ca, sa = math.cos(ang), math.sin(ang)
            px_l, py_l = rx * flare * lobe * ca, ry * flare * lobe * sa
            if axis == 1:
                p = (cx + px_l, cy + along, cz + py_l)
                n = (ca, 0.15 * (0.5 - t), sa)
            elif axis == 2:
                p = (cx + px_l, cy + py_l, cz + along)
                n = (ca, sa, 0.15 * (0.5 - t))
            else:
                p = (cx + along, cy + px_l, cz + py_l)
                n = (0.15 * (0.5 - t), ca, sa)
            ln = math.sqrt(n[0] * n[0] + n[1] * n[1] + n[2] * n[2]) or 1.0
            pts.append(p)
            nrms.append((n[0] / ln, n[1] / ln, n[2] / ln))
            uvs.append((0.05 + 0.9 * u, 0.05 + 0.9 * t))
    row = segs + 1
    for ri in range(rings):
        for si in range(segs):
            a = ri * row + si
            b = a + 1
            c = a + row
            d = c + 1
            tris.append((a, c, b))
            tris.append((b, c, d))
    return pts, nrms, uvs, tris


def _pack_mesh_glb(
    parts: list[tuple[str, list[tuple[float, float, float]], list[tuple[float, float, float]], list[tuple[float, float]], list[tuple[int, int, int]], int]],
    *,
    nodes_extra: list[dict[str, Any]] | None = None,
    skinned: bool = False,
) -> bytes:
    bin_b = bytearray()
    bvs: list[dict[str, Any]] = []
    accs: list[dict[str, Any]] = []

    def _add_acc(payload: bytes, ct: int, cnt: int, atp: str, *, norm: bool = False) -> int:
        pad = (4 - (len(bin_b) % 4)) % 4
        if pad:
            bin_b.extend(b"\x00" * pad)
        bo = len(bin_b)
        bin_b.extend(payload)
        bvs.append({"buffer": 0, "byteOffset": bo, "byteLength": len(payload)})
        ac: dict[str, Any] = {"bufferView": len(bvs) - 1, "componentType": ct, "count": cnt, "type": atp}
        if norm:
            ac["normalized"] = True
        accs.append(ac)
        return len(accs) - 1

    meshes: list[dict[str, Any]] = []
    nodes: list[dict[str, Any]] = []
    bone_names = ["mixamorig:Hips", "mixamorig:Spine", "mixamorig:Head", "mixamorig:LeftUpLeg", "mixamorig:RightUpLeg", "mixamorig:LeftArm", "mixamorig:RightArm"]
    skins_arr: list[dict[str, Any]] = []
    if skinned:
        for bi, bnm in enumerate(bone_names):
            nd_b: dict[str, Any] = {"name": bnm, "translation": [0.0, 0.9 if bi == 0 else 0.15, 0.0]}
            if bi == 0:
                nd_b["children"] = list(range(1, len(bone_names)))
            nodes.append(nd_b)
        ibm_bytes = bytearray()
        for bi in range(len(bone_names)):
            ty = -0.9 if bi == 0 else -1.05
            ibm_m = [[1.0, 0.0, 0.0, 0.0], [0.0, 1.0, 0.0, ty], [0.0, 0.0, 1.0, 0.0], [0.0, 0.0, 0.0, 1.0]]
            ibm_bytes.extend(struct.pack("<16f", *_mat4_to_col_major(ibm_m)))
        ibm_acc = _add_acc(bytes(ibm_bytes), 5126, len(bone_names), "MAT4")
        skins_arr.append({"joints": list(range(len(bone_names))), "inverseBindMatrices": ibm_acc})

    for p_name, pts, nrms, uvs, tris, mat_i in parts:
        ib = b"".join(struct.pack("<3I", t0, t1, t2) for t0, t1, t2 in tris)
        pb = b"".join(struct.pack("<3f", *p) for p in pts)
        nb = b"".join(struct.pack("<3f", *n) for n in nrms)
        ub = b"".join(struct.pack("<2f", *u) for u in uvs)
        ia = _add_acc(ib, 5125, len(tris) * 3, "SCALAR")
        pa = _add_acc(pb, 5126, len(pts), "VEC3")
        na = _add_acc(nb, 5126, len(nrms), "VEC3")
        ua = _add_acc(ub, 5126, len(uvs), "VEC2")
        attrs: dict[str, int] = {"POSITION": pa, "NORMAL": na, "TEXCOORD_0": ua}
        if skinned:
            jb = b"".join(struct.pack("<4H", k % len(bone_names), (k + 1) % len(bone_names), 0, 0) for k in range(len(pts)))
            wb = b"".join(struct.pack("<4f", 0.72, 0.28, 0.0, 0.0) for _ in range(len(pts)))
            attrs["JOINTS_0"] = _add_acc(jb, 5123, len(pts), "VEC4")
            attrs["WEIGHTS_0"] = _add_acc(wb, 5126, len(pts), "VEC4")
        meshes.append({"name": f"{p_name}_Mesh", "primitives": [{"attributes": attrs, "indices": ia, "material": mat_i}]})
        nd_m: dict[str, Any] = {"name": p_name, "mesh": len(meshes) - 1}
        if skinned:
            nd_m["skin"] = 0
        nodes.append(nd_m)

    if nodes_extra:
        nodes.extend(nodes_extra)

    # Indirect texture mapping: 4 materials -> 6 texture slots -> 3 underlying images (mirrors FPS-LIke atlas structure)
    gltf: dict[str, Any] = {
        "asset": {"version": "2.0"},
        "scene": 0,
        "scenes": [{"nodes": [i for i in range(len(nodes)) if not (skinned and 1 <= i < len(bone_names))]}],
        "nodes": nodes,
        "meshes": meshes,
        "images": [{"uri": "atlas_albedo.webp"}, {"uri": "atlas_orm.webp"}, {"uri": "atlas_normal.webp"}],
        "textures": [{"source": 0}, {"source": 1}, {"source": 2}, {"source": 0}, {"source": 1}, {"source": 2}],
        "materials": [
            {"name": "Primary_PBR", "pbrMetallicRoughness": {"baseColorTexture": {"index": 0}, "metallicRoughnessTexture": {"index": 1}}, "normalTexture": {"index": 2}},
            {"name": "Secondary_PBR", "pbrMetallicRoughness": {"baseColorTexture": {"index": 3}, "metallicRoughnessTexture": {"index": 4}}, "normalTexture": {"index": 5}},
        ],
        "buffers": [{"byteLength": len(bin_b)}],
        "bufferViews": bvs,
        "accessors": accs,
    }
    if skins_arr:
        gltf["skins"] = skins_arr
    return _build_glb_bytes(gltf, bytes(bin_b))


def run_selftest() -> dict[str, Any]:
    if len(EU_27_CODES) != 27:
        raise AssertionError(f"EU_27_CODES must enumerate all 27 EU ISO codes, got {len(EU_27_CODES)}")

    with tempfile.TemporaryDirectory() as td:
        base = Path(td)

        # 1. Skinned humanoid character (>= 4,200 tris, multi-submesh shared skin) -> quantize-pack -> audit PASS
        char_parts = [
            ("Torso_Carrier", *_synth_lobed_tube(0.0, 1.15, 0.0, 0.22, 0.16, 0.65, 1, 24, 30, 0.22), 0),
            ("Head_Helmet", *_synth_lobed_tube(0.0, 1.62, 0.02, 0.13, 0.14, 0.26, 1, 16, 24, -0.18), 1),
            ("Leg_L", *_synth_lobed_tube(-0.11, 0.45, 0.0, 0.09, 0.09, 0.85, 1, 18, 20, 0.28), 0),
            ("Leg_R", *_synth_lobed_tube(0.11, 0.45, 0.0, 0.09, 0.09, 0.85, 1, 18, 20, 0.28), 0),
            ("Arm_L", *_synth_lobed_tube(-0.28, 1.22, 0.08, 0.07, 0.07, 0.62, 2, 16, 18, 0.25), 1),
            ("Arm_R", *_synth_lobed_tube(0.28, 1.22, 0.08, 0.07, 0.07, 0.62, 2, 16, 18, 0.25), 1),
        ]
        char_raw = base / "char_raw.glb"
        char_q16 = base / "char_q16.glb"
        char_raw.write_bytes(_pack_mesh_glb(char_parts, skinned=True))
        qp_char = quantize_pack_glb(char_raw, char_q16)
        if qp_char["ratio"] >= 0.72:
            raise AssertionError(f"16-bit quantization failed to compress skinned character: {qp_char}")
        res_char = audit_dynamic_glb(char_q16, profile="character")
        if not res_char["ok"] or not res_char["quantized"] or res_char["triangles"] < 4000:
            raise AssertionError(f"quantized skinned character failed audit: {res_char}")

        # 2. 1P weapon with required sockets -> quantize-pack -> audit PASS
        wpn_parts = [
            ("Receiver_Body", *_synth_lobed_tube(0.0, 0.04, 0.12, 0.04, 0.06, 0.42, 2, 28, 30, 0.18), 0),
            ("Barrel_Shroud", *_synth_lobed_tube(0.0, 0.05, 0.46, 0.024, 0.024, 0.36, 2, 26, 28, 0.10), 0),
            ("EXPS3_Optic", *_synth_lobed_tube(0.0, 0.11, 0.08, 0.035, 0.038, 0.11, 2, 20, 32, -0.15), 1),
            ("Mag_Curved", *_synth_lobed_tube(0.0, -0.09, 0.16, 0.02, 0.04, 0.18, 1, 16, 20, 0.12), 1),
        ]
        wpn_sockets = [
            {"name": "Muzzle_Socket", "translation": [0.0, 0.05, 0.66], "rotation": [0.0, 0.0, 0.0, 1.0]},
            {"name": "Sight_Aim_Socket", "translation": [0.0, 0.11, 0.08], "rotation": [0.0, 0.0, 0.0, 1.0]},
            {"name": "Grip_R_Socket", "translation": [0.0, -0.06, -0.04], "rotation": [0.0, 0.0, 0.0, 1.0]},
            {"name": "Mag_Grab_Socket", "translation": [0.0, -0.11, 0.16], "rotation": [0.0, 0.0, 0.0, 1.0]},
        ]
        wpn_raw, wpn_q16 = base / "wpn_raw.glb", base / "wpn_q16.glb"
        wpn_raw.write_bytes(_pack_mesh_glb(wpn_parts, nodes_extra=wpn_sockets))
        quantize_pack_glb(wpn_raw, wpn_q16)
        res_wpn = audit_dynamic_glb(wpn_q16, profile="fp_weapon")
        if not res_wpn["ok"] or res_wpn["triangles"] < 4000:
            raise AssertionError(f"quantized 1P weapon failed audit: {res_wpn}")

        # 3. Vehicle with trademark badge + 4 wide forged wheels -> unstripped FAIL, stripped quantize-pack PASS
        veh_parts = [
            ("Chassis_Body", *_synth_lobed_tube(0.0, 0.55, 0.0, 0.92, 0.42, 4.20, 2, 44, 42, 0.24), 0),
            ("Cabin_Canopy", *_synth_lobed_tube(0.0, 0.96, -0.15, 0.72, 0.28, 1.85, 2, 24, 28, 0.30), 1),
            ("Wheel_FL", *_synth_lobed_tube(-0.88, 0.34, 1.32, 0.34, 0.34, 0.26, 0, 16, 24, 0.05), 1),
            ("Wheel_FR", *_synth_lobed_tube(0.88, 0.34, 1.32, 0.34, 0.34, 0.26, 0, 16, 24, 0.05), 1),
            ("Wheel_RL", *_synth_lobed_tube(-0.90, 0.35, -1.34, 0.35, 0.35, 0.29, 0, 16, 24, 0.05), 1),
            ("Wheel_RR", *_synth_lobed_tube(0.90, 0.35, -1.34, 0.35, 0.35, 0.29, 0, 16, 24, 0.05), 1),
            ("Car_Logo_Badge", *_synth_lobed_tube(0.0, 0.62, 2.11, 0.05, 0.05, 0.02, 2, 4, 8, 0.0), 1),
        ]
        veh_raw, veh_q16 = base / "veh_raw.glb", base / "veh_q16.glb"
        veh_raw.write_bytes(_pack_mesh_glb(veh_parts))
        res_veh_dirty = audit_dynamic_glb(veh_raw, profile="vehicle")
        if res_veh_dirty["ok"] or not any(v.startswith("TRADEMARK_NODE_UNSTRIPPED") for v in res_veh_dirty["violations"]):
            raise AssertionError(f"unstripped trademark node escaped audit: {res_veh_dirty}")
        quantize_pack_glb(veh_raw, veh_q16, strip_trademark_nodes=True)
        res_veh = audit_dynamic_glb(veh_q16, profile="vehicle")
        if not res_veh["ok"] or res_veh["triangles"] < 8000:
            raise AssertionError(f"trademark-stripped quantized vehicle failed audit: {res_veh}")

        # 4. Negative regression: paper-thin wheel (w_scale=0.50 -> width 0.075 / dia 0.68 = 0.11 < 0.22)
        paper_parts = veh_parts[:2] + [
            ("Wheel_FL", *_synth_lobed_tube(-0.88, 0.34, 1.32, 0.34, 0.34, 0.075, 0, 18, 26, 0.0), 1),
            ("Wheel_FR", *_synth_lobed_tube(0.88, 0.34, 1.32, 0.34, 0.34, 0.075, 0, 18, 26, 0.0), 1),
            ("Wheel_RL", *_synth_lobed_tube(-0.90, 0.35, -1.34, 0.35, 0.35, 0.075, 0, 18, 26, 0.0), 1),
            ("Wheel_RR", *_synth_lobed_tube(0.90, 0.35, -1.34, 0.35, 0.35, 0.075, 0, 18, 26, 0.0), 1),
        ]
        p_paper = base / "paper_veh.glb"
        p_paper.write_bytes(_pack_mesh_glb(paper_parts))
        res_paper = audit_dynamic_glb(p_paper, profile="vehicle")
        if not any(v.startswith("VEHICLE_PAPER_WHEEL_SQUASH") for v in res_paper["violations"]):
            raise AssertionError(f"paper wheel squash escaped audit: {res_paper}")

        # 5. Negative regression: high-subdivision sphere (>4,200 tris) caught by AT-01 primitive silhouette gate
        sph_pts, sph_nrms, sph_uvs, sph_tris = [], [], [], []
        rings_s, segs_s = 46, 48
        for ri in range(rings_s + 1):
            phi = math.pi * (ri / float(rings_s))
            for si in range(segs_s + 1):
                th = 2.0 * math.pi * (si / float(segs_s))
                nx, ny, nz = math.sin(phi) * math.cos(th), math.cos(phi), math.sin(phi) * math.sin(th)
                sph_pts.append((nx, ny, nz))
                sph_nrms.append((nx, ny, nz))
                sph_uvs.append((si / float(segs_s), ri / float(rings_s)))
        for ri in range(rings_s):
            for si in range(segs_s):
                a = ri * (segs_s + 1) + si
                sph_tris.extend(((a, a + segs_s + 1, a + 1), (a + 1, a + segs_s + 1, a + segs_s + 2)))
        p_sph = base / "sphere_proxy.glb"
        p_sph.write_bytes(_pack_mesh_glb([("Sphere_Proxy", sph_pts, sph_nrms, sph_uvs, sph_tris, 0)]))
        res_sph = audit_dynamic_glb(p_sph, profile="landmark")
        if not any(v.startswith("AT01_PRIMITIVE_SILHOUETTE_DETECTED") for v in res_sph["violations"]):
            raise AssertionError(f"high-tri sphere proxy escaped AT-01 silhouette gate: {res_sph}")

        # 6. Negative regression: stripped-skin character, zero-area [0,0] UV, 0 images & reversed weapon sockets
        deg_parts = [(nm, pts, nrms, [(0.0, 0.0) for _ in uvs], tris, mi_mat) for nm, pts, nrms, uvs, tris, mi_mat in char_parts]
        p_statue = base / "statue_zero_uv.glb"
        gltf_st, bin_st, _ = _parse_glb(_pack_mesh_glb(deg_parts, skinned=False))
        gltf_st["images"] = []
        gltf_st["textures"] = []
        p_statue.write_bytes(_build_glb_bytes(gltf_st, bin_st))
        res_st = audit_dynamic_glb(p_statue, profile="character")
        for req_v in ("CHARACTER_MISSING_SKINNING", "AT02_ZERO_IMAGE_CLOSEUP_ASSET:character", "DEGENERATE_ZERO_AREA_UV:0,0"):
            if req_v not in res_st["violations"]:
                raise AssertionError(f"missing expected statue/UV violation {req_v}: {res_st}")

        bad_wpn_raw = base / "bad_wpn.glb"
        bad_wpn_raw.write_bytes(_pack_mesh_glb(wpn_parts, nodes_extra=[
            {"name": "Muzzle_Socket", "translation": [0.0, 0.05, 0.02]},
            {"name": "Sight_Aim_Socket", "translation": [0.0, 0.11, 0.45]},
            {"name": "Grip_R_Socket", "translation": [0.0, -0.06, -0.04]},
        ]))
        res_bwpn = audit_dynamic_glb(bad_wpn_raw, profile="fp_weapon")
        if "MISSING_REQUIRED_SOCKET:Mag_Grab_Socket" not in res_bwpn["violations"] or not any(v.startswith("WEAPON_SOCKET_AXIS_MISALIGNED") for v in res_bwpn["violations"]):
            raise AssertionError(f"misaligned/missing weapon sockets escaped: {res_bwpn}")

        # 7. Exhaustive EU-27 + EL/EU/EEA/UK/GB/KR Hunyuan3D-2.1, TRELLIS.2 taint & exit-code-2 schema checks
        for r_code in sorted(HUNYUAN3D_21_EXCLUDED_REGIONS):
            s_err, p_v = audit_manifest_licensing({
                "release": {"commercial": True, "targetRegions": [r_code], "attributionBundled": True},
                "assets": [{"id": "hero_a", "provider": "Hunyuan3D-2.1", "license": "Tencent-Hunyuan-3D-2.1-Community"}],
            })
            if s_err or "HUNYUAN3D_21_REGION_FORBIDDEN:hero_a" not in p_v:
                raise AssertionError(f"region {r_code} escaped Hunyuan3D-2.1 gate: {s_err} / {p_v}")

        _, p_trel = audit_manifest_licensing({
            "release": {"commercial": True, "targetRegions": ["US"], "attributionBundled": False, "edgeWorkerMaxMiB": 10.0, "bundleSizeMiB": 10.4},
            "assets": [
                {"id": "prop_t", "provider": "microsoft/TRELLIS.2", "license": "MIT", "nonCommercialDepsUsed": ["nvdiffrast", "briaai/RMBG-2.0"]},
                {"id": "car_c", "provider": "Khronos", "license": "CC-BY-4.0", "trademarkNodesStripped": False},
                {"id": "char_m", "provider": "Meshy-7.1", "license": "CC-BY-4.0", "tier": "free"},
            ],
        })
        for exp_lv in (
            "WORKER_BUNDLE_OVERFLOW:10.40>10.00",
            "TRELLIS2_NONCOMMERCIAL_DEP_TAINT:prop_t",
            "CC_BY_ATTRIBUTION_MISSING:car_c",
            "CC_BY_TRADEMARK_UNSTRIPPED:car_c",
            "FREE_OR_NC_COMMERCIAL_FORBIDDEN:char_m",
        ):
            if exp_lv not in p_trel:
                raise AssertionError(f"missing license violation {exp_lv}: {p_trel}")

        for bad_manifest in (
            {"release": {"commercial": True, "targetRegions": []}, "assets": [{"id": "a", "provider": "CC0", "license": "CC0"}]},
            {"release": {"commercial": True, "targetRegions": ["US"], "expectedMau": True}, "assets": [{"id": "a", "provider": "CC0", "license": "CC0"}]},
            {"release": {"commercial": True, "targetRegions": ["US"], "bundleSizeMiB": 10**400}, "assets": [{"id": "a", "provider": "CC0", "license": "CC0"}]},
        ):
            bad_m_path = base / "bad_manifest.json"
            bad_m_path.write_text(json.dumps(bad_manifest), encoding="utf-8")
            rc = main(["audit", str(char_q16), "--profile", "character", "--manifest", str(bad_m_path)])
            if rc != 2:
                raise AssertionError(f"malformed manifest must exit 2, got {rc} for {bad_manifest}")

        huge_digits_path = base / "huge_digits.json"
        huge_digits_path.write_text('{"release":{"bundleSizeMiB":' + ("9" * 5000) + '},"assets":[]}', encoding="utf-8")
        if main(["audit", str(char_q16), "--manifest", str(huge_digits_path)]) != 2 or main(["audit", str(base / "missing.glb")]) != 2:
            raise AssertionError("5000-digit JSON integer or missing GLB file must exit 2")

    return {"selftest": "AAA_DYNAMIC_GLB_GATE_OK", "eu27Count": len(EU_27_CODES)}


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description=__doc__, allow_abbrev=False)
    ap.add_argument("--selftest", action="store_true")
    sub = ap.add_subparsers(dest="cmd")

    p_aud = sub.add_parser("audit", allow_abbrev=False)
    p_aud.add_argument("glb", type=Path)
    p_aud.add_argument("--profile", choices=tuple(ROLE_MIN_TRIS.keys()), default="character")
    p_aud.add_argument("--manifest", type=Path, default=None)
    p_aud.add_argument("--max-mib", type=float, default=10.0)
    p_aud.add_argument("--min-triangles", type=int, default=None)
    p_aud.add_argument("--allow-custom-rig", action="store_true")

    p_qp = sub.add_parser("quantize-pack", allow_abbrev=False)
    p_qp.add_argument("in_glb", type=Path)
    p_qp.add_argument("out_glb", type=Path)
    p_qp.add_argument("--strip-trademark-nodes", action="store_true")

    try:
        args = ap.parse_args(argv)
    except SystemExit as exc:
        return int(exc.code) if isinstance(exc.code, int) and exc.code != 0 else 2

    if args.selftest and args.cmd is not None:
        print("SCHEMA_ERROR: --selftest cannot be combined with a subcommand", file=sys.stderr)
        return 2

    try:
        if args.selftest:
            print(json.dumps(run_selftest(), ensure_ascii=False))
            return 0
        if args.cmd == "audit":
            res = audit_dynamic_glb(
                args.glb,
                profile=args.profile,
                manifest_path=args.manifest,
                max_mib=args.max_mib,
                min_triangles=args.min_triangles,
                allow_custom_rig=args.allow_custom_rig,
            )
            print(json.dumps(res, ensure_ascii=False, indent=2))
            return 0 if res["ok"] else 1
        if args.cmd == "quantize-pack":
            res_q = quantize_pack_glb(args.in_glb, args.out_glb, strip_trademark_nodes=args.strip_trademark_nodes)
            print(json.dumps(res_q, ensure_ascii=False, indent=2))
            return 0
        ap.print_usage(sys.stderr)
        return 2
    except SchemaInputError as exc:
        print(f"SCHEMA_ERROR: {exc}", file=sys.stderr)
        return 2
    except (OSError, ValueError, AssertionError) as exc:
        print(f"GATE_ERROR: {exc}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
