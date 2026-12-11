import { describe, expect, it } from "vitest";
import fs from "node:fs";
import path from "node:path";

const MINION_DIR = path.resolve(process.cwd(), "asset-pipeline/nano-banana/runtime/minions");
const CHAMPION_DIR = path.resolve(process.cwd(), "asset-pipeline/nano-banana/runtime/champions");

function readGlbJson(filePath: string): Record<string, unknown> {
  const buf = fs.readFileSync(filePath);
  expect(buf.subarray(0, 4).toString("ascii")).toBe("glTF");
  const jsonLen = buf.readUInt32LE(12);
  return JSON.parse(buf.subarray(20, 20 + jsonLen).toString("utf8")) as Record<string, unknown>;
}

describe("AAA single-primitive Meshopt minions & champions", () => {
  it("packs all 6 AAA minions (melee, ranged, siege) as single-primitive isotropic Meshopt PBR GLBs", () => {
    const manifestPath = path.join(MINION_DIR, "manifest.json");
    const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8")) as {
      schema: string;
      minions: Array<{ id: string; minionKind?: string; triangles: number; images: number; quantized: boolean; bytes: number }>;
    };
    expect(manifest.schema).toBe("moba-like-aaa-minions/v1");
    expect(manifest.minions).toHaveLength(6);
    expect(manifest.minions.map((m) => m.id).sort()).toEqual([
      "melee-rust",
      "melee-teal",
      "ranged-rust",
      "ranged-teal",
      "siege-rust",
      "siege-teal",
    ]);

    for (const entry of manifest.minions) {
      expect(entry.triangles).toBeGreaterThanOrEqual(4000);
      expect(entry.images).toBe(4);
      expect(entry.quantized).toBe(true);
      expect(entry.bytes).toBeLessThan(260_000);

      const gltf = readGlbJson(path.join(MINION_DIR, `${entry.id}.glb`));
      const exts = (gltf.extensionsRequired as string[] | undefined) ?? [];
      expect(exts).toContain("KHR_mesh_quantization");
      expect(exts).toContain("EXT_meshopt_compression");
      const meshes = gltf.meshes as Array<{ primitives: unknown[] }>;
      expect(meshes).toHaveLength(1);
      expect(meshes[0]?.primitives).toHaveLength(1);
      const expectedClips = entry.id.startsWith("siege-") ? 9 : 5;
      expect((gltf.animations as unknown[]).length).toBe(expectedClips);
    }
  });

  it("packs all 8 AAA champions with EXT_meshopt_compression under 230 KB each", () => {
    const manifestPath = path.join(CHAMPION_DIR, "manifest.json");
    const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8")) as {
      champions: Array<{ id: string; triangles: number; quantized: boolean; bytes: number }>;
    };
    expect(manifest.champions).toHaveLength(8);
    for (const entry of manifest.champions) {
      expect(entry.triangles).toBeGreaterThanOrEqual(4000);
      expect(entry.quantized).toBe(true);
      expect(entry.bytes).toBeLessThan(230_000);
      const gltf = readGlbJson(path.join(CHAMPION_DIR, `${entry.id}.glb`));
      const exts = (gltf.extensionsRequired as string[] | undefined) ?? [];
      expect(exts).toContain("EXT_meshopt_compression");
    }
  });
});
