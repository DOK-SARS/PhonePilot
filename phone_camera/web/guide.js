// SPDX-FileCopyrightText: PhonePilot contributors
// SPDX-License-Identifier: GPL-3.0-or-later
// Only the demo changes here. Never dispatch a gesture to the real camera.
const pages = [
  ['Move and frame', 'Push the left stick to move. Slide the right pad up or down to change height, or sideways to zoom.', 8],
  ['Aim with your phone', 'Turn, tilt or roll your phone to look around. To adjust your grip, tap Gyro, then Recenter.', 9],
  ['Try Follow', 'Turn the camera first, then push the left stick. Switch an axis on to make movement follow that rotation.', 13],
  ['Record a take', 'Tap the red circle to record and the square to stop. Recording stops automatically at 1 minute. In review, tap ••• to export.', 7],
  ['Track a prop', 'In Props, choose a stand-in and tap the ground to place it. Tap Track to keep it in frame as you move.', 8]
];
const el = id => document.getElementById(id);
const {sin, cos, PI} = Math;
function ease(t) {
  t = Math.max(0, Math.min(t, 1));
  return t*t*(3-2*t);
}
const add = (a,b,k=1) => a.map((v,i)=>v+b[i]*k);
const dot = (a,b) => a.reduce((sum,v,i)=>sum+v*b[i],0);
const world = [[1,0,0],[0,1,0],[0,0,1]];

// Same heading, sight and bank sequence as TitanCamera.travel_frame.
export function demoFrame(mode, yaw, pitch, roll) {
  const a = mode.includes('Z') ? yaw : 0;
  const p = mode.includes('X') ? pitch : 0;
  const r = mode.includes('Y') ? roll : 0;
  const right = [cos(a),-sin(a),0], lift = [-sin(a)*sin(p),-cos(a)*sin(p),cos(p)];
  return [add(right.map(v=>v*cos(r)),lift,sin(r)),
    [sin(a)*cos(p),cos(a)*cos(p),sin(p)], add(lift.map(v=>v*cos(r)),right,-sin(r))];
}

// A fixed pinhole observer. All geometry, including the soft floor grid, shares its basis.
function drawFollow(ctx,w,h,t,mode){
  const unit=Math.min(w/420,h/330), side=t>=.5, u=t*2%1;
  // Start from exactly the same pose. Rotate in place, hold, then translate.
  const yaw=side?0: .83*ease((u-.06)/.165);
  const pitch=side?0:-.59*ease((u-.24)/.16);
  const roll=side ? .435*ease((u-.085)/.26):0;
  const lens=demoFrame('XYZ',yaw,pitch,roll);
  const dir=demoFrame(mode,yaw,pitch,roll)[side?0:1];
  const origin=[0,0,3.22], target=side?[5.12,.55,0]:add(origin,demoFrame('XYZ', .83,-.59,0)[1],4.82);
  const az=side?PI/2:.76, elevation=side ? .82 : .49, D=18;
  const east=[sin(az),cos(az),0], up=[-cos(az)*sin(elevation),sin(az)*sin(elevation),cos(elevation)];
  const normal=[cos(az)*cos(elevation),-sin(az)*cos(elevation),sin(elevation)];
  function P(point){
    const v=add(point,origin,-1), s=unit*47*D/(D-dot(normal,v));
    return [w*.263+s*dot(east,v), h*(side ? .576 : .421)-s*dot(up,v)];
  }
  function path(points,stroke,width=1,fill=null,dash=[]){
    ctx.beginPath();points.forEach(([x,y],i)=>i?ctx.lineTo(x,y):ctx.moveTo(x,y));
    if(fill){ctx.closePath();ctx.fillStyle=fill;ctx.fill();}
    if(stroke){ctx.setLineDash(dash);ctx.lineWidth=width*unit;ctx.strokeStyle=stroke;ctx.stroke();}
  }
  function spot([x,y],a,b,color){
    ctx.save();ctx.translate(x,y);ctx.scale(a*unit,b*unit);
    const g=ctx.createRadialGradient(0,0,0,0,0,1);
    g.addColorStop(0,color);g.addColorStop(1,'transparent');
    ctx.fillStyle=g;ctx.fillRect(-1,-1,2,2);ctx.restore();
  }
  ctx.save();ctx.lineCap='round';ctx.lineJoin='round';
  const bg=ctx.createLinearGradient(0,0,0,h);
  bg.addColorStop(0,'#26394b');bg.addColorStop(1,'#344d63');
  ctx.fillStyle=bg;ctx.fillRect(0,0,w,h);
  const grid=ctx.createLinearGradient(0,h*.24,0,h);
  grid.addColorStop(0,'#b7d6eb00');grid.addColorStop(.44,'#b7d6eb38');grid.addColorStop(1,'#b7d6eb0a');
  for(let i=-11;i<=11;i++){
    path([P([i,-11,0]),P([i,11,0])],grid,.85);
    path([P([-11,i,0]),P([11,i,0])],grid,.85);
  }
  // A small matte cube, with the optical axis ending on the near face.
  const [x,y]=target, r=.51, corner=(a,b,c)=>P([x+a*r,y+b*r,c*r*2]);
  spot(P([x+.12,y,0]),50,18,'#081728b0');
  for(const [color,face] of [
    ['#478aab',side?[[-1,-1,0],[-1,1,0],[-1,1,1],[-1,-1,1]]:[[1,-1,0],[1,1,0],[1,1,1],[1,-1,1]]],
    ['#69b8d8',[[-1,-1,0],[1,-1,0],[1,-1,1],[-1,-1,1]]],
    ['#a7def0',[[-1,-1,1],[1,-1,1],[1,1,1],[-1,1,1]]]
  ])path(face.map(v=>corner(...v)),color,.65,color);

  // The stick follows the velocity of the eased move, then springs back to centre.
  const progress=Math.max(0,Math.min(1,(u-.54)/.27));
  const advance=ease(progress)*1.38;
  const deflection=4*progress*(1-progress);
  const cueStyle=el('demoCue').style;
  cueStyle.setProperty('--stick-x', (side?deflection*7:0)+'px');
  cueStyle.setProperty('--stick-y', (side?0:-deflection*7)+'px');
  const camera=add(origin,dir,advance), apex=P(camera);
  const tip=P(add(side?add(origin,lens[0],.575):origin,dir,side?3.65:mode.includes('Z')?4.04:4.65));
  const identical=dot(dir,lens[1])>.99998;
  const ground=P([camera[0],camera[1],0]);
  ctx.globalAlpha=ease(u/.042)*(1-ease((u-.925)/.075));
  spot(ground,32,10,'#0b182c99');
  const aim=P(add(camera,lens[1],4.24-advance*dot(dir,lens[1])));
  const root=side?P(add(camera,lens[0],.575)):apex;
  const angle=Math.atan2(tip[1]-root[1],tip[0]-root[0]);
  const head=(a,d)=>[tip[0]-unit*d*cos(angle+a),tip[1]-unit*d*sin(angle+a)];
  if(!identical)path([apex,aim],'#f3f9ffed',2,null,[4*unit,5*unit]);
  path([root,head(0,8)],'#ffcf68',3.6);
  if(identical)path([apex,head(0,11)],'#fff',1.7,null,[4*unit,5*unit]);
  path([tip,head(.45,16),head(0,11),head(-.45,16)],null,0,'#ffd273');
  // Solid camera. Only faces visible to the observer enter the draw list.
  const eye=add(origin,normal,D);
  const local=(x,y,z)=>add(add(add(camera,lens[0],x),lens[1],y),lens[2],z);
  const view=lens.map(axis=>dot(add(eye,camera,-1),axis));
  const face=(pts,color)=>path(pts.map(p=>P(local(...p))),color,.55,color);
  function block(x,y,z,a,b,c,colors){
    const dims=[a,b,c], mid=[x,y,z];
    for(let k=0;k<3;k++){
      const j=(k+1)%3,l=(k+2)%3;
      if(Math.abs(view[k]-mid[k])<dims[k])continue;
      const verts=[[-1,-1],[1,-1],[1,1],[-1,1]].map(([r,s])=>{
        const p=mid.slice();p[k]+=Math.sign(view[k]-mid[k])*dims[k];p[j]+=r*dims[j];p[l]+=s*dims[l];return p;
      });
      face(verts,colors[k]);
    }
  }
  function barrel(start,end,r,base,cap){
    const ring=(i,d)=>[r*cos(i*PI/20),d,r*sin(i*PI/20)];
    for(let i=0;i<40;i++){
      const a=(i+.5)*PI/20;
      if(cos(a)*view[0]+sin(a)*view[2]<r)continue;
      const bright=.63+.30*sin(a)+.07*cos(a);
      const color='rgb('+base.map(c=>Math.round(c*bright)).join(',')+')';
      face([ring(i,start),ring(i+1,start),ring(i+1,end),ring(i,end)],color);
    }
    if(view[1]>end)face(Array.from({length:40},(_,i)=>ring(i,end)),cap);
  }
  const shell=['#98afc2','#58728a','#e6f0f7'], trim=['#344b5f','#193246','#658298'];
  function body(){
    block(0,0,0,.575,.26,.39,shell);
    if(view[1]<-.26){
      block(0,-.269,0,.49,.015,.31,trim);
      face([[-.413,-.287,-.234],[.326,-.287,-.234],[.326,-.287,.234],[-.413,-.287,.234]],'#45647e');
      face([[.37,-.287,.14],[.43,-.287,.14],[.43,-.287,.205],[.37,-.287,.205]],'#e7f1f6');
    }
    if(view[2]>.39)block(-.05,-.035,.453,.205,.146,.063,trim);
  }
  function lensAssembly(){
    const rings=[
      [.25,.47,.32,[61,89,113],'#112b41'],
      [.47,.72,.295,[101,135,163],'#203748'],
      [.72,.79,.30,[168,227,247],'#a7d9ed'],
      [.79,.87,.285,[51,76,97],'#162f44'],
      [.87,.881,.211,[43,95,123],'#387a9d'],
      [.881,.887,.139,[25,54,77],'#142a41']
    ];
    if(view[1]<0)rings.reverse();
    for(const args of rings)barrel(...args);
  }
  if(view[1]<0){lensAssembly();body();}else{body();lensAssembly();}
  ctx.restore();
  const description=side
    ? (mode.includes('Y')?'Push the left stick right to slide along the tilted frame.':'Push the left stick right to slide horizontally, even when tilted.')
    : (mode.includes('Z')?'Push the left stick forward to follow your turn. ':'Push the left stick forward to keep your original heading. ')+(mode.includes('X')?'Tilt down to dive.':'Pitch is off, so you stay level.');
  if(el('guideText').textContent!==description)el('guideText').textContent=description;
  if(u<.54)return side?'Roll the camera':u<.235?'Turn right':'Tilt down';
  return side?'Push right':'Push forward';
}

function drawStage(ctx,w,h,page,t,mode) {
  if(page===2)return drawFollow(ctx,w,h,t,mode);
  const scale = Math.min(w/390,h/270);
  const center = [w/2,h/2];
  function line(points,color,width=1,dash=[],fill=null) {
    ctx.beginPath();
    points.forEach(([x,y],i)=>i ? ctx.lineTo(x,y) : ctx.moveTo(x,y));
    if(fill) {ctx.closePath();ctx.fillStyle=fill;ctx.fill();}
    ctx.strokeStyle=color;ctx.lineWidth=width;ctx.setLineDash(dash);ctx.stroke();
  }
  function rect(x,y,b,d,r,color) {
    ctx.beginPath();ctx.roundRect(x-b/2,y-d/2,b,d,r);ctx.fillStyle=color;ctx.fill();
  }
  function label(txt,x,y,size=13,color='#fff') {
    ctx.fillStyle=color;ctx.textAlign='center';ctx.textBaseline='middle';
    ctx.font='600 '+size+'px system-ui,sans-serif';ctx.fillText(txt,x,y);
  }
  function tap(x,y,u) {
    if(u<0 || u>1)return;
    ctx.globalAlpha=1-u;
    ctx.beginPath();ctx.arc(x,y,7+18*u,0,2*PI);ctx.strokeStyle='white';
    ctx.setLineDash([]);ctx.lineWidth=2;ctx.stroke();ctx.globalAlpha=1;
  }
  const gyro=page===1, props=page===4;
  const wave=i=>sin(2*PI*Math.max(0,Math.min(1,3*t-i)));
  const orbit=props ? ease((t-.54)*3.4)*.85 : page===3 ? ease((t-.13)*2)*.57 : 0;
  const focus=props ? -.85 : 0;
  const heading=.52+orbit, distance=page===0 ? 8-1.6*ease(t*4) : 7;
  const eye=[focus-distance*sin(heading),-distance*cos(heading),page===0 ? 2.4+.72*ease((t-.34)*4) : 2.65];
  const view=demoFrame('XYZ',heading+wave(0)*.29*gyro,(page===0?-.295:-.24)+wave(1)*.16*gyro,wave(2)*.27*gyro);
  const focal=Math.min(w*.78,h*1.46)*(page===0 ? 1+.27*ease((t-.67)*4) : 1);
  function project(point) {
    const delta=add(point,eye,-1), depth=Math.max(.2,dot(delta,view[1]));
    return [center[0]+focal*dot(delta,view[0])/depth,center[1]-focal*dot(delta,view[2])/depth];
  }
  function box(origin,dims,basis=world,colors=['#489ec5','#69c3e4','#a1e2f8']) {
    const vertices=Array.from({length:8},(_,n)=>basis.reduce((v,axis,i)=>
      add(v,axis,dims[i]*(n&(1<<i)?.5:-.5)),origin));
    const toward=add(eye,origin,-1);
    basis.forEach((axis,i)=>{
      const a=dot(toward,axis)>0 ? 1<<i : 0, b=1<<((i+1)%3), c=1<<((i+2)%3);
      line([a,a+b,a+b+c,a+c].map(n=>project(vertices[n])),colors[i],.45,[],colors[i]);
    });
  }
  function shadow(x,y,r) {
    const [u,v]=project([x,y,0]);
    ctx.save();ctx.translate(u,v);ctx.scale(r,r*.36);
    const g=ctx.createRadialGradient(0,0,0,0,0,1);g.addColorStop(0,'#07152488');g.addColorStop(1,'#07152400');
    ctx.fillStyle=g;ctx.fillRect(-1,-1,2,2);ctx.restore();
  }
  ctx.clearRect(0,0,w,h);
  const sky=ctx.createLinearGradient(0,0,0,h);
  sky.addColorStop(0,'#91afc5');sky.addColorStop(.46,'#66869f');sky.addColorStop(1,'#344d66');
  ctx.fillStyle=sky;ctx.fillRect(0,0,w,h);
  ctx.save();
  const fade=ctx.createRadialGradient(...center,0,...center,.69*w);
  fade.addColorStop(0,'#d3efff40');fade.addColorStop(1,'#d3efff00');
  for(let i=-14;i<=14;i++)for(const swap of [true,false]) {
    const v=j=>swap?[i,j,0]:[j,i,0];
    const a=v(-14),b=v(14);
    const depth=p=>dot(add(p,eye,-1),view[1]);
    const da=depth(a),db=depth(b);
    if(Math.max(da,db)<.2)continue;
    if(Math.min(da,db)<.2){
      const near=add(a,add(b,a,-1),(.2-da)/(db-da));
      line([project(near),project(da>db?a:b)],fade,.8);
      continue;
    }
    line([project(a),project(b)],fade,.8);
  }
  ctx.restore();
  const cubeX=props?1.35:0;
  shadow(cubeX,0,1.95*focal/distance);
  box([cubeX,0,.89],[1.78,1.78,1.78]);
  if(gyro)return ['Turn','Tilt','Roll'][Math.floor(3*t)];
  if(page===0)return ['Move','Raise','Zoom in'][Math.floor(3*t)];
  ctx.save();ctx.translate(...center);ctx.scale(scale,scale);
  const top=-h/(2*scale)+30, bottom=-top-15, edge=w/(2*scale)-53;
  if(page===3){
    const recording=t>.13&&t<.64;
    if(t<.64){
      rect(0,bottom-12,48,48,24,'#fff');rect(0,bottom-12,44,44,22,'#213446');
      const a=recording?19:37;
      rect(0,bottom-12,a,a,recording?4:19,'#ff4945');
      tap(0,bottom-12,(t-.08)*8);tap(0,bottom-12,(t-.59)*8);
      if(recording){
        rect(0,top,78,28,14,'#af292b');label('00:0'+Math.floor((t-.13)*7),0,top);
      }
    }else{
      rect(edge+21,top,44,30,15,'#182e45bc');label('•••',edge+21,top-1);
      tap(edge+21,top,(t-.71)*9);
      if(t>.76){rect(edge-17,top+38,119,35,12,'#f6fbff');label('Export video',edge-17,top+38,13,'#18354f');}
      rect(0,bottom-3,2*edge,4,2,'#ffffff88');rect(-edge,bottom-3,12,12,6,'white');
      rect(0,bottom+18,30,30,15,'#f2f9ff');line([[-4,bottom+12],[6,bottom+18],[-4,bottom+24]],'#18354f',1,[],'#18354f');
    }
  }else{
    const [u,v]=project([focus,0,0]), x=(u-center[0])/scale, y=(v-center[1])/scale;
    const action=t<.12?'+ Add':t<.32?'Person':t<.53?'Track':'Untrack';
    rect(edge,top,86,32,16,t>.53?'#bde3ff':'#f6fbff');label(action,edge,top,13,'#17364e');
    for(const at of [.07,.17,.48])tap(edge,top,(t-at)*10);
    tap(x,y,(t-.26)*9);
    if(t>.31){
      const r=focal/distance/scale;
      const [cx,cy]=project([focus,0,1.62]).map((v,i)=>(v-center[i])/scale);
      const g=ctx.createLinearGradient(cx-.23*r,0,cx+.23*r,0);
      g.addColorStop(0,'#aa87ee');g.addColorStop(.32,'#d0adff');g.addColorStop(1,'#815dcb');
      rect(cx,(cy+y)/2+.12*r,.46*r,y-cy-.15*r,.12*r,g);rect(cx,cy,.48*r,.48*r,.24*r,g);
      if(t>.53)for(const a of [-1,1])for(const b of [-1,1]){
        line([[cx+a*6,cy+b*15],[cx+a*15,cy+b*15],[cx+a*15,cy+b*6]],'white',2);
      }
    }
  }
  ctx.restore();
  return '';
}

export function createGuide({open,close},{axes,axisKey,paintKey,modeName,toggle}) {
  const stage=el('guideScene'), screen=stage.querySelector('.demo-screen');
  const canvas=screen.querySelector('canvas'), ctx=canvas.getContext('2d');
  const reduced=matchMedia('(prefers-reduced-motion: reduce)');
  const pads=stage.querySelector('.demo-pads');
  const knobs=['move','look'].map(id=>{
    const pad=document.createElement('div');
    pad.className='guide-pad'+(id==='look'?' combined':'');
    pad.innerHTML=el(id).innerHTML;
    pads.append(pad);
    return pad.querySelector('.knob');
  });
  let step=0, mode='Z', start=0, frame=0, last=-100, offset=0;
  const keys=axes.map(axis=>{
    const key=axisKey(axis);
    key.onclick=()=>{
      mode=toggle(mode,axis.id);
      updateKeys();
      replay(axis.id==='Y'?.5:0);
    };
    return key;
  });
  el('axisDemo').append(...keys);
  function updateKeys(){
    keys.forEach(key=>paintKey(key,mode));
    el('demoMode').textContent=modeName(mode);
  }
  function tick(now){
    frame=0;
    if(el('guide').hidden || document.hidden || !el('installHelp').hidden || !canvas.clientWidth)return;
    if(!reduced.matches)frame=requestAnimationFrame(tick);
    if(now-last<(step===2?16:32))return;
    last=now;
    const t=reduced.matches ? ([.18,.08,.21,.36,.72][step]+offset)%1 :
      ((now-start)/1000/pages[step][2]+offset)%1;
    const w=canvas.clientWidth,h=canvas.clientHeight,dpr=Math.min(devicePixelRatio,2);
    if(canvas.width!==Math.round(w*dpr)||canvas.height!==Math.round(h*dpr)){
      canvas.width=Math.round(w*dpr);canvas.height=Math.round(h*dpr);
    }
    ctx.setTransform(dpr,0,0,dpr,0,0);
    // Briefly dim the stage at the cut back to the opening shot.
    screen.style.opacity=step===1||step===2||reduced.matches ? '1' :
      String(.55+.45*ease(Math.min(t,1-t)*28));
    const cue=drawStage(ctx,w,h,step,t,mode);
    if(el('demoCue').textContent!==cue)el('demoCue').textContent=cue;
    if(step===0){
      const push=i=>ease((t*3-i)*5)*ease((1-t*3+i)*5)*73;
      knobs[0].style.transform='translateY(-'+push(0)+'%)';
      knobs[1].style.transform='translate('+push(2)+'%,-'+push(1)+'%)';
    }
    if(step===1){
      const tilt=i=>sin(2*PI*Math.max(0,Math.min(1,3*t-i)));
      screen.style.transform='perspective(540px) rotateY('+tilt(0)*32+'deg) rotateX('+tilt(1)*30+'deg) rotateZ('+tilt(2)*12+'deg)';
    }
  }
  function replay(phase=0){
    start=performance.now();offset=phase;last=-100;
    cancelAnimationFrame(frame);frame=requestAnimationFrame(tick);
  }
  function render(){
    stage.dataset.page=step;
    pads.hidden=step>1;
    screen.style.transform='';
    knobs.forEach(knob=>knob.style.transform='');
    el('guideCount').setAttribute('aria-label','Step '+(step+1)+' of '+pages.length);
    el('guideCount').replaceChildren(...pages.map((_,i)=>{
      const dot=document.createElement('i');
      if(i===step)dot.className='current';
      return dot;
    }));
    el('guideTitle').textContent=pages[step][0];
    el('guideText').textContent=pages[step][1];
    el('guideDemo').hidden=step!==2;
    el('prevGuide').hidden=step===0;
    el('installButton').hidden=step!==0;
    el('nextGuide').textContent=step===pages.length-1?'Start shooting':'Next';
    el('skipGuide').hidden=step===pages.length-1;
    if(step===2)updateKeys();
    replay();
  }
  function resume(){
    if(!frame&&!el('guide').hidden){last=-100;frame=requestAnimationFrame(tick);}
  }
  new ResizeObserver(resume).observe(canvas);
  new MutationObserver(resume).observe(el('installHelp'),{attributes:true,attributeFilter:['hidden']});
  document.addEventListener('visibilitychange',resume);
  reduced.addEventListener('change',resume);
  el('prevGuide').onclick=()=>{step--;render();};
  el('nextGuide').onclick=()=>{if(step===pages.length-1)close();else{step++;render();}};
  el('skipGuide').onclick=close;
  el('showGuide').onclick=open;
  return ()=>{step=0;mode='Z';el('guide').hidden=false;render();};
}
