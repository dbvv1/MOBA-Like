import {createCameraTrauma} from './camera-trauma.js';
import {createLifetime} from './lifetime.js';
import {createCameraFollow,type CameraFollowPolicy} from './camera-follow.js';
import {createContentStandards} from '../capture/content-standards.js';
import {applyQuietBuildings} from './quiet-buildings.js';
import {loadQuietFamily,inspectMaterialFamily,type QuietTextures,type MaterialFamily} from './quiet-family.js';
import {createLightingPost} from './lighting-post.js';
import {createCrystalBloomPost} from './selective-bloom.js';
import {applyEnvironmentIblToRoot,applyHeroRimLight,createArcaneShieldWards,createForestEnvironmentIbl,createTwilightCanyonMist} from './aaa-atmosphere.js';
import {loadAaaChampions,type AaaChampionsPack} from './aaa-champions.js';
import {loadAaaMinions,type AaaMinionsPack} from './aaa-minions.js';
import {loadAaaStructures,type AaaStructuresPack} from './aaa-structures.js';
import {preloadCc0NatureMeshes} from './cc0-nature-meshes.js';
import {applyNanoBananaSurfacePbr,loadNanoBananaEnvironmentPack,type NanoBananaEnvironmentPack} from './nano-banana-pbr.js';
import {type SceneDressing} from './scene-dressing.js';
import {loadTerrainTextures,type OwnedTerrainTextures} from './terrain-textures.js';
import {addEnvironmentLighting,lightingState,type LightingStyle} from './lighting-style.js';
import {loadCombatTextures,type CombatTextures} from './combat-textures.js';
import {disposeOwnedRenderer} from './owned-renderer.js';
import {createControlMarkers} from './control-state.js';
import {createTowerReach} from './tower-reach.js';
import {loadBattleAssets,type BattleAssets} from './battle-assets.js';
import {createBattlefield} from './battlefield.js';
import {createImpacts} from './impact.js';
import * as THREE from 'three';
import {createPresentation,type Presentation} from '../../asset-pipeline/presentation/adapter.js';
import type {AbilitySlot,ContentCatalog,Vec2} from '../content/types.js';
import type {HeroSnapshot,Snapshot} from '../sim/types.js';
import type {Aim} from '../input/commands.js';
import {createHealthBars} from './health.js';
import {createEffects} from './effects.js';
import {pickLivingEntity} from './picking.js';
import {createTargeting,targetingPlan,type TargetingPlan} from './targeting.js';
import {applyCapturePose,copyCaptureView,type CaptureView} from './capture-view.js';

function createFacingChevronGeometry():THREE.BufferGeometry{
  // Lightweight ground chevron outside the .65-.80 player ring, pointing along +Z (GLB forward).
  const vertices=new Float32Array([
    -.24,0,.84,  0,0,1.14,  0,0,.94,
     0,0,.94,    0,0,1.14,  .24,0,.84,
  ]);
  const geometry=new THREE.BufferGeometry();
  geometry.setAttribute('position',new THREE.BufferAttribute(vertices,3));
  return geometry;
}

function lerpAngle(from:number,to:number,t:number):number{
  const delta=Math.atan2(Math.sin(to-from),Math.cos(to-from));
  return from+delta*t;
}

function findHeroById(heroes:readonly HeroSnapshot[],id:number|null):HeroSnapshot|undefined{
  if(id===null)return undefined;
  for(let i=0;i<heroes.length;i++){
    const hero=heroes[i]!;
    if(hero.id===id)return hero;
  }
  return undefined;
}

export async function createWorld(host:HTMLElement,catalog:ContentCatalog,{lighting='baseline',materials='baseline',scene:dressing='baseline',signal,cameraFollow='baseline',capture}:{lighting?:LightingStyle;materials?:MaterialFamily;scene?:SceneDressing;signal?:AbortSignal;cameraFollow?:CameraFollowPolicy;capture?:CaptureView}={}){
  const forestLane=dressing==='forest-lane-v1';
  if(signal?.aborted)throw new DOMException('World loading cancelled.','AbortError');
  let renderer:THREE.WebGLRenderer;
  try{renderer=new THREE.WebGLRenderer({antialias:true,preserveDrawingBuffer:!!capture});}
  catch{throw new Error('WebGL 2 initialization is unavailable.');}
  const lifetime=createLifetime();
  lifetime.defer(()=>disposeOwnedRenderer(renderer));
  const own=<T extends {dispose():void}|undefined>(value:T):T=>{if(value)lifetime.defer(()=>value.dispose());return value;};
  const dispose=()=>{const errors=lifetime.dispose();if(errors.length)console.warn('World cleanup failed',errors);};
  try{
  renderer.setPixelRatio(capture?.pixelRatio??Math.min(window.devicePixelRatio,2));
  renderer.shadowMap.enabled=true;renderer.shadowMap.type=THREE.PCFSoftShadowMap;renderer.toneMapping=THREE.ACESFilmicToneMapping;renderer.toneMappingExposure=lightingState(lighting,false,forestLane).exposure;
  if(lighting==='forest-light-v1')renderer.shadowMap.type=THREE.PCFShadowMap;
  const scene=new THREE.Scene();scene.userData['renderRole']='cue';
  if(forestLane){scene.background=new THREE.Color('#1c3f46');scene.fog=new THREE.Fog('#3b7b86',32,75);}
  else{scene.background=new THREE.Color('#304c49');scene.fog=new THREE.Fog('#304c49',75,160);}
  const camera=new THREE.PerspectiveCamera(45,1,.1,200);
  const focus=new THREE.Vector3(0,0,0),lookTarget=new THREE.Vector3(0,0,0);
  const trauma=typeof createCameraTrauma==='function'?createCameraTrauma():null,traumaOffset={x:0,z:0};
  const reducedMotion=()=>typeof window!=='undefined'&&typeof window.matchMedia==='function'&&window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  addEnvironmentLighting(scene,lighting,forestLane);
  // World-locked SW 52.6-deg twilight sun offset aligned 1:1 with `twilight_forest_env.hdr` (cos_sun >= 0.999)
  const sunOffset=new THREE.Vector3(-18,28,11.5);
  const sunLen=Math.hypot(-18,28,11.5);
  const worldSunDirection:readonly [number,number,number]=[-18/sunLen,28/sunLen,11.5/sunLen];
  const softShadow=lighting!=='stylized-diffuse';
  const sun=lightingState(lighting,false,forestLane).directSun;
  let light:THREE.DirectionalLight;
  if(!forestLane){light=new THREE.DirectionalLight(sun.color,sun.intensity);light.position.set(10,24,12);light.castShadow=true;light.shadow.mapSize.set(1024,1024);Object.assign(light.shadow.camera,{left:-22,right:22,top:22,bottom:-22,near:1,far:70});light.shadow.bias=-.0004;light.shadow.normalBias=.035;scene.add(light,light.target);}
  else{
    // Unified 2048x2048 20-tap Vogel PCFShadowMap frustum [-42,42]x[-36,36] completely encloses the oblique viewport (zero border-clamped shadow stripes)
    light=new THREE.DirectionalLight(sun.color,sun.intensity);light.position.copy(sunOffset);light.castShadow=true;light.shadow.mapSize.set(softShadow?2048:1024,softShadow?2048:1024);light.shadow.radius=2.4;Object.assign(light.shadow.camera,{left:-42,right:42,top:36,bottom:-36,near:.5,far:115});light.shadow.camera.updateProjectionMatrix();light.shadow.bias=-.0003;light.shadow.normalBias=.045;scene.add(light,light.target);
  }
  const placeSun=forestLane
    ?()=>{
        light.position.set(focus.x+sunOffset.x,sunOffset.y,focus.z+sunOffset.z);light.target.position.set(focus.x,0,focus.z);light.target.updateMatrixWorld();
      }
    :()=>{light.position.set(focus.x-12,26,focus.z+12);light.target.position.copy(focus);light.target.updateMatrixWorld();};
  if(forestLane)placeSun();
  let combatTextures:CombatTextures|undefined,terrainTextures:OwnedTerrainTextures|undefined,quiet:QuietTextures|undefined,quietBuildings:ReturnType<typeof applyQuietBuildings>|undefined;
  let nbPack:NanoBananaEnvironmentPack|undefined;
  let assets:BattleAssets|undefined,view:Presentation|undefined,statusTexture:THREE.Texture|undefined;
  const alive=()=>{if(signal?.aborted)throw new DOMException('World loading cancelled.','AbortError');};
  if(forestLane&&typeof preloadCc0NatureMeshes==='function'&&typeof loadNanoBananaEnvironmentPack==='function'){
    const [,loadedNb]=await Promise.all([preloadCc0NatureMeshes(signal),loadNanoBananaEnvironmentPack(renderer,signal)]);
    nbPack=own(loadedNb);alive();
    if(nbPack?.skyTexture)scene.background=nbPack.skyTexture;
  }
  const envIbl=forestLane&&!nbPack?.pmremTexture?own(createForestEnvironmentIbl(renderer)):undefined;
  assets=own(await loadBattleAssets(undefined,lighting));alive();
  combatTextures=own(await loadCombatTextures());alive();
  quiet=await loadQuietFamily(materials,undefined,signal,forestLane);
  if(signal?.aborted){quiet?.dispose();alive();}
  if(quiet){try{quietBuildings=applyQuietBuildings(assets,quiet);own(quiet);own(quietBuildings);}catch{quiet.dispose();quiet=undefined;}}
  if(materials==='quiet-family-v1'&&!quiet)throw new Error('Quiet material family unavailable; restoring default rendering.');
  terrainTextures=quiet??own(await loadTerrainTextures(signal));alive();
  statusTexture=own(await new THREE.TextureLoader().loadAsync(new URL('../../asset-pipeline/icons/exported/bright/control.svg',import.meta.url).href));alive();
  statusTexture.colorSpace=THREE.SRGBColorSpace;
  let aaaChampions:AaaChampionsPack|undefined;
  let aaaMinions:AaaMinionsPack|undefined;
  let aaaStructures:AaaStructuresPack|undefined;
  const arenaSpotlights:THREE.PointLight[]=[];
  if(forestLane){
    const activeEnvTex=nbPack?.pmremTexture??envIbl?.texture;
    const [loadedChamps,loadedMinions,loadedStructures]=await Promise.all([
      typeof loadAaaChampions==='function'?loadAaaChampions(signal,activeEnvTex):Promise.resolve(undefined),
      typeof loadAaaMinions==='function'?loadAaaMinions(signal,activeEnvTex):Promise.resolve(undefined),
      typeof loadAaaStructures==='function'?loadAaaStructures(signal,activeEnvTex):Promise.resolve(undefined),
    ]);
    if(loadedChamps)aaaChampions=own(loadedChamps);
    if(loadedMinions)aaaMinions=own(loadedMinions);
    if(loadedStructures)aaaStructures=own(loadedStructures);
    alive();
    if(assets.models['hero-teal']?.scene)applyHeroRimLight(assets.models['hero-teal'].scene,0x7efaff,1.85);
    if(assets.models['veyra-teal']?.scene)applyHeroRimLight(assets.models['veyra-teal'].scene,0x7efaff,1.85);
    if(assets.models['hero-rust']?.scene)applyHeroRimLight(assets.models['hero-rust'].scene,0xffad66,1.85);
    if(assets.models['veyra-rust']?.scene)applyHeroRimLight(assets.models['veyra-rust'].scene,0xffad66,1.85);
    for(const key of ['melee-teal','ranged-teal','siege-teal'] as const){
      if(assets.models[key]?.scene)applyHeroRimLight(assets.models[key].scene,0x72f0ff,1.05);
    }
    for(const key of ['melee-rust','ranged-rust','siege-rust'] as const){
      if(assets.models[key]?.scene)applyHeroRimLight(assets.models[key].scene,0xff9e66,1.05);
    }
    if(nbPack){
      for(const key of ['tower-teal','tower-rust','barracks-teal','barracks-rust','base-teal','base-rust'] as const){
        const rootObj=assets.models[key]?.scene;
        if(rootObj)applyNanoBananaSurfacePbr(rootObj,nbPack.stoneSlabs,{normalScale:0.92,roughness:0.84,aoIntensity:0.75});
      }
    }
    if(activeEnvTex){
      for(const key of ['hero-teal','veyra-teal','hero-rust','veyra-rust','tower-teal','tower-rust','barracks-teal','barracks-rust','base-teal','base-rust','melee-teal','melee-rust','ranged-teal','ranged-rust','siege-teal','siege-rust'] as const){
        const rootObj=assets.models[key]?.scene;
        if(rootObj)applyEnvironmentIblToRoot(rootObj,activeEnvTex,0.74);
      }
    }
    // Single camera-anchored Combat Arena Focal Pool Light (warm golden sunset pool over active clash)
    const focalPool=new THREE.PointLight(0xffdca3,7.6,34,1.65);
    focalPool.position.set(0,10.5,0);
    scene.add(focalPool);
    arenaSpotlights.push(focalPool);
    lifetime.defer(()=>{for(const pl of arenaSpotlights){scene.remove(pl);pl.dispose();}arenaSpotlights.length=0;});
  }
  // Shared grounded contact shadow AO disc for every hero in forestLane mode
  let heroShadowGeo:THREE.PlaneGeometry|undefined;
  let heroShadowMat:THREE.MeshBasicMaterial|undefined;
  if(forestLane){
    const sz=128,buf=new Uint8Array(sz*sz*4);
    for(let y=0;y<sz;y++)for(let x=0;x<sz;x++){
      const dx=(x+.5)/sz*2-1,dy=(y+.5)/sz*2-1,r=Math.min(1,Math.hypot(dx,dy));
      const a=Math.round(225*Math.pow(1-r*r,1.6));
      const o=(y*sz+x)*4;buf[o]=255;buf[o+1]=255;buf[o+2]=255;buf[o+3]=a;
    }
    const tex=own(new THREE.DataTexture(buf,sz,sz,THREE.RGBAFormat));
    tex.minFilter=THREE.LinearFilter;tex.magFilter=THREE.LinearFilter;tex.wrapS=tex.wrapT=THREE.ClampToEdgeWrapping;tex.needsUpdate=true;
    heroShadowGeo=own(new THREE.PlaneGeometry(1.96,1.96));
    heroShadowMat=own(new THREE.MeshBasicMaterial({map:tex,color:'#050d12',transparent:true,opacity:.52,depthWrite:false,polygonOffset:true,polygonOffsetFactor:-2,polygonOffsetUnits:-2,toneMapped:false}));
  }
  const byDefinition=aaaChampions?.byDefinition??{veyra:{blue:assets.models['veyra-teal']!,amber:assets.models['veyra-rust']!,motionOptions:{recoilLayer:'torso-additive' as const,firstDrawRelease:.1}}};
  view=own(createPresentation({catalog,assets:{blue:assets.models['hero-teal']!,amber:assets.models['hero-rust']!,byDefinition},heroesOnly:true}));
  const loadedAssets=(aaaMinions||aaaStructures)?{models:{...assets.models,...(aaaMinions?.models??{}),...(aaaStructures?.models??{})},dispose:assets.dispose}:assets, presentation=view;
  const battlefield=own(createBattlefield(catalog,loadedAssets,lighting,terrainTextures,quiet,forestLane,nbPack));const actors=new THREE.Group();actors.userData['renderRole']='world';actors.add(presentation.root,battlefield.root);
  const mist=forestLane?own(createTwilightCanyonMist()):null;if(mist)actors.add(mist.root);
  const shieldWards=forestLane?own(createArcaneShieldWards(actors)):null;
  presentation.root.traverse(object=>{if((object as THREE.Mesh).isMesh){object.castShadow=true;object.receiveShadow=true;}});
  scene.add(actors);const controls=own(createControlMarkers(scene,statusTexture!));const reach=own(createTowerReach(scene,catalog,forestLane));const health=own(createHealthBars(scene,catalog));const effects=own(createEffects(scene,forestLane?6.25:4.3));const impacts=own(createImpacts(scene,combatTextures,forestLane?6.25:4.3));const targeting=own(createTargeting(scene));let targetingSlot:AbilitySlot|null=null;if(!capture)host.replaceChildren(renderer.domElement);renderer.domElement.tabIndex=0;
  const ray=new THREE.Raycaster(),plane=new THREE.Plane(new THREE.Vector3(0,1,0),0),hit=new THREE.Vector3();
  const cursor=new THREE.Vector2(0,0);let pointerInside=false;const cameraMode=createCameraFollow(cameraFollow);let snapshot:Snapshot|null=null;let playerId:number|null=null;
  const marker=new THREE.Mesh(own(new THREE.RingGeometry(.65,.8,32)),own(new THREE.MeshBasicMaterial({color:'#d8fbff',transparent:true,opacity:1,side:THREE.DoubleSide,depthWrite:false})));
  marker.name='player-ground-ring';marker.rotation.x=-Math.PI/2;marker.position.y=.04;marker.renderOrder=10;scene.add(marker);
  const facingIndicator=new THREE.Mesh(
    own(createFacingChevronGeometry()),
    own(new THREE.MeshBasicMaterial({color:'#d8fbff',transparent:true,opacity:.78,side:THREE.DoubleSide,depthWrite:false})),
  );
  facingIndicator.name='player-facing-indicator';facingIndicator.position.y=.042;facingIndicator.renderOrder=10;facingIndicator.visible=false;scene.add(facingIndicator);
  let facingFromYaw=0,facingToYaw=0,facingCurrentYaw=0,facingInitialized=false,wasPlayerAlive=false;
  let captureView:CaptureView|null=capture?copyCaptureView(capture):null,savedFocus:THREE.Vector3|null=null;
  cameraMode.setCapture(captureView!==null);
  const post=lighting==='forest-light-v1'?own(createLightingPost(renderer,scene,camera,{bloom:forestLane})):forestLane?own(createCrystalBloomPost(renderer,scene,camera)):null;
  let standards:ReturnType<typeof createContentStandards>|null=null;
  const hiddenForStandards=new Map<THREE.Object3D,boolean>();
  lifetime.defer(()=>{standards?.dispose();hiddenForStandards.clear();});
  let frameSubmitted=false;
  function renderScene(){
    frameSubmitted=false;
    const before=renderer.info.render.frame;
    if(post)post.render();else renderer.render(scene,camera);
    // Three can return normally on context loss. A renderer frame advance is
    // submission evidence only, not shader/pixel validation.
    frameSubmitted=!renderer.getContext().isContextLost()&&renderer.info.render.frame>before;
  }
  const currentLightingState=()=>lightingState(lighting,frameSubmitted&&!renderer.getContext().isContextLost());
  function positionCamera(){if(captureView?.pose){applyCapturePose(camera,captureView.pose);return;}camera.position.set(focus.x+traumaOffset.x,24,focus.z+18+traumaOffset.z);lookTarget.set(focus.x+traumaOffset.x,0,focus.z+traumaOffset.z);camera.lookAt(lookTarget);camera.updateMatrixWorld(true);}
  let lastClientX=0,lastClientY=0;
  function updateCursorFromClient(){
    const box=renderer.domElement.getBoundingClientRect();
    if(box.width>0&&box.height>0){
      cursor.set((lastClientX-box.left)/box.width*2-1,-(lastClientY-box.top)/box.height*2+1);
    }
  }
  function fit(){const width=captureView?.width??Math.max(host.clientWidth,1),height=captureView?.height??Math.max(host.clientHeight,1);renderer.setSize(width,height,false);camera.aspect=width/height;camera.updateProjectionMatrix();post?.resize(width,height,renderer.getPixelRatio());if(pointerInside)updateCursorFromClient();}
  fit();positionCamera();
  let shadersPrewarmed=false;
  if(forestLane){
    const maybeAsync=(renderer as Partial<THREE.WebGLRenderer>).compileAsync;
    if(typeof maybeAsync==='function'){
      try{await maybeAsync.call(renderer,scene,camera);shadersPrewarmed=true;}catch{}
    }else if(typeof (renderer as Partial<THREE.WebGLRenderer>).compile==='function'){
      try{renderer.compile(scene,camera);shadersPrewarmed=true;}catch{}
    }
    alive();
  }
  const onResize=()=>fit();window.addEventListener('resize',onResize);lifetime.defer(()=>window.removeEventListener('resize',onResize));
  function setPointer(clientX:number,clientY:number){lastClientX=clientX;lastClientY=clientY;pointerInside=true;updateCursorFromClient();}
  const rayHits:THREE.Intersection[]=[];
  const reusableAimPoint:Vec2={x:0,z:0};
  const reusableAim:Aim={point:null,entityId:null};
  const reusablePlanPoint:Vec2={x:0,z:0};
  const reusablePlan:TargetingPlan={
    kind:'direction',delivery:'projectile',origin:{x:0,z:0},range:0,point:null,
    width:0,length:0,outside:false,ready:true,blockedBy:null,delay:0,pierce:false,
  };
  let cachedPlayerId:number|null=null;
  let cachedPlayerRoot:THREE.Object3D|null=null;
  function resolvePlayerRoot(id:number|null):THREE.Object3D|null{
    if(id===null){cachedPlayerId=null;cachedPlayerRoot=null;return null;}
    if(cachedPlayerId===id&&cachedPlayerRoot&&cachedPlayerRoot.parent===presentation.root)return cachedPlayerRoot;
    cachedPlayerId=id;
    const expected=`hero-${id}`;
    cachedPlayerRoot=presentation.root.children.find(child=>child.name===expected)??null;
    return cachedPlayerRoot;
  }
  function sampleAim(outAim:Aim,outPoint:Vec2,pickEntities=true):Aim{
    ray.setFromCamera(cursor,camera);
    const point=ray.ray.intersectPlane(plane,hit);
    let entityId:number|null=null;
    if(pickEntities){
      actors.updateMatrixWorld(false);
      rayHits.length=0;
      ray.intersectObjects(actors.children,true,rayHits);
      entityId=pickLivingEntity(rayHits,snapshot);
    }
    if(point){outPoint.x=point.x;outPoint.z=point.z;outAim.point=outPoint;}
    else outAim.point=null;
    outAim.entityId=entityId;
    return outAim;
  }
  function aim():Aim{
    const sampled=sampleAim(reusableAim,reusableAimPoint,true);
    return {point:sampled.point?{x:sampled.point.x,z:sampled.point.z}:null,entityId:sampled.entityId};
  }
  function sync(next:Snapshot,id:number){
    if(standards){snapshot=next;playerId=id;return;}
    snapshot=next;playerId=id;
    presentation.sync(next);battlefield.sync(next);effects.sync(next);impacts.sync(next);health.sync(next,actors,id);reach.sync(next,id);controls.sync(next,actors);trauma?.sync(next,id);
    if(heroShadowGeo&&heroShadowMat){
      for(let hi=0;hi<presentation.root.children.length;hi++){
        const hNode=presentation.root.children[hi]!;
        if(!hNode.userData['heroContactShadowAttached']){
          hNode.userData['heroContactShadowAttached']=true;
          const disc=new THREE.Mesh(heroShadowGeo,heroShadowMat);
          disc.name='hero-contact-shadow';
          disc.rotation.x=-Math.PI/2;disc.position.y=.016;disc.renderOrder=2;disc.raycast=()=>{};
          hNode.add(disc);
        }
      }
    }
    shieldWards?.sync(next.heroes.map(h=>({id:h.id,team:h.team,alive:h.alive,shield:h.shield,x:h.position.x,z:h.position.z})));
    for(let ei=0;ei<next.events.length;ei++){
      const ev=next.events[ei]!;
      if((ev.type==='heroDamaged'||ev.type==='basicAttackHit')&&ev.hpDamage>0){
        const heroNode=presentation.root.children.find(ch=>ch.name===`hero-${ev.targetId}`);
        if(heroNode)heroNode.userData['aaaHitImpulse']=1;
      }
    }
    const player=findHeroById(next.heroes,id);
    if(player){
      marker.visible=player.alive;
      marker.position.set(player.position.x,.04,player.position.z);
      facingIndicator.visible=player.alive;
      facingIndicator.position.set(player.position.x,.042,player.position.z);
      if(player.alive&&Number.isFinite(player.facing.x)&&Number.isFinite(player.facing.z)&&Math.hypot(player.facing.x,player.facing.z)>1e-6){
        const nextYaw=Math.atan2(player.facing.x,player.facing.z);
        if(!facingInitialized||!wasPlayerAlive){
          facingFromYaw=facingToYaw=facingCurrentYaw=nextYaw;
          facingIndicator.rotation.y=nextYaw;
          facingInitialized=true;
        }else{
          facingFromYaw=facingCurrentYaw;
          facingToYaw=nextYaw;
        }
      }
      wasPlayerAlive=player.alive;
    }else{
      marker.visible=false;
      facingIndicator.visible=false;
      wasPlayerAlive=false;
    }
  }
  function draw(seconds:number,alpha:number,render=true){
    if(standards){standards.advance(seconds);positionCamera();if(captureView?.pose)focus.set(captureView.pose.target.x,captureView.pose.target.y,captureView.pose.target.z);placeSun();if(render)renderScene();return;}
    const player=snapshot?findHeroById(snapshot.heroes,playerId):undefined;
    // While playing, actions share the snapshot interpolation clock. After the
    // terminal snapshot, cosmetic tails may finish without advancing simulation.
    presentation.advance(seconds,snapshot?.status==='running'?alpha:undefined);battlefield.advance(seconds,alpha);effects.draw(alpha);impacts.draw(seconds);reach.draw(seconds);
    shieldWards?.update(seconds,hid=>presentation.root.children.find(ch=>ch.name===`hero-${hid}`)??null);
    if(seconds>0){
      const decay=Math.exp(-seconds/.095);
      for(let hi=0;hi<presentation.root.children.length;hi++){
        const hNode=presentation.root.children[hi]!;
        const prevHit=hNode.userData['aaaHitImpulse'];
        if(typeof prevHit==='number'&&prevHit>0){
          const nextHit=prevHit*decay;
          hNode.userData['aaaHitImpulse']=nextHit>.003?nextHit:0;
        }
      }
    }
    const playerRoot=resolvePlayerRoot(player?player.id:null);
    if(captureView?.pose)focus.set(captureView.pose.target.x,captureView.pose.target.y,captureView.pose.target.z);
    else if(cameraMode.following && playerRoot)focus.set(playerRoot.position.x,0,playerRoot.position.z);
    else if(pointerInside){const speed=24*seconds;if(cursor.x>.88)focus.x+=speed;if(cursor.x<-.88)focus.x-=speed;if(cursor.y>.88)focus.z-=speed;if(cursor.y<-.88)focus.z+=speed;}
    focus.x=THREE.MathUtils.clamp(focus.x,catalog.map.world.minX,catalog.map.world.maxX);
    focus.z=THREE.MathUtils.clamp(focus.z,catalog.map.world.minZ,catalog.map.world.maxZ);
    if(arenaSpotlights[0])arenaSpotlights[0].position.set(focus.x,10.5,focus.z*.35);
    mist?.update(focus.x,seconds);
    if(trauma)trauma.sample(seconds,traumaOffset,captureView!==null||standards!==null||reducedMotion());else{traumaOffset.x=0;traumaOffset.z=0;}
    positionCamera();
    if(player?.alive){
      const px=playerRoot?playerRoot.position.x:player.position.x;
      const pz=playerRoot?playerRoot.position.z:player.position.z;
      marker.position.set(px,.04,pz);
      facingIndicator.position.set(px,.042,pz);
      const t=THREE.MathUtils.clamp(alpha,0,1);
      const targetYaw=lerpAngle(facingFromYaw,facingToYaw,t);
      facingCurrentYaw=seconds>0?lerpAngle(facingCurrentYaw,targetYaw,Math.min(1,Math.max(t,1-Math.exp(-seconds*22)))):targetYaw;
      facingIndicator.rotation.y=facingCurrentYaw;
    }
    health.draw(camera);controls.draw();
    if(player&&snapshot&&pointerInside&&targetingSlot){
      const heroDef=catalog.heroes[player.definitionId];
      const ability=heroDef?catalog.abilities[heroDef.abilities[targetingSlot]]:undefined;
      const needsEntityPick=ability?.targetType==='enemyUnit';
      targeting.update(targetingPlan(player,targetingSlot,sampleAim(reusableAim,reusableAimPoint,needsEntityPick),snapshot,catalog,reusablePlan,reusablePlanPoint));
    }else{
      targeting.update(null);
    }
    placeSun();
    if(render)renderScene();
  }
  return {canvas:renderer.domElement,sync,draw,aim,setPointer,
    setContentStandards(enabled:boolean){
      if(enabled&&!standards){
        if(!terrainTextures)throw Error('Standards require actual production terrain textures');
        if(materials==='quiet-family-v1'&&!quiet)throw Error('Quiet standards refused material fallback');
        const candidate=createContentStandards(loadedAssets,lighting,terrainTextures,quiet);
        for(const object of scene.children)if(!(object instanceof THREE.Light)&&object!==light.target){hiddenForStandards.set(object,object.visible);object.visible=false;}
        standards=candidate;scene.add(candidate.root);frameSubmitted=false;
      }else if(!enabled&&standards){standards.dispose();standards=null;for(const [object,visible] of hiddenForStandards)object.visible=visible;hiddenForStandards.clear();frameSubmitted=false;if(snapshot&&playerId!==null)sync({...snapshot,events:[]},playerId);}
    },
    aaaTelemetry(){
      const forestGroup=battlefield.root.getObjectByName('ForestBelt');
      const instancedSummary:Array<{name:string;count:number;geometryType:string}>=[];
      battlefield.root.traverse(obj=>{
        if(obj instanceof THREE.InstancedMesh){
          instancedSummary.push({name:obj.name,count:obj.count,geometryType:obj.geometry.type});
        }
      });
      const renderStats=post?post.stats():{calls:renderer.info.render.calls,triangles:renderer.info.render.triangles};
      return {
        hdrIblLoaded:Boolean(nbPack?.pmremTexture),
        pbrSplatActive:Boolean(nbPack),
        aaaChampionsLoaded:Boolean(aaaChampions),
        aaaMinionsLoaded:Boolean(aaaMinions),
        shadersPrewarmed,
        aaaMinionPoolCount:battlefield.poolStats().pooledMinions,
        shieldWardsActive:shieldWards?.activeCount()??0,
        aaaChampionTriangles:aaaChampions?.totalTriangles??0,
        arenaSpotlights:arenaSpotlights.length,
        cc0NatureSource:(forestGroup?.userData['cc0NatureSource'] as string|undefined)??null,
        shadowMapType:renderer.shadowMap.type===THREE.PCFShadowMap?'PCFShadowMap':'PCFSoftShadowMap',
        csmCascades:1,
        sunDirection:worldSunDirection,
        drawCalls:renderStats.calls,
        triangles:renderStats.triangles,
        instancedSummary,
      };
    },
    // Explicit opt-in adapter. Ordinary clients never set it. Pre-roll still
    // advances every visual frame; renderer-only warmup never advances actors.
    setCaptureView(value:CaptureView|null){
      const next=value===null?null:copyCaptureView(value);
      if(next&&!captureView)savedFocus=focus.clone();
      captureView=next;cameraMode.setCapture(next!==null);
      if(!next){if(savedFocus)focus.copy(savedFocus);savedFocus=null;}
      if(!next?.pose)camera.fov=45;
      trauma?.reset();traumaOffset.x=0;traumaOffset.z=0;renderer.setPixelRatio(next?.pixelRatio??Math.min(window.devicePixelRatio,2));fit();positionCamera();
    },
    renderOnly(){renderScene();},
    captureContext(){return renderer.getContext();},
    lightingState(){return currentLightingState();},
    materialState(){return inspectMaterialFamily(materials,quiet,frameSubmitted,renderer.getContext().isContextLost());},
    /** Requested scene dressing and whether a frame with it has been submitted. */
    sceneState(){return {requested:dressing,active:forestLane&&frameSubmitted&&!renderer.getContext().isContextLost()?dressing:null};},
    captureState(){const rs=post?post.stats():{calls:renderer.info.render.calls,triangles:renderer.info.render.triangles};return {standards:standards?{...standards.inspect(),active:frameSubmitted&&!renderer.getContext().isContextLost()}:null,materials:{...inspectMaterialFamily(materials,quiet,frameSubmitted,renderer.getContext().isContextLost()),buildingCoverage:quietBuildings?.coverage??[]},lighting:currentLightingState(),camera:{position:{x:camera.position.x,y:camera.position.y,z:camera.position.z},target:{x:focus.x,y:focus.y,z:focus.z},fov:camera.fov,aspect:camera.aspect},viewport:{width:renderer.domElement.width/renderer.getPixelRatio(),height:renderer.domElement.height/renderer.getPixelRatio(),pixelRatio:renderer.getPixelRatio(),bufferWidth:renderer.domElement.width,bufferHeight:renderer.domElement.height},render:{calls:rs.calls,triangles:rs.triangles,geometries:renderer.info.memory.geometries,textures:renderer.info.memory.textures}};},
    effectState(){return effects.inspect();},
    motionState(){return presentation.motionState();},
    targetingState(){return targeting.inspect();},
    setTargeting(slot:AbilitySlot|null){targetingSlot=slot;if(slot===null&&targeting.root.parent===scene)targeting.update(null);},
    cameraState(){return {locked:cameraMode.locked,temporaryFollow:cameraMode.held,position:{x:camera.position.x,y:camera.position.y,z:camera.position.z}};},
    leavePointer(){pointerInside=false;},setLocked(value:boolean){cameraMode.setLocked(value);trauma?.reset();traumaOffset.x=0;traumaOffset.z=0;},setFocusHeld(value:boolean){cameraMode.setHeld(value);},
    panCamera(worldX:number,worldZ:number){if(captureView?.pose)return;cameraMode.setLocked(false);focus.set(THREE.MathUtils.clamp(worldX,catalog.map.world.minX,catalog.map.world.maxX),0,THREE.MathUtils.clamp(worldZ,catalog.map.world.minZ,catalog.map.world.maxZ));positionCamera();placeSun();},
    focusPoint():Vec2{return {x:focus.x,z:focus.z};},
    spawnOrderRipple(point:Vec2,kind:'move'|'attackMove'='move'){if(!standards)impacts.spawnOrderRipple(point,kind);},
    projectToScreen(worldX:number,worldY:number,worldZ:number,out:{x:number;y:number;visible:boolean}):boolean{
      const vi=camera.matrixWorldInverse.elements,pr=camera.projectionMatrix.elements;
      const cx=vi[0]!*worldX+vi[4]!*worldY+vi[8]!*worldZ+vi[12]!;
      const cy=vi[1]!*worldX+vi[5]!*worldY+vi[9]!*worldZ+vi[13]!;
      const cz=vi[2]!*worldX+vi[6]!*worldY+vi[10]!*worldZ+vi[14]!;
      const cw=vi[3]!*worldX+vi[7]!*worldY+vi[11]!*worldZ+vi[15]!;
      const clipW=pr[3]!*cx+pr[7]!*cy+pr[11]!*cz+pr[15]!*cw;
      if(!(clipW>.25)||!Number.isFinite(clipW)){out.visible=false;return false;}
      const nx=(pr[0]!*cx+pr[4]!*cy+pr[8]!*cz+pr[12]!*cw)/clipW;
      const ny=(pr[1]!*cx+pr[5]!*cy+pr[9]!*cz+pr[13]!*cw)/clipW;
      if(nx<-1.15||nx>1.15||ny<-1.15||ny>1.15){out.visible=false;return false;}
      const vw=host.clientWidth||renderer.domElement.clientWidth||1280;
      const vh=host.clientHeight||renderer.domElement.clientHeight||900;
      out.x=(nx*.5+.5)*vw;
      out.y=(-.5*ny+.5)*vh;
      out.visible=true;
      return true;
    },
    groundPoint():Vec2|null{const sampled=sampleAim(reusableAim,reusableAimPoint,false);return sampled.point?{x:sampled.point.x,z:sampled.point.z}:null;},
    dispose
  };
  }catch(error){dispose();throw error;}
}
export type GameWorld=Awaited<ReturnType<typeof createWorld>>;
