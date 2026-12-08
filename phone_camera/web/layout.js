// SPDX-FileCopyrightText: PhonePilot contributors
// SPDX-License-Identifier: GPL-3.0-or-later
// A host-only preference cookie follows the phone across this Blender host's session ports.
const cookieName = 'phone_camera_pads_v1';
const sides = ['move', 'look'];
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
const defaults = () => ({move:{x:0,y:.83,size:1}, look:{x:1,y:.83,size:1}});

function loadLayout() {
  const fallback = defaults();
  try {
    const entry = document.cookie.split('; ').find(s => s.startsWith(cookieName+'='));
    if (!entry) return fallback;
    const data = JSON.parse(decodeURIComponent(entry.slice(cookieName.length+1)));
    for (const side of sides) {
      const {x,y,size} = data[side];
      if (![x,y,size].every(Number.isFinite)) return defaults();
      fallback[side] = {x:clamp(x,0,1), y:clamp(y,0,1), size:clamp(size,.75,1.35)};
    }
  } catch { return defaults(); }
  return fallback;
}

export function bindPadLayout() {
  const $ = id => document.getElementById(id);
  const frame = $('viewfinder'), editor = $('padEditor');
  let saved = loadLayout(), draft = null, selected = 'move', drag = null;

  function bounds(side) {
    const w=frame.clientWidth, h=frame.clientHeight;
    const config=(draft || saved)[side];
    const edge=clamp(w*.028,12,36);
    const top=Math.max(10,h*.034) + clamp(h*.108,38,48) + clamp(h*.08,30,39) + 22;
    const dock=$('flightBar');
    const bottom=dock.offsetHeight ? dock.offsetTop-9 : h*.78;
    const strip=side==='move' ? $('heightStrip') : $('lensStrip');
    const stripWidth=parseFloat(getComputedStyle(strip).width) || 48;
    const base=clamp(Math.min(w*.158,h*.31),76,155);
    const stripOffset=Math.min(w*.37-stripWidth,Math.max(edge+base+8,w*.265));
    const stripHeight=Math.min(base,Math.max(36,bottom-top));
    const stripX=side==='move' ? stripOffset : w-stripOffset-stripWidth;
    const stripY=top+.83*Math.max(0,bottom-top-stripHeight);
    const size=Math.max(36,Math.min(base*config.size,bottom-top,stripOffset-edge-8));
    const left=side==='move' ? edge : w-stripOffset+8;
    const right=side==='move' ? stripOffset-size-8 : w-edge-size;
    return {size,left,top,dx:Math.max(0,right-left),dy:Math.max(0,bottom-top-size),stripX,stripY,stripHeight};
  }
  function draw() {
    if (!frame.clientWidth || matchMedia('(orientation: portrait)').matches) return;
    for (const side of sides) {
      const b=bounds(side), c=(draft||saved)[side];
      const x=b.left+c.x*b.dx, y=b.top+c.y*b.dy;
      const group=$(side+'Group'), strip=side==='move'?$('heightStrip'):$('lensStrip');
      group.style.left=x+'px'; group.style.top=y+'px';
      group.style.setProperty('--pad',b.size+'px');
      strip.style.left=b.stripX+'px'; strip.style.top=b.stripY+'px'; strip.style.height=b.stripHeight+'px';
    }
  }
  function select(side) {
    selected=side;
    frame.dataset.padSelected=side;
    $('padScale').value=Math.round(draft[side].size*100);
    for(const id of sides) $(id).setAttribute('aria-pressed',String(id===side));
  }
  function close() {
    draft=null; drag=null; editor.hidden=true;
    for(const id of sides) $(id).removeAttribute('aria-pressed');
    delete frame.dataset.padSelected;
    frame.classList.remove('editing-pads');
    for(const el of frame.querySelectorAll('[data-pad-muted]')){
      el.inert=false; delete el.dataset.padMuted;
    }
    draw();
  }
  for(const side of sides) {
    const pad=$(side);
    pad.addEventListener('pointerdown',e=>{
      if(!draft || drag) return;
      e.preventDefault(); select(side); pad.setPointerCapture(e.pointerId);
      drag={id:e.pointerId,side,x:e.clientX,y:e.clientY,start:{...draft[side]}};
    });
    pad.addEventListener('pointermove',e=>{
      if(!draft || drag?.id!==e.pointerId || drag.side!==side) return;
      const b=bounds(side);
      if(b.dx) draft[side].x=clamp(drag.start.x+(e.clientX-drag.x)/b.dx,0,1);
      if(b.dy) draft[side].y=clamp(drag.start.y+(e.clientY-drag.y)/b.dy,0,1);
      draw();
    });
    pad.addEventListener('lostpointercapture',()=>{drag=null;});
  }
  for(const side of sides) $(side).addEventListener('click',()=>{if(draft)select(side);});
  $('padScale').oninput=()=>{draft[selected].size=Number($('padScale').value)/100;draw();};
  $('defaultPads').onclick=()=>{draft=defaults();select(selected);draw();};
  $('cancelPads').onclick=close;
  $('savePads').onclick=()=>{
    const value=encodeURIComponent(JSON.stringify(draft));
    try { document.cookie=cookieName+'='+value+'; Path=/; Max-Age=31536000; SameSite=Strict; Secure'; } catch {}
    saved=draft; close();
  };
  new ResizeObserver(draw).observe(frame);
  return {close, open() {
    draft={move:{...saved.move},look:{...saved.look}};
    for(const el of $('cameraHud').children){
      if(el===editor || el.matches('.controls') || el.inert)continue;
      el.dataset.padMuted='';el.inert=true;
    }
    editor.hidden=false; frame.classList.add('editing-pads'); select('move');draw();
  }};
}
