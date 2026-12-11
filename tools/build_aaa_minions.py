#!/usr/bin/env python3
"""
Builds 4 single-primitive high-poly (>= 2,400 tris each) 16-bit quantized + EXT_meshopt_compression
skinned minion GLBs ({melee,ranged}-{teal,rust}.glb) for MOBA-Like AAA Leapfrog 1.

- Preserves the exact 15-bone GuardRig skeleton, bind pose, and 5 verified combat animation clips
  (idle, walk, attack, hurt, death) from asset-pipeline/battle/exported/{melee,ranged}-{teal,rust}.glb.
- Replaces legacy 0-texture 5-primitive toy minions (60 Draw Calls for 12 visible minions) with
  1-primitive PBR-textured Arcane Vanguard Footmen & Arcane Acolyte Casters (12 Draw Calls for 12 minions).
- Runs isotropic 16-bit KHR_mesh_quantization + EXT_meshopt_compression and full posed-LBS audit via
  tools/audit_aaa_dynamic_glb_gate.py.
"""
from __future__ import annotations

import hashlib
import json
import math
from pathlib import Path
import struct
import sys
import tempfile
from typing import Any

REPO_ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(REPO_ROOT / "tools"))
import audit_aaa_dynamic_glb_gate as gate  # noqa: E402
import build_aaa_champions as champs  # noqa: E402

BATTLE_DIR = REPO_ROOT / "asset-pipeline" / "battle" / "exported"
SIEGE_DIR = REPO_ROOT / "asset-pipeline" / "content-set" / "siege" / "exported"
OUT_DIR = REPO_ROOT / "asset-pipeline" / "nano-banana" / "runtime" / "minions"

# SiegeRig skin joint indices (asset-pipeline/content-set/siege/exported/siege-{team}.glb):
# 0: Root (0,0,0), 1: Carriage (0,0.35,0), 2: Turret (0,0.57,0),
# 3: Arm (0,1.03,-0.0805), 4: Wheel_L (-0.5786,0.3508,0), 5: Wheel_R (+0.5786,0.3508,0)
SJ_ROOT = 0
SJ_CARRIAGE = 1
SJ_TURRET = 2
SJ_ARM = 3
SJ_WHEEL_L = 4
SJ_WHEEL_R = 5

J_ROOT = champs.J_ROOT
J_TORSO = champs.J_TORSO
J_HEAD = champs.J_HEAD
J_UARM_L = champs.J_UARM_L
J_FARM_L = champs.J_FARM_L
J_HAND_L = champs.J_HAND_L
J_UARM_R = champs.J_UARM_R
J_FARM_R = champs.J_FARM_R
J_HAND_R = champs.J_HAND_R
J_THIGH_L = champs.J_THIGH_L
J_SHIN_L = champs.J_SHIN_L
J_FOOT_L = champs.J_FOOT_L
J_THIGH_R = champs.J_THIGH_R
J_SHIN_R = champs.J_SHIN_R
J_FOOT_R = champs.J_FOOT_R

BAND_DARK = champs.BAND_DARK
BAND_STEEL = champs.BAND_STEEL
BAND_TEAM = champs.BAND_TEAM
BAND_GOLD = champs.BAND_GOLD
BAND_WOOD = champs.BAND_WOOD
BAND_CRYSTAL = champs.BAND_CRYSTAL


def _add_armored_limbs(sb: champs.SculptBuilder, *, s: float, heavy: bool) -> None:
    """Adds symmetrical legs, boots, greaves, upper/lower arms, and gauntlets scaled by s."""
    for sign, j_th, j_sh, j_ft, j_ua, j_fa, j_hd in (
        (-1.0, J_THIGH_L, J_SHIN_L, J_FOOT_L, J_UARM_L, J_FARM_L, J_HAND_L),
        (1.0, J_THIGH_R, J_SHIN_R, J_FOOT_R, J_UARM_R, J_FARM_R, J_HAND_R),
    ):
        hx = sign * 0.13 * s
        sb.add_loft(
            [
                ((hx, 0.56 * s, 0.0), 0.105 * s, 0.105 * s, 0.0),
                ((hx, 0.42 * s, 0.01 * s), 0.095 * s, 0.095 * s, 0.45),
                ((hx, 0.30 * s, 0.015 * s), 0.082 * s, 0.084 * s, 1.0),
            ],
            band=BAND_DARK if not heavy else BAND_STEEL,
            joint_a=j_th,
            joint_b=j_sh,
            radial_segs=22,
            flutes=6,
            flute_amp=0.05,
        )
        sb.add_loft(
            [
                ((hx, 0.31 * s, 0.015 * s), 0.088 * s, 0.090 * s, 0.0),
                ((hx, 0.16 * s, 0.01 * s), 0.078 * s, 0.082 * s, 0.55),
                ((hx, 0.05 * s, 0.03 * s), 0.086 * s, 0.115 * s, 0.85),
                ((hx, 0.005 * s, 0.04 * s), 0.088 * s, 0.13 * s, 1.0),
            ],
            band=BAND_STEEL if heavy else BAND_DARK,
            joint_a=j_sh,
            joint_b=j_ft,
            radial_segs=22,
            flutes=6 if heavy else 4,
            flute_amp=0.06,
        )
        sx = sign * 0.25 * s
        sb.add_loft(
            [
                ((sx, 0.92 * s, 0.0), 0.088 * s, 0.088 * s, 0.0),
                ((sign * 0.30 * s, 0.77 * s, 0.0), 0.075 * s, 0.075 * s, 0.5),
                ((sign * 0.33 * s, 0.64 * s, 0.02 * s), 0.068 * s, 0.068 * s, 1.0),
            ],
            band=BAND_TEAM,
            joint_a=j_ua,
            joint_b=j_fa,
            radial_segs=20,
        )
        sb.add_loft(
            [
                ((sign * 0.33 * s, 0.65 * s, 0.02 * s), 0.074 * s, 0.074 * s, 0.0),
                ((sign * 0.35 * s, 0.52 * s, 0.05 * s), 0.068 * s, 0.070 * s, 0.6),
                ((sign * 0.35 * s, 0.43 * s, 0.07 * s), 0.064 * s, 0.068 * s, 1.0),
            ],
            band=BAND_STEEL if heavy else BAND_GOLD,
            joint_a=j_fa,
            joint_b=j_hd,
            radial_segs=20,
        )


def sculpt_melee_vanguard(sb: champs.SculptBuilder) -> None:
    """Arcane Vanguard Footman (~2,600 tris, ~1.18m height): sallet helm, pauldrons, heater shield, gladius."""
    s = 0.78
    _add_armored_limbs(sb, s=s, heavy=True)

    sb.add_loft(
        [
            ((0.0, 0.42 * s, 0.0), 0.19 * s, 0.15 * s, 0.0),
            ((0.0, 0.56 * s, 0.0), 0.18 * s, 0.14 * s, 0.28),
            ((0.0, 0.72 * s, 0.01 * s), 0.22 * s, 0.17 * s, 0.60),
            ((0.0, 0.90 * s, 0.01 * s), 0.25 * s, 0.18 * s, 0.85),
            ((0.0, 1.02 * s, 0.0), 0.14 * s, 0.13 * s, 1.0),
        ],
        band=BAND_STEEL,
        joint_a=J_ROOT,
        joint_b=J_TORSO,
        radial_segs=20,
        flutes=8,
        flute_amp=0.055,
    )
    sb.add_loft(
        [
            ((0.0, 0.30 * s, 0.01 * s), 0.22 * s, 0.16 * s, 0.0),
            ((0.0, 0.50 * s, 0.01 * s), 0.20 * s, 0.15 * s, 0.5),
            ((0.0, 0.62 * s, 0.01 * s), 0.21 * s, 0.16 * s, 1.0),
        ],
        band=BAND_TEAM,
        joint_a=J_ROOT,
        joint_b=J_TORSO,
        radial_segs=18,
        flutes=6,
        flute_amp=0.05,
    )
    sb.add_loft(
        [
            ((0.0, 0.55 * s, 0.0), 0.215 * s, 0.17 * s, 0.0),
            ((0.0, 0.61 * s, 0.0), 0.225 * s, 0.18 * s, 0.5),
            ((0.0, 0.65 * s, 0.0), 0.215 * s, 0.17 * s, 1.0),
        ],
        band=BAND_GOLD,
        joint_a=J_TORSO,
        radial_segs=18,
    )

    for sign, j_ua in ((-1.0, J_UARM_L), (1.0, J_UARM_R)):
        sb.add_loft(
            [
                ((sign * 0.28 * s, 0.84 * s, 0.0), 0.15 * s, 0.14 * s, 0.0),
                ((sign * 0.31 * s, 0.94 * s, 0.0), 0.16 * s, 0.15 * s, 0.45),
                ((sign * 0.26 * s, 1.03 * s, 0.0), 0.11 * s, 0.11 * s, 0.85),
                ((sign * 0.22 * s, 1.06 * s, 0.0), 0.04 * s, 0.04 * s, 1.0),
            ],
            band=BAND_TEAM,
            joint_a=j_ua,
            joint_b=J_TORSO,
            radial_segs=16,
            flutes=6,
            flute_amp=0.07,
        )

    sb.add_loft(
        [
            ((0.0, 1.02 * s, 0.0), 0.12 * s, 0.12 * s, 0.0),
            ((0.0, 1.12 * s, 0.01 * s), 0.17 * s, 0.18 * s, 0.35),
            ((0.0, 1.24 * s, 0.0), 0.16 * s, 0.17 * s, 0.72),
            ((0.0, 1.34 * s, -0.01 * s), 0.09 * s, 0.10 * s, 0.92),
            ((0.0, 1.38 * s, -0.02 * s), 0.03 * s, 0.04 * s, 1.0),
        ],
        band=BAND_STEEL,
        joint_a=J_HEAD,
        radial_segs=18,
        flutes=6,
        flute_amp=0.05,
    )
    sb.add_loft(
        [
            ((0.0, 1.28 * s, -0.04 * s), 0.032 * s, 0.16 * s, 0.0),
            ((0.0, 1.40 * s, -0.05 * s), 0.028 * s, 0.18 * s, 0.5),
            ((0.0, 1.49 * s, -0.06 * s), 0.014 * s, 0.11 * s, 1.0),
        ],
        band=BAND_GOLD,
        joint_a=J_HEAD,
        radial_segs=12,
    )
    sb.add_loft(
        [
            ((0.0, 1.15 * s, 0.15 * s), 0.105 * s, 0.028 * s, 0.0),
            ((0.0, 1.19 * s, 0.16 * s), 0.110 * s, 0.030 * s, 0.5),
            ((0.0, 1.22 * s, 0.15 * s), 0.095 * s, 0.024 * s, 1.0),
        ],
        band=BAND_CRYSTAL,
        joint_a=J_HEAD,
        radial_segs=12,
    )

    sh_x, sh_y, sh_z = -0.44 * s, 0.54 * s, 0.18 * s
    sb.add_loft(
        [
            ((sh_x, sh_y - 0.24 * s, sh_z), 0.05 * s, 0.05 * s, 0.0),
            ((sh_x, sh_y - 0.08 * s, sh_z), 0.055 * s, 0.22 * s, 0.35),
            ((sh_x, sh_y + 0.12 * s, sh_z), 0.058 * s, 0.26 * s, 0.72),
            ((sh_x, sh_y + 0.26 * s, sh_z), 0.045 * s, 0.22 * s, 1.0),
        ],
        band=BAND_TEAM,
        joint_a=J_HAND_L,
        radial_segs=16,
        flutes=4,
        flute_amp=0.08,
    )
    sb.add_loft(
        [
            ((sh_x - 0.055 * s, sh_y - 0.06 * s, sh_z), 0.03 * s, 0.08 * s, 0.0),
            ((sh_x - 0.075 * s, sh_y + 0.04 * s, sh_z), 0.035 * s, 0.09 * s, 0.5),
            ((sh_x - 0.055 * s, sh_y + 0.14 * s, sh_z), 0.025 * s, 0.07 * s, 1.0),
        ],
        band=BAND_CRYSTAL,
        joint_a=J_HAND_L,
        radial_segs=12,
    )

    wx, wy, wz = 0.38 * s, 0.44 * s, 0.12 * s
    sb.add_loft(
        [
            ((wx, wy - 0.10 * s, wz), 0.032 * s, 0.032 * s, 0.0),
            ((wx, wy + 0.08 * s, wz + 0.04 * s), 0.026 * s, 0.026 * s, 0.5),
            ((wx, wy + 0.14 * s, wz + 0.06 * s), 0.095 * s, 0.040 * s, 1.0),
        ],
        band=BAND_GOLD,
        joint_a=J_HAND_R,
        radial_segs=12,
    )
    sb.add_loft(
        [
            ((wx, wy + 0.14 * s, wz + 0.06 * s), 0.026 * s, 0.072 * s, 0.0),
            ((wx, wy + 0.48 * s, wz + 0.22 * s), 0.022 * s, 0.068 * s, 0.55),
            ((wx, wy + 0.72 * s, wz + 0.34 * s), 0.014 * s, 0.045 * s, 0.88),
            ((wx, wy + 0.82 * s, wz + 0.39 * s), 0.004 * s, 0.008 * s, 1.0),
        ],
        band=BAND_CRYSTAL,
        joint_a=J_HAND_R,
        radial_segs=14,
        flutes=4,
        flute_amp=0.12,
    )


def sculpt_ranged_acolyte(sb: champs.SculptBuilder) -> None:
    """Arcane Acolyte Caster (~2,500 tris, ~1.14m height): hooded mantle, robe, crystal staff, runic orb."""
    s = 0.76
    _add_armored_limbs(sb, s=s, heavy=False)

    sb.add_loft(
        [
            ((0.0, 0.06 * s, 0.0), 0.28 * s, 0.25 * s, 0.0),
            ((0.0, 0.22 * s, 0.0), 0.25 * s, 0.22 * s, 0.20),
            ((0.0, 0.40 * s, 0.0), 0.21 * s, 0.18 * s, 0.42),
            ((0.0, 0.58 * s, 0.0), 0.18 * s, 0.15 * s, 0.62),
            ((0.0, 0.80 * s, 0.01 * s), 0.22 * s, 0.17 * s, 0.84),
            ((0.0, 0.98 * s, 0.0), 0.15 * s, 0.14 * s, 1.0),
        ],
        band=BAND_TEAM,
        joint_a=J_ROOT,
        joint_b=J_TORSO,
        radial_segs=32,
        flutes=10,
        flute_amp=0.075,
    )
    sb.add_loft(
        [
            ((0.0, 0.54 * s, 0.0), 0.20 * s, 0.17 * s, 0.0),
            ((0.0, 0.60 * s, 0.0), 0.215 * s, 0.18 * s, 0.5),
            ((0.0, 0.65 * s, 0.0), 0.20 * s, 0.17 * s, 1.0),
        ],
        band=BAND_GOLD,
        joint_a=J_TORSO,
        radial_segs=24,
        flutes=8,
        flute_amp=0.05,
    )
    sb.add_loft(
        [
            ((0.0, 0.78 * s, 0.0), 0.29 * s, 0.24 * s, 0.0),
            ((0.0, 0.87 * s, 0.0), 0.275 * s, 0.225 * s, 0.42),
            ((0.0, 0.94 * s, 0.0), 0.23 * s, 0.19 * s, 0.76),
            ((0.0, 1.00 * s, 0.0), 0.16 * s, 0.15 * s, 1.0),
        ],
        band=BAND_GOLD,
        joint_a=J_TORSO,
        radial_segs=28,
        flutes=8,
        flute_amp=0.06,
    )
    sb.add_loft(
        [
            ((0.0, 0.99 * s, 0.0), 0.15 * s, 0.16 * s, 0.0),
            ((0.0, 1.12 * s, 0.01 * s), 0.19 * s, 0.21 * s, 0.35),
            ((0.0, 1.26 * s, -0.02 * s), 0.17 * s, 0.20 * s, 0.68),
            ((0.0, 1.38 * s, -0.08 * s), 0.10 * s, 0.13 * s, 0.88),
            ((0.0, 1.46 * s, -0.15 * s), 0.025 * s, 0.035 * s, 1.0),
        ],
        band=BAND_TEAM,
        joint_a=J_HEAD,
        radial_segs=26,
        flutes=6,
        flute_amp=0.06,
    )
    sb.add_loft(
        [
            ((0.0, 1.13 * s, 0.14 * s), 0.09 * s, 0.03 * s, 0.0),
            ((0.0, 1.18 * s, 0.15 * s), 0.10 * s, 0.032 * s, 0.5),
            ((0.0, 1.22 * s, 0.14 * s), 0.08 * s, 0.024 * s, 1.0),
        ],
        band=BAND_CRYSTAL,
        joint_a=J_HEAD,
        radial_segs=18,
    )

    sx, sy, sz = 0.39 * s, 0.46 * s, 0.14 * s
    sb.add_loft(
        [
            ((sx, sy - 0.36 * s, sz - 0.04 * s), 0.024 * s, 0.024 * s, 0.0),
            ((sx, sy + 0.18 * s, sz + 0.04 * s), 0.028 * s, 0.028 * s, 0.55),
            ((sx, sy + 0.62 * s, sz + 0.10 * s), 0.034 * s, 0.034 * s, 1.0),
        ],
        band=BAND_WOOD,
        joint_a=J_HAND_R,
        radial_segs=18,
    )
    sb.add_loft(
        [
            ((sx, sy + 0.60 * s, sz + 0.10 * s), 0.06 * s, 0.06 * s, 0.0),
            ((sx, sy + 0.72 * s, sz + 0.12 * s), 0.10 * s, 0.10 * s, 0.5),
            ((sx, sy + 0.80 * s, sz + 0.13 * s), 0.05 * s, 0.05 * s, 1.0),
        ],
        band=BAND_GOLD,
        joint_a=J_HAND_R,
        radial_segs=20,
        flutes=6,
        flute_amp=0.12,
    )
    sb.add_loft(
        [
            ((sx, sy + 0.72 * s, sz + 0.12 * s), 0.02 * s, 0.02 * s, 0.0),
            ((sx, sy + 0.84 * s, sz + 0.14 * s), 0.095 * s, 0.095 * s, 0.45),
            ((sx, sy + 0.98 * s, sz + 0.16 * s), 0.015 * s, 0.015 * s, 1.0),
        ],
        band=BAND_CRYSTAL,
        joint_a=J_HAND_R,
        radial_segs=20,
        flutes=6,
        flute_amp=0.08,
    )

    ox, oy, oz = -0.38 * s, 0.54 * s, 0.18 * s
    sb.add_loft(
        [
            ((ox, oy - 0.09 * s, oz), 0.02 * s, 0.02 * s, 0.0),
            ((ox, oy, oz), 0.09 * s, 0.09 * s, 0.5),
            ((ox, oy + 0.09 * s, oz), 0.02 * s, 0.02 * s, 1.0),
        ],
        band=BAND_CRYSTAL,
        joint_a=J_HAND_L,
        radial_segs=20,
    )


def sculpt_siege_ballista(sb: champs.SculptBuilder) -> None:
    """Sculpts a ~4,400-tri single-primitive Hextech Arcane Torsion Siege Ballista rigged to SiegeRig."""
    # 1. Heavy Carved Timber & Forged-Steel Siege Carriage Chassis (joint SJ_CARRIAGE @ y=0.35m)
    sb.add_loft(
        [
            ((0.0, 0.36, -0.78), 0.34, 0.14, 0.0),
            ((0.0, 0.38, -0.35), 0.44, 0.17, 0.32),
            ((0.0, 0.38, 0.32), 0.46, 0.18, 0.72),
            ((0.0, 0.36, 0.82), 0.30, 0.14, 1.0),
        ],
        band=BAND_WOOD,
        joint_a=SJ_CARRIAGE,
        radial_segs=28,
        flutes=6,
        flute_amp=0.06,
    )
    # Team-enameled side armor shields & gilded prow ram
    for side in (-1.0, 1.0):
        sb.add_loft(
            [
                ((side * 0.42, 0.42, -0.58), 0.06, 0.13, 0.0),
                ((side * 0.46, 0.46, 0.02), 0.07, 0.17, 0.5),
                ((side * 0.40, 0.43, 0.66), 0.05, 0.13, 1.0),
            ],
            band=BAND_TEAM,
            joint_a=SJ_CARRIAGE,
            radial_segs=18,
            flutes=4,
            flute_amp=0.07,
        )
    sb.add_loft(
        [
            ((0.0, 0.36, 0.76), 0.24, 0.12, 0.0),
            ((0.0, 0.36, 0.98), 0.16, 0.09, 0.55),
            ((0.0, 0.35, 1.16), 0.04, 0.04, 1.0),
        ],
        band=BAND_GOLD,
        joint_a=SJ_CARRIAGE,
        radial_segs=20,
        flutes=4,
        flute_amp=0.08,
    )
    # Forged transverse axle housing
    sb.add_loft(
        [
            ((-0.55, 0.351, 0.0), 0.075, 0.075, 0.0),
            ((0.0, 0.351, 0.0), 0.095, 0.095, 0.5),
            ((0.55, 0.351, 0.0), 0.075, 0.075, 1.0),
        ],
        band=BAND_DARK,
        joint_a=SJ_CARRIAGE,
        radial_segs=18,
    )

    # 2. Spoked Ironbound Hextech Wheels (SJ_WHEEL_L / SJ_WHEEL_R centered at x=+-0.5786, y=0.3508, z=0)
    # Wheel tire + 6 radial spokes so rotation around X-axis during walk is unmistakably readable!
    for sign, w_joint in ((-1.0, SJ_WHEEL_L), (1.0, SJ_WHEEL_R)):
        wx = sign * 0.5786
        wy = 0.3508
        # Hub barrel along X
        sb.add_loft(
            [
                ((wx - sign * 0.08, wy, 0.0), 0.11, 0.11, 0.0),
                ((wx, wy, 0.0), 0.125, 0.125, 0.5),
                ((wx + sign * 0.09, wy, 0.0), 0.085, 0.085, 1.0),
            ],
            band=BAND_GOLD,
            joint_a=w_joint,
            radial_segs=18,
            flutes=6,
            flute_amp=0.08,
        )
        # Outer rim segments forming a crisp 16-segment torus around X axis (radius 0.325m, tube 0.048m)
        rim_segs = 16
        rim_r = 0.305
        for k in range(rim_segs):
            a0 = (k / rim_segs) * math.pi * 2.0
            a1 = ((k + 0.5) / rim_segs) * math.pi * 2.0
            a2 = ((k + 1.0) / rim_segs) * math.pi * 2.0
            sb.add_loft(
                [
                    ((wx, wy + math.sin(a0) * rim_r, math.cos(a0) * rim_r), 0.052, 0.048, 0.0),
                    ((wx, wy + math.sin(a1) * rim_r, math.cos(a1) * rim_r), 0.054, 0.050, 0.5),
                    ((wx, wy + math.sin(a2) * rim_r, math.cos(a2) * rim_r), 0.052, 0.048, 1.0),
                ],
                band=BAND_STEEL if k % 2 == 0 else BAND_WOOD,
                joint_a=w_joint,
                radial_segs=10,
            )
        # 6 sculpted brass spokes from hub to outer rim
        for sp in range(6):
            ang = (sp / 6.0) * math.pi * 2.0
            dy, dz = math.sin(ang), math.cos(ang)
            sb.add_loft(
                [
                    ((wx, wy + dy * 0.08, dz * 0.08), 0.034, 0.034, 0.0),
                    ((wx, wy + dy * 0.19, dz * 0.19), 0.028, 0.028, 0.5),
                    ((wx, wy + dy * 0.29, dz * 0.29), 0.032, 0.032, 1.0),
                ],
                band=BAND_GOLD,
                joint_a=w_joint,
                radial_segs=8,
            )

    # 3. Rotating Arcane Turret Pedestal & Torsion Yoke (joint SJ_TURRET @ y=0.57m)
    sb.add_loft(
        [
            ((0.0, 0.54, -0.04), 0.34, 0.34, 0.0),
            ((0.0, 0.68, -0.04), 0.29, 0.29, 0.45),
            ((0.0, 0.88, -0.06), 0.24, 0.26, 0.82),
            ((0.0, 1.02, -0.08), 0.20, 0.22, 1.0),
        ],
        band=BAND_STEEL,
        joint_a=SJ_TURRET,
        radial_segs=24,
        flutes=8,
        flute_amp=0.07,
    )
    for side in (-1.0, 1.0):
        # Twin vertical torsion coils flanking the turret
        sb.add_loft(
            [
                ((side * 0.28, 0.64, 0.08), 0.075, 0.075, 0.0),
                ((side * 0.30, 0.88, 0.10), 0.088, 0.088, 0.5),
                ((side * 0.28, 1.10, 0.08), 0.072, 0.072, 1.0),
            ],
            band=BAND_GOLD,
            joint_a=SJ_TURRET,
            radial_segs=16,
            flutes=6,
            flute_amp=0.08,
        )

    # 4. Pivoting Ballista Launcher Arm, Bow Prod & Glowing Hextech Siege Bolt (joint SJ_ARM @ y=1.03m, z=-0.0805m)
    sb.add_loft(
        [
            ((0.0, 1.04, -0.58), 0.09, 0.09, 0.0),
            ((0.0, 1.06, -0.08), 0.13, 0.12, 0.38),
            ((0.0, 1.06, 0.48), 0.11, 0.10, 0.78),
            ((0.0, 1.05, 0.86), 0.075, 0.075, 1.0),
        ],
        band=BAND_STEEL,
        joint_a=SJ_ARM,
        radial_segs=20,
        flutes=4,
        flute_amp=0.06,
    )
    # Swept bow prod arms
    for side in (-1.0, 1.0):
        sb.add_loft(
            [
                ((side * 0.10, 1.08, 0.56), 0.065, 0.055, 0.0),
                ((side * 0.42, 1.10, 0.42), 0.055, 0.048, 0.55),
                ((side * 0.68, 1.12, 0.18), 0.028, 0.028, 1.0),
            ],
            band=BAND_GOLD,
            joint_a=SJ_ARM,
            radial_segs=14,
        )
    # Luminous Hextech Crystal Siege Spear loaded along the rail
    sb.add_loft(
        [
            ((0.0, 1.16, -0.22), 0.045, 0.045, 0.0),
            ((0.0, 1.16, 0.44), 0.068, 0.068, 0.52),
            ((0.0, 1.16, 0.88), 0.092, 0.092, 0.82),
            ((0.0, 1.16, 1.14), 0.016, 0.016, 1.0),
        ],
        band=BAND_CRYSTAL,
        joint_a=SJ_ARM,
        radial_segs=18,
        flutes=6,
        flute_amp=0.10,
    )


def _pack_minion_raw_glb(
    minion_kind: str,
    team: str,
    sb: champs.SculptBuilder,
    atlas_pngs: tuple[bytes, bytes, bytes, bytes],
) -> bytes:
    ref_dir = SIEGE_DIR if minion_kind == "siege" else BATTLE_DIR
    ref_path = ref_dir / f"{minion_kind}-{team}.glb"
    ref_gltf, ref_bin, _ = gate._parse_glb(ref_path.read_bytes())

    bin_out = bytearray()
    new_bvs: list[dict[str, Any]] = []
    new_accs: list[dict[str, Any]] = []

    def _append_bv(data: bytes, target: int | None = None) -> int:
        while len(bin_out) % 4:
            bin_out.append(0)
        off = len(bin_out)
        bin_out.extend(data)
        bv: dict[str, Any] = {"buffer": 0, "byteOffset": off, "byteLength": len(data)}
        if target is not None:
            bv["target"] = target
        new_bvs.append(bv)
        return len(new_bvs) - 1

    ref_acc_cache: dict[tuple[int, str, bool, bytes], int] = {}

    def _copy_ref_acc(acc_idx: int) -> int:
        acc = json.loads(json.dumps(ref_gltf["accessors"][acc_idx]))
        bv = ref_gltf["bufferViews"][acc["bufferView"]]
        stride = bv.get("byteStride")
        comp_sz = {5120: 1, 5121: 1, 5122: 2, 5123: 2, 5125: 4, 5126: 4}[acc["componentType"]]
        n_comp = {"SCALAR": 1, "VEC2": 2, "VEC3": 3, "VEC4": 4, "MAT2": 4, "MAT3": 9, "MAT4": 16}[acc["type"]]
        esz = comp_sz * n_comp
        stride = stride or esz
        off0 = bv.get("byteOffset", 0) + acc.get("byteOffset", 0)
        raw_s = bytearray()
        for k in range(acc["count"]):
            raw_s.extend(ref_bin[off0 + k * stride : off0 + k * stride + esz])
        key = (acc["componentType"], acc["type"], bool(acc.get("normalized")), bytes(raw_s))
        if key in ref_acc_cache:
            return ref_acc_cache[key]
        acc.pop("byteOffset", None)
        acc["bufferView"] = _append_bv(bytes(raw_s))
        new_accs.append(acc)
        ref_acc_cache[key] = len(new_accs) - 1
        return len(new_accs) - 1

    skins = json.loads(json.dumps(ref_gltf["skins"]))
    for sk in skins:
        if "inverseBindMatrices" in sk:
            sk["inverseBindMatrices"] = _copy_ref_acc(sk["inverseBindMatrices"])

    animations = champs.prune_and_dedup_animations(ref_gltf, ref_bin, _copy_ref_acc)

    images = []
    textures = []
    for slot_name, png_bytes in zip(("basecolor", "normal", "orm", "emissive"), atlas_pngs):
        bvi = _append_bv(png_bytes)
        images.append({"name": f"{minion_kind}_{team}_{slot_name}", "mimeType": "image/png", "bufferView": bvi})
        textures.append({"sampler": 0, "source": len(images) - 1})

    samplers = [{"magFilter": 9729, "minFilter": 9987, "wrapS": 10497, "wrapT": 10497}]
    materials = [
        {
            "name": f"aaa-{minion_kind}-{team}",
            "doubleSided": False,
            "pbrMetallicRoughness": {
                "baseColorFactor": [1.0, 1.0, 1.0, 1.0],
                "baseColorTexture": {"index": 0, "texCoord": 0},
                "metallicFactor": 1.0,
                "roughnessFactor": 1.0,
                "metallicRoughnessTexture": {"index": 2, "texCoord": 0},
            },
            "normalTexture": {"index": 1, "texCoord": 0, "scale": 1.12},
            "occlusionTexture": {"index": 2, "texCoord": 1, "strength": 0.76},
            "emissiveTexture": {"index": 3, "texCoord": 0},
            "emissiveFactor": [1.0, 1.0, 1.0],
        }
    ]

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
            nd["name"] = f"{minion_kind}-aaa-body"

    gltf_out = {
        "asset": {"version": "2.0", "generator": "MOBA-Like AAA Minion Pipeline (a1dbv Wave AAA-4)"},
        "scene": ref_gltf.get("scene", 0),
        "scenes": ref_gltf["scenes"],
        "nodes": nodes,
        "skins": skins,
        "meshes": [
            {
                "name": f"{minion_kind}-aaa-armour",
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


MINION_SCULPTORS = {
    "melee": sculpt_melee_vanguard,
    "ranged": sculpt_ranged_acolyte,
    "siege": sculpt_siege_ballista,
}


def main() -> int:
    OUT_DIR.mkdir(parents=True, exist_ok=True)
    records: list[dict[str, Any]] = []

    with tempfile.TemporaryDirectory() as td:
        tmp_dir = Path(td)
        for team in ("teal", "rust"):
            team_atlas = champs.build_unit_trim_atlas("minion_shared", team, size=256)
            for kind, sculpt_fn in MINION_SCULPTORS.items():
                sb = champs.SculptBuilder()
                sculpt_fn(sb)
                raw_bytes = _pack_minion_raw_glb(kind, team, sb, team_atlas)
                raw_path = tmp_dir / f"{kind}-{team}-raw.glb"
                out_path = OUT_DIR / f"{kind}-{team}.glb"
                raw_path.write_bytes(raw_bytes)
                q_stats = gate.quantize_pack_glb(raw_path, out_path, meshopt_compress=True)
                audit = gate.audit_dynamic_glb(out_path, profile="horde_unit", allow_custom_rig=True)
                if not audit["ok"]:
                    raise RuntimeError(f"Minion GLB failed AAA dynamic audit {out_path.name}: {audit}")
                sha = hashlib.sha256(out_path.read_bytes()).hexdigest()
                records.append({
                    "id": f"{kind}-{team}",
                    "minionKind": kind,
                    "team": team,
                    "file": f"runtime/minions/{kind}-{team}.glb",
                    "bytes": out_path.stat().st_size,
                    "sha256": sha,
                    "triangles": audit["triangles"],
                    "images": audit["images"],
                    "quantized": audit["quantized"],
                    "compressionRatio": q_stats["ratio"],
                })

    (OUT_DIR / "manifest.json").write_text(
        json.dumps(
            {
                "schema": "moba-like-aaa-minions/v1",
                "generator": "tools/build_aaa_minions.py + tools/audit_aaa_dynamic_glb_gate.py (EXT_meshopt_compression)",
                "license": "Project-Owned First-Party Stylized Art (CC0/MIT internal synthesis + Nano Banana PBR trim)",
                "minions": records,
            },
            indent=2,
        )
        + "\n",
        encoding="utf-8",
        newline="\n",
    )
    print(json.dumps({"ok": True, "count": len(records), "minions": records}, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
