const semanticNames = new Set(['targeted', 'displacement', 'persistent-effect', 'control', 'directional-projectile', 'self-shield']);
const paintedPortraitHeroes = new Set(['veyra', 'morrow', 'solen', 'kael']);
const paintedIconKeys = new Set([
  'veyra_q', 'veyra_w', 'veyra_e', 'veyra_r',
  'morrow_q', 'morrow_w', 'morrow_e', 'morrow_r',
  'solen_q', 'solen_w', 'solen_e', 'solen_r',
  'kael_q', 'kael_w', 'kael_e', 'kael_r',
]);

// Explicit static URL map so Vite bundles all 4 portraits & 16 hand-painted 64x64 WebP icons cleanly
const PORTRAIT_URLS = {
  veyra: new URL('../nano-banana/runtime/portraits/veyra.webp', import.meta.url).href,
  morrow: new URL('../nano-banana/runtime/portraits/morrow.webp', import.meta.url).href,
  solen: new URL('../nano-banana/runtime/portraits/solen.webp', import.meta.url).href,
  kael: new URL('../nano-banana/runtime/portraits/kael.webp', import.meta.url).href,
};

const PAINTED_ICON_URLS = {
  veyra_q: new URL('../nano-banana/runtime/icons/veyra_q.webp', import.meta.url).href,
  veyra_w: new URL('../nano-banana/runtime/icons/veyra_w.webp', import.meta.url).href,
  veyra_e: new URL('../nano-banana/runtime/icons/veyra_e.webp', import.meta.url).href,
  veyra_r: new URL('../nano-banana/runtime/icons/veyra_r.webp', import.meta.url).href,
  morrow_q: new URL('../nano-banana/runtime/icons/morrow_q.webp', import.meta.url).href,
  morrow_w: new URL('../nano-banana/runtime/icons/morrow_w.webp', import.meta.url).href,
  morrow_e: new URL('../nano-banana/runtime/icons/morrow_e.webp', import.meta.url).href,
  morrow_r: new URL('../nano-banana/runtime/icons/morrow_r.webp', import.meta.url).href,
  solen_q: new URL('../nano-banana/runtime/icons/solen_q.webp', import.meta.url).href,
  solen_w: new URL('../nano-banana/runtime/icons/solen_w.webp', import.meta.url).href,
  solen_e: new URL('../nano-banana/runtime/icons/solen_e.webp', import.meta.url).href,
  solen_r: new URL('../nano-banana/runtime/icons/solen_r.webp', import.meta.url).href,
  kael_q: new URL('../nano-banana/runtime/icons/kael_q.webp', import.meta.url).href,
  kael_w: new URL('../nano-banana/runtime/icons/kael_w.webp', import.meta.url).href,
  kael_e: new URL('../nano-banana/runtime/icons/kael_e.webp', import.meta.url).href,
  kael_r: new URL('../nano-banana/runtime/icons/kael_r.webp', import.meta.url).href,
};

export function heroPortraitUrl(heroId) {
  if (!paintedPortraitHeroes.has(heroId)) return null;
  return PORTRAIT_URLS[heroId] ?? null;
}

export function paintedAbilityIconUrl(abilityId) {
  if (typeof abilityId !== 'string') return null;
  const normalized = abilityId.trim().toLowerCase().replace('.', '_');
  if (!paintedIconKeys.has(normalized)) return null;
  return PAINTED_ICON_URLS[normalized] ?? null;
}

export function abilitySemantic(ability) {
  if (ability.delivery === 'dash') return 'displacement';
  if (ability.delivery === 'zone' && ability.duration > 0) return 'persistent-effect';
  if (ability.effects.some(effect => effect.type === 'stun')) return 'control';
  if (ability.delivery === 'unit' && ability.targetType === 'enemyUnit') return 'targeted';
  if (ability.delivery === 'projectile' && ability.targetType === 'direction') return 'directional-projectile';
  if (ability.delivery === 'self' && ability.targetType === 'self' && ability.effects.some(effect => effect.type === 'shield')) return 'self-shield';
  return null; // Unsupported delivery/target combinations keep their text label, not guessed art.
}
export function iconUrl(semantic, theme = 'dark') {
  if (!semanticNames.has(semantic) || !['bright', 'dark'].includes(theme)) throw new Error('Unknown icon semantic or theme');
  return new URL(`../icons/exported/${theme}/${semantic}.svg`, import.meta.url).href;
}
export function abilityViewModel(hero, catalog, theme = 'dark') {
  const definition = catalog.heroes[hero.definitionId];
  if (!definition) throw new Error(`Unknown hero definition: ${hero.definitionId}`);
  return Object.entries(definition.abilities).map(([slot, abilityId]) => {
    const ability = catalog.abilities[abilityId];
    if (!ability) throw new Error(`Unknown ability: ${abilityId}`);
    const semantic = abilitySemantic(ability);
    const cooldown = hero.cooldowns[slot];
    const casting = hero.castSlot === slot;
    const reasons = [];
    if (!hero.alive) reasons.push('dead');
    if (hero.stunned) reasons.push('stunned');
    if (hero.castSlot !== null) reasons.push('casting');
    if (cooldown > 0) reasons.push('cooldown');
    if (hero.mana < ability.manaCost) reasons.push('mana');
    return {
      slot,
      abilityId,
      name: ability.name,
      semantic,
      icon: semantic ? iconUrl(semantic, theme) : null,
      paintedIcon: paintedAbilityIconUrl(abilityId),
      cooldownTicks: cooldown,
      cooldownSeconds: cooldown / catalog.rules.tickRate,
      casting,
      disabled: reasons.length > 0,
      reasons,
    };
  });
}
