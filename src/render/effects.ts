import * as THREE from 'three';
import type {EntitySnapshot,Snapshot} from '../sim/types.js';

type Visual={
  root:THREE.Object3D;
  from:THREE.Vector3;
  to:THREE.Vector3;
  poolKey?:string;
  trail?:THREE.Mesh;
  travelled?:number;
  progress?:THREE.Mesh;
  sweep?:THREE.Mesh;
  rune?:THREE.Mesh;
  spinFrom?:number;
  spinTo?:number;
  radius?:number;
  totalTicks?:number;
  fracFrom?:number;
  fracTo?:number;
};

function assignSkillshotPlanarUvs(geometry:THREE.BufferGeometry):THREE.BufferGeometry{
  const pos=geometry.getAttribute('position');
  if(!pos)return geometry;
  const uvs=new Float32Array(pos.count*2);
  for(let i=0;i<pos.count;i++){
    uvs[i*2]=THREE.MathUtils.clamp(pos.getX(i)*0.5+0.5,0,1);
    uvs[i*2+1]=THREE.MathUtils.clamp(pos.getZ(i)*0.45+0.5,0,1);
  }
  const attr=new THREE.BufferAttribute(uvs,2);
  geometry.setAttribute('uv',attr);
  return geometry;
}

/** Original, deterministic VFX masks; no image fetch or renderer-wide shader change.
 * Body support is the complete unit-radius collision disc. Its flank crescents
 * carry width, while the small core and rear-only trail carry travel direction.
 */
function lancetMask(kind:'body'|'trail'){
  const size=96,data=new Uint8Array(size*size*4);
  const smooth=(a:number,b:number,v:number)=>{const t=THREE.MathUtils.clamp((v-a)/(b-a),0,1);return t*t*(3-2*t);};
  for(let y=0;y<size;y++)for(let x=0;x<size;x++){
    const u=x/(size-1)*2-1,v=y/(size-1)*2-1,index=(y*size+x)*4;
    let alpha=0,value=1;
    if(kind==='body'){
      const radius=Math.hypot(u,v),inside=1-smooth(.97,1,radius);
      const flank=Math.pow(Math.abs(u)/Math.max(.001,radius),4);
      const rim=Math.exp(-Math.pow((radius-.86)/.06,2))*(.58*flank);
      const flow=Math.exp(-Math.pow(u/(.18+.11*(1-v)),2))*Math.exp(-Math.pow((v-.28)/.7,2));
      const energy=inside*(.035*Math.max(0,1-radius)+rim+.22*flow);
      // A narrow, team-tinted dark edge separates the true flanks from the
      // pale road; the adjacent bright inner edge is its dark-ground counterpart.
      // Both stay inside the collision disc; the central flow is unchanged.
      const edge=inside*Math.exp(-Math.pow((radius-.945)/.045,2))*(.74*flank);
      const backing=edge*(1-energy);alpha=energy+backing;
      // Precompose these two values into the one existing straight-alpha
      // map: no extra draw/layer, opaque plate, or renderer-wide blending.
      value=alpha>0?(energy+.025*backing)/alpha:1;
    }else{
      // v=+1 is the leading end, v=-1 the trailing end. Zero at every
      // texture edge avoids a visible rectangular card on the bright road.
      const length=(v+1)/2,spread=.10+.54*(1-length);
      alpha=Math.exp(-Math.pow(u/spread,2)*2.5)*Math.pow(length,1.5)*(1-smooth(.88,1,length))*.65;
    }
    data[index]=data[index+1]=data[index+2]=Math.round(value*255);data[index+3]=Math.round(THREE.MathUtils.clamp(alpha,0,1)*255);
  }
  const texture=new THREE.DataTexture(data,size,size,THREE.RGBAFormat);texture.name=`lancet-${kind}-soft-mask`;
  texture.minFilter=THREE.LinearFilter;texture.magFilter=THREE.LinearFilter;texture.generateMipmaps=false;texture.needsUpdate=true;return texture;
}

function createMorrowBriarBodyGeometry():THREE.BufferGeometry{
  // Barbed three-thorn volley silhouette: central spindle + twin swept lateral barbs.
  const positions:number[]=[];
  const pushTri=(ax:number,ay:number,az:number,bx:number,by:number,bz:number,cx:number,cy:number,cz:number)=>{
    positions.push(ax,ay,az,bx,by,bz,cx,cy,cz);
  };
  // Central thorn spindle
  pushTri(0,.18,.95, -.22,0,-.78, .22,0,-.78);
  pushTri(0,-.14,.95, .22,0,-.78, -.22,0,-.78);
  pushTri(0,.18,.95, .22,0,-.78, 0,0,.15);
  pushTri(0,.18,.95, 0,0,.15, -.22,0,-.78);
  // Left & right swept briar barbs
  for(const side of [-1,1]){
    pushTri(side*.18,.05,.38, side*.88,.02,-.46, side*.34,-.04,-.26);
    pushTri(side*.18,-.05,.38, side*.34,.04,-.26, side*.88,.02,-.46);
  }
  const geometry=new THREE.BufferGeometry();
  geometry.setAttribute('position',new THREE.Float32BufferAttribute(positions,3));
  geometry.computeVertexNormals();
  return geometry;
}

function createMorrowCrownGeometry():THREE.BufferGeometry{
  // Crisp forward briar chevron crest.
  const vertices=new Float32Array([
    -.52,.04,.16,  0,.08,1.18,  0,.04,.54,
     0,.04,.54,    0,.08,1.18,  .52,.04,.16,
  ]);
  const geometry=new THREE.BufferGeometry();
  geometry.setAttribute('position',new THREE.BufferAttribute(vertices,3));
  return geometry;
}

function createSolenSolarCoreGeometry():THREE.BufferGeometry{
  // Radiant 4-point solar prism silhouette distinct from Lancet crescent and Briar barbs.
  const positions=new Float32Array([
    // Upper diamond facets
    0,.22,0,   0,0,1.08,   .78,0,0,
    0,.22,0,   .78,0,0,    0,0,-1.02,
    0,.22,0,   0,0,-1.02, -.78,0,0,
    0,.22,0,  -.78,0,0,    0,0,1.08,
    // Lower diamond facets
    0,-.18,0,  .78,0,0,    0,0,1.08,
    0,-.18,0,  0,0,-1.02,  .78,0,0,
    0,-.18,0, -.78,0,0,    0,0,-1.02,
    0,-.18,0,  0,0,1.08,  -.78,0,0,
  ]);
  const geometry=new THREE.BufferGeometry();
  geometry.setAttribute('position',new THREE.BufferAttribute(positions,3));
  geometry.computeVertexNormals();
  return geometry;
}

function createKaelCleaveBodyGeometry():THREE.BufferGeometry{
  // Wide amber-steel tectonic crescent shockwave blade inside unit collision disc.
  const positions:number[]=[];
  const pushTri=(ax:number,ay:number,az:number,bx:number,by:number,bz:number,cx:number,cy:number,cz:number)=>{
    positions.push(ax,ay,az,bx,by,bz,cx,cy,cz);
  };
  const steps=10;
  for(let i=0;i<steps;i++){
    const t0=-1+i/steps*2,t1=-1+(i+1)/steps*2;
    const outerZ0=1.02-.72*t0*t0,outerZ1=1.02-.72*t1*t1;
    const innerZ0=.36-.88*t0*t0,innerZ1=.36-.88*t1*t1;
    const ox0=t0*.96,ox1=t1*.96;
    const ix0=t0*.72,ix1=t1*.72;
    const ry0=.18*(1-.55*t0*t0),ry1=.18*(1-.55*t1*t1);
    pushTri(ox0,0,outerZ0, ox1,0,outerZ1, ix1,ry1,innerZ1);
    pushTri(ox0,0,outerZ0, ix1,ry1,innerZ1, ix0,ry0,innerZ0);
    pushTri(ox0,0,outerZ0, ix1,-ry1*.7,innerZ1, ox1,0,outerZ1);
    pushTri(ox0,0,outerZ0, ix0,-ry0*.7,innerZ0, ix1,-ry1*.7,innerZ1);
  }
  const geometry=new THREE.BufferGeometry();
  geometry.setAttribute('position',new THREE.Float32BufferAttribute(positions,3));
  geometry.computeVertexNormals();
  return geometry;
}

function createKaelCleaveCrestGeometry():THREE.BufferGeometry{
  // Forward forged-gold tectonic leading shock edge.
  const vertices=new Float32Array([
    -.88,.05,.24,  -.38,.09,.92,  -.32,.04,.58,
    -.38,.09,.92,     0,.11,1.08,    0,.05,.68,
    -.38,.09,.92,     0,.05,.68,  -.32,.04,.58,
       0,.11,1.08,  .38,.09,.92,   .32,.04,.58,
       0,.11,1.08,  .32,.04,.58,     0,.05,.68,
     .38,.09,.92,   .88,.05,.24,   .32,.04,.58,
  ]);
  const geometry=new THREE.BufferGeometry();
  geometry.setAttribute('position',new THREE.BufferAttribute(vertices,3));
  return geometry;
}

function createAstrolabeZoneRuneGeometry():THREE.BufferGeometry{
  // Dual concentric arcane rings (.48..535 and .74..785) bridged by 8 compass spokes so AoE zones read unmistakably.
  const positions:number[]=[];
  const pushQuad=(ax:number,ay:number,bx:number,by:number,cx:number,cy:number,dx:number,dy:number)=>{
    positions.push(ax,ay,0, bx,by,0, cx,cy,0, ax,ay,0, cx,cy,0, dx,dy,0);
  };
  const ring=(rIn:number,rOut:number,segs:number)=>{
    for(let i=0;i<segs;i++){
      const a0=i/segs*Math.PI*2,a1=(i+1)/segs*Math.PI*2;
      const c0=Math.cos(a0),s0=Math.sin(a0),c1=Math.cos(a1),s1=Math.sin(a1);
      pushQuad(c0*rIn,s0*rIn, c0*rOut,s0*rOut, c1*rOut,s1*rOut, c1*rIn,s1*rIn);
    }
  };
  ring(.48,.535,36);
  ring(.74,.785,44);
  for(let k=0;k<8;k++){
    const angle=k/8*Math.PI*2;
    const isCardinal=k%2===0;
    const r0=isCardinal?.34:.535;
    const r1=isCardinal?.88:.74;
    const halfW=isCardinal?.024:.016;
    const ca=Math.cos(angle),sa=Math.sin(angle);
    const px=-sa*halfW,py=ca*halfW;
    pushQuad(ca*r0-px,sa*r0-py, ca*r1-px,sa*r1-py, ca*r1+px,sa*r1+py, ca*r0+px,sa*r0+py);
  }
  const geometry=new THREE.BufferGeometry();
  geometry.setAttribute('position',new THREE.Float32BufferAttribute(positions,3));
  return geometry;
}

function findEntity(entities:readonly EntitySnapshot[],id:number):EntitySnapshot|undefined{
  for(let i=0;i<entities.length;i++){
    const entity=entities[i]!;
    if(entity.id===id)return entity;
  }
  return undefined;
}

// Live snapshot entities only: removal is not interpreted as a hit or explosion.
/** `towerLaunchY` is the tower muzzle height: 4.3 m for the reviewed towers, higher for forest-lane ruin crowns. */
export function createEffects(scene:THREE.Scene,towerLaunchY=4.3){
  const root=new THREE.Group();root.name='snapshot-effects';scene.add(root);
  const projectileGeometry=new THREE.OctahedronGeometry(1);
  const headingGeometry=new THREE.ConeGeometry(.3,.8,3);
  const lancetBodyGeometry=new THREE.PlaneGeometry(2,2);lancetBodyGeometry.rotateX(Math.PI/2);
  // Authored one-unit tail: local z in [-1,0], never in front of the head.
  const lancetTrailGeometry=new THREE.PlaneGeometry(2,1);lancetTrailGeometry.rotateX(Math.PI/2);lancetTrailGeometry.translate(0,-.025,-.5);
  const skillTimeUniform={value:0};
  function patchSkillshotShader(
    mat:THREE.MeshBasicMaterial,
    style:'lancet'|'briar'|'solar'|'cleave',
    teamIndex:number,
  ):THREE.MeshBasicMaterial{
    const hotHex=
      style==='solar'?(teamIndex===0?0xfffbe0:0xffdfba)
      :style==='briar'?(teamIndex===0?0xd8ffb8:0xffe2a8)
      :style==='cleave'?(teamIndex===0?0xfff0c4:0xffd0b0)
      :(teamIndex===0?0xe6ffff:0xffe4e8);
    const darkHex=teamIndex===0?0x061d24:0x26090e;
    const hotCol=new THREE.Color(hotHex);
    const darkCol=new THREE.Color(darkHex);
    const freq=style==='briar'?14.0:style==='solar'?10.0:style==='cleave'?8.0:12.0;
    const tag=`arcane-skillshot-${style}-v1-${teamIndex}`;
    mat.customProgramCacheKey=()=>tag;
    mat.userData['skillTimeUniform']=skillTimeUniform;
    mat.onBeforeCompile=(shader)=>{
      shader.uniforms['uSkillHot']={value:hotCol};
      shader.uniforms['uSkillDark']={value:darkCol};
      shader.uniforms['uSkillTime']=skillTimeUniform;
      shader.vertexShader=shader.vertexShader
        .replace('#include <common>','#include <common>\nvarying vec3 vSkillLocalPos;')
        .replace('#include <begin_vertex>','#include <begin_vertex>\nvSkillLocalPos = position;');
      shader.fragmentShader=shader.fragmentShader
        .replace('#include <common>','#include <common>\nuniform vec3 uSkillHot;\nuniform vec3 uSkillDark;\nuniform float uSkillTime;\nvarying vec3 vSkillLocalPos;')
        .replace(
          '#include <color_fragment>',
          `#include <color_fragment>
          {
            float skR = length(vSkillLocalPos.xz);
            float skW = max(fwidth(skR), 0.014);
            float skSpine = 1.0 - smoothstep(0.06 - skW, 0.38 + skW, abs(vSkillLocalPos.x));
            float skFlow = sin(vSkillLocalPos.z * ${freq.toFixed(1)} - uSkillTime * 16.0 + abs(vSkillLocalPos.x) * 6.0) * 0.5 + 0.5;
            float skEdge = smoothstep(0.72 - skW, 0.92 + skW, skR);
            diffuseColor.rgb = mix(diffuseColor.rgb, uSkillDark, skEdge * 0.42);
            diffuseColor.rgb = mix(diffuseColor.rgb, uSkillHot * 1.26, clamp(skSpine * (0.56 + 0.40 * skFlow), 0.0, 0.96));
          }`,
        );
    };
    return mat;
  }

  function patchSkillshotTrailShader(
    mat:THREE.MeshBasicMaterial,
    style:'lancet'|'briar'|'solar'|'cleave',
    teamIndex:number,
  ):THREE.MeshBasicMaterial{
    const hotHex=
      style==='solar'?(teamIndex===0?0xfffbe0:0xffe4be)
      :style==='briar'?(teamIndex===0?0xe2ffc6:0xffe6b2)
      :style==='cleave'?(teamIndex===0?0xfff2cc:0xffd4b4)
      :(teamIndex===0?0xe8ffff:0xffe8ec);
    const hotCol=new THREE.Color(hotHex);
    const waveFreq=style==='briar'?18.0:style==='solar'?13.0:style==='cleave'?11.0:15.0;
    const tag=`arcane-skillshot-trail-${style}-v2-${teamIndex}`;
    mat.customProgramCacheKey=()=>tag;
    mat.userData['skillTimeUniform']=skillTimeUniform;
    mat.onBeforeCompile=(shader)=>{
      shader.uniforms['uTrailHot']={value:hotCol};
      shader.uniforms['uSkillTime']=skillTimeUniform;
      shader.vertexShader=shader.vertexShader
        .replace('#include <common>','#include <common>\nvarying vec2 vTrailLocal;')
        .replace('#include <begin_vertex>','#include <begin_vertex>\nvTrailLocal = vec2(position.x, position.z);');
      shader.fragmentShader=shader.fragmentShader
        .replace('#include <common>','#include <common>\nuniform vec3 uTrailHot;\nuniform float uSkillTime;\nvarying vec2 vTrailLocal;')
        .replace(
          '#include <color_fragment>',
          `#include <color_fragment>
          {
            float trHead = clamp(1.0 + vTrailLocal.y, 0.0, 1.0);
            float trSpread = 0.14 + 0.42 * (1.0 - trHead);
            float trW = max(fwidth(vTrailLocal.x), 0.015);
            float trCore = 1.0 - smoothstep(0.04 - trW, trSpread + trW, abs(vTrailLocal.x));
            float trRipple = 0.65 + 0.35 * sin(vTrailLocal.y * ${waveFreq.toFixed(1)} - uSkillTime * 22.0 + abs(vTrailLocal.x) * 8.0);
            float trRibbon = trCore * pow(trHead, 1.15) * trRipple;
            diffuseColor.rgb = mix(diffuseColor.rgb, uTrailHot * 1.24, clamp(trRibbon * 0.85, 0.0, 0.94));
            diffuseColor.a = clamp(diffuseColor.a * (0.78 + 0.38 * trRipple) + trRibbon * 0.16, 0.0, 0.92);
          }`,
        );
    };
    return mat;
  }

  const lancetBodyMask=lancetMask('body'),lancetTrailMask=lancetMask('trail');
  const lancetMaterials=[0x74e3dc,0xf37e88].map((color,teamIndex)=>({
    body:patchSkillshotShader(new THREE.MeshBasicMaterial({color,map:lancetBodyMask,transparent:true,opacity:1,side:THREE.DoubleSide,forceSinglePass:true,depthWrite:false,toneMapped:false}),'lancet',teamIndex),
    trail:patchSkillshotTrailShader(new THREE.MeshBasicMaterial({color,map:lancetTrailMask,transparent:true,opacity:.74,side:THREE.DoubleSide,forceSinglePass:true,depthWrite:false,toneMapped:false}),'lancet',teamIndex),
    core:new THREE.MeshBasicMaterial({color:color===0x74e3dc?0xd9fff0:0xffe0c9,transparent:true,opacity:.92,depthWrite:false,toneMapped:false}),
  }));

  const morrowBodyGeometry=assignSkillshotPlanarUvs(createMorrowBriarBodyGeometry());
  const morrowCrownGeometry=assignSkillshotPlanarUvs(createMorrowCrownGeometry());
  const morrowMaterials=[
    {
      body:patchSkillshotShader(new THREE.MeshBasicMaterial({color:0x5fd372,side:THREE.DoubleSide,toneMapped:false}),'briar',0),
      crown:patchSkillshotShader(new THREE.MeshBasicMaterial({color:0xc9f59b,transparent:true,opacity:.88,side:THREE.DoubleSide,depthWrite:false,toneMapped:false}),'briar',0),
      trail:patchSkillshotTrailShader(new THREE.MeshBasicMaterial({color:0x6ce37e,map:lancetTrailMask,transparent:true,opacity:.72,side:THREE.DoubleSide,forceSinglePass:true,depthWrite:false,toneMapped:false}),'briar',0),
    },
    {
      body:patchSkillshotShader(new THREE.MeshBasicMaterial({color:0xe38c3d,side:THREE.DoubleSide,toneMapped:false}),'briar',1),
      crown:patchSkillshotShader(new THREE.MeshBasicMaterial({color:0xffd28a,transparent:true,opacity:.88,side:THREE.DoubleSide,depthWrite:false,toneMapped:false}),'briar',1),
      trail:patchSkillshotTrailShader(new THREE.MeshBasicMaterial({color:0xea9644,map:lancetTrailMask,transparent:true,opacity:.72,side:THREE.DoubleSide,forceSinglePass:true,depthWrite:false,toneMapped:false}),'briar',1),
    },
  ];

  const solenBodyGeometry=assignSkillshotPlanarUvs(createSolenSolarCoreGeometry());
  const solenHaloGeometry=new THREE.RingGeometry(.62,.92,24);solenHaloGeometry.rotateX(-Math.PI/2);
  const solenMaterials=[
    {
      body:patchSkillshotShader(new THREE.MeshBasicMaterial({color:0xf6c95d,side:THREE.DoubleSide,toneMapped:false}),'solar',0),
      halo:patchSkillshotShader(new THREE.MeshBasicMaterial({color:0xfff1a8,transparent:true,opacity:.72,side:THREE.DoubleSide,depthWrite:false,toneMapped:false}),'solar',0),
      trail:patchSkillshotTrailShader(new THREE.MeshBasicMaterial({color:0xffd56b,map:lancetTrailMask,transparent:true,opacity:.76,side:THREE.DoubleSide,forceSinglePass:true,depthWrite:false,toneMapped:false}),'solar',0),
    },
    {
      body:patchSkillshotShader(new THREE.MeshBasicMaterial({color:0xff6b3d,side:THREE.DoubleSide,toneMapped:false}),'solar',1),
      halo:patchSkillshotShader(new THREE.MeshBasicMaterial({color:0xffba82,transparent:true,opacity:.72,side:THREE.DoubleSide,depthWrite:false,toneMapped:false}),'solar',1),
      trail:patchSkillshotTrailShader(new THREE.MeshBasicMaterial({color:0xff7847,map:lancetTrailMask,transparent:true,opacity:.76,side:THREE.DoubleSide,forceSinglePass:true,depthWrite:false,toneMapped:false}),'solar',1),
    },
  ];

  const kaelBodyGeometry=assignSkillshotPlanarUvs(createKaelCleaveBodyGeometry());
  const kaelCrestGeometry=assignSkillshotPlanarUvs(createKaelCleaveCrestGeometry());
  const kaelMaterials=[
    {
      body:patchSkillshotShader(new THREE.MeshBasicMaterial({color:0xd9a45b,side:THREE.DoubleSide,toneMapped:false}),'cleave',0),
      crest:patchSkillshotShader(new THREE.MeshBasicMaterial({color:0xffe4a8,transparent:true,opacity:.9,side:THREE.DoubleSide,depthWrite:false,toneMapped:false}),'cleave',0),
      trail:patchSkillshotTrailShader(new THREE.MeshBasicMaterial({color:0xf0be6e,map:lancetTrailMask,transparent:true,opacity:.76,side:THREE.DoubleSide,forceSinglePass:true,depthWrite:false,toneMapped:false}),'cleave',0),
    },
    {
      body:patchSkillshotShader(new THREE.MeshBasicMaterial({color:0xc95238,side:THREE.DoubleSide,toneMapped:false}),'cleave',1),
      crest:patchSkillshotShader(new THREE.MeshBasicMaterial({color:0xffb088,transparent:true,opacity:.9,side:THREE.DoubleSide,depthWrite:false,toneMapped:false}),'cleave',1),
      trail:patchSkillshotTrailShader(new THREE.MeshBasicMaterial({color:0xe86a48,map:lancetTrailMask,transparent:true,opacity:.76,side:THREE.DoubleSide,forceSinglePass:true,depthWrite:false,toneMapped:false}),'cleave',1),
    },
  ];

  const warningGeometry=new THREE.BufferGeometry();
  const vertices:number[]=[];
  for(let i=0;i<32;i++){
    const a=i/32*Math.PI*2,b=(i+.65)/32*Math.PI*2;
    const point=(angle:number,r:number)=>[Math.cos(angle)*r,Math.sin(angle)*r,0];
    vertices.push(...point(a,.95),...point(a,1),...point(b,1),...point(a,.95),...point(b,1),...point(b,.95));
  }
  warningGeometry.setAttribute('position',new THREE.Float32BufferAttribute(vertices,3));
  const warningProgressGeometry=new THREE.RingGeometry(.90,.98,40);
  const warningSweepGeometry=new THREE.CircleGeometry(1,48);
  const zoneGeometry=new THREE.CircleGeometry(1,48);
  const zoneBackdropGeometry=new THREE.RingGeometry(.90,1.035,48);
  const outlineGeometry=new THREE.RingGeometry(.938,1,48);
  const zoneRuneGeometry=createAstrolabeZoneRuneGeometry();
  function patchBipolarArcaneZoneShader(mat:THREE.MeshBasicMaterial,teamIndex:number):THREE.MeshBasicMaterial{
    const darkHex=teamIndex===0?0x061a22:0x22080d;
    const brightHex=teamIndex===0?0xd8fbff:0xffe2d6;
    const darkCol=new THREE.Color(darkHex);
    const brightCol=new THREE.Color(brightHex);
    const tag=`arcane-bipolar-zone-v1-${teamIndex}`;
    mat.customProgramCacheKey=()=>tag;
    mat.onBeforeCompile=(shader)=>{
      shader.uniforms['uZoneDark']={value:darkCol};
      shader.uniforms['uZoneBright']={value:brightCol};
      shader.vertexShader=shader.vertexShader
        .replace('#include <common>','#include <common>\nvarying vec2 vArcaneZonePos;')
        .replace('#include <begin_vertex>','#include <begin_vertex>\nvArcaneZonePos=position.xy;');
      shader.fragmentShader=shader.fragmentShader
        .replace('#include <common>','#include <common>\nuniform vec3 uZoneDark;\nuniform vec3 uZoneBright;\nvarying vec2 vArcaneZonePos;')
        .replace(
          'vec4 diffuseColor = vec4( diffuse, opacity );',
          `float azR = length(vArcaneZonePos);
          float azW = max(fwidth(azR), 0.008);
          float azAng = atan(vArcaneZonePos.y, vArcaneZonePos.x);
          float outerBack = smoothstep(0.91 - azW, 0.94 + azW, azR) * (1.0 - smoothstep(0.985 - azW, 1.0 + azW, azR));
          float innerRim = smoothstep(0.86 - azW, 0.89 + azW, azR) * (1.0 - smoothstep(0.93 - azW, 0.955 + azW, azR));
          float runeRing = smoothstep(0.56 - azW, 0.58 + azW, azR) * (1.0 - smoothstep(0.60 - azW, 0.62 + azW, azR));
          float ticks = step(0.35, cos(azAng * 12.0)) * runeRing;
          vec3 azRgb = mix(diffuse, uZoneDark, outerBack * 0.82);
          azRgb = mix(azRgb, uZoneBright, clamp(innerRim * 0.75 + ticks * 0.55, 0.0, 1.0));
          float azAlpha = opacity * (0.52 + 0.48 * smoothstep(0.15, 0.92, azR)) + outerBack * 0.34 + innerRim * 0.28 + ticks * 0.18;
          vec4 diffuseColor = vec4(azRgb, clamp(azAlpha, 0.0, 0.92));`,
        );
    };
    return mat;
  }
  function patchWindupSweepShader(mat:THREE.MeshBasicMaterial,teamIndex:number):THREE.MeshBasicMaterial{
    const darkHex=teamIndex===0?0x051820:0x22070c;
    const brightHex=teamIndex===0?0xdcfcff:0xffe4d8;
    const darkCol=new THREE.Color(darkHex);
    const brightCol=new THREE.Color(brightHex);
    const progressUniform={value:0};
    mat.userData['windupProgressUniform']=progressUniform;
    const tag=`arcane-windup-sweep-v1-${teamIndex}`;
    mat.customProgramCacheKey=()=>tag;
    mat.onBeforeCompile=(shader)=>{
      shader.uniforms['uWindupDark']={value:darkCol};
      shader.uniforms['uWindupBright']={value:brightCol};
      shader.uniforms['uWindupProgress']=progressUniform;
      shader.vertexShader=shader.vertexShader
        .replace('#include <common>','#include <common>\nvarying vec2 vWindupPos;')
        .replace('#include <begin_vertex>','#include <begin_vertex>\nvWindupPos=position.xy;');
      shader.fragmentShader=shader.fragmentShader
        .replace('#include <common>','#include <common>\nuniform vec3 uWindupDark;\nuniform vec3 uWindupBright;\nuniform float uWindupProgress;\nvarying vec2 vWindupPos;')
        .replace(
          'vec4 diffuseColor = vec4( diffuse, opacity );',
          `float wsR = length(vWindupPos);
          float wsW = max(fwidth(wsR), 0.007);
          float wsP = clamp(uWindupProgress, 0.0, 1.0);
          float wsFill = wsP * wsP * (3.0 - 2.0 * wsP);
          float wsAng = atan(vWindupPos.y, vWindupPos.x);
          float outerDark = smoothstep(0.92 - wsW, 0.95 + wsW, wsR) * (1.0 - smoothstep(0.985 - wsW, 1.0 + wsW, wsR));
          float innerLock = smoothstep(0.88 - wsW, 0.91 + wsW, wsR) * (1.0 - smoothstep(0.94 - wsW, 0.96 + wsW, wsR));
          float waveFront = smoothstep(max(0.0, wsFill - 0.045) - wsW, wsFill + wsW, wsR) * (1.0 - smoothstep(wsFill - wsW, wsFill + 0.02 + wsW, wsR));
          float fillMask = (1.0 - smoothstep(wsFill - wsW, wsFill + wsW, wsR)) * (0.14 + 0.24 * wsP);
          float spokes = step(0.82, cos(wsAng * 8.0)) * smoothstep(0.28, 0.86, wsR) * (1.0 - smoothstep(0.88, 0.92, wsR)) * 0.22;
          vec3 wsRgb = mix(diffuse, uWindupDark, outerDark * 0.85);
          wsRgb = mix(wsRgb, uWindupBright, clamp(innerLock * 0.72 + waveFront * 0.92 + spokes, 0.0, 1.0));
          float wsAlpha = clamp(fillMask + outerDark * 0.62 + innerLock * 0.56 + waveFront * 0.78 + spokes * 0.45, 0.0, 0.94) * (1.0 - smoothstep(1.0 - wsW, 1.0, wsR));
          vec4 diffuseColor = vec4(wsRgb, wsAlpha);`,
        );
    };
    return mat;
  }
  const materials=[0x70d9ff,0xf45b67].map((color,teamIndex)=>({
    projectile:new THREE.MeshBasicMaterial({color,toneMapped:false}),
    backdrop:new THREE.MeshBasicMaterial({color:teamIndex===0?0x071b22:0x24090e,transparent:true,opacity:.56,side:THREE.DoubleSide,depthWrite:false,toneMapped:false}),
    fill:patchBipolarArcaneZoneShader(new THREE.MeshBasicMaterial({color,transparent:true,opacity:.23,side:THREE.DoubleSide,depthWrite:false,toneMapped:false}),teamIndex),
    outline:new THREE.MeshBasicMaterial({color,side:THREE.DoubleSide,depthWrite:false,toneMapped:false}),
    rune:new THREE.MeshBasicMaterial({color:teamIndex===0?0xc4f6ff:0xffb5a8,transparent:true,opacity:.62,side:THREE.DoubleSide,depthWrite:false,toneMapped:false}),
    progress:new THREE.MeshBasicMaterial({color,transparent:true,opacity:.58,side:THREE.DoubleSide,depthWrite:false,toneMapped:false}),
    sweep:patchWindupSweepShader(new THREE.MeshBasicMaterial({color,transparent:true,opacity:.86,side:THREE.DoubleSide,depthWrite:false,toneMapped:false}),teamIndex),
  }));

  const projectiles=new Map<number,Visual>(),zones=new Map<number,Visual>(),warnings=new Map<number,Visual>();
  const projectilePool=new Map<string,Visual[]>();
  const seenProjectiles=new Set<number>(),seenZones=new Set<number>(),seenWarnings=new Set<number>();
  const nextPos=new THREE.Vector3();
  let tick:number|null=null,disposed=false;

  function assertOpen(){if(disposed)throw new Error('Effects disposed');}
  function reset(){
    assertOpen();
    projectiles.clear();zones.clear();warnings.clear();
    projectilePool.clear();
    seenProjectiles.clear();seenZones.clear();seenWarnings.clear();
    root.clear();tick=null;
  }

  function sync(snapshot:Snapshot){
    assertOpen();
    if(!Number.isInteger(snapshot.tick)||snapshot.tick<0)throw new Error('Invalid effects tick');
    if(tick!==null&&snapshot.tick<tick)throw new Error('Reset effects before rewinding');
    if(snapshot.tick===tick)return;
    seenProjectiles.clear();seenZones.clear();seenWarnings.clear();

    for(let i=0;i<snapshot.projectiles.length;i++){
      const entity=snapshot.projectiles[i]!;
      seenProjectiles.add(entity.id);
      let visual=projectiles.get(entity.id);
      nextPos.set(
        entity.position.x,
        entity.basicAttack?(entity.basicAttack.sourceKind==='structure'?towerLaunchY:entity.basicAttack.sourceKind==='hero'?1.2:.7):entity.width+.1,
        entity.position.z,
      );
      if(entity.basicAttack&&visual){
        // Cosmetic vertical pursuit follows the same 2D flight, connecting the
        // launch socket to the selected target rather than vanishing overhead.
        const target=findEntity(snapshot.entities,entity.basicAttack.targetId);
        if(target){
          const targetY=target.kind==='hero'?1.2:target.kind==='structure'?2:.7;
          const gap=Math.hypot(target.position.x-visual.to.x,target.position.z-visual.to.z);
          const travel=Math.hypot(nextPos.x-visual.to.x,nextPos.z-visual.to.z);
          nextPos.y=visual.to.y+(targetY-visual.to.y)*Math.min(1,travel/Math.max(.001,gap));
        }else nextPos.y=visual.to.y;
      }
      if(!visual){
        const pKind=!entity.basicAttack&&(entity.abilityId==='veyra.q'||entity.abilityId==='morrow.q'||entity.abilityId==='solen.q'||entity.abilityId==='kael.q')
          ?entity.abilityId
          :entity.basicAttack?'basic':'generic';
        const poolKey=`${pKind}:${entity.team}`;
        const recycled=projectilePool.get(poolKey)?.pop();
        if(recycled){
          recycled.root.name=`projectile-${entity.id}`;
          recycled.from.copy(nextPos);
          recycled.to.copy(nextPos);
          recycled.travelled=0;
          if(recycled.trail){
            recycled.trail.visible=false;
            recycled.trail.scale.z=0;
          }
          if(pKind!=='basic'&&pKind!=='generic'){
            recycled.root.userData['collisionRadius']=entity.width;
          }
          visual=recycled;
          projectiles.set(entity.id,visual);
          root.add(visual.root);
        }else{
          const group=new THREE.Group();group.name=`projectile-${entity.id}`;
          if(entity.abilityId==='veyra.q'&&!entity.basicAttack){
            const palette=lancetMaterials[entity.team]!;
            const body=new THREE.Mesh(lancetBodyGeometry,palette.body);body.name='lancet-energy-body';
            const core=new THREE.Mesh(projectileGeometry,palette.core);core.name='lancet-head';core.scale.set(.16,.12,.46);core.position.z=.26;
            const trail=new THREE.Mesh(lancetTrailGeometry,palette.trail);trail.name='lancet-direction-trail';trail.visible=false;trail.scale.set(.38,1,0);
            group.add(body,core,trail);group.userData['delivery']='lancet';group.userData['profile']='veyra.q';group.userData['collisionRadius']=entity.width;
            visual={root:group,from:nextPos.clone(),to:nextPos.clone(),poolKey,trail,travelled:0};
          }else if(entity.abilityId==='morrow.q'&&!entity.basicAttack){
            const palette=morrowMaterials[entity.team]!;
            const body=new THREE.Mesh(morrowBodyGeometry,palette.body);body.name='morrow-briar-core';
            const crown=new THREE.Mesh(morrowCrownGeometry,palette.crown);crown.name='morrow-briar-crown';
            const trail=new THREE.Mesh(lancetTrailGeometry,palette.trail);trail.name='morrow-briar-trail';trail.visible=false;trail.scale.set(.42,1,0);
            body.add(trail);
            group.add(body,crown);group.userData['delivery']='briar-volley';group.userData['profile']='morrow.q';group.userData['collisionRadius']=entity.width;
            visual={root:group,from:nextPos.clone(),to:nextPos.clone(),poolKey,trail,travelled:0};
          }else if(entity.abilityId==='solen.q'&&!entity.basicAttack){
            const palette=solenMaterials[entity.team]!;
            const body=new THREE.Mesh(solenBodyGeometry,palette.body);body.name='solen-flare-core';
            const halo=new THREE.Mesh(solenHaloGeometry,palette.halo);halo.name='solen-flare-halo';
            const trail=new THREE.Mesh(lancetTrailGeometry,palette.trail);trail.name='solen-flare-trail';trail.visible=false;trail.scale.set(.44,1,0);
            body.add(trail);
            group.add(body,halo);group.userData['delivery']='solar-flare';group.userData['profile']='solen.q';group.userData['collisionRadius']=entity.width;
            visual={root:group,from:nextPos.clone(),to:nextPos.clone(),poolKey,trail,travelled:0};
          }else if(entity.abilityId==='kael.q'&&!entity.basicAttack){
            const palette=kaelMaterials[entity.team]!;
            const body=new THREE.Mesh(kaelBodyGeometry,palette.body);body.name='kael-cleave-core';
            const crest=new THREE.Mesh(kaelCrestGeometry,palette.crest);crest.name='kael-cleave-crest';
            const trail=new THREE.Mesh(lancetTrailGeometry,palette.trail);trail.name='kael-cleave-trail';trail.visible=false;trail.scale.set(.56,1,0);
            group.add(body,crest,trail);group.userData['delivery']='tectonic-cleave';group.userData['profile']='kael.q';group.userData['collisionRadius']=entity.width;
            visual={root:group,from:nextPos.clone(),to:nextPos.clone(),poolKey,trail,travelled:0};
          }else{
            const heading=new THREE.Mesh(headingGeometry,materials[entity.team]!.projectile);heading.rotation.x=Math.PI/2;heading.position.z=1.4;
            const body=new THREE.Mesh(projectileGeometry,materials[entity.team]!.projectile);
            if(entity.basicAttack){body.scale.set(1,.65,2.7);heading.visible=false;group.userData['delivery']='basicAttack';}
            group.add(body,heading);visual={root:group,from:nextPos.clone(),to:nextPos.clone(),poolKey};
          }
          projectiles.set(entity.id,visual);root.add(group);
        }
      }else{
        if(visual.trail)visual.travelled=(visual.travelled??0)+Math.hypot(nextPos.x-visual.to.x,nextPos.z-visual.to.z);
        visual.from.copy(visual.to);
      }
      visual.to.copy(nextPos);visual.root.position.copy(nextPos);visual.root.userData['abilityId']=entity.abilityId;
      // Simulation width is its swept collision radius; the extra arrow is a heading marker only.
      visual.root.scale.setScalar(entity.width);visual.root.rotation.y=Math.atan2(entity.direction.x,entity.direction.z);
    }

    const modernZoneRune=(snapshot.contentVersion??11)>=11;
    for(let i=0;i<snapshot.zones.length;i++){
      const entity=snapshot.zones[i]!;
      seenZones.add(entity.id);
      let visual=zones.get(entity.id);
      nextPos.set(entity.position.x,.055,entity.position.z);
      const nextSpin=snapshot.tick*.032+(entity.id%5)*.4;
      if(!visual){
        const group=new THREE.Group();group.name=`zone-${entity.id}`;group.rotation.x=-Math.PI/2;
        const palette=materials[entity.team]!;
        const fillMesh=new THREE.Mesh(zoneGeometry,palette.fill);fillMesh.name='zone-fill';fillMesh.renderOrder=6;
        const outlineMesh=new THREE.Mesh(outlineGeometry,palette.outline);outlineMesh.name='zone-outline';outlineMesh.renderOrder=8;
        if(modernZoneRune){
          const backdropMesh=new THREE.Mesh(zoneBackdropGeometry,palette.backdrop);
          backdropMesh.name='zone-backdrop-rim';
          backdropMesh.renderOrder=5;
          const rune=new THREE.Mesh(zoneRuneGeometry,palette.rune);
          rune.name='zone-inner-rune';
          rune.renderOrder=7;
          rune.rotation.z=nextSpin;
          group.add(backdropMesh,fillMesh,outlineMesh,rune);
          visual={root:group,from:nextPos.clone(),to:nextPos.clone(),rune,spinFrom:nextSpin,spinTo:nextSpin};
        }else{
          group.add(fillMesh,outlineMesh);
          visual={root:group,from:nextPos.clone(),to:nextPos.clone()};
        }
        zones.set(entity.id,visual);root.add(group);
      }else if(visual.rune){
        visual.spinFrom=visual.spinTo??nextSpin;
        visual.spinTo=nextSpin;
        visual.rune.rotation.z=nextSpin;
      }
      visual.from.copy(nextPos);visual.to.copy(nextPos);visual.root.position.copy(nextPos);visual.root.scale.setScalar(entity.radius);
      visual.root.userData['abilityId']=entity.abilityId;visual.root.userData['expiresTick']=entity.expiresTick;
    }

    for(let i=0;i<snapshot.delayedAreas.length;i++){
      const entity=snapshot.delayedAreas[i]!;
      seenWarnings.add(entity.id);
      let visual=warnings.get(entity.id);
      nextPos.set(entity.position.x,.065,entity.position.z);
      const remainingTicks=Math.max(0,entity.triggerTick-snapshot.tick);
      if(!visual){
        const mesh=new THREE.Mesh(warningGeometry,materials[entity.team]!.outline);
        mesh.name=`warning-${entity.id}`;mesh.rotation.x=-Math.PI/2;
        const progress=new THREE.Mesh(warningProgressGeometry,materials[entity.team]!.progress);
        progress.name=`warning-progress-${entity.id}`;progress.rotation.x=-Math.PI/2;
        const totalTicks=Math.max(1,remainingTicks);
        const frac=THREE.MathUtils.clamp(remainingTicks/totalTicks,0,1);
        if(modernZoneRune){
          const sweepMat=materials[entity.team]!.sweep;
          const sweep=new THREE.Mesh(warningSweepGeometry,sweepMat);
          sweep.name=`warning-sweep-${entity.id}`;sweep.rotation.x=-Math.PI/2;sweep.renderOrder=5;
          sweep.onBeforeRender=()=>{
            const u=sweepMat.userData['windupProgressUniform'] as {value:number}|undefined;
            if(u)u.value=Number(sweep.userData['windupProgress']??0);
          };
          visual={root:mesh,progress,sweep,from:nextPos.clone(),to:nextPos.clone(),radius:entity.radius,totalTicks,fracFrom:frac,fracTo:frac};
          root.add(sweep,mesh,progress);
        }else{
          visual={root:mesh,progress,from:nextPos.clone(),to:nextPos.clone(),radius:entity.radius,totalTicks,fracFrom:frac,fracTo:frac};
          root.add(mesh,progress);
        }
        warnings.set(entity.id,visual);
      }else{
        const totalTicks=Math.max(visual.totalTicks??1,remainingTicks,1);
        visual.totalTicks=totalTicks;
        visual.fracFrom=visual.fracTo??1;
        visual.fracTo=THREE.MathUtils.clamp(remainingTicks/totalTicks,0,1);
        visual.radius=entity.radius;
      }
      visual.root.position.copy(nextPos);visual.root.scale.setScalar(entity.radius);
      visual.root.userData['abilityId']=entity.abilityId;visual.root.userData['triggerTick']=entity.triggerTick;
      const currentFrac=visual.fracTo??1;
      if(visual.sweep){
        const p=1-currentFrac;
        visual.sweep.position.set(entity.position.x,.062,entity.position.z);
        visual.sweep.scale.setScalar(entity.radius);
        visual.sweep.userData['windupProgress']=p;
        visual.sweep.userData['easedFillRadius']=p*p*(3-2*p);
      }
      if(visual.progress){
        visual.progress.position.set(entity.position.x,.068,entity.position.z);
        visual.progress.scale.setScalar(entity.radius*(.14+.78*currentFrac));
        visual.progress.userData['abilityId']=entity.abilityId;
        visual.progress.userData['triggerTick']=entity.triggerTick;
        visual.progress.userData['progressRatio']=currentFrac;
      }
    }

    for(const [id,visual] of warnings){
      if(!seenWarnings.has(id)){
        root.remove(visual.root);
        if(visual.progress)root.remove(visual.progress);
        if(visual.sweep)root.remove(visual.sweep);
        warnings.delete(id);
      }
    }
    for(const [id,visual] of projectiles){
      if(!seenProjectiles.has(id)){
        root.remove(visual.root);
        projectiles.delete(id);
        if(visual.poolKey){
          let bucket=projectilePool.get(visual.poolKey);
          if(!bucket){bucket=[];projectilePool.set(visual.poolKey,bucket);}
          if(bucket.length<24)bucket.push(visual);
        }
      }
    }
    for(const [id,visual] of zones)if(!seenZones.has(id)){root.remove(visual.root);zones.delete(id);}
    tick=snapshot.tick;
    skillTimeUniform.value=snapshot.tick/30;
  }

  function draw(alpha=1){
    assertOpen();if(!Number.isFinite(alpha)||alpha<0||alpha>1)throw new Error('Effects alpha must be in [0,1]');
    if(tick!==null)skillTimeUniform.value=(tick+alpha)/30;
    for(const visual of projectiles.values()){
      visual.root.position.lerpVectors(visual.from,visual.to,alpha);
      if(visual.trail){
        const lastStep=Math.hypot(visual.to.x-visual.from.x,visual.to.z-visual.from.z);
        const distance=Math.max(0,(visual.travelled??0)-lastStep*(1-alpha));
        // Length follows only positions actually observed, never a predicted
        // hit or a persistent smoke ribbon. Root scale remains the real radius.
        visual.trail.scale.z=Math.min(2.1,distance/visual.root.scale.z);visual.trail.visible=distance>.02;
      }
    }
    for(const visual of zones.values()){
      if(visual.rune){
        const s0=visual.spinFrom??0,s1=visual.spinTo??s0;
        visual.rune.rotation.z=s0+(s1-s0)*alpha;
      }
    }
    for(const visual of warnings.values()){
      if(visual.progress&&visual.radius!==undefined){
        const f0=visual.fracFrom??1,f1=visual.fracTo??1;
        const frac=f0+(f1-f0)*alpha;
        visual.progress.scale.setScalar(visual.radius*(.14+.78*frac));
        visual.progress.userData['progressRatio']=frac;
        if(visual.sweep){
          const p=1-frac;
          visual.sweep.userData['windupProgress']=p;
          visual.sweep.userData['easedFillRadius']=p*p*(3-2*p);
        }
      }
    }
  }

  return {
    root,sync,draw,reset,
    inspect(){
      return root.children.map(object=>{
        let meshes=0;object.traverse(node=>{if((node as THREE.Mesh).isMesh)meshes++;});
        return {name:object.name,visible:root.parent===scene&&root.visible&&object.visible,meshes,position:{x:object.position.x,y:object.position.y,z:object.position.z}};
      });
    },
    dispose(){
      if(disposed)return;
      reset();scene.remove(root);
      projectileGeometry.dispose();headingGeometry.dispose();
      warningGeometry.dispose();warningProgressGeometry.dispose();warningSweepGeometry.dispose();
      zoneGeometry.dispose();zoneBackdropGeometry.dispose();outlineGeometry.dispose();zoneRuneGeometry.dispose();
      lancetBodyGeometry.dispose();lancetTrailGeometry.dispose();lancetBodyMask.dispose();lancetTrailMask.dispose();
      morrowBodyGeometry.dispose();morrowCrownGeometry.dispose();
      solenBodyGeometry.dispose();solenHaloGeometry.dispose();
      kaelBodyGeometry.dispose();kaelCrestGeometry.dispose();
      for(const team of lancetMaterials)for(const material of Object.values(team))material.dispose();
      for(const team of morrowMaterials)for(const material of Object.values(team))material.dispose();
      for(const team of solenMaterials)for(const material of Object.values(team))material.dispose();
      for(const team of kaelMaterials)for(const material of Object.values(team))material.dispose();
      for(const team of materials)for(const material of Object.values(team))material.dispose();
      disposed=true;
    },
  };
}
