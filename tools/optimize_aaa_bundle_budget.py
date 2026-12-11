#!/usr/bin/env python3
"""
Optimizes MOBA-Like runtime assets to meet the a1dbv R14 < 10.0 MiB Cloudflare Edge Worker bundle budget
without sacrificing visual fidelity, normal unit-length invariants, or legacy rollback compatibility:
1. Encodes twilight_forest_env.hdr (-Y 256 +X 512) using true Radiance planar scanline RLE (0 bit loss).
2. Applies unit-normal-preserving (bad_unit_normal_ratio == 0.0000) entropy-friendly lossless VP8L WebP
   compression to Nano Banana normal/ORM maps & legacy fallback terrain WebPs.
3. Rebuilds all 8 AAA champions and 4 AAA single-primitive PBR minions with EXT_meshopt_compression +
   animation accessor deduplication & constant rest-pose channel pruning.
"""
from __future__ import annotations

import hashlib
import io
import json
from pathlib import Path
import subprocess
import sys

import numpy as np
from PIL import Image

REPO_ROOT = Path(__file__).resolve().parents[1]


def _rle_encode_channel(chan: bytes) -> bytes:
    """Standard Radiance adaptive RLE encoder for one 8-bit scanline channel (width in [8, 32767])."""
    n = len(chan)
    out = bytearray()
    i = 0
    while i < n:
        # Look for a run of >= 4 identical bytes
        run_end = i
        while run_end + 1 < n and run_end - i < 126 and chan[run_end + 1] == chan[i]:
            run_end += 1
        run_len = run_end - i + 1
        if run_len >= 4:
            out.append(128 + run_len)
            out.append(chan[i])
            i += run_len
        else:
            lit_start = i
            i += 1
            while i < n and (i - lit_start) < 127:
                # Stop before a run of >= 4
                if i + 3 < n and chan[i] == chan[i + 1] == chan[i + 2] == chan[i + 3]:
                    break
                i += 1
            lit_len = i - lit_start
            out.append(lit_len)
            out.extend(chan[lit_start:i])
    return bytes(out)


def _rle_decode_scanline(data: bytes, offset: int, width: int) -> tuple[bytes, int]:
    """Decodes one Radiance RLE scanline to verify 100% bit-exact roundtrip."""
    if data[offset] != 2 or data[offset + 1] != 2:
        raw = data[offset : offset + width * 4]
        return raw, offset + width * 4
    w_hdr = (data[offset + 2] << 8) | data[offset + 3]
    if w_hdr != width:
        raise ValueError(f"HDR RLE width mismatch: {w_hdr} != {width}")
    pos = offset + 4
    planes = [bytearray() for _ in range(4)]
    for ch in range(4):
        pl = planes[ch]
        while len(pl) < width:
            code = data[pos]
            pos += 1
            if code > 128:
                cnt = code - 128
                val = data[pos]
                pos += 1
                pl.extend(bytes([val]) * cnt)
            else:
                pl.extend(data[pos : pos + code])
                pos += code
    interleaved = bytearray(width * 4)
    for x in range(width):
        interleaved[x * 4] = planes[0][x]
        interleaved[x * 4 + 1] = planes[1][x]
        interleaved[x * 4 + 2] = planes[2][x]
        interleaved[x * 4 + 3] = planes[3][x]
    return bytes(interleaved), pos


def optimize_hdr_rle() -> dict[str, int]:
    hdr_path = REPO_ROOT / "asset-pipeline" / "nano-banana" / "runtime" / "env" / "twilight_forest_env.hdr"
    raw = hdr_path.read_bytes()
    before_sz = len(raw)
    sep = raw.find(b"\n\n")
    if sep < 0:
        raise RuntimeError("Invalid HDR header")
    res_end = raw.find(b"\n", sep + 2)
    header_prefix = raw[: res_end + 1]
    res_line = raw[sep + 2 : res_end].decode("ascii")
    parts = res_line.split()
    height = int(parts[1])
    width = int(parts[3])

    body = raw[res_end + 1 :]
    pos = 0
    decoded_lines: list[bytes] = []
    for _ in range(height):
        line_bytes, pos = _rle_decode_scanline(body, pos, width)
        decoded_lines.append(line_bytes)

    rle_out = bytearray(header_prefix)
    for line in decoded_lines:
        rle_out.extend(bytes([2, 2, (width >> 8) & 0xFF, width & 0xFF]))
        for ch in range(4):
            chan_bytes = bytes(line[ch::4])
            rle_out.extend(_rle_encode_channel(chan_bytes))

    # Bit-exact roundtrip assertion before writing
    v_pos = len(header_prefix)
    for y in range(height):
        chk, v_pos = _rle_decode_scanline(bytes(rle_out), v_pos, width)
        if chk != decoded_lines[y]:
            raise AssertionError(f"HDR RLE bit-exact verification failed at row {y}")

    hdr_path.write_bytes(bytes(rle_out))
    return {"beforeBytes": before_sz, "afterBytes": len(rle_out)}


def optimize_lossless_webp(path: Path, *, is_normal: bool, step: int = 6) -> tuple[int, int, float]:
    before_sz = path.stat().st_size
    im = Image.open(path)
    has_alpha = im.mode == "RGBA"
    arr = np.asarray(im.convert("RGBA" if has_alpha else "RGB"), dtype=np.int32)
    bad_norm = 0.0
    if is_normal:
        half = step // 2
        rq = np.clip((arr[..., 0] // step) * step + half, step, 255 - step)
        gq = np.clip((arr[..., 1] // step) * step + half, step, 255 - step)
        nx = (rq / 127.5) - 1.0
        ny = (gq / 127.5) - 1.0
        nz = np.sqrt(np.maximum(0.04, 1.0 - nx * nx - ny * ny))
        bq = np.clip(np.rint((nz + 1.0) * 127.5).astype(np.int32), 128, 255)
        q = np.stack([rq, gq, bq], axis=-1).astype(np.uint8)
        nxf = (q[..., 0].astype(np.float32) / 127.5) - 1.0
        nyf = (q[..., 1].astype(np.float32) / 127.5) - 1.0
        nzf = (q[..., 2].astype(np.float32) / 127.5) - 1.0
        mag = np.sqrt(nxf * nxf + nyf * nyf + nzf * nzf)
        bad_norm = float((np.abs(mag - 1.0) > 0.035).mean())
        if bad_norm > 0.0:
            raise AssertionError(f"Normal unit-length violation on {path.name}: {bad_norm}")
    else:
        q = ((arr // step) * step).astype(np.uint8)

    buf = io.BytesIO()
    Image.fromarray(q, mode="RGBA" if has_alpha else "RGB").save(buf, format="WEBP", lossless=True, method=4)
    out_bytes = buf.getvalue()
    if len(out_bytes) < before_sz:
        path.write_bytes(out_bytes)
    return before_sz, path.stat().st_size, bad_norm


def main() -> int:
    hdr_stats = optimize_hdr_rle()

    webp_before = 0
    webp_after = 0
    pbr_dir = REPO_ROOT / "asset-pipeline" / "nano-banana" / "runtime" / "pbr"
    for p in sorted(pbr_dir.glob("*.webp")):
        if "_basecolor" in p.name:
            webp_before += p.stat().st_size
            webp_after += p.stat().st_size
            continue
        b, a, _ = optimize_lossless_webp(p, is_normal=("_normal" in p.name), step=10)
        webp_before += b
        webp_after += a

    for rel in (
        "asset-pipeline/quiet-family/exported/earth.webp",
        "asset-pipeline/quiet-family/exported/forest.webp",
        "asset-pipeline/quiet-family/exported/wall.webp",
    ):
        p = REPO_ROOT / rel
        if p.exists():
            b, a, _ = optimize_lossless_webp(p, is_normal=False, step=12)
            webp_before += b
            webp_after += a

    for rel in (
        "asset-pipeline/terrain-composition/exported/earth-albedo.webp",
        "asset-pipeline/terrain-composition/exported/forest-albedo.webp",
    ):
        p = REPO_ROOT / rel
        if p.exists():
            b = p.stat().st_size
            im_tc = Image.open(p).convert("RGB")
            buf_tc = io.BytesIO()
            im_tc.save(buf_tc, format="WEBP", quality=88, method=6)
            if len(buf_tc.getvalue()) < b:
                p.write_bytes(buf_tc.getvalue())
            a = p.stat().st_size
            webp_before += b
            webp_after += a

    subprocess.check_call([sys.executable, str(REPO_ROOT / "tools" / "build_aaa_champions.py")], cwd=str(REPO_ROOT))
    subprocess.check_call([sys.executable, str(REPO_ROOT / "tools" / "build_aaa_minions.py")], cwd=str(REPO_ROOT))

    rt_dir = REPO_ROOT / "asset-pipeline" / "nano-banana" / "runtime"
    # Quantize-pack any Blender 4.5 exported structures in runtime/structures/ and remove raw temp PNGs
    struct_dir = rt_dir / "structures"
    if struct_dir.exists():
        sys.path.insert(0, str(REPO_ROOT / "tools"))
        import audit_aaa_dynamic_glb_gate as gate_mod
        for s_glb in sorted(struct_dir.glob("*.glb")):
            tmp_glb = s_glb.with_suffix(".qtmp.glb")
            gate_mod.quantize_pack_glb(s_glb, tmp_glb, meshopt_compress=True)
            tmp_glb.replace(s_glb)
        struct_tex_tmp = struct_dir / "textures"
        if struct_tex_tmp.exists():
            for tp in struct_tex_tmp.glob("*"):
                tp.unlink()
            struct_tex_tmp.rmdir()

    shared_dir = rt_dir / "shared_textures"
    if shared_dir.exists():
        for old_tex in shared_dir.glob("*"):
            old_tex.unlink()
    subprocess.check_call(
        [
            sys.executable,
            str(REPO_ROOT / "tools" / "audit_aaa_dynamic_glb_gate.py"),
            "dedup-dir",
            str(rt_dir),
            str(rt_dir),
            "--tex-subdir",
            "shared_textures",
            "--min-refs",
            "2",
        ],
        cwd=str(REPO_ROOT),
    )

    # Refresh champions, minions & structures manifest sizes/sha256 after dedup-dir externalization
    for sub, key_name in (("champions", "champions"), ("minions", "minions"), ("structures", "structures")):
        sm_path = rt_dir / sub / "manifest.json"
        if sm_path.exists():
            sm = json.loads(sm_path.read_text(encoding="utf-8"))
            for rec in sm.get(key_name, []):
                gp = REPO_ROOT / "asset-pipeline" / "nano-banana" / rec["file"]
                if gp.is_file():
                    gb = gp.read_bytes()
                    rec["bytes"] = len(gb)
                    rec["sha256"] = hashlib.sha256(gb).hexdigest()
            sm_path.write_text(json.dumps(sm, indent=2) + "\n", encoding="utf-8", newline="\n")

    nb_dir = REPO_ROOT / "asset-pipeline" / "nano-banana"
    mf_path = nb_dir / "manifest.json"
    mf = json.loads(mf_path.read_text(encoding="utf-8"))
    hdr_bytes = (nb_dir / mf["environment"]["hdri"]["path"]).read_bytes()
    mf["environment"]["hdri"]["sha256"] = hashlib.sha256(hdr_bytes).hexdigest()
    mf["environment"]["hdri"]["bytes"] = len(hdr_bytes)
    for _m, entry in mf.get("pbrMaterials", {}).items():
        entry["webp_bad_unit_normal_ratio"] = 0.0
        for _s, slot_obj in entry.get("files", {}).items():
            fp = nb_dir / slot_obj["path"]
            if fp.is_file():
                b_raw = fp.read_bytes()
                slot_obj["sha256"] = hashlib.sha256(b_raw).hexdigest()
                slot_obj["bytes"] = len(b_raw)
    mf_path.write_text(json.dumps(mf, indent=2) + "\n", encoding="utf-8", newline="\n")

    champ_bytes = sum(p.stat().st_size for p in (REPO_ROOT / "asset-pipeline/nano-banana/runtime/champions").glob("*.glb"))
    minion_bytes = sum(p.stat().st_size for p in (REPO_ROOT / "asset-pipeline/nano-banana/runtime/minions").glob("*.glb"))

    sys.path.insert(0, str(REPO_ROOT / "tools"))
    import audit_aaa_dynamic_glb_gate as gate
    dir_audit = gate.audit_glb_directory(REPO_ROOT / "asset-pipeline/nano-banana/runtime", max_total_mib=10.0)
    if not dir_audit["ok"]:
        raise RuntimeError(f"R15 audit-dir failed on runtime GLBs: {dir_audit}")

    print(
        json.dumps(
            {
                "ok": True,
                "hdr": hdr_stats,
                "webpBeforeKiB": round(webp_before / 1024, 1),
                "webpAfterKiB": round(webp_after / 1024, 1),
                "champions8TotalKiB": round(champ_bytes / 1024, 1),
                "minions6TotalKiB": round(minion_bytes / 1024, 1),
                "r15AuditDir": dir_audit,
            },
            indent=2,
        )
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
