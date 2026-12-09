import {describe,expect,it} from 'vitest';
import {fileURLToPath} from 'node:url';
import {cpSync,mkdtempSync,mkdirSync,appendFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {LocalMatch,decodeMatchSave,restoreMatch,type MatchSave} from '../../src/save/match.js';
import {COMPATIBLE_SOURCE_REVISIONS,resolveSaveCompatibility,saveCompatibility,saveSourceFingerprint} from '../../tools/save-compatibility.js';
import {testNavigation} from '../helpers.js';
import oldV1 from './fixtures/v1-match.json';
import oldV2 from './fixtures/pre-envelope-v2-match.json';
import proof from './fixtures/pre-envelope-provenance.json';

function replayPreTacticalV11Save(decoded:MatchSave,navigation:Awaited<ReturnType<typeof testNavigation>>):LocalMatch{
  const match=new LocalMatch(decoded.recipe,navigation,proof.compatibilityId);
  (match.simulation.catalog.rules as {tacticalUtilityAi?:boolean}).tacticalUtilityAi=false;
  let index=0;
  while(match.simulation.state.tick<decoded.tick){
    const next=decoded.inputs[index];
    const commands=next?.tick===match.simulation.state.tick+1?next.commands:[];
    if(commands.length)index++;
    match.step(commands);
  }
  return match;
}

// v2 bytes and continuation hashes were produced by unmodified main 261034a,
// not by later content or tactical AI expansions. v1 is the pre-existing fixture.
describe('pre-envelope save bytes survive the playable input seam',()=>{
  it('retains the old ID only for reviewed exact sources and rotates on v11+ hero/tactical AI or dependency edits',()=>{
    for(const reviewed of Object.keys(COMPATIBLE_SOURCE_REVISIONS)){
      expect(resolveSaveCompatibility(reviewed)).toBe(proof.compatibilityId);
    }
    const root=fileURLToPath(new URL('../..',import.meta.url));
    const copy=mkdtempSync(join(tmpdir(),'moba-envelope-compat-'));
    try{
      mkdirSync(join(copy,'src'),{recursive:true});
      cpSync(join(root,'src/sim'),join(copy,'src/sim'),{recursive:true});
      cpSync(join(root,'src/content'),join(copy,'src/content'),{recursive:true});
      cpSync(join(root,'package-lock.json'),join(copy,'package-lock.json'));
      const baseFingerprint=saveSourceFingerprint(copy);
      expect(saveCompatibility(copy)).toBe(baseFingerprint);
      expect(saveCompatibility(copy)).not.toBe(proof.compatibilityId);
      for(const file of ['src/sim/simulation.ts','src/sim/ai.ts','src/sim/nav/lane.navmesh','src/content/catalog.ts','package-lock.json']){
        appendFileSync(join(copy,file),'\nchanged');
        expect(saveCompatibility(copy)).not.toBe(proof.compatibilityId);
        expect(saveCompatibility(copy)).not.toBe(baseFingerprint);
        expect(saveCompatibility(copy)).toBe(saveSourceFingerprint(copy));
        cpSync(join(root,file),join(copy,file));
      }
    }finally{rmSync(copy,{recursive:true,force:true});}
  });
  it('rejects old v11 save under the new tactical build ID while reproducing exact checkpoint and later state with pre-tactical AI gate',async()=>{
    const currentId=saveCompatibility(fileURLToPath(new URL('../..',import.meta.url)));
    expect(currentId).not.toBe(proof.compatibilityId);
    expect(oldV2.compatibilityId).toBe(proof.compatibilityId);
    const originalBytes=JSON.stringify(oldV2);
    expect(()=>decodeMatchSave(originalBytes,currentId)).toThrow(/another rules version/);
    const decoded=decodeMatchSave(originalBytes,proof.compatibilityId);
    const restored=replayPreTacticalV11Save(decoded,await testNavigation());
    expect(restored.simulation.state.tick).toBe(proof.checkpointTick);
    expect(restored.simulation.finalHash()).toBe(proof.checkpointHash);
    expect(restored.checkpoint({cameraLocked:false}).view.cameraLocked).toBe(false);
    while(restored.simulation.state.tick<proof.continuedTick)restored.step();
    expect(restored.simulation.finalHash()).toBe(proof.continuedHash);
    expect(JSON.stringify(oldV2)).toBe(originalBytes);
    expect(()=>decodeMatchSave(originalBytes,'unreviewed-rule-change')).toThrow(/another rules version/);
  });
  it('accepts historical format-1 schema under its build ID and reproduces pre-tactical v11 hashes',async()=>{
    const {view:_view,...checkpoint}=oldV2;
    const projectedV1={...checkpoint,formatVersion:1};
    const decoded=decodeMatchSave(JSON.stringify(projectedV1),proof.compatibilityId);
    expect(decoded.view.cameraLocked).toBe(true);
    const restored=replayPreTacticalV11Save(decoded,await testNavigation());
    expect(restored.simulation.finalHash()).toBe(proof.checkpointHash);
    while(restored.simulation.state.tick<proof.continuedTick)restored.step();
    expect(restored.simulation.finalHash()).toBe(proof.continuedHash);
  });
  it('still restores the pre-existing v1 fixture under its historical build ID',async()=>{
    const restored=await restoreMatch(decodeMatchSave(JSON.stringify(oldV1),oldV1.compatibilityId),await testNavigation(),oldV1.compatibilityId);
    expect(restored.simulation.state.tick).toBe(oldV1.tick);
  });
});
