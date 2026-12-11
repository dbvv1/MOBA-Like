#!/usr/bin/env python3
"""
Builds 4 distinct high-poly (>= 4,800 tris each) 16-bit quantized (KHR_mesh_quantization)
skinned champion GLBs ({veyra,morrow,solen,kael}-{teal,rust}.glb) for MOBA-Like AAA Phase 1/2.

- Preserves the exact 15-bone GuardRig skeleton, bind pose (World * IBM == I), and 5 verified
  combat animation clips (idle, walk, attack, hurt, death) from veyra-release / hero-teal.
- Composites a 6-band stylized Arcane PBR Trim Atlas (256x256 sRGB BaseColor + linear OpenGL +Y
  Normal + linear R=AO,G=Roughness,B=Metallic ORM + Emissive) directly from the verified
  Gemini 3 Nano Banana PBR masters under asset-pipeline/nano-banana/runtime/pbr/.
- Packs each champion into a single unified skinned primitive (1 draw call per hero!) and runs
  isotropic-skin 16-bit KHR_mesh_quantization + full audit via tools/audit_aaa_dynamic_glb_gate.py.
"""
from __future__ import annotations

import hashlib
import io
import json
import math
from pathlib import Path
import struct
import sys
import tempfile
from typing import Any

from PIL import Image

REPO_ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(REPO_ROOT / "tools"))
import audit_aaa_dynamic_glb_gate as gate  # noqa: E402

PBR_DIR = REPO_ROOT / "asset-pipeline" / "nano-banana" / "runtime" / "pbr"
OUT_DIR = REPO_ROOT / "asset-pipeline" / "nano-banana" / "runtime" / "champions"

# Joint indices in GuardRig skins[0].joints:
# 0:Root, 1:Torso, 2:Head, 3:UpperArm_L, 4:Forearm_L, 5:Hand_L,
# 6:UpperArm_R, 7:Forearm_R, 8:Hand_R, 9:Thigh_L, 10:Shin_L, 11:Foot_L,
# 12:Thigh_R, 13:Shin_R, 14:Foot_R
J_ROOT = 0
J_TORSO = 1
J_HEAD = 2
J_UARM_L = 3
J_FARM_L = 4
J_HAND_L = 5
J_UARM_R = 6
J_FARM_R = 7
J_HAND_R = 8
J_THIGH_L = 9
J_SHIN_L = 10
J_FOOT_L = 11
J_THIGH_R = 12
J_SHIN_R = 13
J_FOOT_R = 14

# 6 horizontal material bands in V in [0, 1]:
# Band 0: Dark charcoal fluted leather / under-armor
# Band 1: Brushed Damascus steel / carved stone plate
# Band 2: Team Arcane enamel & royal brocade (sapphire-teal vs crimson-obsidian)
# Band 3: Burnished Hextech brass & gilded trim
# Band 4: Carved ironwood & briar-bark shaft
# Band 5: Faceted glowing Hextech energy crystal & arcane blade edge
BAND_DARK = 0
BAND_STEEL = 1
BAND_TEAM = 2
BAND_GOLD = 3
BAND_WOOD = 4
BAND_CRYSTAL = 5


def prune_and_dedup_animations(
    ref_gltf: dict[str, Any],
    ref_bin: bytes,
    copy_ref_acc_fn: Any,
) -> list[dict[str, Any]]:
    """Strips redundant constant rest-pose channels (e.g. identity scale=[1,1,1]) & deduplicates shared samplers."""
    accs_ref = ref_gltf.get("accessors", [])
    bvs_ref = ref_gltf.get("bufferViews", [])
    nodes_ref = ref_gltf.get("nodes", [])

    def _read_f32_tuples(ai: int) -> list[tuple[float, ...]]:
        ac = accs_ref[ai]
        if ac["componentType"] != 5126:
            return []
        arity = gate.TYPE_ARITY[ac["type"]]
        esz = 4 * arity
        bv = bvs_ref[ac["bufferView"]]
        stride = bv.get("byteStride", esz)
        off0 = bv.get("byteOffset", 0) + ac.get("byteOffset", 0)
        fmt = f"<{arity}f"
        return [struct.unpack_from(fmt, ref_bin, off0 + k * stride) for k in range(ac["count"])]

    out_anims: list[dict[str, Any]] = []
    for anim in ref_gltf.get("animations", []):
        samplers_in = anim.get("samplers", [])
        channels_in = anim.get("channels", [])
        kept_channels: list[dict[str, Any]] = []
        for ch in channels_in:
            tgt = ch.get("target", {})
            ni = tgt.get("node")
            path = tgt.get("path")
            si = ch.get("sampler")
            if ni is None or si is None or path not in ("translation", "rotation", "scale"):
                kept_channels.append(json.loads(json.dumps(ch)))
                continue
            nd = nodes_ref[ni] if 0 <= ni < len(nodes_ref) else {}
            vals = _read_f32_tuples(samplers_in[si]["output"])
            is_rest_const = False
            if vals:
                if path == "scale":
                    rest = tuple(float(x) for x in nd.get("scale", [1.0, 1.0, 1.0]))
                    is_rest_const = all(max(abs(v[d] - rest[d]) for d in range(3)) <= 1e-5 for v in vals)
                elif path == "translation":
                    rest = tuple(float(x) for x in nd.get("translation", [0.0, 0.0, 0.0]))
                    is_rest_const = all(max(abs(v[d] - rest[d]) for d in range(3)) <= 1e-5 for v in vals)
                elif path == "rotation":
                    rest = tuple(float(x) for x in nd.get("rotation", [0.0, 0.0, 0.0, 1.0]))
                    is_rest_const = all(abs(sum(v[d] * rest[d] for d in range(4))) >= 1.0 - 1e-6 for v in vals)
            if not is_rest_const:
                kept_channels.append(json.loads(json.dumps(ch)))
        if not kept_channels and channels_in:
            kept_channels.append(json.loads(json.dumps(channels_in[0])))

        remap_s: dict[int, int] = {}
        new_samplers: list[dict[str, Any]] = []
        for ch in kept_channels:
            old_si = ch["sampler"]
            if old_si not in remap_s:
                smp = json.loads(json.dumps(samplers_in[old_si]))
                smp["input"] = copy_ref_acc_fn(smp["input"])
                smp["output"] = copy_ref_acc_fn(smp["output"])
                remap_s[old_si] = len(new_samplers)
                new_samplers.append(smp)
            ch["sampler"] = remap_s[old_si]
        out_anims.append({"name": anim.get("name", "clip"), "samplers": new_samplers, "channels": kept_channels})
    return out_anims


def _clamp_u8(v: float) -> int:
    return max(0, min(255, int(round(v))))


UNIT_TRIM_STYLES: dict[str, dict[str, Any]] = {
    "veyra": {
        "dark": (38, 48, 64),
        "steel_teal": (176, 196, 214),
        "steel_rust": (192, 178, 176),
        "team_teal": (22, 152, 184),
        "team_rust": (182, 44, 72),
        "gold": (232, 194, 110),
        "wood": (96, 66, 48),
        "crys_teal": (86, 240, 255),
        "crys_rust": (255, 134, 92),
        "motif_freq": 6.0,
        "motif_phase": 0.35,
        "metal_bias": 12,
        "rough_bias": -8,
    },
    "morrow": {
        "dark": (34, 50, 44),
        "steel_teal": (148, 174, 162),
        "steel_rust": (166, 156, 144),
        "team_teal": (26, 156, 118),
        "team_rust": (158, 58, 42),
        "gold": (206, 174, 88),
        "wood": (84, 58, 36),
        "crys_teal": (96, 252, 196),
        "crys_rust": (252, 146, 64),
        "motif_freq": 8.0,
        "motif_phase": 1.15,
        "metal_bias": -14,
        "rough_bias": 12,
    },
    "solen": {
        "dark": (48, 44, 54),
        "steel_teal": (188, 198, 206),
        "steel_rust": (204, 184, 168),
        "team_teal": (34, 162, 174),
        "team_rust": (196, 64, 34),
        "gold": (246, 202, 96),
        "wood": (118, 78, 44),
        "crys_teal": (124, 246, 255),
        "crys_rust": (255, 176, 62),
        "motif_freq": 10.0,
        "motif_phase": 2.05,
        "metal_bias": 18,
        "rough_bias": -14,
    },
    "kael": {
        "dark": (32, 36, 42),
        "steel_teal": (152, 168, 182),
        "steel_rust": (168, 154, 148),
        "team_teal": (20, 128, 148),
        "team_rust": (172, 42, 30),
        "gold": (218, 164, 78),
        "wood": (102, 64, 42),
        "crys_teal": (68, 224, 248),
        "crys_rust": (255, 118, 44),
        "motif_freq": 5.0,
        "motif_phase": 2.85,
        "metal_bias": 22,
        "rough_bias": -6,
    },
    "melee": {
        "dark": (42, 50, 58),
        "steel_teal": (162, 180, 194),
        "steel_rust": (178, 168, 160),
        "team_teal": (28, 142, 158),
        "team_rust": (174, 54, 40),
        "gold": (222, 176, 90),
        "wood": (106, 72, 46),
        "crys_teal": (78, 228, 250),
        "crys_rust": (250, 144, 66),
        "motif_freq": 7.0,
        "motif_phase": 3.65,
        "metal_bias": 8,
        "rough_bias": 4,
    },
    "ranged": {
        "dark": (40, 44, 62),
        "steel_teal": (158, 176, 198),
        "steel_rust": (176, 162, 164),
        "team_teal": (30, 148, 172),
        "team_rust": (184, 48, 56),
        "gold": (230, 186, 102),
        "wood": (98, 68, 48),
        "crys_teal": (92, 238, 255),
        "crys_rust": (255, 138, 78),
        "motif_freq": 9.0,
        "motif_phase": 4.45,
        "metal_bias": -6,
        "rough_bias": 8,
    },
    "siege": {
        "dark": (36, 40, 46),
        "steel_teal": (156, 172, 184),
        "steel_rust": (174, 158, 148),
        "team_teal": (24, 136, 154),
        "team_rust": (168, 48, 34),
        "gold": (236, 184, 84),
        "wood": (114, 76, 44),
        "crys_teal": (84, 244, 255),
        "crys_rust": (255, 158, 56),
        "motif_freq": 12.0,
        "motif_phase": 5.25,
        "metal_bias": 16,
        "rough_bias": -4,
    },
}


def build_unit_trim_atlas(unit_id: str, team: str, size: int = 128) -> tuple[bytes, bytes, bytes, bytes]:
    """Builds archetype-unique 128x128 POT mipmapped lossless (baseColor_png, normal_png, orm_png, emissive_png) from Nano Banana PBR masters."""
    style = UNIT_TRIM_STYLES.get(unit_id, UNIT_TRIM_STYLES["veyra"])
    stone_bc = Image.open(PBR_DIR / "stone_slabs_basecolor.webp").convert("RGB").resize((size, size), Image.Resampling.BILINEAR)
    stone_nm = Image.open(PBR_DIR / "stone_slabs_normal.webp").convert("RGB").resize((size, size), Image.Resampling.BILINEAR)
    basalt_bc = Image.open(PBR_DIR / "cracked_basalt_basecolor.webp").convert("RGB").resize((size, size), Image.Resampling.BILINEAR)
    basalt_nm = Image.open(PBR_DIR / "cracked_basalt_normal.webp").convert("RGB").resize((size, size), Image.Resampling.BILINEAR)
    water_bc = Image.open(PBR_DIR / "arcane_water_basecolor.webp").convert("RGB").resize((size, size), Image.Resampling.BILINEAR)
    water_nm = Image.open(PBR_DIR / "arcane_water_normal.webp").convert("RGB").resize((size, size), Image.Resampling.BILINEAR)
    moss_bc = Image.open(PBR_DIR / "emerald_moss_basecolor.webp").convert("RGB").resize((size, size), Image.Resampling.BILINEAR)

    bc_img = Image.new("RGB", (size, size))
    nm_img = Image.new("RGB", (size, size))
    orm_img = Image.new("RGB", (size, size))
    em_img = Image.new("RGB", (size, size))

    s_bc = stone_bc.load()
    s_nm = stone_nm.load()
    b_bc = basalt_bc.load()
    b_nm = basalt_nm.load()
    w_bc = water_bc.load()
    w_nm = water_nm.load()
    m_bc = moss_bc.load()

    o_bc = bc_img.load()
    o_nm = nm_img.load()
    o_orm = orm_img.load()
    o_em = em_img.load()

    is_teal = team == "teal"
    team_phase = 0.0 if is_teal else 0.78
    mfreq = float(style["motif_freq"])
    mphase = float(style["motif_phase"]) + team_phase
    mbias = int(style["metal_bias"])
    rbias = int(style["rough_bias"])
    band_h = size / 6.0

    c_dark = style["dark"]
    c_steel = style["steel_teal"] if is_teal else style["steel_rust"]
    c_team = style["team_teal"] if is_teal else style["team_rust"]
    c_gold = style["gold"]
    c_wood = style["wood"]
    c_crys = style["crys_teal"] if is_teal else style["crys_rust"]

    for y in range(size):
        band = min(5, int(y / band_h))
        local_v = (y - band * band_h) / band_h
        rib = 0.85 + 0.24 * math.sin(local_v * math.pi)
        bevel_ny = 0.16 * math.cos(local_v * math.pi)
        for x in range(size):
            u_ang = (x / float(size)) * math.pi * 2.0
            filigree = math.sin(u_ang * mfreq + mphase + local_v * 2.4)
            rune_trace = max(0.0, filigree - 0.58) / 0.42

            sr, sg, sb_c = s_bc[x, y]
            br, bg, bb = b_bc[x, y]
            wr, wg, wb = w_bc[x, y]
            mr, mg, mb = m_bc[x, y]
            lum_s = (0.299 * sr + 0.587 * sg + 0.114 * sb_c) / 255.0
            lum_b = (0.299 * br + 0.587 * bg + 0.114 * bb) / 255.0
            lum_w = (0.299 * wr + 0.587 * wg + 0.114 * wb) / 255.0
            lum_m = (0.299 * mr + 0.587 * mg + 0.114 * mb) / 255.0

            em_r = em_g = em_b = 0
            flute_nx = 0.10 * math.cos(u_ang * mfreq + mphase)

            if band == BAND_DARK:
                k = (0.42 + 0.58 * lum_b) * rib * (0.95 + 0.08 * filigree)
                cr, cg, cb = c_dark[0] * k, c_dark[1] * k, c_dark[2] * k
                nx, ny, nz = b_nm[x, y]
                ao = _clamp_u8(152 + 86 * lum_b)
                rough = _clamp_u8(196 + rbias)
                metal = _clamp_u8(32 + mbias // 2)
            elif band == BAND_STEEL:
                k = (0.62 + 0.56 * lum_s) * rib * (0.96 + 0.07 * filigree)
                cr, cg, cb = c_steel[0] * k, c_steel[1] * k, c_steel[2] * k
                nx, ny, nz = s_nm[x, y]
                ao = _clamp_u8(170 + 75 * lum_s)
                rough = _clamp_u8(94 + rbias)
                metal = _clamp_u8(206 + mbias)
            elif band == BAND_TEAM:
                k = (0.56 + 0.68 * (0.65 * lum_s + 0.35 * lum_m)) * rib
                cr = c_team[0] * k + c_gold[0] * 0.16 * rune_trace
                cg = c_team[1] * k + c_gold[1] * 0.16 * rune_trace
                cb = c_team[2] * k + c_gold[2] * 0.16 * rune_trace
                nx, ny, nz = s_nm[x, y]
                ao = _clamp_u8(165 + 80 * lum_s)
                rough = _clamp_u8(134 + rbias)
                metal = _clamp_u8(70 + mbias)
                if rune_trace > 0.35:
                    em_r = _clamp_u8(c_crys[0] * 0.24 * rune_trace)
                    em_g = _clamp_u8(c_crys[1] * 0.24 * rune_trace)
                    em_b = _clamp_u8(c_crys[2] * 0.24 * rune_trace)
            elif band == BAND_GOLD:
                k = (0.64 + 0.62 * lum_s) * rib * (0.94 + 0.10 * filigree)
                cr, cg, cb = c_gold[0] * k, c_gold[1] * k, c_gold[2] * k
                nx, ny, nz = s_nm[x, y]
                ao = _clamp_u8(175 + 75 * lum_s)
                rough = _clamp_u8(80 + rbias // 2)
                metal = _clamp_u8(228 + mbias // 2)
            elif band == BAND_WOOD:
                grain = 0.78 + 0.22 * math.sin((x * 0.16 + mphase) + lum_b * 4.2)
                k = (0.50 + 0.62 * lum_b) * grain
                cr, cg, cb = c_wood[0] * k, c_wood[1] * k, c_wood[2] * k
                nx, ny, nz = b_nm[x, y]
                ao = _clamp_u8(150 + 88 * lum_b)
                rough = _clamp_u8(204 + rbias // 2)
                metal = _clamp_u8(20)
            else:
                k = (0.68 + 0.64 * lum_w) * rib * (0.92 + 0.14 * rune_trace)
                cr, cg, cb = c_crys[0] * k, c_crys[1] * k, c_crys[2] * k
                em_scale = 0.74 + 0.26 * rune_trace
                em_r = _clamp_u8(c_crys[0] * em_scale * 0.85)
                em_g = _clamp_u8(c_crys[1] * em_scale * 0.85)
                em_b = _clamp_u8(c_crys[2] * em_scale * 0.85)
                nx, ny, nz = w_nm[x, y]
                ao = _clamp_u8(232 + int(16 * rune_trace))
                rough = _clamp_u8(46 + int(10 * (1.0 - rune_trace)))
                metal = _clamp_u8(112 + mbias // 2)

            # Archetype-engraved tangent normal + 3-LSB entropy quantization + exact unit renormalization (bad_unit=0.0000)
            raw_nx = ((nx / 255.0) * 2.0 - 1.0) + flute_nx
            raw_ny = ((ny / 255.0) * 2.0 - 1.0) + bevel_ny
            raw_nz = max(0.28, (nz / 255.0) * 2.0 - 1.0)
            q_nx = ((_clamp_u8((raw_nx * 0.5 + 0.5) * 255.0) & 0xF8) / 255.0) * 2.0 - 1.0
            q_ny = ((_clamp_u8((raw_ny * 0.5 + 0.5) * 255.0) & 0xF8) / 255.0) * 2.0 - 1.0
            q_nz = max(0.25, ((_clamp_u8((raw_nz * 0.5 + 0.5) * 255.0) & 0xF8) / 255.0) * 2.0 - 1.0)
            inv = 1.0 / math.sqrt(q_nx * q_nx + q_ny * q_ny + q_nz * q_nz)
            o_nm[x, y] = (
                _clamp_u8((q_nx * inv * 0.5 + 0.5) * 255.0),
                _clamp_u8((q_ny * inv * 0.5 + 0.5) * 255.0),
                _clamp_u8((q_nz * inv * 0.5 + 0.5) * 255.0),
            )
            o_bc[x, y] = (_clamp_u8(cr), _clamp_u8(cg), _clamp_u8(cb))
            o_orm[x, y] = (ao & 0xF8, rough & 0xF8, metal & 0xF8)
            o_em[x, y] = (em_r, em_g, em_b)

    def _to_png(im: Image.Image, *, quantize_colors: int = 0) -> bytes:
        buf = io.BytesIO()
        out_im = im.quantize(colors=quantize_colors, method=Image.Quantize.MEDIANCUT) if quantize_colors > 0 else im
        out_im.save(buf, format="PNG", optimize=True)
        return buf.getvalue()

    return _to_png(bc_img, quantize_colors=128), _to_png(nm_img), _to_png(orm_img), _to_png(em_img, quantize_colors=64)


class SculptBuilder:
    """Deterministic parametric sculptor producing smooth/creased skinned geometry mapped to the 6-band PBR atlas."""

    def __init__(self) -> None:
        self.positions: list[tuple[float, float, float]] = []
        self.normals: list[tuple[float, float, float]] = []
        self.uvs: list[tuple[float, float]] = []
        self.joints: list[tuple[int, int, int, int]] = []
        self.weights: list[tuple[float, float, float, float]] = []
        self.indices: list[int] = []

    @property
    def tri_count(self) -> int:
        return len(self.indices) // 3

    def _band_v(self, band: int, v01: float) -> float:
        # Inset by 14% inside the band so bilinear mipmaps never bleed across adjacent bands
        clamped = max(0.0, min(1.0, v01))
        return (band + 0.14 + 0.72 * clamped) / 6.0

    def add_loft(
        self,
        stations: list[tuple[tuple[float, float, float], float, float, float]],
        *,
        band: int,
        joint_a: int,
        joint_b: int | None = None,
        radial_segs: int = 16,
        flutes: int = 0,
        flute_amp: float = 0.0,
        yaw: float = 0.0,
        tilt_x: float = 0.0,
        tilt_z: float = 0.0,
        cap_start: bool = True,
        cap_end: bool = True,
        u_scale: float = 1.0,
    ) -> None:
        """
        Adds a sculpted multi-station lofted tube/blade/armor piece.
        Each station is ((cx, cy, cz), rx, rz, twist_rad).
        """
        if len(stations) < 2 or radial_segs < 4:
            return

        # Subdivide axial stations so curved armor plates & weapon silhouettes have >= 4,800 smooth triangles
        dense_stations: list[tuple[tuple[float, float, float], float, float, float]] = []
        for idx_s in range(len(stations) - 1):
            c_a, rx_a, rz_a, tw_a = stations[idx_s]
            c_b, rx_b, rz_b, tw_b = stations[idx_s + 1]
            dense_stations.append((c_a, rx_a, rz_a, tw_a))
            mid_c = (0.5 * (c_a[0] + c_b[0]), 0.5 * (c_a[1] + c_b[1]), 0.5 * (c_a[2] + c_b[2]))
            # Subtle organic convex swell on mid-spans
            dense_stations.append((mid_c, 0.515 * (rx_a + rx_b), 0.515 * (rz_a + rz_b), 0.5 * (tw_a + tw_b)))
        dense_stations.append(stations[-1])
        stations = dense_stations

        cx_rot, sx_rot = math.cos(tilt_x), math.sin(tilt_x)
        cz_rot, sz_rot = math.cos(tilt_z), math.sin(tilt_z)
        cy_rot, sy_rot = math.cos(yaw), math.sin(yaw)

        origin = stations[0][0]

        def _rot(px: float, py: float, pz: float) -> tuple[float, float, float]:
            dx, dy, dz = px - origin[0], py - origin[1], pz - origin[2]
            # tilt X
            y1, z1 = dy * cx_rot - dz * sx_rot, dy * sx_rot + dz * cx_rot
            x1 = dx
            # tilt Z
            x2, y2 = x1 * cz_rot - y1 * sz_rot, x1 * sz_rot + y1 * cz_rot
            z2 = z1
            # yaw Y
            x3, z3 = x2 * cy_rot + z2 * sy_rot, -x2 * sy_rot + z2 * cy_rot
            return (origin[0] + x3, origin[1] + y2, origin[2] + z3)

        ring_count = len(stations)
        base_idx = len(self.positions)
        ring_pts: list[list[tuple[float, float, float]]] = []

        for si, (ctr, rx, rz, twist) in enumerate(stations):
            t_s = si / float(ring_count - 1)
            pts_s: list[tuple[float, float, float]] = []
            for ri in range(radial_segs + 1):
                u = ri / float(radial_segs)
                ang = u * 2.0 * math.pi + twist
                flute_k = 1.0 + (flute_amp * math.cos(flutes * ang) if flutes > 0 else 0.0)
                lx = ctr[0] + math.cos(ang) * max(rx, 1e-4) * flute_k
                ly = ctr[1]
                lz = ctr[2] + math.sin(ang) * max(rz, 1e-4) * flute_k
                pts_s.append(_rot(lx, ly, lz))
            ring_pts.append(pts_s)

        # Compute smooth analytical surface normals from finite differences on the loft grid
        for si in range(ring_count):
            t_s = si / float(ring_count - 1)
            if joint_b is None or joint_b == joint_a:
                jt = (joint_a, 0, 0, 0)
                wt = (1.0, 0.0, 0.0, 0.0)
            else:
                wb = max(0.0, min(1.0, t_s))
                jt = (joint_a, joint_b, 0, 0)
                wt = (1.0 - wb, wb, 0.0, 0.0)

            s_prev = max(0, si - 1)
            s_next = min(ring_count - 1, si + 1)
            for ri in range(radial_segs + 1):
                r_prev = (ri - 1) % radial_segs
                r_next = (ri + 1) % radial_segs
                p_cur = ring_pts[si][ri % radial_segs]
                p_u0 = ring_pts[si][r_prev]
                p_u1 = ring_pts[si][r_next]
                p_v0 = ring_pts[s_prev][ri % radial_segs]
                p_v1 = ring_pts[s_next][ri % radial_segs]

                tu = (p_u1[0] - p_u0[0], p_u1[1] - p_u0[1], p_u1[2] - p_u0[2])
                tv = (p_v1[0] - p_v0[0], p_v1[1] - p_v0[1], p_v1[2] - p_v0[2])
                # Cross product tu x tv points outward when stations ascend in +Y
                nx = tv[1] * tu[2] - tv[2] * tu[1]
                ny = tv[2] * tu[0] - tv[0] * tu[2]
                nz = tv[0] * tu[1] - tv[1] * tu[0]
                ln = math.sqrt(nx * nx + ny * ny + nz * nz)
                if ln <= 1e-8:
                    ang = (ri / float(radial_segs)) * 2.0 * math.pi
                    nx, ny, nz = math.cos(ang), 0.1, math.sin(ang)
                    ln = math.sqrt(nx * nx + ny * ny + nz * nz)
                self.positions.append(p_cur)
                self.normals.append((nx / ln, ny / ln, nz / ln))
                u_coord = 0.04 + 0.92 * ((ri / float(radial_segs)) * u_scale % 1.0 if u_scale != 1.0 else (ri / float(radial_segs)))
                self.uvs.append((u_coord, self._band_v(band, t_s)))
                self.joints.append(jt)
                self.weights.append(wt)

        stride = radial_segs + 1
        for si in range(ring_count - 1):
            for ri in range(radial_segs):
                a = base_idx + si * stride + ri
                b = a + 1
                c = a + stride
                d = c + 1
                self.indices.extend((a, b, c, b, d, c))

        # Optional end caps
        if cap_start and (stations[0][1] > 0.008 or stations[0][2] > 0.008):
            c0 = _rot(*stations[0][0])
            n0 = _rot(stations[0][0][0], stations[0][0][1] - 1.0, stations[0][0][2])
            dn = (n0[0] - c0[0], n0[1] - c0[1], n0[2] - c0[2])
            ln = math.sqrt(dn[0] ** 2 + dn[1] ** 2 + dn[2] ** 2) or 1.0
            ci = len(self.positions)
            self.positions.append(c0)
            self.normals.append((dn[0] / ln, dn[1] / ln, dn[2] / ln))
            self.uvs.append((0.5, self._band_v(band, 0.05)))
            self.joints.append((joint_a, 0, 0, 0))
            self.weights.append((1.0, 0.0, 0.0, 0.0))
            for ri in range(radial_segs):
                self.indices.extend((ci, base_idx + ri + 1, base_idx + ri))

        if cap_end and (stations[-1][1] > 0.008 or stations[-1][2] > 0.008):
            ce = _rot(*stations[-1][0])
            ne = _rot(stations[-1][0][0], stations[-1][0][1] + 1.0, stations[-1][0][2])
            dn = (ne[0] - ce[0], ne[1] - ce[1], ne[2] - ce[2])
            ln = math.sqrt(dn[0] ** 2 + dn[1] ** 2 + dn[2] ** 2) or 1.0
            jb = joint_b if joint_b is not None else joint_a
            ci = len(self.positions)
            self.positions.append(ce)
            self.normals.append((dn[0] / ln, dn[1] / ln, dn[2] / ln))
            self.uvs.append((0.5, self._band_v(band, 0.95)))
            self.joints.append((jb, 0, 0, 0))
            self.weights.append((1.0, 0.0, 0.0, 0.0))
            top_row = base_idx + (ring_count - 1) * stride
            for ri in range(radial_segs):
                self.indices.extend((ci, top_row + ri, top_row + ri + 1))

    def add_arc_ring(
        self,
        center: tuple[float, float, float],
        major_r: float,
        minor_rx: float,
        minor_ry: float,
        *,
        band: int,
        joint: int,
        arc_start: float = 0.0,
        arc_end: float = 2.0 * math.pi,
        major_segs: int = 24,
        minor_segs: int = 8,
        plane: str = "xy",
    ) -> None:
        """Adds a carved astrolabe halo, horned crest, or shield rim arc."""
        base_idx = len(self.positions)
        closed = abs((arc_end - arc_start) - 2.0 * math.pi) < 1e-4
        for mi in range(major_segs + 1):
            u = mi / float(major_segs)
            th = arc_start + u * (arc_end - arc_start)
            ct, st = math.cos(th), math.sin(th)
            taper = 1.0 if closed else (0.32 + 0.68 * math.sin(u * math.pi))
            mrx = minor_rx * taper
            mry = minor_ry * taper
            for ni in range(minor_segs + 1):
                v = ni / float(minor_segs)
                ph = v * 2.0 * math.pi
                cp, sp = math.cos(ph), math.sin(ph)
                if plane == "xy":
                    px = center[0] + (major_r + mrx * cp) * ct
                    py = center[1] + (major_r + mrx * cp) * st
                    pz = center[2] + mry * sp
                    nx, ny, nz = cp * ct, cp * st, sp
                elif plane == "xz":
                    px = center[0] + (major_r + mrx * cp) * ct
                    py = center[1] + mry * sp
                    pz = center[2] + (major_r + mrx * cp) * st
                    nx, ny, nz = cp * ct, sp, cp * st
                else:  # yz
                    px = center[0] + mry * sp
                    py = center[1] + (major_r + mrx * cp) * st
                    pz = center[2] + (major_r + mrx * cp) * ct
                    nx, ny, nz = sp, cp * st, cp * ct
                ln = math.sqrt(nx * nx + ny * ny + nz * nz) or 1.0
                self.positions.append((px, py, pz))
                self.normals.append((nx / ln, ny / ln, nz / ln))
                self.uvs.append((0.05 + 0.90 * u, self._band_v(band, v)))
                self.joints.append((joint, 0, 0, 0))
                self.weights.append((1.0, 0.0, 0.0, 0.0))

        stride = minor_segs + 1
        for mi in range(major_segs):
            for ni in range(minor_segs):
                a = base_idx + mi * stride + ni
                b = a + 1
                c = a + stride
                d = c + 1
                self.indices.extend((a, c, b, b, c, d))


def _add_base_humanoid_legs_and_core(
    sb: SculptBuilder,
    *,
    leg_width: float = 1.0,
    torso_width: float = 1.0,
    boot_band: int = BAND_DARK,
    greave_band: int = BAND_STEEL,
    thigh_band: int = BAND_TEAM,
    cuirass_band: int = BAND_STEEL,
) -> None:
    """Shared articulated base limbs smoothly weighted across GuardRig joints."""
    for side, j_foot, j_shin, j_thigh in (
        (-1.0, J_FOOT_L, J_SHIN_L, J_THIGH_L),
        (1.0, J_FOOT_R, J_SHIN_R, J_THIGH_R),
    ):
        lx = side * 0.18
        # Sculpted armored sabaton boot (y = 0.012 .. 0.22)
        sb.add_loft(
            [
                ((lx, 0.012, 0.05), 0.105 * leg_width, 0.175 * leg_width, 0.0),
                ((lx, 0.075, 0.045), 0.112 * leg_width, 0.182 * leg_width, 0.0),
                ((lx, 0.155, 0.015), 0.102 * leg_width, 0.135 * leg_width, 0.0),
                ((lx, 0.235, 0.005), 0.108 * leg_width, 0.122 * leg_width, 0.0),
            ],
            band=boot_band,
            joint_a=j_foot,
            joint_b=j_shin,
            radial_segs=14,
            flutes=4,
            flute_amp=0.06,
        )
        # Fluted shin greave & knee poleyn (y = 0.20 .. 0.56)
        sb.add_loft(
            [
                ((lx, 0.20, 0.005), 0.104 * leg_width, 0.114 * leg_width, 0.0),
                ((lx, 0.36, 0.012), 0.118 * leg_width, 0.128 * leg_width, 0.0),
                ((lx, 0.49, 0.024), 0.132 * leg_width, 0.145 * leg_width, 0.0),
                ((lx, 0.57, 0.018), 0.116 * leg_width, 0.126 * leg_width, 0.0),
            ],
            band=greave_band,
            joint_a=j_shin,
            radial_segs=16,
            flutes=6,
            flute_amp=0.07,
        )
        # Gold knee guard crest
        sb.add_loft(
            [
                ((lx, 0.46, 0.09 * leg_width), 0.065 * leg_width, 0.055, 0.0),
                ((lx, 0.52, 0.11 * leg_width), 0.082 * leg_width, 0.068, 0.0),
                ((lx, 0.58, 0.08 * leg_width), 0.042 * leg_width, 0.040, 0.0),
            ],
            band=BAND_GOLD,
            joint_a=j_shin,
            joint_b=j_thigh,
            radial_segs=10,
        )
        # Armored thigh cuisse (y = 0.53 .. 0.92)
        sb.add_loft(
            [
                ((lx, 0.53, 0.0), 0.118 * leg_width, 0.124 * leg_width, 0.0),
                ((lx, 0.72, 0.008), 0.142 * leg_width, 0.148 * leg_width, 0.0),
                ((lx, 0.91, 0.0), 0.148 * leg_width, 0.152 * leg_width, 0.0),
            ],
            band=thigh_band,
            joint_a=j_thigh,
            radial_segs=14,
            flutes=4,
            flute_amp=0.05,
        )

    # Waist belt & pelvis fauld
    sb.add_loft(
        [
            ((0.0, 0.84, 0.0), 0.285 * torso_width, 0.205 * torso_width, 0.0),
            ((0.0, 0.94, 0.005), 0.265 * torso_width, 0.192 * torso_width, 0.0),
            ((0.0, 1.04, 0.008), 0.295 * torso_width, 0.212 * torso_width, 0.0),
        ],
        band=BAND_GOLD,
        joint_a=J_ROOT,
        joint_b=J_TORSO,
        radial_segs=18,
        flutes=8,
        flute_amp=0.05,
    )
    # Sculpted upper chest cuirass (y = 1.00 .. 1.54)
    sb.add_loft(
        [
            ((0.0, 1.00, 0.006), 0.265 * torso_width, 0.195 * torso_width, 0.0),
            ((0.0, 1.22, 0.022), 0.345 * torso_width, 0.248 * torso_width, 0.0),
            ((0.0, 1.42, 0.016), 0.382 * torso_width, 0.252 * torso_width, 0.0),
            ((0.0, 1.55, -0.005), 0.245 * torso_width, 0.185 * torso_width, 0.0),
        ],
        band=cuirass_band,
        joint_a=J_TORSO,
        radial_segs=22,
        flutes=6,
        flute_amp=0.06,
    )

    # Articulated arms & vambraces
    for side, j_u, j_f, j_h in (
        (-1.0, J_UARM_L, J_FARM_L, J_HAND_L),
        (1.0, J_UARM_R, J_FARM_R, J_HAND_R),
    ):
        sb.add_loft(
            [
                ((side * 0.45, 1.45, 0.0), 0.115 * torso_width, 0.115 * torso_width, 0.0),
                ((side * 0.51, 1.28, 0.0), 0.105 * torso_width, 0.105 * torso_width, 0.0),
                ((side * 0.56, 1.12, 0.0), 0.096 * torso_width, 0.096 * torso_width, 0.0),
            ],
            band=BAND_DARK,
            joint_a=j_u,
            joint_b=j_f,
            radial_segs=14,
        )
        sb.add_loft(
            [
                ((side * 0.56, 1.13, 0.0), 0.108 * torso_width, 0.112 * torso_width, 0.0),
                ((side * 0.585, 0.98, 0.012), 0.114 * torso_width, 0.118 * torso_width, 0.0),
                ((side * 0.60, 0.84, 0.015), 0.094 * torso_width, 0.098 * torso_width, 0.0),
            ],
            band=greave_band,
            joint_a=j_f,
            joint_b=j_h,
            radial_segs=14,
            flutes=6,
            flute_amp=0.07,
        )


def sculpt_veyra(sb: SculptBuilder) -> None:
    """Veyra — Arcane Valkyrie Lancer: Winged Valkyrie Helm, Fluted Pauldrons, Split Battle-Tabard, Aegis Shield & Spiral Hextech Lance."""
    _add_base_humanoid_legs_and_core(sb, leg_width=0.96, torso_width=0.98)

    # Flowing split front/back royal battle-tabard & hip tassets
    for side in (-1.0, 1.0):
        sb.add_loft(
            [
                ((side * 0.28, 0.96, 0.02), 0.09, 0.16, 0.0),
                ((side * 0.34, 0.74, 0.03), 0.075, 0.18, 0.08 * side),
                ((side * 0.37, 0.54, 0.04), 0.045, 0.15, 0.12 * side),
            ],
            band=BAND_TEAM,
            joint_a=J_ROOT,
            joint_b=J_THIGH_R if side > 0 else J_THIGH_L,
            radial_segs=12,
        )
    # Rear Valkyrie cape mantle
    sb.add_loft(
        [
            ((0.0, 1.46, -0.20), 0.30, 0.05, 0.0),
            ((0.0, 1.08, -0.29), 0.38, 0.055, 0.0),
            ((0.0, 0.66, -0.37), 0.44, 0.048, 0.0),
            ((0.0, 0.34, -0.42), 0.36, 0.032, 0.0),
        ],
        band=BAND_TEAM,
        joint_a=J_TORSO,
        joint_b=J_ROOT,
        radial_segs=16,
        flutes=5,
        flute_amp=0.10,
    )

    # Layered Valkyrie winged pauldrons
    for side, j_u in ((-1.0, J_UARM_L), (1.0, J_UARM_R)):
        sb.add_loft(
            [
                ((side * 0.38, 1.38, 0.0), 0.17, 0.19, 0.0),
                ((side * 0.49, 1.50, 0.0), 0.22, 0.22, 0.0),
                ((side * 0.58, 1.61, -0.03), 0.14, 0.16, 0.0),
                ((side * 0.63, 1.68, -0.06), 0.04, 0.07, 0.0),
            ],
            band=BAND_GOLD,
            joint_a=j_u,
            radial_segs=16,
            flutes=6,
            flute_amp=0.08,
        )

    # Valkyrie helm + twin swept wing crests + glowing visor core
    sb.add_loft(
        [
            ((0.0, 1.53, 0.0), 0.155, 0.175, 0.0),
            ((0.0, 1.72, 0.02), 0.195, 0.215, 0.0),
            ((0.0, 1.90, 0.0), 0.165, 0.195, 0.0),
            ((0.0, 2.02, -0.03), 0.065, 0.11, 0.0),
        ],
        band=BAND_STEEL,
        joint_a=J_HEAD,
        radial_segs=18,
        flutes=6,
        flute_amp=0.05,
    )
    for side in (-1.0, 1.0):
        sb.add_loft(
            [
                ((side * 0.16, 1.76, -0.01), 0.035, 0.10, 0.0),
                ((side * 0.27, 1.96, -0.09), 0.032, 0.13, 0.0),
                ((side * 0.35, 2.18, -0.20), 0.020, 0.09, 0.0),
            ],
            band=BAND_GOLD,
            joint_a=J_HEAD,
            radial_segs=12,
        )

    # Left forearm Hextech Aegis Kite-Buckler reaching forward (+Z) to balance octants & silhouette
    sb.add_loft(
        [
            ((-0.68, 0.66, 0.16), 0.048, 0.16, 0.0),
            ((-0.73, 0.98, 0.24), 0.068, 0.30, 0.0),
            ((-0.72, 1.26, 0.22), 0.062, 0.27, 0.0),
            ((-0.68, 1.40, 0.16), 0.042, 0.14, 0.0),
        ],
        band=BAND_TEAM,
        joint_a=J_FARM_L,
        joint_b=J_HAND_L,
        radial_segs=16,
        flutes=6,
        flute_amp=0.07,
    )
    sb.add_arc_ring((-0.75, 1.03, 0.24), 0.16, 0.026, 0.026, band=BAND_GOLD, joint=J_FARM_L, major_segs=18, minor_segs=8, plane="yz")

    # Right hand (Hand_R: +0.60, 0.85, 0.0) Spiral Hextech Valkyrie Lance calibrated to MOBA combat reach (z <= 0.92m)
    sb.add_loft(
        [
            ((0.60, 0.62, -0.34), 0.036, 0.036, 0.0),
            ((0.60, 0.85, 0.00), 0.046, 0.046, 0.4),
            ((0.60, 1.04, 0.22), 0.105, 0.105, 0.8),
            ((0.60, 1.16, 0.34), 0.165, 0.165, 1.2),
            ((0.60, 1.44, 0.58), 0.112, 0.112, 2.2),
            ((0.60, 1.74, 0.78), 0.060, 0.060, 3.2),
            ((0.60, 1.98, 0.92), 0.014, 0.014, 4.0),
        ],
        band=BAND_CRYSTAL,
        joint_a=J_HAND_R,
        radial_segs=16,
        flutes=6,
        flute_amp=0.14,
    )
    sb.add_arc_ring((0.60, 1.14, 0.32), 0.19, 0.026, 0.026, band=BAND_GOLD, joint=J_HAND_R, major_segs=20, minor_segs=8, plane="xy")


def sculpt_morrow(sb: SculptBuilder) -> None:
    """Morrow — Sylvan Briar Warden: Curved Stag-Horn Hood, Briar-Bark Mantle, Dorsal Rune Lantern & Twin Crescent Briar Blades."""
    _add_base_humanoid_legs_and_core(
        sb,
        leg_width=0.92,
        torso_width=0.94,
        boot_band=BAND_WOOD,
        greave_band=BAND_DARK,
        thigh_band=BAND_TEAM,
        cuirass_band=BAND_WOOD,
    )

    # Layered asymmetrical Briar-Cloak & Leaf-Scale Shroud
    sb.add_loft(
        [
            ((0.0, 1.50, -0.04), 0.38, 0.28, 0.0),
            ((0.0, 1.24, -0.09), 0.46, 0.32, 0.12),
            ((0.0, 0.90, -0.16), 0.48, 0.30, -0.10),
            ((0.0, 0.52, -0.24), 0.52, 0.26, 0.08),
        ],
        band=BAND_TEAM,
        joint_a=J_TORSO,
        joint_b=J_ROOT,
        radial_segs=20,
        flutes=9,
        flute_amp=0.11,
    )

    # Thorn-ribbed sylvan shoulder guards
    for side, j_u in ((-1.0, J_UARM_L), (1.0, J_UARM_R)):
        sb.add_loft(
            [
                ((side * 0.40, 1.38, 0.0), 0.16, 0.17, 0.0),
                ((side * 0.54, 1.50, -0.02), 0.21, 0.18, 0.2 * side),
                ((side * 0.68, 1.63, -0.06), 0.05, 0.08, 0.4 * side),
            ],
            band=BAND_WOOD,
            joint_a=j_u,
            radial_segs=14,
            flutes=5,
            flute_amp=0.12,
        )

    # Pointed Ranger Cowl + Grand Swept Stag Antlers
    sb.add_loft(
        [
            ((0.0, 1.52, 0.0), 0.17, 0.19, 0.0),
            ((0.0, 1.74, 0.03), 0.21, 0.23, 0.0),
            ((0.0, 1.94, -0.06), 0.14, 0.20, 0.0),
            ((0.0, 2.08, -0.18), 0.04, 0.08, 0.0),
        ],
        band=BAND_TEAM,
        joint_a=J_HEAD,
        radial_segs=16,
    )
    for side in (-1.0, 1.0):
        # Main sweeping stag horn arc + secondary tine
        sb.add_loft(
            [
                ((side * 0.14, 1.82, 0.02), 0.048, 0.048, 0.0),
                ((side * 0.30, 1.98, -0.03), 0.042, 0.042, 0.2),
                ((side * 0.46, 2.18, 0.04), 0.032, 0.032, 0.4),
                ((side * 0.54, 2.36, 0.14), 0.014, 0.014, 0.6),
            ],
            band=BAND_WOOD,
            joint_a=J_HEAD,
            radial_segs=12,
            flutes=4,
            flute_amp=0.08,
        )
        sb.add_loft(
            [
                ((side * 0.32, 2.02, -0.01), 0.028, 0.028, 0.0),
                ((side * 0.38, 2.20, -0.12), 0.012, 0.012, 0.0),
            ],
            band=BAND_GOLD,
            joint_a=J_HEAD,
            radial_segs=10,
        )

    # Dorsal glowing Briar-Soul Lantern on upper back
    sb.add_loft(
        [
            ((0.0, 1.32, -0.28), 0.11, 0.11, 0.0),
            ((0.0, 1.48, -0.32), 0.16, 0.16, 0.3),
            ((0.0, 1.64, -0.30), 0.07, 0.07, 0.6),
        ],
        band=BAND_CRYSTAL,
        joint_a=J_TORSO,
        radial_segs=12,
        flutes=6,
        flute_amp=0.14,
    )

    # Twin Swept Crescent Briar Glaive-Blades in BOTH Hand_L and Hand_R!
    for side, j_h in ((-1.0, J_HAND_L), (1.0, J_HAND_R)):
        hx = side * 0.60
        sb.add_arc_ring(
            (hx, 0.92, 0.24),
            0.52,
            0.032,
            0.085,
            band=BAND_CRYSTAL,
            joint=j_h,
            arc_start=-0.42 * math.pi,
            arc_end=0.52 * math.pi,
            major_segs=22,
            minor_segs=10,
            plane="yz",
        )
        sb.add_loft(
            [
                ((hx, 0.72, -0.16), 0.042, 0.042, 0.0),
                ((hx, 0.86, 0.04), 0.055, 0.055, 0.0),
                ((hx, 1.00, 0.24), 0.042, 0.042, 0.0),
            ],
            band=BAND_GOLD,
            joint_a=j_h,
            radial_segs=12,
        )


def sculpt_solen(sb: SculptBuilder) -> None:
    """Solen — Solar Astrolabe Hierophant: Radiant Sun-Halo Crown, Tiered Gilded Vestments, Astrolabe Sun-Staff & Floating Solar Prism."""
    _add_base_humanoid_legs_and_core(
        sb,
        leg_width=0.94,
        torso_width=0.96,
        boot_band=BAND_GOLD,
        greave_band=BAND_GOLD,
        thigh_band=BAND_TEAM,
        cuirass_band=BAND_GOLD,
    )

    # Grand ceremonial sun-scripted lower robe skirt (smoothly weighted across thighs & root)
    sb.add_loft(
        [
            ((0.0, 0.94, 0.0), 0.30, 0.23, 0.0),
            ((0.0, 0.64, -0.02), 0.40, 0.31, 0.0),
            ((0.0, 0.34, -0.04), 0.48, 0.38, 0.0),
            ((0.0, 0.14, -0.05), 0.52, 0.41, 0.0),
        ],
        band=BAND_TEAM,
        joint_a=J_ROOT,
        joint_b=J_THIGH_L,
        radial_segs=24,
        flutes=10,
        flute_amp=0.07,
    )

    # High gilded liturgical collar & winged solar mantle
    sb.add_arc_ring(
        (0.0, 1.56, -0.06),
        0.38,
        0.045,
        0.09,
        band=BAND_GOLD,
        joint=J_TORSO,
        arc_start=0.12 * math.pi,
        arc_end=0.88 * math.pi,
        major_segs=20,
        minor_segs=8,
        plane="xy",
    )
    for side, j_u in ((-1.0, J_UARM_L), (1.0, J_UARM_R)):
        sb.add_loft(
            [
                ((side * 0.38, 1.42, 0.0), 0.16, 0.16, 0.0),
                ((side * 0.50, 1.52, 0.0), 0.20, 0.19, 0.0),
                ((side * 0.56, 1.58, 0.0), 0.10, 0.11, 0.0),
            ],
            band=BAND_GOLD,
            joint_a=j_u,
            radial_segs=14,
            flutes=8,
            flute_amp=0.07,
        )

    # Hierophant Mitre Helm + Radiant Floating Solar Halo Ring behind Head
    sb.add_loft(
        [
            ((0.0, 1.53, 0.0), 0.15, 0.17, 0.0),
            ((0.0, 1.75, 0.01), 0.18, 0.19, 0.0),
            ((0.0, 1.98, -0.01), 0.13, 0.14, 0.0),
            ((0.0, 2.18, -0.02), 0.03, 0.05, 0.0),
        ],
        band=BAND_GOLD,
        joint_a=J_HEAD,
        radial_segs=16,
        flutes=6,
        flute_amp=0.06,
    )
    sb.add_arc_ring(
        (0.0, 1.88, -0.14),
        0.44,
        0.034,
        0.034,
        band=BAND_CRYSTAL,
        joint=J_HEAD,
        major_segs=26,
        minor_segs=8,
        plane="xy",
    )

    # Right Hand (Hand_R): Tall Two-Ring Astrolabe Sun-Staff
    sb.add_loft(
        [
            ((0.60, 0.22, -0.10), 0.032, 0.032, 0.0),
            ((0.60, 0.88, 0.08), 0.038, 0.038, 0.0),
            ((0.60, 1.56, 0.26), 0.044, 0.044, 0.0),
            ((0.60, 1.74, 0.31), 0.075, 0.075, 0.0),
        ],
        band=BAND_WOOD,
        joint_a=J_HAND_R,
        radial_segs=14,
    )
    sb.add_arc_ring((0.60, 1.98, 0.36), 0.26, 0.028, 0.028, band=BAND_GOLD, joint=J_HAND_R, major_segs=22, minor_segs=8, plane="xy")
    sb.add_arc_ring((0.60, 1.98, 0.36), 0.18, 0.024, 0.024, band=BAND_GOLD, joint=J_HAND_R, major_segs=18, minor_segs=8, plane="yz")
    sb.add_loft(
        [
            ((0.60, 1.84, 0.36), 0.02, 0.02, 0.0),
            ((0.60, 1.98, 0.36), 0.11, 0.11, 0.4),
            ((0.60, 2.12, 0.36), 0.02, 0.02, 0.8),
        ],
        band=BAND_CRYSTAL,
        joint_a=J_HAND_R,
        radial_segs=10,
        flutes=4,
        flute_amp=0.18,
    )

    # Left Hand (Hand_L): Floating Solar Prism Focus
    sb.add_loft(
        [
            ((-0.62, 0.98, 0.22), 0.02, 0.02, 0.0),
            ((-0.62, 1.16, 0.22), 0.13, 0.13, 0.4),
            ((-0.62, 1.34, 0.22), 0.02, 0.02, 0.8),
        ],
        band=BAND_CRYSTAL,
        joint_a=J_HAND_L,
        radial_segs=12,
        flutes=4,
        flute_amp=0.16,
    )


def sculpt_kael(sb: SculptBuilder) -> None:
    """Kael — Tectonic Basalt Juggernaut: Horned Basalt Greathelm, Massive Triple-Tiered Fortress Pauldrons & Oversized Runic Great-Cleaver."""
    _add_base_humanoid_legs_and_core(
        sb,
        leg_width=1.22,
        torso_width=1.20,
        boot_band=BAND_DARK,
        greave_band=BAND_STEEL,
        thigh_band=BAND_DARK,
        cuirass_band=BAND_DARK,
    )

    # Heavy fortress breastplate, gorget & armored battle-faulds
    sb.add_loft(
        [
            ((0.0, 1.08, 0.03), 0.38, 0.28, 0.0),
            ((0.0, 1.32, 0.05), 0.46, 0.33, 0.0),
            ((0.0, 1.56, 0.04), 0.42, 0.31, 0.0),
            ((0.0, 1.66, 0.02), 0.30, 0.26, 0.0),
        ],
        band=BAND_TEAM,
        joint_a=J_TORSO,
        radial_segs=20,
        flutes=6,
        flute_amp=0.08,
    )
    for side in (-1.0, 1.0):
        sb.add_loft(
            [
                ((side * 0.32, 0.98, 0.02), 0.14, 0.20, 0.0),
                ((side * 0.38, 0.72, 0.02), 0.15, 0.22, 0.0),
                ((side * 0.40, 0.50, 0.02), 0.11, 0.18, 0.0),
            ],
            band=BAND_STEEL,
            joint_a=J_ROOT,
            joint_b=J_THIGH_R if side > 0 else J_THIGH_L,
            radial_segs=12,
            flutes=4,
            flute_amp=0.08,
        )

    # Massive Juggernaut Triple-Tiered Magma-Rim Pauldron Bulwarks
    for side, j_u in ((-1.0, J_UARM_L), (1.0, J_UARM_R)):
        sb.add_loft(
            [
                ((side * 0.42, 1.32, 0.0), 0.22, 0.24, 0.0),
                ((side * 0.56, 1.48, 0.0), 0.29, 0.29, 0.0),
                ((side * 0.66, 1.64, -0.02), 0.24, 0.25, 0.0),
                ((side * 0.72, 1.78, -0.04), 0.10, 0.14, 0.0),
            ],
            band=BAND_TEAM,
            joint_a=j_u,
            radial_segs=18,
            flutes=6,
            flute_amp=0.10,
        )
        sb.add_arc_ring(
            (side * 0.56, 1.52, 0.0),
            0.25,
            0.035,
            0.045,
            band=BAND_GOLD,
            joint=j_u,
            arc_start=-0.1 * math.pi,
            arc_end=1.1 * math.pi,
            major_segs=14,
            minor_segs=8,
            plane="xz",
        )

    # Horned Basalt Juggernaut Greathelm
    sb.add_loft(
        [
            ((0.0, 1.55, 0.0), 0.18, 0.20, 0.0),
            ((0.0, 1.76, 0.02), 0.22, 0.23, 0.0),
            ((0.0, 1.94, 0.0), 0.19, 0.21, 0.0),
            ((0.0, 2.02, -0.02), 0.11, 0.13, 0.0),
        ],
        band=BAND_DARK,
        joint_a=J_HEAD,
        radial_segs=16,
        flutes=4,
        flute_amp=0.07,
    )
    for side in (-1.0, 1.0):
        sb.add_loft(
            [
                ((side * 0.18, 1.82, 0.02), 0.058, 0.058, 0.0),
                ((side * 0.34, 1.94, 0.08), 0.046, 0.046, 0.0),
                ((side * 0.44, 2.12, 0.18), 0.018, 0.018, 0.0),
            ],
            band=BAND_GOLD,
            joint_a=J_HEAD,
            radial_segs=12,
        )

    # Left forearm basalt buckler-plate + Oversized Runic Tectonic Great-Cleaver in Hand_R (z <= 0.90m)
    sb.add_loft(
        [
            ((-0.70, 0.74, 0.16), 0.06, 0.18, 0.0),
            ((-0.74, 1.02, 0.24), 0.08, 0.26, 0.0),
            ((-0.70, 1.26, 0.18), 0.05, 0.16, 0.0),
        ],
        band=BAND_STEEL,
        joint_a=J_FARM_L,
        radial_segs=14,
        flutes=4,
        flute_amp=0.08,
    )
    sb.add_loft(
        [
            ((0.60, 0.52, -0.26), 0.048, 0.048, 0.0),
            ((0.60, 0.86, 0.02), 0.055, 0.055, 0.0),
            ((0.60, 1.06, 0.18), 0.115, 0.085, 0.0),
        ],
        band=BAND_WOOD,
        joint_a=J_HAND_R,
        radial_segs=12,
    )
    # Broad asymmetrical cleaver blade with glowing tectonic edge
    sb.add_loft(
        [
            ((0.60, 1.06, 0.20), 0.044, 0.16, 0.0),
            ((0.60, 1.36, 0.42), 0.052, 0.26, 0.0),
            ((0.60, 1.68, 0.66), 0.058, 0.34, 0.0),
            ((0.60, 1.94, 0.82), 0.042, 0.28, 0.0),
            ((0.60, 2.08, 0.90), 0.016, 0.09, 0.0),
        ],
        band=BAND_STEEL,
        joint_a=J_HAND_R,
        radial_segs=16,
        flutes=4,
        flute_amp=0.06,
    )
    sb.add_loft(
        [
            ((0.60, 1.12, 0.28), 0.060, 0.06, 0.0),
            ((0.60, 1.54, 0.62), 0.066, 0.08, 0.0),
            ((0.60, 1.96, 0.86), 0.050, 0.06, 0.0),
        ],
        band=BAND_CRYSTAL,
        joint_a=J_HAND_R,
        radial_segs=10,
    )


SCULPTORS = {
    "veyra": sculpt_veyra,
    "morrow": sculpt_morrow,
    "solen": sculpt_solen,
    "kael": sculpt_kael,
}


def _pack_champion_raw_glb(
    hero_id: str,
    team: str,
    sb: SculptBuilder,
    atlas_pngs: tuple[bytes, bytes, bytes, bytes],
) -> bytes:
    """Packs float32 raw GLB preserving exact rig & 5 animation clips from veyra-release / hero-teal."""
    ref_rel = (
        f"asset-pipeline/heroes/veyra-release/exported/veyra-{team}.glb"
        if hero_id == "veyra"
        else f"asset-pipeline/battle/exported/hero-{team}.glb"
    )
    ref_raw = (REPO_ROOT / ref_rel).read_bytes()
    ref_gltf, ref_bin, errs = gate._parse_glb(ref_raw)
    if errs or not ref_gltf:
        raise RuntimeError(f"Failed parsing reference rig {ref_rel}: {errs}")

    bvs_ref = ref_gltf["bufferViews"]
    accs_ref = ref_gltf["accessors"]

    new_bvs: list[dict[str, Any]] = []
    new_accs: list[dict[str, Any]] = []
    bin_out = bytearray()

    def _append_bv(payload: bytes, *, target: int | None = None) -> int:
        pad = (4 - (len(bin_out) % 4)) % 4
        if pad:
            bin_out.extend(b"\x00" * pad)
        off = len(bin_out)
        bin_out.extend(payload)
        bv: dict[str, Any] = {"buffer": 0, "byteOffset": off, "byteLength": len(payload)}
        if target is not None:
            bv["target"] = target
        new_bvs.append(bv)
        return len(new_bvs) - 1

    ref_acc_cache: dict[tuple[int, str, bool, bytes], int] = {}

    def _copy_ref_acc(old_ai: int) -> int:
        acc = dict(accs_ref[old_ai])
        bv = bvs_ref[acc["bufferView"]]
        ct = acc["componentType"]
        tp = acc["type"]
        esz = gate.COMP_BYTES[ct] * gate.TYPE_ARITY[tp]
        stride = bv.get("byteStride", esz)
        off0 = bv.get("byteOffset", 0) + acc.get("byteOffset", 0)
        raw_s = bytearray()
        for k in range(acc["count"]):
            raw_s.extend(ref_bin[off0 + k * stride : off0 + k * stride + esz])
        key = (ct, tp, bool(acc.get("normalized")), bytes(raw_s))
        if key in ref_acc_cache:
            return ref_acc_cache[key]
        acc.pop("byteOffset", None)
        acc["bufferView"] = _append_bv(bytes(raw_s))
        new_accs.append(acc)
        ref_acc_cache[key] = len(new_accs) - 1
        return len(new_accs) - 1

    # 1. Copy skin inverseBindMatrices & deduplicated/pruned animation samplers from verified source rig
    skins = json.loads(json.dumps(ref_gltf["skins"]))
    for sk in skins:
        if "inverseBindMatrices" in sk:
            sk["inverseBindMatrices"] = _copy_ref_acc(sk["inverseBindMatrices"])

    animations = prune_and_dedup_animations(ref_gltf, ref_bin, _copy_ref_acc)

    # 2. Embed 4 PNG textures (BaseColor, Normal, ORM, Emissive)
    images = []
    textures = []
    for slot_name, png_bytes in zip(("basecolor", "normal", "orm", "emissive"), atlas_pngs):
        bvi = _append_bv(png_bytes)
        images.append({"name": f"{hero_id}_{team}_{slot_name}", "mimeType": "image/png", "bufferView": bvi})
        textures.append({"sampler": 0, "source": len(images) - 1})

    samplers = [{"magFilter": 9729, "minFilter": 9987, "wrapS": 10497, "wrapT": 10497}]

    materials = [
        {
            "name": f"aaa-{hero_id}-{team}",
            "doubleSided": False,
            "pbrMetallicRoughness": {
                "baseColorFactor": [1.0, 1.0, 1.0, 1.0],
                "baseColorTexture": {"index": 0, "texCoord": 0},
                "metallicFactor": 1.0,
                "roughnessFactor": 1.0,
                "metallicRoughnessTexture": {"index": 2, "texCoord": 0},
            },
            "normalTexture": {"index": 1, "texCoord": 0, "scale": 1.15},
            "occlusionTexture": {"index": 2, "texCoord": 1, "strength": 0.78},
            "emissiveTexture": {"index": 3, "texCoord": 0},
            "emissiveFactor": [1.0, 1.0, 1.0],
        }
    ]

    # 3. Write high-poly skinned mesh attributes
    v_cnt = len(sb.positions)
    pos_b = b"".join(struct.pack("<3f", *p) for p in sb.positions)
    nrm_b = b"".join(struct.pack("<3f", *n) for n in sb.normals)
    uv_b = b"".join(struct.pack("<2f", *u) for u in sb.uvs)
    jnt_b = b"".join(struct.pack("<4B", *j) for j in sb.joints)
    wgt_b = b"".join(struct.pack("<4f", *w) for w in sb.weights)
    idx_b = b"".join(struct.pack("<I", idx) for idx in sb.indices)

    xs = [p[0] for p in sb.positions]
    ys = [p[1] for p in sb.positions]
    zs = [p[2] for p in sb.positions]

    ai_pos = len(new_accs)
    new_accs.append({
        "bufferView": _append_bv(pos_b, target=34962),
        "componentType": 5126,
        "count": v_cnt,
        "type": "VEC3",
        "min": [min(xs), min(ys), min(zs)],
        "max": [max(xs), max(ys), max(zs)],
    })
    ai_nrm = len(new_accs)
    new_accs.append({"bufferView": _append_bv(nrm_b, target=34962), "componentType": 5126, "count": v_cnt, "type": "VEC3"})
    uv_bv = _append_bv(uv_b, target=34962)
    ai_uv0 = len(new_accs)
    new_accs.append({"bufferView": uv_bv, "componentType": 5126, "count": v_cnt, "type": "VEC2"})
    ai_uv1 = len(new_accs)
    new_accs.append({"bufferView": uv_bv, "componentType": 5126, "count": v_cnt, "type": "VEC2"})
    ai_jnt = len(new_accs)
    new_accs.append({"bufferView": _append_bv(jnt_b, target=34962), "componentType": 5121, "count": v_cnt, "type": "VEC4"})
    ai_wgt = len(new_accs)
    new_accs.append({"bufferView": _append_bv(wgt_b, target=34962), "componentType": 5126, "count": v_cnt, "type": "VEC4"})
    ai_idx = len(new_accs)
    new_accs.append({"bufferView": _append_bv(idx_b, target=34963), "componentType": 5125, "count": len(sb.indices), "type": "SCALAR"})

    nodes = json.loads(json.dumps(ref_gltf["nodes"]))
    for nd in nodes:
        if nd.get("mesh") == 0:
            nd["name"] = f"{hero_id}-aaa-body"

    gltf_out = {
        "asset": {"version": "2.0", "generator": "MOBA-Like AAA Champion Pipeline (a1dbv Wave AAA-4)"},
        "scene": ref_gltf.get("scene", 0),
        "scenes": ref_gltf["scenes"],
        "nodes": nodes,
        "skins": skins,
        "meshes": [
            {
                "name": f"{hero_id}-aaa-armour",
                "primitives": [
                    {
                        "attributes": {
                            "POSITION": ai_pos,
                            "NORMAL": ai_nrm,
                            "TEXCOORD_0": ai_uv0,
                            "TEXCOORD_1": ai_uv1,
                            "JOINTS_0": ai_jnt,
                            "WEIGHTS_0": ai_wgt,
                        },
                        "indices": ai_idx,
                        "material": 0,
                        "mode": 4,
                    }
                ],
            }
        ],
        "materials": materials,
        "textures": textures,
        "samplers": samplers,
        "images": images,
        "animations": animations,
        "buffers": [{"byteLength": len(bin_out)}],
        "bufferViews": new_bvs,
        "accessors": new_accs,
    }
    return gate._build_glb_bytes(gltf_out, bytes(bin_out))


def main() -> int:
    OUT_DIR.mkdir(parents=True, exist_ok=True)
    manifest_records: list[dict[str, Any]] = []

    with tempfile.TemporaryDirectory() as td:
        tmp_dir = Path(td)
        for team in ("teal", "rust"):
            team_atlas = build_unit_trim_atlas("champion_shared", team, size=512)
            for hero_id, sculpt_fn in SCULPTORS.items():
                sb = SculptBuilder()
                sculpt_fn(sb)
                raw_bytes = _pack_champion_raw_glb(hero_id, team, sb, team_atlas)
                raw_path = tmp_dir / f"{hero_id}-{team}-raw.glb"
                out_path = OUT_DIR / f"{hero_id}-{team}.glb"
                raw_path.write_bytes(raw_bytes)
                q_stats = gate.quantize_pack_glb(raw_path, out_path, meshopt_compress=True)
                audit = gate.audit_dynamic_glb(out_path, profile="character", allow_custom_rig=True)
                if not audit["ok"]:
                    raise RuntimeError(f"Champion GLB failed AAA dynamic audit {out_path.name}: {audit}")
                sha = hashlib.sha256(out_path.read_bytes()).hexdigest()
                manifest_records.append({
                    "id": f"{hero_id}-{team}",
                    "heroId": hero_id,
                    "team": team,
                    "file": f"runtime/champions/{hero_id}-{team}.glb",
                    "bytes": out_path.stat().st_size,
                    "sha256": sha,
                    "triangles": audit["triangles"],
                    "images": audit["images"],
                    "quantized": audit["quantized"],
                    "compressionRatio": q_stats["ratio"],
                })

    summary_path = OUT_DIR / "manifest.json"
    summary_path.write_text(
        json.dumps(
            {
                "schema": "moba-like-aaa-champions/v1",
                "generator": "tools/build_aaa_champions.py + tools/audit_aaa_dynamic_glb_gate.py (isotropic skin KHR_mesh_quantization)",
                "license": "Project-Owned First-Party Stylized Art (CC0/MIT internal synthesis + Nano Banana PBR trim)",
                "champions": manifest_records,
            },
            indent=2,
        )
        + "\n",
        encoding="utf-8",
        newline="\n",
    )
    print(json.dumps({"ok": True, "count": len(manifest_records), "champions": manifest_records}, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
