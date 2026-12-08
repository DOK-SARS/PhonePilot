// SPDX-FileCopyrightText: PhonePilot contributors
// SPDX-License-Identifier: GPL-3.0-or-later
import {createGuide} from './guide.js';

const axes = [
  {id:'X', title:'Pitch'},
  {id:'Y', title:'Roll'},
  {id:'Z', title:'Yaw'}
];

const modeName = enabled => enabled ? 'Follow ' + axes.filter(a=>enabled.includes(a.id)).map(a=>a.title).join(', ') : 'Fixed heading';
function toggle(enabled, axis) {
  return axes.map(a => a.id).filter(id => enabled.includes(id) !== (id === axis)).join('');
}

function axisKey(axis) {
  const button = document.createElement('button');
  button.type = 'button';
  button.dataset.axis = axis.id;
  button.title = axis.title + ' follow';
  button.setAttribute('aria-label', 'Follow ' + axis.title);
  button.innerHTML = '<strong>' + axis.title + '</strong><small></small>';
  return button;
}

function paintKey(button, enabled) {
  const on = enabled.includes(button.dataset.axis);
  button.setAttribute('aria-pressed', String(on));
  button.querySelector('small').textContent = on ? 'ON' : 'OFF';
}

export function bindFollow({action, clearAxes, canControl, message}) {
  const bar = document.getElementById('followKeys');
  const label = document.getElementById('followMode');
  const rebase = document.getElementById('rebaseMovement');
  const keys = axes.map(axisKey);
  bar.append(...keys);
  let current = 'Z';
  let busy = false;
  let pending = null;
  let revision = 0;

  function draw(enabled) {
    current = enabled;
    label.textContent = modeName(enabled);
    rebase.hidden = enabled.includes('Z');
    keys.forEach(key => paintKey(key, enabled));
  }

  async function change(enabled, reset = false) {
    if (!canControl() || document.body.classList.contains('recording')) return;
    clearAxes();
    draw(enabled);
    if (busy) {
      pending = {enabled, reset};
      return;
    }
    busy = true;
    try {
      const result = await action('movement_mode', {mode: enabled || 'none', rebase: reset});
      confirmed = result.navigation.axes;
      if (!pending) draw(confirmed);
      if (reset) message('Forward set to the current heading.');
    } catch {
      // The action reports errors. Reconcile even a lost response on the next poll.
      pending = null;
      draw(confirmed);
    } finally {
      revision++;
      busy = false;
      if (pending) {
        const next = pending;
        pending = null;
        await change(next.enabled, next.reset);
      }
    }
  }

  let confirmed = current;
  keys.forEach(key => key.onclick = () => change(toggle(current, key.dataset.axis)));
  rebase.onclick = () => change(current, true);
  draw(current);
  return {
    get revision() { return revision; },
    sync(navigation, pollRevision, recording) {
      for (const key of [...keys, rebase]) key.disabled = recording || typeof navigation?.axes !== 'string';
      if (busy || revision !== pollRevision || typeof navigation?.axes !== 'string') return;
      confirmed = navigation.axes;
      if (confirmed !== current) draw(confirmed);
    }
  };
}

export function bindGuide(options) {
  return createGuide(options, {axes, axisKey, paintKey, modeName, toggle});
}

// Project world directions onto the same right and up axes as the viewfinder.
const axisColors=['#ff8691','#a6de78','#80c1ff'];
export function drawCompass(navigation, strafing){
  const canvas=document.getElementById('travelCompass');
  const pose=navigation?.directions;
  canvas.classList.toggle('ready',Boolean(pose));
  if(!pose)return;
  const {lens, forward, right, camera_right:cameraRight}=pose;
  const cameraUp=[
    cameraRight[1]*lens[2]-cameraRight[2]*lens[1],
    cameraRight[2]*lens[0]-cameraRight[0]*lens[2],
    cameraRight[0]*lens[1]-cameraRight[1]*lens[0]
  ];
  const dot=([x,y,z],axis)=>x*axis[0]+y*axis[1]+z*axis[2];
  const project=vector=>[dot(vector,cameraRight),-dot(vector,cameraUp)];
  const ctx=canvas.getContext('2d');
  ctx.setTransform(canvas.width/112,0,0,canvas.height/112,0,0);
  ctx.clearRect(0,0,112,112);
  ctx.translate(56,56);
  ctx.lineCap='round';ctx.lineJoin='round';
  function line(x,y,toX,toY,color,width){
    ctx.beginPath();ctx.moveTo(x,y);ctx.lineTo(toX,toY);
    ctx.lineWidth=width;ctx.strokeStyle=color;ctx.stroke();
  }
  function disk(x,y,r,fill,border){
    ctx.beginPath();ctx.arc(x,y,r,0,Math.PI*2);
    ctx.fillStyle=fill;ctx.fill();
    if(border){ctx.lineWidth=1.4;ctx.strokeStyle=border;ctx.stroke();}
  }
  function text(value,x,y,color,size){
    ctx.fillStyle=color;ctx.textAlign='center';ctx.textBaseline='middle';
    ctx.font='650 '+size+'px system-ui';ctx.fillText(value,x,y);
  }
  ctx.shadowColor='#081622aa';ctx.shadowBlur=3;
  const ends=[];
  for(let i=0;i<3;i++)for(const sign of [-1,1]){
    const unit=[0,0,0];unit[i]=sign;
    const [x,y]=project(unit);
    // Leave the reticle clear when a world axis points into the view.
    const radius=Math.hypot(x,y);
    if(radius*46<=15)continue;
    // Leave space between the arrowhead and a foreshortened axis label.
    const scale=Math.max(46,23/radius);
    ends.push({i,sign,x:scale*x,y:scale*y,depth:dot(unit,lens)});
  }
  ends.sort((a,b)=>b.depth-a.depth);
  for(const end of ends){
    const color=axisColors[end.i];
    line(0,0,end.x,end.y,color+(end.sign>0?'ba':'48'),end.sign>0?1.8:1);
  }
  for(const {i,sign,x,y} of ends){
    const color=axisColors[i];
    disk(x,y,sign>0?8.6:6.4,sign>0?color:'#1f29368c',sign>0?'#16202a77':color+'bb');
    if(sign>0)text('XYZ'[i],x,y+.4,'#18222c',11);
  }

  ctx.shadowBlur=0;ctx.shadowColor='transparent';
  const aim='#ffffff', move='#ffcf74', ink='#25303a';
  const [x,y]=project(forward);
  const length=Math.min(39,33/Math.max(.001,Math.hypot(x,y)));
  const dx=length*x,dy=length*y,offset=Math.hypot(dx,dy);
  const backward=dot(forward,lens)<0;
  if(offset>=4){
    const head=Math.min(offset,7);
    line(0,0,dx*.8,dy*.8,ink,5);
    line(0,0,dx*.8,dy*.8,move,2.6);
    ctx.save();
    const extent=Math.max(11,offset);
    ctx.translate(dx*extent/offset,dy*extent/offset);ctx.rotate(Math.atan2(dy,dx));
    ctx.beginPath();ctx.moveTo(0,0);ctx.lineTo(-head,-4);ctx.lineTo(-head,4);ctx.closePath();
    ctx.fillStyle=backward?ink:move;ctx.fill();
    ctx.strokeStyle=backward?move:ink;ctx.lineWidth=1.4;ctx.stroke();
    ctx.restore();
  }
  if(strafing){
    const [x,y]=project(right);
    line(0,0,18*x,18*y,move,1.2);text('R',22*x,22*y,move,9);
  }
  disk(0,0,4.2,ink,aim);
  if(offset<4){
    if(backward)text('×',dx,dy,move,11);
    else disk(0,0,2.5,move,ink);
  }
  const pitch=Math.round(Math.asin(Math.max(-1,Math.min(1,forward[2])))*180/Math.PI);
  const direction=offset<4?(backward?'back along the view':'along the view'):
    [dy<=-2.8?'above':dy>=2.8?'below':'',dx<=-2.8?'left':dx>=2.8?'right':''].filter(Boolean).join(' and ')+' of center';
  canvas.setAttribute('aria-label','Forward travel: '+direction+', '+pitch+'° world elevation');
}
