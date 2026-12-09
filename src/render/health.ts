import * as THREE from 'three';
import type {AbilityDefinition,AbilitySlot,ContentCatalog} from '../content/types.js';
import type {HeroSnapshot,Snapshot} from '../sim/types.js';

interface BarEntry {
  group:THREE.Group;
  frame:THREE.Mesh|null;
  back:THREE.Mesh;
  fill:THREE.Mesh;
  shieldFill:THREE.Mesh|null;
  manaBack:THREE.Mesh|null;
  manaFill:THREE.Mesh|null;
  windupBack:THREE.Mesh|null;
  windupFill:THREE.Mesh|null;
  anchor:THREE.Object3D;
  height:number;
  target:THREE.Group;
  castSlot:AbilitySlot|null;
  castId:number;
  castStartTick:number;
}

const TARGET_SIDES=[-1,1] as const;

function findHero(heroes:readonly HeroSnapshot[],id:number|undefined):HeroSnapshot|undefined{
  if(id===undefined)return undefined;
  for(let i=0;i<heroes.length;i++){
    const hero=heroes[i]!;
    if(hero.id===id)return hero;
  }
  return undefined;
}

function resolveHeroAbility(hero:HeroSnapshot,slot:AbilitySlot,catalog?:ContentCatalog):AbilityDefinition|undefined{
  if(!catalog)return undefined;
  const def=catalog.heroes[hero.definitionId];
  return def?catalog.abilities[def.abilities[slot]]:undefined;
}

function initialAbilityCooldownTicks(hero:HeroSnapshot,ability:AbilityDefinition,catalog:ContentCatalog):number{
  let cooldownRate=0;
  for(let i=0;i<hero.items.length;i++){
    const item=catalog.items[hero.items[i]!];
    if(item)cooldownRate+=item.cooldownRate;
  }
  return Math.max(1,Math.ceil((ability.cooldown/(1+cooldownRate))*catalog.rules.tickRate));
}

function computeCastWindupProgress(hero:HeroSnapshot,slot:AbilitySlot,snapshot:Snapshot,bar:BarEntry,catalog?:ContentCatalog):number{
  const ability=resolveHeroAbility(hero,slot,catalog);
  const totalTicks=ability&&catalog
    ?Math.max(1,Math.ceil(ability.castTime*catalog.rules.tickRate))
    :(slot==='R'?8:5);

  // Track explicit castStarted events so back-to-back casts of the same slot update castId/castStartTick.
  for(let i=0;i<snapshot.events.length;i++){
    const ev=snapshot.events[i]!;
    if(ev.type==='castStarted'&&ev.action!=='basicAttack'&&ev.heroId===hero.id&&ev.slot===slot&&ev.castId!==bar.castId){
      bar.castId=ev.castId;
      bar.castSlot=slot;
      bar.castStartTick=ev.tick;
    }
  }

  // Authoritative progress from remaining slot cooldown: simulation decrements cooldowns[slot] and
  // cast.remainingTicks in lockstep on every tick, so initialCooldown - cooldowns[slot] yields exact
  // elapsed windup ticks even when restoring a saved match mid-cast or skipping intermediate frames.
  if(ability&&catalog){
    const currentCd=hero.cooldowns[slot];
    if(currentCd>0){
      const initialCd=initialAbilityCooldownTicks(hero,ability,catalog);
      if(currentCd<=initialCd){
        bar.castSlot=slot;
        const elapsed=initialCd-currentCd;
        return THREE.MathUtils.clamp(elapsed/totalTicks,.08,1);
      }
    }
  }

  // Fallback for synthetic test snapshots where cooldowns[slot] is left at 0.
  if(bar.castSlot!==slot||snapshot.tick<bar.castStartTick){
    bar.castSlot=slot;
    bar.castStartTick=snapshot.tick;
  }
  const elapsed=Math.max(1,snapshot.tick-bar.castStartTick+1);
  return THREE.MathUtils.clamp(elapsed/totalTicks,.08,1);
}

/** Geometry-only HUD markers in the real Three scene; no alternate renderer. */
export function createHealthBars(scene:THREE.Scene,catalog?:ContentCatalog){
  const geometry=new THREE.PlaneGeometry(1,1);
  const background=new THREE.MeshBasicMaterial({color:0x172026,depthTest:false,depthWrite:false});
  const subBackground=new THREE.MeshBasicMaterial({color:0x10181d,depthTest:false,depthWrite:false});
  const playerFrameMaterial=new THREE.MeshBasicMaterial({color:0xe8c97a,depthTest:false,depthWrite:false});
  const playerFillMaterial=new THREE.MeshBasicMaterial({color:0x3ecf8e,depthTest:false,depthWrite:false});
  const allyUnitFillMaterial=new THREE.MeshBasicMaterial({color:0x86ccb0,depthTest:false,depthWrite:false});
  const enemyHeroFillMaterial=new THREE.MeshBasicMaterial({color:0xe84d5b,depthTest:false,depthWrite:false});
  const enemyUnitFillMaterial=new THREE.MeshBasicMaterial({color:0xde826c,depthTest:false,depthWrite:false});
  const shieldMaterial=new THREE.MeshBasicMaterial({color:0x6ce7ff,depthTest:false,depthWrite:false});
  const manaMaterial=new THREE.MeshBasicMaterial({color:0x4eb5ea,depthTest:false,depthWrite:false});
  const allyWindupMaterial=new THREE.MeshBasicMaterial({color:0xffe082,depthTest:false,depthWrite:false});
  const enemyWindupMaterial=new THREE.MeshBasicMaterial({color:0xffab6e,depthTest:false,depthWrite:false});
  const targetMaterial=new THREE.MeshBasicMaterial({color:0xffe4a3,depthTest:false,depthWrite:false});

  const allMaterials=[
    background,subBackground,playerFrameMaterial,playerFillMaterial,allyUnitFillMaterial,
    enemyHeroFillMaterial,enemyUnitFillMaterial,shieldMaterial,manaMaterial,
    allyWindupMaterial,enemyWindupMaterial,targetMaterial,
  ];
  const bars=new Map<number,BarEntry>();
  const seen=new Set<number>();

  function sync(snapshot:Snapshot,root:THREE.Object3D,playerId?:number){
    seen.clear();
    const player=findHero(snapshot.heroes,playerId);
    const active=!!player?.alive&&snapshot.status==='running';
    const selected=active?player.targetId:null;

    for(let i=0;i<snapshot.entities.length;i++){
      const entity=snapshot.entities[i]!;
      if(!entity.alive)continue;
      const isHero=entity.kind==='hero';
      const anchor=root.getObjectByName(`${isHero?'hero':'entity'}-${entity.id}`);
      if(!anchor)continue;
      seen.add(entity.id);
      let bar=bars.get(entity.id);
      const isPlayer=entity.id===playerId;
      const width=isHero?2.1:entity.kind==='minion'?.9:1.65;
      const thickness=isHero?.22:entity.kind==='minion'?.105:.15;
      const order=isPlayer?32:isHero?25:entity.kind==='minion'?10:15;
      const height=typeof anchor.userData['visualHeight']==='number'
        ?anchor.userData['visualHeight']+.35
        :isHero?2.5:entity.radius*(entity.kind==='minion'?.75:entity.structureKind==='barracks'?.5:1)+.5;

      if(!bar){
        const group=new THREE.Group();group.name=`health-${entity.id}`;
        const back=new THREE.Mesh(geometry,background);back.name='health-background';
        const fill=new THREE.Mesh(geometry,isPlayer?playerFillMaterial:isHero?(entity.team===0?allyUnitFillMaterial:enemyHeroFillMaterial):(entity.team===0?allyUnitFillMaterial:enemyUnitFillMaterial));
        fill.name='health-fill';
        const target=new THREE.Group();target.name='current-attack-target';
        for(let s=0;s<TARGET_SIDES.length;s++){
          const mark=new THREE.Mesh(geometry,targetMaterial);
          mark.userData['side']=TARGET_SIDES[s]!;
          target.add(mark);
        }

        let frame:THREE.Mesh|null=null;
        let shieldFill:THREE.Mesh|null=null;
        let manaBack:THREE.Mesh|null=null;
        let manaFill:THREE.Mesh|null=null;
        let windupBack:THREE.Mesh|null=null;
        let windupFill:THREE.Mesh|null=null;

        if(isHero){
          frame=new THREE.Mesh(geometry,playerFrameMaterial);
          frame.name='health-frame';
          frame.visible=false;

          shieldFill=new THREE.Mesh(geometry,shieldMaterial);
          shieldFill.name='shield-fill';
          shieldFill.visible=false;

          manaBack=new THREE.Mesh(geometry,subBackground);
          manaBack.name='mana-background';
          manaBack.visible=false;
          manaFill=new THREE.Mesh(geometry,manaMaterial);
          manaFill.name='mana-fill';
          manaFill.visible=false;

          windupBack=new THREE.Mesh(geometry,subBackground);
          windupBack.name='cast-windup-background';
          windupBack.visible=false;
          windupFill=new THREE.Mesh(geometry,entity.team===0?allyWindupMaterial:enemyWindupMaterial);
          windupFill.name='cast-windup-fill';
          windupFill.visible=false;

          group.add(frame,back,fill,shieldFill,manaBack,manaFill,windupBack,windupFill,target);
        }else{
          group.add(back,fill,target);
        }

        scene.add(group);
        bar={group,frame,back,fill,shieldFill,manaBack,manaFill,windupBack,windupFill,anchor,height,target,castSlot:null,castId:-1,castStartTick:snapshot.tick};
        bars.set(entity.id,bar);
      }

      bar.anchor=anchor;
      bar.height=height;
      bar.fill.material=isPlayer?playerFillMaterial:isHero?(entity.team===0?allyUnitFillMaterial:enemyHeroFillMaterial):(entity.team===0?allyUnitFillMaterial:enemyUnitFillMaterial);
      bar.target.visible=active&&entity.id===selected&&entity.team!==player!.team&&!entity.invulnerable;
      for(let c=0;c<bar.target.children.length;c++){
        const child=bar.target.children[c]!;
        child.position.set(child.userData['side']*(width/2+.10),0,.025);
        child.scale.set(.07,thickness+.12,1);
        child.renderOrder=order+3;
      }

      bar.back.scale.set(width,thickness,1);
      bar.back.renderOrder=order;
      bar.fill.renderOrder=order+1;
      bar.group.userData['priority']=isPlayer?'player':entity.kind;

      const ratio=THREE.MathUtils.clamp(entity.hp/Math.max(entity.maxHp,1),0,1);
      const inner=width-.07;
      bar.fill.scale.set(inner*ratio,thickness-.055,1);
      bar.fill.position.set(-inner/2+inner/2*ratio,0,.01);

      if(isHero){
        const hero=findHero(snapshot.heroes,entity.id);
        const showMana=Boolean(isPlayer&&hero&&hero.maxMana>0);
        if(bar.frame){
          bar.frame.visible=isPlayer;
          const manaExtra=showMana?.065:0;
          bar.frame.scale.set(width+.065,thickness+.065+manaExtra,1);
          bar.frame.position.set(0,-manaExtra/2,-.005);
          bar.frame.renderOrder=order-1;
        }
        if(bar.shieldFill){
          const shieldAmount=hero?.shield??0;
          if(shieldAmount>0){
            const shieldRatio=THREE.MathUtils.clamp(shieldAmount/Math.max(entity.maxHp,1),0,1);
            const shieldSpan=Math.max(.02,inner*shieldRatio);
            const hpEnd=-inner/2+inner*ratio;
            const start=Math.min(hpEnd,inner/2-shieldSpan);
            bar.shieldFill.visible=true;
            bar.shieldFill.scale.set(shieldSpan,thickness-.055,1);
            bar.shieldFill.position.set(start+shieldSpan/2,0,.016);
            bar.shieldFill.renderOrder=order+2;
          }else{
            bar.shieldFill.visible=false;
          }
        }
        if(bar.manaBack&&bar.manaFill){
          if(showMana&&hero){
            const manaY=-(thickness/2+.035);
            const manaRatio=THREE.MathUtils.clamp(hero.mana/Math.max(hero.maxMana,1),0,1);
            bar.manaBack.visible=true;
            bar.manaBack.scale.set(width,.055,1);
            bar.manaBack.position.set(0,manaY,0);
            bar.manaBack.renderOrder=order;
            bar.manaFill.visible=true;
            bar.manaFill.scale.set(inner*manaRatio,.036,1);
            bar.manaFill.position.set(-inner/2+inner/2*manaRatio,manaY,.01);
            bar.manaFill.renderOrder=order+1;
          }else{
            bar.manaBack.visible=false;
            bar.manaFill.visible=false;
          }
        }
        if(bar.windupBack&&bar.windupFill){
          const activeSlot=hero?.castSlot??null;
          if(activeSlot!==null&&hero){
            const progress=computeCastWindupProgress(hero,activeSlot,snapshot,bar,catalog);
            const windupY=thickness/2+.036;
            bar.windupBack.visible=true;
            bar.windupBack.scale.set(width,.045,1);
            bar.windupBack.position.set(0,windupY,0);
            bar.windupBack.renderOrder=order;
            bar.windupFill.visible=true;
            bar.windupFill.material=isPlayer||entity.team===0?allyWindupMaterial:enemyWindupMaterial;
            bar.windupFill.scale.set(inner*progress,.028,1);
            bar.windupFill.position.set(-inner/2+inner/2*progress,windupY,.012);
            bar.windupFill.renderOrder=order+2;
          }else{
            bar.castSlot=null;
            bar.castId=-1;
            bar.windupBack.visible=false;
            bar.windupFill.visible=false;
          }
        }
      }
    }

    for(const [id,bar] of bars){
      if(!seen.has(id)){
        scene.remove(bar.group);
        bars.delete(id);
      }
    }
  }

  return {
    sync,
    draw(camera:THREE.Camera){
      for(const bar of bars.values()){
        let visible=true;
        for(let object:THREE.Object3D|null=bar.anchor;object;object=object.parent){
          if(!object.visible){visible=false;break;}
        }
        bar.group.visible=visible;
        bar.anchor.getWorldPosition(bar.group.position);
        bar.group.position.y+=bar.height;
        bar.group.quaternion.copy(camera.quaternion);
      }
    },
    dispose(){
      for(const bar of bars.values())scene.remove(bar.group);
      bars.clear();
      seen.clear();
      geometry.dispose();
      for(const material of allMaterials)material.dispose();
    },
  };
}
