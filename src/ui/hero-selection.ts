import type {AbilitySlot,ContentCatalog} from '../content/types.js';

export type TeamSize=1|2|3|5;

const COMPANION_PRIORITY=['kael','morrow','veyra','solen'] as const;

function fillSquad(catalog:ContentCatalog,leadId:string,teamSize:TeamSize,priority:readonly string[]):string[]{
  const squad=[leadId];
  if(teamSize===1)return squad;
  const available=Object.keys(catalog.heroes);
  for(const candidate of priority){
    if(squad.length>=teamSize)break;
    if(Object.hasOwn(catalog.heroes,candidate)&&!squad.includes(candidate))squad.push(candidate);
  }
  for(const candidate of available){
    if(squad.length>=teamSize)break;
    if(!squad.includes(candidate))squad.push(candidate);
  }
  while(squad.length<teamSize)squad.push(leadId);
  return squad;
}

/** Stable definition IDs; choosing a hero or team size configures the next match, never mutates a live one. */
export function heroChoices(catalog:ContentCatalog,label:(slot:AbilitySlot)=>string=slot=>slot){
  return Object.values(catalog.heroes).map(hero=>({id:hero.id,name:hero.name,title:hero.title,
    skills:(['Q','W','E','R'] as const).map(slot=>`${label(slot)}: ${catalog.abilities[hero.abilities[slot]]!.name}`).join(' · ')}));
}

export function matchHeroes(catalog:ContentCatalog,playerId:string,opponentId='veyra',teamSize:TeamSize=1):[string[],string[]]{
  if(!Object.hasOwn(catalog.heroes,playerId))throw new Error(`Unknown player hero: ${playerId}`);
  if(!Object.hasOwn(catalog.heroes,opponentId))throw new Error(`Unknown opponent hero: ${opponentId}`);
  if(teamSize!==1&&teamSize!==2&&teamSize!==3&&teamSize!==5)throw new Error(`Unsupported team size: ${String(teamSize)}`);
  return [
    fillSquad(catalog,playerId,teamSize,COMPANION_PRIORITY),
    fillSquad(catalog,opponentId,teamSize,COMPANION_PRIORITY),
  ];
}

export function createHeroSelection(
  select:HTMLSelectElement,
  details:HTMLElement,
  catalog:ContentCatalog,
  label?:(slot:AbilitySlot)=>string,
  opponentSelect?:HTMLSelectElement|null,
  modeSelect?:HTMLSelectElement|null,
){
  const populate=(target:HTMLSelectElement)=>{
    const choices=heroChoices(catalog);
    target.replaceChildren(...choices.map(hero=>{const option=document.createElement('option');option.value=hero.id;option.textContent=hero.name;return option;}));
    target.value=catalog.defaultHeroId;
  };
  populate(select);
  if(opponentSelect)populate(opponentSelect);
  if(modeSelect){
    const modes:readonly {value:string;label:string}[]=[
      {value:'1',label:'1v1 Duel'},
      {value:'2',label:'2v2 Skirmish'},
      {value:'3',label:'3v3 Brawl'},
      {value:'5',label:'5v5 ARAM'},
    ];
    modeSelect.replaceChildren(...modes.map(m=>{const opt=document.createElement('option');opt.value=m.value;opt.textContent=m.label;return opt;}));
    modeSelect.value='1';
  }
  const readSize=():TeamSize=>{
    const raw=Number(modeSelect?.value??'1');
    return raw===2?2:raw===3?3:raw===5?5:1;
  };
  const update=()=>{
    const choices=heroChoices(catalog,label);
    const hero=choices.find(item=>item.id===select.value);
    const opponent=opponentSelect?choices.find(item=>item.id===opponentSelect.value):undefined;
    const size=readSize();
    if(size>1&&hero){
      const [blueIds,redIds]=matchHeroes(catalog,hero.id,opponent?.id??catalog.defaultHeroId,size);
      const blueNames=blueIds.map(id=>catalog.heroes[id]?.name??id).join(', ');
      const redNames=redIds.map(id=>catalog.heroes[id]?.name??id).join(', ');
      details.textContent=`${hero.title} · ${size}v${size} (${blueNames} vs ${redNames}) · Applies on New match.`;
    }else{
      const opponentNote=opponent&&opponent.id!==catalog.defaultHeroId?` vs ${opponent.name}`:'';
      details.textContent=hero?`${hero.title}${opponentNote} · Selection applies on New match.`:'';
    }
    select.title=hero?`${hero.skills}. Current match is unchanged until New match.`:'';
    if(opponentSelect)opponentSelect.title=opponent?`Opponent AI: ${opponent.name} (${opponent.title}) · ${opponent.skills}. Current match is unchanged until New match.`:'';
    if(modeSelect)modeSelect.title=`Next match team size (${size}v${size}). Current match is unchanged until New match.`;
  };
  select.addEventListener('change',update);
  opponentSelect?.addEventListener('change',update);
  modeSelect?.addEventListener('change',update);
  update();
  return {
    refresh:update,
    read:()=>opponentSelect?matchHeroes(catalog,select.value,opponentSelect.value,readSize()):matchHeroes(catalog,select.value,catalog.defaultHeroId,readSize()),
    setBusy:(busy:boolean)=>{select.disabled=busy;if(opponentSelect)opponentSelect.disabled=busy;if(modeSelect)modeSelect.disabled=busy;},
  };
}
