import * as THREE from 'three';
import type {Snapshot} from '../sim/types.js';

function createSlowRingGeometry():THREE.BufferGeometry{
  const vertices:number[]=[];
  const segments=24;
  for(let i=0;i<segments;i++){
    const a=(i/segments)*Math.PI*2;
    const b=((i+.72)/segments)*Math.PI*2;
    const ca=Math.cos(a),sa=Math.sin(a),cb=Math.cos(b),sb=Math.sin(b);
    // Outer frost tether band (.88..1.04) on ground XZ plane
    vertices.push(
      ca*.88,0,sa*.88,  ca*1.04,0,sa*1.04,  cb*1.04,0,sb*1.04,
      ca*.88,0,sa*.88,  cb*1.04,0,sb*1.04,  cb*.88,0,sb*.88,
    );
    if(i%2===0){
      // Inner subtle ripple accent (.68..0.73)
      vertices.push(
        ca*.68,0,sa*.68,  ca*.73,0,sa*.73,  cb*.73,0,sb*.73,
        ca*.68,0,sa*.68,  cb*.73,0,sb*.73,  cb*.68,0,sb*.68,
      );
    }
  }
  const geometry=new THREE.BufferGeometry();
  geometry.setAttribute('position',new THREE.Float32BufferAttribute(vertices,3));
  return geometry;
}

/** Current observed control state, not an inferred effect timer or hit event. */
export function createControlMarkers(scene:THREE.Scene,texture:THREE.Texture){
  const material=new THREE.SpriteMaterial({map:texture,depthTest:false,depthWrite:false});
  const slowGeometry=createSlowRingGeometry();
  const slowMaterial=new THREE.MeshBasicMaterial({
    color:0x7ec8e3,
    transparent:true,
    opacity:.44,
    side:THREE.DoubleSide,
    depthWrite:false,
  });
  const markers=new Map<number,{sprite:THREE.Sprite;anchor:THREE.Object3D}>();
  const slowRings=new Map<number,{mesh:THREE.Mesh;anchor:THREE.Object3D}>();
  const seenStunned=new Set<number>();
  const seenSlowed=new Set<number>();

  function sync(snapshot:Snapshot,actors:THREE.Object3D){
    seenStunned.clear();
    seenSlowed.clear();
    const running=snapshot.status==='running';
    for(let i=0;i<snapshot.heroes.length;i++){
      const hero=snapshot.heroes[i]!;
      if(!hero.alive||!running)continue;
      const anchor=actors.getObjectByName(`hero-${hero.id}`);
      if(!anchor)continue;
      if(hero.stunned){
        seenStunned.add(hero.id);
        let marker=markers.get(hero.id);
        if(!marker){
          const sprite=new THREE.Sprite(material);
          sprite.name=`control-locked-${hero.id}`;
          sprite.scale.set(.8,.8,1);
          sprite.renderOrder=35;
          scene.add(sprite);
          marker={sprite,anchor};
          markers.set(hero.id,marker);
        }
        marker.anchor=anchor;
      }
      const slowAmount=typeof hero.slowed==='number'?hero.slowed:(hero.slowed?0.25:0);
      if(slowAmount>0){
        seenSlowed.add(hero.id);
        let ring=slowRings.get(hero.id);
        if(!ring){
          const mesh=new THREE.Mesh(slowGeometry,slowMaterial);
          mesh.name=`control-slowed-${hero.id}`;
          mesh.renderOrder=4;
          scene.add(mesh);
          ring={mesh,anchor};
          slowRings.set(hero.id,ring);
        }
        ring.anchor=anchor;
        const radiusScale=1+Math.min(.22,slowAmount*.35);
        ring.mesh.scale.set(radiusScale,1,radiusScale);
      }
    }
    for(const [id,marker] of markers){
      if(!seenStunned.has(id)){
        scene.remove(marker.sprite);
        markers.delete(id);
      }
    }
    for(const [id,ring] of slowRings){
      if(!seenSlowed.has(id)){
        scene.remove(ring.mesh);
        slowRings.delete(id);
      }
    }
  }

  return {
    sync,
    draw(){
      for(const marker of markers.values()){
        marker.anchor.getWorldPosition(marker.sprite.position);
        marker.sprite.position.y+=3.25;
      }
      for(const ring of slowRings.values()){
        ring.anchor.getWorldPosition(ring.mesh.position);
        ring.mesh.position.y+=.05;
      }
    },
    dispose(){
      for(const marker of markers.values())scene.remove(marker.sprite);
      for(const ring of slowRings.values())scene.remove(ring.mesh);
      markers.clear();
      slowRings.clear();
      seenStunned.clear();
      seenSlowed.clear();
      material.dispose();
      slowGeometry.dispose();
      slowMaterial.dispose();
    },
  };
}
