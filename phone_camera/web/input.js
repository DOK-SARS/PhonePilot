// SPDX-FileCopyrightText: PhonePilot contributors
// SPDX-License-Identifier: GPL-3.0-or-later
export function bindPad(element, onChange, allowed=()=>true) {
  let pointer = null;
  const knob = element.querySelector('.knob');
  const reset = () => { pointer = null; knob.style.transform = ''; element.classList.remove('engaged'); onChange(0, 0); };
  function move(e) {
    if(e.pointerId !== pointer) return;
    e.preventDefault();if(!allowed()){reset();return;}
    const r=element.getBoundingClientRect(), radius=r.width*.34;
    let x=(e.clientX-r.left-r.width/2)/radius, y=-(e.clientY-r.top-r.height/2)/radius;
    const n=Math.hypot(x,y); if(element.dataset.square==='true'){x=Math.max(-1,Math.min(1,x));y=Math.max(-1,Math.min(1,y));}else if(n>1){x/=n;y/=n;}
    knob.style.transform=`translate(${x*radius}px,${-y*radius}px)`;onChange(x,y);
  }
  element.addEventListener('pointerdown',e=>{if(pointer!==null||!allowed())return;e.preventDefault();pointer=e.pointerId;element.classList.add('engaged');element.setPointerCapture(pointer);move(e);});
  element.addEventListener('pointermove',move);
  for(const kind of ['pointerup','pointercancel','lostpointercapture']) element.addEventListener(kind,e=>{if(e.pointerId===pointer)reset();});
  return reset;
}

// Prefer an outward drag. Near an edge, offer a reachable side step instead.
function lockTarget(element, rect, dx, dy) {
  const safe = getComputedStyle(element.closest('#camera-app'));
  const left = parseFloat(safe.paddingLeft) + 24;
  const right = innerWidth - parseFloat(safe.paddingRight) - 24;
  const top = Math.max(parseFloat(safe.paddingTop),parseFloat(safe.getPropertyValue('--gesture-top'))||0) + 24;
  const bottom = innerHeight - Math.max(parseFloat(safe.paddingBottom),parseFloat(safe.getPropertyValue('--gesture-bottom'))||0) - 24;
  const cx = rect.left + rect.width/2, cy = rect.top + rect.height/2;
  const distance = Math.hypot(dx,dy);
  const reach = Math.max(rect.width/2 + 26,distance + 40) / distance;
  const clamp = (value,min,max)=>Math.min(max,Math.max(min,value));
  let x = clamp(cx + dx*reach,left,right);
  let y = clamp(cy - dy*reach,top,bottom);
  const fingerX = cx+dx, fingerY = cy-dy;
  if(Math.hypot(x-fingerX,y-fingerY)<34){
    if(Math.abs(dx)>Math.abs(dy)){
      y=clamp(fingerY+(fingerY>(top+bottom)/2?-46:46),top,bottom);
    }else{
      x=clamp(fingerX+(fingerX>(left+right)/2?-46:46),left,right);
    }
  }
  return {x:x-cx,y:cy-y,startX:dx,startY:dy};
}

export function bindMovePad(element,onChange,onLock,onHint,allowed=()=>true,onStop=()=>{}){
 let pointer=null,x=0,y=0,armed=false,timer=null,target=null,last=null,locked=false,unlockPress=null;
 const knob=element.querySelector('.knob');
 const disarm=()=>{clearTimeout(timer);timer=null;armed=false;target=null;last=null;};
 const reset=()=>{disarm();pointer=null;locked=false;unlockPress=null;x=y=0;knob.style.transform='';element.classList.remove('engaged');onChange(0,0);onLock(false);onHint(false,false,0,0);};
 function update(e){
  const r=element.getBoundingClientRect();
  const dx=e.clientX-r.left-r.width/2,dy=r.top+r.height/2-e.clientY;
  const n=Math.hypot(dx,dy),radius=r.width*.34;
  if(target){
    const gap=Math.hypot(dx-target.x,dy-target.y);
    const travelX=target.x-target.startX, travelY=target.y-target.startY;
    const progress=((dx-target.startX)*travelX+(dy-target.startY)*travelY)/(travelX**2+travelY**2);
    const offset=Math.hypot(dx-target.startX-progress*travelX,dy-target.startY-progress*travelY);
    // Sliding into a displaced lock must not steer the camera towards the icon.
    if(gap<=(armed?23:17) || (!armed && progress>=-.2 && progress<1 && offset<=16)){
      armed=gap<=(armed?23:17);
      onHint(true,armed,x,y,target);
      return;
    }
    disarm();
  }
  x=dx/Math.max(radius,n);y=dy/Math.max(radius,n);
  knob.style.transform=`translate(${x*radius}px,${-y*radius}px)`;onChange(x,y);
  last={dx,dy};
  if(n<Math.min(20,radius*.65))disarm();
  else if(!timer)timer=setTimeout(()=>{
    timer=null;
    if(pointer===null||!allowed()||!last)return;
    target=lockTarget(element,element.getBoundingClientRect(),last.dx,last.dy);
    onHint(true,false,x,y,target);
  },650);
  onHint(false,false,x,y);
 }
 function move(e){if(e.pointerId!==pointer)return;e.preventDefault();if(!allowed()){reset();return;}if(unlockPress){if(Math.hypot(e.clientX-unlockPress.x,e.clientY-unlockPress.y)<8)return;unlockPress=null;}update(e);}
 element.addEventListener('pointerdown',e=>{if(pointer!==null||!allowed())return;e.preventDefault();const stopping=locked;reset();pointer=e.pointerId;element.setPointerCapture(pointer);element.classList.add('engaged');if(stopping){unlockPress={x:e.clientX,y:e.clientY};onStop();}else update(e);});
 element.addEventListener('pointermove',move);
 element.addEventListener('pointerup',e=>{if(e.pointerId!==pointer)return;const r=element.getBoundingClientRect();const inside=target&&Math.hypot(e.clientX-r.left-r.width/2-target.x,r.top+r.height/2-e.clientY-target.y)<=23;if(armed&&inside&&allowed()){pointer=null;locked=true;disarm();element.classList.remove('engaged');onLock(true);onHint(false,false,x,y);}else reset();});
 for(const event of ['pointercancel','lostpointercapture'])element.addEventListener(event,e=>{if(e.pointerId===pointer)reset();});
 window.addEventListener('resize',()=>{if(pointer!==null)reset();});
 return reset;
}

export function bindHold(element, onChange) {
  let id=null;
  const reset=()=>{id=null;onChange(false);};
  element.addEventListener('pointerdown',e=>{if(id!==null)return;e.preventDefault();id=e.pointerId;element.setPointerCapture(id);onChange(true);});
  for(const kind of ['pointerup','pointercancel','lostpointercapture'])element.addEventListener(kind,e=>{if(e.pointerId===id)reset();});
  return reset;
}

// Relative lens drag has no inertia: stationary fingers never keep zooming.
// Height is intentionally a rate command; it returns to zero on release.
export function bindLensControl(element,{vertical=false,height=()=>{},getLens,setLens,allowed=()=>true}){
  let pointer=null,last=0;
  const reset=()=>{pointer=null;element.classList.remove('engaged');height(0);};
  element.addEventListener('pointerdown',e=>{
    if(pointer!==null||!allowed())return;
    e.preventDefault();pointer=e.pointerId;last=vertical?-e.clientY:e.clientX;
    element.setPointerCapture(pointer);element.classList.add('engaged');
    // Touch down never jumps focal length to the touch position.
    if(!vertical){const r=element.getBoundingClientRect();height(Math.max(-1,Math.min(1,(r.top+r.height/2-e.clientY)/49.3)));}
  });
  element.addEventListener('pointermove',e=>{
    if(e.pointerId!==pointer)return;
    e.preventDefault();if(!allowed()){reset();return;}
    const coordinate=vertical?-e.clientY:e.clientX,delta=coordinate-last;last=coordinate;
    if(delta)setLens(Math.max(12,Math.min(100,getLens()+delta*.15)));
    if(!vertical){const r=element.getBoundingClientRect();height(Math.max(-1,Math.min(1,(r.top+r.height/2-e.clientY)/49.3)));}
  });
  for(const kind of ['pointerup','pointercancel','lostpointercapture'])element.addEventListener(kind,e=>{if(e.pointerId===pointer)reset();});
  element.addEventListener('keydown',e=>{
    if(!allowed()||!['ArrowUp','ArrowDown','ArrowLeft','ArrowRight'].includes(e.key))return;
    e.preventDefault();setLens(Math.max(12,Math.min(100,getLens()+(['ArrowUp','ArrowRight'].includes(e.key)?1:-1)*(e.shiftKey?1:.1))));
  });
  return reset;
}

export function bindHeightStrip(element,onChange,allowed=()=>true){
  let pointer=null;
  const thumb=element.querySelector('.height-thumb');
  const update=v=>{thumb.style.transform=`translateY(${-v*32}px)`;onChange(v);element.setAttribute('aria-valuenow',Math.round(v*100));};
  const reset=()=>{pointer=null;element.classList.remove('engaged');update(0);};
  const move=e=>{if(e.pointerId!==pointer)return;e.preventDefault();if(!allowed()){reset();return;}const r=element.getBoundingClientRect();update(Math.max(-1,Math.min(1,(r.top+r.height/2-e.clientY)/49.3)));};
  element.addEventListener('pointerdown',e=>{if(pointer!==null||!allowed())return;pointer=e.pointerId;element.setPointerCapture(pointer);element.classList.add('engaged');move(e);});
  element.addEventListener('pointermove',move);
  for(const kind of ['pointerup','pointercancel','lostpointercapture'])element.addEventListener(kind,e=>{if(e.pointerId===pointer)reset();});
  return reset;
}

export function lensRuler(canvas,vertical=false){
  let value=15;
  function draw(){
    const r=canvas.getBoundingClientRect();if(!r.width||!r.height)return;
    const dpr=Math.min(devicePixelRatio||1,3);canvas.width=Math.round(r.width*dpr);canvas.height=Math.round(r.height*dpr);
    const c=canvas.getContext('2d');c.scale(dpr,dpr);c.font='10px system-ui';c.textAlign=vertical?'right':'center';
    for(let n=12;n<=100;n++){
      const major=n%5===0||n===12,position=(vertical?r.height:r.width)/2+(n-value)*5*(vertical?-1:1);
      if(position < -20 || position>(vertical?r.height:r.width)+20)continue;
      c.strokeStyle=Math.abs(n-value)<.25?'#9ed9ff':major?'#f4f8fc':'#b3c4d0';c.lineWidth=1;
      c.beginPath();
      if(vertical){c.moveTo(2,position);c.lineTo(major?12:7,position);if(major&&position>=8&&position<=r.height-4){c.fillStyle='#f4f8fc';c.fillText(String(n),r.width-3,position+3);}}
      else{c.moveTo(position,2);c.lineTo(position,major?15:9);if(major){c.fillStyle='#f4f8fc';c.fillText(String(n),position,29);}}
      c.stroke();
    }
    c.strokeStyle='#86e0ff';c.lineWidth=2;c.beginPath();
    if(vertical){c.moveTo(0,r.height/2);c.lineTo(r.width,r.height/2);}else{c.moveTo(r.width/2,0);c.lineTo(r.width/2,18);}c.stroke();
  }
  new ResizeObserver(draw).observe(canvas);
  return v=>{value=v;draw();};
}
