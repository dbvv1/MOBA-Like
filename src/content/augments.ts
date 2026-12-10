export type AugmentId =
  | 'spellblade_resonance'
  | 'stormstride_surge'
  | 'bastion_aegis'
  | 'executioners_brand'
  | 'titan_sunder';

export interface AugmentDefinition {
  readonly id: AugmentId;
  readonly name: string;
  readonly tag: string;
  readonly summary: string;
  readonly accent: string;
  readonly maxHp: number;
  readonly maxMana: number;
  readonly attackDamage: number;
  readonly armor: number;
  readonly magicResist: number;
  readonly moveSpeed: number;
  readonly attackSpeedPercent: number;
  readonly cooldownRate: number;
  readonly executeDamageBonus?: number;
  readonly siegeArmorDamageBonus?: number;
}

export const AUGMENT_UNLOCK_LEVELS = [2, 5, 8] as const;

export const AUGMENTS: Readonly<Record<AugmentId, AugmentDefinition>> = {
  spellblade_resonance: {
    id: 'spellblade_resonance',
    name: 'Spellblade Resonance',
    tag: 'Arcane Surge',
    summary: '+18% Haste · +70 Mana · +10 AD',
    accent: '#6ae4ff',
    maxHp: 0,
    maxMana: 70,
    attackDamage: 10,
    armor: 0,
    magicResist: 0,
    moveSpeed: 0,
    attackSpeedPercent: 0,
    cooldownRate: 0.18,
  },
  stormstride_surge: {
    id: 'stormstride_surge',
    name: 'Stormstride Surge',
    tag: 'Kinetic Gale',
    summary: '+0.65 Move Speed · +16% Atk Spd · +8 AD',
    accent: '#68f0b8',
    maxHp: 0,
    maxMana: 0,
    attackDamage: 8,
    armor: 0,
    magicResist: 0,
    moveSpeed: 0.65,
    attackSpeedPercent: 0.16,
    cooldownRate: 0,
  },
  bastion_aegis: {
    id: 'bastion_aegis',
    name: 'Bastion Aegis',
    tag: 'Iron Bulwark',
    summary: '+180 Max HP · +16 Armor · +14 MR',
    accent: '#f0cc78',
    maxHp: 180,
    maxMana: 0,
    attackDamage: 0,
    armor: 16,
    magicResist: 14,
    moveSpeed: 0,
    attackSpeedPercent: 0,
    cooldownRate: 0,
  },
  executioners_brand: {
    id: 'executioners_brand',
    name: "Executioner's Brand",
    tag: 'Lethal Edge',
    summary: '+18 AD · +10% Atk Spd · +18% dmg vs <45% HP heroes',
    accent: '#ff8a73',
    maxHp: 0,
    maxMana: 0,
    attackDamage: 18,
    armor: 0,
    magicResist: 0,
    moveSpeed: 0,
    attackSpeedPercent: 0.1,
    cooldownRate: 0,
    executeDamageBonus: 0.18,
  },
  titan_sunder: {
    id: 'titan_sunder',
    name: 'Titan Sunder',
    tag: 'Colossus Breaker',
    summary: '+110 HP · +12 AD · +10% Haste · +14% vs towers/tanks',
    accent: '#c9a0ff',
    maxHp: 110,
    maxMana: 0,
    attackDamage: 12,
    armor: 0,
    magicResist: 0,
    moveSpeed: 0,
    attackSpeedPercent: 0,
    cooldownRate: 0.1,
    siegeArmorDamageBonus: 0.14,
  },
};

export const AUGMENT_IDS: readonly AugmentId[] = [
  'spellblade_resonance',
  'stormstride_surge',
  'bastion_aegis',
  'executioners_brand',
  'titan_sunder',
];

export function isAugmentId(value: string): value is AugmentId {
  return Object.hasOwn(AUGMENTS, value);
}

export function availableAugmentSlots(level: number): number {
  let slots = 0;
  for (let i = 0; i < AUGMENT_UNLOCK_LEVELS.length; i += 1) {
    if (level >= AUGMENT_UNLOCK_LEVELS[i]!) slots += 1;
  }
  return slots;
}

/** Pure deterministic 3-card offer without mutating simulation RNG state. */
export function augmentChoicesForHero(
  seed: number,
  heroId: number,
  tierIndex: number,
  owned: readonly string[],
): readonly AugmentId[] {
  const pool = AUGMENT_IDS.filter((id) => !owned.includes(id));
  if (pool.length <= 3) return pool;
  let state = ((seed >>> 0) ^ Math.imul(heroId + 17, 0x9e3779b1) ^ Math.imul(tierIndex + 3, 0x85ebca6b)) >>> 0;
  if (state === 0) state = 0x6d2b79f5;
  const shuffled = [...pool];
  for (let i = shuffled.length - 1; i > 0; i -= 1) {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    const j = (state >>> 0) % (i + 1);
    const tmp = shuffled[i]!;
    shuffled[i] = shuffled[j]!;
    shuffled[j] = tmp;
  }
  return shuffled.slice(0, 3);
}

/** Archetype-aware deterministic bot augment selection. */
export function pickArchetypeAugment(
  choices: readonly AugmentId[],
  attackRange: number,
  definitionId: string,
): AugmentId | null {
  if (choices.length === 0) return null;
  const isMelee = attackRange < 3.5;
  const priority: readonly AugmentId[] = isMelee
    ? ['bastion_aegis', 'titan_sunder', 'executioners_brand', 'stormstride_surge', 'spellblade_resonance']
    : definitionId === 'morrow'
      ? ['bastion_aegis', 'spellblade_resonance', 'titan_sunder', 'stormstride_surge', 'executioners_brand']
      : definitionId === 'solen'
        ? ['stormstride_surge', 'executioners_brand', 'spellblade_resonance', 'titan_sunder', 'bastion_aegis']
        : ['spellblade_resonance', 'executioners_brand', 'stormstride_surge', 'titan_sunder', 'bastion_aegis'];
  for (const preferred of priority) {
    if (choices.includes(preferred)) return preferred;
  }
  return choices[0] ?? null;
}
