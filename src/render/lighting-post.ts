import * as THREE from 'three';
import {EffectComposer} from 'three/addons/postprocessing/EffectComposer.js';
import {RenderPass} from 'three/addons/postprocessing/RenderPass.js';
import {SSAOPass} from 'three/addons/postprocessing/SSAOPass.js';
import {ShaderPass} from 'three/addons/postprocessing/ShaderPass.js';
import {OutputPass} from 'three/addons/postprocessing/OutputPass.js';
import {renderRole} from './lighting-style.js';
import {createSelectiveBloom} from './selective-bloom.js';

/** Fixed sampling, independent of the simulation/random stream and wall clock. */
export function aoKernel(count=16){
  return Array.from({length:count},(_,i)=>{
    const z=(i+.5)/count,angle=i*2.399963229728653;
    return new THREE.Vector3(Math.cos(angle)*Math.sqrt(1-z*z),Math.sin(angle)*Math.sqrt(1-z*z),z).multiplyScalar(.1+.9*((i+1)/count)**2);
  });
}

/** Only world meshes occlude. UI, targeting and effects never enter the normal buffer. */
function transparent(object:THREE.Object3D){
  const value=(object as THREE.Mesh).material;if(!value)return false;
  return (Array.isArray(value)?value:[value]).some(material=>material.transparent);
}
function hasAncestorFlag(object:THREE.Object3D,flag:string):boolean{
  for(let cur:THREE.Object3D|null=object;cur;cur=cur.parent){
    if(cur.userData?.[flag])return true;
  }
  return false;
}
class WorldAO extends SSAOPass {
  private hidden:THREE.Object3D[]=[];
  /** Forest lane: translucent canopy cards and beams stay out of the normal buffer. */
  skipTransparent=false;
  _overrideVisibility(){
    this.scene.traverse(o=>{if(o.visible&&((o as THREE.Mesh).isMesh||(o as THREE.Line).isLine||(o as THREE.Points).isPoints||(o as THREE.Sprite).isSprite)&&(!(o as THREE.Mesh).isMesh||renderRole(o)!=='world'||hasAncestorFlag(o,'skipWorldAo')||(this.skipTransparent&&transparent(o)))){o.visible=false;this.hidden.push(o);}});
  }
  _restoreVisibility(){for(const o of this.hidden)o.visible=true;this.hidden.length=0;}
}

/** `bloom` adds the forest-lane crystal bloom (scene=forest-lane-v1); off keeps the reviewed pass chain. */
export function createLightingPost(renderer:THREE.WebGLRenderer,scene:THREE.Scene,camera:THREE.PerspectiveCamera,{bloom:withBloom=false}:{bloom?:boolean}={}){
  const target=new THREE.WebGLRenderTarget(1,1,{type:THREE.HalfFloatType,samples:4});
  const composer=new EffectComposer(renderer,target),beauty=new RenderPass(scene,camera);
  const ao=new WorldAO(scene,camera,1,1,16);ao.skipTransparent=withBloom;
  // Replace Three's random constructor samples before the first submitted frame.
  ao.kernel.splice(0,ao.kernel.length,...aoKernel());
  ao.noiseTexture.dispose();
  ao.noiseTexture=new THREE.DataTexture(new Float32Array([.13,-.71,.39,-.23,.89,.47,-.53,.07,-.37,.67,-.97,.31,.59,-.11,.79,-.43]),4,4,THREE.RedFormat,THREE.FloatType);
  ao.noiseTexture.wrapS=ao.noiseTexture.wrapT=THREE.RepeatWrapping;ao.noiseTexture.needsUpdate=true;
  ao.ssaoMaterial.uniforms['tNoise']!.value=ao.noiseTexture;
  ao.kernelRadius=1.4;ao.minDistance=.001;ao.maxDistance=.015;
  const gradeTexel=new THREE.Vector2(1/1280,1/900);
  const grade=new ShaderPass({
    uniforms:{tDiffuse:{value:null},uTexel:{value:gradeTexel}},
    vertexShader:'varying vec2 vUv; void main(){vUv=uv;gl_Position=projectionMatrix*modelViewMatrix*vec4(position,1.0);}',
    fragmentShader:`uniform sampler2D tDiffuse; uniform vec2 uTexel; varying vec2 vUv;
      vec3 hdrPeak(vec2 uvOff){
        vec3 s=texture2D(tDiffuse,vUv+uvOff).rgb;
        float ls=dot(s,vec3(.2126,.7152,.0722));
        return s*smoothstep(1.05,2.25,ls);
      }
      void main(){vec4 source=texture2D(tDiffuse,vUv);vec3 c=source.rgb;
        float l=dot(c,vec3(.2126,.7152,.0722));
        vec3 balance=mix(vec3(.76,.88,1.18),vec3(1.28,1.05,.84),smoothstep(.05,.48,l));
        vec3 twilightLift=vec3(0.0022,0.0052,0.0115)*(1.0-smoothstep(0.0,0.07,l));
        vec2 hStep=uTexel*2.25;
        vec3 hiHalo=(hdrPeak(vec2(hStep.x,hStep.y))+hdrPeak(vec2(-hStep.x,hStep.y))+hdrPeak(vec2(hStep.x,-hStep.y))+hdrPeak(vec2(-hStep.x,-hStep.y)))*0.115;
        gl_FragColor=vec4(max(c*balance+twilightLift+hiHalo,vec3(0.0)),source.a);}`
  });
  const bloom=withBloom?createSelectiveBloom(renderer,scene,camera,.34):null;
  const bloomCombine=new ShaderPass({
    uniforms:{tDiffuse:{value:null},tBloom:{value:null},strength:{value:1}},
    vertexShader:'varying vec2 vUv;void main(){vUv=uv;gl_Position=projectionMatrix*modelViewMatrix*vec4(position,1.0);}',
    fragmentShader:`uniform sampler2D tDiffuse;uniform sampler2D tBloom;uniform float strength;varying vec2 vUv;
      void main(){vec4 source=texture2D(tDiffuse,vUv);vec3 glow=texture2D(tBloom,vUv).rgb;gl_FragColor=vec4(source.rgb+glow*strength,source.a);}`
  });
  const output=new OutputPass();
  const passes=withBloom?[beauty,ao,grade,bloomCombine,output]:[beauty,ao,grade,output];
  for(const pass of passes)composer.addPass(pass);
  let lastWorldCalls=0,lastWorldTriangles=0,lastCueCalls=0,lastCueTriangles=0;
  const origBeautyRender=beauty.render.bind(beauty);
  beauty.render=(...args)=>{
    origBeautyRender(...args);
    lastWorldCalls=renderer.info.render.calls;
    lastWorldTriangles=renderer.info.render.triangles;
  };
  let disposed=false;
  function renderLayers(){
    const objects:Array<{object:THREE.Object3D;visible:boolean;world:boolean;skipDepth:boolean}>=[];
    const writes=new Map<THREE.Material,boolean>();
    scene.traverse(object=>{if((object as THREE.Mesh).isMesh||(object as THREE.Line).isLine||(object as THREE.Points).isPoints||(object as THREE.Sprite).isSprite)objects.push({object,visible:object.visible,world:renderRole(object)==='world',skipDepth:hasAncestorFlag(object,'skipCueDepthPrepass')});});
    const background=scene.background,autoClear=renderer.autoClear,shadowUpdate=renderer.shadowMap.autoUpdate;
    try{
      for(const row of objects)row.object.visible=row.visible&&row.world;
      composer.render(0);
      // Rebuild world depth on the default framebuffer with the actual source
      // shaders (alpha tests/skinning included), without touching its graded color.
      // Distant out-of-lane forest foliage (skipDepth) never occludes lane cues.
      scene.background=null;renderer.autoClear=false;renderer.shadowMap.autoUpdate=false;
      renderer.setRenderTarget(null);renderer.clearDepth();
      for(const row of objects){
        if(row.world&&!row.skipDepth){
          row.object.visible=row.visible;
          const material=(row.object as THREE.Mesh).material;
          for(const m of Array.isArray(material)?material:[material])if(m&&!writes.has(m)){writes.set(m,m.colorWrite);m.colorWrite=false;}
        }else{
          row.object.visible=false;
        }
      }
      renderer.render(scene,camera);
      for(const [material,colorWrite] of writes)material.colorWrite=colorWrite;
      // Render cues in their original shader/toneMapped/depth semantics. Neither
      // the world AO nor the world color grade is multiplied into their pixels.
      for(const row of objects)row.object.visible=row.visible&&!row.world;
      renderer.render(scene,camera);
      lastCueCalls=renderer.info.render.calls;
      lastCueTriangles=renderer.info.render.triangles;
    }finally{
      for(const [material,colorWrite] of writes)material.colorWrite=colorWrite;
      for(const row of objects)row.object.visible=row.visible;
      scene.background=background;renderer.autoClear=autoClear;renderer.shadowMap.autoUpdate=shadowUpdate;
    }
  }
  return {
    resize(width:number,height:number,pixelRatio:number){composer.setPixelRatio(pixelRatio);composer.setSize(width,height);gradeTexel.set(1/Math.max(1,width*pixelRatio),1/Math.max(1,height*pixelRatio));bloom?.setSize(Math.max(1,Math.floor(width*pixelRatio*.5)),Math.max(1,Math.floor(height*pixelRatio*.5)));},
    render(){
      ao.ssaoMaterial.uniforms['cameraProjectionMatrix']!.value.copy(camera.projectionMatrix);
      ao.ssaoMaterial.uniforms['cameraInverseProjectionMatrix']!.value.copy(camera.projectionMatrixInverse);
      if(bloom){bloom.render();bloomCombine.uniforms['tBloom']!.value=bloom.texture();}
      renderLayers();
    },
    stats(){return {calls:lastWorldCalls+lastCueCalls,triangles:lastWorldTriangles+lastCueTriangles};},
    dispose(){if(disposed)return;disposed=true;ao.ssaoMaterial.dispose();ao.noiseTexture.dispose();bloom?.dispose();for(const pass of [beauty,ao,grade,bloomCombine,output])pass.dispose();composer.dispose();}
  };
}
