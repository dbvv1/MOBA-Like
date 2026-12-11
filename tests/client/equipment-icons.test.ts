// @vitest-environment jsdom
import {readFileSync} from 'node:fs';
import {describe,expect,it} from 'vitest';
import {getContent} from '../../src/content/catalog.js';
import {Simulation} from '../../src/sim/simulation.js';
import {equipmentIconUrl,paintedEquipmentIconUrl} from '../../src/ui/equipment-icons.js';
import {createHud} from '../../src/ui/hud.js';

const stubNav={closestPoint:(p:{x:number;z:number})=>({...p}),findPath:(a:{x:number;z:number},b:{x:number;z:number})=>({success:true,points:[a,b],reason:null}),destroy(){}};

describe('authored equipment icon assets and HUD shop consumer',()=>{
  it('verifies 64x64 text-free vector geometry across source, dark, and bright variants',()=>{
    const recipe=JSON.parse(readFileSync('asset-pipeline/equipment-icons/recipe.json','utf8'));
    expect(recipe.variants.dark.stroke_width).toBe(4.5);
    expect(recipe.variants.bright.stroke_width).toBe(4.5);
    for(const [itemId,slug] of [['sunsteel_blade','sunsteel-blade'],['warden_plate','warden-plate'],['wayfarer_boots','wayfarer-boots']] as const){
      const src=readFileSync(`asset-pipeline/equipment-icons/source/${slug}.svg`,'utf8');
      expect(src).toContain('viewBox="0 0 64 64"');
      expect(src).toContain('stroke-width="4"');
      expect(src).not.toContain('<text');
      const srcPaths=[...src.matchAll(/d="([^"]+)"/g)].map(m=>m[1]);
      expect(srcPaths.length).toBeGreaterThan(0);
      for(const theme of ['dark','bright'] as const){
        const url=equipmentIconUrl(itemId,theme);
        expect(url).toMatch(/(\.svg$|^data:image\/svg\+xml)/);
        const exported=readFileSync(`asset-pipeline/equipment-icons/exported/${theme}/${slug}.svg`,'utf8');
        expect(exported).toContain('viewBox="0 0 64 64"');
        expect(exported).toContain('stroke-width="4.5"');
        expect([...exported.matchAll(/d="([^"]+)"/g)].map(m=>m[1])).toEqual(srcPaths);
      }
    }
    expect(equipmentIconUrl('unknown_item')).toBeNull();
    expect(equipmentIconUrl('__proto__')).toBeNull();
  });

  it('renders equipment icons inside HUD shop buttons while preserving item label and purchase state',()=>{
    const root=document.createElement('div');
    const catalog=getContent(11);
    const sim=new Simulation({seed:1,contentVersion:11,navigation:stubNav});
    const hud=createHud(root,catalog,()=>{},()=>{},()=>{});
    try{
      const player=sim.getHero(0,0)!;
      player.gold=900;
      hud.update(sim.snapshot(),player.id);
      const buttons=[...root.querySelectorAll<HTMLButtonElement>('[data-shop] button')];
      expect(buttons).toHaveLength(3);
      for(const btn of buttons){
        expect(btn.querySelector('img')?.getAttribute('src')).toMatch(/(\.webp$|\.svg$|^data:image\/svg\+xml)/);
        expect(btn.textContent).toMatch(/· \d+g$/);
        expect(btn.disabled).toBe(false);
      }
      for(const itemId of ['sunsteel_blade','warden_plate','wayfarer_boots'] as const){
        expect(paintedEquipmentIconUrl(itemId)).toMatch(/\.webp$/);
      }
      expect(paintedEquipmentIconUrl('unknown_item')).toBeNull();
    }finally{
      hud.dispose();
    }
  });
});
