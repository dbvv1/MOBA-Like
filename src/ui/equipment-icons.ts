export type IconTheme = 'bright' | 'dark';

const EQUIPMENT_ICON_SLUGS: Readonly<Record<string, string>> = {
  sunsteel_blade: 'sunsteel-blade',
  warden_plate: 'warden-plate',
  wayfarer_boots: 'wayfarer-boots',
};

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
