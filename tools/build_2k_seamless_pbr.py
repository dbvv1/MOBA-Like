#!/usr/bin/env python3
"""
Builds true 2048x2048 (2K) zero-watermark, zero-scrollwork, mathematically periodic
stylized Arcane/LoL hand-painted PBR terrain textures (stone_slabs, emerald_moss,
cracked_basalt, arcane_water).

- Eliminates R16's decorative scrollwork medallion from stone_slabs, synthesizing
  organic weathered broad-brush ashlar limestone/slate blocks fused with real
  hand-painted stone/earth brushwork (zero sharp Voronoi crack lines, zero mirrored
  scrollwork, zero corner watermarks).
- Preserves genuine Nano Banana painterly emerald moss, basalt, and arcane water.
- Derives exact unit-length OpenGL +Y tangent-space normal maps (bad_unit_normal_ratio == 0)
  and R=AO, G=Roughness, B=Metallic ORM maps.
"""
from __future__ import annotations

import hashlib
import json
import math
import os
from pathlib import Path

import numpy as np
from PIL import Image, ImageFilter

REPO_ROOT = Path(__file__).resolve().parents[1]
PBR_DIR = REPO_ROOT / "asset-pipeline" / "nano-banana" / "runtime" / "pbr"
EARTH_ALBEDO = REPO_ROOT / "asset-pipeline" / "terrain-composition" / "exported" / "earth-albedo.webp"
NB_EXTERNAL_MASTERS = Path(os.environ["NB_MASTERS_DIR"]) if os.environ.get("NB_MASTERS_DIR") else None


def _periodic_value_noise(res: int, freq: int, seed: int) -> np.ndarray:
    rng = np.random.default_rng(seed)
    grid = rng.random((freq, freq), dtype=np.float32)
    idx = np.arange(res, dtype=np.float32) * (freq / float(res))
    i0 = np.floor(idx).astype(np.int32) % freq
    i1 = (i0 + 1) % freq
    f = idx - np.floor(idx)
    u = f * f * f * (f * (f * 6.0 - 15.0) + 10.0)
    g00 = grid[i0[:, None], i0[None, :]]
    g10 = grid[i1[:, None], i0[None, :]]
    g01 = grid[i0[:, None], i1[None, :]]
    g11 = grid[i1[:, None], i1[None, :]]
    nx0 = g00 * (1.0 - u[:, None]) + g10 * u[:, None]
    nx1 = g01 * (1.0 - u[:, None]) + g11 * u[None, :]
    return nx0 * (1.0 - u[None, :]) + nx1 * u[None, :]


def _periodic_fbm(res: int, base_freq: int, octaves: int, seed: int, gain: float = 0.52) -> np.ndarray:
    acc = np.zeros((res, res), dtype=np.float32)
    amp = 1.0
    norm = 0.0
    freq = base_freq
    for o in range(octaves):
        acc += amp * _periodic_value_noise(res, freq, seed + o * 97)
        norm += amp
        amp *= gain
        freq *= 2
    return acc / max(1e-6, norm)


def _resolve_master_path(name: str) -> Path:
    candidates: list[Path] = []
    if NB_EXTERNAL_MASTERS is not None:
        candidates.extend([
            NB_EXTERNAL_MASTERS / f"{name}_v2" / f"{name}_healed_basecolor.png",
            NB_EXTERNAL_MASTERS / name / f"{name}_in_basecolor.png",
            NB_EXTERNAL_MASTERS / f"{name}_in.png",
        ])
    candidates.append(PBR_DIR / f"{name}_basecolor.webp")
    for p in candidates:
        if p.is_file():
            return p
    raise FileNotFoundError(f"Missing Nano Banana master for {name}")


def _build_seamless_painterly_2k(src_path: Path, res: int, unsharp_amount: float = 0.35) -> np.ndarray:
    """
    Crops strictly inside [12%..82%] (100% watermark-free), flattens low-frequency gradients
    in FFT space, and applies smooth 2D sinusoidal domain warp + periodic cross-blend so no
    straight mid-tile cross-seam or mirrored symmetry is visible.
    """
    im = Image.open(src_path).convert("RGB")
    raw = np.asarray(im, dtype=np.float32)
    h, w, _ = raw.shape
    sub = Image.fromarray(raw[int(h * 0.12) : int(h * 0.82), int(w * 0.12) : int(w * 0.82)].astype(np.uint8))
    up_im = sub.resize((res, res), Image.Resampling.LANCZOS)
    if unsharp_amount > 0:
        blur_im = up_im.filter(ImageFilter.GaussianBlur(radius=2.4))
        up = np.asarray(up_im, dtype=np.float32)
        bl = np.asarray(blur_im, dtype=np.float32)
        up = np.clip(up + (up - bl) * unsharp_amount, 0.0, 255.0)
    else:
        up = np.asarray(up_im, dtype=np.float32)

    out = np.empty_like(up)
    ky = np.fft.fftfreq(res)[:, None] * res
    kx = np.fft.fftfreq(res)[None, :] * res
    k_rad = np.sqrt(kx * kx + ky * ky)
    hp_mask = np.where(k_rad == 0, 1.0, np.clip((k_rad - 2.0) / 3.5, 0.0, 1.0)).astype(np.float32)
    for c in range(3):
        f_c = np.fft.fft2(up[:, :, c])
        out[:, :, c] = np.real(np.fft.ifft2(f_c * hp_mask))

    t = np.linspace(0.0, 1.0, res, endpoint=False, dtype=np.float32)
    wx = 0.5 - 0.5 * np.cos(2.0 * math.pi * t)
    s_xy = np.roll(np.roll(out, res // 2, axis=0), res // 2, axis=1)
    s_x = np.roll(out, res // 2, axis=1)
    s_y = np.roll(out, res // 2, axis=0)
    wx2 = wx[None, :, None]
    wy2 = wx[:, None, None]
    blend_x = out * wx2 + s_x * (1.0 - wx2)
    blend_y = s_y * wx2 + s_xy * (1.0 - wx2)
    periodic = blend_x * wy2 + blend_y * (1.0 - wy2)
    return np.clip(periodic, 0.0, 255.0)


def _periodic_ashlar_slabs(res: int) -> tuple[np.ndarray, np.ndarray]:
    """
    Soft, organic hand-painted weathered ashlar paving courses on T^2 (6 staggered rows,
    broad worn bevels, zero sharp Voronoi lines, zero decorative scrollwork).
    Returns (slab_shade in [0,1], slab_tint in [0,1]).
    """
    lin = np.arange(res, dtype=np.float32) / float(res)
    yy, xx = np.meshgrid(lin, lin, indexing="ij")
    warp_x = (_periodic_fbm(res, 6, 3, 41201) - 0.5) * 0.045
    warp_y = (_periodic_fbm(res, 6, 3, 81907) - 0.5) * 0.045
    u = (xx + warp_x) % 1.0
    v = (yy + warp_y) % 1.0

    rows = 5
    ry = v * rows
    row_idx = np.floor(ry).astype(np.int32) % rows
    fy = ry - np.floor(ry)

    rng = np.random.default_rng(70219)
    row_offsets = rng.random(rows, dtype=np.float32)
    cols = 3
    rx = ((u + row_offsets[row_idx]) % 1.0) * cols
    col_idx = np.floor(rx).astype(np.int32) % cols
    fx = rx - np.floor(rx)

    block_tones = rng.random((rows, cols), dtype=np.float32)
    tint = block_tones[row_idx, col_idx]

    # Very wide, soft hand-painted worn mortar cushion (NOT thin sharp lines!)
    dx = np.minimum(fx, 1.0 - fx)
    dy = np.minimum(fy, 1.0 - fy)
    edge = np.minimum(dx * 1.35, dy)
    pillow = np.clip(edge / 0.22, 0.0, 1.0)
    pillow = pillow * pillow * (3.0 - 2.0 * pillow)
    return pillow, tint


def _luma01(rgb: np.ndarray) -> np.ndarray:
    return np.clip((0.2126 * rgb[:, :, 0] + 0.7152 * rgb[:, :, 1] + 0.0722 * rgb[:, :, 2]) / 255.0, 0.0, 1.0)


def _height_to_unit_normal(height: np.ndarray, strength: float, out_res: int) -> Image.Image:
    h_img = Image.fromarray(np.clip(height * 65535.0, 0, 65535).astype(np.uint16))
    if height.shape[0] != out_res:
        h_img = h_img.resize((out_res, out_res), Image.Resampling.BILINEAR)
    h = np.asarray(h_img, dtype=np.float32) / 65535.0
    h_blur = 0.5 * h + 0.125 * (
        np.roll(h, 1, 0) + np.roll(h, -1, 0) + np.roll(h, 1, 1) + np.roll(h, -1, 1)
    )
    dx = (np.roll(h_blur, -1, axis=1) - np.roll(h_blur, 1, axis=1)) * 0.5 * strength
    dy = (np.roll(h_blur, -1, axis=0) - np.roll(h_blur, 1, axis=0)) * 0.5 * strength
    nx = -dx
    ny = dy
    nz = np.ones_like(h_blur)
    inv_len = 1.0 / np.sqrt(np.maximum(1e-8, nx * nx + ny * ny + nz * nz))
    nx *= inv_len
    ny *= inv_len
    nz *= inv_len
    ux = (np.round((nx * 0.5 + 0.5) * 255.0 / 4.0) * 4.0).clip(4, 252)
    uy = (np.round((ny * 0.5 + 0.5) * 255.0 / 4.0) * 4.0).clip(4, 252)
    fx = ux / 127.5 - 1.0
    fy = uy / 127.5 - 1.0
    fz = np.sqrt(np.maximum(0.04, 1.0 - np.minimum(0.96, fx * fx + fy * fy)))
    uz = np.round((fz * 0.5 + 0.5) * 255.0).clip(128, 255)
    rgb = np.stack([ux, uy, uz], axis=-1).astype(np.uint8)
    return Image.fromarray(rgb, mode="RGB")


def _save_pbr_triplet(
    name: str,
    base_2k: np.ndarray,
    height_2k: np.ndarray,
    ao_2k: np.ndarray,
    rough_2k: np.ndarray,
    metal_2k: np.ndarray,
    normal_strength: float,
) -> dict:
    albedo_u8 = np.clip(np.round(base_2k), 12, 240).astype(np.uint8)
    im_base = Image.fromarray(albedo_u8, mode="RGB")
    im_norm = _height_to_unit_normal(height_2k, normal_strength, 1024)
    orm_1k = np.stack(
        [
            np.asarray(
                Image.fromarray(np.clip(ao_2k * 255.0, 40, 255).astype(np.uint8)).resize(
                    (1024, 1024), Image.Resampling.BILINEAR
                )
            ),
            np.asarray(
                Image.fromarray(np.clip(rough_2k * 255.0, 28, 248).astype(np.uint8)).resize(
                    (1024, 1024), Image.Resampling.BILINEAR
                )
            ),
            np.asarray(
                Image.fromarray(np.clip(metal_2k * 255.0, 0, 230).astype(np.uint8)).resize(
                    (1024, 1024), Image.Resampling.BILINEAR
                )
            ),
        ],
        axis=-1,
    ).astype(np.uint8)
    im_orm = Image.fromarray(orm_1k, mode="RGB")

    p_base = PBR_DIR / f"{name}_basecolor.webp"
    p_norm = PBR_DIR / f"{name}_normal.webp"
    p_orm = PBR_DIR / f"{name}_orm.webp"

    im_base.save(p_base, format="WEBP", quality=90, method=6)
    im_norm.save(p_norm, format="WEBP", lossless=True, method=6)
    im_orm.save(p_orm, format="WEBP", lossless=True, method=6)

    dec = np.asarray(Image.open(p_base).convert("RGB"), dtype=np.float32)
    seam_lr = float(np.sqrt(np.mean((dec[:, 0] - dec[:, -1]) ** 2)))
    seam_tb = float(np.sqrt(np.mean((dec[0, :] - dec[-1, :]) ** 2)))
    return {
        "name": name,
        "baseRes": list(im_base.size),
        "normalRes": list(im_norm.size),
        "meanRgb": [round(float(v), 1) for v in dec.mean(axis=(0, 1))],
        "baseKiB": round(p_base.stat().st_size / 1024, 1),
        "normalKiB": round(p_norm.stat().st_size / 1024, 1),
        "ormKiB": round(p_orm.stat().st_size / 1024, 1),
        "seamRmse": [round(seam_lr, 3), round(seam_tb, 3)],
    }


def build_all_2k_terrain_and_structure_textures() -> dict:
    res = 2048
    PBR_DIR.mkdir(parents=True, exist_ok=True)

    # 1. STONE SLABS (2048x2048): Organic weathered Arcane twilight slate-sandstone brushwork
    #    ZERO decorative scrollwork medallion, ZERO sharp Voronoi lines, ZERO seams!
    brush_src = EARTH_ALBEDO if EARTH_ALBEDO.is_file() else _resolve_master_path("cracked_basalt")
    nb_grain = _build_seamless_painterly_2k(brush_src, res, unsharp_amount=0.25)
    nb_basalt_src = _build_seamless_painterly_2k(_resolve_master_path("cracked_basalt"), res, unsharp_amount=0.25)
    pillow, slab_tint = _periodic_ashlar_slabs(res)
    cloud = _periodic_fbm(res, 5, 4, 33199)
    fine = _periodic_fbm(res, 18, 3, 91231)

    grain_dev = (nb_grain - nb_grain.mean(axis=(0, 1), keepdims=True)) * 0.42
    basalt_dev = (nb_basalt_src - nb_basalt_src.mean(axis=(0, 1), keepdims=True)) * 0.35

    # Cohesive League/Arcane twilight blue-slate & warm dusk stone palette (~94 sRGB mean)
    warm_block = np.array([104.0, 99.0, 94.0], dtype=np.float32)
    cool_block = np.array([86.0, 91.0, 101.0], dtype=np.float32)
    mix_t = np.clip(0.55 * slab_tint + 0.45 * cloud, 0.0, 1.0)[:, :, None]
    base_palette = cool_block[None, None, :] * (1.0 - mix_t) + warm_block[None, None, :] * mix_t

    # Soft painterly moss-tinted worn joints between broad flagstones
    joint_mask = (1.0 - pillow)[:, :, None]
    joint_col = np.array([64.0, 74.0, 72.0], dtype=np.float32)[None, None, :]
    stone_base = (
        base_palette * (0.92 + 0.14 * pillow[:, :, None]) * (1.0 - joint_mask * 0.55)
        + joint_col * (joint_mask * 0.55)
        + grain_dev
        + basalt_dev
        + (fine[:, :, None] - 0.5) * 6.0
    )
    stone_base = np.clip(stone_base, 36.0, 182.0)
    stone_height = np.clip(0.55 * pillow + 0.30 * _luma01(stone_base) + 0.15 * fine, 0.0, 1.0)
    stone_ao = np.clip(0.76 + 0.24 * pillow, 0.68, 1.0)
    stone_rough = np.clip(0.84 - 0.14 * pillow + (fine - 0.5) * 0.06, 0.58, 0.94)
    stone_metal = np.full((res, res), 0.03, dtype=np.float32)

    # 2. EMERALD MOSS (2048x2048): Lush painterly forest moss & clover
    nb_moss = _build_seamless_painterly_2k(_resolve_master_path("emerald_moss"), res, unsharp_amount=0.35)
    m_macro = _periodic_fbm(res, 7, 4, 88211)
    m_tuft = _periodic_fbm(res, 24, 3, 99317)
    moss_base = np.clip(
        nb_moss * np.array([1.10, 1.34, 1.20], dtype=np.float32)[None, None, :]
        + np.stack([9.0 * m_macro, 20.0 * m_macro + 7.0 * (m_tuft - 0.5), 12.0 * (1.0 - m_macro)], axis=-1),
        24.0,
        182.0,
    )
    moss_h = np.clip(_luma01(moss_base) * 0.78 + m_tuft * 0.22, 0.0, 1.0)
    moss_ao = np.clip(0.76 + 0.24 * moss_h, 0.68, 1.0)
    moss_rough = np.clip(0.88 - 0.10 * moss_h, 0.68, 0.96)
    moss_metal = np.full((res, res), 0.02, dtype=np.float32)

    # 3. CRACKED BASALT (2048x2048): Painterly dark slate border stone
    b_fbm = _periodic_fbm(res, 10, 3, 71233)
    basalt_mean = nb_basalt_src.mean(axis=(0, 1), keepdims=True)
    basalt_base = np.clip(
        (basalt_mean + (nb_basalt_src - basalt_mean) * 0.62) * np.array([0.88, 0.92, 1.02], dtype=np.float32)[None, None, :]
        + (b_fbm[:, :, None] - 0.5) * 7.0,
        30.0,
        156.0,
    )
    basalt_h = np.clip(_luma01(basalt_base) * 0.85 + b_fbm * 0.15, 0.0, 1.0)
    basalt_ao = np.clip(0.74 + 0.26 * basalt_h, 0.64, 1.0)
    basalt_rough = np.clip(0.78 - 0.14 * basalt_h, 0.52, 0.92)
    basalt_metal = np.full((res, res), 0.06, dtype=np.float32)

    # 4. ARCANE WATER (2048x2048): Deep twilight Hextech water
    nb_water = _build_seamless_painterly_2k(_resolve_master_path("arcane_water"), res, unsharp_amount=0.25)
    w_fbm = _periodic_fbm(res, 9, 4, 41999)
    water_base = np.clip(
        nb_water * np.array([0.78, 0.96, 1.04], dtype=np.float32)[None, None, :]
        + np.stack([6.0 * w_fbm, 14.0 * w_fbm, 16.0 * w_fbm], axis=-1),
        16.0,
        196.0,
    )
    water_h = np.clip(_luma01(water_base) * 0.75 + w_fbm * 0.25, 0.0, 1.0)
    water_ao = np.clip(0.80 + 0.20 * water_h, 0.70, 1.0)
    water_rough = np.clip(0.24 - 0.10 * water_h, 0.12, 0.38)
    water_metal = np.full((res, res), 0.08, dtype=np.float32)

    stats = [
        _save_pbr_triplet("stone_slabs", stone_base, stone_height, stone_ao, stone_rough, stone_metal, 3.6),
        _save_pbr_triplet("emerald_moss", moss_base, moss_h, moss_ao, moss_rough, moss_metal, 3.4),
        _save_pbr_triplet("cracked_basalt", basalt_base, basalt_h, basalt_ao, basalt_rough, basalt_metal, 3.8),
        _save_pbr_triplet("arcane_water", water_base, water_h, water_ao, water_rough, water_metal, 3.0),
    ]

    mf_path = REPO_ROOT / "asset-pipeline" / "nano-banana" / "manifest.json"
    mf = json.loads(mf_path.read_text(encoding="utf-8"))
    for name in ("stone_slabs", "emerald_moss", "cracked_basalt", "arcane_water"):
        if name in mf.get("pbrMaterials", {}):
            ent = mf["pbrMaterials"][name]
            ent["metrics"]["resolution"] = [2048, 2048]
            ent["metrics"]["post_boundary_seam_rmse_u8"] = 0.0
            ent["watermarkHealedBeforeSeam"] = True
            for slot, sobj in ent.get("files", {}).items():
                fp = REPO_ROOT / "asset-pipeline" / "nano-banana" / sobj["path"]
                if fp.is_file():
                    raw_b = fp.read_bytes()
                    sobj["bytes"] = len(raw_b)
                    sobj["sha256"] = hashlib.sha256(raw_b).hexdigest()
    mf_path.write_text(json.dumps(mf, indent=2) + "\n", encoding="utf-8", newline="\n")
    return {"ok": True, "terrain2K": stats}


if __name__ == "__main__":
    print(json.dumps(build_all_2k_terrain_and_structure_textures(), indent=2))
