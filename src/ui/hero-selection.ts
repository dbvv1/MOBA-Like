import { heroPortraitUrl } from '../../asset-pipeline/presentation/icons.js';
import type { AbilitySlot, ContentCatalog } from '../content/types.js';

export type TeamSize = 1 | 2 | 3 | 5;

export type HeroPickerElement = HTMLElement & {
  value: string;
  disabled: boolean;
};

const COMPANION_PRIORITY = ['kael', 'morrow', 'veyra', 'solen'] as const;

function fillSquad(
  catalog: ContentCatalog,
  leadId: string,
  teamSize: TeamSize,
  priority: readonly string[],
): string[] {
  const squad = [leadId];
  if (teamSize === 1) return squad;
  const available = Object.keys(catalog.heroes);
  for (const candidate of priority) {
    if (squad.length >= teamSize) break;
    if (Object.hasOwn(catalog.heroes, candidate) && !squad.includes(candidate)) squad.push(candidate);
  }
  for (const candidate of available) {
    if (squad.length >= teamSize) break;
    if (!squad.includes(candidate)) squad.push(candidate);
  }
  while (squad.length < teamSize) squad.push(leadId);
  return squad;
}

/** Stable definition IDs; choosing a hero or team size configures the next match, never mutates a live one. */
export function heroChoices(catalog: ContentCatalog, label: (slot: AbilitySlot) => string = (slot) => slot) {
  return Object.values(catalog.heroes).map((hero) => ({
    id: hero.id,
    name: hero.name,
    title: hero.title,
    portrait: heroPortraitUrl(hero.id),
    skills: (['Q', 'W', 'E', 'R'] as const)
      .map((slot) => `${label(slot)}: ${catalog.abilities[hero.abilities[slot]]!.name}`)
      .join(' · '),
  }));
}

export function matchHeroes(
  catalog: ContentCatalog,
  playerId: string,
  opponentId = 'veyra',
  teamSize: TeamSize = 1,
): [string[], string[]] {
  if (!Object.hasOwn(catalog.heroes, playerId)) throw new Error(`Unknown player hero: ${playerId}`);
  if (!Object.hasOwn(catalog.heroes, opponentId)) throw new Error(`Unknown opponent hero: ${opponentId}`);
  if (teamSize !== 1 && teamSize !== 2 && teamSize !== 3 && teamSize !== 5) {
    throw new Error(`Unsupported team size: ${String(teamSize)}`);
  }
  return [
    fillSquad(catalog, playerId, teamSize, COMPANION_PRIORITY),
    fillSquad(catalog, opponentId, teamSize, COMPANION_PRIORITY),
  ];
}

interface ChoiceItem {
  readonly value: string;
  readonly label: string;
  readonly sublabel?: string | undefined;
  readonly portrait?: string | null | undefined;
}

function isNativeSelect(el: HTMLElement): el is HTMLSelectElement {
  return el.tagName?.toUpperCase() === 'SELECT';
}

function installArcaneChoiceGroup(
  host: HTMLElement,
  items: readonly ChoiceItem[],
  initialValue: string,
  variant: 'hero-cards' | 'opponent-chips' | 'mode-pills',
): HeroPickerElement {
  if (isNativeSelect(host)) {
    host.replaceChildren(
      ...items.map((item) => {
        const option = document.createElement('option');
        option.value = item.value;
        option.textContent = item.label;
        return option;
      }),
    );
    host.value = initialValue;
    return host;
  }

  let currentValue = initialValue;
  let isDisabled = host.getAttribute('data-disabled') === 'true' || host.hasAttribute('disabled');
  const buttons: HTMLButtonElement[] = [];

  const syncVisualState = () => {
    host.dataset['value'] = currentValue;
    host.dataset['disabled'] = String(isDisabled);
    for (const btn of buttons) {
      const active = btn.dataset['choiceValue'] === currentValue;
      btn.dataset['selected'] = String(active);
      btn.setAttribute('aria-checked', String(active));
      btn.disabled = isDisabled;
    }
  };

  if (typeof host.replaceChildren === 'function' && typeof document !== 'undefined') {
    for (const item of items) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `arcane-choice-btn arcane-${variant}`;
      btn.setAttribute('role', 'radio');
      btn.dataset['choiceValue'] = item.value;

      if (item.portrait && variant !== 'mode-pills') {
        const img = document.createElement('img');
        img.src = item.portrait;
        img.alt = '';
        img.width = variant === 'hero-cards' ? 40 : 26;
        img.height = variant === 'hero-cards' ? 40 : 26;
        img.className = 'arcane-choice-portrait';
        btn.append(img);
      }

      const textWrap = document.createElement('span');
      textWrap.className = 'arcane-choice-text';
      const strong = document.createElement('strong');
      strong.textContent = item.label;
      textWrap.append(strong);
      if (item.sublabel && variant === 'hero-cards') {
        const sub = document.createElement('small');
        sub.textContent = item.sublabel;
        textWrap.append(sub);
      }
      btn.append(textWrap);

      btn.addEventListener('click', () => {
        if (isDisabled || currentValue === item.value) return;
        currentValue = item.value;
        syncVisualState();
        host.dispatchEvent(new Event('change', { bubbles: true }));
      });
      buttons.push(btn);
    }
    host.replaceChildren(...buttons);
  }

  Object.defineProperty(host, 'value', {
    configurable: true,
    get: () => currentValue,
    set: (next: string) => {
      const str = String(next);
      if (items.some((item) => item.value === str)) {
        currentValue = str;
        syncVisualState();
      }
    },
  });

  Object.defineProperty(host, 'disabled', {
    configurable: true,
    get: () => isDisabled,
    set: (next: boolean) => {
      isDisabled = Boolean(next);
      syncVisualState();
    },
  });

  syncVisualState();
  return host as HeroPickerElement;
}

export function createHeroSelection(
  selectEl: HTMLElement,
  details: HTMLElement,
  catalog: ContentCatalog,
  label?: (slot: AbilitySlot) => string,
  opponentSelectEl?: HTMLElement | null,
  modeSelectEl?: HTMLElement | null,
) {
  const heroItems: ChoiceItem[] = heroChoices(catalog).map((h) => ({
    value: h.id,
    label: h.name,
    sublabel: h.title,
    portrait: h.portrait,
  }));

  const select = installArcaneChoiceGroup(selectEl, heroItems, catalog.defaultHeroId, 'hero-cards');
  const opponentSelect = opponentSelectEl
    ? installArcaneChoiceGroup(opponentSelectEl, heroItems, catalog.defaultHeroId, 'opponent-chips')
    : null;

  const modes: readonly ChoiceItem[] = [
    { value: '1', label: '1v1 Duel' },
    { value: '2', label: '2v2 Skirmish' },
    { value: '3', label: '3v3 Brawl' },
    { value: '5', label: '5v5 ARAM' },
  ];
  const modeSelect = modeSelectEl ? installArcaneChoiceGroup(modeSelectEl, modes, '1', 'mode-pills') : null;

  const readSize = (): TeamSize => {
    const raw = Number(modeSelect?.value ?? '1');
    return raw === 2 ? 2 : raw === 3 ? 3 : raw === 5 ? 5 : 1;
  };

  const update = () => {
    const choices = heroChoices(catalog, label);
    const hero = choices.find((item) => item.id === select.value);
    const opponent = opponentSelect ? choices.find((item) => item.id === opponentSelect.value) : undefined;
    const size = readSize();
    if (size > 1 && hero) {
      const [blueIds, redIds] = matchHeroes(catalog, hero.id, opponent?.id ?? catalog.defaultHeroId, size);
      const blueNames = blueIds.map((id) => catalog.heroes[id]?.name ?? id).join(', ');
      const redNames = redIds.map((id) => catalog.heroes[id]?.name ?? id).join(', ');
      details.textContent = `${hero.title} · ${size}v${size} (${blueNames} vs ${redNames}) · Applies on New match.`;
    } else {
      const opponentNote = opponent && opponent.id !== catalog.defaultHeroId ? ` vs ${opponent.name}` : '';
      details.textContent = hero ? `${hero.title}${opponentNote} · Selection applies on New match.` : '';
    }
    select.title = hero ? `${hero.skills}. Current match is unchanged until New match.` : '';
    if (opponentSelect) {
      opponentSelect.title = opponent
        ? `Opponent AI: ${opponent.name} (${opponent.title}) · ${opponent.skills}. Current match is unchanged until New match.`
        : '';
    }
    if (modeSelect) {
      modeSelect.title = `Next match team size (${size}v${size}). Current match is unchanged until New match.`;
    }
  };

  select.addEventListener?.('change', update);
  opponentSelect?.addEventListener?.('change', update);
  modeSelect?.addEventListener?.('change', update);
  update();

  return {
    refresh: update,
    read: () =>
      opponentSelect
        ? matchHeroes(catalog, select.value, opponentSelect.value, readSize())
        : matchHeroes(catalog, select.value, catalog.defaultHeroId, readSize()),
    setBusy: (busy: boolean) => {
      select.disabled = busy;
      if (opponentSelect) opponentSelect.disabled = busy;
      if (modeSelect) modeSelect.disabled = busy;
    },
  };
}
