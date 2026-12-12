import { describe, expect, it } from "vitest";
import fs from "node:fs";
import path from "node:path";
import * as THREE from "three";
import { CANYON_APRON_END, CANYON_CANAL_FLOOR, canyonHeightAbs } from "../../src/render/canyon-profile.js";
import { ensureVertexTangents } from "../../src/render/nano-banana-pbr.js";
import { lightingState } from "../../src/render/lighting-style.js";

describe("S1-P2 sunken arcane aqueduct relief, dual-tone rim light & unit contact shadows", () => {
  it("deepens the sunken arcane canal below -1.0m while keeping the walkable lane strictly y=0", () => {
    expect(CANYON_CANAL_FLOOR).toBeLessThanOrEqual(-1.1);
    expect(canyonHeightAbs(0, 0)).toBe(0);
    expect(canyonHeightAbs(12, CANYON_APRON_END)).toBe(0);
    expect(canyonHeightAbs(0, 10.25)).toBeCloseTo(CANYON_CANAL_FLOOR, 4);
    expect(canyonHeightAbs(0, 21)).toBeGreaterThan(1.5);
  });

  it("wires organic eroded parapet + animated caustic water shader in arcane-leylines.ts", () => {
    const src = fs.readFileSync(path.resolve(process.cwd(), "src/render/arcane-leylines.ts"), "utf8");
    expect(src).toContain("arcane-leyline-water-caustic-v2");
    expect(src).toContain("uCanalTime");
    expect(src).toContain("erodedGap");
  });

  it("injects dual-tone warm sunset key + cool sapphire backlight rim and grounded contact AO shadows", () => {
    const atmo = fs.readFileSync(path.resolve(process.cwd(), "src/render/aaa-atmosphere.ts"), "utf8");
    expect(atmo).toContain("heroRimSunWarm");
    expect(atmo).toContain("heroRimCoolBack");

    const bf = fs.readFileSync(path.resolve(process.cwd(), "src/render/battlefield.ts"), "utf8");
    expect(bf).toContain("unit-contact-shadow");
    expect(bf).toContain("minionContactShadow");

    const world = fs.readFileSync(path.resolve(process.cwd(), "src/render/world.ts"), "utf8");
    expect(world).toContain("hero-contact-shadow");
  });

  it("computes smooth vec4 vertex tangents for normal-mapped GLBs and wires GPU flowing skillshot trails", () => {
    const geom = new THREE.BoxGeometry(1, 1, 1);
    expect(geom.getAttribute("tangent")).toBeUndefined();
    ensureVertexTangents(geom);
    const tangents = geom.getAttribute("tangent");
    expect(tangents).toBeDefined();
    expect(tangents.itemSize).toBe(4);
    geom.dispose();

    for (const rel of [
      "src/render/aaa-structures.ts",
      "src/render/aaa-champions.ts",
      "src/render/aaa-minions.ts",
    ]) {
      const src = fs.readFileSync(path.resolve(process.cwd(), rel), "utf8");
      expect(src).toContain("ensureVertexTangents");
    }

    const effects = fs.readFileSync(path.resolve(process.cwd(), "src/render/effects.ts"), "utf8");
    expect(effects).toContain("patchSkillshotTrailShader");
    expect(effects).toContain("arcane-skillshot-trail-");
  });

  it("maintains golden-hour sun-to-fill contrast ratio >= 6.0 and twilight exposure in forestLane lighting", () => {
    const state = lightingState("forest-light-v1", true, true);
    const fill = state.environment.hemisphereIntensity + state.environment.ambientIntensity;
    expect(state.directSun.intensity / fill).toBeGreaterThanOrEqual(6.0);
    expect(state.exposure).toBeGreaterThanOrEqual(1.0);
    expect(state.exposure).toBeLessThanOrEqual(1.18);
  });
});
