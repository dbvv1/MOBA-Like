import * as THREE from 'three';
import type {CombatTextures} from './combat-textures.js';
import type {EntitySnapshot,PresentationEvent,Snapshot} from '../sim/types.js';

type BurstKind='hit'|'heavyHit'|'shield'|'windup'|'takedown'|'hexAugment'|'streak'|'line'|'orderRipple'|'scorchDecal';

interface Burst {
  kind:BurstKind;
  object:THREE.Object3D;
  backdrop?:THREE.Mesh;
  backdropMaterial?:THREE.MeshBasicMaterial;
  maxBackdropOpacity?:number;
  outer?:THREE.Mesh;
  inner?:THREE.Mesh;
  material:THREE.MeshBasicMaterial|THREE.LineBasicMaterial;
  isLineMaterial:boolean;
  age:number;
  duration:number;
  maxOpacity:number;
  baseScale:number;
  drawn:boolean;
}

const MAX_BURSTS=48;
const MAX_MATERIAL_POOL=64;

function findEntity(entities:readonly EntitySnapshot[],id:number):EntitySnapshot|undefined{
  for(let i=0;i<entities.length;i++){
    const entity=entities[i]!;
    if(entity.id===id)return entity;
  }
  return undefined;
}

/** Contact effects follow authoritative hits, including lethal minion cleanup. */
export function createImpacts(scene:THREE.Scene,textures?:CombatTextures,towerLaunchY=4.3){
  const root=new THREE.Group();root.name='battle-feedback';scene.add(root);
  const geometry=new THREE.RingGeometry(.62,1,20);
  const heavyGeometry=new THREE.RingGeometry(.52,1.06,28);
  const shieldGeometry=new THREE.RingGeometry(.74,1.02,28);
  const windupGeometry=new THREE.RingGeometry(.76,.96,24);
  const orderBackdropGeometry=new THREE.RingGeometry(.08,1.16,32);
  const hexRuneGeometry=new THREE.RingGeometry(.74,1.06,6);
  const hexBackingGeometry=new THREE.RingGeometry(.62,1.18,6);
  const scorchGeometry=new THREE.CircleGeometry(1,32);
  const swingGeometry=new THREE.BufferGeometry().setFromPoints([new THREE.Vector3(),new THREE.Vector3(0,0,1)]);
  function createScorchSigilMaterial(teamIndex:number):THREE.MeshBasicMaterial{
    const charColor=new THREE.Color(teamIndex===0?0x061920:0x220806);
    const emberColor=new THREE.Color(teamIndex===0?0x6ef6ff:0xff8f4d);
    const fadeUniform={value:1};
    const mat=new THREE.MeshBasicMaterial({
      color:0xffffff,transparent:true,opacity:.88,side:THREE.DoubleSide,
      depthTest:true,depthWrite:false,toneMapped:false,
      polygonOffset:true,polygonOffsetFactor:-3,polygonOffsetUnits:-3,
    });
    mat.userData['scorchFadeUniform']=fadeUniform;
    const tag=`arcane-scorch-decal-v1-${teamIndex}`;
    mat.customProgramCacheKey=()=>tag;
    mat.onBeforeCompile=(shader)=>{
      shader.uniforms['uScorchChar']={value:charColor};
      shader.uniforms['uScorchEmber']={value:emberColor};
      shader.uniforms['uScorchFade']=fadeUniform;
      shader.vertexShader=shader.vertexShader
        .replace('#include <common>','#include <common>\nvarying vec2 vScorchPos;')
        .replace('#include <begin_vertex>','#include <begin_vertex>\nvScorchPos=position.xy;');
      shader.fragmentShader=shader.fragmentShader
        .replace('#include <common>','#include <common>\nuniform vec3 uScorchChar;\nuniform vec3 uScorchEmber;\nuniform float uScorchFade;\nvarying vec2 vScorchPos;')
        .replace(
          'vec4 diffuseColor = vec4( diffuse, opacity );',
          `float scR = length(vScorchPos);
          float scW = max(fwidth(scR), 0.01);
          float scAng = atan(vScorchPos.y, vScorchPos.x);
          float scStar = 0.72 + 0.16 * cos(scAng * 6.0);
          float scCore = 1.0 - smoothstep(0.18, scStar, scR);
          float scRim = smoothstep(scStar - 0.10 - scW, scStar - 0.03 + scW, scR) * (1.0 - smoothstep(scStar - scW, scStar + 0.05 + scW, scR));
          vec3 scRgb = mix(uScorchChar, uScorchEmber, clamp(scRim * 1.15 + (1.0 - smoothstep(0.0, 0.28, scR)) * 0.55, 0.0, 1.0));
          float scAlpha = clamp((scCore * 0.68 + scRim * 0.85) * uScorchFade, 0.0, 0.90) * (1.0 - smoothstep(1.0 - scW, 1.0, scR));
          vec4 diffuseColor = vec4(scRgb, scAlpha);`,
        );
    };
    return mat;
  }
  const scorchMaterials=[createScorchSigilMaterial(0),createScorchSigilMaterial(1)];

  // Legacy instant attacks keep their whole release streak. v11 uses only a
  // short source cue here; the authoritative travelling projectile is in effects.
  // Two narrow geometric layers stay legible where a one-pixel line disappears.
  function streakGeometry(color:number){
    const positions:number[]=[],colors:number[]=[];
    function layer(width:number,y:number,tint:number){
      const c=new THREE.Color(tint),points=[[-width/2,y,0],[width/2,y,0],[width*.16,y,.86],[-width*.16,y,.86],[0,y,1]];
      for(const index of [0,1,2,0,2,3,3,2,4]){positions.push(...points[index]!);colors.push(c.r,c.g,c.b);}
    }
    layer(.16,0,0x203b36);layer(.075,.004,color);
    const value=new THREE.BufferGeometry();
    value.setAttribute('position',new THREE.Float32BufferAttribute(positions,3));
    value.setAttribute('color',new THREE.Float32BufferAttribute(colors,3));
    return value;
  }

  const texturedStreak=new THREE.PlaneGeometry(.75,1);texturedStreak.rotateX(Math.PI/2);texturedStreak.translate(0,0,.5);
  const heroStreaks=[streakGeometry(0xd8fff0),streakGeometry(0xffd0af)];

  const meshPool:THREE.MeshBasicMaterial[]=[];
  const linePool:THREE.LineBasicMaterial[]=[];
  const bursts:Burst[]=[];
  const deaths=new Map<number,Extract<PresentationEvent,{type:'minionDied'}>>();
  const seenTakedowns=new Set<string>();
  let tick=-1,ordinal=-1;

  function acquireMeshMaterial(color:number,opacity:number,vertexColors=false,map:THREE.Texture|null=null):THREE.MeshBasicMaterial{
    const mat=meshPool.pop();
    if(mat){
      const needsRecompile=mat.vertexColors!==vertexColors||(mat.map!==null)!==(map!==null);
      mat.color.setHex(color);
      mat.opacity=opacity;
      mat.vertexColors=vertexColors;
      mat.map=map;
      mat.transparent=true;
      mat.side=THREE.DoubleSide;
      mat.depthTest=true;
      mat.depthWrite=false;
      mat.toneMapped=false;
      if(needsRecompile)mat.needsUpdate=true;
      return mat;
    }
    return new THREE.MeshBasicMaterial({color,vertexColors,map,transparent:true,opacity,side:THREE.DoubleSide,depthTest:true,depthWrite:false,toneMapped:false});
  }

  function acquireLineMaterial(color:number,opacity:number):THREE.LineBasicMaterial{
    const mat=linePool.pop();
    if(mat){
      mat.color.setHex(color);
      mat.opacity=opacity;
      mat.transparent=true;
      mat.depthWrite=false;
      mat.toneMapped=false;
      return mat;
    }
    return new THREE.LineBasicMaterial({color,transparent:true,opacity,depthWrite:false,toneMapped:false});
  }

  function releaseBurst(burst:Burst){
    root.remove(burst.object);
    if(burst.kind==='scorchDecal')return;
    if(burst.backdropMaterial){
      burst.backdropMaterial.map=null;
      burst.backdropMaterial.depthTest=true;
      if(meshPool.length<MAX_MATERIAL_POOL)meshPool.push(burst.backdropMaterial);
      else burst.backdropMaterial.dispose();
    }
    if(burst.isLineMaterial){
      const mat=burst.material as THREE.LineBasicMaterial;
      if(linePool.length<MAX_MATERIAL_POOL)linePool.push(mat);
      else mat.dispose();
    }else{
      const mat=burst.material as THREE.MeshBasicMaterial;
      mat.map=null;
      mat.depthTest=true;
      if(meshPool.length<MAX_MATERIAL_POOL)meshPool.push(mat);
      else mat.dispose();
    }
  }

  function pushBurst(burst:Burst){
    if(bursts.length>=MAX_BURSTS){
      const old=bursts.shift();
      if(old)releaseBurst(old);
    }
    bursts.push(burst);
  }

  function spawnOrderRipple(point:{x:number;z:number},kind:'move'|'attackMove'='move'):void{
    if(!Number.isFinite(point.x)||!Number.isFinite(point.z))return;
    const isAttackMove=kind==='attackMove';
    const color=isAttackMove?0xff8460:0x7ef5d4;
    const backdropColor=isAttackMove?0x240c06:0x07211c;
    const maxOpacity=.96;
    const maxBackdropOpacity=.88;
    const material=acquireMeshMaterial(color,maxOpacity);
    material.depthTest=false;
    const backdropMaterial=acquireMeshMaterial(backdropColor,maxBackdropOpacity);
    backdropMaterial.depthTest=false;
    const group=new THREE.Group();
    group.name=isAttackMove?'order-attack-move-ripple':'order-move-ripple';
    group.position.set(point.x,.07,point.z);
    const backdrop=new THREE.Mesh(orderBackdropGeometry,backdropMaterial);
    backdrop.name='order-ripple-backdrop';
    backdrop.rotation.x=-Math.PI/2;
    backdrop.renderOrder=13;
    const outer=new THREE.Mesh(windupGeometry,material);
    outer.name='order-ripple-outer';
    outer.rotation.x=-Math.PI/2;
    outer.renderOrder=14;
    const inner=new THREE.Mesh(shieldGeometry,material);
    inner.name='order-ripple-inner';
    inner.rotation.x=-Math.PI/2;
    inner.renderOrder=15;
    const baseScale=isAttackMove?1.04:.98;
    backdrop.scale.setScalar(baseScale*1.24);
    outer.scale.setScalar(baseScale*1.18);
    inner.scale.setScalar(baseScale*.24);
    group.add(backdrop,outer,inner);
    root.add(group);
    pushBurst({kind:'orderRipple',object:group,backdrop,backdropMaterial,maxBackdropOpacity,outer,inner,material,isLineMaterial:false,age:0,drawn:false,duration:.34,maxOpacity,baseScale});
  }

  function sync(snapshot:Snapshot){
    deaths.clear();
    seenTakedowns.clear();
    for(let i=0;i<snapshot.events.length;i++){
      const ev=snapshot.events[i]!;
      if(ev.type==='minionDied')deaths.set(ev.entityId,ev);
    }
    function endpoint(id:number){
      const live=findEntity(snapshot.entities,id);
      if(live)return live;
      const dead=deaths.get(id);
      return dead?{kind:'minion' as const,team:dead.team,position:dead.position,maxHp:360}:undefined;
    }

    for(let i=0;i<snapshot.events.length;i++){
      const event=snapshot.events[i]!;
      if(event.tick<tick||(event.tick===tick&&event.ordinal<=ordinal))continue;
      tick=event.tick;ordinal=event.ordinal;

      if(event.type==='castStarted'&&event.action!=='basicAttack'&&event.slot!==null){
        // Only non-zero windup abilities show a short ground gather ring; zero-windup skills resolve in the same tick.
        let sameTickEnded=false;
        for(let j=0;j<snapshot.events.length;j++){
          const other=snapshot.events[j]!;
          if((other.type==='castResolved'||other.type==='castCancelled')&&other.castId===event.castId){
            sameTickEnded=true;
            break;
          }
        }
        if(sameTickEnded)continue;
        const caster=endpoint(event.heroId);
        if(!caster)continue;
        const color=caster.team===0?0x8ef0df:0xf6a889;
        const material=acquireMeshMaterial(color,.62);
        const mesh=new THREE.Mesh(windupGeometry,material);
        mesh.name='cast-windup-ring';
        mesh.rotation.x=-Math.PI/2;
        const baseScale=event.slot==='R'?1.24:1.04;
        mesh.position.set(caster.position.x,.065,caster.position.z);
        mesh.scale.setScalar(baseScale*1.16);
        root.add(mesh);
        pushBurst({kind:'windup',object:mesh,material,isLineMaterial:false,age:0,drawn:false,duration:event.slot==='R'?.24:.16,maxOpacity:.62,baseScale});
      }else if(event.type==='heroDamaged'||event.type==='basicAttackHit'){
        if(event.type==='heroDamaged'&&event.abilityId===null&&snapshot.events.some(hit=>hit.type==='basicAttackHit'&&hit.sourceId===event.sourceId&&hit.targetId===event.targetId))continue;
        const liveTarget=findEntity(snapshot.entities,event.targetId);
        const target=event.type==='basicAttackHit'?{position:event.position,team:event.targetTeam,maxHp:liveTarget?.maxHp??720}:liveTarget;
        if(!target)continue;
        const shield=event.hpDamage<=0;
        const dmgRatio=shield?0:Math.min(1,event.hpDamage/Math.max(target.maxHp,1));
        const heavy=!shield&&(event.hpDamage>=90||dmgRatio>=.12);
        const color=shield?0x7ce7ff:heavy?(target.team===0?0xffd87a:0xff7866):(target.team===0?0xfff0bd:0xffb39a);
        const maxOpacity=shield?.82:heavy?.84:.8;
        const baseScale=shield?1.04:heavy?1.24+Math.min(.46,dmgRatio*1.15):1;
        const ringGeom=shield?shieldGeometry:heavy?heavyGeometry:geometry;
        const material=acquireMeshMaterial(color,maxOpacity);
        const mesh=new THREE.Mesh(ringGeom,material);
        mesh.name=shield?'shield-absorb-ring':heavy?'heavy-hit-ring':'hit-ring';
        mesh.rotation.x=-Math.PI/2;
        mesh.position.set(target.position.x,.15,target.position.z);
        mesh.scale.setScalar(baseScale*.65);
        root.add(mesh);
        pushBurst({kind:shield?'shield':heavy?'heavyHit':'hit',object:mesh,material,isLineMaterial:false,age:0,drawn:false,duration:shield?.28:heavy?.25:.2,maxOpacity,baseScale});
        if(heavy){
          // Ground-plane-isolated scorch sigil (y=0.022m <= 0.05m depth guard per a1dbv 09 §9: never climbs hero/minion legs)
          const scorchTeam=target.team===0?1:0;
          const scorchMat=scorchMaterials[scorchTeam]!;
          const scorch=new THREE.Mesh(scorchGeometry,scorchMat);
          scorch.name='scorch-decal';
          scorch.rotation.x=-Math.PI/2;
          scorch.position.set(target.position.x,.022,target.position.z);
          scorch.scale.setScalar(baseScale*.92);
          scorch.renderOrder=4;
          scorch.userData['scorchFade']=1;
          scorch.userData['groundIsolated']=true;
          scorch.onBeforeRender=()=>{
            const u=scorchMat.userData['scorchFadeUniform'] as {value:number}|undefined;
            if(u)u.value=Number(scorch.userData['scorchFade']??1);
          };
          root.add(scorch);
          pushBurst({kind:'scorchDecal',object:scorch,material:scorchMat,isLineMaterial:false,age:0,drawn:false,duration:.38,maxOpacity:.88,baseScale:baseScale*.92});
        }
      }else if(event.type==='augmentChosen'){
        const material=acquireMeshMaterial(0x6ef8ff,.98);
        const backingMaterial=acquireMeshMaterial(0x04151e,.88);
        const group=new THREE.Group();
        group.name='hex-augment-burst';
        group.position.set(event.position.x,.22,event.position.z);
        const backdrop=new THREE.Mesh(hexBackingGeometry,backingMaterial);
        backdrop.name='hex-augment-backing';
        backdrop.rotation.x=-Math.PI/2;
        backdrop.renderOrder=18;
        const outer=new THREE.Mesh(hexRuneGeometry,material);
        outer.name='hex-augment-outer';
        outer.rotation.x=-Math.PI/2;
        outer.position.y=.02;
        outer.renderOrder=19;
        const inner=new THREE.Mesh(hexRuneGeometry,material);
        inner.name='hex-augment-inner';
        inner.rotation.x=-Math.PI/2;
        inner.rotation.z=Math.PI/6;
        inner.position.y=.04;
        inner.renderOrder=20;
        const baseScale=1.62;
        backdrop.scale.setScalar(baseScale*.92);
        outer.scale.setScalar(baseScale*.92);
        inner.scale.setScalar(baseScale*.58);
        group.add(backdrop,outer,inner);
        root.add(group);
        pushBurst({kind:'hexAugment',object:group,backdrop,backdropMaterial:backingMaterial,maxBackdropOpacity:.88,outer,inner,material,isLineMaterial:false,age:0,drawn:false,duration:.85,maxOpacity:.98,baseScale});
      }else if(event.type==='goldAwarded'&&(event.reason==='heroKill'||event.reason==='structureLastHit')){
        const dedupKey=`${event.tick}:${event.targetId}:${event.reason}`;
        if(seenTakedowns.has(dedupKey))continue;
        seenTakedowns.add(dedupKey);
        const killer=findEntity(snapshot.entities,event.recipientId);
        const color=killer?.team===1?0xff9270:0xffe08a;
        const material=acquireMeshMaterial(color,.76);
        const group=new THREE.Group();
        group.name=event.reason==='heroKill'?'takedown-hero-ring':'takedown-structure-ring';
        group.position.set(event.position.x,.08,event.position.z);
        const outer=new THREE.Mesh(heavyGeometry,material);
        outer.name='takedown-outer-ring';
        outer.rotation.x=-Math.PI/2;
        const inner=new THREE.Mesh(shieldGeometry,material);
        inner.name='takedown-inner-ring';
        inner.rotation.x=-Math.PI/2;
        const baseScale=event.reason==='structureLastHit'?1.72:1.32;
        outer.scale.setScalar(baseScale*.72);
        inner.scale.setScalar(baseScale*.4);
        group.add(outer,inner);
        root.add(group);
        pushBurst({kind:'takedown',object:group,outer,inner,material,isLineMaterial:false,age:0,drawn:false,duration:.38,maxOpacity:.76,baseScale});
      }else if(event.type==='basicAttack'){
        const source=endpoint(event.sourceId),target=endpoint(event.targetId);
        if(!source||!target)continue;
        const tower=source.kind==='structure'&&source.structureKind==='tower';
        const hero=source.kind==='hero';
        const material=hero
          ?acquireMeshMaterial(textures?(source.team===0?0xc5fff0:0xffc5a0):0xffffff,.9,!textures,textures?.release??null)
          :acquireLineMaterial(tower?0xffb36a:source.team===0?0xbce8ce:0xf4b29a,.65);
        const line=hero
          ?new THREE.Mesh(textures?texturedStreak:heroStreaks[source.team]!,material as THREE.MeshBasicMaterial)
          :new THREE.Line(swingGeometry,material as THREE.LineBasicMaterial);
        const dx=target.position.x-source.position.x,dz=target.position.z-source.position.z;
        line.name=hero?'hero-release-streak':'unit-release-trail';
        const startY=source.kind==='structure'?towerLaunchY:source.kind==='hero'?1.2:.7;
        const endY=target.kind==='hero'?1.2:target.kind==='structure'?2:.7;
        line.position.set(source.position.x,startY,source.position.z);
        line.lookAt(target.position.x,endY,target.position.z);
        line.scale.z=event.delivery==='projectile'?.8:Math.hypot(dx,dz,endY-startY);
        root.add(line);
        pushBurst({kind:hero?'streak':'line',object:line,material,isLineMaterial:!hero,age:0,drawn:false,duration:tower?.22:hero?.16:.10,maxOpacity:hero?.8:.65,baseScale:1});
      }
    }
  }

  return {
    sync,
    spawnOrderRipple,
    draw(seconds:number){
      for(let i=bursts.length-1;i>=0;i--){
        const b=bursts[i]!;
        if(b.drawn)b.age+=Math.min(Math.max(seconds,0),.1);
        else b.drawn=true;
        if(b.age>=b.duration){
          releaseBurst(b);
          bursts.splice(i,1);
          continue;
        }
        const progress=b.age/b.duration;
        b.material.opacity=b.maxOpacity*(1-progress);
        if(b.backdropMaterial&&b.maxBackdropOpacity!==undefined){
          b.backdropMaterial.opacity=b.maxBackdropOpacity*(1-progress*progress);
        }
        if(b.kind==='windup'){
          b.object.scale.setScalar(b.baseScale*(1.16-.44*progress));
        }else if(b.kind==='takedown'){
          b.outer?.scale.setScalar(b.baseScale*(.72+.78*progress));
          b.inner?.scale.setScalar(b.baseScale*(.4+.48*progress));
        }else if(b.kind==='hexAugment'){
          const ringScale=b.baseScale*(.92+.82*progress);
          b.backdrop?.scale.setScalar(ringScale);
          b.outer?.scale.setScalar(ringScale);
          if(b.inner){
            b.inner.rotation.z=Math.PI/6+progress*Math.PI*.65;
            b.inner.scale.setScalar(b.baseScale*(.58+.48*progress));
          }
        }else if(b.kind==='orderRipple'){
          b.backdrop?.scale.setScalar(b.baseScale*(1.24-.58*progress));
          b.outer?.scale.setScalar(b.baseScale*(1.18-.58*progress));
          b.inner?.scale.setScalar(b.baseScale*(.24+.58*progress));
        }else if(b.kind==='scorchDecal'){
          b.object.userData['scorchFade']=Math.max(0,1-progress*progress);
        }else if(b.kind==='hit'||b.kind==='heavyHit'||b.kind==='shield'){
          const endGrow=b.kind==='heavyHit'?.76:b.kind==='shield'?.62:.58;
          b.object.scale.setScalar(b.baseScale*(.65+endGrow*progress));
        }
      }
    },
    reset(){
      for(let i=0;i<bursts.length;i++)releaseBurst(bursts[i]!);
      bursts.length=0;
      deaths.clear();
      seenTakedowns.clear();
      tick=-1;ordinal=-1;
    },
    dispose(){
      for(let i=0;i<bursts.length;i++){
        root.remove(bursts[i]!.object);
        if(bursts[i]!.kind==='scorchDecal')continue;
        bursts[i]!.backdropMaterial?.dispose();
        bursts[i]!.material.dispose();
      }
      bursts.length=0;
      for(const sm of scorchMaterials)sm.dispose();
      for(let i=0;i<meshPool.length;i++)meshPool[i]!.dispose();
      meshPool.length=0;
      for(let i=0;i<linePool.length;i++)linePool[i]!.dispose();
      linePool.length=0;
      scene.remove(root);
      geometry.dispose();
      heavyGeometry.dispose();
      shieldGeometry.dispose();
      windupGeometry.dispose();
      orderBackdropGeometry.dispose();
      hexRuneGeometry.dispose();
      hexBackingGeometry.dispose();
      scorchGeometry.dispose();
      swingGeometry.dispose();
      texturedStreak.dispose();
      for(const s of heroStreaks)s.dispose();
    },
  };
}
