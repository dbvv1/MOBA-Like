import type {AbilitySlot,ContentCatalog} from '../content/types.js';
import type {HeroSnapshot,SimCommand,Snapshot} from '../sim/types.js';
import type {GameWorld} from '../render/world.js';
import {commandForCast,commandForRightClick,isInputElement,validPoint,type Aim} from './commands.js';
import {stableStringify} from '../sim/hash.js';
import {actionForKey,DEFAULT_BINDINGS,type KeyboardBindings} from './bindings.js';

export type BufferDiscardReason='stunned'|'stop'|'rejected';
export interface CommandBufferDiscardedEvent {
  readonly type:'commandBufferDiscarded';
  readonly command:SimCommand;
  readonly reason:BufferDiscardReason;
  readonly tick?:number;
  readonly ordinal?:number;
}

type Mode={kind:'cast';slot:AbilitySlot}|{kind:'attackMove'}|null;
export type SkillBlockedFeedbackReason='cooldown'|'mana';

export function createControls(
  world:Pick<GameWorld,'canvas'|'setTargeting'|'aim'|'setPointer'|'leavePointer'>,
  catalog:ContentCatalog,
  current:()=>{snapshot:Snapshot;hero:HeroSnapshot},
  enqueue:(command:SimCommand)=>unknown,
  say:(text:string,onlyIfCurrent?:string)=>void,
  focusCamera:()=>void,
  bindings?:Pick<KeyboardBindings,'resolve'|'label'|'cancelCapture'>,
  focusHold?:(held:boolean)=>void,
  combatTrialOrBlocked:boolean|((reason:SkillBlockedFeedbackReason,slot:AbilitySlot)=>void)=true,
  onSkillBlockedArg?:(reason:SkillBlockedFeedbackReason,slot:AbilitySlot)=>void,
){
  const combatTrial=typeof combatTrialOrBlocked==='boolean'?combatTrialOrBlocked:true;
  const onSkillBlocked=typeof combatTrialOrBlocked==='function'?combatTrialOrBlocked:onSkillBlockedArg;
  const abort=new AbortController();const options={signal:abort.signal};let mode:Mode=null;let enabled=true;let lastPointer:{button:number;aim:Aim;command:SimCommand|null}|null=null;
  let heldFocus:{code:string;key:string}|null=null;
  let aimMessage:string|null=null,receiptCommand:SimCommand|null=null,bufferedCommand:SimCommand|null=null;
  let aimBlockedState:{slot:AbilitySlot;reason:SkillBlockedFeedbackReason}|null=null;
  let selfBlockedState:{slot:AbilitySlot;reason:SkillBlockedFeedbackReason;message:string}|null=null;
  let wasCastingBeforeStep=false,wasAttackingBeforeStep=false,prevRejections=0;

  function findOwnedMessageElement():Element|null{
    if(typeof document==='undefined')return null;
    let node:Element|null=(world.canvas as unknown as {parentElement?:Element|null}).parentElement??null;
    while(node){
      const found=node.querySelector('[data-message]');
      if(found)return found;
      node=node.parentElement;
    }
    const scope=(world.canvas as unknown as {ownerDocument?:Document}).ownerDocument??document;
    const all=scope.querySelectorAll('[data-message]');
    return all.length===1?all[0]!:null;
  }
  function isLiveMessageReplaced(expected:string):boolean{
    const live=findOwnedMessageElement();
    return Boolean(live&&live.textContent!==expected);
  }
  function withdrawText(expected:string){
    if(say.length<2&&isLiveMessageReplaced(expected))return;
    say('',expected);
  }
  function clearSelfBlocked(withdraw:boolean){
    if(!selfBlockedState)return;
    const stale=selfBlockedState.message;
    selfBlockedState=null;
    if(withdraw&&combatTrial)withdrawText(stale);
  }
  function sayDirect(text:string){selfBlockedState=null;say(text);}
  function sayAim(text:string){selfBlockedState=null;aimMessage=text;say(text);}
  function readyAimPrompt(keyLabel:string,ability:{name:string;targetType:string}):string{
    return `${keyLabel} ${ability.name}: left-click ${ability.targetType==='enemyUnit'?'an enemy':'the ground'}; dashed lines show requested aim, not a guaranteed cast. Esc cancels.`;
  }
  function cooldownBlockedPrompt(keyLabel:string,abilityName:string,cooldownTicks:number):string{
    const remaining=(cooldownTicks/catalog.rules.tickRate).toFixed(1);
    return `${keyLabel} ${abilityName}: cooling down (${remaining}s)`;
  }
  function manaBlockedPrompt(keyLabel:string,abilityName:string,mana:number,manaCost:number):string{
    const deficit=Math.max(1,Math.ceil(manaCost-mana));
    return `${keyLabel} ${abilityName}: need ${deficit} more mana`;
  }
  const keyIdentity=(key:string)=>key===' '||key==='Space'?'space':key.toLowerCase();
  function releaseFocus(){if(heldFocus){heldFocus=null;focusHold?.(false);}}
  function setMode(next:Mode){
    const endedAim=mode!==null&&next===null;
    if(next?.kind!=='cast'||(aimBlockedState!==null&&aimBlockedState.slot!==next.slot)){
      aimBlockedState=null;
    }
    mode=next;world.setTargeting(next?.kind==='cast'?next.slot:null);
    // A cancelled mode cannot still promise that the next click will cast/attack-move.
    if(endedAim&&aimMessage!==null){
      const stale=aimMessage;aimMessage=null;
      if(combatTrial)withdrawText(stale);
    }
  }
  function clearReceipt(){
    bufferedCommand=null;
    if(receiptCommand){
      receiptCommand=null;
      withdrawText('Command queued.');
    }
  }
  function discardQueued(commands:readonly SimCommand[]){
    // Only the queue owner knows whether this exact order was dropped before a simulation step.
    if(combatTrial&&receiptCommand&&commands.includes(receiptCommand))clearReceipt();
  }
  function didCastRelease(snapshot:Snapshot,heroId:number,slot:AbilitySlot):boolean{
    return snapshot.events.some(event=>(event.type==='castStarted'||event.type==='castResolved')&&event.action!=='basicAttack'&&event.heroId===heroId&&event.slot===slot);
  }
  function didAttackRelease(snapshot:Snapshot,hero:HeroSnapshot,targetId:number):boolean{
    return hero.targetId===targetId||snapshot.events.some(event=>event.type==='castStarted'&&event.action==='basicAttack'&&event.heroId===hero.id&&event.targetId===targetId);
  }
  function syncBlockedState(snapshot:Snapshot,hero:HeroSnapshot){
    // Input modes and submitted orders belong to the current life and match, not to a later respawn.
    if(!hero.alive||snapshot.status!=='running'){
      clearSelfBlocked(true);
      if(mode!==null)setMode(null);
      if(combatTrial)clearReceipt();
    }else{
      const definition=catalog.heroes[hero.definitionId];
      if(mode?.kind==='cast'){
        const ability=definition&&catalog.abilities[definition.abilities[mode.slot]];
        if(ability){
          const keyLabel=bindings?.label(mode.slot)??mode.slot;
          const cooldownTicks=hero.cooldowns[mode.slot];
          if(cooldownTicks>0){
            aimBlockedState={slot:mode.slot,reason:'cooldown'};
            const nextText=cooldownBlockedPrompt(keyLabel,ability.name,cooldownTicks);
            if(aimMessage!==nextText)sayAim(nextText);
          }else if(hero.mana<ability.manaCost){
            aimBlockedState={slot:mode.slot,reason:'mana'};
            const nextText=manaBlockedPrompt(keyLabel,ability.name,hero.mana,ability.manaCost);
            if(aimMessage!==nextText)sayAim(nextText);
          }else if(aimBlockedState!==null){
            aimBlockedState=null;
            sayAim(readyAimPrompt(keyLabel,ability));
          }
        }
      }else if(selfBlockedState!==null){
        if(isLiveMessageReplaced(selfBlockedState.message)){
          selfBlockedState=null;
        }else{
          const blockedSlot=selfBlockedState.slot;
          const ability=definition&&catalog.abilities[definition.abilities[blockedSlot]];
          if(!ability){
            clearSelfBlocked(true);
          }else{
            const keyLabel=bindings?.label(blockedSlot)??blockedSlot;
            const cooldownTicks=hero.cooldowns[blockedSlot];
            if(cooldownTicks>0){
              const nextText=cooldownBlockedPrompt(keyLabel,ability.name,cooldownTicks);
              if(nextText!==selfBlockedState.message){
                const prev=selfBlockedState.message;
                selfBlockedState={slot:blockedSlot,reason:'cooldown',message:nextText};
                if(say.length<2&&isLiveMessageReplaced(prev)){/* externally replaced */}else say(nextText,prev);
              }
            }else if(hero.mana<ability.manaCost){
              const nextText=manaBlockedPrompt(keyLabel,ability.name,hero.mana,ability.manaCost);
              if(nextText!==selfBlockedState.message){
                const prev=selfBlockedState.message;
                selfBlockedState={slot:blockedSlot,reason:'mana',message:nextText};
                if(say.length<2&&isLiveMessageReplaced(prev)){/* externally replaced */}else say(nextText,prev);
              }
            }else{
              clearSelfBlocked(true);
            }
          }
        }
      }
    }
  }
  function sync(issued:readonly SimCommand[]=[]){
    if(abort.signal.aborted)return;
    const {snapshot,hero}=current();
    if(!combatTrial){
      syncBlockedState(snapshot,hero);
      wasCastingBeforeStep=!hero.stunned&&hero.alive&&hero.castSlot!==null;
      wasAttackingBeforeStep=!hero.stunned&&hero.alive&&hero.basicAttack!==undefined;
      prevRejections=snapshot.diagnostics.commandRejections;
      return;
    }
    const discardEvents=(snapshot.events as readonly {type:string;command?:SimCommand;reason?:string}[]).filter(
      (event):event is CommandBufferDiscardedEvent=>event.type==='commandBufferDiscarded'&&event.command!==undefined,
    );
    const receiptIndex=receiptCommand?issued.indexOf(receiptCommand):-1;
    let lastStopIndex=-1;
    issued.forEach((command,index)=>{if(command.type==='stop'&&command.heroId===hero.id)lastStopIndex=index;});

    if(receiptCommand&&discardEvents.length>0){
      // Authoritative commandBufferDiscarded event path: Stop may discard an old
      // order before an identical new order is submitted in the same frame.
      if(discardEvents.some(event=>
        stableStringify(event.command)===stableStringify(receiptCommand)&&
        !(event.reason==='stop'&&lastStopIndex>=0&&receiptIndex>lastStopIndex),
      ))clearReceipt();
      else bufferedCommand=null;
    }else if(catalog.version===12&&receiptCommand&&hero.alive&&snapshot.status==='running'){
      // Zero-state-mutation v12 buffer lifecycle tracking when Simulation runs
      // without emitting derived commandBufferDiscarded events.
      if(receiptIndex<0){
        if(bufferedCommand){
          if(lastStopIndex>=0){
            clearReceipt();
          }else{
            const replacedExternally=issued.some(cmd=>cmd.heroId===hero.id&&cmd.type!=='buyItem'&&cmd.type!=='stop');
            if(replacedExternally){
              bufferedCommand=null;
            }else if(bufferedCommand.type==='cast'){
              if(didCastRelease(snapshot,hero.id,bufferedCommand.slot))bufferedCommand=null;
              else if(hero.stunned||(!hero.castSlot&&!hero.basicAttack))clearReceipt();
            }else if(bufferedCommand.type==='attack'){
              const priorBusy=!hero.stunned&&(hero.castSlot!==null||(hero.basicAttack!==undefined&&hero.basicAttack.startedTick<snapshot.tick));
              if(!priorBusy){
                if(didAttackRelease(snapshot,hero,bufferedCommand.targetId))bufferedCommand=null;
                else if(hero.stunned||snapshot.diagnostics.commandRejections>prevRejections)clearReceipt();
                else bufferedCommand=null;
              }
            }else if(bufferedCommand.type==='move'||bufferedCommand.type==='attackMove'){
              const priorBusy=!hero.stunned&&(hero.castSlot!==null||(hero.basicAttack!==undefined&&hero.basicAttack.startedTick<snapshot.tick));
              if(!priorBusy){
                if(hero.moveGoal!==null)bufferedCommand=null;
                else if(hero.stunned||snapshot.diagnostics.commandRejections>prevRejections)clearReceipt();
                else bufferedCommand=null;
              }
            }
          }
        }
      }else{
        // receiptCommand was submitted in this frame's issued batch.
        const def=catalog.heroes[hero.definitionId];
        const earlierInFrame=issued.slice(0,receiptIndex).filter(cmd=>cmd.heroId===hero.id);
        const castStartedEarlier=earlierInFrame.some(cmd=>cmd.type==='cast'&&(catalog.abilities[def?.abilities[cmd.slot]??'']?.castTime??0)>0);
        const attackCancelledEarlier=earlierInFrame.some(cmd=>cmd.type==='stop'||cmd.type==='move'||cmd.type==='attackMove');
        const busyAtReceipt=wasCastingBeforeStep||castStartedEarlier||(wasAttackingBeforeStep&&!attackCancelledEarlier);
        if(lastStopIndex>receiptIndex){
          if(busyAtReceipt&&receiptCommand.type!=='buyItem'&&receiptCommand.type!=='stop')clearReceipt();
          else bufferedCommand=null;
        }else if(receiptCommand.type==='cast'){
          if(didCastRelease(snapshot,hero.id,receiptCommand.slot)){
            bufferedCommand=null;
          }else if(!hero.stunned&&(hero.castSlot!==null||hero.basicAttack!==undefined)){
            bufferedCommand=receiptCommand;
          }else if(busyAtReceipt&&(hero.stunned||snapshot.diagnostics.commandRejections>prevRejections)){
            clearReceipt();
          }else{
            bufferedCommand=null;
          }
        }else if(receiptCommand.type==='attack'){
          const priorBusy=!hero.stunned&&(hero.castSlot!==null||(hero.basicAttack!==undefined&&hero.basicAttack.startedTick<snapshot.tick));
          if(priorBusy){
            bufferedCommand=receiptCommand;
          }else if(busyAtReceipt){
            if(didAttackRelease(snapshot,hero,receiptCommand.targetId))bufferedCommand=null;
            else if(hero.stunned)clearReceipt();
            else bufferedCommand=null;
          }else{
            bufferedCommand=null;
          }
        }else if(receiptCommand.type==='move'||receiptCommand.type==='attackMove'){
          const priorBusy=!hero.stunned&&(hero.castSlot!==null||(hero.basicAttack!==undefined&&hero.basicAttack.startedTick<snapshot.tick));
          if(priorBusy)bufferedCommand=receiptCommand;
          else if(busyAtReceipt&&hero.stunned&&hero.moveGoal===null)clearReceipt();
          else bufferedCommand=null;
        }else{
          bufferedCommand=null;
        }
      }
    }

    syncBlockedState(snapshot,hero);
    wasCastingBeforeStep=!hero.stunned&&hero.alive&&hero.castSlot!==null;
    wasAttackingBeforeStep=!hero.stunned&&hero.alive&&hero.basicAttack!==undefined;
    prevRejections=snapshot.diagnostics.commandRejections;
  }
  function release(){releaseFocus();clearSelfBlocked(true);setMode(null);lastPointer=null;bindings?.cancelCapture();}
  function skill(slot:AbilitySlot){
    if(!enabled)return;
    const {snapshot,hero}=current();const definition=catalog.heroes[hero.definitionId];const ability=definition&&catalog.abilities[definition.abilities[slot]];
    if(!ability||!hero.alive||snapshot.status!=='running'){clearSelfBlocked(true);setMode(null);return;}
    const keyLabel=bindings?.label(slot)??slot;
    const cooldownTicks=hero.cooldowns[slot];
    if(cooldownTicks>0){
      const msg=cooldownBlockedPrompt(keyLabel,ability.name,cooldownTicks);
      if(ability.targetType==='self'){
        setMode(null);
        selfBlockedState={slot,reason:'cooldown',message:msg};
        say(msg);
      }else{
        selfBlockedState=null;
        setMode({kind:'cast',slot});
        aimBlockedState={slot,reason:'cooldown'};
        sayAim(msg);
      }
      onSkillBlocked?.('cooldown',slot);
      return;
    }
    if(hero.mana<ability.manaCost){
      const msg=manaBlockedPrompt(keyLabel,ability.name,hero.mana,ability.manaCost);
      if(ability.targetType==='self'){
        setMode(null);
        selfBlockedState={slot,reason:'mana',message:msg};
        say(msg);
      }else{
        selfBlockedState=null;
        setMode({kind:'cast',slot});
        aimBlockedState={slot,reason:'mana'};
        sayAim(msg);
      }
      onSkillBlocked?.('mana',slot);
      return;
    }
    if(ability.targetType==='self'){
      const command=commandForCast(hero,slot,world.aim(),snapshot,catalog);
      if(command){
        const queued=enqueue(command);
        if(combatTrial&&queued===false)return;
      }
      clearSelfBlocked(true);
      setMode(null);
    }else{
      selfBlockedState=null;
      setMode({kind:'cast',slot});
      aimBlockedState=null;
      sayAim(readyAimPrompt(keyLabel,ability));
    }
  }
  world.canvas.addEventListener('contextmenu',event=>event.preventDefault(),options);
  world.canvas.addEventListener('pointermove',event=>world.setPointer(event.clientX,event.clientY),options);
  world.canvas.addEventListener('pointerleave',()=>world.leavePointer(),options);
  world.canvas.addEventListener('pointerdown',event=>{
    if(!enabled)return;
    if(event.button!==0&&event.button!==2)return;event.preventDefault();world.canvas.focus();world.setPointer(event.clientX,event.clientY);
    const {snapshot,hero}=current();if(!hero.alive||snapshot.status!=='running'){clearSelfBlocked(true);setMode(null);return;}
    const aim=world.aim();let command:SimCommand|null=null;
    if(event.button===2){setMode(null);command=commandForRightClick(hero,aim,snapshot);}
    else if(mode?.kind==='cast')command=commandForCast(hero,mode.slot,aim,snapshot,catalog);
    else if(mode?.kind==='attackMove'&&validPoint(aim.point))command={type:'attackMove',heroId:hero.id,point:{...aim.point}};
    lastPointer=structuredClone({button:event.button,aim,command});
    if(command){
      const queued=enqueue(command);
      if(combatTrial&&queued===false)return;
      wasCastingBeforeStep=!hero.stunned&&hero.alive&&hero.castSlot!==null;
      wasAttackingBeforeStep=!hero.stunned&&hero.alive&&hero.basicAttack!==undefined;
      prevRejections=snapshot.diagnostics.commandRejections;
      aimMessage=null;setMode(null);sayDirect('Command queued.');receiptCommand=command;
    }else if(event.button===2){
      sayDirect('No valid attack or movement target here.');
    }else if(mode){
      sayAim('No valid target here. Aim again or press Esc.');
    }
  },options);
  window.addEventListener('keydown',event=>{
    if(!enabled||event.defaultPrevented||event.repeat||event.altKey||event.ctrlKey||event.metaKey||event.isComposing||isInputElement(event.target))return;
    const action=bindings?bindings.resolve(event):actionForKey(DEFAULT_BINDINGS,event);
    if(action==='Q'||action==='W'||action==='E'||action==='R'){event.preventDefault();skill(action);}
    else if(action==='attackMove'){
      event.preventDefault();
      const {snapshot,hero}=current();
      if(!hero.alive||snapshot.status!=='running'){clearSelfBlocked(true);setMode(null);return;}
      setMode({kind:'attackMove'});sayAim('Attack-move: left-click a destination; Esc cancels.');
    }else if(action==='stop'){
      event.preventDefault();setMode(null);enqueue({type:'stop',heroId:current().hero.id});
    }else if(event.key==='Escape'){
      aimMessage=null;setMode(null);sayDirect('Aim cancelled.');
    }else if(action==='focusCamera'){
      event.preventDefault();
      if(focusHold){
        if(!heldFocus&&current().snapshot.status==='running'){heldFocus={code:event.code,key:keyIdentity(event.key)};focusHold(true);}
      }else focusCamera();
    }
  },options);
  window.addEventListener('keyup',event=>{
    // Keyup must release even over an editor or after modifiers/bindings changed.
    if(heldFocus&&(event.code&&heldFocus.code?event.code===heldFocus.code:keyIdentity(event.key)===heldFocus.key))releaseFocus();
  },options);
  if(typeof document!=='undefined'){
    document.addEventListener('visibilitychange',()=>{
      if(document.hidden){release();world.leavePointer();}
    },options);
    document.addEventListener('focusin',event=>{
      if(isInputElement(event.target)){
        releaseFocus();clearSelfBlocked(true);setMode(null);world.leavePointer();
      }
    },options);
  }
  window.addEventListener('blur',()=>{release();if(focusHold)world.leavePointer();},options);
  return {
    skill,
    sync,
    discardQueued,
    setEnabled(value:boolean){if(abort.signal.aborted)return;enabled=value;if(!value)release();},
    inspectPointer:()=>lastPointer?structuredClone(lastPointer):null,
    dispose(){enabled=false;abort.abort();release();},
  };
}
