import type {ContentCatalog,TeamId} from '../content/types.js';
import type {Snapshot} from '../sim/types.js';

export interface MinimapCameraFocus {
  readonly x:number;
  readonly z:number;
  readonly locked?:boolean|undefined;
  readonly spanX?:number|undefined;
  readonly spanZ?:number|undefined;
}

export interface MinimapSummary {
  readonly allyStructures:number;
  readonly enemyStructures:number;
  readonly aliveHeroes:number;
  readonly aliveMinions:number;
  readonly cameraFocus:MinimapCameraFocus|null;
  readonly lastPannedWorld:{readonly x:number;readonly z:number}|null;
}

const MINIMAP_WIDTH=196;
const MINIMAP_HEIGHT=74;
const ALLY_TEAL='#4fd8be';
const ENEMY_RUST='#ec7b65';
const PLAYER_RING='#fff6d6';
const PLAYER_GOLD='#f0d191';
const DEFAULT_CAMERA_SPAN_X=34;
const DEFAULT_CAMERA_SPAN_Z=16.5;

function clamp(value:number,min:number,max:number):number{
  return Math.max(min,Math.min(max,value));
}

function isUnimplementedJsdomCanvas(canvas:HTMLCanvasElement):boolean{
  if(typeof navigator==='undefined'||!/jsdom/i.test(navigator.userAgent))return false;
  if(Object.prototype.hasOwnProperty.call(canvas,'getContext'))return false;
  if(typeof HTMLCanvasElement==='undefined')return false;
  const protoFn=HTMLCanvasElement.prototype.getContext as unknown as {mock?:unknown};
  return !protoFn.mock;
}

function resolve2dContext(canvas:HTMLCanvasElement):CanvasRenderingContext2D|null{
  if(isUnimplementedJsdomCanvas(canvas))return null;
  try{
    const ctx=canvas.getContext('2d');
    if(ctx&&typeof ctx.fillRect==='function'&&typeof ctx.beginPath==='function')return ctx;
  }catch{
    return null;
  }
  return null;
}

export function createMinimap(
  host:HTMLElement,
  catalog:ContentCatalog,
  onPanCamera?:(worldX:number,worldZ:number)=>void,
){
  const card=document.createElement('div');
  card.className='minimap-card';
  card.setAttribute('data-minimap','');
  card.innerHTML='<div class="minimap-header"><strong data-minimap-title>ASHEN LANE</strong><span data-minimap-towers></span></div><canvas class="minimap-canvas" width="196" height="74" aria-label="Tactical lane minimap"></canvas>';
  host.append(card);

  const towersLabel=card.querySelector<HTMLElement>('[data-minimap-towers]')!;
  const canvas=card.querySelector<HTMLCanvasElement>('.minimap-canvas')!;
  const abort=new AbortController();
  const signal=abort.signal;

  const {minX,maxX,minZ,maxZ}=catalog.map.world;
  const worldSpanX=Math.max(1e-6,maxX-minX);
  const worldSpanZ=Math.max(1e-6,maxZ-minZ);

  const worldToCanvasX=(worldX:number)=>((clamp(worldX,minX,maxX)-minX)/worldSpanX)*MINIMAP_WIDTH;
  const worldToCanvasY=(worldZ:number)=>((clamp(worldZ,minZ,maxZ)-minZ)/worldSpanZ)*MINIMAP_HEIGHT;

  let summary:MinimapSummary={
    allyStructures:0,
    enemyStructures:0,
    aliveHeroes:0,
    aliveMinions:0,
    cameraFocus:null,
    lastPannedWorld:null,
  };
  let dragging=false;
  let activePointerId:number|null=null;

  function projectClientPoint(clientX:number,clientY:number):{x:number;z:number}{
    const rect=canvas.getBoundingClientRect();
    const width=rect.width>0?rect.width:MINIMAP_WIDTH;
    const height=rect.height>0?rect.height:MINIMAP_HEIGHT;
    const u=clamp((clientX-rect.left)/width,0,1);
    const v=clamp((clientY-rect.top)/height,0,1);
    return {
      x:clamp(minX+u*worldSpanX,minX,maxX),
      z:clamp(minZ+v*worldSpanZ,minZ,maxZ),
    };
  }

  function panFromEvent(clientX:number,clientY:number){
    const target=projectClientPoint(clientX,clientY);
    summary={...summary,lastPannedWorld:target};
    onPanCamera?.(target.x,target.z);
  }

  canvas.addEventListener('contextmenu',event=>{
    event.preventDefault();
    event.stopPropagation();
  },{signal});

  canvas.addEventListener('pointerdown',event=>{
    if(event.button!==0)return;
    event.preventDefault();
    event.stopPropagation();
    dragging=true;
    activePointerId=typeof event.pointerId==='number'?event.pointerId:null;
    if(activePointerId!==null){
      try{canvas.setPointerCapture?.(activePointerId);}catch{}
    }
    panFromEvent(event.clientX,event.clientY);
  },{signal});

  const onPointerMove=(event:PointerEvent|MouseEvent)=>{
    if(!dragging)return;
    if(activePointerId!==null&&'pointerId' in event&&typeof event.pointerId==='number'&&event.pointerId!==activePointerId)return;
    panFromEvent(event.clientX,event.clientY);
  };
  const stopDrag=(event?:PointerEvent|MouseEvent)=>{
    if(!dragging)return;
    if(event&&activePointerId!==null&&'pointerId' in event&&typeof event.pointerId==='number'&&event.pointerId!==activePointerId)return;
    if(activePointerId!==null){
      try{canvas.releasePointerCapture?.(activePointerId);}catch{}
    }
    dragging=false;
    activePointerId=null;
  };

  canvas.addEventListener('pointermove',onPointerMove as EventListener,{signal});
  if(typeof window!=='undefined'){
    window.addEventListener('pointermove',onPointerMove as EventListener,{signal});
    window.addEventListener('pointerup',stopDrag as EventListener,{signal});
    window.addEventListener('pointercancel',stopDrag as EventListener,{signal});
    window.addEventListener('blur',()=>stopDrag(),{signal});
  }

  function teamColor(team:TeamId,playerTeam:TeamId):string{
    return team===playerTeam?ALLY_TEAL:ENEMY_RUST;
  }

  function update(snapshot:Snapshot,playerId:number,cameraFocus?:MinimapCameraFocus){
    const playerHero=snapshot.heroes.find(h=>h.id===playerId);
    const playerTeam:TeamId=playerHero?.team??0;
    let allyStructures=0;
    let enemyStructures=0;
    let aliveMinions=0;
    for(const entity of snapshot.entities){
      if(!entity.alive)continue;
      if(entity.kind==='structure'){
        if(entity.team===playerTeam)allyStructures++;
        else enemyStructures++;
      }else if(entity.kind==='minion'){
        aliveMinions++;
      }
    }
    const aliveHeroes=snapshot.heroes.filter(h=>h.alive).length;
    const focusCopy=cameraFocus?{...cameraFocus}:null;
    summary={
      allyStructures,
      enemyStructures,
      aliveHeroes,
      aliveMinions,
      cameraFocus:focusCopy,
      lastPannedWorld:summary.lastPannedWorld,
    };

    const towerScore=`${allyStructures}:${enemyStructures}`;
    if(towersLabel.textContent!==towerScore)towersLabel.textContent=towerScore;

    const ctx=resolve2dContext(canvas);
    if(!ctx)return;

    ctx.clearRect(0,0,MINIMAP_WIDTH,MINIMAP_HEIGHT);

    // 1. Dark forest tactical backdrop
    ctx.fillStyle='#0a191c';
    ctx.fillRect(0,0,MINIMAP_WIDTH,MINIMAP_HEIGHT);
    ctx.fillStyle='#102628';
    ctx.fillRect(1,1,MINIMAP_WIDTH-2,MINIMAP_HEIGHT-2);

    // 2. Subtle lane road band & central furrow line
    const halfLane=catalog.map.laneWidth*0.5;
    const roadTop=worldToCanvasY(-halfLane);
    const roadBottom=worldToCanvasY(halfLane);
    const roadHeight=Math.max(8,roadBottom-roadTop);
    ctx.fillStyle='rgba(164, 152, 122, 0.16)';
    ctx.fillRect(2,roadTop,MINIMAP_WIDTH-4,roadHeight);

    const midY=worldToCanvasY(0);
    ctx.strokeStyle='rgba(224, 206, 154, 0.17)';
    ctx.lineWidth=1;
    ctx.beginPath();
    ctx.moveTo(4,midY);
    ctx.lineTo(MINIMAP_WIDTH-4,midY);
    ctx.stroke();

    const midX=worldToCanvasX(0);
    ctx.strokeStyle='rgba(124, 198, 186, 0.16)';
    ctx.beginPath();
    ctx.moveTo(midX,3);
    ctx.lineTo(midX,MINIMAP_HEIGHT-3);
    ctx.stroke();

    // 3. Alive structures (towers = squares, barracks = diamonds, bases = large emblems + HP arc/fill)
    for(const entity of snapshot.entities){
      if(!entity.alive||entity.kind!=='structure')continue;
      const px=clamp(worldToCanvasX(entity.position.x),7,MINIMAP_WIDTH-7);
      const py=clamp(worldToCanvasY(entity.position.z),8,MINIMAP_HEIGHT-8);
      const color=teamColor(entity.team,playerTeam);
      const hpRatio=entity.maxHp>0?clamp(entity.hp/entity.maxHp,0,1):0;

      if(entity.structureKind==='base'){
        ctx.strokeStyle='rgba(7, 18, 21, 0.92)';
        ctx.lineWidth=2;
        ctx.beginPath();
        ctx.arc(px,py,6.2,0,Math.PI*2);
        ctx.fillStyle=color;
        ctx.fill();
        ctx.stroke();

        // Inner Heartwood core emblem
        ctx.beginPath();
        ctx.arc(px,py,2.4,0,Math.PI*2);
        ctx.fillStyle='#f6ebd0';
        ctx.fill();

        // Outer HP arc around Heartwood emblem
        ctx.strokeStyle=color;
        ctx.lineWidth=1.6;
        ctx.beginPath();
        ctx.arc(px,py,8.2,-Math.PI*0.5,-Math.PI*0.5+hpRatio*Math.PI*2);
        ctx.stroke();
      }else if(entity.structureKind==='barracks'){
        const r=4.8;
        ctx.beginPath();
        ctx.moveTo(px,py-r);
        ctx.lineTo(px+r,py);
        ctx.lineTo(px,py+r);
        ctx.lineTo(px-r,py);
        ctx.closePath();
        ctx.fillStyle=color;
        ctx.fill();
        ctx.strokeStyle='#071316';
        ctx.lineWidth=1.2;
        ctx.stroke();

        ctx.fillStyle='#071316';
        ctx.fillRect(px-5,py+r+1.8,10,2.2);
        ctx.fillStyle=color;
        ctx.fillRect(px-5,py+r+1.8,10*hpRatio,2.2);
      }else{
        const half=3.4;
        ctx.fillStyle=color;
        ctx.fillRect(px-half,py-half,half*2,half*2);
        ctx.strokeStyle='#071316';
        ctx.lineWidth=1.2;
        ctx.strokeRect(px-half,py-half,half*2,half*2);

        ctx.fillStyle='#071316';
        ctx.fillRect(px-4.5,py+half+1.8,9,2);
        ctx.fillStyle=color;
        ctx.fillRect(px-4.5,py+half+1.8,9*hpRatio,2);
      }
    }

    // 4. Alive minions (2px dots)
    for(const entity of snapshot.entities){
      if(!entity.alive||entity.kind!=='minion')continue;
      const px=clamp(worldToCanvasX(entity.position.x),3,MINIMAP_WIDTH-3);
      const py=clamp(worldToCanvasY(entity.position.z),3,MINIMAP_HEIGHT-3);
      ctx.beginPath();
      ctx.arc(px,py,2,0,Math.PI*2);
      ctx.fillStyle=teamColor(entity.team,playerTeam);
      ctx.fill();
    }

    // 5. Alive heroes (5.5px circles + short facing tick + white/gold player ring)
    for(const hero of snapshot.heroes){
      if(!hero.alive)continue;
      const px=clamp(worldToCanvasX(hero.position.x),7,MINIMAP_WIDTH-7);
      const py=clamp(worldToCanvasY(hero.position.z),7,MINIMAP_HEIGHT-7);
      const isPlayer=hero.id===playerId;
      const color=teamColor(hero.team,playerTeam);

      const faceLen=Math.hypot(hero.facing.x,hero.facing.z);
      if(faceLen>1e-4){
        const fx=hero.facing.x/faceLen;
        const fz=hero.facing.z/faceLen;
        ctx.strokeStyle=isPlayer?PLAYER_RING:color;
        ctx.lineWidth=1.5;
        ctx.beginPath();
        ctx.moveTo(px+fx*4.2,py+fz*4.2);
        ctx.lineTo(px+fx*8.6,py+fz*8.6);
        ctx.stroke();
      }

      ctx.beginPath();
      ctx.arc(px,py,5.5,0,Math.PI*2);
      ctx.fillStyle=color;
      ctx.fill();
      ctx.strokeStyle='#071316';
      ctx.lineWidth=1.4;
      ctx.stroke();

      if(isPlayer){
        ctx.beginPath();
        ctx.arc(px,py,6.6,0,Math.PI*2);
        ctx.strokeStyle=PLAYER_GOLD;
        ctx.lineWidth=1.5;
        ctx.stroke();
        ctx.beginPath();
        ctx.arc(px,py,5.4,0,Math.PI*2);
        ctx.strokeStyle=PLAYER_RING;
        ctx.lineWidth=1;
        ctx.stroke();
      }
    }

    // 6. Live camera frustum rectangle when cameraFocus is passed
    if(cameraFocus){
      const spanX=cameraFocus.spanX??DEFAULT_CAMERA_SPAN_X;
      const spanZ=cameraFocus.spanZ??DEFAULT_CAMERA_SPAN_Z;
      const left=clamp(worldToCanvasX(cameraFocus.x-spanX*0.5),1,MINIMAP_WIDTH-5);
      const right=clamp(worldToCanvasX(cameraFocus.x+spanX*0.5),left+4,MINIMAP_WIDTH-1);
      const top=clamp(worldToCanvasY(cameraFocus.z-spanZ*0.5),1,MINIMAP_HEIGHT-5);
      const bottom=clamp(worldToCanvasY(cameraFocus.z+spanZ*0.5),top+4,MINIMAP_HEIGHT-1);
      ctx.strokeStyle=cameraFocus.locked?'rgba(240, 209, 145, 0.72)':'rgba(255, 248, 220, 0.94)';
      ctx.lineWidth=1.25;
      ctx.strokeRect(left,top,right-left,bottom-top);
    }

    // Crisp outer tactical frame border
    ctx.strokeStyle='rgba(118, 146, 134, 0.45)';
    ctx.lineWidth=1;
    ctx.strokeRect(0.5,0.5,MINIMAP_WIDTH-1,MINIMAP_HEIGHT-1);
  }

  return {
    element:card,
    canvas,
    update,
    projectClientPoint,
    inspect:():MinimapSummary=>summary,
    dispose(){
      abort.abort();
      dragging=false;
      activePointerId=null;
      card.remove();
    },
  };
}
