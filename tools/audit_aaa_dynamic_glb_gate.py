#!/usr/bin/env python3
"""Zero-dependency dynamic GLB 16-bit quantizer, trademark cleaner & AAA offline gate CLI."""
from __future__ import annotations

import argparse
import copy
import hashlib
import json
import math
import os
from pathlib import Path
import re
import struct
import sys
import tempfile
from typing import Any
import zlib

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
ROLE_MIN_TRIS = {"character": 4000, "fp_weapon": 4000, "vehicle": 8000, "horde_unit": 800, "landmark": 2000, "static": 12}
ROLE_MAX_PRIMS = {"character": 8, "fp_weapon": 8, "vehicle": 12, "horde_unit": 2, "landmark": 8, "static": 24}
ROLE_MIN_TEX_DIM = {"character": 256, "fp_weapon": 256, "vehicle": 256, "horde_unit": 192, "landmark": 256, "static": 64}
CLOSEUP_PROFILES = {"character", "fp_weapon", "vehicle", "horde_unit", "landmark"}
TEXTURE_REQUIRED_PROFILES = {"character", "fp_weapon", "vehicle", "horde_unit"}
EXT_MAT_TEX_SLOTS: dict[str, tuple[str, ...]] = {
    "KHR_materials_clearcoat": ("clearcoatTexture", "clearcoatRoughnessTexture", "clearcoatNormalTexture"),
    "KHR_materials_specular": ("specularTexture", "specularColorTexture"),
    "KHR_materials_sheen": ("sheenColorTexture", "sheenRoughnessTexture"),
    "KHR_materials_transmission": ("transmissionTexture",),
    "KHR_materials_volume": ("thicknessTexture",),
    "KHR_materials_iridescence": ("iridescenceTexture", "iridescenceThicknessTexture"),
    "KHR_materials_anisotropy": ("anisotropyTexture",),
}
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


def _round_half_away(v: float) -> int:
    return int(math.floor(v + 0.5)) if v >= 0.0 else -int(math.floor(-v + 0.5))


def _iter_all_mat_tex_infos(mat_obj: dict[str, Any]) -> list[dict[str, Any]]:
    pbr_m = mat_obj.get("pbrMetallicRoughness") if isinstance(mat_obj.get("pbrMetallicRoughness"), dict) else {}
    out_t: list[dict[str, Any]] = []
    for tinfo in (
        pbr_m.get("baseColorTexture"),
        pbr_m.get("metallicRoughnessTexture"),
        mat_obj.get("normalTexture"),
        mat_obj.get("occlusionTexture"),
        mat_obj.get("emissiveTexture"),
    ):
        if isinstance(tinfo, dict):
            out_t.append(tinfo)
    exts_m = mat_obj.get("extensions") if isinstance(mat_obj.get("extensions"), dict) else {}
    for ext_nm, slot_names in EXT_MAT_TEX_SLOTS.items():
        ext_d = exts_m.get(ext_nm)
        if isinstance(ext_d, dict):
            for s_nm in slot_names:
                tinfo_e = ext_d.get(s_nm)
                if isinstance(tinfo_e, dict):
                    out_t.append(tinfo_e)
    return out_t


def _sniff_image_dims(blob: bytes) -> tuple[str, int, int, str] | None:
    if len(blob) >= 24 and blob[:8] == b"\x89PNG\r\n\x1a\n" and blob[12:16] == b"IHDR":
        w, h = struct.unpack_from(">II", blob, 16)
        return ("image/png", w, h, ".png") if w > 0 and h > 0 else None
    if len(blob) >= 25 and blob[:4] == b"RIFF" and blob[8:12] == b"WEBP":
        ck = blob[12:16]
        if ck == b"VP8 " and len(blob) >= 30 and blob[23:26] == b"\x9d\x01\x2a":
            w = struct.unpack_from("<H", blob, 26)[0] & 0x3FFF
            h = struct.unpack_from("<H", blob, 28)[0] & 0x3FFF
            return ("image/webp", w, h, ".webp") if w > 0 and h > 0 else None
        if ck == b"VP8L" and blob[20] == 0x2F:
            bits = struct.unpack_from("<I", blob, 21)[0]
            w, h = (bits & 0x3FFF) + 1, ((bits >> 14) & 0x3FFF) + 1
            return ("image/webp", w, h, ".webp") if w > 0 and h > 0 else None
        if ck == b"VP8X" and len(blob) >= 30:
            w = int.from_bytes(blob[24:27], "little") + 1
            h = int.from_bytes(blob[27:30], "little") + 1
            return ("image/webp", w, h, ".webp") if w > 0 and h > 0 else None
        return None
    if len(blob) >= 4 and blob[:2] == b"\xff\xd8":
        pos = 2
        sof_set = {0xC0, 0xC1, 0xC2, 0xC3, 0xC5, 0xC6, 0xC7, 0xC9, 0xCA, 0xCB, 0xCD, 0xCE, 0xCF}
        while pos + 1 < len(blob):
            if blob[pos] != 0xFF:
                return None
            while pos < len(blob) and blob[pos] == 0xFF:
                pos += 1
            if pos >= len(blob):
                break
            mk = blob[pos]
            pos += 1
            if mk in (0xD8, 0xD9, 0x01) or 0xD0 <= mk <= 0xD7:
                continue
            if pos + 2 > len(blob):
                return None
            seg_len = struct.unpack_from(">H", blob, pos)[0]
            if seg_len < 2 or pos + seg_len > len(blob):
                return None
            if mk in sof_set and seg_len >= 7:
                h, w = struct.unpack_from(">HH", blob, pos + 3)
                return ("image/jpeg", w, h, ".jpg") if w > 0 and h > 0 else None
            pos += seg_len
        return None
    if len(blob) >= 28 and blob[:12] == b"\xabKTX 20\xbb\r\n\x1a\n":
        w, h = struct.unpack_from("<II", blob, 20)
        return ("image/ktx2", w, h, ".ktx2") if w > 0 and h > 0 else None
    return None


def decode_meshopt_buffer(src: bytes, count: int, stride: int, mode: str, flt: str = "NONE") -> bytes:
    """Bit-exact pure-Python EXT_meshopt_compression / KHR_meshopt_compression decoder (v0/v1 + all 4 filters)."""
    if count <= 0 or stride <= 0 or count * stride > MAX_GLB_BYTES:
        raise ValueError("INVALID_MESHOPT_DIMENSIONS")
    n_src = len(src)
    if mode == "ATTRIBUTES":
        if (stride % 4) != 0 or stride > 256 or n_src < 1:
            raise ValueError("INVALID_MESHOPT_ATTR_STRIDE")
        hdr = src[0]
        if hdr not in (0xA0, 0xA1):
            raise ValueError(f"INVALID_MESHOPT_ATTR_HEADER:{hdr}")
        ver = hdr - 0xA0
        ch_cnt = stride // 4
        tail_data = stride + (ch_cnt if ver == 1 else 0)
        min_tail = 24 if ver == 1 else 32
        if n_src < 1 + max(min_tail, tail_data):
            raise ValueError("TRUNCATED_MESHOPT_ATTR_TAIL")
        data_end = n_src - max(min_tail, tail_data)
        base_off = n_src - tail_data
        baseline = bytearray(src[base_off : base_off + stride])
        ch_modes = list(src[base_off + stride : n_src]) if ver == 1 else [0] * ch_cnt
        for cm_b in ch_modes:
            if (cm_b & 0x0F) > 2 or ((cm_b & 0x0F) in (0, 1) and (cm_b >> 4) != 0):
                raise ValueError("INVALID_MESHOPT_CHANNEL_MODE")
        out = bytearray(count * stride)
        off = 1
        max_blk = min((8192 // stride) & ~15, 256)
        done = 0
        while done < count:
            blk_n = min(count - done, max_blk)
            grp_n = (blk_n + 15) // 16
            if ver == 1:
                if off + ch_cnt > data_end:
                    raise ValueError("TRUNCATED_MESHOPT_CONTROL")
                ctrls = [(src[off + (bi >> 2)] >> ((bi & 3) * 2)) & 3 for bi in range(stride)]
                off += ch_cnt
            else:
                ctrls = [-1] * stride
            cols = [bytearray(grp_n * 16) for _ in range(stride)]
            for bi in range(stride):
                cm_ctrl = ctrls[bi]
                if cm_ctrl == 2:
                    continue
                if cm_ctrl == 3:
                    if off + blk_n > data_end:
                        raise ValueError("TRUNCATED_MESHOPT_LITERAL")
                    cols[bi][:blk_n] = src[off : off + blk_n]
                    off += blk_n
                    continue
                hdr_bytes = (grp_n + 3) // 4
                if off + hdr_bytes > data_end:
                    raise ValueError("TRUNCATED_MESHOPT_GROUP_HEADER")
                gh = src[off : off + hdr_bytes]
                off += hdr_bytes
                col = cols[bi]
                for gi in range(grp_n):
                    gmode = (gh[gi >> 2] >> ((gi & 3) * 2)) & 3
                    bits = (0, 2, 4, 8)[gmode] if ver == 0 else ((0, 1, 2, 4)[gmode] if cm_ctrl == 0 else (1, 2, 4, 8)[gmode])
                    g_off = gi * 16
                    if bits == 0:
                        continue
                    if bits == 8:
                        if off + 16 > data_end:
                            raise ValueError("TRUNCATED_MESHOPT_RAW16")
                        col[g_off : g_off + 16] = src[off : off + 16]
                        off += 16
                    elif bits == 1:
                        if off + 2 > data_end:
                            raise ValueError("TRUNCATED_MESHOPT_1B")
                        b0, b1 = src[off], src[off + 1]
                        off += 2
                        for k in range(16):
                            bit = ((b0 >> k) & 1) if k < 8 else ((b1 >> (k - 8)) & 1)
                            if bit == 1:
                                if off >= data_end:
                                    raise ValueError("TRUNCATED_MESHOPT_SENTINEL1")
                                col[g_off + k] = src[off]
                                off += 1
                    elif bits == 2:
                        if off + 4 > data_end:
                            raise ValueError("TRUNCATED_MESHOPT_2B")
                        pk = src[off : off + 4]
                        off += 4
                        for k in range(16):
                            v2 = (pk[k >> 2] >> (6 - (k & 3) * 2)) & 3
                            if v2 == 3:
                                if off >= data_end:
                                    raise ValueError("TRUNCATED_MESHOPT_SENTINEL2")
                                col[g_off + k] = src[off]
                                off += 1
                            else:
                                col[g_off + k] = v2
                    else:
                        if off + 8 > data_end:
                            raise ValueError("TRUNCATED_MESHOPT_4B")
                        pk = src[off : off + 8]
                        off += 8
                        for k in range(16):
                            v4 = (pk[k >> 1] >> (4 - (k & 1) * 4)) & 15
                            if v4 == 15:
                                if off >= data_end:
                                    raise ValueError("TRUNCATED_MESHOPT_SENTINEL4")
                                col[g_off + k] = src[off]
                                off += 1
                            else:
                                col[g_off + k] = v4
            for ci in range(ch_cnt):
                cm_low = ch_modes[ci] & 0x0F
                rot = (ch_modes[ci] >> 4) & 31
                b_start = ci * 4
                if cm_low == 0:
                    for bi in range(b_start, b_start + 4):
                        prev = baseline[bi]
                        col = cols[bi]
                        for ei in range(blk_n):
                            dv = col[ei]
                            uz = ((~(dv >> 1)) & 0xFF) if (dv & 1) else (dv >> 1)
                            prev = (prev + uz) & 0xFF
                            out[(done + ei) * stride + bi] = prev
                        baseline[bi] = prev
                elif cm_low == 1:
                    for sub in (0, 2):
                        bi = b_start + sub
                        prev16 = baseline[bi] | (baseline[bi + 1] << 8)
                        c0, c1 = cols[bi], cols[bi + 1]
                        for ei in range(blk_n):
                            dv16 = c0[ei] | (c1[ei] << 8)
                            uz16 = ((~(dv16 >> 1)) & 0xFFFF) if (dv16 & 1) else (dv16 >> 1)
                            prev16 = (prev16 + uz16) & 0xFFFF
                            dst_i = (done + ei) * stride + bi
                            out[dst_i] = prev16 & 0xFF
                            out[dst_i + 1] = (prev16 >> 8) & 0xFF
                        baseline[bi], baseline[bi + 1] = prev16 & 0xFF, (prev16 >> 8) & 0xFF
                else:
                    prev32 = struct.unpack_from("<I", baseline, b_start)[0]
                    c0, c1, c2, c3 = cols[b_start], cols[b_start + 1], cols[b_start + 2], cols[b_start + 3]
                    for ei in range(blk_n):
                        d32 = c0[ei] | (c1[ei] << 8) | (c2[ei] << 16) | (c3[ei] << 24)
                        ur = ((d32 >> rot) | ((d32 << ((32 - rot) & 31)) & 0xFFFFFFFF)) if rot else d32
                        prev32 = (prev32 ^ ur) & 0xFFFFFFFF
                        struct.pack_into("<I", out, (done + ei) * stride + b_start, prev32)
                    struct.pack_into("<I", baseline, b_start, prev32)
            done += blk_n
        if off != data_end:
            raise ValueError("MESHOPT_ATTR_TRAILING_BYTES")
        if flt == "OCTAHEDRAL":
            if stride not in (4, 8):
                raise ValueError("INVALID_OCT_STRIDE")
            fmt_o, imax = ("<4b", 127.0) if stride == 4 else ("<4h", 32767.0)
            for ei in range(count):
                x0, y0, z1, w0 = struct.unpack_from(fmt_o, out, ei * stride)
                if z1 <= 0:
                    raise ValueError("INVALID_OCT_ONE")
                fx, fy = x0 / float(z1), y0 / float(z1)
                fz = 1.0 - abs(fx) - abs(fy)
                t = min(fz, 0.0)
                fx -= math.copysign(t, fx)
                fy -= math.copysign(t, fy)
                ln = math.sqrt(fx * fx + fy * fy + fz * fz) or 1.0
                lim = int(imax)
                struct.pack_into(fmt_o, out, ei * stride, max(-lim, min(lim, _round_half_away(fx / ln * imax))), max(-lim, min(lim, _round_half_away(fy / ln * imax))), max(-lim, min(lim, _round_half_away(fz / ln * imax))), w0)
        elif flt == "QUATERNION":
            if stride != 8:
                raise ValueError("INVALID_QUAT_STRIDE")
            inv_s2 = 1.0 / math.sqrt(2.0)
            for ei in range(count):
                q0, q1, q2, q3 = struct.unpack_from("<4h", out, ei * 8)
                mc = q3 & 3
                one = float(q3 | 3)
                if one <= 0.0:
                    raise ValueError("INVALID_QUAT_ONE")
                fx, fy, fz = (q0 / one) * inv_s2, (q1 / one) * inv_s2, (q2 / one) * inv_s2
                fw = math.sqrt(max(0.0, 1.0 - fx * fx - fy * fy - fz * fz))
                rq = [0, 0, 0, 0]
                rq[(mc + 1) & 3] = max(-32767, min(32767, _round_half_away(fx * 32767.0)))
                rq[(mc + 2) & 3] = max(-32767, min(32767, _round_half_away(fy * 32767.0)))
                rq[(mc + 3) & 3] = max(-32767, min(32767, _round_half_away(fz * 32767.0)))
                rq[mc] = max(-32767, min(32767, _round_half_away(fw * 32767.0)))
                struct.pack_into("<4h", out, ei * 8, *rq)
        elif flt == "EXPONENTIAL":
            for pos_e in range(0, count * stride, 4):
                iv = struct.unpack_from("<i", out, pos_e)[0]
                exp_v = iv >> 24
                mant = iv & 0xFFFFFF
                if mant & 0x800000:
                    mant -= 0x1000000
                struct.pack_into("<f", out, pos_e, math.ldexp(float(mant), max(-100, min(100, exp_v))))
        elif flt == "COLOR":
            if stride not in (4, 8):
                raise ValueError("INVALID_COLOR_STRIDE")
            is8 = stride == 4
            umax = 255.0 if is8 else 65535.0
            lim_u = int(umax)
            for ei in range(count):
                if is8:
                    y_c, co, cg, a_in = struct.unpack_from("<BbbB", out, ei * 4)
                else:
                    y_c, co, cg, a_in = struct.unpack_from("<HhhH", out, ei * 8)
                if a_in == 0:
                    raise ValueError("INVALID_COLOR_ALPHA_MSB")
                as_m = (1 << a_in.bit_length()) - 1
                r_c, g_c, b_c = y_c + co - cg, y_c + cg, y_c - co - cg
                a_exp = a_in & (as_m >> 1)
                a_exp = (a_exp << 1) | (a_exp & 1)
                ss = umax / float(as_m)
                rgba = tuple(max(0, min(lim_u, _round_half_away(float(ch_v) * ss))) for ch_v in (r_c, g_c, b_c, a_exp))
                struct.pack_into("<4B" if is8 else "<4H", out, ei * stride, *rgba)
        elif flt not in ("NONE", ""):
            raise ValueError(f"UNKNOWN_MESHOPT_FILTER:{flt}")
        return bytes(out)

    def _read_v7(pos_v: int, lim_v: int) -> tuple[int, int]:
        val_v, sh_v = 0, 0
        for _ in range(5):
            if pos_v >= lim_v:
                raise ValueError("TRUNCATED_MESHOPT_VARINT")
            bt_v = src[pos_v]
            pos_v += 1
            val_v = (val_v | ((bt_v & 0x7F) << sh_v)) & 0xFFFFFFFF
            if (bt_v & 0x80) == 0:
                return val_v, pos_v
            sh_v += 7
        raise ValueError("OVERFLOW_MESHOPT_VARINT")

    if mode == "TRIANGLES":
        if (count % 3) != 0 or stride not in (2, 4):
            raise ValueError("INVALID_MESHOPT_TRI_PARAMS")
        tri_cnt = count // 3
        if n_src < 1 + tri_cnt + 16 or src[0] != 0xE1:
            raise ValueError("INVALID_MESHOPT_TRI_HEADER")
        codeaux = src[n_src - 16 : n_src]
        if codeaux[14] != 0 or codeaux[15] != 0 or any((b_c & 0xF) == 0xF or (b_c >> 4) == 0xF for b_c in codeaux):
            raise ValueError("INVALID_MESHOPT_CODEAUX")
        d_pos, d_end = 1 + tri_cnt, n_src - 16
        nxt, lst = 0, 0
        efifo: list[tuple[int, int] | None] = [None] * 16
        vfifo: list[int | None] = [None] * 16
        ep, vp = 0, 0
        out_t = bytearray(count * stride)
        tfmt = "<3H" if stride == 2 else "<3I"
        tmask = 0xFFFF if stride == 2 else 0xFFFFFFFF

        def _pe(ea: int, eb: int) -> None:
            nonlocal ep
            efifo[ep] = (ea, eb)
            ep = (ep + 1) & 15

        def _pv(vv: int) -> None:
            nonlocal vp
            vfifo[vp] = vv
            vp = (vp + 1) & 15

        def _ge(idx_e: int) -> tuple[int, int]:
            ent = efifo[(ep - 1 - idx_e) & 15]
            if ent is None:
                raise ValueError("UNINITIALIZED_EDGE_FIFO")
            return ent

        def _gv(idx_v: int) -> int:
            ent = vfifo[(vp - 1 - idx_v) & 15]
            if ent is None:
                raise ValueError("UNINITIALIZED_VERTEX_FIFO")
            return ent

        def _dec_idx() -> int:
            nonlocal d_pos, lst
            vv, d_pos = _read_v7(d_pos, d_end)
            dl = ((~(vv >> 1)) & 0xFFFFFFFF) if (vv & 1) else (vv >> 1)
            lst = (lst + dl) & 0xFFFFFFFF
            return lst

        for ti in range(tri_cnt):
            cd = src[1 + ti]
            hi, lo = cd >> 4, cd & 15
            if hi < 15:
                a, b_i = _ge(hi)
                if lo == 0:
                    c_i = nxt; nxt = (nxt + 1) & 0xFFFFFFFF
                    _pe(c_i, b_i); _pe(a, c_i); _pv(c_i)
                elif lo < 13:
                    c_i = _gv(lo)
                    _pe(c_i, b_i); _pe(a, c_i)
                elif lo in (13, 14):
                    lst = (lst - 1) & 0xFFFFFFFF if lo == 13 else (lst + 1) & 0xFFFFFFFF
                    c_i = lst
                    _pe(c_i, b_i); _pe(a, c_i); _pv(c_i)
                else:
                    c_i = _dec_idx()
                    _pe(c_i, b_i); _pe(a, c_i); _pv(c_i)
            elif lo < 14:
                ca = codeaux[lo]
                z_c, w_c = ca >> 4, ca & 15
                a = nxt; nxt = (nxt + 1) & 0xFFFFFFFF
                b_i = nxt if z_c == 0 else _gv(z_c - 1)
                if z_c == 0:
                    nxt = (nxt + 1) & 0xFFFFFFFF
                c_i = nxt if w_c == 0 else _gv(w_c - 1)
                if w_c == 0:
                    nxt = (nxt + 1) & 0xFFFFFFFF
                _pe(b_i, a); _pe(c_i, b_i); _pe(a, c_i)
                _pv(a)
                if z_c == 0:
                    _pv(b_i)
                if w_c == 0:
                    _pv(c_i)
            else:
                if d_pos >= d_end:
                    raise ValueError("TRUNCATED_MESHOPT_TRI_EXTRA")
                zw = src[d_pos]; d_pos += 1
                if zw == 0:
                    nxt = 0
                z_c, w_c = zw >> 4, zw & 15
                a = nxt if lo == 14 else _dec_idx()
                if lo == 14:
                    nxt = (nxt + 1) & 0xFFFFFFFF
                if z_c == 0:
                    b_i = nxt; nxt = (nxt + 1) & 0xFFFFFFFF
                elif z_c < 15:
                    b_i = _gv(z_c - 1)
                else:
                    b_i = _dec_idx()
                if w_c == 0:
                    c_i = nxt; nxt = (nxt + 1) & 0xFFFFFFFF
                elif w_c < 15:
                    c_i = _gv(w_c - 1)
                else:
                    c_i = _dec_idx()
                _pe(b_i, a); _pe(c_i, b_i); _pe(a, c_i)
                _pv(a)
                if z_c in (0, 15):
                    _pv(b_i)
                if w_c in (0, 15):
                    _pv(c_i)
            struct.pack_into(tfmt, out_t, ti * 3 * stride, a & tmask, b_i & tmask, c_i & tmask)
        if d_pos != d_end:
            raise ValueError("MESHOPT_TRI_TRAILING_BYTES")
        return bytes(out_t)

    if mode == "INDICES":
        if stride not in (2, 4) or n_src < 5 or src[0] != 0xD1:
            raise ValueError("INVALID_MESHOPT_SEQ_HEADER")
        d_pos, d_end = 1, n_src - 4
        last2 = [0, 0]
        out_s = bytearray(count * stride)
        sfmt, smask = ("<H", 0xFFFF) if stride == 2 else ("<I", 0xFFFFFFFF)
        for ei in range(count):
            vv, d_pos = _read_v7(d_pos, d_end)
            bi_s = vv & 1
            dl_s = ((~(vv >> 2)) & 0xFFFFFFFF) if (vv & 2) else (vv >> 2)
            last2[bi_s] = (last2[bi_s] + dl_s) & 0xFFFFFFFF
            struct.pack_into(sfmt, out_s, ei * stride, last2[bi_s] & smask)
        if d_pos != d_end:
            raise ValueError("MESHOPT_SEQ_TRAILING_BYTES")
        return bytes(out_s)

    raise ValueError(f"UNKNOWN_MESHOPT_MODE:{mode}")


def encode_meshopt_v0_attributes(raw: bytes, count: int, stride: int) -> bytes:
    """Zero-dep pure-Python EXT_meshopt_compression v0 (0xa0) vertex attribute encoder compatible with MeshoptDecoder."""
    if count <= 0 or (stride % 4) != 0 or stride > 256 or len(raw) != count * stride:
        raise ValueError("INVALID_MESHOPT_ENCODE_ATTR_ARGS")
    out = bytearray([0xA0])
    prev_cols = bytearray(raw[:stride])
    max_blk = min((8192 // stride) & ~15, 256)
    done = 0
    while done < count:
        blk_n = min(count - done, max_blk)
        grp_n = (blk_n + 15) // 16
        for bi in range(stride):
            zcol = [0] * (grp_n * 16)
            prev = prev_cols[bi]
            for ei in range(blk_n):
                cur = raw[(done + ei) * stride + bi]
                d = (cur - prev) & 0xFF
                zcol[ei] = ((~(d << 1)) & 0xFF) if (d & 0x80) else ((d << 1) & 0xFF)
                prev = cur
            prev_cols[bi] = prev
            gh = bytearray((grp_n + 3) // 4)
            g_payload = bytearray()
            for gi in range(grp_n):
                gv = zcol[gi * 16 : gi * 16 + 16]
                if all(x == 0 for x in gv):
                    gm = 0
                else:
                    c2 = 4 + sum(1 for x in gv if x >= 3)
                    c4 = 8 + sum(1 for x in gv if x >= 15)
                    if c2 <= c4 and c2 < 16:
                        gm = 1
                        for q in range(4):
                            b_pk = 0
                            for s in range(4):
                                b_pk |= min(gv[q * 4 + s], 3) << (6 - s * 2)
                            g_payload.append(b_pk)
                        for x in gv:
                            if x >= 3:
                                g_payload.append(x)
                    elif c4 < 16:
                        gm = 2
                        for q in range(8):
                            g_payload.append((min(gv[q * 2], 15) << 4) | min(gv[q * 2 + 1], 15))
                        for x in gv:
                            if x >= 15:
                                g_payload.append(x)
                    else:
                        gm = 3
                        g_payload.extend(gv)
                gh[gi >> 2] |= gm << ((gi & 3) * 2)
            out.extend(gh)
            out.extend(g_payload)
        done += blk_n
    if stride < 32:
        out.extend(b"\x00" * (32 - stride))
    out.extend(raw[:stride])
    return bytes(out)


def encode_meshopt_v1_triangles(raw: bytes, count: int, stride: int) -> bytes:
    """Zero-dep pure-Python EXT_meshopt_compression v1 (0xe1) triangle index encoder with 16-entry edge/vertex FIFOs."""
    if (count % 3) != 0 or stride not in (2, 4) or len(raw) != count * stride:
        raise ValueError("INVALID_MESHOPT_ENCODE_TRI_ARGS")
    tri_cnt = count // 3
    ifmt = "<3H" if stride == 2 else "<3I"
    codeaux = bytes((0x00, 0x76, 0x87, 0x56, 0x67, 0x78, 0xA9, 0x86, 0x65, 0x89, 0x68, 0x98, 0x01, 0x69, 0x00, 0x00))
    codes = bytearray()
    extra = bytearray()
    efifo: list[tuple[int, int] | None] = [None] * 16
    vfifo: list[int | None] = [None] * 16
    ep, vp = 0, 0
    nxt, lst = 0, 0

    def _pe(ea: int, eb: int) -> None:
        nonlocal ep
        efifo[ep] = (ea, eb)
        ep = (ep + 1) & 15

    def _pv(vv: int) -> None:
        nonlocal vp
        vfifo[vp] = vv
        vp = (vp + 1) & 15

    def _find_edge(ea: int, eb: int) -> int:
        for idx_e in range(15):
            if efifo[(ep - 1 - idx_e) & 15] == (ea, eb):
                return idx_e
        return -1

    def _find_vert(vv: int, lo_min: int, lo_max: int) -> int:
        for idx_v in range(lo_min, lo_max + 1):
            if vfifo[(vp - 1 - idx_v) & 15] == vv:
                return idx_v
        return -1

    def _emit_v7_delta(target_v: int) -> None:
        nonlocal lst
        d32 = (target_v - lst) & 0xFFFFFFFF
        lst = target_v & 0xFFFFFFFF
        zz = ((~(d32 << 1)) & 0xFFFFFFFF) if (d32 & 0x80000000) else ((d32 << 1) & 0xFFFFFFFF)
        while zz >= 0x80:
            extra.append((zz & 0x7F) | 0x80)
            zz >>= 7
        extra.append(zz & 0x7F)

    for ti in range(tri_cnt):
        i0, i1, i2 = struct.unpack_from(ifmt, raw, ti * 3 * stride)
        matched = False
        for a, b_i, c_i in ((i0, i1, i2), (i1, i2, i0), (i2, i0, i1)):
            ehi = _find_edge(a, b_i)
            if ehi >= 0:
                if c_i == nxt:
                    codes.append((ehi << 4) | 0)
                    nxt = (nxt + 1) & 0xFFFFFFFF
                    _pe(c_i, b_i); _pe(a, c_i); _pv(c_i)
                else:
                    vlo = _find_vert(c_i, 1, 12)
                    if vlo >= 1:
                        codes.append((ehi << 4) | vlo)
                        _pe(c_i, b_i); _pe(a, c_i)
                    elif c_i == ((lst - 1) & 0xFFFFFFFF):
                        codes.append((ehi << 4) | 13)
                        lst = c_i
                        _pe(c_i, b_i); _pe(a, c_i); _pv(c_i)
                    elif c_i == ((lst + 1) & 0xFFFFFFFF):
                        codes.append((ehi << 4) | 14)
                        lst = c_i
                        _pe(c_i, b_i); _pe(a, c_i); _pv(c_i)
                    else:
                        codes.append((ehi << 4) | 15)
                        _emit_v7_delta(c_i)
                        _pe(c_i, b_i); _pe(a, c_i); _pv(c_i)
                matched = True
                break
        if matched:
            continue
        if i0 == nxt and i1 == ((nxt + 1) & 0xFFFFFFFF) and i2 == ((nxt + 2) & 0xFFFFFFFF):
            codes.append(0xF0)
            nxt = (nxt + 3) & 0xFFFFFFFF
            _pe(i1, i0); _pe(i2, i1); _pe(i0, i2)
            _pv(i0); _pv(i1); _pv(i2)
        else:
            codes.append(0xFF)
            extra.append(0xFF)
            _emit_v7_delta(i0)
            _emit_v7_delta(i1)
            _emit_v7_delta(i2)
            _pe(i1, i0); _pe(i2, i1); _pe(i0, i2)
            _pv(i0); _pv(i1); _pv(i2)
    return bytes([0xE1]) + bytes(codes) + bytes(extra) + codeaux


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


def _normal_mat3(m: list[list[float]]) -> list[list[float]]:
    c00 = m[1][1] * m[2][2] - m[1][2] * m[2][1]
    c01 = -(m[1][0] * m[2][2] - m[1][2] * m[2][0])
    c02 = m[1][0] * m[2][1] - m[1][1] * m[2][0]
    c10 = -(m[0][1] * m[2][2] - m[0][2] * m[2][1])
    c11 = m[0][0] * m[2][2] - m[0][2] * m[2][0]
    c12 = -(m[0][0] * m[2][1] - m[0][1] * m[2][0])
    c20 = m[0][1] * m[1][2] - m[0][2] * m[1][1]
    c21 = -(m[0][0] * m[1][2] - m[0][2] * m[1][0])
    c22 = m[0][0] * m[1][1] - m[0][1] * m[1][0]
    det = m[0][0] * c00 + m[0][1] * c01 + m[0][2] * c02
    sgn = -1.0 if det < 0.0 else 1.0
    return [
        [sgn * c00, sgn * c01, sgn * c02, 0.0],
        [sgn * c10, sgn * c11, sgn * c12, 0.0],
        [sgn * c20, sgn * c21, sgn * c22, 0.0],
        [0.0, 0.0, 0.0, 1.0],
    ]


def _anisotropy_ratio_3x3(m: list[list[float]]) -> tuple[float, float]:
    cols = [(m[0][c], m[1][c], m[2][c]) for c in range(3)]
    lens = [math.sqrt(v[0] * v[0] + v[1] * v[1] + v[2] * v[2]) for v in cols]
    lmin, lmax = min(lens), max(lens)
    if lmin <= 1e-12:
        return math.inf, 1.0
    max_cos = 0.0
    for i, j in ((0, 1), (0, 2), (1, 2)):
        cos_ij = abs(cols[i][0] * cols[j][0] + cols[i][1] * cols[j][1] + cols[i][2] * cols[j][2]) / (lens[i] * lens[j])
        max_cos = max(max_cos, cos_ij)
    return lmax / lmin, max_cos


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
    min_tex_dim: int | None = None,
    allow_custom_rig: bool = False,
) -> dict[str, Any]:
    if profile not in ROLE_MIN_TRIS:
        raise SchemaInputError(f"UNSUPPORTED_PROFILE:{profile}")
    if _to_finite_float(max_mib) is None or max_mib <= 0.0:
        raise SchemaInputError("INVALID_MAX_MIB")
    if min_triangles is not None and (not _is_int(min_triangles) or min_triangles < 1):
        raise SchemaInputError("INVALID_MIN_TRIANGLES")
    if min_tex_dim is not None and (not _is_int(min_tex_dim) or min_tex_dim < 0):
        raise SchemaInputError("INVALID_MIN_TEX_DIM")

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
                and mo.get("filter", "NONE") in ("NONE", "OCTAHEDRAL", "QUATERNION", "EXPONENTIAL", "COLOR")
                and bl == mo["count"] * mo["byteStride"]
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

    decoded_bv_cache: dict[int, bytes | None] = {}

    def _raw_accessor(ai: int) -> tuple[dict[str, Any], bytes, int, int] | None:
        if not (_is_int(ai) and 0 <= ai < len(accs) and isinstance(accs[ai], dict)):
            return None
        ac = accs[ai]
        abv = ac.get("bufferView")
        if not (_is_int(abv) and 0 <= abv < len(bvs) and isinstance(bvs[abv], dict)):
            return None
        bv0 = bvs[abv]
        ct0, atp0, cnt0, abo0 = ac["componentType"], ac["type"], ac["count"], ac.get("byteOffset", 0)
        esz0 = COMP_BYTES[ct0] * TYPE_ARITY[atp0]
        st0 = bv0.get("byteStride")
        step0 = st0 if (_is_int(st0) and st0 >= esz0 and (st0 % 4) == 0) else (esz0 if st0 is None else -1)
        if step0 < esz0 or not (_is_int(abo0) and abo0 >= 0):
            return None
        if abv in meshopt_bvs:
            if abv not in decoded_bv_cache:
                ext_bv0 = bv0.get("extensions") if isinstance(bv0.get("extensions"), dict) else {}
                mo0 = ext_bv0.get("EXT_meshopt_compression") or ext_bv0.get("KHR_meshopt_compression")
                if (
                    not isinstance(mo0, dict)
                    or mo0.get("buffer") != 0
                    or not bufs
                    or "uri" in bufs[0]
                    or not (_is_int(mo0.get("byteOffset", 0)) and _is_int(mo0.get("byteLength")) and _is_int(mo0.get("count")) and _is_int(mo0.get("byteStride")))
                ):
                    decoded_bv_cache[abv] = None
                else:
                    m_bo = mo0.get("byteOffset", 0)
                    m_bl = mo0["byteLength"]
                    if m_bo < 0 or m_bl <= 0 or m_bo + m_bl > len(bin_blob):
                        decoded_bv_cache[abv] = None
                    else:
                        try:
                            dec_b = decode_meshopt_buffer(
                                bin_blob[m_bo : m_bo + m_bl],
                                int(mo0["count"]),
                                int(mo0["byteStride"]),
                                str(mo0.get("mode", "")),
                                str(mo0.get("filter", "NONE")),
                            )
                            if len(dec_b) != bv0.get("byteLength"):
                                viols.append(f"CORRUPT_MESHOPT_BITSTREAM:{abv}")
                                decoded_bv_cache[abv] = None
                            else:
                                decoded_bv_cache[abv] = dec_b
                        except (ValueError, struct.error):
                            viols.append(f"CORRUPT_MESHOPT_BITSTREAM:{abv}")
                            decoded_bv_cache[abv] = None
            src_bytes = decoded_bv_cache[abv]
            if src_bytes is None:
                return None
            base0 = abo0
        else:
            if bv0.get("buffer") != 0 or bv0.get("buffer") in meshopt_dummy_bufs or not bufs or "uri" in bufs[0]:
                return None
            bvo0 = bv0.get("byteOffset", 0)
            if not (_is_int(bvo0) and bvo0 >= 0):
                return None
            src_bytes = bin_blob
            base0 = bvo0 + abo0
        if base0 < 0 or base0 + (cnt0 - 1) * step0 + esz0 > len(src_bytes):
            return None
        return ac, src_bytes, base0, step0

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

    # 2. Indirect texture -> image chain, embedded resolution floor & duplicate SHA-256 gate
    req_tex_dim = min_tex_dim if min_tex_dim is not None else (ROLE_MIN_TEX_DIM[profile] if profile in TEXTURE_REQUIRED_PROFILES else 0)
    seen_img_sha_bv: dict[str, int] = {}
    dup_embedded_bytes = 0
    for ii, im in enumerate(images):
        if not isinstance(im, dict):
            viols.append(f"INVALID_IMAGE:{ii}")
        elif "bufferView" in im:
            ibv = im.get("bufferView")
            if not (_is_int(ibv) and 0 <= ibv < len(bvs)):
                viols.append(f"INVALID_IMAGE_BUFFER_VIEW:{ii}")
            elif isinstance(bvs[ibv], dict) and bvs[ibv].get("buffer") == 0 and bufs and isinstance(bufs[0], dict) and "uri" not in bufs[0]:
                ibo, ibl = bvs[ibv].get("byteOffset", 0), bvs[ibv].get("byteLength", 0)
                if _is_int(ibo) and _is_int(ibl) and 0 <= ibo and ibl > 0 and ibo + ibl <= len(bin_blob):
                    img_sl = bin_blob[ibo : ibo + ibl]
                    isha = hashlib.sha256(img_sl).hexdigest()
                    prev_bv = seen_img_sha_bv.get(isha)
                    if prev_bv is None:
                        seen_img_sha_bv[isha] = ibv
                    elif prev_bv != ibv:
                        dup_embedded_bytes += ibl
                        viols.append(f"DUPLICATE_EMBEDDED_IMAGE_BYTES:{ii}:bv={ibv}=={prev_bv}")
                    sniff = _sniff_image_dims(img_sl)
                    if sniff is None:
                        viols.append(f"CORRUPT_EMBEDDED_IMAGE_HEADER:{ii}")
                    elif req_tex_dim > 0 and min(sniff[1], sniff[2]) < req_tex_dim:
                        viols.append(f"EMBEDDED_IMAGE_BELOW_AAA_RES_FLOOR:{ii}:{sniff[1]}x{sniff[2]}<{req_tex_dim}")
        elif not (isinstance(im.get("uri"), str) and im["uri"].strip()):
            viols.append(f"IMAGE_MISSING_SOURCE:{ii}")
        else:
            uri_s = im["uri"].strip()
            if not uri_s.startswith("data:"):
                if "\\" in uri_s or ":" in uri_s or uri_s.startswith("/"):
                    viols.append(f"UNSAFE_EXTERNAL_IMAGE_URI:{ii}")
                else:
                    ext_p = (glb_path.parent / uri_s)
                    if ext_p.exists():
                        if not ext_p.is_file() or ext_p.is_symlink():
                            viols.append(f"UNSAFE_EXTERNAL_IMAGE_URI:{ii}")
                        else:
                            sniff_e = _sniff_image_dims(_read_bounded_file(ext_p))
                            if sniff_e is None:
                                viols.append(f"CORRUPT_EXTERNAL_IMAGE_HEADER:{ii}")
                            elif req_tex_dim > 0 and min(sniff_e[1], sniff_e[2]) < req_tex_dim:
                                viols.append(f"EMBEDDED_IMAGE_BELOW_AAA_RES_FLOOR:{ii}:{sniff_e[1]}x{sniff_e[2]}<{req_tex_dim}")

    for ti, tx in enumerate(textures):
        if not isinstance(tx, dict):
            viols.append(f"INVALID_TEXTURE:{ti}")
            continue
        ext_t = tx.get("extensions") if isinstance(tx.get("extensions"), dict) else {}
        basisu = ext_t.get("KHR_texture_basisu") if isinstance(ext_t.get("KHR_texture_basisu"), dict) else {}
        src_i = basisu.get("source") if "source" in basisu else tx.get("source")
        if not (_is_int(src_i) and 0 <= src_i < len(images)):
            viols.append(f"INVALID_TEXTURE_IMAGE_SOURCE:{ti}")

    missing_xf_decl = False
    for mi_m, mat_m in enumerate(mats):
        if isinstance(mat_m, dict):
            for tinfo_m in _iter_all_mat_tex_infos(mat_m):
                if not (_is_int(tinfo_m.get("index")) and 0 <= tinfo_m["index"] < len(textures)):
                    viols.append(f"INVALID_MATERIAL_TEXTURE_INDEX:{mi_m}")
                exts_tm = tinfo_m.get("extensions")
                if isinstance(exts_tm, dict) and "KHR_texture_transform" in exts_tm and "KHR_texture_transform" not in used_exts:
                    missing_xf_decl = True
    if missing_xf_decl:
        viols.append("MISSING_KHR_TEXTURE_TRANSFORM_DECLARATION")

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
                _, blob_ibm, base_ibm, step_ibm = ibm_raw
                for j_ord in range(len(jts)):
                    vals16 = struct.unpack_from("<16f", blob_ibm, base_ibm + j_ord * step_ibm)
                    if not all(math.isfinite(x) for x in vals16) or abs(_mat4_det4(_mat4_from_col_major(list(vals16)))) <= 1e-8:
                        viols.append(f"SINGULAR_INVERSE_BIND_MATRIX:{si},{j_ord}")
                        break

    # 5. Meshes, quantization, UV degeneracy, skin weights & silhouette sampling
    if not meshes:
        viols.append("GLB_CONTAINS_NO_MESHES")
    total_tris = 0
    total_prims = 0
    needs_quant_ext = False
    has_skinned_prim = False
    sampled_world_pts: list[tuple[float, float, float]] = []
    sampled_world_nrms: list[tuple[float, float, float]] = []
    local_mesh_pts: dict[int, list[tuple[float, float, float]]] = {}
    skinned_lbs_samples: list[tuple[int, tuple[float, float, float], tuple[int, int, int, int], tuple[float, float, float, float]]] = []
    bind_skin_pts: list[tuple[float, float, float]] = []

    for mi, mesh in enumerate(meshes):
        prims = mesh.get("primitives") if isinstance(mesh, dict) and isinstance(mesh.get("primitives"), list) else []
        if not prims:
            viols.append(f"EMPTY_MESH_PRIMITIVES:{mi}")
            continue
        total_prims += len(prims)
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
                    pm_chk = pr.get("material")
                    mat_chk = mats[pm_chk] if (_is_int(pm_chk) and 0 <= pm_chk < len(mats) and isinstance(mats[pm_chk], dict)) else {}
                    ext_chk = mat_chk.get("extensions") if isinstance(mat_chk.get("extensions"), dict) else {}
                    pbr_chk = mat_chk.get("pbrMetallicRoughness") if isinstance(mat_chk.get("pbrMetallicRoughness"), dict) else {}
                    rf_chk = _to_finite_float(pbr_chk.get("roughnessFactor", 1.0))
                    if nct == 5120 and (profile in ("vehicle", "fp_weapon") or "KHR_materials_clearcoat" in ext_chk or (rf_chk is not None and rf_chk <= 0.25)):
                        viols.append(f"CLOSEUP_8BIT_NORMAL_BANDING:{mi},{pi}")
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
                        ac_u, blob_u, base_u, step_u = uv_raw
                        ufmt = "<2" + COMP_FMT[uct]
                        umin = vmin = math.inf
                        umax = vmax = -math.inf
                        stride_k = max(1, pos_cnt // 50000)
                        for k in range(0, pos_cnt, stride_k):
                            ru, rv = struct.unpack_from(ufmt, blob_u, base_u + k * step_u)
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
                        ac_j, blob_j, base_j, step_j = j_raw
                        ac_w, blob_w, base_w, step_w = w_raw
                        jct, wct, wnorm = ac_j["componentType"], ac_w["componentType"], bool(ac_w.get("normalized", False))
                        jfmt, wfmt = "<4" + COMP_FMT[jct], "<4" + COMP_FMT[wct]
                        bad_w = bad_j = False
                        for k in range(pos_cnt):
                            jv = struct.unpack_from(jfmt, blob_j, base_j + k * step_j)
                            wv = [_dequant(x, wct, wnorm) for x in struct.unpack_from(wfmt, blob_w, base_w + k * step_w)]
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
                            ac_i, blob_i, base_i, step_i = i_raw
                            ifmt = "<" + COMP_FMT[ac_i["componentType"]]
                            if any(struct.unpack_from(ifmt, blob_i, base_i + k * step_i)[0] >= pos_cnt for k in range(icnt)):
                                viols.append(f"INDEX_OUT_OF_RANGE:{mi},{pi}")
            elif pos_cnt > 0:
                if (pos_cnt % 3) != 0:
                    viols.append(f"NON_MULTIPLE_OF_3_TRIANGLES:{mi},{pi}")
                else:
                    total_tris += pos_cnt // 3

            p_raw = _raw_accessor(pa_i) if _is_int(pa_i) else None
            n_raw = _raw_accessor(na_i) if _is_int(na_i) else None
            if p_raw is not None and pos_cnt > 0:
                ac_p, blob_p, base_p, step_p = p_raw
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
                            _, blob_ibm0, base_ibm0, step_ibm0 = ibm0_raw
                            ibm_j = _mat4_from_col_major(list(struct.unpack_from("<16f", blob_ibm0, base_ibm0 + j_ord * step_ibm0)))
                            joint_skin_mats.append(_mat4_mul(wm_j, ibm_j))
                        else:
                            joint_skin_mats.append(wm_j)
                skin_deq = joint_skin_mats[0] if joint_skin_mats else _mat4_identity()
                for k in range(0, pos_cnt, step_k):
                    rx, ry, rz = struct.unpack_from(pfmt, blob_p, base_p + k * step_p)
                    lp = (_dequant(rx, pct0, pnorm0), _dequant(ry, pct0, pnorm0), _dequant(rz, pct0, pnorm0))
                    lpts.append(lp)
                    if skin_list and joint_skin_mats and j_lbs_raw is not None and w_lbs_raw is not None:
                        ac_jl, blob_jl, b_jl, st_jl = j_lbs_raw
                        ac_wl, blob_wl, b_wl, st_wl = w_lbs_raw
                        jv_k = struct.unpack_from("<4" + COMP_FMT[ac_jl["componentType"]], blob_jl, b_jl + k * st_jl)
                        wv_k = [
                            _dequant(x, ac_wl["componentType"], bool(ac_wl.get("normalized", False)))
                            for x in struct.unpack_from("<4" + COMP_FMT[ac_wl["componentType"]], blob_wl, b_wl + k * st_wl)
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
                        if len(skinned_lbs_samples) < 1024:
                            skinned_lbs_samples.append((skin_list[0], lp, (int(jv_k[0]), int(jv_k[1]), int(jv_k[2]), int(jv_k[3])), (wv_k[0], wv_k[1], wv_k[2], wv_k[3])))
                        bind_skin_pts.append((sx_p, sy_p, sz_p))
                    elif skin_list:
                        sampled_world_pts.append(_transform_pt(skin_deq, lp))
                    else:
                        for wm in inst_mats:
                            sampled_world_pts.append(_transform_pt(wm, lp))
                if n_raw is not None:
                    ac_n, blob_n, base_n, step_n = n_raw
                    nct0, nnorm0 = ac_n["componentType"], bool(ac_n.get("normalized", False))
                    if nct0 in (5120, 5122):
                        if skin_list and joint_skin_mats:
                            max_r = max((_anisotropy_ratio_3x3(jm)[0] for jm in joint_skin_mats), default=1.0)
                            max_c = max((_anisotropy_ratio_3x3(jm)[1] for jm in joint_skin_mats), default=0.0)
                            if max_r > 1.05 or max_c > 0.05:
                                viols.append(f"ANISOTROPIC_SKIN_IBM_NORMAL_SHEAR:{mi},{pi}:ratio={max_r:.3f}")
                        elif not skin_list:
                            max_r = max((_anisotropy_ratio_3x3(wm)[0] for wm in inst_mats), default=1.0)
                            max_c = max((_anisotropy_ratio_3x3(wm)[1] for wm in inst_mats), default=0.0)
                            if max_r > 1.05 or max_c > 0.05:
                                viols.append(f"ANISOTROPIC_QUANTIZED_NORMAL_SHEAR:{mi},{pi}:ratio={max_r:.3f}")
                    nfmt = "<3" + COMP_FMT[nct0]
                    wm0 = skin_deq if skin_list else _normal_mat3(inst_mats[0])
                    for k in range(0, pos_cnt, step_k):
                        nx, ny, nz = struct.unpack_from(nfmt, blob_n, base_n + k * step_n)
                        ln = (_dequant(nx, nct0, nnorm0), _dequant(ny, nct0, nnorm0), _dequant(nz, nct0, nnorm0))
                        sampled_world_nrms.append(_transform_dir(wm0, ln))

    if total_prims > ROLE_MAX_PRIMS[profile]:
        viols.append(f"EXCESSIVE_PRIMITIVE_DRAWCALLS:{total_prims}>{ROLE_MAX_PRIMS[profile]}")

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

    # 8. glTF 2.0 all-clip animations audit, anisotropic scale shear & mid-clip posed LBS AABB stability check
    anims = gltf.get("animations") if isinstance(gltf.get("animations"), list) else []
    dynamic_shear_nodes: set[int] = set()
    for sk_s in skins:
        if isinstance(sk_s, dict) and isinstance(sk_s.get("joints"), list):
            for j_n in sk_s["joints"]:
                if _is_int(j_n) and 0 <= j_n < len(nodes):
                    cur_a: int | None = j_n
                    while cur_a is not None and cur_a not in dynamic_shear_nodes:
                        dynamic_shear_nodes.add(cur_a)
                        cur_a = parents.get(cur_a)
    for inst_list in mesh_instances.values():
        for inst_n in inst_list:
            cur_a = inst_n
            while cur_a is not None and cur_a not in dynamic_shear_nodes:
                dynamic_shear_nodes.add(cur_a)
                cur_a = parents.get(cur_a)
    bind_skin_diag = 0.0
    if len(bind_skin_pts) >= 4:
        bx = [p[0] for p in bind_skin_pts]
        by = [p[1] for p in bind_skin_pts]
        bz = [p[2] for p in bind_skin_pts]
        bind_skin_diag = math.sqrt((max(bx) - min(bx)) ** 2 + (max(by) - min(by)) ** 2 + (max(bz) - min(bz)) ** 2)

    for ani_i, anim in enumerate(anims):
        if not isinstance(anim, dict) or not isinstance(anim.get("samplers"), list) or not isinstance(anim.get("channels"), list) or not anim["samplers"] or not anim["channels"]:
            viols.append(f"INVALID_ANIMATION:{ani_i}")
            continue
        smps = anim["samplers"]
        chs = anim["channels"]
        smp_times: dict[int, list[float]] = {}
        for si_a, smp in enumerate(smps):
            if not isinstance(smp, dict):
                viols.append(f"INVALID_ANIMATION_SAMPLER:{ani_i},{si_a}")
                continue
            inp_i, out_i = smp.get("input"), smp.get("output")
            interp = smp.get("interpolation", "LINEAR")
            if interp not in ("LINEAR", "STEP", "CUBICSPLINE") or not (_is_int(inp_i) and 0 <= inp_i < len(accs) and _is_int(out_i) and 0 <= out_i < len(accs)):
                viols.append(f"INVALID_ANIMATION_SAMPLER:{ani_i},{si_a}")
                continue
            ac_in = accs[inp_i]
            if not (isinstance(ac_in, dict) and ac_in.get("type") == "SCALAR" and ac_in.get("componentType") == 5126):
                viols.append(f"INVALID_ANIMATION_INPUT:{ani_i},{si_a}")
                continue
            in_raw = _raw_accessor(inp_i)
            if in_raw is not None:
                _, blob_t, base_t, step_t = in_raw
                ts = [struct.unpack_from("<f", blob_t, base_t + k * step_t)[0] for k in range(ac_in["count"])]
                if any(not math.isfinite(t) for t in ts) or ts[0] < -1e-5 or any(ts[k] < ts[k - 1] - 1e-6 for k in range(1, len(ts))):
                    viols.append(f"ANIMATION_TIMESTAMP_NON_MONOTONIC:{ani_i},{si_a}")
                else:
                    smp_times[si_a] = ts

        posed_overrides: dict[int, dict[str, list[float]]] = {}
        t_all = [t for ts in smp_times.values() for t in ts]
        t_mid = 0.5 * (min(t_all) + max(t_all)) if t_all else 0.0

        for ci_a, ch in enumerate(chs):
            if not isinstance(ch, dict) or not isinstance(ch.get("target"), dict):
                viols.append(f"INVALID_ANIMATION_CHANNEL:{ani_i},{ci_a}")
                continue
            s_idx = ch.get("sampler")
            t_node = ch["target"].get("node")
            t_path = ch["target"].get("path")
            if not (_is_int(s_idx) and 0 <= s_idx < len(smps) and isinstance(smps[s_idx], dict) and t_path in ("translation", "rotation", "scale", "weights")):
                viols.append(f"INVALID_ANIMATION_CHANNEL:{ani_i},{ci_a}")
                continue
            if t_node is not None and not (_is_int(t_node) and 0 <= t_node < len(nodes)):
                viols.append(f"INVALID_ANIMATION_CHANNEL:{ani_i},{ci_a}")
                continue
            smp = smps[s_idx]
            inp_i, out_i = smp.get("input"), smp.get("output")
            interp = smp.get("interpolation", "LINEAR")
            if not (_is_int(inp_i) and 0 <= inp_i < len(accs) and _is_int(out_i) and 0 <= out_i < len(accs)):
                continue
            ac_in, ac_out = accs[inp_i], accs[out_i]
            if not (isinstance(ac_in, dict) and isinstance(ac_out, dict)):
                continue
            mult = 3 if interp == "CUBICSPLINE" else 1
            if t_path in ("translation", "scale"):
                if ac_out.get("type") != "VEC3" or ac_out.get("componentType") != 5126 or ac_out.get("count") != ac_in.get("count", 0) * mult:
                    viols.append(f"ANIMATION_SAMPLER_COUNT_MISMATCH:{ani_i},{s_idx}")
                    continue
            elif t_path == "rotation":
                oct_r, onorm_r = ac_out.get("componentType"), ac_out.get("normalized", False)
                rot_type_ok = ac_out.get("type") == "VEC4" and ((oct_r == 5126 and not onorm_r) or (oct_r in (5120, 5121, 5122, 5123) and onorm_r is True))
                if not rot_type_ok or ac_out.get("count") != ac_in.get("count", 0) * mult:
                    viols.append(f"ANIMATION_SAMPLER_COUNT_MISMATCH:{ani_i},{s_idx}")
                    continue

            out_raw = _raw_accessor(out_i)
            if out_raw is not None and t_path in ("translation", "rotation", "scale") and s_idx in smp_times and _is_int(t_node):
                _, blob_o, base_o, step_o = out_raw
                oct0, onorm0 = ac_out["componentType"], bool(ac_out.get("normalized", False))
                arity0 = TYPE_ARITY[ac_out["type"]]
                ofmt = f"<{arity0}{COMP_FMT[oct0]}"
                ts = smp_times[s_idx]
                vals_kf: list[tuple[float, ...]] = []
                for k in range(len(ts)):
                    v_idx = (k * 3 + 1) if interp == "CUBICSPLINE" else k
                    raw_v = struct.unpack_from(ofmt, blob_o, base_o + v_idx * step_o)
                    vals_kf.append(tuple(_dequant(x, oct0, onorm0) for x in raw_v))
                if t_path == "rotation":
                    if any(not all(math.isfinite(x) for x in q) or abs(math.sqrt(sum(x * x for x in q)) - 1.0) > 2e-2 for q in vals_kf):
                        viols.append(f"NON_UNIT_ANIMATION_QUATERNION:{ani_i},{s_idx}")
                elif t_path == "scale":
                    if any(not all(math.isfinite(x) for x in sv) or min(abs(sv[0]), abs(sv[1]), abs(sv[2])) <= 1e-6 for sv in vals_kf):
                        viols.append(f"SINGULAR_ANIMATION_SCALE:{ani_i},{s_idx}")
                    elif t_node in dynamic_shear_nodes and any(
                        max(abs(sv[0]), abs(sv[1]), abs(sv[2])) / max(min(abs(sv[0]), abs(sv[1]), abs(sv[2])), 1e-12) > 1.08
                        for sv in vals_kf
                    ):
                        viols.append(f"ANISOTROPIC_ANIMATION_SCALE_SHEAR:{ani_i},{s_idx}")
                if vals_kf:
                    if len(ts) == 1 or t_mid <= ts[0]:
                        samp_v = list(vals_kf[0])
                    elif t_mid >= ts[-1]:
                        samp_v = list(vals_kf[-1])
                    else:
                        hi_k = 1
                        while hi_k < len(ts) - 1 and ts[hi_k] < t_mid:
                            hi_k += 1
                        lo_k = hi_k - 1
                        dt = ts[hi_k] - ts[lo_k]
                        alpha = 0.0 if (interp == "STEP" or dt <= 1e-9) else max(0.0, min(1.0, (t_mid - ts[lo_k]) / dt))
                        v0_k, v1_k = vals_kf[lo_k], vals_kf[hi_k]
                        if t_path == "rotation":
                            dot_q = sum(v0_k[c] * v1_k[c] for c in range(4))
                            sgn = -1.0 if dot_q < 0.0 else 1.0
                            rq = [(1.0 - alpha) * v0_k[c] + alpha * sgn * v1_k[c] for c in range(4)]
                            qn = math.sqrt(sum(x * x for x in rq)) or 1.0
                            samp_v = [x / qn for x in rq]
                        else:
                            samp_v = [(1.0 - alpha) * v0_k[c] + alpha * v1_k[c] for c in range(3)]
                    posed_overrides.setdefault(t_node, {})[t_path] = samp_v

        if posed_overrides and skinned_lbs_samples and bind_skin_diag > 1e-3:
            posed_local: list[list[list[float]]] = []
            dummy_v: list[str] = []
            for ni, nd in enumerate(nodes):
                if isinstance(nd, dict) and ni in posed_overrides and "matrix" not in nd:
                    nd_p = dict(nd)
                    nd_p.update(posed_overrides[ni])
                    posed_local.append(_node_local_mat4(nd_p, ni, dummy_v))
                else:
                    posed_local.append(local_mats[ni])
            posed_world: list[list[list[float]]] = [_mat4_identity() for _ in range(len(nodes))]
            p_state = [0] * len(nodes)

            def _resolve_posed(ni: int) -> list[list[float]]:
                if p_state[ni] == 2:
                    return posed_world[ni]
                if p_state[ni] == 1:
                    return _mat4_identity()
                p_state[ni] = 1
                p_idx = parents.get(ni)
                wm_p = posed_local[ni] if p_idx is None else _mat4_mul(_resolve_posed(p_idx), posed_local[ni])
                posed_world[ni] = wm_p
                p_state[ni] = 2
                return wm_p

            for ni in range(len(nodes)):
                _resolve_posed(ni)

            posed_skin_mats: dict[int, list[list[list[float]]]] = {}
            for si_p, sk_p in enumerate(skins):
                if not isinstance(sk_p, dict) or not isinstance(sk_p.get("joints"), list):
                    continue
                jts_p = sk_p["joints"]
                ibm_pi = sk_p.get("inverseBindMatrices")
                ibm_praw = _raw_accessor(ibm_pi) if _is_int(ibm_pi) else None
                jmats_p: list[list[list[float]]] = []
                for j_ord, j_node in enumerate(jts_p):
                    wm_j = posed_world[j_node] if (_is_int(j_node) and 0 <= j_node < len(posed_world)) else _mat4_identity()
                    if ibm_praw is not None and j_ord < ibm_praw[0]["count"]:
                        _, blob_ibmp, base_ibmp, step_ibmp = ibm_praw
                        ibm_j = _mat4_from_col_major(list(struct.unpack_from("<16f", blob_ibmp, base_ibmp + j_ord * step_ibmp)))
                        jmats_p.append(_mat4_mul(wm_j, ibm_j))
                    else:
                        jmats_p.append(wm_j)
                posed_skin_mats[si_p] = jmats_p
                if needs_quant_ext and jmats_p:
                    max_rp = max((_anisotropy_ratio_3x3(jm)[0] for jm in jmats_p), default=1.0)
                    max_cp = max((_anisotropy_ratio_3x3(jm)[1] for jm in jmats_p), default=0.0)
                    if max_rp > 1.08 or max_cp > 0.08:
                        viols.append(f"ANISOTROPIC_POSED_SKIN_NORMAL_SHEAR:{ani_i}:ratio={max_rp:.3f}")

            posed_pts: list[tuple[float, float, float]] = []
            for sk_idx, lp, jv4, wv4 in skinned_lbs_samples:
                jmats_p = posed_skin_mats.get(sk_idx, [])
                if not jmats_p:
                    continue
                px_s = py_s = pz_s = 0.0
                for c_i in range(4):
                    wc = wv4[c_i]
                    if wc > 0.0 and 0 <= jv4[c_i] < len(jmats_p):
                        tp = _transform_pt(jmats_p[jv4[c_i]], lp)
                        px_s += wc * tp[0]
                        py_s += wc * tp[1]
                        pz_s += wc * tp[2]
                posed_pts.append((px_s, py_s, pz_s))
            if len(posed_pts) >= 4:
                pxs, pys, pzs = [p[0] for p in posed_pts], [p[1] for p in posed_pts], [p[2] for p in posed_pts]
                psx, psy, psz = max(pxs) - min(pxs), max(pys) - min(pys), max(pzs) - min(pzs)
                posed_diag = math.sqrt(psx * psx + psy * psy + psz * psz)
                if not math.isfinite(posed_diag) or min(psx, psy, psz) <= 1e-4 or posed_diag < 0.20 * bind_skin_diag or posed_diag > 4.0 * bind_skin_diag:
                    viols.append(f"POSED_SKIN_AABB_COLLAPSE_OR_EXPLOSION:{ani_i}:ratio={posed_diag/max(bind_skin_diag,1e-6):.3f}")

    return {
        "ok": not viols,
        "profile": profile,
        "sizeMiB": round(size_mib, 4),
        "triangles": total_tris,
        "primitives": total_prims,
        "meshes": len(meshes),
        "materials": len(mats),
        "images": len(images),
        "duplicateEmbeddedImageBytes": dup_embedded_bytes,
        "skins": len(skins),
        "animations": len(anims),
        "quantized": needs_quant_ext,
        "meshoptCompressed": bool(meshopt_bvs),
        "violations": viols,
    }


def quantize_pack_glb(
    in_path: Path,
    out_path: Path,
    *,
    strip_trademark_nodes: bool = False,
    meshopt_compress: bool = False,
    prune_noop_tracks: bool = True,
) -> dict[str, Any]:
    """Pure-Python float32 -> 16-bit KHR_mesh_quantization (+ optional EXT_meshopt_compression) repacker preserving skinning, sockets & hard-edge normals."""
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

    in_bv_cache: dict[int, bytes] = {}

    def _get_in_bv_slice(bvi: int) -> bytes:
        if bvi in in_bv_cache:
            return in_bv_cache[bvi]
        bv = bvs_in[bvi]
        ext_bv = bv.get("extensions") if isinstance(bv.get("extensions"), dict) else {}
        mo = ext_bv.get("EXT_meshopt_compression") or ext_bv.get("KHR_meshopt_compression")
        if isinstance(mo, dict):
            m_bo = mo.get("byteOffset", 0)
            m_bl = mo["byteLength"]
            raw_bv = decode_meshopt_buffer(
                bin_in[m_bo : m_bo + m_bl],
                int(mo["count"]),
                int(mo["byteStride"]),
                str(mo["mode"]),
                str(mo.get("filter", "NONE")),
            )
        else:
            bo = bv.get("byteOffset", 0)
            bl = bv["byteLength"]
            raw_bv = bin_in[bo : bo + bl]
        in_bv_cache[bvi] = raw_bv
        return raw_bv

    def _read_acc_floats(ai: int) -> list[tuple[float, ...]]:
        ac = accs_in[ai]
        bv = bvs_in[ac["bufferView"]]
        bv_bytes = _get_in_bv_slice(ac["bufferView"])
        ct, atp, cnt, abo = ac["componentType"], ac["type"], ac["count"], ac.get("byteOffset", 0)
        norm = bool(ac.get("normalized", False))
        ar = TYPE_ARITY[atp]
        esz = COMP_BYTES[ct] * ar
        step = bv.get("byteStride", esz)
        fmt = f"<{ar}{COMP_FMT[ct]}"
        out: list[tuple[float, ...]] = []
        for k in range(cnt):
            vals = struct.unpack_from(fmt, bv_bytes, abo + k * step)
            out.append(tuple(_dequant(v, ct, norm) for v in vals))
        return out

    new_bin = bytearray()
    new_bvs: list[dict[str, Any]] = []
    new_accs: list[dict[str, Any]] = []
    fb_cursor = 0
    used_meshopt = False

    def _append_bv(
        payload: bytes,
        *,
        stride: int | None = None,
        target: int | None = None,
        meshopt_mode: str | None = None,
        elem_count: int = 0,
        elem_stride: int = 0,
    ) -> int:
        nonlocal fb_cursor, used_meshopt
        pad = (4 - (len(new_bin) % 4)) % 4
        if pad:
            new_bin.extend(b"\x00" * pad)
        if meshopt_compress and meshopt_mode in ("ATTRIBUTES", "TRIANGLES") and elem_count > 0 and elem_stride > 0:
            comp_bytes = (
                encode_meshopt_v0_attributes(payload, elem_count, elem_stride)
                if meshopt_mode == "ATTRIBUTES"
                else encode_meshopt_v1_triangles(payload, elem_count, elem_stride)
            )
            comp_bo = len(new_bin)
            new_bin.extend(comp_bytes)
            fb_pad = (4 - (fb_cursor % 4)) % 4
            fb_bo = fb_cursor + fb_pad
            fb_cursor = fb_bo + len(payload)
            used_meshopt = True
            bv_obj: dict[str, Any] = {
                "buffer": 1,
                "byteOffset": fb_bo,
                "byteLength": len(payload),
                "extensions": {
                    "EXT_meshopt_compression": {
                        "buffer": 0,
                        "byteOffset": comp_bo,
                        "byteLength": len(comp_bytes),
                        "byteStride": elem_stride,
                        "count": elem_count,
                        "mode": meshopt_mode,
                    }
                },
            }
            if stride is not None and target == 34962:
                bv_obj["byteStride"] = stride
            if target is not None:
                bv_obj["target"] = target
            new_bvs.append(bv_obj)
            return len(new_bvs) - 1

        bo = len(new_bin)
        new_bin.extend(payload)
        bv_obj = {"buffer": 0, "byteOffset": bo, "byteLength": len(payload)}
        if stride is not None:
            bv_obj["byteStride"] = stride
        if target is not None:
            bv_obj["target"] = target
        new_bvs.append(bv_obj)
        return len(new_bvs) - 1

    raw_acc_dedup: dict[tuple[Any, ...], int] = {}
    deduped_accessors = 0

    def _copy_raw_acc(ai: int, *, target: int | None = None, compress_triangles: bool = False) -> int:
        nonlocal deduped_accessors
        ac = copy.deepcopy(accs_in[ai])
        bv = bvs_in[ac["bufferView"]]
        bv_bytes = _get_in_bv_slice(ac["bufferView"])
        ct, atp, cnt, abo = ac["componentType"], ac["type"], ac["count"], ac.get("byteOffset", 0)
        esz = COMP_BYTES[ct] * TYPE_ARITY[atp]
        step = bv.get("byteStride", esz)
        chunks = bytearray()
        for k in range(cnt):
            chunks.extend(bv_bytes[abo + k * step : abo + k * step + esz])
        min_k = tuple(round(float(x), 7) for x in ac["min"]) if isinstance(ac.get("min"), list) else ()
        max_k = tuple(round(float(x), 7) for x in ac["max"]) if isinstance(ac.get("max"), list) else ()
        if target == 34963 and atp == "SCALAR" and ct in (5121, 5123, 5125) and (cnt % 3) == 0:
            ifmt_in = "<" + COMP_FMT[ct]
            idxs = [struct.unpack_from(ifmt_in, chunks, k * COMP_BYTES[ct])[0] for k in range(cnt)]
            max_idx = max(idxs, default=0)
            if max_idx < 65535:
                out_ct, out_esz, out_fmt = 5123, 2, "<H"
            else:
                out_ct, out_esz, out_fmt = 5125, 4, "<I"
            repacked = b"".join(struct.pack(out_fmt, v) for v in idxs)
            d_key = (out_ct, "SCALAR", False, cnt, 34963, bool(compress_triangles), min_k, max_k, hashlib.sha256(repacked).hexdigest())
            if d_key in raw_acc_dedup:
                deduped_accessors += 1
                return raw_acc_dedup[d_key]
            bvi = _append_bv(
                repacked,
                target=34963,
                meshopt_mode=("TRIANGLES" if compress_triangles else None),
                elem_count=cnt,
                elem_stride=out_esz,
            )
            ac["componentType"] = out_ct
            ac["bufferView"] = bvi
            ac["byteOffset"] = 0
            new_accs.append(ac)
            raw_acc_dedup[d_key] = len(new_accs) - 1
            return len(new_accs) - 1
        use_attr_mopt = target == 34962 and (esz % 4) == 0 and esz <= 256
        payload_b = bytes(chunks)
        d_key = (ct, atp, bool(ac.get("normalized", False)), cnt, target, bool(use_attr_mopt), min_k, max_k, hashlib.sha256(payload_b).hexdigest())
        if d_key in raw_acc_dedup:
            deduped_accessors += 1
            return raw_acc_dedup[d_key]
        bvi = _append_bv(
            payload_b,
            stride=(esz if target == 34962 and (esz % 4) == 0 else None),
            target=target,
            meshopt_mode=("ATTRIBUTES" if use_attr_mopt else None),
            elem_count=(cnt if use_attr_mopt else 0),
            elem_stride=(esz if use_attr_mopt else 0),
        )
        ac["bufferView"] = bvi
        ac["byteOffset"] = 0
        new_accs.append(ac)
        raw_acc_dedup[d_key] = len(new_accs) - 1
        return len(new_accs) - 1

    # Preserve & SHA-256 deduplicate embedded bufferView images
    img_sha_to_bvi: dict[str, int] = {}
    deduped_img_bytes = 0
    for im in gltf.get("images", []):
        if isinstance(im, dict) and _is_int(im.get("bufferView")):
            img_bytes = _get_in_bv_slice(im["bufferView"])
            img_sha = hashlib.sha256(img_bytes).hexdigest()
            if img_sha in img_sha_to_bvi:
                im["bufferView"] = img_sha_to_bvi[img_sha]
                deduped_img_bytes += len(img_bytes)
            else:
                new_img_bvi = _append_bv(img_bytes)
                img_sha_to_bvi[img_sha] = new_img_bvi
                im["bufferView"] = new_img_bvi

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

    def _box_ch_iso(bb: list[float]) -> tuple[tuple[float, float, float], float]:
        cx, cy, cz = 0.5 * (bb[0] + bb[3]), 0.5 * (bb[1] + bb[4]), 0.5 * (bb[2] + bb[5])
        h_iso = max(0.5 * (bb[3] - bb[0]), 0.5 * (bb[4] - bb[1]), 0.5 * (bb[5] - bb[2]), 1e-6)
        return (cx, cy, cz), h_iso

    def _mat_tex_infos(mat_obj: dict[str, Any], uv_ch: int) -> list[dict[str, Any]]:
        return [ti for ti in _iter_all_mat_tex_infos(mat_obj) if int(ti.get("texCoord", 0)) == uv_ch]

    # Pre-scan unified UV bounds per (material_idx, uv_channel) so primitives sharing a material never collide on KHR_texture_transform
    mat_uv_union: dict[tuple[int, int], list[float]] = {}
    mat_uv_exceeds: set[tuple[int, int]] = set()
    for mesh in meshes:
        for pr in mesh.get("primitives", []):
            pm_i = pr.get("material")
            if not (_is_int(pm_i) and 0 <= pm_i < len(mats) and isinstance(mats[pm_i], dict)):
                continue
            at_p = pr.get("attributes", {})
            for aname_u, uv_ch in (("TEXCOORD_0", 0), ("TEXCOORD_1", 1)):
                ai_u = at_p.get(aname_u)
                if _is_int(ai_u):
                    uvs_p = _read_acc_floats(ai_u)
                    if uvs_p:
                        b_uv = [min(u[0] for u in uvs_p), min(u[1] for u in uvs_p), max(u[0] for u in uvs_p), max(u[1] for u in uvs_p)]
                        key_mu = (pm_i, uv_ch)
                        if b_uv[0] < 0.0 or b_uv[1] < 0.0 or b_uv[2] > 1.0 or b_uv[3] > 1.0:
                            mat_uv_exceeds.add(key_mu)
                        if key_mu not in mat_uv_union:
                            mat_uv_union[key_mu] = b_uv
                        else:
                            cur_u = mat_uv_union[key_mu]
                            cur_u[0], cur_u[1] = min(cur_u[0], b_uv[0]), min(cur_u[1], b_uv[1])
                            cur_u[2], cur_u[3] = max(cur_u[2], b_uv[2]), max(cur_u[3], b_uv[3])

    shared_mat_uv_xform: dict[tuple[int, int], tuple[float, float, float, float]] = {}
    for key_mu in mat_uv_exceeds:
        pm_i, uv_ch = key_mu
        tinfos = _mat_tex_infos(mats[pm_i], uv_ch)
        if tinfos and not any(
            abs(float((ti.get("extensions") or {}).get("KHR_texture_transform", {}).get("rotation", 0.0))) > 1e-7
            for ti in tinfos
        ):
            bu = mat_uv_union[key_mu]
            shared_mat_uv_xform[key_mu] = (bu[0], bu[1], max(bu[2] - bu[0], 1e-6), max(bu[3] - bu[1], 1e-6))

    used_uv_transform = False
    for mi, mesh in enumerate(meshes):
        sk_i = mesh_to_skin.get(mi)
        c_pos, h_iso = _box_ch_iso(skin_pos_bounds[sk_i] if sk_i is not None else mesh_pos_bounds[mi])
        for pr in mesh.get("primitives", []):
            at = pr.get("attributes", {})
            if _is_int(pr.get("indices")):
                pr["indices"] = _copy_raw_acc(pr["indices"], target=34963, compress_triangles=True)
            for aname in list(at.keys()):
                ai = at[aname]
                if aname == "POSITION":
                    pts = _read_acc_floats(ai)
                    buf_p = bytearray()
                    qmin = [32767, 32767, 32767]
                    qmax = [-32767, -32767, -32767]
                    for x, y, z in pts:
                        qx = max(-32767, min(32767, int(round(((x - c_pos[0]) / h_iso) * 32767.0))))
                        qy = max(-32767, min(32767, int(round(((y - c_pos[1]) / h_iso) * 32767.0))))
                        qz = max(-32767, min(32767, int(round(((z - c_pos[2]) / h_iso) * 32767.0))))
                        for d, qv in enumerate((qx, qy, qz)):
                            qmin[d] = min(qmin[d], qv)
                            qmax[d] = max(qmax[d], qv)
                        buf_p.extend(struct.pack("<4h", qx, qy, qz, 0))
                    bvi = _append_bv(bytes(buf_p), stride=8, target=34962, meshopt_mode="ATTRIBUTES", elem_count=len(pts), elem_stride=8)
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
                    bvi = _append_bv(bytes(buf_n), stride=8, target=34962, meshopt_mode="ATTRIBUTES", elem_count=len(nrms), elem_stride=8)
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
                    bvi = _append_bv(bytes(buf_t), stride=8, target=34962, meshopt_mode="ATTRIBUTES", elem_count=len(tgs), elem_stride=8)
                    new_accs.append({"bufferView": bvi, "componentType": 5122, "normalized": True, "count": len(tgs), "type": "VEC4"})
                    at[aname] = len(new_accs) - 1
                elif aname in ("TEXCOORD_0", "TEXCOORD_1"):
                    uvs = _read_acc_floats(ai)
                    uv_ch = 0 if aname == "TEXCOORD_0" else 1
                    pm_i = pr.get("material")
                    key_mu = (pm_i, uv_ch) if _is_int(pm_i) else (-1, uv_ch)
                    if key_mu in shared_mat_uv_xform:
                        u_off, v_off, u_scl, v_scl = shared_mat_uv_xform[key_mu]
                        can_q16_uv = True
                    elif uvs and all(0.0 <= u[0] <= 1.0 and 0.0 <= u[1] <= 1.0 for u in uvs):
                        u_off, v_off, u_scl, v_scl = 0.0, 0.0, 1.0, 1.0
                        can_q16_uv = True
                    else:
                        can_q16_uv = False
                    if can_q16_uv:
                        buf_u = bytearray()
                        for u0, v0 in uvs:
                            qu = max(0, min(65535, int(round(((u0 - u_off) / u_scl) * 65535.0))))
                            qv = max(0, min(65535, int(round(((v0 - v_off) / v_scl) * 65535.0))))
                            buf_u.extend(struct.pack("<2H", qu, qv))
                        bvi = _append_bv(bytes(buf_u), stride=4, target=34962, meshopt_mode="ATTRIBUTES", elem_count=len(uvs), elem_stride=4)
                        new_accs.append({"bufferView": bvi, "componentType": 5123, "normalized": True, "count": len(uvs), "type": "VEC2"})
                        at[aname] = len(new_accs) - 1
                    else:
                        at[aname] = _copy_raw_acc(ai, target=34962)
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
                    bvi = _append_bv(bytes(buf_c), stride=8, target=34962, meshopt_mode="ATTRIBUTES", elem_count=len(cols), elem_stride=8)
                    new_accs.append({"bufferView": bvi, "componentType": 5123, "normalized": True, "count": len(cols), "type": "VEC4"})
                    at[aname] = len(new_accs) - 1
                elif aname == "JOINTS_0":
                    jts_v = _read_acc_floats(ai)
                    max_j = max((int(round(max(v))) for v in jts_v), default=0)
                    use_u8 = max_j <= 255
                    jst = 4 if use_u8 else 8
                    buf_j = bytearray()
                    for j0, j1, j2, j3 in jts_v:
                        ij = (max(0, int(round(j0))), max(0, int(round(j1))), max(0, int(round(j2))), max(0, int(round(j3))))
                        buf_j.extend(struct.pack("<4B" if use_u8 else "<4H", *ij))
                    bvi = _append_bv(bytes(buf_j), stride=jst, target=34962, meshopt_mode="ATTRIBUTES", elem_count=len(jts_v), elem_stride=jst)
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
                    bvi = _append_bv(bytes(buf_w), stride=8, target=34962, meshopt_mode="ATTRIBUTES", elem_count=len(wts), elem_stride=8)
                    new_accs.append({"bufferView": bvi, "componentType": 5123, "normalized": True, "count": len(wts), "type": "VEC4"})
                    at[aname] = len(new_accs) - 1
                else:
                    at[aname] = _copy_raw_acc(ai, target=34962)

    # Right-multiply skin IBMs by conformal isotropic M_dequant(skin) and wrap unskinned mesh nodes with isotropic child TRS
    for si, sk in enumerate(skins):
        if not isinstance(sk, dict) or not isinstance(sk.get("joints"), list):
            continue
        jcnt = len(sk["joints"])
        if _is_int(sk.get("inverseBindMatrices")):
            old_ibms = [_mat4_from_col_major(list(vals)) for vals in _read_acc_floats(sk["inverseBindMatrices"])]
        else:
            old_ibms = [_mat4_identity() for _ in range(jcnt)]
        if si in skin_pos_bounds:
            c_s, h_iso_s = _box_ch_iso(skin_pos_bounds[si])
            m_deq = [
                [h_iso_s, 0.0, 0.0, c_s[0]],
                [0.0, h_iso_s, 0.0, c_s[1]],
                [0.0, 0.0, h_iso_s, c_s[2]],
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
            c_m, h_iso_m = _box_ch_iso(mesh_pos_bounds[mi])
            child_idx = len(nodes)
            nodes.append({
                "name": f"{nd.get('name', f'mesh_{mi}')}_q16",
                "mesh": mi,
                "translation": [c_m[0], c_m[1], c_m[2]],
                "scale": [h_iso_m, h_iso_m, h_iso_m],
            })
            nd.setdefault("children", []).append(child_idx)

    for (pm_i, uv_ch), (u_off, v_off, u_scl, v_scl) in shared_mat_uv_xform.items():
        used_uv_transform = True
        for tinfo in _mat_tex_infos(mats[pm_i], uv_ch):
            exts_t = tinfo.setdefault("extensions", {})
            old_xf = exts_t.get("KHR_texture_transform") if isinstance(exts_t.get("KHR_texture_transform"), dict) else {}
            old_off = old_xf.get("offset", [0.0, 0.0])
            old_scl = old_xf.get("scale", [1.0, 1.0])
            new_xf = dict(old_xf)
            new_xf["offset"] = [float(old_off[0]) + float(old_scl[0]) * u_off, float(old_off[1]) + float(old_scl[1]) * v_off]
            new_xf["scale"] = [float(old_scl[0]) * u_scl, float(old_scl[1]) * v_scl]
            exts_t["KHR_texture_transform"] = new_xf

    # Prune constant rest-pose animation channels & content-hash deduplicate sampler accessors
    pruned_anim_channels = 0
    for anim in gltf.get("animations", []):
        if not isinstance(anim, dict):
            continue
        smps_a = anim.get("samplers") if isinstance(anim.get("samplers"), list) else []
        chs_a = anim.get("channels") if isinstance(anim.get("channels"), list) else []
        if prune_noop_tracks and smps_a and chs_a:
            kept_chs: list[dict[str, Any]] = []
            for ch in chs_a:
                if not (isinstance(ch, dict) and isinstance(ch.get("target"), dict) and _is_int(ch.get("sampler")) and 0 <= ch["sampler"] < len(smps_a)):
                    kept_chs.append(ch)
                    continue
                smp_o = smps_a[ch["sampler"]]
                t_nd = ch["target"].get("node")
                t_pt = ch["target"].get("path")
                interp_a = smp_o.get("interpolation", "LINEAR") if isinstance(smp_o, dict) else "LINEAR"
                out_ai = smp_o.get("output") if isinstance(smp_o, dict) else None
                if (
                    _is_int(t_nd)
                    and 0 <= t_nd < len(nodes)
                    and isinstance(nodes[t_nd], dict)
                    and "matrix" not in nodes[t_nd]
                    and t_pt in ("translation", "rotation", "scale")
                    and interp_a in ("LINEAR", "STEP")
                    and _is_int(out_ai)
                    and 0 <= out_ai < len(accs_in)
                ):
                    kf_v = _read_acc_floats(out_ai)
                    nd_o = nodes[t_nd]
                    is_noop = False
                    if kf_v and t_pt == "translation":
                        rt = nd_o.get("translation", [0.0, 0.0, 0.0])
                        is_noop = all(max(abs(v[c] - float(rt[c])) for c in range(3)) <= 1e-5 for v in kf_v)
                    elif kf_v and t_pt == "scale":
                        rs = nd_o.get("scale", [1.0, 1.0, 1.0])
                        is_noop = all(max(abs(v[c] - float(rs[c])) for c in range(3)) <= 1e-5 for v in kf_v)
                    elif kf_v and t_pt == "rotation":
                        rq_raw = [float(x) for x in nd_o.get("rotation", [0.0, 0.0, 0.0, 1.0])]
                        rq_n = math.sqrt(sum(x * x for x in rq_raw)) or 1.0
                        rq = [x / rq_n for x in rq_raw]
                        is_noop = all(
                            abs(sum((v[c] / (math.sqrt(sum(x * x for x in v)) or 1.0)) * rq[c] for c in range(4))) >= 1.0 - 1e-6
                            for v in kf_v
                        )
                    if is_noop:
                        pruned_anim_channels += 1
                        continue
                kept_chs.append(ch)
            if not kept_chs and chs_a:
                kept_chs = [chs_a[0]]
                pruned_anim_channels = max(0, pruned_anim_channels - 1)
            used_smp_map: dict[int, int] = {}
            new_smps_a: list[dict[str, Any]] = []
            for ch in kept_chs:
                if isinstance(ch, dict) and _is_int(ch.get("sampler")) and 0 <= ch["sampler"] < len(smps_a):
                    old_si = ch["sampler"]
                    if old_si not in used_smp_map:
                        used_smp_map[old_si] = len(new_smps_a)
                        new_smps_a.append(smps_a[old_si])
                    ch["sampler"] = used_smp_map[old_si]
            anim["channels"] = kept_chs
            anim["samplers"] = smps_a = new_smps_a
        for smp in smps_a:
            if isinstance(smp, dict):
                if _is_int(smp.get("input")):
                    smp["input"] = _copy_raw_acc(smp["input"])
                if _is_int(smp.get("output")):
                    smp["output"] = _copy_raw_acc(smp["output"])

    has_any_uv_xf = used_uv_transform or any(
        isinstance(m_o, dict)
        and any(isinstance(ti.get("extensions"), dict) and "KHR_texture_transform" in ti["extensions"] for ti in _iter_all_mat_tex_infos(m_o))
        for m_o in mats
    )
    ext_req_add = ["KHR_mesh_quantization", *(["EXT_meshopt_compression"] if used_meshopt else [])]
    ext_used_add = [*ext_req_add, *(["KHR_texture_transform"] if has_any_uv_xf else [])]
    used_l = list(dict.fromkeys([*(gltf.get("extensionsUsed") or []), *ext_used_add]))
    req_l = list(dict.fromkeys([*(gltf.get("extensionsRequired") or []), *ext_req_add]))
    gltf["extensionsUsed"] = used_l
    gltf["extensionsRequired"] = req_l
    gltf["buffers"] = [{"byteLength": len(new_bin)}]
    if used_meshopt:
        gltf["buffers"].append({"byteLength": fb_cursor, "extensions": {"EXT_meshopt_compression": {"fallback": True}}})
    gltf["bufferViews"] = new_bvs
    gltf["accessors"] = new_accs

    out_bytes = _build_glb_bytes(gltf, bytes(new_bin))
    out_path.write_bytes(out_bytes)
    return {
        "ok": True,
        "inBytes": len(raw),
        "outBytes": len(out_bytes),
        "ratio": round(len(out_bytes) / max(1, len(raw)), 4),
        "meshoptCompressed": used_meshopt,
        "dedupedImageBytes": deduped_img_bytes,
        "prunedAnimationChannels": pruned_anim_channels,
        "dedupedAccessors": deduped_accessors,
    }


def audit_glb_directory(dir_path: Path, *, max_total_mib: float = 10.0, min_tex_dim: int = 192) -> dict[str, Any]:
    if not math.isfinite(max_total_mib) or max_total_mib <= 0.0:
        raise SchemaInputError("INVALID_MAX_TOTAL_MIB")
    if not _is_int(min_tex_dim) or min_tex_dim < 0:
        raise SchemaInputError("INVALID_MIN_TEX_DIM")
    if not dir_path.is_dir() or dir_path.is_symlink():
        raise SchemaInputError(f"NOT_A_DIRECTORY: {dir_path.name}")
    glb_files = sorted(p for p in dir_path.rglob("*.glb") if p.is_file() and not p.is_symlink())
    if not glb_files:
        raise SchemaInputError(f"NO_GLB_FILES_IN_DIRECTORY: {dir_path.name}")
    viols: list[str] = []
    total_bytes = 0
    sha_first_seen: dict[str, tuple[str, int]] = {}
    wasted_dup_bytes = 0
    for gp in glb_files:
        raw = _read_bounded_file(gp)
        total_bytes += len(raw)
        rel_nm = gp.relative_to(dir_path).as_posix()
        gltf, bin_b, p_viols = _parse_glb(raw)
        if p_viols:
            viols.extend(f"{rel_nm}:{pv}" for pv in p_viols)
            continue
        bufs = gltf.get("buffers") if isinstance(gltf.get("buffers"), list) else []
        bvs = gltf.get("bufferViews") if isinstance(gltf.get("bufferViews"), list) else []
        imgs = gltf.get("images") if isinstance(gltf.get("images"), list) else []
        if not bufs or not isinstance(bufs[0], dict) or "uri" in bufs[0]:
            continue
        file_seen_bvs: set[int] = set()
        for ii, im in enumerate(imgs):
            if not isinstance(im, dict) or not _is_int(im.get("bufferView")):
                continue
            ibv = im["bufferView"]
            if ibv in file_seen_bvs:
                continue
            file_seen_bvs.add(ibv)
            if 0 <= ibv < len(bvs) and isinstance(bvs[ibv], dict) and bvs[ibv].get("buffer") == 0:
                bo, bl = bvs[ibv].get("byteOffset", 0), bvs[ibv].get("byteLength", 0)
                if _is_int(bo) and _is_int(bl) and 0 <= bo and bl > 0 and bo + bl <= len(bin_b):
                    img_sl = bin_b[bo : bo + bl]
                    sniff = _sniff_image_dims(img_sl)
                    if sniff is None:
                        viols.append(f"CORRUPT_EMBEDDED_IMAGE_HEADER:{rel_nm}:{ii}")
                    elif min_tex_dim > 0 and min(sniff[1], sniff[2]) < min_tex_dim:
                        viols.append(f"EMBEDDED_IMAGE_BELOW_AAA_RES_FLOOR:{rel_nm}:{ii}:{sniff[1]}x{sniff[2]}<{min_tex_dim}")
                    sha = hashlib.sha256(img_sl).hexdigest()
                    if sha not in sha_first_seen:
                        sha_first_seen[sha] = (rel_nm, bl)
                    else:
                        wasted_dup_bytes += bl
                        viols.append(f"CROSS_GLB_DUPLICATE_EMBEDDED_IMAGES:{sha[:12]}:{rel_nm}=={sha_first_seen[sha][0]}:{bl}B")
    total_mib = total_bytes / float(1 << 20)
    if total_mib > max_total_mib:
        viols.append(f"DIR_GLB_BUDGET_OVERFLOW:{total_mib:.3f}>{max_total_mib:.3f}")
    return {
        "ok": not viols,
        "glbCount": len(glb_files),
        "totalMiB": round(total_mib, 4),
        "uniqueEmbeddedImages": len(sha_first_seen),
        "wastedDuplicateImageBytes": wasted_dup_bytes,
        "violations": viols,
    }


def dedup_glb_directory(
    in_dir: Path,
    out_dir: Path,
    *,
    tex_subdir: str = "shared_textures",
    min_refs: int = 2,
) -> dict[str, Any]:
    """Externalizes embedded images shared across >= min_refs GLBs into content-addressed shared textures & compacts buffer 0 without re-encoding meshopt bitstreams."""
    if not in_dir.is_dir() or in_dir.is_symlink():
        raise SchemaInputError(f"NOT_A_DIRECTORY: {in_dir.name}")
    if not _is_int(min_refs) or min_refs < 1:
        raise SchemaInputError("INVALID_MIN_REFS")
    clean_sub = tex_subdir.strip().strip("/")
    if not clean_sub or "\\" in clean_sub or ":" in clean_sub or ".." in clean_sub.split("/"):
        raise SchemaInputError("UNSAFE_TEX_SUBDIR")
    glb_files = sorted(p for p in in_dir.rglob("*.glb") if p.is_file() and not p.is_symlink())
    if not glb_files:
        raise SchemaInputError(f"NO_GLB_FILES_IN_DIRECTORY: {in_dir.name}")

    parsed_items: list[tuple[Path, str, dict[str, Any], bytes, int]] = []
    sha_files: dict[str, set[str]] = {}
    sha_meta: dict[str, tuple[bytes, str, str]] = {}
    in_total_bytes = 0
    for gp in glb_files:
        raw = _read_bounded_file(gp)
        in_total_bytes += len(raw)
        rel_nm = gp.relative_to(in_dir).as_posix()
        gltf, bin_b, p_viols = _parse_glb(raw)
        if p_viols or not gltf:
            raise SchemaInputError(f"INVALID_INPUT_GLB:{rel_nm}:{p_viols}")
        parsed_items.append((gp, rel_nm, gltf, bin_b, len(raw)))
        bufs = gltf.get("buffers") if isinstance(gltf.get("buffers"), list) else []
        bvs = gltf.get("bufferViews") if isinstance(gltf.get("bufferViews"), list) else []
        imgs = gltf.get("images") if isinstance(gltf.get("images"), list) else []
        if not bufs or not isinstance(bufs[0], dict) or "uri" in bufs[0]:
            continue
        for im in imgs:
            if not isinstance(im, dict) or not _is_int(im.get("bufferView")):
                continue
            ibv = im["bufferView"]
            if 0 <= ibv < len(bvs) and isinstance(bvs[ibv], dict) and bvs[ibv].get("buffer") == 0:
                bo, bl = bvs[ibv].get("byteOffset", 0), bvs[ibv].get("byteLength", 0)
                if _is_int(bo) and _is_int(bl) and 0 <= bo and bl > 0 and bo + bl <= len(bin_b):
                    img_sl = bin_b[bo : bo + bl]
                    sha = hashlib.sha256(img_sl).hexdigest()
                    sha_files.setdefault(sha, set()).add(rel_nm)
                    if sha not in sha_meta:
                        sniff = _sniff_image_dims(img_sl)
                        mime_m = sniff[0] if sniff is not None else str(im.get("mimeType", "image/png"))
                        ext_m = sniff[3] if sniff is not None else (".webp" if "webp" in mime_m else (".jpg" if "jpeg" in mime_m else (".ktx2" if "ktx" in mime_m else ".png")))
                        sha_meta[sha] = (img_sl, mime_m, ext_m)

    shared_shas = {sha for sha, fset in sha_files.items() if len(fset) >= min_refs}
    tex_root = out_dir / clean_sub
    shared_paths: dict[str, Path] = {}
    shared_tex_bytes = 0
    if shared_shas:
        tex_root.mkdir(parents=True, exist_ok=True)
        for sha in sorted(shared_shas):
            payload_b, _mime_m, ext_m = sha_meta[sha]
            tp = tex_root / f"tex_{sha[:12]}{ext_m}"
            tp.write_bytes(payload_b)
            shared_paths[sha] = tp
            shared_tex_bytes += len(payload_b)

    out_glb_bytes = 0
    externalized_refs = 0
    for _gp, rel_nm, gltf_orig, bin_b, _raw_len in parsed_items:
        gltf = copy.deepcopy(gltf_orig)
        dst_glb = out_dir / rel_nm
        dst_glb.parent.mkdir(parents=True, exist_ok=True)
        bufs = gltf.get("buffers") if isinstance(gltf.get("buffers"), list) else []
        bvs = gltf.get("bufferViews") if isinstance(gltf.get("bufferViews"), list) else []
        imgs = gltf.get("images") if isinstance(gltf.get("images"), list) else []
        accs = gltf.get("accessors") if isinstance(gltf.get("accessors"), list) else []
        if not bufs or not isinstance(bufs[0], dict) or "uri" in bufs[0]:
            out_b = _build_glb_bytes(gltf, bin_b)
            dst_glb.write_bytes(out_b)
            out_glb_bytes += len(out_b)
            continue

        orig_img_bvs = {im["bufferView"] for im in imgs if isinstance(im, dict) and _is_int(im.get("bufferView"))}
        kept_local_sha_bv: dict[str, int] = {}
        for im in imgs:
            if not isinstance(im, dict) or not _is_int(im.get("bufferView")):
                continue
            ibv = im["bufferView"]
            if 0 <= ibv < len(bvs) and isinstance(bvs[ibv], dict) and bvs[ibv].get("buffer") == 0:
                bo, bl = bvs[ibv].get("byteOffset", 0), bvs[ibv].get("byteLength", 0)
                if _is_int(bo) and _is_int(bl) and 0 <= bo and bl > 0 and bo + bl <= len(bin_b):
                    sha = hashlib.sha256(bin_b[bo : bo + bl]).hexdigest()
                    if sha in shared_paths:
                        rel_u = os.path.relpath(shared_paths[sha], dst_glb.parent).replace("\\", "/")
                        im.pop("bufferView", None)
                        im["uri"] = rel_u
                        im["mimeType"] = sha_meta[sha][1]
                        externalized_refs += 1
                    elif sha in kept_local_sha_bv:
                        im["bufferView"] = kept_local_sha_bv[sha]
                    else:
                        kept_local_sha_bv[sha] = ibv

        live_bvs: set[int] = {i for i in range(len(bvs)) if i not in orig_img_bvs}
        for im in imgs:
            if isinstance(im, dict) and _is_int(im.get("bufferView")):
                live_bvs.add(im["bufferView"])
        for ac in accs:
            if isinstance(ac, dict):
                if _is_int(ac.get("bufferView")):
                    live_bvs.add(ac["bufferView"])
                sp = ac.get("sparse")
                if isinstance(sp, dict):
                    for sk_sp in ("indices", "values"):
                        sub_sp = sp.get(sk_sp)
                        if isinstance(sub_sp, dict) and _is_int(sub_sp.get("bufferView")):
                            live_bvs.add(sub_sp["bufferView"])

        new_bin = bytearray()
        new_bvs: list[dict[str, Any]] = []
        bv_remap: dict[int, int] = {}
        for old_i, bv in enumerate(bvs):
            if old_i not in live_bvs or not isinstance(bv, dict):
                continue
            bv_c = copy.deepcopy(bv)
            ext_bv = bv_c.get("extensions") if isinstance(bv_c.get("extensions"), dict) else {}
            mo = ext_bv.get("EXT_meshopt_compression") or ext_bv.get("KHR_meshopt_compression")
            if isinstance(mo, dict) and mo.get("buffer") == 0:
                pad = (4 - (len(new_bin) % 4)) % 4
                if pad:
                    new_bin.extend(b"\x00" * pad)
                m_bo, m_bl = int(mo.get("byteOffset", 0)), int(mo["byteLength"])
                mo["byteOffset"] = len(new_bin)
                new_bin.extend(bin_b[m_bo : m_bo + m_bl])
            elif bv_c.get("buffer") == 0:
                pad = (4 - (len(new_bin) % 4)) % 4
                if pad:
                    new_bin.extend(b"\x00" * pad)
                bo, bl = int(bv_c.get("byteOffset", 0)), int(bv_c["byteLength"])
                bv_c["byteOffset"] = len(new_bin)
                new_bin.extend(bin_b[bo : bo + bl])
            bv_remap[old_i] = len(new_bvs)
            new_bvs.append(bv_c)

        for im in imgs:
            if isinstance(im, dict) and _is_int(im.get("bufferView")):
                im["bufferView"] = bv_remap[im["bufferView"]]
        for ac in accs:
            if isinstance(ac, dict):
                if _is_int(ac.get("bufferView")):
                    ac["bufferView"] = bv_remap[ac["bufferView"]]
                sp = ac.get("sparse")
                if isinstance(sp, dict):
                    for sk_sp in ("indices", "values"):
                        sub_sp = sp.get(sk_sp)
                        if isinstance(sub_sp, dict) and _is_int(sub_sp.get("bufferView")):
                            sub_sp["bufferView"] = bv_remap[sub_sp["bufferView"]]

        gltf["bufferViews"] = new_bvs
        gltf["buffers"][0]["byteLength"] = len(new_bin)
        out_b = _build_glb_bytes(gltf, bytes(new_bin))
        dst_glb.write_bytes(out_b)
        out_glb_bytes += len(out_b)

    total_out = out_glb_bytes + shared_tex_bytes
    return {
        "ok": True,
        "glbCount": len(parsed_items),
        "sharedTexturesExtracted": len(shared_shas),
        "externalizedImageRefs": externalized_refs,
        "inBytes": in_total_bytes,
        "outGlbBytes": out_glb_bytes,
        "sharedTextureBytes": shared_tex_bytes,
        "savedBytes": in_total_bytes - total_out,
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
        accs[pa]["min"] = [min(p[0] for p in pts), min(p[1] for p in pts), min(p[2] for p in pts)]
        accs[pa]["max"] = [max(p[0] for p in pts), max(p[1] for p in pts), max(p[2] for p in pts)]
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
        t_acc = _add_acc(struct.pack("<3f", 0.0, 0.25, 0.50), 5126, 3, "SCALAR")
        accs[t_acc]["min"] = [0.0]
        accs[t_acc]["max"] = [0.5]
        tr_acc = _add_acc(
            struct.pack("<9f", 0.0, 0.90, 0.0, 0.0, 0.88, -0.025, 0.0, 0.90, 0.0),
            5126,
            3,
            "VEC3",
        )
        half_ang = math.radians(6.0)
        sq, cq = math.sin(half_ang), math.cos(half_ang)
        rot_acc = _add_acc(
            struct.pack("<12f", 0.0, 0.0, 0.0, 1.0, sq, 0.0, 0.0, cq, 0.0, 0.0, 0.0, 1.0),
            5126,
            3,
            "VEC4",
        )
        gltf["animations"] = [
            {
                "name": "Aim_Idle_Cycle",
                "samplers": [
                    {"input": t_acc, "interpolation": "LINEAR", "output": tr_acc},
                    {"input": t_acc, "interpolation": "LINEAR", "output": rot_acc},
                ],
                "channels": [
                    {"sampler": 0, "target": {"node": 0, "path": "translation"}},
                    {"sampler": 1, "target": {"node": 1, "path": "rotation"}},
                ],
            }
        ]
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
        char_mopt = base / "char_q16_meshopt.glb"
        char_raw.write_bytes(_pack_mesh_glb(char_parts, skinned=True))
        qp_char = quantize_pack_glb(char_raw, char_q16)
        if qp_char["ratio"] >= 0.72:
            raise AssertionError(f"16-bit quantization failed to compress skinned character: {qp_char}")
        res_char = audit_dynamic_glb(char_q16, profile="character")
        if not res_char["ok"] or not res_char["quantized"] or res_char["triangles"] < 4000 or res_char["animations"] != 1:
            raise AssertionError(f"quantized skinned character failed audit: {res_char}")
        qp_char_mopt = quantize_pack_glb(char_raw, char_mopt, meshopt_compress=True)
        if not qp_char_mopt["meshoptCompressed"] or qp_char_mopt["ratio"] >= 0.45:
            raise AssertionError(f"EXT_meshopt_compression failed expected compression ratio (<0.45): {qp_char_mopt}")
        res_char_mopt = audit_dynamic_glb(char_mopt, profile="character")
        if not res_char_mopt["ok"] or not res_char_mopt["meshoptCompressed"] or res_char_mopt["triangles"] != res_char["triangles"]:
            raise AssertionError(f"meshopt skinned character failed audit: {res_char_mopt}")

        # 2. 1P weapon with required sockets -> quantize-pack + meshopt -> audit PASS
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
        quantize_pack_glb(wpn_raw, wpn_q16, meshopt_compress=True)
        res_wpn = audit_dynamic_glb(wpn_q16, profile="fp_weapon")
        if not res_wpn["ok"] or not res_wpn["meshoptCompressed"] or res_wpn["triangles"] < 4000:
            raise AssertionError(f"quantized+meshopt 1P weapon failed audit: {res_wpn}")

        # 3. Vehicle with trademark badge + 4 wide forged wheels -> unstripped FAIL, stripped quantize-pack + meshopt PASS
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
        qp_veh = quantize_pack_glb(veh_raw, veh_q16, strip_trademark_nodes=True, meshopt_compress=True)
        res_veh = audit_dynamic_glb(veh_q16, profile="vehicle")
        if not res_veh["ok"] or not res_veh["meshoptCompressed"] or res_veh["triangles"] < 8000 or qp_veh["ratio"] >= 0.45:
            raise AssertionError(f"trademark-stripped quantized+meshopt vehicle failed audit: {res_veh} / {qp_veh}")

        # 4. Negative regression: paper-thin wheel (even when EXT_meshopt_compression is active!)
        paper_parts = veh_parts[:2] + [
            ("Wheel_FL", *_synth_lobed_tube(-0.88, 0.34, 1.32, 0.34, 0.34, 0.075, 0, 18, 26, 0.0), 1),
            ("Wheel_FR", *_synth_lobed_tube(0.88, 0.34, 1.32, 0.34, 0.34, 0.075, 0, 18, 26, 0.0), 1),
            ("Wheel_RL", *_synth_lobed_tube(-0.90, 0.35, -1.34, 0.35, 0.35, 0.075, 0, 18, 26, 0.0), 1),
            ("Wheel_RR", *_synth_lobed_tube(0.90, 0.35, -1.34, 0.35, 0.35, 0.075, 0, 18, 26, 0.0), 1),
        ]
        p_paper, p_paper_mopt = base / "paper_veh.glb", base / "paper_veh_mopt.glb"
        p_paper.write_bytes(_pack_mesh_glb(paper_parts))
        quantize_pack_glb(p_paper, p_paper_mopt, meshopt_compress=True)
        res_paper = audit_dynamic_glb(p_paper_mopt, profile="vehicle")
        if not res_paper["meshoptCompressed"] or not any(v.startswith("VEHICLE_PAPER_WHEEL_SQUASH") for v in res_paper["violations"]):
            raise AssertionError(f"meshopt paper wheel squash escaped audit: {res_paper}")

        # 5. Negative regression: high-subdivision sphere (>4,200 tris, meshopt-compressed) caught by AT-01 primitive silhouette gate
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
        p_sph, p_sph_mopt = base / "sphere_proxy.glb", base / "sphere_proxy_mopt.glb"
        p_sph.write_bytes(_pack_mesh_glb([("Sphere_Proxy", sph_pts, sph_nrms, sph_uvs, sph_tris, 0)]))
        quantize_pack_glb(p_sph, p_sph_mopt, meshopt_compress=True)
        res_sph = audit_dynamic_glb(p_sph_mopt, profile="landmark")
        if not res_sph["meshoptCompressed"] or not any(v.startswith("AT01_PRIMITIVE_SILHOUETTE_DETECTED") for v in res_sph["violations"]):
            raise AssertionError(f"meshopt high-tri sphere proxy escaped AT-01 silhouette gate: {res_sph}")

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

        # 6b. Negative regression: non-monotonic animation timestamps & mid-clip posed LBS collapse
        gltf_bad_anim, bin_bad_anim, _ = _parse_glb(char_raw.read_bytes())
        b_arr = bytearray(bin_bad_anim)
        anim0 = gltf_bad_anim["animations"][0]
        t_bv = gltf_bad_anim["bufferViews"][gltf_bad_anim["accessors"][anim0["samplers"][0]["input"]]["bufferView"]]
        struct.pack_into("<3f", b_arr, t_bv["byteOffset"], 0.0, 0.50, 0.20)
        p_bad_ts = base / "bad_anim_ts.glb"
        p_bad_ts.write_bytes(_build_glb_bytes(gltf_bad_anim, bytes(b_arr)))
        res_bad_ts = audit_dynamic_glb(p_bad_ts, profile="character")
        if "ANIMATION_TIMESTAMP_NON_MONOTONIC:0,0" not in res_bad_ts["violations"]:
            raise AssertionError(f"non-monotonic animation timestamp escaped: {res_bad_ts}")

        gltf_col, bin_col, _ = _parse_glb(char_raw.read_bytes())
        b_col = bytearray(bin_col)
        sc_bo = len(b_col)
        b_col.extend(struct.pack("<9f", 1.0, 1.0, 1.0, 0.01, 0.01, 0.01, 1.0, 1.0, 1.0))
        gltf_col["buffers"][0]["byteLength"] = len(b_col)
        gltf_col["bufferViews"].append({"buffer": 0, "byteOffset": sc_bo, "byteLength": 36})
        gltf_col["accessors"].append({"bufferView": len(gltf_col["bufferViews"]) - 1, "componentType": 5126, "count": 3, "type": "VEC3"})
        t_in_idx = gltf_col["animations"][0]["samplers"][0]["input"]
        gltf_col["animations"][0]["samplers"].append({"input": t_in_idx, "interpolation": "LINEAR", "output": len(gltf_col["accessors"]) - 1})
        gltf_col["animations"][0]["channels"].append({"sampler": 2, "target": {"node": 0, "path": "scale"}})
        p_col = base / "bad_anim_collapse.glb"
        p_col.write_bytes(_build_glb_bytes(gltf_col, bytes(b_col)))
        res_col = audit_dynamic_glb(p_col, profile="character")
        if not any(v.startswith("POSED_SKIN_AABB_COLLAPSE_OR_EXPLOSION") for v in res_col["violations"]):
            raise AssertionError(f"posed LBS skin collapse escaped: {res_col}")

        # 6c. WASM meshoptimizer@1.3 reference hex vectors (v0, v1, TRIANGLES, INDICES)
        ref_attr = bytes.fromhex("112233445566778812223344556677881022334455667788")
        if decode_meshopt_buffer(bytes.fromhex("a0012c00000003000000000000000000000000000000000000000000000000000000000000001122334455667788"), 3, 8, "ATTRIBUTES") != ref_attr:
            raise AssertionError("WASM meshopt v0 ATTRIBUTES vector mismatch")
        if decode_meshopt_buffer(bytes.fromhex("a1abaa000203000000000000000000000000000011223344556677880000"), 3, 8, "ATTRIBUTES") != ref_attr:
            raise AssertionError("WASM meshopt v1 ATTRIBUTES vector mismatch")
        ref_idx = struct.pack("<6I", 0, 1, 2, 2, 1, 3)
        if decode_meshopt_buffer(bytes.fromhex("e1f010007687566778a9866589689801690000"), 6, 4, "TRIANGLES") != ref_idx:
            raise AssertionError("WASM meshopt v1 TRIANGLES vector mismatch")
        if decode_meshopt_buffer(bytes.fromhex("d100040400020800000000"), 6, 4, "INDICES") != ref_idx:
            raise AssertionError("WASM meshopt v1 INDICES vector mismatch")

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

        # 8. Negative regressions: anisotropic IBM/node quantized normal shear (28.6-deg distortion), 8-bit clearcoat normal banding,
        #    5-primitive untextured horde_unit minion, and intra/cross-GLB embedded PNG SHA-256 deduplication
        gltf_aniso_sk, bin_aniso_sk, _ = _parse_glb(char_q16.read_bytes())
        b_aniso = bytearray(bin_aniso_sk)
        ibm_acc_a = gltf_aniso_sk["accessors"][gltf_aniso_sk["skins"][0]["inverseBindMatrices"]]
        ibm_bv_a = gltf_aniso_sk["bufferViews"][ibm_acc_a["bufferView"]]
        for j_i in range(ibm_acc_a["count"]):
            off_j = ibm_bv_a.get("byteOffset", 0) + j_i * 64
            cm_j = list(struct.unpack_from("<16f", b_aniso, off_j))
            for r_i in range(4):
                cm_j[0 * 4 + r_i] *= 0.35
                cm_j[1 * 4 + r_i] *= 0.95
            struct.pack_into("<16f", b_aniso, off_j, *cm_j)
        p_aniso_sk = base / "aniso_skin_q16.glb"
        p_aniso_sk.write_bytes(_build_glb_bytes(gltf_aniso_sk, bytes(b_aniso)))
        res_aniso_sk = audit_dynamic_glb(p_aniso_sk, profile="character")
        if not any(v.startswith("ANISOTROPIC_SKIN_IBM_NORMAL_SHEAR") for v in res_aniso_sk["violations"]):
            raise AssertionError(f"anisotropic skin IBM normal shear escaped audit: {res_aniso_sk}")

        gltf_aniso_nd, bin_aniso_nd, _ = _parse_glb(wpn_q16.read_bytes())
        for nd_a in gltf_aniso_nd["nodes"]:
            if isinstance(nd_a, dict) and str(nd_a.get("name", "")).endswith("_q16"):
                nd_a["scale"] = [0.04, 0.06, 0.42]
        p_aniso_nd = base / "aniso_wpn_q16.glb"
        p_aniso_nd.write_bytes(_build_glb_bytes(gltf_aniso_nd, bin_aniso_nd))
        res_aniso_nd = audit_dynamic_glb(p_aniso_nd, profile="fp_weapon")
        if not any(v.startswith("ANISOTROPIC_QUANTIZED_NORMAL_SHEAR") for v in res_aniso_nd["violations"]):
            raise AssertionError(f"anisotropic quantized node scale normal shear escaped audit: {res_aniso_nd}")

        gltf_n8, bin_n8, _ = _parse_glb(veh_q16.read_bytes())
        b_n8 = bytearray(bin_n8)
        pr_v0 = gltf_n8["meshes"][0]["primitives"][0]
        cnt_v0 = gltf_n8["accessors"][pr_v0["attributes"]["POSITION"]]["count"]
        pad_n8 = (4 - (len(b_n8) % 4)) % 4
        b_n8.extend(b"\x00" * pad_n8)
        bo_n8 = len(b_n8)
        b_n8.extend(struct.pack("<4b", 0, 127, 0, 0) * cnt_v0)
        gltf_n8["buffers"][0]["byteLength"] = len(b_n8)
        gltf_n8["bufferViews"].append({"buffer": 0, "byteOffset": bo_n8, "byteLength": cnt_v0 * 4, "byteStride": 4, "target": 34962})
        gltf_n8["accessors"].append({"bufferView": len(gltf_n8["bufferViews"]) - 1, "componentType": 5120, "normalized": True, "count": cnt_v0, "type": "VEC3"})
        pr_v0["attributes"]["NORMAL"] = len(gltf_n8["accessors"]) - 1
        gltf_n8["materials"][0].setdefault("extensions", {})["KHR_materials_clearcoat"] = {"clearcoatFactor": 1.0}
        gltf_n8["extensionsUsed"] = list(dict.fromkeys([*(gltf_n8.get("extensionsUsed") or []), "KHR_materials_clearcoat"]))
        p_veh_n8 = base / "veh_8bit_nrm.glb"
        p_veh_n8.write_bytes(_build_glb_bytes(gltf_n8, bytes(b_n8)))
        res_veh_n8 = audit_dynamic_glb(p_veh_n8, profile="vehicle")
        if "CLOSEUP_8BIT_NORMAL_BANDING:0,0" not in res_veh_n8["violations"]:
            raise AssertionError(f"8-bit vehicle clearcoat normal banding escaped audit: {res_veh_n8}")

        minion_5p = [
            ("Minion_Torso", *_synth_lobed_tube(0.0, 0.75, 0.0, 0.18, 0.14, 0.48, 1, 10, 12, 0.2), 0),
            ("Minion_Head", *_synth_lobed_tube(0.0, 1.12, 0.0, 0.11, 0.11, 0.22, 1, 8, 10, -0.15), 0),
            ("Minion_Shield", *_synth_lobed_tube(-0.24, 0.78, 0.12, 0.05, 0.20, 0.42, 1, 8, 10, 0.1), 1),
            ("Minion_Sword", *_synth_lobed_tube(0.26, 0.82, 0.18, 0.03, 0.05, 0.52, 2, 8, 10, 0.3), 1),
            ("Minion_Base", *_synth_lobed_tube(0.0, 0.25, 0.0, 0.14, 0.14, 0.45, 1, 8, 10, 0.25), 0),
        ]
        gltf_m5, bin_m5, _ = _parse_glb(_pack_mesh_glb(minion_5p))
        gltf_m5["images"] = []
        gltf_m5["textures"] = []
        p_m5 = base / "minion_5prim_untex.glb"
        p_m5.write_bytes(_build_glb_bytes(gltf_m5, bin_m5))
        res_m5 = audit_dynamic_glb(p_m5, profile="horde_unit")
        if "AT02_ZERO_IMAGE_CLOSEUP_ASSET:horde_unit" not in res_m5["violations"] or "EXCESSIVE_PRIMITIVE_DRAWCALLS:5>2" not in res_m5["violations"]:
            raise AssertionError(f"5-primitive untextured horde_unit escaped draw-call/texture gate: {res_m5}")

        p_m1_raw, p_m1_q = base / "minion_1prim_raw.glb", base / "minion_1prim_q.glb"
        p_m1_raw.write_bytes(_pack_mesh_glb([("Minion_TrimAtlas", *_synth_lobed_tube(0.0, 0.72, 0.0, 0.22, 0.16, 1.15, 1, 22, 24, 0.28), 0)]))
        quantize_pack_glb(p_m1_raw, p_m1_q, meshopt_compress=True)
        res_m1 = audit_dynamic_glb(p_m1_q, profile="horde_unit")
        if not res_m1["ok"] or res_m1["primitives"] != 1 or res_m1["triangles"] < 800:
            raise AssertionError(f"1-primitive trim-atlas horde_unit failed audit: {res_m1}")

        dup_dir = base / "bundle_glbs"
        dup_dir.mkdir()

        def _mk_png(w_p: int, h_p: int, rgb_b: bytes = b"\x76\x7c\x84") -> bytes:
            def _ck(tag: bytes, body: bytes) -> bytes:
                return struct.pack(">I", len(body)) + tag + body + struct.pack(">I", zlib.crc32(tag + body) & 0xFFFFFFFF)

            ihdr = struct.pack(">IIBBBBB", w_p, h_p, 8, 2, 0, 0, 0)
            row_b = b"\x00" + (rgb_b * w_p)
            idat = zlib.compress(row_b * h_p, level=6)
            return b"\x89PNG\r\n\x1a\n" + _ck(b"IHDR", ihdr) + _ck(b"IDAT", idat) + _ck(b"IEND", b"")

        gltf_emb, bin_emb, _ = _parse_glb(p_m1_raw.read_bytes())
        b_emb = bytearray(bin_emb)
        valid_png_256 = _mk_png(256, 256)
        bo_i0 = len(b_emb)
        b_emb.extend(valid_png_256)
        bo_i1 = len(b_emb)
        b_emb.extend(valid_png_256)
        gltf_emb["buffers"][0]["byteLength"] = len(b_emb)
        bvi0 = len(gltf_emb["bufferViews"])
        gltf_emb["bufferViews"].append({"buffer": 0, "byteOffset": bo_i0, "byteLength": len(valid_png_256)})
        bvi1 = len(gltf_emb["bufferViews"])
        gltf_emb["bufferViews"].append({"buffer": 0, "byteOffset": bo_i1, "byteLength": len(valid_png_256)})
        gltf_emb["images"] = [
            {"mimeType": "image/png", "bufferView": bvi0},
            {"mimeType": "image/png", "bufferView": bvi1},
            {"uri": "atlas_normal.webp"},
        ]
        p_dup_a = dup_dir / "hero_blue.glb"
        p_dup_a.write_bytes(_build_glb_bytes(gltf_emb, bytes(b_emb)))
        res_dup_single = audit_dynamic_glb(p_dup_a, profile="horde_unit")
        if not any(v.startswith("DUPLICATE_EMBEDDED_IMAGE_BYTES") for v in res_dup_single["violations"]):
            raise AssertionError(f"intra-GLB duplicate embedded image escaped audit: {res_dup_single}")
        p_dedup_a = dup_dir / "blue" / "hero_blue_clean.glb"
        p_dedup_a.parent.mkdir()
        qp_dedup = quantize_pack_glb(p_dup_a, p_dedup_a, meshopt_compress=True)
        p_dup_a.unlink()
        if qp_dedup["dedupedImageBytes"] != len(valid_png_256) or not audit_dynamic_glb(p_dedup_a, profile="horde_unit")["ok"]:
            raise AssertionError(f"quantize_pack_glb failed to deduplicate identical embedded image bufferViews: {qp_dedup}")
        p_dedup_b = dup_dir / "red" / "hero_red_clean.glb"
        p_dedup_b.parent.mkdir()
        p_dedup_b.write_bytes(p_dedup_a.read_bytes())
        res_dir = audit_glb_directory(dup_dir, max_total_mib=10.0)
        if res_dir["ok"] or res_dir["wastedDuplicateImageBytes"] != len(valid_png_256) or not any(v.startswith("CROSS_GLB_DUPLICATE_EMBEDDED_IMAGES") for v in res_dir["violations"]):
            raise AssertionError(f"cross-GLB duplicate embedded PNG escaped audit-dir: {res_dir}")
        dedup_out_dir = base / "bundle_glbs_deduped"
        dd_res = dedup_glb_directory(dup_dir, dedup_out_dir)
        res_dir_clean = audit_glb_directory(dedup_out_dir, max_total_mib=10.0)
        if (
            dd_res["sharedTexturesExtracted"] != 1
            or dd_res["externalizedImageRefs"] != 4
            or dd_res["savedBytes"] <= 0
            or not res_dir_clean["ok"]
            or not audit_dynamic_glb(dedup_out_dir / "blue" / "hero_blue_clean.glb", profile="horde_unit")["ok"]
            or not audit_dynamic_glb(dedup_out_dir / "red" / "hero_red_clean.glb", profile="horde_unit")["ok"]
        ):
            raise AssertionError(f"dedup_glb_directory meshopt shared texture extraction failed: {dd_res} / {res_dir_clean}")

        # 9. Constant rest-pose animation pruning + shared timeline accessor deduplication + shared-material KHR_texture_transform composition
        gltf_bloat, bin_bloat, _ = _parse_glb(char_raw.read_bytes())
        b_bloat = bytearray(bin_bloat)
        anim_b = gltf_bloat["animations"][0]
        for b_idx in range(7):
            pad_b = (4 - (len(b_bloat) % 4)) % 4
            b_bloat.extend(b"\x00" * pad_b)
            bo_t = len(b_bloat)
            b_bloat.extend(struct.pack("<3f", 0.0, 0.25, 0.50))
            gltf_bloat["bufferViews"].append({"buffer": 0, "byteOffset": bo_t, "byteLength": 12})
            ti_dup = len(gltf_bloat["accessors"])
            gltf_bloat["accessors"].append({"bufferView": len(gltf_bloat["bufferViews"]) - 1, "componentType": 5126, "count": 3, "type": "SCALAR", "min": [0.0], "max": [0.5]})
            bo_s = len(b_bloat)
            b_bloat.extend(struct.pack("<9f", 1.0, 1.0, 1.0, 1.0, 1.0, 1.0, 1.0, 1.0, 1.0))
            gltf_bloat["bufferViews"].append({"buffer": 0, "byteOffset": bo_s, "byteLength": 36})
            si_noop = len(gltf_bloat["accessors"])
            gltf_bloat["accessors"].append({"bufferView": len(gltf_bloat["bufferViews"]) - 1, "componentType": 5126, "count": 3, "type": "VEC3"})
            anim_b["samplers"].append({"input": ti_dup, "interpolation": "LINEAR", "output": si_noop})
            anim_b["channels"].append({"sampler": len(anim_b["samplers"]) - 1, "target": {"node": b_idx, "path": "scale"}})
            if b_idx >= 2:
                bo_r = len(b_bloat)
                b_bloat.extend(struct.pack("<12f", 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, -1.0, 0.0, 0.0, 0.0, 1.0))
                gltf_bloat["bufferViews"].append({"buffer": 0, "byteOffset": bo_r, "byteLength": 48})
                ri_noop = len(gltf_bloat["accessors"])
                gltf_bloat["accessors"].append({"bufferView": len(gltf_bloat["bufferViews"]) - 1, "componentType": 5126, "count": 3, "type": "VEC4"})
                anim_b["samplers"].append({"input": ti_dup, "interpolation": "LINEAR", "output": ri_noop})
                anim_b["channels"].append({"sampler": len(anim_b["samplers"]) - 1, "target": {"node": b_idx, "path": "rotation"}})
        gltf_bloat["buffers"][0]["byteLength"] = len(b_bloat)
        p_bloat_in, p_bloat_out = base / "char_anim_bloat.glb", base / "char_anim_pruned.glb"
        p_bloat_in.write_bytes(_build_glb_bytes(gltf_bloat, bytes(b_bloat)))
        qp_pruned = quantize_pack_glb(p_bloat_in, p_bloat_out, meshopt_compress=True)
        if qp_pruned["prunedAnimationChannels"] != 12 or qp_pruned["dedupedAccessors"] < 1 or not audit_dynamic_glb(p_bloat_out, profile="character")["ok"]:
            raise AssertionError(f"animation noop track pruning or timeline accessor dedup failed: {qp_pruned}")

        # Shared-material multi-primitive UV collision & affine composition check
        uv_p0 = (*_synth_lobed_tube(0.0, 0.5, 0.0, 0.25, 0.25, 0.8, 1, 16, 18, 0.2)[:2], [(0.1 + 0.8 * (k % 2), 0.2 + 0.7 * ((k // 2) % 2)) for k in range(17 * 19)], _synth_lobed_tube(0.0, 0.5, 0.0, 0.25, 0.25, 0.8, 1, 16, 18, 0.2)[3])
        uv_p1 = (*_synth_lobed_tube(0.6, 0.5, 0.0, 0.25, 0.25, 0.8, 1, 16, 18, 0.2)[:2], [(-1.0 + 4.0 * (k % 2), -0.5 + 3.5 * ((k // 2) % 2)) for k in range(17 * 19)], _synth_lobed_tube(0.6, 0.5, 0.0, 0.25, 0.25, 0.8, 1, 16, 18, 0.2)[3])
        gltf_su, bin_su, _ = _parse_glb(_pack_mesh_glb([("PartA", *uv_p0, 0), ("PartB", *uv_p1, 0)]))
        gltf_su["extensionsUsed"] = ["KHR_texture_transform"]
        gltf_su["materials"][0]["pbrMetallicRoughness"]["baseColorTexture"]["extensions"] = {
            "KHR_texture_transform": {"offset": [0.5, -0.25], "scale": [2.0, 3.0]}
        }
        p_su_in, p_su_out = base / "shared_uv_in.glb", base / "shared_uv_out.glb"
        p_su_in.write_bytes(_build_glb_bytes(gltf_su, bin_su))
        quantize_pack_glb(p_su_in, p_su_out)
        gltf_su_q, bin_su_q, _ = _parse_glb(p_su_out.read_bytes())
        xf_bc = gltf_su_q["materials"][0]["pbrMetallicRoughness"]["baseColorTexture"]["extensions"]["KHR_texture_transform"]
        for mi_chk, exp_u0, exp_v0, exp_u1, exp_v1 in (
            (0, 0.5 + 2.0 * 0.1, -0.25 + 3.0 * 0.2, 0.5 + 2.0 * 0.9, -0.25 + 3.0 * 0.9),
            (1, 0.5 + 2.0 * (-1.0), -0.25 + 3.0 * (-0.5), 0.5 + 2.0 * 3.0, -0.25 + 3.0 * 3.0),
        ):
            uv_acc_q = gltf_su_q["accessors"][gltf_su_q["meshes"][mi_chk]["primitives"][0]["attributes"]["TEXCOORD_0"]]
            uv_bv_q = gltf_su_q["bufferViews"][uv_acc_q["bufferView"]]
            qu0, qv0 = struct.unpack_from("<2H", bin_su_q, uv_bv_q["byteOffset"])
            qu1, qv1 = struct.unpack_from("<2H", bin_su_q, uv_bv_q["byteOffset"] + 3 * 4)
            ru0 = xf_bc["offset"][0] + xf_bc["scale"][0] * (qu0 / 65535.0)
            rv0 = xf_bc["offset"][1] + xf_bc["scale"][1] * (qv0 / 65535.0)
            ru1 = xf_bc["offset"][0] + xf_bc["scale"][0] * (qu1 / 65535.0)
            rv1 = xf_bc["offset"][1] + xf_bc["scale"][1] * (qv1 / 65535.0)
            if max(abs(ru0 - exp_u0), abs(rv0 - exp_v0), abs(ru1 - exp_u1), abs(rv1 - exp_v1)) > 5e-4:
                raise AssertionError(f"shared-material KHR_texture_transform UV corruption on mesh {mi_chk}: {(ru0, rv0, ru1, rv1)}")

        # 10. R18 regressions: 96x96 starvation Trim PNG floor, clip #1 crouch scale.y=0.65 shear & Clearcoat extension UV sync + declaration check
        gltf_96, bin_96, _ = _parse_glb(p_m1_raw.read_bytes())
        b_96 = bytearray(bin_96)
        png_96 = _mk_png(96, 96)
        bo_96 = len(b_96)
        b_96.extend(png_96)
        gltf_96["buffers"][0]["byteLength"] = len(b_96)
        gltf_96["bufferViews"].append({"buffer": 0, "byteOffset": bo_96, "byteLength": len(png_96)})
        gltf_96["images"][0] = {"mimeType": "image/png", "bufferView": len(gltf_96["bufferViews"]) - 1}
        gltf_96["materials"][0]["pbrMetallicRoughness"]["baseColorTexture"]["extensions"] = {"KHR_texture_transform": {"scale": [2.0, 2.0]}}
        p_96 = base / "minion_96px_undeclared_xf.glb"
        p_96.write_bytes(_build_glb_bytes(gltf_96, bytes(b_96)))
        res_96 = audit_dynamic_glb(p_96, profile="horde_unit")
        if "EMBEDDED_IMAGE_BELOW_AAA_RES_FLOOR:0:96x96<192" not in res_96["violations"] or "MISSING_KHR_TEXTURE_TRANSFORM_DECLARATION" not in res_96["violations"]:
            raise AssertionError(f"96x96 starvation Trim PNG or undeclared KHR_texture_transform escaped audit: {res_96}")

        gltf_c2, bin_c2, _ = _parse_glb(char_q16.read_bytes())
        b_c2 = bytearray(bin_c2)
        pad_c2 = (4 - (len(b_c2) % 4)) % 4
        b_c2.extend(b"\x00" * pad_c2)
        bo_tc2 = len(b_c2)
        b_c2.extend(struct.pack("<2f", 0.0, 0.4))
        gltf_c2["bufferViews"].append({"buffer": 0, "byteOffset": bo_tc2, "byteLength": 8})
        ti_c2 = len(gltf_c2["accessors"])
        gltf_c2["accessors"].append({"bufferView": len(gltf_c2["bufferViews"]) - 1, "componentType": 5126, "count": 2, "type": "SCALAR", "min": [0.0], "max": [0.4]})
        bo_sc2 = len(b_c2)
        b_c2.extend(struct.pack("<6f", 1.0, 1.0, 1.0, 1.0, 0.65, 1.0))
        gltf_c2["bufferViews"].append({"buffer": 0, "byteOffset": bo_sc2, "byteLength": 24})
        si_c2 = len(gltf_c2["accessors"])
        gltf_c2["accessors"].append({"bufferView": len(gltf_c2["bufferViews"]) - 1, "componentType": 5126, "count": 2, "type": "VEC3"})
        gltf_c2["buffers"][0]["byteLength"] = len(b_c2)
        gltf_c2["animations"].append({
            "name": "Crouch_Squash_Clip1",
            "samplers": [{"input": ti_c2, "interpolation": "LINEAR", "output": si_c2}],
            "channels": [{"sampler": 0, "target": {"node": 0, "path": "scale"}}],
        })
        p_c2 = base / "char_clip1_squash.glb"
        p_c2.write_bytes(_build_glb_bytes(gltf_c2, bytes(b_c2)))
        res_c2 = audit_dynamic_glb(p_c2, profile="character")
        if not any(v.startswith("ANISOTROPIC_ANIMATION_SCALE_SHEAR:1,") for v in res_c2["violations"]) or not any(v.startswith("ANISOTROPIC_POSED_SKIN_NORMAL_SHEAR:1:") for v in res_c2["violations"]):
            raise AssertionError(f"clip #1 scale.y=0.65 crouch squash shear escaped all-clip animation audit: {res_c2}")

        gltf_cc, bin_cc, _ = _parse_glb(p_su_in.read_bytes())
        gltf_cc["extensionsUsed"] = ["KHR_materials_clearcoat", "KHR_texture_transform"]
        gltf_cc["materials"][0]["extensions"] = {
            "KHR_materials_clearcoat": {
                "clearcoatFactor": 1.0,
                "clearcoatNormalTexture": {"index": 2, "extensions": {"KHR_texture_transform": {"offset": [0.5, -0.25], "scale": [2.0, 3.0]}}},
            }
        }
        p_cc_in, p_cc_out = base / "cc_uv_in.glb", base / "cc_uv_out.glb"
        p_cc_in.write_bytes(_build_glb_bytes(gltf_cc, bin_cc))
        quantize_pack_glb(p_cc_in, p_cc_out)
        gltf_cc_q, _, _ = _parse_glb(p_cc_out.read_bytes())
        xf_cc_nrm = gltf_cc_q["materials"][0]["extensions"]["KHR_materials_clearcoat"]["clearcoatNormalTexture"]["extensions"]["KHR_texture_transform"]
        if xf_cc_nrm != xf_bc or "KHR_texture_transform" not in gltf_cc_q["extensionsUsed"] or "KHR_texture_transform" in gltf_cc_q["extensionsRequired"]:
            raise AssertionError(f"clearcoatNormalTexture KHR_texture_transform desynced or wrongly marked required: {xf_cc_nrm}")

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
    p_aud.add_argument("--min-tex-dim", type=int, default=None)
    p_aud.add_argument("--allow-custom-rig", action="store_true")

    p_qp = sub.add_parser("quantize-pack", allow_abbrev=False)
    p_qp.add_argument("in_glb", type=Path)
    p_qp.add_argument("out_glb", type=Path)
    p_qp.add_argument("--strip-trademark-nodes", action="store_true")
    p_qp.add_argument("--meshopt", action="store_true", help="Also supercompress attributes & triangle indices via EXT_meshopt_compression")
    p_qp.add_argument("--keep-noop-tracks", action="store_true", help="Disable constant rest-pose animation channel pruning")

    p_dir = sub.add_parser("audit-dir", allow_abbrev=False)
    p_dir.add_argument("dir", type=Path)
    p_dir.add_argument("--max-total-mib", type=float, default=10.0)
    p_dir.add_argument("--min-tex-dim", type=int, default=192)

    p_dd = sub.add_parser("dedup-dir", allow_abbrev=False)
    p_dd.add_argument("in_dir", type=Path)
    p_dd.add_argument("out_dir", type=Path)
    p_dd.add_argument("--tex-subdir", type=str, default="shared_textures")
    p_dd.add_argument("--min-refs", type=int, default=2)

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
                min_tex_dim=args.min_tex_dim,
                allow_custom_rig=args.allow_custom_rig,
            )
            print(json.dumps(res, ensure_ascii=False, indent=2))
            return 0 if res["ok"] else 1
        if args.cmd == "quantize-pack":
            res_q = quantize_pack_glb(
                args.in_glb,
                args.out_glb,
                strip_trademark_nodes=args.strip_trademark_nodes,
                meshopt_compress=args.meshopt,
                prune_noop_tracks=not args.keep_noop_tracks,
            )
            print(json.dumps(res_q, ensure_ascii=False, indent=2))
            return 0
        if args.cmd == "audit-dir":
            res_d = audit_glb_directory(args.dir, max_total_mib=args.max_total_mib, min_tex_dim=args.min_tex_dim)
            print(json.dumps(res_d, ensure_ascii=False, indent=2))
            return 0 if res_d["ok"] else 1
        if args.cmd == "dedup-dir":
            res_dd = dedup_glb_directory(args.in_dir, args.out_dir, tex_subdir=args.tex_subdir, min_refs=args.min_refs)
            print(json.dumps(res_dd, ensure_ascii=False, indent=2))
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
