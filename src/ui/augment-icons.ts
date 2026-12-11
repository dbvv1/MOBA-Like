import type {AugmentId} from '../content/augments.js';

function hexSvg(accent:string,inner:string):string{
  const svg=`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 40 40"><polygon points="20,2 36,11 36,29 20,38 4,29 4,11" fill="#0d2226" stroke="${accent}" stroke-width="2.4"/><polygon points="20,6 32,13 32,27 20,34 8,27 8,13" fill="${accent}22" stroke="${accent}88" stroke-width="1"/>${inner}</svg>`;
  return `data:image/svg+xml;utf8,${encodeURIComponent(svg)}`;
}

const ICONS:Readonly<Record<AugmentId,string>>={
  spellblade_resonance:hexSvg('#6ae4ff','<path d="M20 9 L25 20 L20 31 L15 20 Z" fill="#6ae4ff"/><circle cx="20" cy="20" r="3" fill="#eaffff"/>'),
  stormstride_surge:hexSvg('#68f0b8','<path d="M12 24 L21 12 L20 19 L28 16 L19 28 L20 21 Z" fill="#68f0b8"/>'),
  bastion_aegis:hexSvg('#f0cc78','<path d="M20 10 L29 14 V22 C29 26.5 24.5 29.5 20 31 C15.5 29.5 11 26.5 11 22 V14 Z" fill="#f0cc78" fill-opacity=".88"/><path d="M20 13 V28" stroke="#0d2226" stroke-width="1.8"/>'),
  executioners_brand:hexSvg('#ff8a73','<path d="M13 27 L27 13 M20 11 L29 11 L29 20" fill="none" stroke="#ff8a73" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"/><circle cx="15" cy="25" r="2.2" fill="#ffe1d6"/>'),
  titan_sunder:hexSvg('#c9a0ff','<path d="M13 15 H27 L24 23 H16 Z M20 23 V30" fill="#c9a0ff" stroke="#efe2ff" stroke-width="1.4" stroke-linejoin="round"/>'),
};

const BADGE_URLS:Readonly<Record<AugmentId,string>>={
  spellblade_resonance:new URL('../../asset-pipeline/nano-banana/runtime/ui/augments/spellblade_resonance.webp',import.meta.url).href,
  stormstride_surge:new URL('../../asset-pipeline/nano-banana/runtime/ui/augments/stormstride_surge.webp',import.meta.url).href,
  bastion_aegis:new URL('../../asset-pipeline/nano-banana/runtime/ui/augments/bastion_aegis.webp',import.meta.url).href,
  executioners_brand:new URL('../../asset-pipeline/nano-banana/runtime/ui/augments/executioners_brand.webp',import.meta.url).href,
  titan_sunder:new URL('../../asset-pipeline/nano-banana/runtime/ui/augments/titan_sunder.webp',import.meta.url).href,
};

export function augmentIconUrl(id:string):string|null{
  return Object.hasOwn(ICONS,id)?ICONS[id as AugmentId]:null;
}

export function augmentBadgeUrl(id:string):string|null{
  return Object.hasOwn(BADGE_URLS,id)?BADGE_URLS[id as AugmentId]:null;
}
