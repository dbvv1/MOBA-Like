# Equipment Icons

Original authored semantic vector icons (`64x64` viewBox, text-free) and deterministic `32px`/`48px` raster exports for the three catalog shop items:

- `sunsteel_blade` (`source/sunsteel-blade.svg`) — vertical longsword blade with crossguard and pommel.
- `warden_plate` (`source/warden-plate.svg`) — broad-shouldered breastplate with gorget and belt line.
- `wayfarer_boots` (`source/wayfarer-boots.svg`) — high-cuff traveler boot angled forward.

## License & Provenance

All three geometries are original vector paths authored specifically for `MOBA-Like`, reusing the shared bright/dark ink and accent palette (`#F1F5F9` / `#70E6E1` dark, `#15304B` / `#086E85` bright, `stroke-width: 4.5`) defined in `recipe.json`. No commercial game assets or external third-party icon packs are copied or traced.

Runtime HUD consumption maps catalog item IDs via `src/ui/equipment-icons.ts` and verifies path parity and text-free geometry in `tests/client/equipment-icons.test.ts`.
