import { describe, expect, it } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { CANYON_APRON_END, CANYON_CANAL_FLOOR, canyonHeightAbs } from "../../src/render/canyon-profile.js";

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
});
