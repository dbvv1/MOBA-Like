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
_TRADEMARK_RE = re.compile(
  r"(?:^|[^a-z0-9])(trademark|brand_logo|car_logo|logo_badge|badge_logo|emblem|hood_ornament|license_plate|number_plate|reg_plate|manufacturer_badge)(?:$|[^a-z0-9])",
  re.I,
)
_COMP_FMT = {5120: "b", 5121: "B", 5122: "h", 5123: "H", 5125: "I", 5126: "f"}


def _dequant_comp(raw: float, ct: int, norm: bool) -> float:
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


def decode_meshopt_buffer(src: bytes, count: int, stride: int, mode: str, flt: str = "NONE") -> bytes:
  if count <= 0 or stride <= 0 or count * stride > MAX_FILE_BYTES:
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
          c_i = nxt
          nxt = (nxt + 1) & 0xFFFFFFFF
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
        if z_c == 0:
          b_i = nxt; nxt = (nxt + 1) & 0xFFFFFFFF
        else:
          b_i = _gv(z_c - 1)
        if w_c == 0:
          c_i = nxt; nxt = (nxt + 1) & 0xFFFFFFFF
        else:
          c_i = _gv(w_c - 1)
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
        if lo == 14:
          a = nxt; nxt = (nxt + 1) & 0xFFFFFFFF
        else:
          a = _dec_idx()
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


_EXT_TEX_SLOTS: dict[str, tuple[str, ...]] = {
  "KHR_materials_clearcoat": ("clearcoatTexture", "clearcoatRoughnessTexture", "clearcoatNormalTexture"),
  "KHR_materials_specular": ("specularTexture", "specularColorTexture"),
  "KHR_materials_sheen": ("sheenColorTexture", "sheenRoughnessTexture"),
  "KHR_materials_transmission": ("transmissionTexture",),
  "KHR_materials_volume": ("thicknessTexture",),
  "KHR_materials_iridescence": ("iridescenceTexture", "iridescenceThicknessTexture"),
  "KHR_materials_anisotropy": ("anisotropyTexture",),
}


def _all_mat_tinfos(mat_obj: dict[str, object]) -> list[dict[str, object]]:
  pbr_m = mat_obj.get("pbrMetallicRoughness") if isinstance(mat_obj.get("pbrMetallicRoughness"), dict) else {}
  out_t: list[dict[str, object]] = []
  for ti in (pbr_m.get("baseColorTexture"), pbr_m.get("metallicRoughnessTexture"), mat_obj.get("normalTexture"), mat_obj.get("occlusionTexture"), mat_obj.get("emissiveTexture")):
    if isinstance(ti, dict):
      out_t.append(ti)
  exts_m = mat_obj.get("extensions") if isinstance(mat_obj.get("extensions"), dict) else {}
  for ext_nm, s_names in _EXT_TEX_SLOTS.items():
    ed = exts_m.get(ext_nm)
    if isinstance(ed, dict):
      for sn in s_names:
        te = ed.get(sn)
        if isinstance(te, dict):
          out_t.append(te)
  return out_t


def _sniff_img_dims(blob: bytes) -> tuple[int, int] | None:
  if len(blob) >= 24 and blob[:8] == PNG_SIG and blob[12:16] == b"IHDR":
    w, h = struct.unpack_from(">II", blob, 16)
    return (w, h) if w > 0 and h > 0 else None
  if len(blob) >= 25 and blob[:4] == b"RIFF" and blob[8:12] == b"WEBP":
    ck = blob[12:16]
    if ck == b"VP8 " and len(blob) >= 30 and blob[23:26] == b"\x9d\x01\x2a":
      w, h = struct.unpack_from("<H", blob, 26)[0] & 0x3FFF, struct.unpack_from("<H", blob, 28)[0] & 0x3FFF
      return (w, h) if w > 0 and h > 0 else None
    if ck == b"VP8L" and blob[20] == 0x2F:
      bits = struct.unpack_from("<I", blob, 21)[0]
      return ((bits & 0x3FFF) + 1, ((bits >> 14) & 0x3FFF) + 1)
    if ck == b"VP8X" and len(blob) >= 30:
      return (int.from_bytes(blob[24:27], "little") + 1, int.from_bytes(blob[27:30], "little") + 1)
    return None
  if len(blob) >= 4 and blob[:2] == b"\xff\xd8":
    pos, sof_s = 2, {0xC0, 0xC1, 0xC2, 0xC3, 0xC5, 0xC6, 0xC7, 0xC9, 0xCA, 0xCB, 0xCD, 0xCE, 0xCF}
    while pos + 1 < len(blob):
      if blob[pos] != 0xFF:
        return None
      while pos < len(blob) and blob[pos] == 0xFF:
        pos += 1
      if pos >= len(blob):
        break
      mk = blob[pos]; pos += 1
      if mk in (0xD8, 0xD9, 0x01) or 0xD0 <= mk <= 0xD7:
        continue
      if pos + 2 > len(blob):
        return None
      sl = struct.unpack_from(">H", blob, pos)[0]
      if sl < 2 or pos + sl > len(blob):
        return None
      if mk in sof_s and sl >= 7:
        h, w = struct.unpack_from(">HH", blob, pos + 3)
        return (w, h) if w > 0 and h > 0 else None
      pos += sl
    return None
  if len(blob) >= 28 and blob[:12] == KTX2_SIG:
    w, h = struct.unpack_from("<II", blob, 20)
    return (w, h) if w > 0 and h > 0 else None
  return None


def _m4_id() -> list[list[float]]:
  return [[1.0 if r == c else 0.0 for c in range(4)] for r in range(4)]


def _m4_mul(a: list[list[float]], b: list[list[float]]) -> list[list[float]]:
  return [[sum(a[r][k] * b[k][c] for k in range(4)) for c in range(4)] for r in range(4)]


def _aniso_3x3(m: list[list[float]]) -> tuple[float, float]:
  cols = [(m[0][c], m[1][c], m[2][c]) for c in range(3)]
  ls = [math.sqrt(v[0] * v[0] + v[1] * v[1] + v[2] * v[2]) for v in cols]
  if min(ls) <= 1e-12:
    return math.inf, 1.0
  mc = max(abs(cols[i][0] * cols[j][0] + cols[i][1] * cols[j][1] + cols[i][2] * cols[j][2]) / (ls[i] * ls[j]) for i, j in ((0, 1), (0, 2), (1, 2)))
  return max(ls) / min(ls), mc


def audit_ktx2_or_glb(
  path: Path,
  *,
  usage: str = "auto",
  max_triangles: int = 50000,
  require_pbr_textures: bool = True,
  expect_alpha: bool = False,
  forbid_trademark_nodes: bool = True,
  required_sockets: tuple[str, ...] | list[str] = (),
  min_tex_dim: int = 256,
) -> dict[str, object]:
  if not _is_int(max_triangles) or max_triangles < 1:
    raise ValueError("INVALID_MAX_TRIANGLES")
  if not _is_int(min_tex_dim) or min_tex_dim < 0:
    raise ValueError("INVALID_MIN_TEX_DIM")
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

    raw_used = gltf.get("extensionsUsed", [])
    raw_req = gltf.get("extensionsRequired", [])
    used_exts = {e for e in raw_used if isinstance(e, str)} if isinstance(raw_used, list) else set()
    req_exts = {e for e in raw_req if isinstance(e, str)} if isinstance(raw_req, list) else set()
    if not isinstance(raw_used, list) or not isinstance(raw_req, list):
      viols.append("INVALID_EXTENSIONS_LIST")
    if not req_exts.issubset(used_exts):
      viols.append("EXTENSION_REQUIRED_NOT_IN_USED")

    bufs = gltf.get("buffers") if isinstance(gltf.get("buffers"), list) else []
    meshopt_dummy_bufs: set[int] = set()
    for bi, bobj in enumerate(bufs):
      if not isinstance(bobj, dict) or not _is_int(bobj.get("byteLength")) or bobj["byteLength"] < 0:
        viols.append(f"INVALID_BUFFER_DECLARATION:{bi}")
      elif bi > 0 and "uri" not in bobj:
        ext_b = bobj.get("extensions") if isinstance(bobj.get("extensions"), dict) else {}
        if "EXT_meshopt_compression" in ext_b or "KHR_meshopt_compression" in ext_b:
          meshopt_dummy_bufs.add(bi)
        else:
          viols.append(f"SECONDARY_BUFFER_MISSING_URI:{bi}")
      elif bi == 0 and "uri" not in bobj and (not has_bin or bobj["byteLength"] > bin_len):
        viols.append("GLB_BUFFER0_EXCEEDS_BIN_CHUNK")

    bvs = gltf.get("bufferViews") if isinstance(gltf.get("bufferViews"), list) else []
    meshopt_bvs: set[int] = set()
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
      ext_bv = bv.get("extensions") if isinstance(bv.get("extensions"), dict) else {}
      m_ext_name = "EXT_meshopt_compression" if "EXT_meshopt_compression" in ext_bv else ("KHR_meshopt_compression" if "KHR_meshopt_compression" in ext_bv else None)
      if m_ext_name is not None:
        meshopt_bvs.add(i)
        if m_ext_name not in used_exts or m_ext_name not in req_exts:
          viols.append(f"MISSING_MESHOPT_EXTENSION_REQUIRED:{m_ext_name}")
        mo = ext_bv.get(m_ext_name)
        m_bi = mo.get("buffer", -1) if isinstance(mo, dict) else -1
        m_bo = mo.get("byteOffset", 0) if isinstance(mo, dict) else -1
        m_bl = mo.get("byteLength", -1) if isinstance(mo, dict) else -1
        m_st = mo.get("byteStride", -1) if isinstance(mo, dict) else -1
        m_cnt = mo.get("count", -1) if isinstance(mo, dict) else -1
        m_mode = mo.get("mode", "") if isinstance(mo, dict) else ""
        if not (isinstance(mo, dict) and _is_int(m_bi) and 0 <= m_bi < len(bufs) and _is_int(m_bo) and m_bo >= 0 and _is_int(m_bl) and m_bl > 0 and _is_int(m_st) and 2 <= m_st <= 256 and _is_int(m_cnt) and m_cnt > 0 and m_mode in ("ATTRIBUTES", "TRIANGLES", "INDICES")):
          viols.append(f"INVALID_MESHOPT_BUFFER_VIEW:{i}")
        elif m_bi == 0 and "uri" not in (bufs[0] if isinstance(bufs[0], dict) else {}) and (not has_bin or m_bo + m_bl > bin_len):
          viols.append(f"MESHOPT_COMPRESSED_RANGE_OUT_OF_BIN:{i}")
      elif bi == 0 and "uri" not in bobj and (not has_bin or bo + bs > bin_len):
        viols.append(f"GLB_BIN_BUFFER_VIEW_OUT_OF_RANGE:{i}")
      if "byteStride" in bv and not (_is_int(bv["byteStride"]) and 4 <= bv["byteStride"] <= 252 and (bv["byteStride"] % 4) == 0):
        viols.append(f"INVALID_BUFFER_VIEW_STRIDE:{i}")

    accs = gltf.get("accessors") if isinstance(gltf.get("accessors"), list) else []
    for ai, acc in enumerate(accs):
      if not isinstance(acc, dict):
        viols.append(f"INVALID_ACCESSOR:{ai}")
        continue
      ct, atp, cnt, abo = acc.get("componentType"), acc.get("type"), acc.get("count"), acc.get("byteOffset", 0)
      norm = acc.get("normalized", False)
      if not (_is_int(ct) and ct in _COMP_BYTES and isinstance(atp, str) and atp in _TYPE_ARITY and _is_int(cnt) and cnt > 0 and _is_int(abo) and abo >= 0 and (abo % _COMP_BYTES[ct]) == 0 and isinstance(norm, bool)):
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
    eff_min_tex = min_tex_dim if require_pbr_textures else 0
    for ii, im in enumerate(imgs):
      if not isinstance(im, dict):
        viols.append(f"INVALID_IMAGE:{ii}")
      elif "bufferView" in im:
        ibv = im.get("bufferView")
        if not (_is_int(ibv) and 0 <= ibv < len(bvs)):
          viols.append(f"INVALID_IMAGE_BUFFER_VIEW:{ii}")
        elif has_bin and isinstance(bvs[ibv], dict) and bvs[ibv].get("buffer") == 0 and len(bufs) > 0 and isinstance(bufs[0], dict) and "uri" not in bufs[0]:
          ibo, ibl = bvs[ibv].get("byteOffset", 0), bvs[ibv].get("byteLength", 0)
          if _is_int(ibo) and _is_int(ibl) and 0 <= ibo and ibl > 0 and bin_off + ibo + ibl <= bin_off + bin_len:
            dm = _sniff_img_dims(data[bin_off + ibo : bin_off + ibo + ibl])
            if dm is None:
              viols.append(f"CORRUPT_EMBEDDED_IMAGE_HEADER:{ii}")
            elif eff_min_tex > 0 and min(dm[0], dm[1]) < eff_min_tex:
              viols.append(f"EMBEDDED_IMAGE_BELOW_AAA_RES_FLOOR:{ii}:{dm[0]}x{dm[1]}<{eff_min_tex}")
      elif not (isinstance(im.get("uri"), str) and im["uri"].strip()):
        viols.append(f"IMAGE_MISSING_SOURCE:{ii}")
      else:
        u_s = im["uri"].strip()
        if not u_s.startswith("data:"):
          if "\\" in u_s or ":" in u_s or u_s.startswith("/"):
            viols.append(f"UNSAFE_EXTERNAL_IMAGE_URI:{ii}")
          else:
            ep = path.parent / u_s
            if ep.exists():
              if not ep.is_file() or ep.is_symlink():
                viols.append(f"UNSAFE_EXTERNAL_IMAGE_URI:{ii}")
              else:
                dm_e = _sniff_img_dims(_read_bounded(ep))
                if dm_e is None:
                  viols.append(f"CORRUPT_EXTERNAL_IMAGE_HEADER:{ii}")
                elif eff_min_tex > 0 and min(dm_e[0], dm_e[1]) < eff_min_tex:
                  viols.append(f"EMBEDDED_IMAGE_BELOW_AAA_RES_FLOOR:{ii}:{dm_e[0]}x{dm_e[1]}<{eff_min_tex}")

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

    nodes = gltf.get("nodes") if isinstance(gltf.get("nodes"), list) else []
    skins = gltf.get("skins") if isinstance(gltf.get("skins"), list) else []
    mats = gltf.get("materials") if isinstance(gltf.get("materials"), list) else []
    meshes = gltf.get("meshes") if isinstance(gltf.get("meshes"), list) else []

    if forbid_trademark_nodes:
      for kind, seq in (("node", nodes), ("mesh", meshes), ("material", mats), ("image", imgs)):
        for idx_item, item in enumerate(seq):
          nm = item.get("name", "") if isinstance(item, dict) else ""
          if isinstance(nm, str) and _TRADEMARK_RE.search(nm):
            viols.append(f"TRADEMARK_NODE_UNSTRIPPED:{kind}:{nm}")

    max_skin_joints = 0
    for si, sk in enumerate(skins):
      jts = sk.get("joints") if isinstance(sk, dict) and isinstance(sk.get("joints"), list) else []
      if not jts or not all(_is_int(j) and 0 <= j < len(nodes) for j in jts):
        viols.append(f"INVALID_SKIN_JOINTS:{si}")
      else:
        max_skin_joints = max(max_skin_joints, len(jts))

    node_names: dict[str, dict[str, object]] = {}
    mesh_inst_nodes: dict[int, list[int]] = {}
    mesh_skins: dict[int, list[int]] = {}
    parents_n: dict[int, int] = {}
    local_mats_n: list[list[list[float]]] = []
    for ni, nd in enumerate(nodes):
      if not isinstance(nd, dict):
        viols.append(f"INVALID_NODE:{ni}")
        local_mats_n.append(_m4_id())
        continue
      if isinstance(nd.get("matrix"), list) and len(nd["matrix"]) == 16 and all(_is_num(x) for x in nd["matrix"]):
        cm_n = [float(x) for x in nd["matrix"]]
        local_mats_n.append([[cm_n[c * 4 + r] for c in range(4)] for r in range(4)])
      else:
        tr = nd.get("translation", [0.0, 0.0, 0.0])
        tx, ty, tz = (float(tr[0]), float(tr[1]), float(tr[2])) if (isinstance(tr, list) and len(tr) == 3 and all(_is_num(x) for x in tr)) else (0.0, 0.0, 0.0)
        rt = nd.get("rotation", [0.0, 0.0, 0.0, 1.0])
        if isinstance(rt, list) and len(rt) == 4 and all(_is_num(x) for x in rt):
          qx, qy, qz, qw = float(rt[0]), float(rt[1]), float(rt[2]), float(rt[3])
          qn = math.sqrt(qx * qx + qy * qy + qz * qz + qw * qw) or 1.0
          qx, qy, qz, qw = qx / qn, qy / qn, qz / qn, qw / qn
        else:
          qx, qy, qz, qw = 0.0, 0.0, 0.0, 1.0
        sc_nd = nd.get("scale", [1.0, 1.0, 1.0])
        sx, sy, sz = (float(sc_nd[0]), float(sc_nd[1]), float(sc_nd[2])) if (isinstance(sc_nd, list) and len(sc_nd) == 3 and all(_is_num(x) for x in sc_nd)) else (1.0, 1.0, 1.0)
        local_mats_n.append([
          [(1.0 - 2.0 * (qy * qy + qz * qz)) * sx, 2.0 * (qx * qy - qw * qz) * sy, 2.0 * (qx * qz + qw * qy) * sz, tx],
          [2.0 * (qx * qy + qw * qz) * sx, (1.0 - 2.0 * (qx * qx + qz * qz)) * sy, 2.0 * (qy * qz - qw * qx) * sz, ty],
          [2.0 * (qx * qz - qw * qy) * sx, 2.0 * (qy * qz + qw * qx) * sy, (1.0 - 2.0 * (qx * qx + qy * qy)) * sz, tz],
          [0.0, 0.0, 0.0, 1.0],
        ])
      chs_n = nd.get("children")
      if isinstance(chs_n, list):
        for ch_i in chs_n:
          if _is_int(ch_i) and 0 <= ch_i < len(nodes) and ch_i not in parents_n:
            parents_n[ch_i] = ni
      nm = nd.get("name")
      if isinstance(nm, str) and nm:
        node_names[nm] = nd
      m_idx = nd.get("mesh")
      if _is_int(m_idx) and 0 <= m_idx < len(meshes):
        mesh_inst_nodes.setdefault(m_idx, []).append(ni)
        sk_i = nd.get("skin")
        if _is_int(sk_i) and 0 <= sk_i < len(skins):
          mesh_skins.setdefault(m_idx, []).append(sk_i)

    world_mats_n: list[list[list[float]]] = [_m4_id() for _ in range(len(nodes))]
    st_n = [0] * len(nodes)

    def _res_wn(ni_w: int) -> list[list[float]]:
      if st_n[ni_w] == 2:
        return world_mats_n[ni_w]
      if st_n[ni_w] == 1:
        return _m4_id()
      st_n[ni_w] = 1
      pi_w = parents_n.get(ni_w)
      wm_w = local_mats_n[ni_w] if pi_w is None else _m4_mul(_res_wn(pi_w), local_mats_n[ni_w])
      world_mats_n[ni_w] = wm_w
      st_n[ni_w] = 2
      return wm_w

    for ni_w in range(len(nodes)):
      _res_wn(ni_w)
    for req_sock in required_sockets:
      snd = node_names.get(req_sock)
      if snd is None:
        viols.append(f"MISSING_REQUIRED_SOCKET:{req_sock}")
      else:
        rot = snd.get("rotation")
        if rot is not None and (not isinstance(rot, list) or len(rot) != 4 or not all(_is_num(x) for x in rot) or abs(math.sqrt(sum(float(x) * float(x) for x in rot)) - 1.0) > 1e-3):
          viols.append(f"INVALID_SOCKET_ROTATION:{req_sock}")

    decoded_bvs: dict[int, bytes | None] = {}

    def _raw_slice(acc_idx: int) -> tuple[dict[str, object], bytes, int, int] | None:
      if not (has_bin and len(bufs) > 0 and isinstance(bufs[0], dict) and "uri" not in bufs[0]):
        return None
      ac = accs[acc_idx]
      abv = ac.get("bufferView")
      if not (_is_int(abv) and 0 <= abv < len(bvs) and isinstance(bvs[abv], dict)):
        return None
      bv0 = bvs[abv]
      ct0, atp0, cnt0, abo0 = ac["componentType"], ac["type"], ac["count"], ac.get("byteOffset", 0)
      esz0 = _COMP_BYTES[ct0] * _TYPE_ARITY[atp0]
      raw_st0 = bv0.get("byteStride")
      if abv in meshopt_bvs:
        if abv not in decoded_bvs:
          ext_bv0 = bv0.get("extensions") if isinstance(bv0.get("extensions"), dict) else {}
          mo0 = ext_bv0.get("EXT_meshopt_compression") or ext_bv0.get("KHR_meshopt_compression")
          if not isinstance(mo0, dict) or mo0.get("buffer") != 0:
            decoded_bvs[abv] = None
          else:
            m_bo0, m_bl0, m_st0, m_cnt0 = mo0.get("byteOffset", 0), mo0.get("byteLength", 0), mo0.get("byteStride", 0), mo0.get("count", 0)
            m_mode0, m_flt0 = str(mo0.get("mode", "")), str(mo0.get("filter", "NONE"))
            if bin_off + m_bo0 + m_bl0 <= bin_off + bin_len:
              try:
                decoded_bvs[abv] = decode_meshopt_buffer(data[bin_off + m_bo0 : bin_off + m_bo0 + m_bl0], m_cnt0, m_st0, m_mode0, m_flt0)
              except ValueError as exc:
                viols.append(f"CORRUPT_MESHOPT_BITSTREAM:{abv}:{exc}")
                decoded_bvs[abv] = None
            else:
              decoded_bvs[abv] = None
        dec_b = decoded_bvs[abv]
        if dec_b is None:
          return None
        ext_bv1 = bv0.get("extensions", {})
        mo1 = ext_bv1.get("EXT_meshopt_compression") or ext_bv1.get("KHR_meshopt_compression") or {}
        m_st1 = mo1.get("byteStride", esz0)
        step1 = raw_st0 if (_is_int(raw_st0) and raw_st0 >= esz0 and (raw_st0 % 4) == 0) else (m_st1 if (_is_int(m_st1) and m_st1 >= esz0) else esz0)
        if abo0 < 0 or abo0 + (cnt0 - 1) * step1 + esz0 > len(dec_b):
          return None
        return ac, dec_b, abo0, step1
      if bv0.get("buffer") != 0 or bv0.get("buffer") in meshopt_dummy_bufs:
        return None
      bvo0 = bv0.get("byteOffset", 0)
      step0 = raw_st0 if (_is_int(raw_st0) and raw_st0 >= esz0 and (raw_st0 % 4) == 0) else (esz0 if raw_st0 is None else -1)
      if not (_is_int(bvo0) and bvo0 >= 0 and step0 >= esz0):
        return None
      base0 = bin_off + bvo0 + abo0
      end0 = base0 + (cnt0 - 1) * step0 + esz0
      if base0 < bin_off or end0 > bin_off + bin_len:
        return None
      return ac, data, base0, step0

    if not meshes:
      viols.append("GLB_CONTAINS_NO_MESHES")
    tris = 0
    needs_quant_ext = False
    max_scan = min(max_triangles * 3, 300000)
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

        for aname, aidx in at.items():
          if _is_int(aidx) and 0 <= aidx < len(accs) and isinstance(accs[aidx], dict) and "bufferView" in accs[aidx]:
            abv_a = accs[aidx].get("bufferView")
            ct_a, atp_a, cnt_a = accs[aidx].get("componentType"), accs[aidx].get("type"), accs[aidx].get("count", 0)
            if _is_int(abv_a) and 0 <= abv_a < len(bvs) and isinstance(bvs[abv_a], dict) and ct_a in _COMP_BYTES and atp_a in _TYPE_ARITY and _is_int(cnt_a) and cnt_a > 1:
              esz_a = _COMP_BYTES[ct_a] * _TYPE_ARITY[atp_a]
              if bvs[abv_a].get("byteStride") is None and (esz_a % 4) != 0:
                viols.append(f"UNALIGNED_VERTEX_ATTRIBUTE_STRIDE:{mi},{pi},{aname}")

        pa_i, na_i = at.get("POSITION"), at.get("NORMAL")
        pos_cnt = 0
        if not (_is_int(pa_i) and 0 <= pa_i < len(accs) and isinstance(accs[pa_i], dict) and accs[pa_i].get("type") == "VEC3"):
          viols.append(f"INVALID_OR_MISSING_POSITION:{mi},{pi}")
        else:
          pct, pnorm = accs[pa_i].get("componentType"), accs[pa_i].get("normalized", False)
          if pct == 5126 and not pnorm:
            pass
          elif pct in (5120, 5121, 5122, 5123) and isinstance(pnorm, bool):
            needs_quant_ext = True
          else:
            viols.append(f"INVALID_OR_MISSING_POSITION:{mi},{pi}")
          pc = accs[pa_i].get("count", 0)
          pos_cnt = pc if _is_int(pc) and pc > 0 else 0

        if not (_is_int(na_i) and 0 <= na_i < len(accs) and isinstance(accs[na_i], dict) and accs[na_i].get("type") == "VEC3" and (not pos_cnt or accs[na_i].get("count") == pos_cnt)):
          viols.append(f"INVALID_OR_MISSING_NORMAL:{mi},{pi}")
        else:
          nct, nnorm = accs[na_i].get("componentType"), accs[na_i].get("normalized", False)
          if nct == 5126 and not nnorm:
            pass
          elif nct in (5120, 5122) and nnorm is True:
            needs_quant_ext = True
            pm_i = pr.get("material")
            mat_i = mats[pm_i] if (_is_int(pm_i) and 0 <= pm_i < len(mats) and isinstance(mats[pm_i], dict)) else {}
            ext_m = mat_i.get("extensions") if isinstance(mat_i.get("extensions"), dict) else {}
            if nct == 5120 and "KHR_materials_clearcoat" in ext_m:
              viols.append(f"CLEARCOAT_8BIT_NORMAL_BANDING:{mi},{pi}")
            if mi in mesh_skins:
              sheared_sk = False
              for sk_idx in mesh_skins[mi]:
                sk_o = skins[sk_idx] if isinstance(skins[sk_idx], dict) else {}
                jts_o = sk_o.get("joints") if isinstance(sk_o.get("joints"), list) else []
                ibm_ai = sk_o.get("inverseBindMatrices")
                ibm_sl = _raw_slice(ibm_ai) if (_is_int(ibm_ai) and 0 <= ibm_ai < len(accs) and accs[ibm_ai].get("type") == "MAT4" and accs[ibm_ai].get("componentType") == 5126) else None
                for j_k, j_nd in enumerate(jts_o[:256]):
                  wm_j = world_mats_n[j_nd] if (_is_int(j_nd) and 0 <= j_nd < len(world_mats_n)) else _m4_id()
                  if ibm_sl is not None and j_k < ibm_sl[0]["count"]:
                    cm_j = struct.unpack_from("<16f", ibm_sl[1], ibm_sl[2] + j_k * ibm_sl[3])
                    ibm_m = [[cm_j[c * 4 + r] for c in range(4)] for r in range(4)]
                    jm_c = _m4_mul(wm_j, ibm_m)
                  else:
                    jm_c = wm_j
                  ar_j, mc_j = _aniso_3x3(jm_c)
                  if ar_j > 1.05 or mc_j > 0.05:
                    sheared_sk = True
                    break
                if sheared_sk:
                  viols.append(f"ANISOTROPIC_SKIN_IBM_NORMAL_SHEAR:{mi},{pi}")
                  break
            else:
              for inst_ni in mesh_inst_nodes.get(mi, []):
                ar_i, mc_i = _aniso_3x3(world_mats_n[inst_ni])
                if ar_i > 1.05 or mc_i > 0.05:
                  viols.append(f"ANISOTROPIC_QUANTIZED_NORMAL_SHEAR:{mi},{pi}")
                  break
          else:
            viols.append(f"INVALID_OR_MISSING_NORMAL:{mi},{pi}")

        if "TANGENT" in at:
          tga_i = at.get("TANGENT")
          if not (_is_int(tga_i) and 0 <= tga_i < len(accs) and isinstance(accs[tga_i], dict) and accs[tga_i].get("type") == "VEC4" and (not pos_cnt or accs[tga_i].get("count") == pos_cnt)):
            viols.append(f"INVALID_TANGENT:{mi},{pi}")
          else:
            tgct, tgnorm = accs[tga_i].get("componentType"), accs[tga_i].get("normalized", False)
            if tgct == 5126 and not tgnorm:
              pass
            elif tgct in (5120, 5122) and tgnorm is True:
              needs_quant_ext = True
            else:
              viols.append(f"INVALID_TANGENT:{mi},{pi}")

        if "COLOR_0" in at and require_pbr_textures:
          ca_i = at.get("COLOR_0")
          if _is_int(ca_i) and 0 <= ca_i < len(accs) and isinstance(accs[ca_i], dict) and accs[ca_i].get("componentType") == 5121:
            viols.append(f"LINEAR_COLOR0_8BIT_CRUSH:{mi},{pi}")

        if require_pbr_textures:
          ta_i = at.get("TEXCOORD_0")
          if not (_is_int(ta_i) and 0 <= ta_i < len(accs) and isinstance(accs[ta_i], dict) and accs[ta_i].get("type") == "VEC2" and (not pos_cnt or accs[ta_i].get("count") == pos_cnt)):
            viols.append(f"INVALID_OR_MISSING_TEXCOORD_0:{mi},{pi}")
          else:
            tct, tnorm = accs[ta_i].get("componentType"), accs[ta_i].get("normalized", False)
            if (tct == 5126 and not tnorm) or (tct in (5121, 5123) and tnorm is True):
              pass
            elif tct in (5120, 5121, 5122, 5123) and isinstance(tnorm, bool):
              needs_quant_ext = True
            else:
              viols.append(f"INVALID_OR_MISSING_TEXCOORD_0:{mi},{pi}")
            uv_sl = _raw_slice(ta_i)
            if uv_sl is not None and pos_cnt >= 3 and pos_cnt <= max_scan and tct in _COMP_FMT:
              ac_u, blob_u, base_u, step_u = uv_sl
              ufmt = "<2" + _COMP_FMT[tct]
              umin = vmin = math.inf
              umax = vmax = -math.inf
              for k in range(pos_cnt):
                ru, rv = struct.unpack_from(ufmt, blob_u, base_u + k * step_u)
                fu, fv = _dequant_comp(ru, tct, bool(ac_u.get("normalized", False))), _dequant_comp(rv, tct, bool(ac_u.get("normalized", False)))
                umin, umax = min(umin, fu), max(umax, fu)
                vmin, vmax = min(vmin, fv), max(vmax, fv)
              if (umax - umin) <= 1e-5 or (vmax - vmin) <= 1e-5:
                viols.append(f"DEGENERATE_ZERO_AREA_UV:{mi},{pi}")

        if "JOINTS_0" in at or "WEIGHTS_0" in at:
          ja_i, wa_i = at.get("JOINTS_0"), at.get("WEIGHTS_0")
          j_ok = _is_int(ja_i) and 0 <= ja_i < len(accs) and isinstance(accs[ja_i], dict) and accs[ja_i].get("type") == "VEC4" and accs[ja_i].get("componentType") in (5121, 5123) and not accs[ja_i].get("normalized", False) and (not pos_cnt or accs[ja_i].get("count") == pos_cnt)
          w_ok = _is_int(wa_i) and 0 <= wa_i < len(accs) and isinstance(accs[wa_i], dict) and accs[wa_i].get("type") == "VEC4" and ((accs[wa_i].get("componentType") == 5126 and not accs[wa_i].get("normalized", False)) or (accs[wa_i].get("componentType") in (5121, 5123) and accs[wa_i].get("normalized") is True)) and (not pos_cnt or accs[wa_i].get("count") == pos_cnt)
          if not (j_ok and w_ok):
            viols.append(f"INVALID_SKINNING_ATTRIBUTES:{mi},{pi}")
          elif pos_cnt > 0 and pos_cnt <= max_scan:
            jsl, wsl = _raw_slice(ja_i), _raw_slice(wa_i)
            if jsl is not None and wsl is not None:
              ac_j, blob_j, base_j, step_j = jsl
              ac_w, blob_w, base_w, step_w = wsl
              jct, wct, wnorm = ac_j["componentType"], ac_w["componentType"], bool(ac_w.get("normalized", False))
              jfmt, wfmt = "<4" + _COMP_FMT[jct], "<4" + _COMP_FMT[wct]
              bad_w = bad_j = False
              for k in range(pos_cnt):
                jv = struct.unpack_from(jfmt, blob_j, base_j + k * step_j)
                wv_raw = struct.unpack_from(wfmt, blob_w, base_w + k * step_w)
                wv = [_dequant_comp(x, wct, wnorm) for x in wv_raw]
                if any(not math.isfinite(x) or x < -1e-5 for x in wv) or abs(sum(wv) - 1.0) > 2e-3:
                  bad_w = True
                if max_skin_joints > 0 and any(jv[c] >= max_skin_joints for c in range(4) if wv[c] > 0.0):
                  bad_j = True
                if bad_w and bad_j:
                  break
              if bad_w:
                viols.append(f"SKIN_WEIGHT_NOT_NORMALIZED:{mi},{pi}")
              if bad_j:
                viols.append(f"JOINT_INDEX_OUT_OF_RANGE:{mi},{pi}")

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
              isl = _raw_slice(ia)
              ict = accs[ia].get("componentType")
              if pos_cnt > 0 and icv <= max_scan and isl is not None:
                _, blob_i, base, ist = isl
                fmt = "<B" if ict == 5121 else ("<H" if ict == 5123 else "<I")
                if any(struct.unpack_from(fmt, blob_i, base + k * ist)[0] >= pos_cnt for k in range(icv)):
                  viols.append(f"INDEX_VALUE_OUT_OF_RANGE:{mi},{pi}")
        elif pos_cnt > 0:
          if (pos_cnt % 3) != 0:
            viols.append(f"NON_MULTIPLE_OF_3_TRIANGLES:{mi},{pi}")
          else:
            tris += pos_cnt // 3

    if needs_quant_ext and ("KHR_mesh_quantization" not in used_exts or "KHR_mesh_quantization" not in req_exts):
      viols.append("MISSING_KHR_MESH_QUANTIZATION_REQUIRED")
    if tris <= 0:
      viols.append("ZERO_TRIANGLES")
    elif tris > max_triangles:
      viols.append(f"TRIANGLE_BUDGET_EXCEEDED:{tris}")
    if require_pbr_textures and not mats:
      viols.append("MISSING_PBR_MATERIALS")

    def _valid_tex(t: object) -> bool:
      return isinstance(t, dict) and _is_int(t.get("index")) and 0 <= int(t["index"]) < len(textures)

    missing_xf_used = False
    for mi, mat in enumerate(mats):
      if not isinstance(mat, dict):
        viols.append(f"INVALID_MATERIAL:{mi}")
        continue
      for tinfo_a in _all_mat_tinfos(mat):
        exts_ta = tinfo_a.get("extensions")
        if isinstance(exts_ta, dict) and "KHR_texture_transform" in exts_ta and "KHR_texture_transform" not in used_exts:
          missing_xf_used = True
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
    if missing_xf_used:
      viols.append("MISSING_KHR_TEXTURE_TRANSFORM_DECLARATION")
    return {"ok": not viols, "format": "glb", "meshes": len(meshes), "materials": len(mats), "skins": len(skins), "triangles": tris, "quantized": needs_quant_ext, "violations": viols}
  if suf == ".hdr":
    sep_i = data.find(b"\n\n")
    hdr_head = data[: max(0, sep_i)] if sep_i >= 0 else b""
    if b"FORMAT=32-bit_rle_rgbe" not in hdr_head:
      viols.append("MISSING_HDR_32BIT_RLE_FORMAT")
    try:
      hw, hh, rpx = _decode_rle_hdr(data)
    except ValueError as exc:
      return {"ok": False, "format": "hdr", "violations": [*viols, f"FAKE_OR_INVALID_RLE_HDR:{exc}"]}
    if hw != 2 * hh:
      viols.append(f"HDR_ASPECT_NOT_2_TO_1:{hw}x{hh}")
    if len({rpx[x] for x in range(hw)}) > 1 or len({rpx[(hh - 1) * hw + x] for x in range(hw)}) > 1:
      viols.append("HDR_POLE_PINCH_UNCONVERGED")
    pk_rad = max((max(_rgbe_to_float(*p)) for p in rpx), default=0.0)
    if not math.isfinite(pk_rad) or pk_rad <= 1.5:
      viols.append(f"LDR_CLAMPED_FAKE_HDR:{pk_rad:.3f}")
    return {"ok": not viols, "format": "hdr", "size": [hw, hh], "peak_linear_radiance": round(pk_rad, 4), "violations": viols}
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

    qbuf = (
      struct.pack("<3H2x", 0, 1, 2)
      + struct.pack("<12h", 0, 0, 0, 0, 32767, 0, 0, 0, 0, 32767, 0, 0)
      + struct.pack("<12h", 0, 0, 32767, 0, 0, 0, 32767, 0, 0, 0, 32767, 0)
      + struct.pack("<6H", 0, 0, 65535, 0, 0, 65535)
      + struct.pack("<12B", 0, 1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0)
      + struct.pack("<12H", 45000, 20535, 0, 0, 32768, 32767, 0, 0, 65535, 0, 0, 0)
    )
    gq_ok = b / "quant_skin_ok.glb"
    gq_ok.write_bytes(_mk_glb({
      "asset": {"version": "2.0"},
      "extensionsUsed": ["KHR_mesh_quantization"],
      "extensionsRequired": ["KHR_mesh_quantization"],
      "buffers": [{"byteLength": len(qbuf)}],
      "bufferViews": [
        {"buffer": 0, "byteOffset": 0, "byteLength": 6},
        {"buffer": 0, "byteOffset": 8, "byteLength": 24, "byteStride": 8},
        {"buffer": 0, "byteOffset": 32, "byteLength": 24, "byteStride": 8},
        {"buffer": 0, "byteOffset": 56, "byteLength": 12},
        {"buffer": 0, "byteOffset": 68, "byteLength": 12},
        {"buffer": 0, "byteOffset": 80, "byteLength": 24},
      ],
      "accessors": [
        {"bufferView": 0, "componentType": 5123, "count": 3, "type": "SCALAR"},
        {"bufferView": 1, "componentType": 5122, "normalized": True, "count": 3, "type": "VEC3"},
        {"bufferView": 2, "componentType": 5122, "normalized": True, "count": 3, "type": "VEC3"},
        {"bufferView": 3, "componentType": 5123, "normalized": True, "count": 3, "type": "VEC2"},
        {"bufferView": 4, "componentType": 5121, "count": 3, "type": "VEC4"},
        {"bufferView": 5, "componentType": 5123, "normalized": True, "count": 3, "type": "VEC4"},
      ],
      "nodes": [
        {"name": "mixamorig:Hips"},
        {"name": "mixamorig:Spine"},
        {"name": "Muzzle_Socket", "translation": [0.0, 0.08, 0.62]},
        {"name": "SkinnedMesh", "mesh": 0, "skin": 0},
      ],
      "skins": [{"joints": [0, 1]}],
      "images": [{"uri": "bc.png"}, {"uri": "orm.png"}, {"uri": "nrm.png"}],
      "textures": [{"source": 0}, {"source": 1}, {"source": 2}],
      "materials": [{"pbrMetallicRoughness": {"baseColorTexture": {"index": 0}, "metallicRoughnessTexture": {"index": 1}}, "normalTexture": {"index": 2}}],
      "meshes": [{"primitives": [{"attributes": {"POSITION": 1, "NORMAL": 2, "TEXCOORD_0": 3, "JOINTS_0": 4, "WEIGHTS_0": 5}, "indices": 0, "material": 0}]}],
    }, bp=qbuf))
    rq_ok = audit_ktx2_or_glb(gq_ok, required_sockets=("Muzzle_Socket",))
    if not rq_ok["ok"] or not rq_ok["quantized"]:
      raise AssertionError(f"quantized skinned glb rejected: {rq_ok}")

    qbad_buf = (
      struct.pack("<3H2x", 0, 1, 2)
      + struct.pack("<9h2x", 0, 0, 0, 100, 0, 0, 0, 100, 0)
      + struct.pack("<12h", 0, 0, 32767, 0, 0, 0, 32767, 0, 0, 0, 32767, 0)
      + struct.pack("<6H", 0, 0, 0, 0, 0, 0)
      + struct.pack("<12B", 0, 5, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0)
      + struct.pack("<12H", 10000, 10000, 0, 0, 65535, 0, 0, 0, 65535, 0, 0, 0)
      + struct.pack("<12B", 10, 10, 10, 255, 10, 10, 10, 255, 10, 10, 10, 255)
    )
    gq_bad = b / "quant_bad.glb"
    gq_bad.write_bytes(_mk_glb({
      "asset": {"version": "2.0"},
      "buffers": [{"byteLength": len(qbad_buf)}],
      "bufferViews": [
        {"buffer": 0, "byteOffset": 0, "byteLength": 6},
        {"buffer": 0, "byteOffset": 8, "byteLength": 18},
        {"buffer": 0, "byteOffset": 28, "byteLength": 24, "byteStride": 8},
        {"buffer": 0, "byteOffset": 52, "byteLength": 12},
        {"buffer": 0, "byteOffset": 64, "byteLength": 12},
        {"buffer": 0, "byteOffset": 76, "byteLength": 24},
        {"buffer": 0, "byteOffset": 100, "byteLength": 12},
      ],
      "accessors": [
        {"bufferView": 0, "componentType": 5123, "count": 3, "type": "SCALAR"},
        {"bufferView": 1, "componentType": 5122, "normalized": True, "count": 3, "type": "VEC3"},
        {"bufferView": 2, "componentType": 5122, "normalized": True, "count": 3, "type": "VEC3"},
        {"bufferView": 3, "componentType": 5123, "normalized": True, "count": 3, "type": "VEC2"},
        {"bufferView": 4, "componentType": 5121, "count": 3, "type": "VEC4"},
        {"bufferView": 5, "componentType": 5123, "normalized": True, "count": 3, "type": "VEC4"},
        {"bufferView": 6, "componentType": 5121, "normalized": True, "count": 3, "type": "VEC4"},
      ],
      "nodes": [{"name": "Car_Logo_Badge"}, {"name": "RootBone"}],
      "skins": [{"joints": [1]}],
      "images": [{"uri": "bc.png"}, {"uri": "orm.png"}],
      "textures": [{"source": 0}, {"source": 1}],
      "materials": [{"pbrMetallicRoughness": {"baseColorTexture": {"index": 0}, "metallicRoughnessTexture": {"index": 1}}}],
      "meshes": [{"primitives": [{"attributes": {"POSITION": 1, "NORMAL": 2, "TEXCOORD_0": 3, "JOINTS_0": 4, "WEIGHTS_0": 5, "COLOR_0": 6}, "indices": 0, "material": 0}]}],
    }, bp=qbad_buf))
    rq_bad = audit_ktx2_or_glb(gq_bad, required_sockets=("Sight_Aim_Socket",))
    for expected_v in (
      "MISSING_KHR_MESH_QUANTIZATION_REQUIRED",
      "UNALIGNED_VERTEX_ATTRIBUTE_STRIDE:0,0,POSITION",
      "DEGENERATE_ZERO_AREA_UV:0,0",
      "SKIN_WEIGHT_NOT_NORMALIZED:0,0",
      "JOINT_INDEX_OUT_OF_RANGE:0,0",
      "LINEAR_COLOR0_8BIT_CRUSH:0,0",
      "TRADEMARK_NODE_UNSTRIPPED:node:Car_Logo_Badge",
      "MISSING_REQUIRED_SOCKET:Sight_Aim_Socket",
    ):
      if expected_v not in rq_bad["violations"]:
        raise AssertionError(f"missing expected quantized/dynamic violation {expected_v}: {rq_bad}")

    aniso_buf = (
      struct.pack("<3H2x", 0, 1, 2)
      + struct.pack("<12h", 0, 0, 0, 0, 32767, 0, 0, 0, 0, 32767, 0, 0)
      + struct.pack("<12b", 0, 0, 127, 0, 0, 0, 127, 0, 0, 0, 127, 0)
      + struct.pack("<6H", 0, 0, 65535, 0, 0, 65535)
    )
    ganiso = b / "quant_aniso_clearcoat.glb"
    ganiso.write_bytes(_mk_glb({
      "asset": {"version": "2.0"},
      "extensionsUsed": ["KHR_mesh_quantization", "KHR_materials_clearcoat"],
      "extensionsRequired": ["KHR_mesh_quantization"],
      "buffers": [{"byteLength": len(aniso_buf)}],
      "bufferViews": [
        {"buffer": 0, "byteOffset": 0, "byteLength": 6},
        {"buffer": 0, "byteOffset": 8, "byteLength": 24, "byteStride": 8},
        {"buffer": 0, "byteOffset": 32, "byteLength": 12, "byteStride": 4},
        {"buffer": 0, "byteOffset": 44, "byteLength": 12},
      ],
      "accessors": [
        {"bufferView": 0, "componentType": 5123, "count": 3, "type": "SCALAR"},
        {"bufferView": 1, "componentType": 5122, "normalized": True, "count": 3, "type": "VEC3"},
        {"bufferView": 2, "componentType": 5120, "normalized": True, "count": 3, "type": "VEC3"},
        {"bufferView": 3, "componentType": 5123, "normalized": True, "count": 3, "type": "VEC2"},
      ],
      "nodes": [{"name": "CarBody_q16", "mesh": 0, "scale": [0.92, 0.42, 2.10]}],
      "images": [{"uri": "bc.png"}, {"uri": "orm.png"}],
      "textures": [{"source": 0}, {"source": 1}],
      "materials": [{"extensions": {"KHR_materials_clearcoat": {"clearcoatFactor": 1.0}}, "pbrMetallicRoughness": {"baseColorTexture": {"index": 0}, "metallicRoughnessTexture": {"index": 1}}}],
      "meshes": [{"primitives": [{"attributes": {"POSITION": 1, "NORMAL": 2, "TEXCOORD_0": 3}, "indices": 0, "material": 0}]}],
    }, bp=aniso_buf))
    rq_aniso = audit_ktx2_or_glb(ganiso)
    if "CLEARCOAT_8BIT_NORMAL_BANDING:0,0" not in rq_aniso["violations"] or "ANISOTROPIC_QUANTIZED_NORMAL_SHEAR:0,0" not in rq_aniso["violations"]:
      raise AssertionError(f"anisotropic/8-bit clearcoat quantized normal escaped gate-audit: {rq_aniso}")

    # Verify composed M_world(joint) @ IBM shear & 96x96 embedded PNG floor + undeclared KHR_texture_transform
    p96 = b / "tiny_96.png"
    write_strict_png(p96, 96, 96, 3, bytes([110] * (96 * 96 * 3)), linear=False)
    png96_b = p96.read_bytes()
    ibm_iso_b = struct.pack("<16f", 100.0, 0, 0, 0, 0, 100.0, 0, 0, 0, 0, 100.0, 0, 0, 0, 0, 1.0)
    q_comp_buf = qbuf + ibm_iso_b + png96_b
    g_iso_rig = b / "quant_uniform_scaled_rig.glb"
    g_iso_rig.write_bytes(_mk_glb({
      "asset": {"version": "2.0"},
      "extensionsUsed": ["KHR_mesh_quantization"],
      "extensionsRequired": ["KHR_mesh_quantization"],
      "buffers": [{"byteLength": len(qbuf) + 64}],
      "bufferViews": [
        {"buffer": 0, "byteOffset": 0, "byteLength": 6},
        {"buffer": 0, "byteOffset": 8, "byteLength": 24, "byteStride": 8},
        {"buffer": 0, "byteOffset": 32, "byteLength": 24, "byteStride": 8},
        {"buffer": 0, "byteOffset": 56, "byteLength": 12},
        {"buffer": 0, "byteOffset": 68, "byteLength": 12},
        {"buffer": 0, "byteOffset": 80, "byteLength": 24},
        {"buffer": 0, "byteOffset": len(qbuf), "byteLength": 64},
      ],
      "accessors": [
        {"bufferView": 0, "componentType": 5123, "count": 3, "type": "SCALAR"},
        {"bufferView": 1, "componentType": 5122, "normalized": True, "count": 3, "type": "VEC3"},
        {"bufferView": 2, "componentType": 5122, "normalized": True, "count": 3, "type": "VEC3"},
        {"bufferView": 3, "componentType": 5123, "normalized": True, "count": 3, "type": "VEC2"},
        {"bufferView": 4, "componentType": 5121, "count": 3, "type": "VEC4"},
        {"bufferView": 5, "componentType": 5123, "normalized": True, "count": 3, "type": "VEC4"},
        {"bufferView": 6, "componentType": 5126, "count": 1, "type": "MAT4"},
      ],
      "nodes": [{"name": "mixamorig:Hips", "scale": [0.01, 0.01, 0.01]}, {"name": "SkinnedMesh", "mesh": 0, "skin": 0}],
      "skins": [{"joints": [0], "inverseBindMatrices": 6}],
      "images": [{"uri": "bc_nonexistent.png"}, {"uri": "orm_nonexistent.png"}],
      "textures": [{"source": 0}, {"source": 1}],
      "materials": [{"pbrMetallicRoughness": {"baseColorTexture": {"index": 0}, "metallicRoughnessTexture": {"index": 1}}}],
      "meshes": [{"primitives": [{"attributes": {"POSITION": 1, "NORMAL": 2, "TEXCOORD_0": 3, "JOINTS_0": 4, "WEIGHTS_0": 5}, "indices": 0, "material": 0}]}],
    }, bp=qbuf[:68] + struct.pack("<12B", 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0) + struct.pack("<12H", 65535, 0, 0, 0, 65535, 0, 0, 0, 65535, 0, 0, 0) + ibm_iso_b))
    if not audit_ktx2_or_glb(g_iso_rig)["ok"]:
      raise AssertionError("uniformly scaled rig (M_world @ IBM = I) falsely rejected")

    g_shear_96 = b / "quant_joint_shear_96px.glb"
    g_shear_96.write_bytes(_mk_glb({
      "asset": {"version": "2.0"},
      "extensionsUsed": ["KHR_mesh_quantization"],
      "extensionsRequired": ["KHR_mesh_quantization"],
      "buffers": [{"byteLength": len(q_comp_buf)}],
      "bufferViews": [
        {"buffer": 0, "byteOffset": 0, "byteLength": 6},
        {"buffer": 0, "byteOffset": 8, "byteLength": 24, "byteStride": 8},
        {"buffer": 0, "byteOffset": 32, "byteLength": 24, "byteStride": 8},
        {"buffer": 0, "byteOffset": 56, "byteLength": 12},
        {"buffer": 0, "byteOffset": 68, "byteLength": 12},
        {"buffer": 0, "byteOffset": 80, "byteLength": 24},
        {"buffer": 0, "byteOffset": len(qbuf) + 64, "byteLength": len(png96_b)},
      ],
      "accessors": [
        {"bufferView": 0, "componentType": 5123, "count": 3, "type": "SCALAR"},
        {"bufferView": 1, "componentType": 5122, "normalized": True, "count": 3, "type": "VEC3"},
        {"bufferView": 2, "componentType": 5122, "normalized": True, "count": 3, "type": "VEC3"},
        {"bufferView": 3, "componentType": 5123, "normalized": True, "count": 3, "type": "VEC2"},
        {"bufferView": 4, "componentType": 5121, "count": 3, "type": "VEC4"},
        {"bufferView": 5, "componentType": 5123, "normalized": True, "count": 3, "type": "VEC4"},
      ],
      "nodes": [{"name": "mixamorig:Hips", "scale": [1.0, 0.65, 1.0]}, {"name": "SkinnedMesh", "mesh": 0, "skin": 0}],
      "skins": [{"joints": [0]}],
      "images": [{"mimeType": "image/png", "bufferView": 6}, {"uri": "orm_nonexistent.png"}],
      "textures": [{"source": 0}, {"source": 1}],
      "materials": [{"pbrMetallicRoughness": {"baseColorTexture": {"index": 0, "extensions": {"KHR_texture_transform": {"scale": [2.0, 2.0]}}}, "metallicRoughnessTexture": {"index": 1}}}],
      "meshes": [{"primitives": [{"attributes": {"POSITION": 1, "NORMAL": 2, "TEXCOORD_0": 3, "JOINTS_0": 4, "WEIGHTS_0": 5}, "indices": 0, "material": 0}]}],
    }, bp=qbuf[:68] + struct.pack("<12B", 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0) + struct.pack("<12H", 65535, 0, 0, 0, 65535, 0, 0, 0, 65535, 0, 0, 0) + ibm_iso_b + png96_b))
    rq_s96 = audit_ktx2_or_glb(g_shear_96)
    for exp_v96 in ("ANISOTROPIC_SKIN_IBM_NORMAL_SHEAR:0,0", "EMBEDDED_IMAGE_BELOW_AAA_RES_FLOOR:0:96x96<256", "MISSING_KHR_TEXTURE_TRANSFORM_DECLARATION"):
      if exp_v96 not in rq_s96["violations"]:
        raise AssertionError(f"missing expected composed shear / 96px floor / undeclared transform violation {exp_v96}: {rq_s96}")

    # Verify Radiance .hdr gate-audit catches fake uncompressed RGBE bodies & LDR-clamped/unconverged-pole HDRIs
    if not audit_ktx2_or_glb(ph)["ok"]:
      raise AssertionError("valid prepare_equirect_hdri .hdr rejected by gate-audit")
    fake_raw_hdr = b / "fake_uncompressed.hdr"
    fake_raw_hdr.write_bytes(b"#?RADIANCE\nFORMAT=32-bit_rle_rgbe\n\n-Y 4 +X 8\n" + (b"\x80\x80\x80\x81" * 32))
    r_fake_hdr = audit_ktx2_or_glb(fake_raw_hdr)
    if r_fake_hdr["ok"] or not any(v.startswith("FAKE_OR_INVALID_RLE_HDR") for v in r_fake_hdr["violations"]):
      raise AssertionError(f"fake uncompressed RGBE .hdr escaped gate-audit: {r_fake_hdr}")
    ldr_hdr = b / "ldr_pinch.hdr"
    sh_ldr = bytes((2, 2, 0, 8))
    ch_var = _encode_rle_chan(bytes((60, 70, 80, 90, 100, 110, 120, 130)))
    ch_exp = _encode_rle_chan(bytes([128] * 8))
    ldr_hdr.write_bytes(b"#?RADIANCE\nFORMAT=32-bit_rle_rgbe\n\n-Y 2 +X 8\n" + (sh_ldr + ch_var + ch_var + ch_var + ch_exp) * 2)
    r_ldr_hdr = audit_ktx2_or_glb(ldr_hdr)
    for exp_hv in ("HDR_ASPECT_NOT_2_TO_1:8x2", "HDR_POLE_PINCH_UNCONVERGED"):
      if exp_hv not in r_ldr_hdr["violations"] or not any(v.startswith("LDR_CLAMPED_FAKE_HDR") for v in r_ldr_hdr["violations"]):
        raise AssertionError(f"LDR/unconverged .hdr escaped gate-audit: {r_ldr_hdr}")

    # Verify reference meshoptimizer v0/v1 ATTRIBUTES + TRIANGLES + INDICES pure-Python decompression
    v0_ref = bytes.fromhex("a0012c00000003000000000000000000000000000000000000000000000000000000000000001122334455667788")
    v1_ref = bytes.fromhex("a1abaa000203000000000000000000000000000011223344556677880000")
    exp_vtx = bytes.fromhex("112233445566778812223344556677881022334455667788")
    tri_ref = bytes.fromhex("e1f010007687566778a9866589689801690000")
    seq_ref = bytes.fromhex("d100040400020800000000")
    exp_idx = struct.pack("<6I", 0, 1, 2, 2, 1, 3)
    if (
      decode_meshopt_buffer(v0_ref, 3, 8, "ATTRIBUTES") != exp_vtx
      or decode_meshopt_buffer(v1_ref, 3, 8, "ATTRIBUTES") != exp_vtx
      or decode_meshopt_buffer(tri_ref, 6, 4, "TRIANGLES") != exp_idx
      or decode_meshopt_buffer(seq_ref, 6, 4, "INDICES") != exp_idx
    ):
      raise AssertionError("meshopt v0/v1/triangles/indices bit-exact decode mismatch")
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
  p4.add_argument("--allow-trademark-nodes", action="store_true"); p4.add_argument("--require-socket", action="append", default=[])
  p4.add_argument("--min-tex-dim", type=int, default=256)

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
      res = audit_ktx2_or_glb(
        args.target,
        usage=args.usage,
        max_triangles=args.max_triangles,
        require_pbr_textures=not args.allow_untextured,
        expect_alpha=args.expect_alpha,
        forbid_trademark_nodes=not args.allow_trademark_nodes,
        required_sockets=args.require_socket,
        min_tex_dim=args.min_tex_dim,
      )
      print(json.dumps(res, ensure_ascii=False, indent=2))
      return 0 if res["ok"] else 1
    ap.print_usage(sys.stderr)
    return 2
  except (ValueError, OSError, AssertionError) as exc:
    print(f"PIPELINE_ERROR: {exc}", file=sys.stderr)
    return 1


if __name__ == "__main__":
  raise SystemExit(main())
