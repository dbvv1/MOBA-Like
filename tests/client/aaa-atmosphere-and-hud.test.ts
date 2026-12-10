import {readFileSync} from 'node:fs';
import {resolve} from 'node:path';
import * as THREE from 'three';
import {describe,expect,it} from 'vitest';
import {applyArcaneTerrainSplat,applyHeroRimLight,buildToroidalPbrBuffers} from '../../src/render/aaa-atmosphere.js';
import {createTowerRuins} from '../../src/render/ruin-towers.js';

describe('Wave 16 AAA atmosphere & Arcane HUD contract',()=>{
  it('generates neutral OpenGL +Y normals and calibrated roughness for flat albedo',()=>{
    const w=8,h=8;
    const rgba=new Uint8Array(w*h*4);
    for(let i=0;i<w*h;i++){
      rgba[i*4]=128;rgba[i*4+1]=128;rgba[i*4+2]=128;rgba[i*4+3]=255;
    }
    const {normalBytes,roughnessBytes}=buildToroidalPbrBuffers(rgba,w,h,{normalStrength:1.5,minRough:0.76,maxRough:0.95});
    for(let i=0;i<w*h;i++){
      expect(normalBytes[i*4]).toBe(128);
      expect(normalBytes[i*4+1]).toBe(128);
      expect(normalBytes[i*4+2]).toBe(255);
      expect(normalBytes[i*4+3]).toBe(255);
      const r=roughnessBytes[i*4]!/255;
      expect(r).toBeGreaterThanOrEqual(0.75);
      expect(r).toBeLessThanOrEqual(0.96);
    }
  });

  it('produces seamless toroidal OpenGL +Y gradients without edge seams',()=>{
    const w=16,h=16;
    const rgba=new Uint8Array(w*h*4);
    for(let y=0;y<h;y++){
      for(let x=0;x<w;x++){
        const v=Math.round((0.5+0.5*Math.sin((2*Math.PI*x)/w))*255);
        const o=(y*w+x)*4;
        rgba[o]=v;rgba[o+1]=v;rgba[o+2]=v;rgba[o+3]=255;
      }
    }
    const {normalBytes}=buildToroidalPbrBuffers(rgba,w,h,{normalStrength:1.6});
    // Row 0 and Row h-1 are identical along Y for a pure X wave
    expect(normalBytes[0]).toBe(normalBytes[(h-1)*w*4]);
    // Peak slope at x=0 tilts negative X (nx < 128), trough slope at x=w/2 tilts positive X (nx > 128)
    expect(normalBytes[0]!).toBeLessThan(120);
    expect(normalBytes[(w/2)*4]!).toBeGreaterThan(135);
    expect(normalBytes[2]!).toBeGreaterThan(128);
  });

  it('patches hero MeshStandardMaterial with Fresnel Rim Light and unique cache key idempotently',()=>{
    const group=new THREE.Group();
    const mat=new THREE.MeshStandardMaterial({color:0x4488aa});
    const mesh=new THREE.Mesh(new THREE.BoxGeometry(1,1,1),mat);
    group.add(mesh);
    applyHeroRimLight(group,0x7ceeff,0.34);
    const key1=mat.customProgramCacheKey();
    expect(key1).toContain('hero-rim');
    const shader={uniforms:{} as Record<string,unknown>,fragmentShader:'#include <common>\n#include <dithering_fragment>\n'};
    mat.onBeforeCompile(shader as unknown as THREE.WebGLProgramParametersWithUniforms,{} as THREE.WebGLRenderer);
    expect(shader.fragmentShader).toContain('heroRimFresnel');
    expect(shader.uniforms['uHeroRimStrength']).toEqual({value:0.34});
    // Second call must be idempotent
    applyHeroRimLight(group,0x7ceeff,0.34);
    expect(mat.customProgramCacheKey()).toBe(key1);
    mesh.geometry.dispose();
    mat.dispose();
  });

  it.each(['index.html','candidate.html'])('%s keeps all native <select> controls inside closed #match-setup-drawer',file=>{
    const html=readFileSync(resolve(process.cwd(),file),'utf8');
    const drawerMatch=html.match(/<details\b[^>]*id="match-setup-drawer"[^>]*>([\s\S]*?)<\/details>/);
    expect(drawerMatch).not.toBeNull();
    // Drawer must be closed by default (no open attribute on <details>)
    const openTag=html.match(/<details\b[^>]*id="match-setup-drawer"[^>]*>/)?.[0]??'';
    expect(/\bopen\b/.test(openTag)).toBe(false);
    const drawerInner=drawerMatch![1]!;
    expect(drawerInner).toContain('id="hero-select"');
    expect(drawerInner).toContain('id="opponent-select"');
    expect(drawerInner).toContain('id="mode-select"');
    expect(drawerInner).toContain('id="hero-choice-details"');
    // Outside the drawer there must be ZERO <select> tags
    const outsideDrawer=html.replace(drawerMatch![0],'');
    expect(outsideDrawer).not.toMatch(/<select\b/i);
    expect(html).toContain('.match-setup-drawer:not([open]) .match-setup-body{display:none}');
  });

  it('patches terrain materials with world-space Arcane splat shader idempotently',()=>{
    const roadMat=new THREE.MeshStandardMaterial({color:0xffffff});
    expect(applyArcaneTerrainSplat(roadMat,'road')).toBe(true);
    expect(applyArcaneTerrainSplat(roadMat,'road')).toBe(false);
    expect(roadMat.customProgramCacheKey()).toContain('arcane-splat-road');
    const shader={
      vertexShader:'#include <common>\n#include <worldpos_vertex>\n',
      fragmentShader:'#include <common>\n#include <map_fragment>\n',
    };
    roadMat.onBeforeCompile(shader as unknown as THREE.WebGLProgramParametersWithUniforms,{} as THREE.WebGLRenderer);
    expect(shader.vertexShader).toContain('vArcaneWorldPos');
    expect(shader.fragmentShader).toContain('coolMossEdge');
    roadMat.dispose();
  });

  it('attaches orbiting Arcane rune halo ring onto tower ruin crystals on selective bloom layer',()=>{
    const ruins=createTowerRuins('forest-light-v1');
    const host=new THREE.Group();
    const attached=ruins.attach(host,0);
    const halo=attached.getObjectByName('tower-arcane-halo') as THREE.Mesh|undefined;
    expect(halo).toBeDefined();
    expect(halo!.position.y).toBeCloseTo(6.72,2);
    ruins.dispose();
  });
});
