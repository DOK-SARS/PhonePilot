// SPDX-FileCopyrightText: PhonePilot contributors
// SPDX-License-Identifier: GPL-3.0-or-later
// Compare the phone's orientation with the grip established at calibration.
const rad=Math.PI/180;
const mul=(a,b)=>[a[0]*b[0]-a[1]*b[1]-a[2]*b[2]-a[3]*b[3],a[0]*b[1]+a[1]*b[0]+a[2]*b[3]-a[3]*b[2],a[0]*b[2]-a[1]*b[3]+a[2]*b[0]+a[3]*b[1],a[0]*b[3]+a[1]*b[2]-a[2]*b[1]+a[3]*b[0]];
export function orientationQuaternion(alpha,beta,gamma){
 const q=(v,axis)=>{const r=[Math.cos(v*rad/2),0,0,0];r[axis]=Math.sin(v*rad/2);return r;};
 return mul(mul(q(alpha,3),q(beta,1)),q(gamma,2));
}
export function aimAngles(q){
 const [w,x,y,z]=q,fx=-2*(x*z+w*y),fy=2*(w*x-y*z),fz=-(1-2*(x*x+y*y));
 return {yaw:Math.hypot(fx,fy)>.08?Math.atan2(fx,fy):null,pitch:Math.asin(Math.max(-1,Math.min(1,fz)))};
}
export const wrapAngle=v=>Math.atan2(Math.sin(v),Math.cos(v));
function horizonAngle([w,x,y,z]){
 // World-up projected onto the device's image plane. At the zenith the
 // horizon is undefined; keep the last reliable value until it reappears.
 const rightZ=2*(x*z-w*y), upZ=2*(y*z+w*x);
 return Math.hypot(rightZ,upZ)>.12?Math.atan2(rightZ,upZ):null;
}
function relativeRoll(angle,origin){
 const delta=wrapAngle(angle-origin);
 const gain=Math.max(0,Math.min(1,Math.abs(delta)/rad-1));
 return delta*gain;
}
export function createMotion(notify){
 let enabled=false,held=false,latest=null,neutral=null,lastEvent=0,lastYaw=null,yaw=0,session=0;
 let generation=0;
 let rollOrigin=null,roll=0,levelLocked=false;
 const api={sensitivity:1,
  async enable(){
   const attempt=++generation;
   if(!globalThis.isSecureContext)throw Error('Motion needs a trusted HTTPS connection. Scan the pairing code in Blender.');
   const Device=globalThis.DeviceOrientationEvent;
   if(!Device)throw Error('Motion controls are unavailable in this browser. Use the right stick to look around.');
   if(typeof Device.requestPermission==='function'&&await Device.requestPermission()!=='granted')throw Error('Motion access was denied. Use the right stick or enable motion in Safari.');
   if(attempt!==generation)return;
   enabled=true;held=false;neutral=null;latest=null;lastEvent=0;levelLocked=false;
   // Some browsers grant permission but never deliver a sensor reading.
   const deadline=performance.now()+1800;
   while(attempt===generation && latest===null && performance.now()<deadline){
    await new Promise(resolve=>setTimeout(resolve,40));
   }
   if(attempt===generation && latest===null){
    api.disable();
    throw Error('No motion signal. Touch sticks are ready.');
   }
  },
  disable(){generation++;enabled=false;held=false;neutral=null;latest=null;},
  calibrate(){
   if(!latest||performance.now()-lastEvent>500)throw Error('Enable motion and wait for a sensor reading.');
   if(latest.yaw===null)throw Error('Hold your phone upright like a camera, then tap Recenter.');
   neutral={...latest};held=false;
  },
  hold(value){
   held=false;
   if(!value||!enabled)return;
   if(!neutral){notify('Tap Recenter to set your grip.');return;}
   if(!latest||performance.now()-lastEvent>350||latest.yaw===null){notify('Hold the phone steady and try again.');return;}
   held=true;neutral={...latest};lastYaw=latest.yaw;yaw=0;session++;
   rollOrigin=latest.bank;roll=0;
  },
  toggleLevel(){
   if(!held)return;
   levelLocked=!levelLocked;
   roll=0;
   rollOrigin=latest.bank;
  },
  get levelLocked(){return levelLocked;},
  sample(){
   if(!enabled||!held||!neutral)return null;
   if(performance.now()-lastEvent>350){held=false;notify('Motion signal lost. Tap Recenter to resume.');return null;}
   const dz=v=>Math.sign(v)*Math.max(0,Math.abs(v)-.35*rad);
   // Keep accumulating physical turns. Only wrap the outgoing heading, after applying gain.
   const heading=wrapAngle(dz(yaw)*api.sensitivity);
   return {session,roll,yaw:heading,pitch:Math.max(-Math.PI/2,Math.min(Math.PI/2,dz(latest.pitch-neutral.pitch)*api.sensitivity))};
  },
  get enabled(){return enabled;},
  get active(){return held;}
 };
 window.addEventListener('deviceorientation',e=>{
  if(!enabled||!Number.isFinite(e.alpha)||!Number.isFinite(e.beta)||!Number.isFinite(e.gamma))return;
  const q=orientationQuaternion(e.alpha,e.beta,e.gamma);
  latest={...aimAngles(q),bank:horizonAngle(q)};lastEvent=performance.now();
  if(held&&!levelLocked&&latest.bank!==null){
   rollOrigin??=latest.bank;
   roll=relativeRoll(latest.bank,rollOrigin);
  }
  if(held&&latest.yaw!==null){if(lastYaw!==null)yaw+=wrapAngle(latest.yaw-lastYaw);lastYaw=latest.yaw;}
 });
 const rotated=()=>{if(held)return;neutral=null;};
 window.addEventListener('orientationchange',rotated);screen.orientation?.addEventListener('change',rotated);
 return api;
}
