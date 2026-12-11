#!/usr/bin/env python3
"""Zero-dependency local post-processing & gate CLI for Gemini Nano Banana 3A game assets."""
from __future__ import annotations

import argparse, bisect, json, math, re, struct, sys, tempfile, zlib
from pathlib import Path

PNG_SIG, KTX2_SIG = b"\x89PNG\r\n\x1a\n", b"\xabKTX 20\xbb\r\n\x1a\n"
MAX_FILE_BYTES, MAX_DIM, MAX_PBR_DIM, MAX_HDRI_HEIGHT = 64 << 20, 4096, 2048, 1024
KHR_DF_MODEL_ETC1S, KHR_DF_MODEL_UASTC = 163, 166
KHR_DF_TRANSFER_LINEAR, KHR_DF_TRANSFER_SRGB = 1, 2
_COMP_BYTES = {5120: 1, 5121: 1, 5122: 2, 5123: 2, 5125: 4, 5126: 4}
_TYPE_ARITY = {"SCALAR": 1, "VEC2": 2, "VEC3": 3, "VEC4": 4, "MAT2": 4, "MAT3": 9, "MAT4": 16}
_COLOR_TOKS = {"basecolor", "albedo", "diffuse", "color", "col", "emissive"}
_DATA_TOKS = {"normal", "nrm", "nor", "orm", "roughness", "rough", "rgh", "metallic", "metalness", "ao", "occlusion", "height", "disp"}


def _is_num(v: object) -> bool:
  return isinstance(v, (int, float)) and not isinstance(v, bool) and math.isfinite(float(v))


def _is_int(v: object) -> bool:
  return isinstance(v, int) and not isinstance(v, bool)


def _srgb_to_lin(c: int) -> float:
  v = c / 255.0
  return v / 12.92 if v <= 0.04045 else ((v + 0.055) / 1.055) ** 2.4


def _lin_to_srgb(v: float) -> int:
  v = max(0.0, min(1.0, v))
  s = 12.92 * v if v <= 0.0031308 else 1.055 * (v ** (1.0 / 2.4)) - 0.055
  return int(round(max(0.0, min(255.0, s * 255.0))))


_LUT_LIN = [_srgb_to_lin(i) for i in range(256)]


def _lin_srgb_floor(v: float) -> int:
  return max(0, min(255, bisect.bisect_right(_LUT_LIN, max(0.0, min(1.0, v))) - 1))


def _lin_srgb_ceil(v: float) -> int:
  return max(0, min(255, bisect.bisect_left(_LUT_LIN, max(0.0, min(1.0, v)))))


def _read_bounded(path: Path) -> bytes:
  if not path.is_file() or path.is_symlink():
    raise ValueError(f"NOT_A_REGULAR_FILE: {path.name}")
  if path.stat().st_size > MAX_FILE_BYTES:
    raise ValueError(f"FILE_TOO_LARGE: {path.name}")
  data = path.read_bytes()
  if len(data) > MAX_FILE_BYTES:
    raise ValueError(f"FILE_TOO_LARGE: {path.name}")
  return data


def _paeth(a: int, b: int, c: int) -> int:
  p = a + b - c
  pa, pb, pc = abs(p - a), abs(p - b), abs(p - c)
  return a if (pa <= pb and pa <= pc) else (b if pb <= pc else c)


def read_strict_png(path: Path) -> tuple[int, int, int, bytes, list[float]]:
  data = _read_bounded(path)
  if len(data) < 33 or data[:8] != PNG_SIG:
    raise ValueError("INVALID_PNG_SIGNATURE")
  pos, w, h, ch = 8, 0, 0, 0
  saw_ihdr = saw_iend = saw_srgb = idat_closed = False
  gama_u32: int | None = None
  idat_parts: list[bytes] = []
  forbidden = {b"iCCP", b"cICP", b"cHRM", b"sBIT", b"tRNS", b"PLTE"}
  while pos < len(data):
    if pos + 8 > len(data):
      raise ValueError("TRUNCATED_PNG_CHUNK")
    length, ctype = struct.unpack(">I4s", data[pos : pos + 8])
    end_d = pos + 8 + length
    if end_d + 4 > len(data):
      raise ValueError("TRUNCATED_PNG_PAYLOAD")
    payload = data[pos + 8 : end_d]
    if (zlib.crc32(ctype + payload) & 0xFFFFFFFF) != struct.unpack(">I", data[end_d : end_d + 4])[0]:
      raise ValueError("PNG_CRC_MISMATCH")
    if not saw_ihdr and ctype != b"IHDR":
      raise ValueError("PNG_MISSING_LEADING_IHDR")
    if idat_parts and ctype != b"IDAT":
      idat_closed = True
    if ctype == b"IHDR":
      if saw_ihdr or length != 13:
        raise ValueError("INVALID_PNG_IHDR")
      w, h, bd, ct, cm, fm, im = struct.unpack(">IIBBBBB", payload)
      if not (1 <= w <= MAX_DIM and 1 <= h <= MAX_DIM and bd == 8 and ct in (2, 6) and cm == 0 and fm == 0 and im == 0):
        raise ValueError("UNSUPPORTED_PNG_REQUIRE_8BIT_NONINTERLACED_RGB_OR_RGBA_LE_4096")
      ch, saw_ihdr = (3 if ct == 2 else 4), True
    elif ctype in forbidden:
      raise ValueError(f"UNSUPPORTED_PNG_COLOR_CHUNK: {ctype.decode('latin1')}")
    elif ctype == b"gAMA":
      if idat_parts or gama_u32 is not None or length != 4:
        raise ValueError("INVALID_PNG_GAMA")
      gama_u32 = struct.unpack(">I", payload)[0]
      if gama_u32 == 0:
        raise ValueError("ZERO_PNG_GAMA")
    elif ctype == b"sRGB":
      if idat_parts or saw_srgb or length != 1 or payload[0] not in (0, 1, 2, 3):
        raise ValueError("INVALID_PNG_SRGB")
      saw_srgb = True
    elif ctype == b"IDAT":
      if idat_closed:
        raise ValueError("NON_CONTIGUOUS_PNG_IDAT")
      idat_parts.append(payload)
    elif ctype == b"IEND":
      if length != 0 or end_d + 4 != len(data):
        raise ValueError("INVALID_PNG_IEND")
      saw_iend = True
      break
    elif (ctype[0] & 0x20) == 0:
      raise ValueError("UNKNOWN_CRITICAL_PNG_CHUNK")
    pos = end_d + 4

  if not (saw_ihdr and idat_parts and saw_iend):
    raise ValueError("INCOMPLETE_PNG_STREAM")
  row_b, exp_len = w * ch, h * (1 + w * ch)
  dec = zlib.decompressobj()
  try:
    raw = dec.decompress(b"".join(idat_parts), exp_len + 1)
  except zlib.error as exc:
    raise ValueError("CORRUPT_PNG_IDAT") from exc
  if not dec.eof or dec.unused_data or dec.unconsumed_tail or len(raw) != exp_len or dec.flush():
    raise ValueError("PNG_IDAT_LENGTH_MISMATCH")

  px = bytearray(h * row_b)
  for y in range(h):
    fo = y * (1 + row_b)
    filt, scan = raw[fo], raw[fo + 1 : fo + 1 + row_b]
    do, po = y * row_b, (y - 1) * row_b
    if filt == 0:
      px[do : do + row_b] = scan
    elif filt in (1, 2, 3, 4):
      for i in range(row_b):
        left = px[do + i - ch] if i >= ch else 0
        up = px[po + i] if y > 0 else 0
        ul = px[po + i - ch] if (y > 0 and i >= ch) else 0
        pred = left if filt == 1 else (up if filt == 2 else (((left + up) >> 1) if filt == 3 else _paeth(left, up, ul)))
        px[do + i] = (scan[i] + pred) & 0xFF
    else:
      raise ValueError(f"INVALID_PNG_FILTER: {filt}")

  if saw_srgb or gama_u32 is None:
    lut = _LUT_LIN
  elif gama_u32 == 100000:
    lut = [i / 255.0 for i in range(256)]
  elif 44000 <= gama_u32 <= 47000:
    lut = [(i / 255.0) ** (100000.0 / gama_u32) for i in range(256)]
  else:
    raise ValueError(f"UNSUPPORTED_PNG_GAMA: {gama_u32}")
  return w, h, ch, bytes(px), lut


def _png_chunk(ctype: bytes, payload: bytes) -> bytes:
  return struct.pack(">I4s", len(payload), ctype) + payload + struct.pack(">I", zlib.crc32(ctype + payload) & 0xFFFFFFFF)


def write_strict_png(path: Path, w: int, h: int, ch: int, pixels: bytes | bytearray, *, linear: bool) -> None:
  if ch not in (3, 4) or len(pixels) != w * h * ch:
    raise ValueError("INVALID_PNG_BUFFER_SIZE")
  ihdr = struct.pack(">IIBBBBB", w, h, 8, 2 if ch == 3 else 6, 0, 0, 0)
  cc = _png_chunk(b"gAMA", struct.pack(">I", 100000)) if linear else _png_chunk(b"sRGB", b"\x00")
  rb = w * ch
  raw = bytearray(h * (1 + rb))
  for y in range(h):
    raw[y * (1 + rb) + 1 : (y + 1) * (1 + rb)] = pixels[y * rb : (y + 1) * rb]
  path.parent.mkdir(parents=True, exist_ok=True)
  path.write_bytes(PNG_SIG + _png_chunk(b"IHDR", ihdr) + cc + _png_chunk(b"IDAT", zlib.compress(bytes(raw), 6)) + _png_chunk(b"IEND", b""))


def _periodic_blur(field: list[list[float]], rx: int, ry: int, passes: int = 2) -> list[list[float]]:
  h, w = len(field), len(field[0])
  rx, ry = min(w // 2, max(1, rx)), min(h // 2, max(1, ry))
  wx, wy = 2 * rx + 1, 2 * ry + 1
  cur = [r[:] for r in field]
  for _ in range(passes):
    hz = [[0.0] * w for _ in range(h)]
    for y in range(h):
      t, acc = cur[y] * 3, [0.0] * (3 * w + 1)
      for i, v in enumerate(t):
        acc[i + 1] = acc[i] + v
      for x in range(w):
        hz[y][x] = (acc[w + x + rx + 1] - acc[w + x - rx]) / wx
    for x in range(w):
      t, acc = [hz[y][x] for y in range(h)] * 3, [0.0] * (3 * h + 1)
      for i, v in enumerate(t):
        acc[i + 1] = acc[i] + v
      for y in range(h):
        cur[y][x] = (acc[h + y + ry + 1] - acc[h + y - ry]) / wy
  return cur


def _close_seam_h(rgb: list[list[list[float]]], band: int) -> None:
  h, w = len(rgb), len(rgb[0])
  bx = min(w // 3, max(1, band))
  for y in range(h):
    row = rgb[y]
    delta = [row[w - 1][c] - row[0][c] for c in range(3)]
    for d in range(bx):
      wt = 0.5 * (math.cos(0.5 * math.pi * d / bx) ** 2)
      for c in range(3):
        row[d][c] = max(0.0, row[d][c] + wt * delta[c])
      xr = w - 1 - d
      if xr != d:
        for c in range(3):
          row[xr][c] = max(0.0, row[xr][c] - wt * delta[c])


def _lum_stats(in_png: Path) -> tuple[int, int, float, float, float, float, float, float]:
  w, h, ch, px, lut = read_strict_png(in_png)
  if w < 8 or h < 8:
    raise ValueError("TARGET_LOOK_IMAGE_TOO_SMALL")
  n = w * h
  ys = [0.0] * n
  dark = white = 0
  for i in range(n):
    off = i * ch
    r8, g8, b8 = px[off], px[off + 1], px[off + 2]
    yv = 0.2126 * lut[r8] + 0.7152 * lut[g8] + 0.0722 * lut[b8]
    ys[i] = yv
    if yv < 0.005:
      dark += 1
    if r8 == 255 or g8 == 255 or b8 == 255:
      white += 1
  ys.sort()
  mean_y = sum(ys) / n
  rms = math.sqrt(sum((v - mean_y) ** 2 for v in ys) / n)
  return (
    w, h, ys[min(n - 1, int(0.05 * (n - 1)))], ys[min(n - 1, int(0.50 * (n - 1)))],
    ys[min(n - 1, int(0.95 * (n - 1)))], rms, dark / n, white / n,
  )


def analyze_target_look(
  target_png: Path, candidate_png: Path | None = None, *,
  min_rms_ratio: float = 0.55, max_black_washout: float = 0.12,
) -> dict[str, object]:
  if not (_is_num(min_rms_ratio) and _is_num(max_black_washout)
      and 0.1 <= min_rms_ratio <= 1.0 and 0.01 <= max_black_washout <= 0.5):
    raise ValueError("INVALID_TARGET_LOOK_PARAMS")
  tw, th, tp5, tp50, tp95, trms, tdark, twhite = _lum_stats(target_png)
  out: dict[str, object] = {
    "target_size": [tw, th], "p5_black_linear": round(tp5, 5), "p50_mid_linear": round(tp50, 5),
    "p95_high_linear": round(tp95, 5), "p95_to_p5_ratio": round(tp95 / max(1e-4, tp5), 3),
    "rms_contrast_linear": round(trms, 5), "crushed_black_ratio": round(tdark, 4),
    "clipped_white_ratio": round(twhite, 4),
  }
  if candidate_png is not None:
    cw, ch2, cp5, cp50, cp95, crms, cdark, cwhite = _lum_stats(candidate_png)
    viols: list[str] = []
    if crms < max(0.02, trms * min_rms_ratio):
      viols.append("CANDIDATE_LOW_CONTRAST_WASHOUT")
    if cp5 > max(max_black_washout, tp5 + 0.08):
      viols.append("CANDIDATE_ELEVATED_BLACK_FLOOR")
    if cdark > 0.45:
      viols.append("CANDIDATE_EXCESSIVE_CRUSHED_BLACKS")
    out["candidate"] = {
      "ok": not viols, "size": [cw, ch2], "p5_black_linear": round(cp5, 5),
      "p50_mid_linear": round(cp50, 5), "p95_high_linear": round(cp95, 5),
      "rms_contrast_linear": round(crms, 5), "crushed_black_ratio": round(cdark, 4),
      "clipped_white_ratio": round(cwhite, 4), "violations": viols,
    }
  return out


def derive_pbr_pack(
  in_png: Path, out_dir: Path, *, y_min: float = 0.016, y_max: float = 0.687,
  normal_strength: float = 2.2, base_roughness: float = 0.72, metallic_const: int = 0, flip_green: bool = False,
) -> dict[str, object]:
  if not (_is_num(y_min) and _is_num(y_max) and 0.005 <= y_min <= 0.070 and 0.15 <= y_max <= 0.95 and y_min < y_max):
    raise ValueError("INVALID_ALBEDO_LUMINANCE_BOUNDS")
  if not (_is_num(normal_strength) and _is_num(base_roughness) and _is_int(metallic_const) and isinstance(flip_green, bool)
      and 0.1 <= normal_strength <= 12.0 and 0.04 <= base_roughness <= 1.0 and 0 <= metallic_const <= 255):
    raise ValueError("INVALID_PBR_DERIVATION_PARAMS")
  w, h, ch, px, lut = read_strict_png(in_png)
  if w < 8 or h < 8 or w > MAX_PBR_DIM or h > MAX_PBR_DIM or (w % 4) != 0 or (h % 4) != 0:
    raise ValueError(f"PBR_DIMENSIONS_MUST_BE_MULTIPLE_OF_4_IN_8_TO_{MAX_PBR_DIM}: {w}x{h}")
  if ch == 4 and any(px[i] < 255 for i in range(3, len(px), 4)):
    raise ValueError("OPAQUE_PBR_SURFACE_CANNOT_CONTAIN_TRANSPARENCY")

  def _seam(buf: bytes | bytearray, st: int) -> float:
    sq = sum((float(buf[y * w * st + c]) - float(buf[(y * w + w - 1) * st + c])) ** 2 for y in range(h) for c in range(3))
    sq += sum((float(buf[x * st + c]) - float(buf[((h - 1) * w + x) * st + c])) ** 2 for x in range(w) for c in range(3))
    return math.sqrt(sq / max(1, 3 * (w + h)))

  raw_seam = _seam(px, ch)
  rgb = [[[lut[px[(y * w + x) * ch + c]] for c in range(3)] for x in range(w)] for y in range(h)]
  _close_seam_h(rgb, max(2, w // 12))
  by = min(h // 3, max(2, h // 12))
  for x in range(w):
    delta = [rgb[h - 1][x][c] - rgb[0][x][c] for c in range(3)]
    for d in range(by):
      wt = 0.5 * (math.cos(0.5 * math.pi * d / by) ** 2)
      for c in range(3):
        rgb[d][x][c] = max(0.0, rgb[d][x][c] + wt * delta[c])
      yr = h - 1 - d
      if yr != d:
        for c in range(3):
          rgb[yr][x][c] = max(0.0, rgb[yr][x][c] - wt * delta[c])

  yf = [[0.2126 * rgb[y][x][0] + 0.7152 * rgb[y][x][1] + 0.0722 * rgb[y][x][2] for x in range(w)] for y in range(h)]
  mean_y = max(1e-4, sum(sum(r) for r in yf) / (w * h))
  lf_y = _periodic_blur(yf, max(2, w // 16), max(2, h // 16), 2)

  alb_buf, dy = bytearray(w * h * 3), [[0.0] * w for _ in range(h)]
  c_dark = c_bright = 0
  for y in range(h):
    for x in range(w):
      rl, gl, bl = rgb[y][x]
      g = max(0.55, min(1.85, (mean_y / max(0.008, lf_y[y][x])) ** 0.65))
      rl, gl, bl = rl * g, gl * g, bl * g
      yc = 0.2126 * rl + 0.7152 * gl + 0.0722 * bl
      if yc < y_min:
        c_dark += 1
        rl, gl, bl = (rl * (y_min / yc), gl * (y_min / yc), bl * (y_min / yc)) if yc > 0.0 else (y_min, y_min, y_min)
      elif yc > y_max:
        c_bright += 1
        rl, gl, bl = rl * (y_max / yc), gl * (y_max / yc), bl * (y_max / yc)
      pk = max(rl, gl, bl)
      if pk > 1.0:
        rl, gl, bl = rl / pk, gl / pk, bl / pk
      qr, qg, qb = _lin_to_srgb(rl), _lin_to_srgb(gl), _lin_to_srgb(bl)
      qy = 0.2126 * _LUT_LIN[qr] + 0.7152 * _LUT_LIN[qg] + 0.0722 * _LUT_LIN[qb]
      if qy > y_max:
        qr, qg, qb = _lin_srgb_floor(rl), _lin_srgb_floor(gl), _lin_srgb_floor(bl)
      elif qy < y_min:
        qr, qg, qb = _lin_srgb_ceil(rl), _lin_srgb_ceil(gl), _lin_srgb_ceil(bl)
      alb_buf[(y * w + x) * 3 : (y * w + x + 1) * 3] = bytes((qr, qg, qb))
      dy[y][x] = 0.2126 * _LUT_LIN[qr] + 0.7152 * _LUT_LIN[qg] + 0.0722 * _LUT_LIN[qb]

  meso, micro = _periodic_blur(dy, max(1, w // 32), max(1, h // 32), 2), _periodic_blur(dy, max(1, w // 128), max(1, h // 128), 1)
  hmap = [[max(0.0, min(1.0, 0.5 + 3.0 * (0.65 * (dy[y][x] - micro[y][x]) + 0.35 * (dy[y][x] - meso[y][x])))) for x in range(w)] for y in range(h)]
  ao_ref = _periodic_blur(hmap, max(1, w // 64), max(1, h // 64), 2)
  nrm_buf, orm_buf, ys = bytearray(w * h * 3), bytearray(w * h * 3), (-1.0 if flip_green else 1.0)
  for y in range(h):
    ym, yp = (y - 1) % h, (y + 1) % h
    for x in range(w):
      xm, xp = (x - 1) % w, (x + 1) % w
      gx = ((3 * hmap[ym][xp] + 10 * hmap[y][xp] + 3 * hmap[yp][xp]) - (3 * hmap[ym][xm] + 10 * hmap[y][xm] + 3 * hmap[yp][xm])) / 32.0
      gy = ((3 * hmap[yp][xm] + 10 * hmap[yp][x] + 3 * hmap[yp][xp]) - (3 * hmap[ym][xm] + 10 * hmap[ym][x] + 3 * hmap[ym][xp])) / 32.0
      nx, ny, nz = -normal_strength * gx, ys * normal_strength * gy, 1.0
      inv = 1.0 / math.sqrt(nx * nx + ny * ny + nz * nz)
      cav = ao_ref[y][x] - hmap[y][x]
      ao = max(0.25, min(1.0, 1.0 - 2.4 * max(0.0, cav)))
      rgh = max(0.08, min(0.98, base_roughness + 0.45 * max(0.0, cav) - 0.30 * max(0.0, -cav) + 0.25 * math.sqrt(gx * gx + gy * gy)))
      off = (y * w + x) * 3
      nrm_buf[off : off + 3] = bytes((int(round((nx * inv * 0.5 + 0.5) * 255)), int(round((ny * inv * 0.5 + 0.5) * 255)), int(round(max(128.0, (nz * inv * 0.5 + 0.5) * 255)))))
      orm_buf[off : off + 3] = bytes((int(round(ao * 255)), int(round(rgh * 255)), metallic_const))

  stem = in_png.stem
  pa, pn, po = out_dir / f"{stem}_basecolor.png", out_dir / f"{stem}_normal.png", out_dir / f"{stem}_orm.png"
  write_strict_png(pa, w, h, 3, alb_buf, linear=False)
  write_strict_png(pn, w, h, 3, nrm_buf, linear=True)
  write_strict_png(po, w, h, 3, orm_buf, linear=True)
  manifest = {
    "asset_stem": stem, "resolution": [w, h], "normal_convention": "DirectX_-Y" if flip_green else "OpenGL_+Y",
    "raw_boundary_seam_rmse_u8": round(raw_seam, 4), "post_boundary_seam_rmse_u8": round(_seam(alb_buf, 3), 4),
    "clamped_dark_texels": c_dark, "clamped_bright_texels": c_bright,
    "toktx_commands": [
      f"toktx --t2 --genmipmap --encode etc1s --clevel 4 --qlevel 255 --assign_oetf srgb {stem}_basecolor.ktx2 {pa.name}",
      f"toktx --t2 --genmipmap --encode uastc --uastc_quality 4 --uastc_rdo_l 0.25 --uastc_rdo_d 65536 --zcmp 22 --assign_oetf linear --assign_primaries none {stem}_normal.ktx2 {pn.name}",
      f"toktx --t2 --genmipmap --encode uastc --uastc_quality 4 --uastc_rdo_l 0.50 --uastc_rdo_d 65536 --zcmp 22 --assign_oetf linear --assign_primaries none {stem}_orm.ktx2 {po.name}",
    ],
  }
  (out_dir / f"{stem}_pbr_manifest.json").write_text(json.dumps(manifest, indent=2) + "\n", encoding="utf-8")
  return manifest


def _float_to_rgbe(r: float, g: float, b: float) -> tuple[int, int, int, int]:
  v = max(r, g, b)
  if v < 1e-32:
    return (0, 0, 0, 0)
  m, e = math.frexp(v)
  sc, ee = (m * 256.0) / v, e + 128
  return (0, 0, 0, 0) if ee <= 0 else ((255, 255, 255, 255) if ee > 255 else (min(255, int(r * sc)), min(255, int(g * sc)), min(255, int(b * sc)), ee))


def _rgbe_to_float(er: int, eg: int, eb: int, ee: int) -> tuple[float, float, float]:
  if ee == 0:
    return (0.0, 0.0, 0.0)
  s = math.ldexp(1.0, ee - 136)
  return (er * s, eg * s, eb * s)


def _encode_rle_chan(chan: bytes) -> bytes:
  out, n, i = bytearray(), len(chan), 0
  while i < n:
    re_i = i + 1
    while re_i < n and (re_i - i) < 127 and chan[re_i] == chan[i]:
      re_i += 1
    if re_i - i >= 4:
      out.extend((128 + (re_i - i), chan[i]))
      i = re_i
    else:
      le = i + 1
      while le < n and (le - i) < 128 and not (le + 3 < n and chan[le] == chan[le + 1] == chan[le + 2] == chan[le + 3]):
        le += 1
      out.append(le - i)
      out.extend(chan[i:le])
      i = le
  return bytes(out)


def _decode_rle_hdr(data: bytes) -> tuple[int, int, list[tuple[int, int, int, int]]]:
  sep_idx = data.find(b"\n\n")
  if sep_idx < 0:
    raise ValueError("INVALID_RADIANCE_HEADER")
  sep = sep_idx + 2
  le = data.find(b"\n", sep)
  if le < 0:
    raise ValueError("INVALID_RADIANCE_HEADER")
  try:
    pts = data[sep:le].decode("ascii").split()
    if len(pts) != 4 or pts[0] != "-Y" or pts[2] != "+X":
      raise ValueError("INVALID_RADIANCE_HEADER")
    h, w = int(pts[1]), int(pts[3])
  except (UnicodeDecodeError, ValueError) as exc:
    raise ValueError("INVALID_RADIANCE_HEADER") from exc
  if not (8 <= w <= 0x7FFF and 1 <= h <= MAX_DIM):
    raise ValueError("UNSUPPORTED_RADIANCE_RLE_DIMENSIONS")
  pos, out = le + 1, []
  for _ in range(h):
    if pos + 4 > len(data) or data[pos] != 2 or data[pos + 1] != 2 or ((data[pos + 2] << 8) | data[pos + 3]) != w:
      raise ValueError("INVALID_RLE_SCANLINE")
    pos += 4
    scan, ptr = bytearray(4 * w), 0
    while ptr < 4 * w:
      if pos >= len(data):
        raise ValueError("TRUNCATED_RLE_STREAM")
      cnt = data[pos]
      pos += 1
      if cnt > 128:
        run = cnt - 128
        if pos >= len(data) or ptr + run > 4 * w:
          raise ValueError("INVALID_RLE_RUN")
        val = data[pos]
        pos += 1
        scan[ptr : ptr + run] = bytes((val,)) * run
        ptr += run
      else:
        if cnt == 0 or pos + cnt > len(data) or ptr + cnt > 4 * w:
          raise ValueError("INVALID_RLE_COUNT")
        scan[ptr : ptr + cnt] = data[pos : pos + cnt]
        ptr += cnt
        pos += cnt
    for x in range(w):
      out.append((scan[x], scan[x + w], scan[x + 2 * w], scan[x + 3 * w]))
  if pos != len(data):
    raise ValueError("TRAILING_HDR_BYTES")
  return w, h, out


def prepare_equirect_hdri(
  in_png: Path, out_hdr: Path, *, target_height: int | None = None, knee: float = 0.78, peak_ev: float = 8.0,
) -> dict[str, object]:
  if not (_is_num(knee) and _is_num(peak_ev) and 0.35 <= knee < 0.99 and 1.0 <= peak_ev <= 64.0):
    raise ValueError("INVALID_HDRI_PARAMS")
  wi, hi, ch, px, lut = read_strict_png(in_png)
  if wi < 16 or hi < 8 or wi > MAX_DIM or hi > MAX_PBR_DIM:
    raise ValueError("EQUIRECT_INPUT_OUT_OF_BOUNDS")
  ho = hi if target_height is None else target_height
  if not _is_int(ho) or ho < 8 or ho > MAX_HDRI_HEIGHT or (ho % 2) != 0:
    raise ValueError(f"INVALID_EQUIRECT_HEIGHT_REQUIRE_EVEN_8_TO_{MAX_HDRI_HEIGHT}")
  wo = 2 * ho
  src = [[[lut[px[(y * wi + x) * ch + c]] for c in range(3)] for x in range(wi)] for y in range(hi)]
  _close_seam_h(src, max(2, wi // 24))
  grid = [[[0.0, 0.0, 0.0] for _ in range(wo)] for _ in range(ho)]
  for y in range(ho):
    fy = ((y + 0.5) * hi / ho) - 0.5
    y0 = max(0, min(hi - 1, int(math.floor(fy))))
    y1, ty = min(hi - 1, y0 + 1), max(0.0, min(1.0, fy - y0))
    for x in range(wo):
      fx = ((x + 0.5) * wi / wo) - 0.5
      xf = int(math.floor(fx))
      tx = fx - xf
      x0, x1 = xf % wi, (xf + 1) % wi
      for c in range(3):
        grid[y][x][c] = (src[y0][x0][c] * (1 - tx) + src[y0][x1][c] * tx) * (1 - ty) + (src[y1][x0][c] * (1 - tx) + src[y1][x1][c] * tx) * ty

  _close_seam_h(grid, max(2, wo // 24))
  pb = max(2, ho // 16)
  for d in range(pb):
    wt = math.cos(0.5 * math.pi * d / pb) ** 2
    for yi in (d, ho - 1 - d):
      row = grid[yi]
      m = [sum(p[c] for p in row) / wo for c in range(3)]
      for x in range(wo):
        for c in range(3):
          row[x][c] = row[x][c] * (1.0 - wt) + m[c] * wt

  hdr = f"#?RADIANCE\nFORMAT=32-bit_rle_rgbe\nEXPOSURE=1.0\n\n-Y {ho} +X {wo}\n".encode("ascii")
  body, max_rad, boosted, span, extra = bytearray(), 0.0, 0, 1.0 - knee, peak_ev - 1.0
  shdr = bytes((2, 2, (wo >> 8) & 0xFF, wo & 0xFF))
  for y in range(ho):
    chans = (bytearray(wo), bytearray(wo), bytearray(wo), bytearray(wo))
    for x in range(wo):
      rl, gl, bl = grid[y][x]
      pk = max(rl, gl, bl)
      if pk > knee and extra > 0.0:
        boosted += 1
        t = min(1.0, (pk - knee) / span)
        s = (pk + extra * (t * t)) / pk
        rl, gl, bl = rl * s, gl * s, bl * s
      rgbe = _float_to_rgbe(rl, gl, bl)
      for c in range(4):
        chans[c][x] = rgbe[c]
      max_rad = max(max_rad, *_rgbe_to_float(*rgbe))
    body.extend(shdr)
    for cb in chans:
      body.extend(_encode_rle_chan(bytes(cb)))
  out_hdr.parent.mkdir(parents=True, exist_ok=True)
  out_hdr.write_bytes(hdr + bytes(body))
  return {"input_size": [wi, hi], "output_size": [wo, ho], "aspect_ratio": 2.0, "boosted_highlight_texels": boosted, "peak_linear_radiance": round(max_rad, 4), "output_hdr": out_hdr.name}


def slice_orthographic_turnaround(
  in_png: Path, out_dir: Path, *, expected_views: int = 3, canvas_size: int = 512,
  bg_threshold: float = 16.0, max_height_drift_pct: float = 12.0,
) -> dict[str, object]:
  if not (_is_int(expected_views) and _is_int(canvas_size) and _is_num(bg_threshold) and _is_num(max_height_drift_pct)
      and 2 <= expected_views <= 6 and 64 <= canvas_size <= 2048 and (canvas_size % 4) == 0
      and 1.0 <= bg_threshold <= 200.0 and 0.0 <= max_height_drift_pct <= 50.0):
    raise ValueError("INVALID_TURNAROUND_PARAMS")
  w, h, ch, px, _ = read_strict_png(in_png)
  if w < 64 or h < 32:
    raise ValueError("TURNAROUND_IMAGE_TOO_SMALL")
  bc = [(x, 0) for x in range(w)] + [(x, h - 1) for x in range(w)] + [(0, y) for y in range(1, h - 1)] + [(w - 1, y) for y in range(1, h - 1)]
  mid = len(bc) // 2
  bg = tuple(sorted(px[(y * w + x) * ch + c] for x, y in bc)[mid] for c in range(3))
  use_a = ch == 4 and sorted(px[(y * w + x) * ch + 3] for x, y in bc)[mid] < 16
  fg, col_fg = bytearray(w * h), [0] * w
  for y in range(h):
    for x in range(w):
      off = (y * w + x) * ch
      if (px[off + 3] >= 16) if use_a else (max(abs(px[off + c] - bg[c]) for c in range(3)) > bg_threshold):
        fg[y * w + x] = 1
        col_fg[x] += 1
  mc, mw, spans, ins, s0 = max(2, h // 128), max(8, w // 40), [], False, 0
  for x in range(w):
    if col_fg[x] >= mc and not ins:
      ins, s0 = True, x
    elif col_fg[x] < mc and ins:
      ins = False
      if x - s0 >= mw:
        spans.append((s0, x - 1))
  if ins and (w - s0) >= mw:
    spans.append((s0, w - 1))
  if len(spans) != expected_views:
    raise ValueError(f"TURNAROUND_VIEW_COUNT_MISMATCH: {len(spans)}")
  boxes = []
  for x0, x1 in spans:
    ys = [y for y in range(h) if any(fg[y * w + x] for x in range(x0, x1 + 1))]
    if len(ys) < 2:
      raise ValueError("EMPTY_TURNAROUND_VIEW")
    if x0 == 0 or x1 == w - 1 or ys[0] == 0 or ys[-1] == h - 1:
      raise ValueError("TURNAROUND_SILHOUETTE_CLIPPED_AT_CANVAS_EDGE")
    boxes.append((x0, ys[0], x1, ys[-1]))
  hs = [b[3] - b[1] + 1 for b in boxes]
  drift = ((max(hs) - min(hs)) / max(1.0, sum(hs) / len(hs))) * 100.0
  if drift > max_height_drift_pct:
    raise ValueError("ORTHO_HEIGHT_DRIFT_EXCEEDED")
  mrg = max(8, canvas_size // 10)
  avail = canvas_size - 2 * mrg
  max_aspect = max((b[2] - b[0] + 1) / (b[3] - b[1] + 1) for b in boxes)
  dh = max(8, min(avail, int(math.floor(avail / max(1.0, max_aspect)))))
  oy = (canvas_size - dh) // 2
  labels, outs, post_hs, post_y0s, post_y1s = ("front", "side", "back", "e1", "e2", "e3"), [], [], [], []
  for i, (x0, y0, x1, y1) in enumerate(boxes):
    bw, bh = x1 - x0 + 1, y1 - y0 + 1
    dw = max(1, int(round(bw * (dh / bh))))
    if dw > avail:
      raise ValueError("TURNAROUND_ASPECT_OVERFLOW")
    ox, buf = (canvas_size - dw) // 2, bytearray(canvas_size * canvas_size * 4)
    for dy in range(dh):
      sy = y0 if dy == 0 else (y1 if dy == dh - 1 else min(y1, max(y0, y0 + int((dy + 0.5) * bh / dh))))
      for dx in range(dw):
        sx = x0 if dx == 0 else (x1 if dx == dw - 1 else min(x1, max(x0, x0 + int((dx + 0.5) * bw / dw))))
        if fg[sy * w + sx]:
          so, do = (sy * w + sx) * ch, ((oy + dy) * canvas_size + (ox + dx)) * 4
          buf[do : do + 4] = bytes((px[so], px[so + 1], px[so + 2], px[so + 3] if use_a else 255))
    rys = [ry for ry in range(canvas_size) if any(buf[(ry * canvas_size + rx) * 4 + 3] > 0 for rx in range(canvas_size))]
    if not rys:
      raise ValueError("EMPTY_RENDERED_TURNAROUND_VIEW")
    ry0, ry1 = rys[0], rys[-1]
    post_y0s.append(ry0); post_y1s.append(ry1); post_hs.append(ry1 - ry0 + 1)
    fn = f"view_{i}_{labels[i]}.png"
    write_strict_png(out_dir / fn, canvas_size, canvas_size, 4, buf, linear=False)
    outs.append({"view": labels[i], "file": fn, "raw_bbox": [x0, y0, x1, y1], "aligned_y_span": [ry0, ry1], "rendered_size": [dw, ry1 - ry0 + 1]})
  measured_drift = max(max(post_hs) - min(post_hs), max(post_y0s) - min(post_y0s), max(post_y1s) - min(post_y1s))
  return {"input_size": [w, h], "canvas_size": canvas_size, "raw_height_drift_pct": round(drift, 3), "post_height_drift_px": measured_drift, "views": outs}

def _no_dup(pairs: list[tuple[str, object]]) -> dict[str, object]:
  d: dict[str, object] = {}
  for k, v in pairs:
    if k in d:
      raise ValueError(f"DUP_KEY:{k}")
    d[k] = v
  return d


def _infer_ktx2_role(stem: str) -> str:
  toks = [t for t in re.split(r"[^a-z0-9]+", stem.lower()) if t]
  for idx in range(len(toks) - 1, -1, -1):
    tk = toks[idx]
    if tk in _COLOR_TOKS:
      return "color"
    if tk in _DATA_TOKS or (idx == len(toks) - 1 and tk == "metal"):
      return "data"
  return "auto"


def audit_ktx2_or_glb(
  path: Path, *, usage: str = "auto", max_triangles: int = 50000, require_pbr_textures: bool = True, expect_alpha: bool = False,
) -> dict[str, object]:
  if not _is_int(max_triangles) or max_triangles < 1:
    raise ValueError("INVALID_MAX_TRIANGLES")
  data, suf, viols = _read_bounded(path), path.suffix.lower(), []
  if suf == ".ktx2":
    if len(data) < 104 or data[:12] != KTX2_SIG:
      return {"ok": False, "format": "ktx2", "violations": ["INVALID_KTX2_SIGNATURE"]}
    vk, _, pw, ph, _, _, _, lvls, sc = struct.unpack("<9I", data[12:48])
    doff, dlen = struct.unpack("<2I", data[48:56])
    if pw < 4 or ph < 4 or (pw % 4) != 0 or (ph % 4) != 0:
      viols.append(f"KTX2_NOT_4X4_BLOCK_ALIGNED:{pw}x{ph}")
    if doff < 80 + max(1, lvls) * 24 or dlen < 28 or doff + dlen > len(data):
      viols.append("INVALID_KTX2_DFD_BOUNDS")
      cm = cp = tf = -1
    else:
      dtot, w0, ver, bsz = struct.unpack("<2IHH", data[doff : doff + 12])
      if dtot != dlen or w0 != 0 or ver != 2 or bsz < 24 or 4 + bsz > dlen:
        viols.append("INVALID_KTX2_BASIC_DFD_HEADER")
      cm, cp, tf = data[doff + 12], data[doff + 13], data[doff + 14]
    role = usage if usage != "auto" else _infer_ktx2_role(path.stem)
    if role in ("normal", "orm", "data"):
      if tf != KHR_DF_TRANSFER_LINEAR:
        viols.append("DATA_MAP_MUST_BE_LINEAR")
      if cp != 0:
        viols.append("DATA_MAP_PRIMARIES_MUST_BE_UNSPECIFIED")
      if cm == KHR_DF_MODEL_ETC1S:
        viols.append("ETC1S_FORBIDDEN_ON_NORMAL_OR_ORM")
    elif role == "color" and tf != KHR_DF_TRANSFER_SRGB:
      viols.append("COLOR_MAP_MUST_BE_SRGB")
    return {"ok": not viols, "format": "ktx2", "role": role, "size": [pw, ph], "vk_format": vk, "supercompression": sc, "dfd_color_model": cm, "dfd_primaries": cp, "dfd_transfer": tf, "violations": viols}

  if suf == ".glb":
    if len(data) < 20:
      return {"ok": False, "format": "glb", "violations": ["TRUNCATED_GLB_HEADER"]}
    mg, ver, tlen = struct.unpack("<4sII", data[:12])
    if mg != b"glTF" or ver != 2 or tlen != len(data):
      return {"ok": False, "format": "glb", "violations": ["INVALID_GLB_HEADER"]}
    c0_len, c0_t = struct.unpack("<II", data[12:20])
    if c0_t != 0x4E4F534A or (c0_len % 4) != 0 or 20 + c0_len > len(data):
      return {"ok": False, "format": "glb", "violations": ["INVALID_GLB_JSON_CHUNK"]}
    try:
      gltf = json.loads(data[20 : 20 + c0_len].decode("utf-8"), parse_constant=lambda t: (_ for _ in ()).throw(ValueError(t)), parse_float=lambda t: float(t) if math.isfinite(float(t)) else (_ for _ in ()).throw(ValueError(t)), object_pairs_hook=_no_dup)
    except (UnicodeDecodeError, ValueError, RecursionError) as exc:
      return {"ok": False, "format": "glb", "violations": [f"INVALID_GLB_JSON:{type(exc).__name__}"]}
    if not isinstance(gltf, dict):
      return {"ok": False, "format": "glb", "violations": ["GLB_JSON_NOT_OBJECT"]}
    pos, bin_off, bin_len, has_bin = 20 + c0_len, 0, 0, False
    if pos < len(data):
      if pos + 8 > len(data):
        viols.append("TRUNCATED_GLB_BIN_HEADER")
      else:
        bl, bt = struct.unpack("<II", data[pos : pos + 8])
        if bt != 0x004E4942 or (bl % 4) != 0 or pos + 8 + bl != len(data):
          viols.append("INVALID_GLB_BIN_CHUNK")
        else:
          bin_off, bin_len, has_bin = pos + 8, bl, True
    bufs = gltf.get("buffers") if isinstance(gltf.get("buffers"), list) else []
    for bi, bobj in enumerate(bufs):
      if not isinstance(bobj, dict) or not _is_int(bobj.get("byteLength")) or bobj["byteLength"] < 0:
        viols.append(f"INVALID_BUFFER_DECLARATION:{bi}")
      elif bi == 0 and "uri" not in bobj and (not has_bin or bobj["byteLength"] > bin_len):
        viols.append("GLB_BUFFER0_EXCEEDS_BIN_CHUNK")
    bvs = gltf.get("bufferViews") if isinstance(gltf.get("bufferViews"), list) else []
    for i, bv in enumerate(bvs):
      if not isinstance(bv, dict):
        viols.append(f"INVALID_BUFFER_VIEW:{i}")
        continue
      bi, bo, bs = bv.get("buffer", -1), bv.get("byteOffset", 0), bv.get("byteLength", -1)
      if not (_is_int(bi) and _is_int(bo) and _is_int(bs) and 0 <= bi < len(bufs) and bo >= 0 and bs >= 0):
        viols.append(f"INVALID_BUFFER_VIEW_BOUNDS:{i}")
        continue
      bobj = bufs[bi] if isinstance(bufs[bi], dict) else {}
      blen = bobj.get("byteLength", -1)
      if _is_int(blen) and bo + bs > blen:
        viols.append(f"BUFFER_VIEW_EXCEEDS_BUFFER_LENGTH:{i}")
      if bi == 0 and "uri" not in bobj and (not has_bin or bo + bs > bin_len):
        viols.append(f"GLB_BIN_BUFFER_VIEW_OUT_OF_RANGE:{i}")
      if "byteStride" in bv and not (_is_int(bv["byteStride"]) and 4 <= bv["byteStride"] <= 252 and (bv["byteStride"] % 4) == 0):
        viols.append(f"INVALID_BUFFER_VIEW_STRIDE:{i}")

    accs = gltf.get("accessors") if isinstance(gltf.get("accessors"), list) else []
    for ai, acc in enumerate(accs):
      if not isinstance(acc, dict):
        viols.append(f"INVALID_ACCESSOR:{ai}")
        continue
      ct, atp, cnt, abo = acc.get("componentType"), acc.get("type"), acc.get("count"), acc.get("byteOffset", 0)
      if not (_is_int(ct) and ct in _COMP_BYTES and isinstance(atp, str) and atp in _TYPE_ARITY and _is_int(cnt) and cnt > 0 and _is_int(abo) and abo >= 0 and (abo % _COMP_BYTES[ct]) == 0):
        viols.append(f"INVALID_ACCESSOR_SCHEMA:{ai}")
        continue
      if "bufferView" in acc:
        abv = acc.get("bufferView")
        if not (_is_int(abv) and 0 <= abv < len(bvs) and isinstance(bvs[abv], dict)):
          viols.append(f"INVALID_ACCESSOR_BUFFER_VIEW:{ai}")
        else:
          esz = _COMP_BYTES[ct] * _TYPE_ARITY[atp]
          st = bvs[abv].get("byteStride")
          if st is not None and (not _is_int(st) or st < esz):
            viols.append(f"ACCESSOR_STRIDE_TOO_SMALL:{ai}")
          step = st if (_is_int(st) and st >= esz) else esz
          bvl = bvs[abv].get("byteLength", -1)
          if _is_int(bvl) and abo + (cnt - 1) * step + esz > bvl:
            viols.append(f"ACCESSOR_EXCEEDS_BUFFER_VIEW:{ai}")

    imgs = gltf.get("images") if isinstance(gltf.get("images"), list) else []
    for ii, im in enumerate(imgs):
      if not isinstance(im, dict):
        viols.append(f"INVALID_IMAGE:{ii}")
      elif "bufferView" in im and not (_is_int(im.get("bufferView")) and 0 <= im["bufferView"] < len(bvs)):
        viols.append(f"INVALID_IMAGE_BUFFER_VIEW:{ii}")
      elif "bufferView" not in im and not (isinstance(im.get("uri"), str) and im["uri"].strip()):
        viols.append(f"IMAGE_MISSING_SOURCE:{ii}")

    textures = gltf.get("textures") if isinstance(gltf.get("textures"), list) else []
    for ti, tx in enumerate(textures):
      if not isinstance(tx, dict):
        viols.append(f"INVALID_TEXTURE:{ti}")
        continue
      ext = tx.get("extensions") if isinstance(tx.get("extensions"), dict) else {}
      khr = ext.get("KHR_texture_basisu") if isinstance(ext.get("KHR_texture_basisu"), dict) else {}
      src_i = khr.get("source") if "source" in khr else tx.get("source")
      if not (_is_int(src_i) and 0 <= src_i < len(imgs)):
        viols.append(f"INVALID_TEXTURE_IMAGE_SOURCE:{ti}")

    mats = gltf.get("materials") if isinstance(gltf.get("materials"), list) else []
    meshes = gltf.get("meshes") if isinstance(gltf.get("meshes"), list) else []
    if not meshes:
      viols.append("GLB_CONTAINS_NO_MESHES")
    tris = 0
    for mi, mesh in enumerate(meshes):
      prims = mesh.get("primitives") if isinstance(mesh, dict) and isinstance(mesh.get("primitives"), list) else []
      if not prims:
        viols.append(f"EMPTY_MESH_PRIMITIVES:{mi}")
      for pi, pr in enumerate(prims):
        if not isinstance(pr, dict):
          viols.append(f"INVALID_PRIMITIVE:{mi},{pi}")
          continue
        if pr.get("mode", 4) != 4 or isinstance(pr.get("mode", 4), bool):
          viols.append(f"NON_TRIANGLE_MODE:{mi},{pi}")
          continue
        at = pr.get("attributes") if isinstance(pr.get("attributes"), dict) else {}
        pa_i, na_i = at.get("POSITION"), at.get("NORMAL")
        pos_cnt = 0
        if not (_is_int(pa_i) and 0 <= pa_i < len(accs) and isinstance(accs[pa_i], dict) and accs[pa_i].get("type") == "VEC3" and accs[pa_i].get("componentType") == 5126):
          viols.append(f"INVALID_OR_MISSING_POSITION:{mi},{pi}")
        else:
          pc = accs[pa_i].get("count", 0)
          pos_cnt = pc if _is_int(pc) and pc > 0 else 0
        if not (_is_int(na_i) and 0 <= na_i < len(accs) and isinstance(accs[na_i], dict) and accs[na_i].get("type") == "VEC3" and accs[na_i].get("componentType") == 5126 and (not pos_cnt or accs[na_i].get("count") == pos_cnt)):
          viols.append(f"INVALID_OR_MISSING_NORMAL:{mi},{pi}")
        if require_pbr_textures:
          ta_i = at.get("TEXCOORD_0")
          if not (_is_int(ta_i) and 0 <= ta_i < len(accs) and isinstance(accs[ta_i], dict) and accs[ta_i].get("type") == "VEC2" and (not pos_cnt or accs[ta_i].get("count") == pos_cnt)):
            viols.append(f"INVALID_OR_MISSING_TEXCOORD_0:{mi},{pi}")
        if "material" in pr:
          pm = pr.get("material")
          if not (_is_int(pm) and 0 <= pm < len(mats)):
            viols.append(f"INVALID_PRIMITIVE_MATERIAL:{mi},{pi}")
        elif require_pbr_textures:
          viols.append(f"MISSING_PRIMITIVE_MATERIAL:{mi},{pi}")
        if "indices" in pr:
          ia = pr.get("indices")
          if not (_is_int(ia) and 0 <= ia < len(accs) and isinstance(accs[ia], dict) and accs[ia].get("type") == "SCALAR" and accs[ia].get("componentType") in (5121, 5123, 5125)):
            viols.append(f"INVALID_INDICES_ACCESSOR:{mi},{pi}")
          else:
            icv = accs[ia].get("count", 0)
            if not (_is_int(icv) and icv > 0 and (icv % 3) == 0):
              viols.append(f"NON_MULTIPLE_OF_3_TRIANGLES:{mi},{pi}")
            else:
              tris += icv // 3
              ibv_i, ibo, ict = accs[ia].get("bufferView"), accs[ia].get("byteOffset", 0), accs[ia].get("componentType")
              max_scan = min(max_triangles * 3, 300000)
              if (pos_cnt > 0 and has_bin and icv <= max_scan and len(bufs) > 0 and isinstance(bufs[0], dict) and "uri" not in bufs[0]
                  and _is_int(ibv_i) and 0 <= ibv_i < len(bvs) and isinstance(bvs[ibv_i], dict) and _is_int(ibo) and ibo >= 0):
                bv0 = bvs[ibv_i]
                bvo, raw_st, csz = bv0.get("byteOffset", 0), bv0.get("byteStride"), _COMP_BYTES[ict]
                ist = raw_st if (_is_int(raw_st) and csz <= raw_st <= 252 and (raw_st % 4) == 0) else (csz if raw_st is None else -1)
                if bv0.get("buffer") == 0 and _is_int(bvo) and bvo >= 0 and ist >= csz:
                  base = bin_off + bvo + ibo
                  end_b = base + (icv - 1) * ist + csz
                  if base >= bin_off and end_b <= bin_off + bin_len:
                    fmt = "<B" if ict == 5121 else ("<H" if ict == 5123 else "<I")
                    if any(struct.unpack_from(fmt, data, base + k * ist)[0] >= pos_cnt for k in range(icv)):
                      viols.append(f"INDEX_VALUE_OUT_OF_RANGE:{mi},{pi}")
        elif pos_cnt > 0:
          if (pos_cnt % 3) != 0:
            viols.append(f"NON_MULTIPLE_OF_3_TRIANGLES:{mi},{pi}")
          else:
            tris += pos_cnt // 3
    if tris <= 0:
      viols.append("ZERO_TRIANGLES")
    elif tris > max_triangles:
      viols.append(f"TRIANGLE_BUDGET_EXCEEDED:{tris}")
    if require_pbr_textures and not mats:
      viols.append("MISSING_PBR_MATERIALS")

    def _valid_tex(t: object) -> bool:
      return isinstance(t, dict) and _is_int(t.get("index")) and 0 <= int(t["index"]) < len(textures)

    for mi, mat in enumerate(mats):
      if not isinstance(mat, dict):
        viols.append(f"INVALID_MATERIAL:{mi}")
        continue
      pbr = mat.get("pbrMetallicRoughness") if isinstance(mat.get("pbrMetallicRoughness"), dict) else {}
      if require_pbr_textures:
        if not _valid_tex(pbr.get("baseColorTexture")):
          viols.append(f"UNTEXTURED_TOY_MATERIAL_FORBIDDEN:{mi}")
        has_mr = _valid_tex(pbr.get("metallicRoughnessTexture"))
        has_nm = _valid_tex(mat.get("normalTexture"))
        if "metallicRoughnessTexture" in pbr and not has_mr:
          viols.append(f"INVALID_MR_TEXTURE_INDEX:{mi}")
        if "normalTexture" in mat and not has_nm:
          viols.append(f"INVALID_NORMAL_TEXTURE_INDEX:{mi}")
        if not (has_mr or has_nm):
          viols.append(f"FLAT_STICKER_MISSING_NORMAL_AND_MR:{mi}")
      if expect_alpha and mat.get("alphaMode", "OPAQUE") == "OPAQUE":
        viols.append(f"TRELLIS_OPAQUE_ALPHA_TRAP:{mi}")
    return {"ok": not viols, "format": "glb", "meshes": len(meshes), "materials": len(mats), "triangles": tris, "violations": viols}
  raise ValueError(f"UNSUPPORTED_AUDIT_EXTENSION: {suf}")


def _mk_ktx2(w: int, h: int, cm: int, tf: int, cp: int = 0) -> bytes:
  blk = bytearray(24)
  struct.pack_into("<IHHBBBB", blk, 0, 0, 2, 24, cm, cp, tf, 0)
  dfd = struct.pack("<I", 28) + bytes(blk)
  return KTX2_SIG + struct.pack("<9I", 0, 1, w, h, 0, 0, 1, 1, 0) + struct.pack("<2I2I2Q", 104, 28, 0, 0, 0, 0) + struct.pack("<3Q", 132, 16, 16) + dfd + (b"\x00" * 16)


def _mk_glb(obj: dict[str, object], bp: bytes = b"\x00" * 64) -> bytes:
  jb = json.dumps(obj, separators=(",", ":")).encode("utf-8")
  jb += b" " * ((4 - len(jb) % 4) % 4)
  bb = bp + b"\x00" * ((4 - len(bp) % 4) % 4)
  return struct.pack("<4sII", b"glTF", 2, 28 + len(jb) + len(bb)) + struct.pack("<II", len(jb), 0x4E4F534A) + jb + struct.pack("<II", len(bb), 0x004E4942) + bb


def run_selftest() -> dict[str, object]:
  with tempfile.TemporaryDirectory() as td:
    b = Path(td)
    tl_ok, tl_wash = bytearray(32 * 18 * 3), bytearray([148] * (32 * 18 * 3))
    for y in range(18):
      for x in range(32):
        v = 18 if x < 10 else (238 if x > 25 else 96 + (y * 3))
        tl_ok[(y * 32 + x) * 3 : (y * 32 + x + 1) * 3] = bytes((v, max(0, v - 6), max(0, v - 12)))
    ptl, pwash = b / "target.png", b / "wash.png"
    write_strict_png(ptl, 32, 18, 3, tl_ok, linear=False)
    write_strict_png(pwash, 32, 18, 3, tl_wash, linear=False)
    mtl = analyze_target_look(ptl, pwash)
    if mtl["candidate"]["ok"] or "CANDIDATE_LOW_CONTRAST_WASHOUT" not in mtl["candidate"]["violations"]:
      raise AssertionError(f"target-look washout gate failed: {mtl}")

    alb = bytearray(32 * 32 * 3)
    for y in range(32):
      for x in range(32):
        v = max(0, min(255, 10 if (x < 6 and y < 6) else int(85 + 55 * (x / 31.0) + 30 * math.sin(0.5 * x) * math.cos(0.5 * y))))
        alb[(y * 32 + x) * 3 : (y * 32 + x + 1) * 3] = bytes((v, max(0, v - 8), max(0, v - 14)))
    pa = b / "tile.png"
    write_strict_png(pa, 32, 32, 3, alb, linear=False)
    mp = derive_pbr_pack(pa, b / "pbr")
    if not (mp["post_boundary_seam_rmse_u8"] < mp["raw_boundary_seam_rmse_u8"] * 0.25):
      raise AssertionError("seam closure failed")
    _, _, _, npx, _ = read_strict_png(b / "pbr" / "tile_normal.png")
    for i in range(0, len(npx), 3):
      nx, ny, nz = (npx[i] / 255.0) * 2 - 1, (npx[i + 1] / 255.0) * 2 - 1, (npx[i + 2] / 255.0) * 2 - 1
      if abs(math.sqrt(nx * nx + ny * ny + nz * nz) - 1.0) > 0.05 or nz <= 0.0:
        raise AssertionError("bad normal")

    rgbe_rt = _rgbe_to_float(*_float_to_rgbe(8.0, 4.0, 2.0))
    if abs(rgbe_rt[0] - 8.0) > 0.08 or abs(rgbe_rt[1] - 4.0) > 0.04:
      raise AssertionError(f"RGBE 256-scale roundtrip mismatch: {rgbe_rt}")

    sky = bytearray(44 * 18 * 3)
    for y in range(18):
      for x in range(44):
        s = 255 if (abs(x - 20) <= 2 and abs(y - 7) <= 1) else 0
        sky[(y * 44 + x) * 3 : (y * 44 + x + 1) * 3] = bytes((min(255, s or (60 + x * 2 + ((x * 37) % 19 if y in (0, 17) else 0))), min(255, s or (80 + y * 4)), min(255, s or (120 + y * 3))))
    ps, ph = b / "sky.png", b / "env.hdr"
    write_strict_png(ps, 44, 18, 3, sky, linear=False)
    mh = prepare_equirect_hdri(ps, ph, target_height=16, knee=0.78, peak_ev=8.0)
    dw, dh, rpx = _decode_rle_hdr(ph.read_bytes())
    if [dw, dh] != [32, 16] or mh["peak_linear_radiance"] < 6.0 or len({rpx[x] for x in range(32)}) != 1 or len({rpx[15 * 32 + x] for x in range(32)}) != 1:
      raise AssertionError("hdri RLE check failed")
    try:
      _decode_rle_hdr(b"#?RADIANCE\n\n-Y 1 +X 8\n\x02\x02\x00\x08\xff\x7f")
      raise AssertionError("corrupt RLE run overflow accepted")
    except ValueError:
      pass

    ta = bytearray([128] * (180 * 64 * 3))
    for x0, y0, x1, y1 in ((16, 14, 48, 50), (74, 15, 102, 50), (128, 13, 160, 50)):
      for y in range(y0, y1 + 1):
        for x in range(x0, x1 + 1):
          ta[(y * 180 + x) * 3 : (y * 180 + x + 1) * 3] = bytes((72, 84, 64))
    pt = b / "ta.png"
    write_strict_png(pt, 180, 64, 3, ta, linear=False)
    mt = slice_orthographic_turnaround(pt, b / "ortho", canvas_size=64)
    if mt["post_height_drift_px"] != 0 or len(mt["views"]) != 3:
      raise AssertionError("ortho slice failed")

    for fn in (
      lambda: analyze_target_look(ptl, min_rms_ratio=float("nan")),
      lambda: derive_pbr_pack(pa, b / "p2", y_min=float("nan")),
      lambda: prepare_equirect_hdri(ps, ph, knee=float("nan")),
      lambda: slice_orthographic_turnaround(pt, b / "o2", max_height_drift_pct=float("nan")),
    ):
      try:
        fn()
        raise AssertionError("NaN accepted")
      except ValueError:
        pass

    kok, kbad, kcol = b / "ok_normal.ktx2", b / "bad_normal.ktx2", b / "metal_plate_basecolor.ktx2"
    kok.write_bytes(_mk_ktx2(64, 64, KHR_DF_MODEL_UASTC, KHR_DF_TRANSFER_LINEAR, 0))
    kbad.write_bytes(_mk_ktx2(64, 64, KHR_DF_MODEL_ETC1S, KHR_DF_TRANSFER_SRGB, 1))
    kcol.write_bytes(_mk_ktx2(64, 64, KHR_DF_MODEL_ETC1S, KHR_DF_TRANSFER_SRGB, 1))
    if not audit_ktx2_or_glb(kok)["ok"] or audit_ktx2_or_glb(kbad)["ok"] or not audit_ktx2_or_glb(kcol)["ok"]:
      raise AssertionError("ktx2 gate or metal_plate_basecolor role classification failed")

    vbuf = struct.pack("<3H2x", 0, 1, 2) + struct.pack("<9f", 0, 0, 0, 1, 0, 0, 0, 1, 0) + struct.pack("<9f", 0, 0, 1, 0, 0, 1, 0, 0, 1) + struct.pack("<6f", 0, 0, 1, 0, 0, 1)
    gok, gtoy = b / "ok.glb", b / "toy.glb"
    gok.write_bytes(_mk_glb({
      "asset": {"version": "2.0"}, "buffers": [{"byteLength": len(vbuf)}],
      "bufferViews": [
        {"buffer": 0, "byteOffset": 0, "byteLength": 6},
        {"buffer": 0, "byteOffset": 8, "byteLength": 36},
        {"buffer": 0, "byteOffset": 44, "byteLength": 36},
        {"buffer": 0, "byteOffset": 80, "byteLength": 24},
      ],
      "accessors": [
        {"bufferView": 0, "componentType": 5123, "count": 3, "type": "SCALAR"},
        {"bufferView": 1, "componentType": 5126, "count": 3, "type": "VEC3"},
        {"bufferView": 2, "componentType": 5126, "count": 3, "type": "VEC3"},
        {"bufferView": 3, "componentType": 5126, "count": 3, "type": "VEC2"},
      ],
      "images": [{"uri": "bc.png"}, {"uri": "orm.png"}, {"uri": "nrm.png"}],
      "textures": [{"source": 0}, {"source": 1}, {"source": 2}],
      "materials": [{"alphaMode": "MASK", "pbrMetallicRoughness": {"baseColorTexture": {"index": 0}, "metallicRoughnessTexture": {"index": 1}}, "normalTexture": {"index": 2}}],
      "meshes": [{"primitives": [{"attributes": {"POSITION": 1, "NORMAL": 2, "TEXCOORD_0": 3}, "indices": 0, "material": 0}]}],
    }, bp=vbuf))
    bad_ibuf = struct.pack("<3H2x", 0, 1, 9) + (b"\x00" * 56)
    gtoy.write_bytes(_mk_glb({
      "asset": {"version": "2.0"}, "buffers": [{"byteLength": 64}],
      "bufferViews": [{"buffer": 0, "byteOffset": 0, "byteLength": 128}, {"buffer": 0, "byteOffset": 0, "byteLength": 6}],
      "accessors": [{"bufferView": 0, "componentType": 5126, "count": 3, "type": "VEC3"}, {"bufferView": 1, "componentType": 5123, "count": 3, "type": "SCALAR"}],
      "textures": [{"source": 9}],
      "materials": [{"alphaMode": "OPAQUE", "pbrMetallicRoughness": {"baseColorFactor": [0.2, 0.8, 0.2, 1.0]}}],
      "meshes": [{"primitives": [{"attributes": {"POSITION": 0}, "indices": 1}]}],
    }, bp=bad_ibuf))
    rt = audit_ktx2_or_glb(gtoy, expect_alpha=True)
    if not audit_ktx2_or_glb(gok, expect_alpha=True)["ok"] or rt["ok"] or "INDEX_VALUE_OUT_OF_RANGE:0,0" not in rt["violations"] or "INVALID_TEXTURE_IMAGE_SOURCE:0" not in rt["violations"]:
      raise AssertionError(f"glb gate failed: {rt}")
    gcrash = b / "crash.glb"
    gcrash.write_bytes(_mk_glb({"asset": {"version": "2.0"}, "buffers": [], "bufferViews": [{"buffer": 0, "byteOffset": None, "byteLength": 6, "byteStride": 0}], "accessors": [{"bufferView": 0, "componentType": 5126, "count": 3, "type": "VEC3"}, {"bufferView": 0, "componentType": 5123, "count": 3000000, "byteOffset": None, "type": "SCALAR"}], "meshes": [{"primitives": [{"attributes": {"POSITION": 0, "NORMAL": 0, "TEXCOORD_0": 0}, "indices": 1}]}]}))
    if audit_ktx2_or_glb(gcrash)["ok"]:
      raise AssertionError("malformed crash glb accepted")
    wta = bytearray([128] * (260 * 64 * 3))
    for x0, y0, x1, y1 in ((10, 20, 74, 44), (96, 19, 160, 44), (182, 20, 246, 44)):
      for y in range(y0, y1 + 1):
        for x in range(x0, x1 + 1):
          wta[(y * 260 + x) * 3 : (y * 260 + x + 1) * 3] = bytes((68, 82, 92))
    pwt = b / "wide_ta.png"
    write_strict_png(pwt, 260, 64, 3, wta, linear=False)
    mwt = slice_orthographic_turnaround(pwt, b / "ortho_w", canvas_size=64)
    rw, rh = mwt["views"][0]["rendered_size"]
    if mwt["post_height_drift_px"] != 0 or abs((rw / rh) - (65.0 / 25.0)) > 0.15:
      raise AssertionError(f"wide ortho aspect squashed: {mwt}")
  return {"selftest": "NANO_BANANA_AAA_PIPELINE_OK"}


def main(argv: list[str] | None = None) -> int:
  ap = argparse.ArgumentParser(description=__doc__, allow_abbrev=False)
  ap.add_argument("--selftest", action="store_true")
  sub = ap.add_subparsers(dest="cmd")
  p0 = sub.add_parser("target-look", allow_abbrev=False)
  p0.add_argument("target_png", type=Path); p0.add_argument("--candidate", type=Path, default=None)
  p0.add_argument("--min-rms-ratio", type=float, default=0.55); p0.add_argument("--max-black-washout", type=float, default=0.12)
  p1 = sub.add_parser("pbr-derive", allow_abbrev=False)
  p1.add_argument("in_png", type=Path); p1.add_argument("out_dir", type=Path)
  p1.add_argument("--y-min", type=float, default=0.016); p1.add_argument("--y-max", type=float, default=0.687)
  p1.add_argument("--normal-strength", type=float, default=2.2); p1.add_argument("--base-roughness", type=float, default=0.72)
  p1.add_argument("--metallic", type=int, default=0); p1.add_argument("--flip-green", action="store_true")
  p2 = sub.add_parser("hdri-prepare", allow_abbrev=False)
  p2.add_argument("in_png", type=Path); p2.add_argument("out_hdr", type=Path)
  p2.add_argument("--height", type=int, default=None); p2.add_argument("--knee", type=float, default=0.78); p2.add_argument("--peak-ev", type=float, default=8.0)
  p3 = sub.add_parser("ortho-slice", allow_abbrev=False)
  p3.add_argument("in_png", type=Path); p3.add_argument("out_dir", type=Path)
  p3.add_argument("--views", type=int, default=3); p3.add_argument("--canvas-size", type=int, default=512)
  p3.add_argument("--bg-threshold", type=float, default=16.0); p3.add_argument("--max-drift-pct", type=float, default=12.0)
  p4 = sub.add_parser("gate-audit", allow_abbrev=False)
  p4.add_argument("target", type=Path); p4.add_argument("--usage", choices=("auto", "color", "normal", "orm", "data"), default="auto")
  p4.add_argument("--max-triangles", type=int, default=50000); p4.add_argument("--allow-untextured", action="store_true"); p4.add_argument("--expect-alpha", action="store_true")

  args = ap.parse_args(argv)
  if args.selftest and args.cmd is not None:
    print("ERROR: --selftest cannot be combined with a subcommand", file=sys.stderr)
    return 2
  try:
    if args.selftest:
      print(json.dumps(run_selftest(), ensure_ascii=False))
      return 0
    if args.cmd == "target-look":
      res0 = analyze_target_look(args.target_png, args.candidate, min_rms_ratio=args.min_rms_ratio, max_black_washout=args.max_black_washout)
      print(json.dumps(res0, ensure_ascii=False, indent=2))
      return 0 if ("candidate" not in res0 or res0["candidate"]["ok"]) else 1
    if args.cmd == "pbr-derive":
      print(json.dumps(derive_pbr_pack(args.in_png, args.out_dir, y_min=args.y_min, y_max=args.y_max, normal_strength=args.normal_strength, base_roughness=args.base_roughness, metallic_const=args.metallic, flip_green=args.flip_green), ensure_ascii=False, indent=2))
      return 0
    if args.cmd == "hdri-prepare":
      print(json.dumps(prepare_equirect_hdri(args.in_png, args.out_hdr, target_height=args.height, knee=args.knee, peak_ev=args.peak_ev), ensure_ascii=False, indent=2))
      return 0
    if args.cmd == "ortho-slice":
      print(json.dumps(slice_orthographic_turnaround(args.in_png, args.out_dir, expected_views=args.views, canvas_size=args.canvas_size, bg_threshold=args.bg_threshold, max_height_drift_pct=args.max_drift_pct), ensure_ascii=False, indent=2))
      return 0
    if args.cmd == "gate-audit":
      res = audit_ktx2_or_glb(args.target, usage=args.usage, max_triangles=args.max_triangles, require_pbr_textures=not args.allow_untextured, expect_alpha=args.expect_alpha)
      print(json.dumps(res, ensure_ascii=False, indent=2))
      return 0 if res["ok"] else 1
    ap.print_usage(sys.stderr)
    return 2
  except (ValueError, OSError, AssertionError) as exc:
    print(f"PIPELINE_ERROR: {exc}", file=sys.stderr)
    return 1


if __name__ == "__main__":
  raise SystemExit(main())
