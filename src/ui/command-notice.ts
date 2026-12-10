import type {HeroSnapshot} from '../sim/types.js';

const HUMAN_REJECTION_LABELS:Record<string,string>={
  alreadyCasting:'ability cast in progress',
  notEnoughGold:'not enough gold',
  alreadyOwned:'item already equipped',
  unknownItem:'unknown equipment',
  outOfRange:'target out of range',
  targetDead:'target already fallen',
  targetInvulnerable:'structure is protected',
  invalidTarget:'invalid target',
  targetRequired:'enemy target required',
  directionRequired:'aim direction required',
  pointRequired:'target point required',
  invalidPoint:'unwalkable target point',
  matchEnded:'match ended',
};

export function formatRejectionReason(value:string):string{
  const mapped=HUMAN_REJECTION_LABELS[value];
  if(mapped)return mapped;
  return value.replace(/([a-z0-9])([A-Z])/g,'$1 $2').toLowerCase();
}

/** Actual rejected input feedback; aiming instructions remain until the next input. */
export function createCommandNotice(){
  let text='',reason:string|null=null,expiresAt=0;
  return {
    say(value:string,onlyIfCurrent?:string):boolean{
      if(onlyIfCurrent!==undefined&&text!==onlyIfCurrent)return false;
      text=value;reason=null;
      return true;
    },
    reject(value:string,time:number){
      reason=value;
      expiresAt=time+2;
      text=`Command rejected: ${formatRejectionReason(value)}`;
    },
    read(hero:HeroSnapshot,time:number){
      if(reason==='stunned'&&!hero.stunned||reason&&time>=expiresAt){reason=null;text='';}
      return text;
    },
    current(){return text;},
  };
}
