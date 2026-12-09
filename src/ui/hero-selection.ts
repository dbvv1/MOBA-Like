import type {AbilitySlot,ContentCatalog} from '../content/types.js';

/** Stable definition IDs; choosing a hero configures the next match, never mutates a live one. */
export function heroChoices(catalog:ContentCatalog,label:(slot:AbilitySlot)=>string=slot=>slot){
  return Object.values(catalog.heroes).map(hero=>({id:hero.id,name:hero.name,title:hero.title,
    skills:(['Q','W','E','R'] as const).map(slot=>`${label(slot)}: ${catalog.abilities[hero.abilities[slot]]!.name}`).join(' · ')}));
}
export function matchHeroes(catalog:ContentCatalog,playerId:string,opponentId='veyra'):[string[],string[]]{
  if(!Object.hasOwn(catalog.heroes,playerId))throw new Error(`Unknown player hero: ${playerId}`);
  if(!Object.hasOwn(catalog.heroes,opponentId))throw new Error(`Unknown opponent hero: ${opponentId}`);
  return [[playerId],[opponentId]];
}
export function createHeroSelection(select:HTMLSelectElement,details:HTMLElement,catalog:ContentCatalog,label?:(slot:AbilitySlot)=>string,opponentSelect?:HTMLSelectElement|null){
  const populate=(target:HTMLSelectElement)=>{
    const choices=heroChoices(catalog);
    target.replaceChildren(...choices.map(hero=>{const option=document.createElement('option');option.value=hero.id;option.textContent=hero.name;return option;}));
    target.value=catalog.defaultHeroId;
  };
  populate(select);
  if(opponentSelect)populate(opponentSelect);
  const update=()=>{
    const choices=heroChoices(catalog,label);
    const hero=choices.find(item=>item.id===select.value);
    const opponent=opponentSelect?choices.find(item=>item.id===opponentSelect.value):undefined;
    const opponentNote=opponent&&opponent.id!==catalog.defaultHeroId?` vs ${opponent.name}`:'';
    details.textContent=hero?`${hero.title}${opponentNote} · Selection applies on New match.`:'';
    select.title=hero?`${hero.skills}. Current match is unchanged until New match.`:'';
    if(opponentSelect)opponentSelect.title=opponent?`Opponent AI: ${opponent.name} (${opponent.title}) · ${opponent.skills}. Current match is unchanged until New match.`:'';
  };
  select.addEventListener('change',update);
  opponentSelect?.addEventListener('change',update);
  update();
  return {
    refresh:update,
    read:()=>opponentSelect?matchHeroes(catalog,select.value,opponentSelect.value):matchHeroes(catalog,select.value),
    setBusy:(busy:boolean)=>{select.disabled=busy;if(opponentSelect)opponentSelect.disabled=busy;},
  };
}
