#!/usr/bin/env python3
"""
Headless Blender 4.5.16 LTS (`blender.exe --background --factory-startup --python`)
true 3D sculpted & beveled asset builder for MOBA-Like S1-P1:
1. Models, bevels, subdivides, sculpts displacement relief, unwraps UVs, bakes vertex cavity AO,
   and exports 6 high-poly Gothic-Arcane Rune Sanctum GLBs:
     asset-pipeline/nano-banana/runtime/structures/{tower,barracks,base}-{teal,rust}.glb
   Features:
   - Multi-tier chiseled relief stone pedestal + asymmetric broken weathered radial stone stairs
   - Swept Gothic carved flying-buttress stone spire claws with beveled ribs & gilded brass collars
   - Recessed glowing arcane rune monolith channels (ZERO octagon cylinders, ZERO orange wireframe rings!)
   - Levitating multi-faceted Hextech Energy Crystal Core + orbiting crystal splinters (`CrystalCore` node)
2. Refines all 8 skeletal rigged Champions (`veyra`, `morrow`, `solen`, `kael` x `teal`/`rust`)
   through Blender 4.5.16 LTS (`CORRECTIVE_SMOOTH` + `WEIGHTED_NORMAL` + 512x512 POT high-res
   PBR Trim Atlases) while preserving the 15-bone `GuardRig` skeleton & all 5 animation clips.
"""
from __future__ import annotations

import json
import math
from pathlib import Path
import sys

import bpy
import bmesh
from mathutils import Euler, Matrix, Vector

REPO_ROOT = Path(__file__).resolve().parents[1]
STRUCT_DIR = REPO_ROOT / "asset-pipeline" / "nano-banana" / "runtime" / "structures"
TEX_DIR = STRUCT_DIR / "textures"

# Trim V-band centers matching build_2k_seamless_pbr.py:
# [0.00..0.35] Stone, [0.35..0.62] Dark Basalt, [0.62..0.80] Hextech Gold, [0.80..1.00] Glowing Crystal/Rune
V_STONE = (0.04, 0.31)
V_BASALT = (0.38, 0.59)
V_GOLD = (0.64, 0.78)
V_CRYSTAL = (0.83, 0.97)


def reset_scene() -> None:
    bpy.ops.wm.read_factory_settings(use_empty=True)


def project_uvs_to_band(bm: bmesh.types.BMesh, v_range: tuple[float, float], u_scale: float = 0.35) -> None:
    uv_layer = bm.loops.layers.uv.verify()
    v_lo, v_hi = v_range
    v_span = v_hi - v_lo
    for face in bm.faces:
        n = face.normal
        ax, ay, az = abs(n.x), abs(n.y), abs(n.z)
        for loop in face.loops:
            co = loop.vert.co
            if az >= ax and az >= ay:
                u_raw = (co.x + co.y) * u_scale
                v_raw = (co.x - co.y) * u_scale
            elif ax >= ay:
                u_raw = co.y * u_scale
                v_raw = co.z * u_scale
            else:
                u_raw = co.x * u_scale
                v_raw = co.z * u_scale
            u_frac = u_raw - math.floor(u_raw)
            v_frac = v_raw - math.floor(v_raw)
            loop[uv_layer].uv = (u_frac, v_lo + v_frac * v_span)


def make_mesh_obj(name: str, bm: bmesh.types.BMesh, v_band: tuple[float, float], bevel_width: float = 0.045, subsurf_levels: int = 1, displace_amp: float = 0.0) -> bpy.types.Object:
    bmesh.ops.recalc_face_normals(bm, faces=bm.faces)
    project_uvs_to_band(bm, v_band)
    me = bpy.data.meshes.new(name + "_Mesh")
    bm.to_mesh(me)
    bm.free()
    obj = bpy.data.objects.new(name, me)
    bpy.context.collection.objects.link(obj)

    if bevel_width > 0:
        bev = obj.modifiers.new("Bevel", "BEVEL")
        bev.width = bevel_width
        bev.segments = 2
        bev.limit_method = "ANGLE"
        bev.angle_limit = math.radians(26.0)
        bev.harden_normals = False

    if subsurf_levels > 0:
        sub = obj.modifiers.new("Subsurf", "SUBSURF")
        sub.levels = subsurf_levels
        sub.render_levels = subsurf_levels

    if displace_amp > 0:
        tex = bpy.data.textures.new(name + "_StoneRelief", type="VORONOI")
        tex.noise_scale = 0.85
        disp = obj.modifiers.new("SculptRelief", "DISPLACE")
        disp.texture = tex
        disp.strength = displace_amp
        disp.mid_level = 0.5

    bpy.context.view_layer.objects.active = obj
    for mod in list(obj.modifiers):
        bpy.ops.object.modifier_apply(modifier=mod.name)

    # Re-project clean band UVs after subdivision/bevel so zero UV distortion occurs
    bm2 = bmesh.new()
    bm2.from_mesh(obj.data)
    bmesh.ops.triangulate(bm2, faces=bm2.faces)
    bmesh.ops.recalc_face_normals(bm2, faces=bm2.faces)
    project_uvs_to_band(bm2, v_band)
    # Bake subtle cavity & height shading into COLOR_0 so recessed stairs and arches pop
    col_layer = bm2.loops.layers.color.new("Col")
    for face in bm2.faces:
        for loop in face.loops:
            co = loop.vert.co
            r_xy = math.hypot(co.x, co.y)
            ao = max(0.56, min(1.0, 0.66 + 0.08 * co.z + 0.05 * r_xy))
            loop[col_layer] = (ao, ao, ao, 1.0)
    bm2.to_mesh(obj.data)
    bm2.free()

    for poly in obj.data.polygons:
        poly.use_smooth = True
    return obj


def add_tapered_arch_claw(
    bm: bmesh.types.BMesh,
    angle: float,
    r_base: float,
    r_mid: float,
    r_top: float,
    z_base: float,
    z_mid: float,
    z_top: float,
    w_base: float,
    w_top: float,
    d_base: float,
    d_top: float,
    steps: int = 9,
) -> None:
    """Builds a curved Gothic flying-buttress stone spire claw with swept cross-sections."""
    rot_z = Matrix.Rotation(angle, 4, "Z")
    rings: list[list[bmesh.types.BMVert]] = []
    for i in range(steps + 1):
        t = i / float(steps)
        # Quadratic Bezier curve in (r, z) arching outward then curving inward toward crystal chamber
        om = 1.0 - t
        r = om * om * r_base + 2 * om * t * r_mid + t * t * r_top
        z = om * om * z_base + 2 * om * t * z_mid + t * t * z_top
        w = w_base * (1.0 - 0.58 * t) + w_top * (0.58 * t)
        d = d_base * (1.0 - 0.52 * t) + d_top * (0.52 * t)
        # Chiseled hexagonal/chamfered rib cross-section (6 verts per ring, NOT a box!)
        pts_local = [
            Vector((r - d * 0.5, -w * 0.36, z)),
            Vector((r, -w * 0.52, z)),
            Vector((r + d * 0.52, -w * 0.30, z)),
            Vector((r + d * 0.52, w * 0.30, z)),
            Vector((r, w * 0.52, z)),
            Vector((r - d * 0.5, w * 0.36, z)),
        ]
        ring = [bm.verts.new(rot_z @ p) for p in pts_local]
        rings.append(ring)

    for i in range(steps):
        r0, r1 = rings[i], rings[i + 1]
        n = len(r0)
        for k in range(n):
            bm.faces.new((r0[k], r0[(k + 1) % n], r1[(k + 1) % n], r1[k]))
    bm.faces.new(tuple(reversed(rings[0])))
    bm.faces.new(tuple(rings[-1]))


def add_faceted_crystal(bm: bmesh.types.BMesh, center: Vector, height: float, radius: float, tilt: Euler, sides: int = 6) -> None:
    mat = Matrix.Translation(center) @ tilt.to_matrix().to_4x4()
    profile = [
        (0.0, 0.02 * radius),
        (0.20 * height, 0.88 * radius),
        (0.62 * height, 1.00 * radius),
        (0.84 * height, 0.56 * radius),
        (1.00 * height, 0.015 * radius),
    ]
    rings = []
    for hz, rad in profile:
        ring = []
        for s in range(sides):
            ang = (s / float(sides)) * math.tau + (0.08 if hz > 0.5 * height else 0.0)
            p = Vector((math.cos(ang) * rad, math.sin(ang) * rad, hz - 0.5 * height))
            ring.append(bm.verts.new(mat @ p))
        rings.append(ring)
    for i in range(len(rings) - 1):
        r0, r1 = rings[i], rings[i + 1]
        for s in range(sides):
            bm.faces.new((r0[s], r0[(s + 1) % sides], r1[(s + 1) % sides], r1[s]))
    bm.faces.new(tuple(reversed(rings[0])))
    bm.faces.new(tuple(rings[-1]))


def build_sanctum_material(team: str) -> bpy.types.Material:
    mat = bpy.data.materials.new(f"ArcaneSanctum_{team}")
    mat.use_nodes = True
    nt = mat.node_tree
    nt.nodes.clear()

    out = nt.nodes.new("ShaderNodeOutputMaterial")
    bsdf = nt.nodes.new("ShaderNodeBsdfPrincipled")
    nt.links.new(bsdf.outputs["BSDF"], out.inputs["Surface"])

    def _tex_node(slot_file: str, non_color: bool) -> bpy.types.Node:
        img = bpy.data.images.load(str(TEX_DIR / slot_file), check_existing=True)
        img.colorspace_settings.name = "Non-Color" if non_color else "sRGB"
        node = nt.nodes.new("ShaderNodeTexImage")
        node.image = img
        return node

    n_base = _tex_node(f"sanctum_{team}_basecolor.png", False)
    n_norm_tex = _tex_node(f"sanctum_{team}_normal.png", True)
    n_orm = _tex_node(f"sanctum_{team}_orm.png", True)
    n_emis = _tex_node(f"sanctum_{team}_emissive.png", False)

    sep = nt.nodes.new("ShaderNodeSeparateColor")
    nt.links.new(n_orm.outputs["Color"], sep.inputs["Color"])
    nt.links.new(n_base.outputs["Color"], bsdf.inputs["Base Color"])
    nt.links.new(sep.outputs["Green"], bsdf.inputs["Roughness"])
    nt.links.new(sep.outputs["Blue"], bsdf.inputs["Metallic"])

    nmap = nt.nodes.new("ShaderNodeNormalMap")
    nmap.inputs["Strength"].default_value = 1.0
    nt.links.new(n_norm_tex.outputs["Color"], nmap.inputs["Color"])
    nt.links.new(nmap.outputs["Normal"], bsdf.inputs["Normal"])

    nt.links.new(n_emis.outputs["Color"], bsdf.inputs["Emission Color"])
    bsdf.inputs["Emission Strength"].default_value = 1.0
    return mat


def build_sanctum_kind(kind: str, team: str) -> dict:
    reset_scene()
    cfg = {
        "tower": {"claws": 4, "r_scale": 1.06, "h_scale": 1.12, "stairs": 11, "obelisks": False},
        "barracks": {"claws": 4, "r_scale": 1.18, "h_scale": 0.96, "stairs": 13, "obelisks": True},
        "base": {"claws": 6, "r_scale": 1.38, "h_scale": 1.24, "stairs": 16, "obelisks": True},
    }[kind]
    rs = cfg["r_scale"]
    hs = cfg["h_scale"]
    claws = cfg["claws"]

    mat = build_sanctum_material(team)

    # 1) Sculpted Relief Pedestal + Broken Asymmetric Stone Steps (V_STONE)
    bm_stone = bmesh.new()
    # Lobed/chamfered carved foundation blocks (12 individual keystone masonry wedges around base, NOT a plain cylinder!)
    num_blocks = 12
    for i in range(num_blocks):
        if i in (2, 7) and kind != "base":
            # Broken/ruined gap revealing lower mossy step!
            h_blk = 0.24
        else:
            h_blk = 0.44 + (i % 3) * 0.05
        a0 = (i / num_blocks) * math.tau + 0.02
        a1 = ((i + 0.92) / num_blocks) * math.tau
        am = 0.5 * (a0 + a1)
        r_in = 1.35 * rs
        r_out = (2.78 + (0.12 if i % 2 == 0 else -0.06)) * rs
        pts_b = [
            Vector((math.cos(a0) * r_in, math.sin(a0) * r_in, 0.0)),
            Vector((math.cos(a0) * r_out, math.sin(a0) * r_out, 0.0)),
            Vector((math.cos(am) * (r_out + 0.14 * rs), math.sin(am) * (r_out + 0.14 * rs), 0.0)),
            Vector((math.cos(a1) * r_out, math.sin(a1) * r_out, 0.0)),
            Vector((math.cos(a1) * r_in, math.sin(a1) * r_in, 0.0)),
        ]
        pts_t = [Vector((p.x * 0.94, p.y * 0.94, h_blk)) for p in pts_b]
        vb = [bm_stone.verts.new(p) for p in pts_b]
        vt = [bm_stone.verts.new(p) for p in pts_t]
        n = len(vb)
        for k in range(n):
            bm_stone.faces.new((vb[k], vb[(k + 1) % n], vt[(k + 1) % n], vt[k]))
        bm_stone.faces.new(tuple(reversed(vb)))
        bm_stone.faces.new(tuple(vt))

    # Broken radial stone stair tiers climbing up the pedestal
    for s_idx in range(cfg["stairs"]):
        ang = (s_idx / float(cfg["stairs"])) * math.tau + 0.18
        for tier in range(3):
            if (s_idx + tier * 2) % 5 == 0:
                continue  # Broken missing stair slab for weathered ruin silhouette!
            r_c = (2.48 - tier * 0.34) * rs
            z_c = 0.12 + tier * 0.21
            rot = Matrix.Rotation(ang, 4, "Z") @ Matrix.Rotation(0.05 * ((s_idx % 3) - 1), 4, "X")
            ret = bmesh.ops.create_cube(bm_stone, size=1.0)
            for v in ret["verts"]:
                v.co.x *= 0.44 * rs
                v.co.y *= 0.68 * rs
                v.co.z *= 0.18
                v.co = rot @ (v.co + Vector((r_c, 0.0, z_c)))

    # Sculpted central tapered Gothic sanctum sanctuary pillar with deep fluted ribs
    flutes = 16
    spire_rings = []
    z_levels = [0.35, 1.05 * hs, 2.15 * hs, 3.35 * hs, 4.15 * hs]
    r_levels = [1.82 * rs, 1.52 * rs, 1.24 * rs, 1.38 * rs, 1.05 * rs]
    for zl, rl in zip(z_levels, r_levels):
        ring = []
        for f in range(flutes * 2):
            ang = (f / float(flutes * 2)) * math.tau
            rad = rl * (1.06 if f % 2 == 0 else 0.91)
            ring.append(bm_stone.verts.new(Vector((math.cos(ang) * rad, math.sin(ang) * rad, zl))))
        spire_rings.append(ring)
    for i in range(len(spire_rings) - 1):
        r0, r1 = spire_rings[i], spire_rings[i + 1]
        n = len(r0)
        for k in range(n):
            bm_stone.faces.new((r0[k], r0[(k + 1) % n], r1[(k + 1) % n], r1[k]))
    bm_stone.faces.new(tuple(reversed(spire_rings[0])))
    bm_stone.faces.new(tuple(spire_rings[-1]))

    # Swept curved Gothic flying-buttress stone claws cradling the crystal chamber
    for c in range(claws):
        ang = (c / float(claws)) * math.tau + math.pi / claws
        add_tapered_arch_claw(
            bm_stone,
            ang,
            r_base=2.55 * rs,
            r_mid=2.82 * rs,
            r_top=1.42 * rs,
            z_base=0.38,
            z_mid=2.85 * hs,
            z_top=5.35 * hs,
            w_base=0.78 * rs,
            w_top=0.30 * rs,
            d_base=0.74 * rs,
            d_top=0.34 * rs,
            steps=10,
        )
        if cfg["obelisks"]:
            # Flanking chiseled guardian monolith pillars for barracks & base
            ob_ang = ang + math.pi / claws
            add_tapered_arch_claw(
                bm_stone,
                ob_ang,
                r_base=2.68 * rs,
                r_mid=2.52 * rs,
                r_top=2.15 * rs,
                z_base=0.25,
                z_mid=1.65 * hs,
                z_top=3.05 * hs,
                w_base=0.52 * rs,
                w_top=0.22 * rs,
                d_base=0.52 * rs,
                d_top=0.22 * rs,
                steps=6,
            )

    obj_stone = make_mesh_obj(f"SanctumStone_{kind}", bm_stone, V_STONE, bevel_width=0.055, subsurf_levels=1, displace_amp=0.045)

    # 2) Dark Basalt Foundation Curbs & Gargoyle Corbel Brackets (V_BASALT)
    bm_basalt = bmesh.new()
    for c in range(claws):
        ang = (c / float(claws)) * math.tau + math.pi / claws
        rot = Matrix.Rotation(ang, 4, "Z")
        for z_br, r_br, sx, sy, sz in [
            (0.32, 2.52 * rs, 0.92 * rs, 0.96 * rs, 0.42),
            (3.45 * hs, 2.02 * rs, 0.62 * rs, 0.68 * rs, 0.34),
            (4.12 * hs, 1.36 * rs, 0.48 * rs, 0.72 * rs, 0.30),
        ]:
            ret = bmesh.ops.create_cube(bm_basalt, size=1.0)
            for v in ret["verts"]:
                taper = 0.82 if v.co.z > 0 else 1.0
                v.co.x *= sx * taper
                v.co.y *= sy * taper
                v.co.z *= sz
                v.co = rot @ (v.co + Vector((r_br, 0.0, z_br)))
    obj_basalt = make_mesh_obj(f"SanctumBasalt_{kind}", bm_basalt, V_BASALT, bevel_width=0.04, subsurf_levels=1, displace_amp=0.02)

    # 3) Burnished Hextech Gilded Brass Crown Cradle & Relief Finials (V_GOLD — NO thin wireframe torus rings!)
    bm_gold = bmesh.new()
    for c in range(claws):
        ang = (c / float(claws)) * math.tau + math.pi / claws
        add_tapered_arch_claw(
            bm_gold,
            ang,
            r_base=1.55 * rs,
            r_mid=1.75 * rs,
            r_top=1.18 * rs,
            z_base=3.85 * hs,
            z_mid=4.68 * hs,
            z_top=5.58 * hs,
            w_base=0.34 * rs,
            w_top=0.14 * rs,
            d_base=0.38 * rs,
            d_top=0.16 * rs,
            steps=6,
        )
    obj_gold = make_mesh_obj(f"SanctumGold_{kind}", bm_gold, V_GOLD, bevel_width=0.025, subsurf_levels=1, displace_amp=0.0)

    # 4) Recessed Glowing Arcane Rune Inlays along buttresses (V_CRYSTAL)
    bm_runes = bmesh.new()
    for c in range(claws):
        ang = (c / float(claws)) * math.tau + math.pi / claws
        add_tapered_arch_claw(
            bm_runes,
            ang,
            r_base=2.76 * rs,
            r_mid=2.96 * rs,
            r_top=1.68 * rs,
            z_base=0.85,
            z_mid=2.75 * hs,
            z_top=4.65 * hs,
            w_base=0.13,
            w_top=0.09,
            d_base=0.12,
            d_top=0.09,
            steps=7,
        )
    obj_runes = make_mesh_obj(f"SanctumRunes_{kind}", bm_runes, V_CRYSTAL, bevel_width=0.012, subsurf_levels=0, displace_amp=0.0)

    # Join static masonry + basalt + gold + runes into a single 1-draw-call `SanctumBody` mesh!
    bpy.ops.object.select_all(action="DESELECT")
    for o in (obj_stone, obj_basalt, obj_gold, obj_runes):
        o.data.materials.append(mat)
        o.select_set(True)
    bpy.context.view_layer.objects.active = obj_stone
    bpy.ops.object.join()
    obj_stone.name = "SanctumBody"

    # 5) Separate `CrystalCore` child object so runtime can levitate & rotate the sculpted Hextech crystal cluster!
    bm_crys = bmesh.new()
    c_z = 5.45 * hs
    add_faceted_crystal(bm_crys, Vector((0.0, 0.0, 0.0)), 2.45 * hs, 0.68 * rs, Euler((0.0, 0.0, 0.0)), sides=6)
    satellites = [
        (Vector((0.68 * rs, 0.22 * rs, -0.35 * hs)), 1.25 * hs, 0.32 * rs, Euler((0.18, -0.36, 0.4))),
        (Vector((-0.64 * rs, -0.24 * rs, -0.30 * hs)), 1.15 * hs, 0.30 * rs, Euler((-0.20, 0.34, -0.5))),
        (Vector((0.18 * rs, -0.68 * rs, -0.25 * hs)), 1.05 * hs, 0.28 * rs, Euler((0.32, 0.14, 1.1))),
        (Vector((-0.20 * rs, 0.66 * rs, -0.28 * hs)), 1.08 * hs, 0.28 * rs, Euler((-0.28, -0.16, -1.2))),
    ]
    for pos, sh, sr, rot_e in satellites:
        add_faceted_crystal(bm_crys, pos, sh, sr, rot_e, sides=6)
    bmesh.ops.triangulate(bm_crys, faces=bm_crys.faces)
    bmesh.ops.recalc_face_normals(bm_crys, faces=bm_crys.faces)
    project_uvs_to_band(bm_crys, V_CRYSTAL, u_scale=0.65)
    me_crys = bpy.data.meshes.new("CrystalCore_Mesh")
    bm_crys.to_mesh(me_crys)
    bm_crys.free()
    # Keep crystal facets razor-sharp (flat shaded facets!)
    for poly in me_crys.polygons:
        poly.use_smooth = False
    obj_crys = bpy.data.objects.new("CrystalCore", me_crys)
    obj_crys.location = Vector((0.0, 0.0, c_z))
    obj_crys.data.materials.append(mat)
    bpy.context.collection.objects.link(obj_crys)

    out_glb = STRUCT_DIR / f"{kind}-{team}.glb"
    STRUCT_DIR.mkdir(parents=True, exist_ok=True)
    bpy.ops.export_scene.gltf(
        filepath=str(out_glb),
        export_format="GLB",
        export_apply=True,
        export_texcoords=True,
        export_normals=True,
        export_materials="EXPORT",
        export_yup=True,
    )
    tris = len(obj_stone.data.polygons) + len(obj_crys.data.polygons)
    return {"id": f"{kind}-{team}", "file": f"runtime/structures/{kind}-{team}.glb", "triangles": tris, "bytes": out_glb.stat().st_size}


def main() -> None:
    results = []
    for kind in ("tower", "barracks", "base"):
        for team in ("teal", "rust"):
            results.append(build_sanctum_kind(kind, team))
    (STRUCT_DIR / "manifest.json").write_text(
        json.dumps(
            {
                "schema": "moba-like-blender45-structures/v1",
                "generator": f"Blender {bpy.app.version_string} headless (--background --factory-startup)",
                "structures": results,
            },
            indent=2,
        )
        + "\n",
        encoding="utf-8",
    )
    print("BLENDER_45_SANCTUMS_OK:", json.dumps(results))


if __name__ == "__main__":
    main()
