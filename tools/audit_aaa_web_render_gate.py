#!/usr/bin/env python3
"""audit_aaa_web_render_gate.py —— 零依赖 3A WebGPU/Three.js 七大支柱渲染清单 + 实机 PNG 反玩具 (<=4.0 FAIL) 门禁。"""
from __future__ import annotations

import argparse
import json
import math
from pathlib import Path
import re
import struct
import sys
import zlib

_PNG_SIG = b"\x89PNG\r\n\x1a\n"
_PRIMITIVE_GEOMS = frozenset({
    "spheregeometry", "icosahedrongeometry", "dodecahedrongeometry",
    "octahedrongeometry", "tetrahedrongeometry", "capsulegeometry",
    "boxgeometry", "conegeometry", "cylindergeometry", "torusgeometry",
})
_REPRESENTATIONAL_ROLES = frozenset({
    "tree", "foliage", "pine", "bush", "canopy", "character", "hero",
    "minion", "enemy", "npc", "vehicle", "car", "weapon", "gun", "rifle", "rock", "boulder",
})
_PRIMARY_SURFACE_ROLES = frozenset({
    "terrain", "ground", "road", "track", "asphalt", "lane", "wall", "building", "facade", "structure",
})
_VALID_TONE_MAPPINGS = frozenset({"ACESFilmicToneMapping", "NeutralToneMapping", "AgXToneMapping"})
_BATCH_MODES = frozenset({"InstancedMesh", "BatchedMesh", "gpu_compute_instanced"})


def _is_strict_int(v: object) -> bool:
    return isinstance(v, int) and not isinstance(v, bool)


def _is_finite_num(v: object) -> bool:
    return isinstance(v, (int, float)) and not isinstance(v, bool) and math.isfinite(float(v))


def _load_strict_json(raw: str) -> object:
    def _no_dups(pairs: list[tuple[str, object]]) -> dict[str, object]:
        out: dict[str, object] = {}
        for k, val in pairs:
            if k in out:
                raise ValueError(f"JSON 存在重复键: {k!r}")
            out[k] = val
        return out

    return json.loads(
        raw,
        object_pairs_hook=_no_dups,
        parse_constant=lambda c: (_ for _ in ()).throw(ValueError(f"非法非标准 JSON 常量: {c}")),
    )


def _paeth(a: int, b: int, c: int) -> int:
    p = a + b - c
    pa, pb, pc = abs(p - a), abs(p - b), abs(p - c)
    if pa <= pb and pa <= pc:
        return a
    return b if pb <= pc else c


def decode_png_rgba8(data: bytes) -> tuple[int, int, int, bytes]:
    """严格解码 8-bit 非隔行 RGB(2)/RGBA(6) PNG，返回 (width, height, channels, raw_pixels)。"""
    if not isinstance(data, (bytes, bytearray)) or len(data) < 33 or data[:8] != _PNG_SIG:
        raise ValueError("无效 PNG 文件头")
    pos = 8
    n = len(data)
    width = height = color_type = -1
    idat_parts: list[bytes] = []
    seen_ihdr = False
    seen_iend = False

    while pos < n:
        if pos + 8 > n:
            raise ValueError("PNG chunk 头部截断")
        length, ctype = struct.unpack(">I4s", data[pos : pos + 8])
        pos += 8
        if pos + length + 4 > n:
            raise ValueError(f"PNG chunk {ctype!r} 数据截断")
        payload = data[pos : pos + length]
        expected_crc = struct.unpack(">I", data[pos + length : pos + length + 4])[0]
        pos += length + 4
        actual_crc = zlib.crc32(payload, zlib.crc32(ctype)) & 0xFFFFFFFF
        if actual_crc != expected_crc:
            raise ValueError(f"PNG chunk {ctype.decode('latin1', 'replace')} CRC32 校验失败")

        if not seen_ihdr:
            if ctype != b"IHDR" or length != 13:
                raise ValueError("PNG 首块必须为 13 字节 IHDR")
            width, height, bit_depth, color_type, comp, filt, interlace = struct.unpack(">IIBBBBB", payload)
            if not (1 <= width <= 8192 and 1 <= height <= 8192):
                raise ValueError(f"PNG 尺寸越界: {width}x{height}")
            if bit_depth != 8 or color_type not in (2, 6) or comp != 0 or filt != 0 or interlace != 0:
                raise ValueError(
                    f"仅支持 8-bit 非隔行 RGB/RGBA PNG (got depth={bit_depth}, color_type={color_type}, interlace={interlace})"
                )
            seen_ihdr = True
        elif ctype == b"IHDR":
            raise ValueError("PNG 出现重复 IHDR")
        elif ctype == b"IDAT":
            idat_parts.append(payload)
        elif ctype == b"IEND":
            seen_iend = True
            break

    if not seen_ihdr or not seen_iend or not idat_parts:
        raise ValueError("PNG 缺少有效 IDAT 或 IEND 块")

    channels = 3 if color_type == 2 else 4
    stride = width * channels
    expected_raw = height * (1 + stride)
    compressed_idat = b"".join(idat_parts)
    try:
        decomp = zlib.decompressobj()
        chunks: list[bytes] = []
        out_len = 0
        buf = compressed_idat
        while buf:
            piece = decomp.decompress(buf, (expected_raw + 1) - out_len)
            chunks.append(piece)
            out_len += len(piece)
            if out_len > expected_raw:
                raise ValueError(f"PNG 解压超出预期像素上限 {expected_raw} B（疑似压缩炸弹）")
            buf = decomp.unconsumed_tail
            if not piece and buf:
                raise ValueError("PNG zlib 流停滞且未达 EOF")
        raw = b"".join(chunks)
    except zlib.error as exc:
        raise ValueError(f"PNG IDAT zlib 解压失败: {exc}") from exc
    if len(raw) != expected_raw or not decomp.eof or decomp.unconsumed_tail or decomp.unused_data:
        raise ValueError(
            f"PNG 解压流长度或尾标异常: expected={expected_raw}, got={len(raw)}, eof={decomp.eof}, unused={len(decomp.unused_data)}"
        )

    out = bytearray(height * stride)
    prev = bytearray(stride)
    src_off = 0
    dst_off = 0
    for _ in range(height):
        ftype = raw[src_off]
        src_off += 1
        cur = bytearray(raw[src_off : src_off + stride])
        src_off += stride
        if ftype == 0:
            pass
        elif ftype == 1:
            for i in range(channels, stride):
                cur[i] = (cur[i] + cur[i - channels]) & 0xFF
        elif ftype == 2:
            for i in range(stride):
                cur[i] = (cur[i] + prev[i]) & 0xFF
        elif ftype == 3:
            for i in range(stride):
                left = cur[i - channels] if i >= channels else 0
                cur[i] = (cur[i] + ((left + prev[i]) >> 1)) & 0xFF
        elif ftype == 4:
            for i in range(stride):
                left = cur[i - channels] if i >= channels else 0
                up = prev[i]
                up_left = prev[i - channels] if i >= channels else 0
                cur[i] = (cur[i] + _paeth(left, up, up_left)) & 0xFF
        else:
            raise ValueError(f"未知 PNG 扫描线滤波器类型: {ftype}")
        out[dst_off : dst_off + stride] = cur
        prev = cur
        dst_off += stride

    return width, height, channels, bytes(out)


def _percentile_sorted(sorted_vals: list[float], q: float) -> float:
    if not sorted_vals:
        return 0.0
    if len(sorted_vals) == 1:
        return sorted_vals[0]
    pos = (q / 100.0) * (len(sorted_vals) - 1)
    lo = int(math.floor(pos))
    hi = min(len(sorted_vals) - 1, lo + 1)
    frac = pos - lo
    return sorted_vals[lo] * (1.0 - frac) + sorted_vals[hi] * frac


def analyze_png_bytes(png_bytes: bytes, block: int = 8) -> dict[str, float | int]:
    w, h, ch, pix = decode_png_rgba8(png_bytes)
    total = w * h
    lums: list[float] = [0.0] * total
    magenta_cnt = 0
    overexp_cnt = 0
    trans_cnt = 0
    sum_l = 0.0
    sum_l2 = 0.0

    idx = 0
    for p in range(total):
        r = pix[idx]
        g = pix[idx + 1]
        b = pix[idx + 2]
        a = pix[idx + 3] if ch == 4 else 255
        idx += ch
        if a < 250:
            trans_cnt += 1
        if r > 240 and g < 20 and b > 240:
            magenta_cnt += 1
        lum = 0.2126 * r + 0.7152 * g + 0.0722 * b
        lums[p] = lum
        sum_l += lum
        sum_l2 += lum * lum
        if lum > 250.0:
            overexp_cnt += 1

    bh, bw = h // block, w // block
    dead_blocks = 0
    total_blocks = bh * bw
    if total_blocks > 0:
        row_stride = w * ch
        for by in range(bh):
            for bx in range(bw):
                all_zero = True
                base_y = by * block
                base_x = bx * block
                for dy in range(block):
                    off = (base_y + dy) * row_stride + base_x * ch
                    for _ in range(block):
                        if pix[off] != 0 or pix[off + 1] != 0 or pix[off + 2] != 0:
                            all_zero = False
                            break
                        off += ch
                    if not all_zero:
                        break
                if all_zero:
                    dead_blocks += 1

    sorted_l = sorted(lums)
    p5 = _percentile_sorted(sorted_l, 5.0)
    p50 = _percentile_sorted(sorted_l, 50.0)
    p95 = _percentile_sorted(sorted_l, 95.0)
    mean_l = sum_l / total
    var_l = max(0.0, (sum_l2 / total) - (mean_l * mean_l))
    return {
        "width": w,
        "height": h,
        "srgb_p5": round(p5, 2),
        "srgb_p50": round(p50, 2),
        "srgb_p95": round(p95, 2),
        "srgb_span_p95_p5": round(p95 - p5, 2),
        "srgb_rms": round(math.sqrt(var_l), 2),
        "magenta_pct": round((magenta_cnt / total) * 100.0, 4),
        "dead_black_block_pct": round((dead_blocks / total_blocks) * 100.0, 3) if total_blocks else 0.0,
        "overexposed_pct": round((overexp_cnt / total) * 100.0, 2),
        "transparent_canvas_pct": round((trans_cnt / total) * 100.0, 3),
    }


def _role_tokens(role: str) -> set[str]:
    return {tok for tok in re.split(r"[^a-z0-9]+", role.lower()) if tok}


def _cosine_similarity(v1: object, v2: object) -> float | None:
    if not (isinstance(v1, list) and isinstance(v2, list) and len(v1) == 3 and len(v2) == 3):
        return None
    if not (all(_is_finite_num(x) for x in v1) and all(_is_finite_num(x) for x in v2)):
        return None
    ax, ay, az = float(v1[0]), float(v1[1]), float(v1[2])
    bx, by, bz = float(v2[0]), float(v2[1]), float(v2[2])
    na = math.sqrt(ax * ax + ay * ay + az * az)
    nb = math.sqrt(bx * bx + by * by + bz * bz)
    if na < 1e-8 or nb < 1e-8:
        return None
    return (ax * bx + ay * by + az * bz) / (na * nb)


def audit_aaa_render_gate(
    manifest: object,
    png_bytes: bytes | None = None,
) -> dict[str, object]:
    anti_toy_hits: list[dict[str, str]] = []
    pillar_failures: list[str] = []

    def _hit(code: str, detail: str) -> None:
        anti_toy_hits.append({"code": code, "detail": detail})

    if not isinstance(manifest, dict):
        _hit("AT-06", "顶层渲染清单必须为 JSON 对象")
        return {
            "verdict": "FAIL",
            "max_allowed_blind_score": 4.0,
            "anti_toy_hits": anti_toy_hits,
            "pillar_failures": pillar_failures,
            "frame_metrics": None,
        }

    # 1. 场景节点几何与主表面 PBR 槽位审计 (AT-01 / AT-02 / AT-03)
    nodes = manifest.get("scene_nodes", [])
    if not isinstance(nodes, list) or len(nodes) == 0:
        pillar_failures.append("scene_nodes 必须为非空数组")
    else:
        for i, node in enumerate(nodes):
            if not isinstance(node, dict):
                pillar_failures.append(f"scene_nodes[{i}] 必须为对象")
                continue
            name = str(node.get("name", f"node_{i}"))
            role = str(node.get("role", ""))
            tokens = _role_tokens(role) | _role_tokens(name)
            visible = node.get("visible", True) is not False
            is_collider = node.get("is_collision_proxy", False) is True
            if not visible or is_collider:
                continue

            gtype = str(node.get("geometry_type", "")).strip().lower()
            if (tokens & _REPRESENTATIONAL_ROLES) and gtype in _PRIMITIVE_GEOMS:
                _hit("AT-01", f"{name} ({role}): 使用原始几何 {node.get('geometry_type')} 冒充具象资产")

            if tokens & _PRIMARY_SURFACE_ROLES:
                if not (
                    node.get("has_base_color_tex") is True
                    and node.get("has_normal_tex") is True
                    and node.get("has_orm_or_roughness_tex") is True
                ):
                    _hit("AT-02", f"{name} ({role}): 主表面缺少 baseColor / normal / ORM(roughness) 完整物理贴图")
                if node.get("has_ao_map") is True and node.get("has_uv1") is not True:
                    _hit("AT-02", f"{name} ({role}): 挂载 aoMap 但漏绑 uv1 顶点属性（AO 静默失效）")

            uv_stretch = node.get("uv_stretch_ratio", 1.0)
            if not _is_finite_num(uv_stretch) or float(uv_stretch) > 2.5:
                _hit("AT-03", f"{name}: UV 拉伸比 {uv_stretch!r} 超出 2.5 上限")

    has_visible_primary = any(
        isinstance(nd, dict)
        and nd.get("visible", True) is not False
        and nd.get("is_collision_proxy", False) is not True
        and bool((_role_tokens(str(nd.get("role", ""))) | _role_tokens(str(nd.get("name", "")))) & _PRIMARY_SURFACE_ROLES)
        for nd in (nodes if isinstance(nodes, list) else [])
    )

    # 2. KTX2 / 法线模长 / 平铺接缝审计 (AT-03)
    textures = manifest.get("textures", [])
    if not isinstance(textures, list):
        pillar_failures.append("textures 必须为数组")
    elif has_visible_primary and len(textures) == 0:
        pillar_failures.append("存在可见主表面但 textures 清单为空")
    else:
        for i, tex in enumerate(textures):
            if not isinstance(tex, dict):
                pillar_failures.append(f"textures[{i}] 必须为对象")
                continue
            tname = str(tex.get("name", f"tex_{i}"))
            slot = str(tex.get("slot", "")).lower()
            enc = str(tex.get("encoding", "")).lower()
            cspace = str(tex.get("color_space", "")).lower()

            seam_rmse = tex.get("seam_rmse", 0.0)
            if _is_finite_num(seam_rmse) and float(seam_rmse) > 1.5:
                _hit("AT-03", f"{tname}: 平铺跨边接缝 seam_rmse={seam_rmse} > 1.5")

            if slot in ("normal", "normaltexture", "normalmap"):
                if enc in ("etc1s", "basis-lz", "lossy_vp8", "jpeg", "jpg"):
                    _hit("AT-03", f"{tname}: 法线贴图严禁使用有损色度/低码率编码 {enc!r}（须用 UASTC 或无损 VP8L）")
                if cspace != "linear":
                    _hit("AT-03", f"{tname}: 法线贴图色彩空间必须为 'linear'（当前 {cspace!r}）")
                if tex.get("normal_mode_2ch") is True:
                    _hit("AT-03", f"{tname}: 标准 Three.js PBR 禁用双通道 --normal_mode")
                bad_unit = tex.get("bad_unit_normal_ratio", 0.0)
                if not _is_finite_num(bad_unit) or float(bad_unit) > 0.02:
                    _hit("AT-03", f"{tname}: 偏离单位模长法线纹素占比 {bad_unit!r} > 0.02")
            elif slot in ("orm", "metallicroughness", "roughness", "occlusion"):
                if cspace != "linear":
                    _hit("AT-03", f"{tname}: 物理标量贴图 ({slot}) 色彩空间必须为 'linear'")
                if enc in ("lossy_vp8", "jpeg", "jpg"):
                    _hit("AT-03", f"{tname}: 物理标量贴图 ({slot}) 严禁使用有损光栅编码 {enc!r}")
                elif enc in ("etc1s", "basis-lz"):
                    pillar_failures.append(f"{tname}: ORM/粗糙度数据图应采用 UASTC 线性压缩而非 {enc!r}")
            elif slot in ("basecolor", "albedo", "emissive"):
                if cspace != "srgb":
                    pillar_failures.append(f"{tname}: 颜色贴图 ({slot}) 色彩空间必须为 'srgb'")
                if tex.get("has_baked_directional_shadow") is True:
                    _hit("AT-03", f"{tname}: BaseColor 烤入定向死黑阴影")

    # 3. PMREM IBL 辐射度与下半球黑电平审计 (AT-04)
    ibl = manifest.get("ibl")
    if not isinstance(ibl, dict):
        pillar_failures.append("缺少 ibl 配置对象")
    else:
        if ibl.get("source_is_hdr_float") is not True or ibl.get("pmrem_prefiltered") is not True:
            _hit("AT-04", "环境光未采用浮点 HDR 经 PMREMGenerator 预过滤（严禁 8-bit LDR 直喂 PMREM）")
        peak_y = ibl.get("peak_linear_y", 0.0)
        if not _is_finite_num(peak_y) or float(peak_y) < 4.0:
            _hit("AT-04", f"IBL 太阳/高光线性辐射峰 peak_linear_y={peak_y!r} < 4.0（高光死灰）")
        low_p10 = ibl.get("lower_hemisphere_p10", 1.0)
        if not _is_finite_num(low_p10) or float(low_p10) > 0.25:
            _hit("AT-04", f"IBL 下半球黑电平 lower_hemisphere_p10={low_p10!r} > 0.25（引发全局暗部抬灰）")
        if ibl.get("has_seam_or_pole_pinch") is True:
            _hit("AT-04", "天空盒存在 +-180 度经度裂缝或天顶极点星状捏合")

    # 4. 局内原生 HTML 表单 HUD 与 <details> 抽屉击穿审计 (AT-05)
    hud = manifest.get("hud", {})
    if not isinstance(hud, dict):
        pillar_failures.append("hud 字段必须为对象")
    else:
        controls = hud.get("controls", [])
        if not isinstance(controls, list):
            pillar_failures.append("hud.controls 必须为数组")
        else:
            for c_idx, c in enumerate(controls):
                if not isinstance(c, dict):
                    pillar_failures.append(f"hud.controls[{c_idx}] 必须为对象")
                    continue
                tag = str(c.get("tag", "")).strip().lower()
                in_play = c.get("in_active_gameplay", True) is True
                vis = c.get("visible", False) is True or (
                    _is_finite_num(c.get("bbox_width", 0))
                    and _is_finite_num(c.get("bbox_height", 0))
                    and float(c.get("bbox_width", 0)) > 0.0
                    and float(c.get("bbox_height", 0)) > 0.0
                )
                if in_play and vis:
                    if tag in ("select", "input", "textarea"):
                        _hit("AT-05", f"活跃游玩视口暴露原生 HTML <{tag}> 控件 ({c.get('id', 'unnamed')})")
                    elif tag == "button" and c.get("native_unstyled") is True:
                        _hit("AT-05", f"活跃游玩视口暴露未样式化系统默认 <button> ({c.get('id', 'unnamed')})")

        css_text = str(hud.get("css_snippet", ""))
        html_text = str(hud.get("html_snippet", ""))
        if html_text:
            if "<details" in html_text.lower() and re.search(r"<(select|input|textarea)\b", html_text, re.I):
                has_flex_body = bool(re.search(r"display\s*:\s*(?:inline-)?(?:flex|grid|block)", css_text, re.I))
                has_closed_guard = bool(
                    re.search(r":not\(\s*\[open\]\s*\)[^{]*\{[^}]*display\s*:\s*none", css_text, re.I)
                )
                if has_flex_body and not has_closed_guard:
                    _hit("AT-05", "<details> 折叠抽屉子容器设置 display:flex/grid 但缺少 :not([open]){display:none} 隐藏守卫")
            stripped_details = re.sub(r"<details\b[\s\S]*?</details>", "", html_text, flags=re.I)
            if re.search(r"<(select|textarea)\b(?![^>]*\bhidden\b)", stripped_details, re.I) or re.search(
                r"<input\b(?![^>]*\btype\s*=\s*['\"]hidden['\"])(?![^>]*\bhidden\b)", stripped_details, re.I
            ):
                _hit("AT-05", "HUD HTML 片段在折叠抽屉外直接暴露原生 <select>/<input>/<textarea> 表单控件")

    # 5. 七大支柱渲染管线、阴影、大气与合批预算审计 (AT-06 & Pillar Gates)
    pipe = manifest.get("pipeline")
    if not isinstance(pipe, dict):
        pillar_failures.append("缺少 pipeline 配置对象")
    else:
        tm = pipe.get("tone_mapping")
        if tm not in _VALID_TONE_MAPPINGS:
            _hit("AT-06", f"非法或幻觉色调映射常量 tone_mapping={tm!r}（严禁 PBRNeutralToneMapping/NoToneMapping）")
        elif tm == "AgXToneMapping":
            hemi = pipe.get("hemisphere_intensity", 0.0)
            env_i = pipe.get("env_intensity", 0.0)
            if (_is_finite_num(hemi) and float(hemi) > 0.35) or (_is_finite_num(env_i) and float(env_i) > 0.65):
                _hit("AT-04", f"AgXToneMapping 搭配过高底光 (hemisphere={hemi}, env={env_i}) 触发 P5 暗部抬灰")

        if pipe.get("aa_mode") == "fxaa":
            if not (pipe.get("output_color_transform") is False and pipe.get("fxaa_after_render_output") is True):
                _hit("AT-06", "FXAA 未在 outputColorTransform=false + renderOutput() 之后的 sRGB 显示域执行")

        if pipe.get("gtao_enabled") is True:
            if pipe.get("gtao_applied_to") == "final_lit_color":
                _hit("AT-06", "GTAO 直接乘在最终已受光颜色上抹黑直射高光（须经 builtinAOContext 仅作用于间接光）")
            elif pipe.get("gtao_applied_to") != "indirect_builtin_ao_context":
                pillar_failures.append("开启 GTAO 时 gtao_applied_to 须为 'indirect_builtin_ao_context'")
            if pipe.get("gtao_denoise_in_rtt") is False:
                pillar_failures.append("DenoiseNode 未经 rtt() 离屏物化，将在主通道过绘制片元内重复执行 17-tap 采样")

        sh_type = pipe.get("shadow_map_type")
        if sh_type == "PCFSoftShadowMap":
            pillar_failures.append("PCFSoftShadowMap 自 Three.js r186 已弃用，请改用内置 20-tap Vogel 软阴影的 PCFShadowMap")
        elif sh_type not in ("PCFShadowMap", "VSMShadowMap"):
            pillar_failures.append(f"未启用软阴影过滤 shadow_map_type={sh_type!r}")

        extent = pipe.get("arena_extent_m", 0.0)
        if _is_finite_num(extent) and float(extent) > 45.0 and pipe.get("csm_enabled") is not True:
            pillar_failures.append(f"场景尺度 arena_extent_m={extent} > 45m 但未挂载 CSMShadowNode/CSM 级联阴影")

        if pipe.get("bloom_enabled") is True:
            b_src = pipe.get("bloom_source")
            b_thr = pipe.get("bloom_threshold", 0.0)
            if b_src != "emissive_mrt" and (not _is_finite_num(b_thr) or float(b_thr) < 0.85):
                pillar_failures.append(f"全屏颜色泛光阈值 bloom_threshold={b_thr!r} < 0.85 且未走 emissive MRT 隔离")

        cos_sun = _cosine_similarity(pipe.get("sky_sun_direction"), pipe.get("directional_light_direction"))
        if cos_sun is None or cos_sun < 0.98:
            pillar_failures.append(f"SkyMesh 大气太阳向量与主方向光夹角余弦 {cos_sun!r} < 0.98（光影方向脱节）")

    batch = manifest.get("batching")
    if not isinstance(batch, dict):
        pillar_failures.append("缺少 batching 配置对象")
    else:
        dc = batch.get("frame_draw_calls")
        budget = batch.get("draw_call_budget", 150)
        if not (_is_strict_int(dc) and _is_strict_int(budget) and 0 < int(dc) <= int(budget) <= 150):
            _hit("AT-06", f"单帧 Draw Calls ({dc!r}) 超出桌面 3A 预算上限 ({budget!r} <= 150) 或数值非法")
        reps = batch.get("repeated_archetypes", [])
        if not isinstance(reps, list):
            pillar_failures.append("batching.repeated_archetypes 必须为数组")
        else:
            for r_idx, item in enumerate(reps):
                if not isinstance(item, dict):
                    pillar_failures.append(f"batching.repeated_archetypes[{r_idx}] 必须为对象")
                    continue
                cnt = item.get("count", 0)
                mode = item.get("mode", "")
                if not _is_strict_int(cnt) or int(cnt) < 0:
                    pillar_failures.append(f"batching.repeated_archetypes[{r_idx}].count={cnt!r} 须为非负整数")
                elif int(cnt) >= 8 and mode not in _BATCH_MODES:
                    _hit("AT-06", f"重复资产 {item.get('name', 'archetype')} 数量={cnt} >= 8 未采用 InstancedMesh/BatchedMesh")

    # 6. 实机 8-bit PNG 截图分位与坏像素门禁 (AT-04 / AT-06)
    frame_metrics: dict[str, float | int] | None = None
    if png_bytes is not None:
        try:
            frame_metrics = analyze_png_bytes(png_bytes)
        except ValueError as exc:
            _hit("AT-06", f"实机截图 PNG 解码失败: {exc}")
        else:
            max_p5 = float(manifest.get("max_srgb_p5", 32.0)) if _is_finite_num(manifest.get("max_srgb_p5", 32.0)) else 32.0
            min_span = (
                float(manifest.get("min_srgb_span", 95.0))
                if _is_finite_num(manifest.get("min_srgb_span", 95.0))
                else 95.0
            )
            if float(frame_metrics["magenta_pct"]) > 0.05:
                _hit("AT-06", f"截图检出材质丢失洋红像素 {frame_metrics['magenta_pct']}% > 0.05%")
            if float(frame_metrics["dead_black_block_pct"]) > 1.0:
                _hit("AT-06", f"截图检出 8x8 NaN/SSR 死黑块 {frame_metrics['dead_black_block_pct']}% > 1.0%")
            if float(frame_metrics["overexposed_pct"]) > 18.0:
                _hit("AT-06", f"截图检出大面积过曝死白 {frame_metrics['overexposed_pct']}% > 18.0%")
            if float(frame_metrics["transparent_canvas_pct"]) > 1.0:
                _hit("AT-06", f"截图检出 WebGPU 透明画布漏底 {frame_metrics['transparent_canvas_pct']}% > 1.0%")
            if float(frame_metrics["srgb_p5"]) > max_p5:
                _hit("AT-04", f"截图暗部黑电平抬灰 sRGB P5={frame_metrics['srgb_p5']} > {max_p5}")
            if float(frame_metrics["srgb_span_p95_p5"]) < min_span:
                _hit("AT-04", f"截图明暗动态跨度塌缩 P95-P5={frame_metrics['srgb_span_p95_p5']} < {min_span}")

    if anti_toy_hits:
        cap = 4.0
        verdict = "FAIL"
    elif pillar_failures:
        cap = 6.5
        verdict = "FAIL"
    else:
        cap = 10.0
        verdict = "PASS"

    return {
        "verdict": verdict,
        "max_allowed_blind_score": cap,
        "anti_toy_hits": anti_toy_hits,
        "pillar_failures": pillar_failures,
        "frame_metrics": frame_metrics,
    }


def _encode_test_png_rgba(w: int, h: int, pixel_fn) -> bytes:
    """生成带混合扫描线滤波器 (0..4) 的标准 8-bit RGBA PNG 供确定性自检。"""
    def _chunk(ctype: bytes, payload: bytes) -> bytes:
        crc = zlib.crc32(payload, zlib.crc32(ctype)) & 0xFFFFFFFF
        return struct.pack(">I4s", len(payload), ctype) + payload + struct.pack(">I", crc)

    ihdr = struct.pack(">IIBBBBB", w, h, 8, 6, 0, 0, 0)
    stride = w * 4
    raw = bytearray()
    prev = bytearray(stride)
    for y in range(h):
        cur = bytearray(stride)
        for x in range(w):
            r, g, b, a = pixel_fn(x, y, w, h)
            off = x * 4
            cur[off], cur[off + 1], cur[off + 2], cur[off + 3] = r, g, b, a
        ftype = y % 5
        filt = bytearray(stride)
        for i in range(stride):
            left = cur[i - 4] if i >= 4 else 0
            up = prev[i]
            up_left = prev[i - 4] if i >= 4 else 0
            if ftype == 0:
                filt[i] = cur[i]
            elif ftype == 1:
                filt[i] = (cur[i] - left) & 0xFF
            elif ftype == 2:
                filt[i] = (cur[i] - up) & 0xFF
            elif ftype == 3:
                filt[i] = (cur[i] - ((left + up) >> 1)) & 0xFF
            else:
                filt[i] = (cur[i] - _paeth(left, up, up_left)) & 0xFF
        raw.append(ftype)
        raw.extend(filt)
        prev = cur
    return _PNG_SIG + _chunk(b"IHDR", ihdr) + _chunk(b"IDAT", zlib.compress(bytes(raw), 6)) + _chunk(b"IEND", b"")


def _require(cond: bool, msg: str) -> None:
    if not cond:
        raise RuntimeError(f"SELFTEST_FAILED: {msg}")


def _run_selftest() -> None:
    good_manifest: dict[str, object] = {
        "scene_nodes": [
            {
                "name": "coast_asphalt_road",
                "role": "road_track",
                "geometry_type": "BufferGeometry",
                "has_base_color_tex": True,
                "has_normal_tex": True,
                "has_orm_or_roughness_tex": True,
                "has_ao_map": True,
                "has_uv1": True,
                "uv_stretch_ratio": 1.15,
            },
            {
                "name": "black_pine_cluster",
                "role": "tree_foliage",
                "geometry_type": "BufferGeometry",
                "has_base_color_tex": True,
                "has_normal_tex": True,
                "has_orm_or_roughness_tex": True,
            },
            {
                "name": "UCX_car_hull",
                "role": "vehicle_collider",
                "geometry_type": "CapsuleGeometry",
                "visible": False,
                "is_collision_proxy": True,
            },
        ],
        "textures": [
            {"name": "asphalt_albedo.ktx2", "slot": "baseColor", "encoding": "etc1s", "color_space": "srgb"},
            {
                "name": "asphalt_normal.ktx2",
                "slot": "normal",
                "encoding": "uastc",
                "color_space": "linear",
                "bad_unit_normal_ratio": 0.0,
            },
            {"name": "asphalt_orm.ktx2", "slot": "orm", "encoding": "uastc", "color_space": "linear"},
        ],
        "ibl": {
            "source_is_hdr_float": True,
            "pmrem_prefiltered": True,
            "peak_linear_y": 15.2,
            "lower_hemisphere_p10": 0.0032,
            "has_seam_or_pole_pinch": False,
        },
        "hud": {
            "controls": [{"id": "arcane-card-q", "tag": "div", "in_active_gameplay": True, "visible": True}],
            "html_snippet": "<details class='match-setup-drawer'><div class='body'><select></select></div></details>",
            "css_snippet": ".body { display: flex; } .match-setup-drawer:not([open]) .body { display: none; }",
        },
        "pipeline": {
            "tone_mapping": "ACESFilmicToneMapping",
            "aa_mode": "fxaa",
            "output_color_transform": False,
            "fxaa_after_render_output": True,
            "gtao_enabled": True,
            "gtao_applied_to": "indirect_builtin_ao_context",
            "gtao_denoise_in_rtt": True,
            "shadow_map_type": "PCFShadowMap",
            "arena_extent_m": 140.0,
            "csm_enabled": True,
            "bloom_enabled": True,
            "bloom_source": "emissive_mrt",
            "sky_sun_direction": [0.52, 0.42, -0.74],
            "directional_light_direction": [0.52, 0.42, -0.74],
        },
        "batching": {
            "frame_draw_calls": 84,
            "draw_call_budget": 150,
            "repeated_archetypes": [
                {"name": "coast_pine", "count": 64, "mode": "InstancedMesh"},
                {"name": "guardrail_kit", "count": 48, "mode": "BatchedMesh"},
            ],
        },
    }

    good_png = _encode_test_png_rgba(
        64,
        64,
        lambda x, y, w, h: (
            int(6 + 225 * ((x / (w - 1)) ** 1.8)),
            int(8 + 210 * ((x / (w - 1)) ** 1.8)),
            int(10 + 185 * ((x / (w - 1)) ** 1.6)),
            255,
        ),
    )
    res_ok = audit_aaa_render_gate(good_manifest, good_png)
    _require(res_ok["verdict"] == "PASS" and res_ok["max_allowed_blind_score"] == 10.0, f"good case failed: {res_ok}")

    # 验证 AT-01..AT-06 每一类玩具缺陷均独立触发 <= 4.0 FAIL 强否决
    toy_cases: list[tuple[str, dict[str, object], bytes | None]] = [
        (
            "AT-01",
            {**good_manifest, "scene_nodes": [{"name": "pine", "role": "tree", "geometry_type": "IcosahedronGeometry"}]},
            good_png,
        ),
        (
            "AT-02",
            {
                **good_manifest,
                "scene_nodes": [
                    {
                        "name": "lane",
                        "role": "lane_ground",
                        "geometry_type": "BufferGeometry",
                        "has_base_color_tex": True,
                        "has_normal_tex": True,
                        "has_orm_or_roughness_tex": True,
                        "has_ao_map": True,
                        "has_uv1": False,
                    }
                ],
            },
            good_png,
        ),
        (
            "AT-03",
            {
                **good_manifest,
                "textures": [
                    {
                        "name": "rock_normal.webp",
                        "slot": "normal",
                        "encoding": "lossy_vp8",
                        "color_space": "linear",
                        "bad_unit_normal_ratio": 0.0581,
                    }
                ],
            },
            good_png,
        ),
        (
            "AT-04",
            {**good_manifest, "ibl": {**good_manifest["ibl"], "source_is_hdr_float": False, "peak_linear_y": 1.0}},
            _encode_test_png_rgba(32, 32, lambda x, y, w, h: (90, 92, 95, 255)),
        ),
        (
            "AT-05",
            {
                **good_manifest,
                "hud": {
                    "controls": [],
                    "html_snippet": "<details class='drawer'><div class='b'><select></select></div></details>",
                    "css_snippet": ".b { display: flex; }",
                },
            },
            good_png,
        ),
        (
            "AT-06",
            {
                **good_manifest,
                "pipeline": {**good_manifest["pipeline"], "tone_mapping": "PBRNeutralToneMapping"},
                "batching": {
                    "frame_draw_calls": 260,
                    "draw_call_budget": 150,
                    "repeated_archetypes": [{"name": "tree", "count": 32, "mode": "Mesh"}],
                },
            },
            good_png,
        ),
    ]
    for expected_code, bad_m, bad_img in toy_cases:
        rep = audit_aaa_render_gate(bad_m, bad_img)
        codes = {h["code"] for h in rep["anti_toy_hits"]}
        _require(
            rep["verdict"] == "FAIL" and rep["max_allowed_blind_score"] == 4.0 and expected_code in codes,
            f"expected {expected_code} <=4.0 cap, got {rep}",
        )

    # 非玩具级管线缺口（例如 r186 弃用 PCFSoftShadowMap）封顶 6.5 FAIL
    pillar_only = {
        **good_manifest,
        "pipeline": {**good_manifest["pipeline"], "shadow_map_type": "PCFSoftShadowMap"},
    }
    rep_p = audit_aaa_render_gate(pillar_only, good_png)
    _require(rep_p["verdict"] == "FAIL" and rep_p["max_allowed_blind_score"] == 6.5, f"pillar cap mismatch: {rep_p}")

    # 损坏 zlib IDAT 流与抽屉外裸 <select> 同样优雅拦截不抛未捕获异常
    bad_idat_payload = b"corrupt_deflate_stream"
    bad_idat_crc = zlib.crc32(bad_idat_payload, zlib.crc32(b"IDAT")) & 0xFFFFFFFF
    corrupt_png = (
        good_png[:33]
        + struct.pack(">I4s", len(bad_idat_payload), b"IDAT")
        + bad_idat_payload
        + struct.pack(">I", bad_idat_crc)
        + good_png[-12:]
    )
    rep_corrupt = audit_aaa_render_gate(
        {**good_manifest, "hud": {"controls": [], "html_snippet": "<div class='hud'><select></select></div>"}},
        corrupt_png,
    )
    corrupt_codes = {h["code"] for h in rep_corrupt["anti_toy_hits"]}
    _require(
        rep_corrupt["verdict"] == "FAIL"
        and rep_corrupt["max_allowed_blind_score"] == 4.0
        and {"AT-05", "AT-06"}.issubset(corrupt_codes),
        f"corrupt/bare-select check failed: {rep_corrupt}",
    )

    # 压缩炸弹（4 MB 零流伪装 8x8 PNG）、截断 Adler32 与尾随垃圾字节均在上限内被 decode_png_rgba8 拒绝
    small_png = _encode_test_png_rgba(8, 8, lambda x, y, w, h: (20, 40, 60, 255))
    bomb_idat = zlib.compress(b"\x00" * (4 * 1024 * 1024), 9)
    valid_idat = zlib.compress((b"\x00" + b"\x10" * 32) * 8, 6)
    for bad_stream in (bomb_idat, valid_idat[:-2], valid_idat + b"EXTRA"):
        crc = zlib.crc32(bad_stream, zlib.crc32(b"IDAT")) & 0xFFFFFFFF
        crafted = small_png[:33] + struct.pack(">I4s", len(bad_stream), b"IDAT") + bad_stream + struct.pack(">I", crc) + small_png[-12:]
        rejected = False
        try:
            decode_png_rgba8(crafted)
        except ValueError:
            rejected = True
        _require(rejected, "malformed/bomb zlib stream should raise ValueError")


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--selftest", action="store_true", help="运行内置确定性自检")
    ap.add_argument("--manifest", type=Path, help="渲染管线与 HUD 清单 JSON")
    ap.add_argument("--screenshot", type=Path, help="可选 8-bit RGB/RGBA 实机截图 PNG")
    args = ap.parse_args(argv)

    if args.selftest:
        _run_selftest()
        print(json.dumps({"selftest": "PASS"}, ensure_ascii=False))
        return 0
    if args.manifest is None:
        ap.error("必须提供 --manifest <path.json> 或 --selftest")
    try:
        manifest = _load_strict_json(args.manifest.read_text(encoding="utf-8"))
        png_data = args.screenshot.read_bytes() if args.screenshot is not None else None
    except (OSError, UnicodeError, ValueError) as exc:
        print(json.dumps({"verdict": "FAIL", "error": str(exc)}, ensure_ascii=False), file=sys.stderr)
        return 2
    report = audit_aaa_render_gate(manifest, png_data)
    print(json.dumps(report, ensure_ascii=False, indent=2))
    return 0 if report["verdict"] == "PASS" else 1


if __name__ == "__main__":
    sys.exit(main())
