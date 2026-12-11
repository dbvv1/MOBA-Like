export type IconTheme = 'bright' | 'dark';

const EQUIPMENT_ICON_SLUGS: Readonly<Record<string, string>> = {
  sunsteel_blade: 'sunsteel-blade',
  warden_plate: 'warden-plate',
  wayfarer_boots: 'wayfarer-boots',
};

const PAINTED_EQUIPMENT_ICON_URLS: Readonly<Record<string, string>> = {
  sunsteel_blade: new URL('../../asset-pipeline/nano-banana/runtime/ui/equipment/sunsteel_blade.webp', import.meta.url).href,
  warden_plate: new URL('../../asset-pipeline/nano-banana/runtime/ui/equipment/warden_plate.webp', import.meta.url).href,
  wayfarer_boots: new URL('../../asset-pipeline/nano-banana/runtime/ui/equipment/wayfarer_boots.webp', import.meta.url).href,
};

/**
 * Resolve a hand-painted Nano Banana 3 WebP icon for a catalog equipment item.
 * Unknown item IDs return null so callers can fall back to SVG or text labels.
 */
export function paintedEquipmentIconUrl(itemId: string): string | null {
  if (!Object.hasOwn(PAINTED_EQUIPMENT_ICON_URLS, itemId)) {
    return null;
  }
  return PAINTED_EQUIPMENT_ICON_URLS[itemId]!;
}

/**
 * Resolve an authored semantic vector icon for a catalog equipment item.
 * Unknown item IDs return null so HUD buttons fall back cleanly to text labels.
 */
export function equipmentIconUrl(itemId: string, theme: IconTheme = 'dark'): string | null {
  if (theme !== 'bright' && theme !== 'dark') {
    throw new Error(`Unknown icon theme: ${String(theme)}`);
  }
  if (!Object.hasOwn(EQUIPMENT_ICON_SLUGS, itemId)) {
    return null;
  }
  const slug = EQUIPMENT_ICON_SLUGS[itemId]!;
  return new URL(`../../asset-pipeline/equipment-icons/exported/${theme}/${slug}.svg`, import.meta.url).href;
}
