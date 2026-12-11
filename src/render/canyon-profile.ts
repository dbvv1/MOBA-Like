import {groundHeightAt} from './quiet-family.js';
import layout from '../../asset-pipeline/terrain-composition/source/layout.json';

/** Visual-only forest-lane canyon cross-section in |z|. The simulation never
 * reads it: the 9 m walkable strip, the nav mesh and every unit stay on y=0. */
export const CANYON_APRON_END=9.15;
export const CANYON_CANAL_FLOOR=-1.18;
export const CANYON_BANK_START=11.42;
export const CANYON_RIDGE_START=14.5;
/** Breakpoints as [|z|, y]. Everything past CANYON_RIDGE_START also sways. */
export const CANYON_PROFILE:ReadonlyArray<readonly [number,number]>=[
  [CANYON_APRON_END,0],
  [9.38,.24],
  [9.62,CANYON_CANAL_FLOOR],
  [11.02,CANYON_CANAL_FLOOR],
  [CANYON_BANK_START,.32],
  [CANYON_RIDGE_START,.62],
  [21,1.62],
  [32,2.74],
  [layout.world.halfDepth,3.58],
];
/** Deterministic low-frequency relief for the outer ridges. */
export function canyonRidgeSway(x:number){return .18*Math.sin(x*.08);}
function profileY(x:number,index:number){
  const [z,y]=CANYON_PROFILE[index]!;
  return z>=CANYON_RIDGE_START?y+canyonRidgeSway(x):y;
}
/** Height of the carved canyon at a given distance from the lane axis. */
export function canyonHeightAbs(x:number,absZ:number){
  if(absZ<=CANYON_APRON_END)return 0;
  const last=CANYON_PROFILE.length-1;
  if(absZ>=CANYON_PROFILE[last]![0])return profileY(x,last);
  for(let i=1;i<=last;i++){
    const z1=CANYON_PROFILE[i]![0];
    if(absZ>z1)continue;
    const z0=CANYON_PROFILE[i-1]![0],t=(absZ-z0)/(z1-z0),y0=profileY(x,i-1);
    return y0+(profileY(x,i)-y0)*t;
  }
  return 0;
}
/** Terraced outer bank height; the inner strip keeps the reviewed shoulder surface. */
export function canyonTerrainHeightAt(x:number,z:number){
  const absZ=Math.abs(z);
  return absZ<CANYON_BANK_START?groundHeightAt(x,z):canyonHeightAbs(x,absZ);
}

/** Apothem of the octagonal foundation moat that encircles a clearing's monument. */
export const moatRadius=(kind:string)=>kind==='base'?4.85:kind==='barracks'?4.15:3.55;
