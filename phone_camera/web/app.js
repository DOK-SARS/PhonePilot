// SPDX-FileCopyrightText: PhonePilot contributors
// SPDX-License-Identifier: GPL-3.0-or-later
// PhonePilot portions only; embedded third-party icons retain their notices in LUCIDE-LICENSE.txt.
import {drawCompass, bindFollow, bindGuide} from './follow.js';
import {bindPad,bindMovePad,bindLensControl,bindHeightStrip,lensRuler} from './input.js';
import {createMotion} from './motion.js';
import {createControl} from './control.js';
import {bindStudio} from './studio.js';
import {bindPadLayout} from './layout.js';
import {bindExport} from './export.js';
import {bindGlass} from './glass.js';
const glass = bindGlass();
const $=id=>document.getElementById(id);
let token=new URLSearchParams(location.hash.slice(1)).get('token')||new URLSearchParams(location.search).get('pair')||'';
try{if(token)localStorage.setItem('camera-pairing',token);else token=localStorage.getItem('camera-pairing')||'';}catch{}
if(token){
 document.querySelector('link[rel=manifest]').href='/manifest.webmanifest?pair='+encodeURIComponent(token);
 // Keep a complete launch address even when this tab recovered its token from storage.
 const launch=new URL(location.href);launch.searchParams.delete('pair');launch.hash=new URLSearchParams({token}).toString();history.replaceState(null,'',launch);
}
const client=(globalThis.crypto?.randomUUID?.()||`client-${Date.now()}-${Math.random()}`);
window.studioClient=client;
let seq=0,owner=false,speed=1,paused=true,status=null,lastStatus=0,rtt=0,lastNotice='';
let connected=false, cleanPreview=false, accessProblem='', recoveryPending=false, releasePending=false;
let accessEpoch=0;
const axes=[0,0,0,0,0],resets=[];
let zoomDesired=null,zoomDragging=false;
let zoomRate=0,combined=false,lastInputTime=performance.now(),messageTimer;
let lockId=null,reviewPending=false,previousState=null,recordRequest=null;
const drawVertical=lensRuler($('verticalRuler'),true);
const portrait=matchMedia('(orientation: portrait)');
let preferGyro=true, sensorBusy=false, resumeAfterGuide=false;
let gripPending=false, resumeGyro=false, wasWatching=false, followAfterWatch=false;
function overlays(){return portrait.matches || gripPending || ['settings','padEditor','guide','galleryPanel','tablePanel','installHelp','exportPanel','framingOptions'].some(id=>!$(id).hidden);}
function canControl(){return owner&&!exportBusy()&&performance.now()-lastStatus<1200&&!paused&&!document.hidden&&status?.state!=='playback'&&status?.studio?.mode==='shoot'&&!status?.studio?.reviewing&&!overlays();}
function manualAllowed(){return !combined&&canControl();}
const headers={'Authorization':`Bearer ${token}`,'Content-Type':'application/json'};
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
const health={input_rtt_ms:0,input_rtt_max_ms:0,status_rtt_ms:0,loop_gap_ms:0,loop_gap_max_ms:0,preview_failures:0,input_failures:0,status_failures:0,control_rtt_ms:0,clock_bound_ms:0,clock_correction_ms:0,expired_inputs:0,buffered_skips:0};
const healthEvents=[];
let lastInputAck=0,lastHealthReport=0,reportBusy=false;
function healthEvent(event){healthEvents.push({event,at:performance.now()});if(healthEvents.length>40)healthEvents.shift();}
function reportHealth(){
  const now=performance.now();if(reportBusy||now-lastHealthReport<3000||!owner)return;
  lastHealthReport=now;reportBusy=true;const events=healthEvents.splice(0,12);
  const abort=new AbortController(),timer=setTimeout(()=>abort.abort(),2000);
  fetch('/api/diagnostics',{method:'POST',headers,signal:abort.signal,body:JSON.stringify({client,metrics:health,events:events.map(e=>({event:e.event,age_ms:now-e.at}))})})
    .then(r=>{if(!r.ok)throw Error('diagnostic report');})
    .catch(()=>{healthEvents.unshift(...events);healthEvents.splice(40);})
    .finally(()=>{clearTimeout(timer);reportBusy=false;});
}
let messageFull='',messagePersistent=false,messageGroup='';
function clearMessage(group){if(group&&messageGroup!==group)return;clearTimeout(messageTimer);messageFull='';messagePersistent=false;messageGroup='';$('message').classList.remove('visible');}
function message(text,persistent=false,group=''){
 messageGroup=group;
 const compact=/Control restored/.test(text)?'Control restored':/Preview delayed/.test(text)?'Preview delayed':/Control connection lost|Control.*interrupted/.test(text)?'Connection lost · Camera stopped':text;
 if(text===messageFull&&persistent===messagePersistent)return;
 $('message').title=text;$('message').classList.remove('expanded');$('message').setAttribute('aria-expanded','false');
 messageFull=text;messagePersistent=persistent;$('message').textContent=compact;$('message').dataset.compact=compact;
 $('message').classList.add('visible');clearTimeout(messageTimer);
 if(!persistent)messageTimer=setTimeout(()=>$('message').classList.remove('visible'),3500);
}
let settingsBusy=false,settingsBaseline='',settingsDraft=null;
const settingsValues=()=>({speed:+$('moveSpeed').value,turn_rate:+$('turnRate').value,deadzone:+$('deadzone').value,move_tau:+$('moveTau').value,rot_tau:+$('rotTau').value});
const settingsSnapshot=()=>JSON.stringify({...settingsValues(),tilt:+$('tiltRange').value});
function settingsAvailability(){
 document.querySelectorAll('#settings input').forEach(el=>el.disabled=settingsBusy||!owner);
 for(const id of ['restoreDefaults','saveStart','editPads'])$(id).disabled=settingsBusy||!owner;
 $('closeSettings').disabled=false;$('showGuide').disabled=false;
 $('settings').setAttribute('aria-busy',String(settingsBusy));
}
async function commitSettings(){
 if(settingsBusy)return false;
 if(settingsSnapshot()===settingsBaseline)return true;
 settingsBusy=true;settingsAvailability();$('settingsError').hidden=true;
 const values=settingsValues(),tilt=+$('tiltRange').value;
 try{
  await action('settings',values);
  if(status)status.settings={...status.settings,...values};
  motion.sensitivity=tilt;settingsBaseline=settingsSnapshot();settingsDraft=null;return true;
 }catch(e){$('settingsErrorText').textContent='Take control, then close Settings to retry.';$('settingsError').title=e.message;$('settingsError').hidden=false;return false;}
 finally{settingsBusy=false;settingsAvailability();}
}
async function closeSettings(){
 $('settings').hidden=true;
 if(settingsBusy)return true;
 if(settingsSnapshot()!==settingsBaseline){settingsDraft=JSON.parse(settingsSnapshot());void commitSettings().then(ok=>{if(!ok)message('Settings could not be applied. Take control and retry in Settings.');});}
 return true;
}
function showSettings(){
 zero();$('settings').hidden=false;
 if(settingsBusy||settingsDraft){settingOutputs();settingsAvailability();return;}
 for(const [id,key] of Object.entries({moveSpeed:'speed',turnRate:'turn_rate',deadzone:'deadzone',moveTau:'move_tau',rotTau:'rot_tau'})){
  if(Number.isFinite(status?.settings?.[key]))$(id).value=status.settings[key];
 }$('tiltRange').value=motion.sensitivity;settingsBaseline=settingsSnapshot();$('settingsError').hidden=true;settingOutputs();settingsAvailability();
}
$('message').onclick=()=>{const expanded=$('message').classList.toggle('expanded');$('message').setAttribute('aria-expanded',String(expanded));$('message').textContent=expanded?messageFull:$('message').dataset.compact;clearTimeout(messageTimer);if(!messagePersistent&&!expanded)messageTimer=setTimeout(()=>$('message').classList.remove('visible'),3500);};

const motion=createMotion(text=>{message(text,false,'sensor');if(text.includes('Motion signal lost'))healthEvent('sensor_stale');});
const control=createControl({token,client,diagnostic(m){if(m.expired)health.expired_inputs++;else if(m.buffered)health.buffered_skips++;else Object.assign(health,m);reportHealth();},ack(ms){rtt=ms;lastInputAck=performance.now();health.input_rtt_ms=ms;health.input_rtt_max_ms=Math.max(health.input_rtt_max_ms,ms);reportHealth();},fault(){health.input_failures++;healthEvent('input_error');interruptControl('Control connection lost');}});
async function api(path,data){
  const begin=performance.now(),abort=new AbortController(),timer=setTimeout(()=>abort.abort(),1800);
  try{
    const response=await fetch(path,{headers,method:data?'POST':'GET',body:data?JSON.stringify(data):undefined,signal:abort.signal,cache:'no-store'});
    const body=await response.json();rtt=performance.now()-begin;
    if(path==='/api/input'){health.input_rtt_ms=rtt;health.input_rtt_max_ms=Math.max(health.input_rtt_max_ms,rtt);if(response.ok)lastInputAck=performance.now();}
    if(path==='/api/status')health.status_rtt_ms=rtt;
    if(!response.ok){const error=new Error(body.error||`HTTP ${response.status}`);error.httpStatus=response.status;throw error;}return body;
  }finally{clearTimeout(timer);}
}
async function action(name,extra={}){
  try{
    if (!['claim','release','cancel_export'].includes(name) && (!owner || paused)) throw Error('Tap Take Control first.');
    const result=await api('/api/action',{client,id:`${client}-${Date.now()}-${Math.random()}`,action:name,...extra});
    return result;
  }catch(e){message(e.message);throw e;}
}
function clearAxes(){axes.fill(0);zoomRate=0;zoomDesired=null;zoomDragging=false;resets.forEach(reset=>reset());}
function zero(){if(motion.active)healthEvent('gyro_paused');motion.hold(false);clearAxes();syncControls();}
const framingChoices = [...document.querySelectorAll('[data-framing]')];
const framingRestartHint = 'Save your project, restart Blender, then scan the new code to enable aspect ratios.';
let framingBusy = false;
function showFramingOptions(show) {
  $('framingOptions').hidden = !show;
  $('framingButton').setAttribute('aria-expanded', String(show));
}
function updateFraming() {
  const framing = status?.framing;
  const button = $('framingButton');
  if (!framing) {
    button.disabled = !status;
    $('framingValue').textContent = status ? 'Restart' : '—';
    button.title = status ? framingRestartHint : 'Reading aspect ratio';
    button.setAttribute('aria-label', status ? 'Show restart instructions' : 'Reading aspect ratio');
    showFramingOptions(false);
    return;
  }
  button.disabled = !owner || paused || exportBusy() ||
    status.state === 'recording' || status.studio?.mode !== 'shoot' || status.studio?.reviewing || framingBusy;
  $('framingValue').textContent = framing.label;
  button.title = 'Current aspect ratio ' + framing.label;
  button.setAttribute('aria-label', 'Change aspect ratio, currently ' + framing.label);
  button.querySelector('.frame-shape').dataset.shape = framing.ratio > 1.01 ? 'wide' : framing.ratio < .99 ? 'tall' : 'square';
  for (const choice of framingChoices) choice.setAttribute('aria-pressed', String(choice.dataset.framing === framing.preset));
  if (button.disabled) showFramingOptions(false);
}
$('framingButton').onclick = () => {
  if (!status?.framing) {
    message(framingRestartHint, true, 'framing');
    return;
  }
  const show = $('framingOptions').hidden;
  if (show) zero();
  showFramingOptions(show);
};
for (const choice of framingChoices) choice.onclick = async () => {
  framingBusy = true;
  updateFraming();
  try {
    const result = await action('set_framing', {preset: choice.dataset.framing});
    if (status) status.framing = result.framing;
  } catch {
    // action displays the server error.
  } finally {
    framingBusy = false;
    updateFraming();
  }
};
document.addEventListener('pointerdown', event => {
  if (!$('framingControl').contains(event.target)) showFramingOptions(false);
});
document.addEventListener('keydown', event => {
  if (event.key === 'Escape' && !$('framingOptions').hidden) {
    showFramingOptions(false);
    $('framingButton').focus();
  }
});
function syncControls(){
  const watching=!!status?.studio?.target;
  if(watching!==wasWatching){
    wasWatching=watching;
    if(watching){followAfterWatch=motion.active;motion.hold(false);}
    else {
      if(followAfterWatch && motion.enabled && canControl())try{motion.calibrate();motion.hold(true);}catch(e){message(e.message,false,'sensor');}
      followAfterWatch=false;
    }
  }
  const next=motion.enabled||watching;
  const layoutChanged=next!==combined;
  if(layoutChanged){axes.fill(0);zoomRate=0;resets.forEach(reset=>reset());combined=next;}
  $('manualStrips').hidden=combined;document.body.dataset.control=combined?'combined':'sticks';
  $('look').dataset.square=String(combined);$('look').classList.toggle('combined',combined);

  $('look').setAttribute('aria-label',combined?'Height and zoom pad. Slide up to rise or right to zoom in.':'Look stick');
  const gyroButton=$('motionEnable');
  gyroButton.disabled=watching || sensorBusy;
  gyroButton.setAttribute('aria-pressed',String(motion.active));
  $('motionEnableLabel').textContent=sensorBusy?'Starting…':motion.active?'Gyro':motion.enabled?'Recenter':'Use gyro';
  gyroButton.setAttribute('aria-label',motion.active?'Pause gyro':$('motionEnableLabel').textContent);
  renderIcon($('motionIcon'),motion.active?'pause':motion.enabled?'rotate-ccw':'smartphone');
  $('gyroMode').setAttribute('aria-pressed',String(motion.enabled));
  $('touchMode').setAttribute('aria-pressed',String(!motion.enabled));
  $('gyroMode').disabled=sensorBusy||watching||!owner;
  $('touchMode').disabled=sensorBusy||watching||!owner;
  $('tiltRange').parentElement.hidden=!motion.enabled;
  $('turnRate').parentElement.hidden=motion.enabled;
  $('levelLock').hidden=watching||!motion.active||!owner;
  $('gyroTools').hidden=$('levelLock').hidden;
  $('levelLock').setAttribute('aria-pressed',String(motion.levelLocked));
  $('levelLock').textContent=motion.levelLocked?'Unlock horizon':'Lock horizon';
  if(layoutChanged)glass.redraw();

  $('hint').textContent=lockId?'Holding movement · '+$('followMode').textContent:watching?'Tracking subject':motion.active?'Motion active':combined?'Motion paused':'Touch controls';
}
function interruptControl(reason){
  if (!paused || recoveryPending) accessEpoch++;
  resumeAfterGuide=false;motion.disable();
  followAfterWatch=false;paused=true; cleanPreview=false; accessProblem=reason;
  control.stop(); zero(); updateRecovery();
}
async function safetyRelease(preview=false){
  if (releasePending) return;
  const relinquish=owner;
  accessEpoch++;
  resumeAfterGuide=false;motion.disable();
  followAfterWatch=false;paused=true; cleanPreview=preview; accessProblem=''; owner=false;
  releasePending=relinquish; control.stop(); zero(); updateRecovery();
  if (preview) clearMessage();
  if (!relinquish) return;
  const abort=new AbortController(), timer=setTimeout(()=>abort.abort(),2000);
  try {
    const response=await fetch('/api/action',{method:'POST',headers,keepalive:true,signal:abort.signal,
      body:JSON.stringify({client,id:`release-${client}-${Date.now()}`,action:'release'})});
    if (!response.ok) throw Error('Release not confirmed');
  } catch { cleanPreview=false; accessProblem='Check your connection and try releasing control again.'; }
  finally { clearTimeout(timer); releasePending=false; updateRecovery(); }
}
const resetMove=bindMovePad($('move'),(x,y)=>{axes[0]=x;axes[1]=y;},value=>{
 lockId=value?`${client}-lock-${Date.now()}-${Math.random()}`:null;
 $('moveGroup').classList.toggle('locked',!!lockId);
 $('stopMove').hidden=!lockId;
},(visible,armed,x,y,target)=>{
 const hint=$('lockHint');hint.hidden=!visible;
 hint.classList.toggle('armed',armed);hint.title=armed?'Release to keep moving':'Drag into the lock and release to keep moving';
 if(target){const r=$('move').getBoundingClientRect();hint.style.left=(r.left+r.width/2+target.x)+'px';hint.style.top=(r.top+r.height/2-target.y)+'px';}
 $('move').setAttribute('aria-label',lockId?'Movement locked. Tap to stop.':'Move stick');
},canControl,()=>{action('halt_move').catch(()=>{});});
resets.push(resetMove);
$('stopMove').onclick=()=>{
  if(!lockId || !canControl())return;
  resetMove();
  action('halt_move').catch(()=>{});
};
resets.push(bindPad($('look'),(x,y)=>{
  if(combined){axes[2]=y;axes[3]=axes[4]=0;zoomRate=Math.sign(x)*Math.max(0,(Math.abs(x)-.28)/.72);if(!zoomRate)zoomDesired=null;}
  else{axes[3]=x;axes[4]=y;}
},canControl));
resets.push(bindLensControl($('lensStrip'),{vertical:true,getLens:()=>zoomDesired??status?.lens_mm??15,setLens:v=>{zoomDesired=v;drawVertical(v);$('lensStrip').setAttribute('aria-valuenow',v.toFixed(1));},allowed:manualAllowed}));
resets.push(bindHeightStrip($('heightStrip'),v=>{axes[2]=v;},manualAllowed));
const speeds=[0.5,1,1.5,2];
$('speedCycle').onclick=()=>{
  speed=speeds[(speeds.indexOf(speed)+1)%speeds.length];
  $('speedCycle').textContent=speed+'×';
  $('speedCycle').setAttribute('aria-label',`Move speed ${speed} ×. Tap to change.`);
};
const exportBusy=()=>!!status?.export&&['queued','preparing','rendering','cancelling'].includes(status.export.state);
async function recoverControl(){
  if ($('claim').disabled || recoveryPending) return;
  const epoch=accessEpoch;
  recoveryPending=true; zero(); updateRecovery();
  let sensorHint='';
  try {
    // Request sensor permission inside the tap, before waiting on the network.
    if(preferGyro){
      try{await motion.enable();}
      catch(e){sensorHint=e.message;}
    }
    if(epoch!==accessEpoch || !connected || document.hidden || portrait.matches)return;
    await action('claim',{mode:'shoot'});
    owner=true;
    if(epoch!==accessEpoch || document.hidden || portrait.matches){
      await safetyRelease();
      return;
    }
    accessEpoch++;
    seq=0; paused=false; cleanPreview=false; accessProblem='';
    if(motion.enabled && !status?.studio?.target && canControl())startFollowing();
    if(sensorHint)message(sensorHint,false,'sensor');
  } catch(e) { accessProblem=e.message; }
  finally {
    if(paused)motion.disable();
    recoveryPending=false; syncControls(); updateRecovery();
  }
}
$('claim').onclick=recoverControl;
$('release').onclick=()=>safetyRelease(true);
$('mode').onclick=()=>exportUI.open();
function updateRecovery(){
  drawOrientation();
  const busy=exportBusy(), other=status?.owner && status.owner!==client;
  const need=!owner || paused || studioUI.needsResume();
  const state=!connected?'offline':!need?'active':cleanPreview?'preview':'waiting';
  const locked=state!=='active';
  document.body.dataset.access=state;
  document.body.classList.toggle('exporting',busy);
  $('cameraHud').inert=locked || portrait.matches || gripPending;
  $('accessGate').hidden=!locked;
  $('claim').disabled=!connected || !!other || busy || recoveryPending || releasePending || status?.state==='recording';
  $('gateReason').textContent=!connected?(status?'Connection lost. Reconnecting…':'Connecting to Blender…'):
    busy?'Export in progress':other?'Another device has control.':recoveryPending?'Taking control…':
    status?.state==='recording'&&locked?'Waiting for recording to finish':accessProblem;
  $('mode').hidden=!busy;
  if(busy) $('mode').textContent=`Exporting ${status.export.progress||0}% · View`;
  if(locked){
    showFramingOptions(false);
    $('guide').hidden=true; $('installHelp').hidden=true;
  }
  if(busy){
    for(const id of ['record','reset','backStage','release','capture','captureReview','retake','reviewPlay','seekFrame','previousFrame','nextFrame','startExport'])$(id).disabled=true;
  }
}

async function recordButton(){
  const act=$('record').dataset.action;
  if(recordRequest || !owner || paused)return;
  if(act!=='record')zero();
  if(act==='pause'){await studioUI.seek(status.frame);return;}
  recordRequest=act;
  try {
    await action(act,act==='play'?{take:$('take').value}:{});
  } catch {recordRequest=null;}
}
$('record').onclick=recordButton;
$('reset').onclick=()=>{zero();action('reset').catch(()=>{});};
$('backStage').onclick=()=>studioUI.edit();
$('reviewPlay').onclick=()=>$('record').click();
$('reviewMore').onclick=()=>$('reviewExtras').hidden=!$('reviewExtras').hidden;
$('installButton').onclick=()=>{zero();$('copyPairingLink').textContent='Copy link';$('installHelp').hidden=false;$('pairingLink').value=token?location.origin+'/#token='+encodeURIComponent(token):'';};
$('copyPairingLink').onclick=async()=>{try{await navigator.clipboard.writeText($('pairingLink').value);$('copyPairingLink').textContent='Copied';}catch{$('pairingLink').focus();$('pairingLink').select();$('copyPairingLink').textContent='Touch and hold the link to copy';}};
$('pairingForm').onsubmit=async e=>{
 e.preventDefault();const submit=$('pairingSubmit'),error=$('pairingError');error.hidden=true;
 let candidate='';
 try{
  const value=$('pairingAddress').value.trim();
  if(/^[A-Za-z0-9_-]{24,128}$/.test(value))candidate=value;
  else{
   const url=new URL(value);
   if(url.origin!==location.origin)throw Error('Open the new pairing link in Safari and add it to your Home Screen again.');
   candidate=new URLSearchParams(url.hash.slice(1)).get('token')||url.searchParams.get('pair')||'';
  }
  if(!/^[A-Za-z0-9_-]{24,128}$/.test(candidate))throw Error('Paste the full pairing link, including #token= and the code.');
  submit.disabled=true;submit.textContent='Connecting…';
  const abort=new AbortController(),timer=setTimeout(()=>abort.abort(),5000);
  try{
   const response=await fetch('/api/status',{headers:{Authorization:'Bearer '+candidate},cache:'no-store',signal:abort.signal});
   if(response.status===401||response.status===403)throw Error('Pairing code expired. Scan the current code in Blender.');
   if(!response.ok)throw Error('Keep Blender open and connect both devices to the same network.');
   await response.json();
  }finally{clearTimeout(timer);}
  try{localStorage.setItem('camera-pairing',candidate);}catch{}
  const launch=new URL(location.href);launch.searchParams.delete('pair');launch.hash=new URLSearchParams({token:candidate}).toString();history.replaceState(null,'',launch);location.reload();
 }catch(e){error.textContent=e.name==='AbortError'||e instanceof TypeError?'Check that Blender is running, both devices share a network, and the link is complete.':e.message;error.hidden=false;}
 finally{submit.disabled=false;submit.textContent='Connect';}
};
$('closeInstall').onclick=()=>$('installHelp').hidden=true;
$('openReview').onclick=()=>studioUI.openReview();
$('retake').onclick=()=>{zero();action('retake',{take:$('take').value}).catch(()=>{});};
$('settingsButton').onclick=()=>showSettings();
$('closeSettings').onclick=closeSettings;
$('settingsDismissError').onclick=()=>{settingsDraft=JSON.parse(settingsSnapshot());$('settings').hidden=true;};
$('restoreDefaults').onclick=async()=>{if(settingsBusy)return;for(const [id,value] of Object.entries({moveSpeed:4,turnRate:1,deadzone:.1,moveTau:.22,rotTau:.09,tiltRange:1}))$(id).value=value;settingOutputs();if(await commitSettings())message('Default controls restored.');};
$('saveStart').onclick=()=>action('save_start').then(()=>message('Start position saved.')).catch(()=>{});
const follow = bindFollow({action, clearAxes, canControl, message});
function startFollowing(){
  try{
    motion.calibrate();motion.hold(true);
    if(motion.active)clearMessage('sensor');
  }catch(e){message(e.message,false,'sensor');}
}
$('motionEnable').onclick=async()=>{
  if(!canControl() || status?.studio?.target || sensorBusy)return;
  if(motion.active){
    motion.hold(false);clearMessage('sensor');
  }else{
    const epoch=accessEpoch;
    preferGyro=true;
    if(!motion.enabled){
      sensorBusy=true;syncControls();
      try{await motion.enable();}
      catch(e){if(epoch===accessEpoch)message(e.message,false,'sensor');return;}
      finally{sensorBusy=false;syncControls();}
    }
    if(epoch===accessEpoch && canControl() && !status?.studio?.target)startFollowing();
  }
  syncControls();
};
$('gyroMode').onclick=()=>{
  if(motion.enabled || sensorBusy || !owner || status?.studio?.target)return;
  void closeSettings();
  $('motionEnable').click();
};
$('touchMode').onclick=()=>{
  if(!motion.enabled || sensorBusy || !owner || status?.studio?.target)return;
  preferGyro=false;
  zero();motion.disable();syncControls();
  void closeSettings();
};
$('levelLock').onclick=()=>{
  if(!canControl()||!motion.active)return;
  motion.toggleLevel();
  syncControls();
};
function settingOutputs(){document.querySelectorAll('.settings-grid label').forEach(l=>{const i=l.querySelector('input'),v=+i.value;const unit={moveSpeed:v.toFixed(1)+' m/s',turnRate:(v*180/Math.PI).toFixed(1)+'°/s',deadzone:Math.round(v*100)+'%',moveTau:v.toFixed(2)+' s',rotTau:v.toFixed(2)+' s',tiltRange:v.toFixed(1)+'×'};l.querySelector('output').textContent=unit[i.id];});}
document.querySelectorAll('.settings-grid input').forEach(el=>el.addEventListener('input',settingOutputs));settingOutputs();
const openGuide = bindGuide({open:showGuide, close:closeGuide});
async function showGuide(){
  if (!$('settings').hidden && !await closeSettings()) return;
  resumeAfterGuide=motion.active;
  zero();
  openGuide();
}
function closeGuide(){
  $('guide').hidden=true;
  if(resumeAfterGuide && canControl() && motion.enabled && !status?.studio?.target) startFollowing();
  resumeAfterGuide=false;syncControls();
  // Blender chooses a fresh port on startup. Remember onboarding across those sessions.
  try{document.cookie='phone_camera_guide_v4=seen; Path=/; Max-Age=31536000; SameSite=Strict; Secure';}catch{}
  try{localStorage.setItem('camera-guide-v4','seen');}catch{}
}
function guideSeen(){
  try{if(document.cookie.split('; ').includes('phone_camera_guide_v4=seen'))return true;}catch{}
  try{return !!localStorage.getItem('camera-guide-v4');}catch{return false;}
}
let guideOffered=false;
const icons={pencil:'M4 16L17 3l4 4L8 20l-5 1z M14 6l4 4',scene:'M12 2l9 5v10l-9 5-9-5V7z M3 7l9 5 9-5 M12 12v10',playback:'M3 6a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z M10 8l6 4-6 4z',move:'M12 3v18 M3 12h18 M9.5 5.5L12 3l2.5 2.5 M9.5 18.5L12 21l2.5-2.5 M5.5 9.5L3 12l2.5 2.5 M18.5 9.5L21 12l-2.5 2.5',home:'M3 11l9-8 9 8 M5 10v11h5v-7h4v7h5V10',previous:'M5 5v14 M19 5L8 12l11 7z',next:'M19 5v14 M5 5l11 7-11 7z',rotate:'M20 7V2 M20 7h-5 M20 7a9 9 0 1 0 1 8',scale:'M14 3h7v7 M21 3l-7 7 M10 21H3v-7 M3 21l7-7',lock:'M7 10V7a5 5 0 0 1 10 0v3 M5 10h14v11H5z M12 14v3',watch:'M8 3H3v5 M16 3h5v5 M3 16v5h5 M16 21h5v-5 M16 12a4 4 0 1 0-8 0 4 4 0 0 0 8 0',back:'M15 5l-7 7 7 7',settings:'M10 2h4l.6 2.5 1.2.5 2.2-1.3 2.8 2.8-1.3 2.2.5 1.2 2.5.6v4l-2.5.6-.5 1.2 1.3 2.2-2.8 2.8-2.2-1.3-1.2.5-.6 2.5h-4l-.6-2.5-1.2-.5L6 21.3l-2.8-2.8 1.3-2.2-.5-1.2-2.5-.6v-4L4 9.9l.5-1.2-1.3-2.2L6 3.7l2.2 1.3 1.2-.5z M15.4 12.5a3.4 3.4 0 1 0-6.8 0 3.4 3.4 0 0 0 6.8 0',copy:'M8 8h12v12H8z M4 16V4h12',trash:'M4 6h16 M9 6V3h6v3 M6 6l1 15h10l1-15 M10 10v7 M14 10v7',undo:'M8 4L3 9l5 5 M3 9h10a6 6 0 0 1 0 12',compass:'M12 2a10 10 0 1 0 0 20 10 10 0 0 0 0-20 M16 8l-3 5-5 3 3-5z',camera:'M3 7h5l2-3h4l2 3h5v13H3z M16 13a4 4 0 1 0-8 0 4 4 0 0 0 8 0',layers:'M4 3h16v14H4z M7 21h16V7 M10 7l5 3-5 3z',list:'M8 5h13 M8 12h13 M8 19h13 M3 5h1 M3 12h1 M3 19h1',image:'M3 3h18v18H3z M3 17l5-5 4 3 4-7 5 9 M8 7h.01'};
// Approved preview icons (Lucide, ISC/MIT; see LUCIDE-LICENSE.txt); embedded locally.
const approvedIcons={"smartphone": "<rect width=\"14\" height=\"20\" x=\"5\" y=\"2\" rx=\"2\" ry=\"2\"></rect><path d=\"M12 18h.01\"></path>", "navigation": "<polygon points=\"3 11 22 2 13 21 11 13 3 11\"></polygon>", "rotate-ccw": "<path d=\"M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8\"></path><path d=\"M3 3v5h5\"></path>", "pause": "<rect x=\"14\" y=\"3\" width=\"5\" height=\"18\" rx=\"1\"></rect><rect x=\"5\" y=\"3\" width=\"5\" height=\"18\" rx=\"1\"></rect>", "eye": "<path d=\"M2.062 12.348a1 1 0 0 1 0-.696 10.75 10.75 0 0 1 19.876 0 1 1 0 0 1 0 .696 10.75 10.75 0 0 1-19.876 0\"></path><circle cx=\"12\" cy=\"12\" r=\"3\"></circle>", "focus": "<circle cx=\"12\" cy=\"12\" r=\"3\"></circle><path d=\"M3 7V5a2 2 0 0 1 2-2h2\"></path><path d=\"M17 3h2a2 2 0 0 1 2 2v2\"></path><path d=\"M21 17v2a2 2 0 0 1-2 2h-2\"></path><path d=\"M7 21H5a2 2 0 0 1-2-2v-2\"></path>", "chevron-up": "<path d=\"m6 15 6-6 6 6\"/>", "chevron-down": "<path d=\"m6 9 6 6 6-6\"/>"};
function renderIcon(element,name=element.dataset.icon){
  if(element.dataset.renderedIcon===name)return;
  element.dataset.icon=name;element.dataset.renderedIcon=name;
  element.innerHTML=`<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${approvedIcons[name]||`<path d="${icons[name]||''}"/>`}</svg>`;
}
document.querySelectorAll('[data-icon]').forEach(e=>renderIcon(e));
document.addEventListener('visibilitychange',()=>{if(document.hidden){healthEvent('page_hidden');safetyRelease();}});
window.addEventListener('pagehide',()=>{healthEvent('pagehide');safetyRelease();});
window.addEventListener('blur',()=>{healthEvent('visible_blur');zero();if(document.hidden)safetyRelease();});
function drawOrientation(){
  if((!owner || paused || portrait.matches) && !$('padEditor').hidden) padLayout.close();
  if(!owner || paused){gripPending=false; resumeGyro=false;}
  const vertical=portrait.matches;
  const recording=status?.state==='recording' && owner;
  $('orientationGate').hidden=!token || (!vertical && !gripPending);
  $('orientationTitle').textContent=vertical?'Turn your phone sideways':'Ready to resume?';
  $('orientationNote').textContent=recording?'Camera paused. Recording continues.':vertical?'Check your orientation lock.':'Hold your phone steady, then tap Resume.';
  $('orientationNote').classList.toggle('delayed',vertical&&!recording);
  $('resumeGrip').hidden=vertical;
  $('resumeGrip').disabled=resumeGyro && !vertical && status?.studio?.mode==='shoot' && !(status?.preview_age_ms!=null && status.preview_age_ms<1000);
  if(!vertical&&$('resumeGrip').disabled&&!recording)$('orientationNote').textContent='Restoring live view…';
  $('portraitStop').hidden=!recording;
}
function screenRotated(){
  healthEvent('orientation_change');
  if(portrait.matches && owner && !paused){
    followAfterWatch=false;
    gripPending=true;
    resumeGyro=motion.active;
    zero();
    action('halt').catch(()=>{});
  }
  updateRecovery();
}
portrait.addEventListener('change',screenRotated);
$('resumeGrip').onclick=()=>{
  if(portrait.matches)return;
  if(resumeGyro && motion.enabled && !status?.studio?.target){
    try{motion.calibrate();motion.hold(true);}catch(e){message(e.message);}
  }
  gripPending=false;resumeGyro=false;updateRecovery();syncControls();
};
$('portraitStop').onclick=()=>{if($('record').dataset.action==='stop')void recordButton();};
document.addEventListener('contextmenu',e=>{if(e.target.id!=='shotImage')e.preventDefault();});
document.addEventListener('gesturestart',e=>e.preventDefault(),{passive:false});

async function inputLoop(){
  while(true){
    const inputTime=performance.now(),inputDt=Math.min(.1,(inputTime-lastInputTime)/1000);lastInputTime=inputTime;
    health.loop_gap_ms=inputTime-(inputLoop.lastTime??inputTime);inputLoop.lastTime=inputTime;
    if(owner)health.loop_gap_max_ms=Math.max(health.loop_gap_max_ms,health.loop_gap_ms);
    if(owner&&!paused&&!document.hidden){
      const fresh=status&&status.preview_age_ms!==null&&status.preview_age_ms<1200&&performance.now()-lastStatus<1200;
      const canMove=fresh&&!exportBusy()&&status?.state!=='playback'&&status?.studio?.mode==='shoot'&&!status?.studio?.reviewing&&!overlays();
      if(!canMove)zero();
      if(canMove&&zoomRate)zoomDesired=Math.max(12,Math.min(100,(zoomDesired??status.lens_mm)+zoomRate*24*inputDt));
      const values=canMove?axes.slice():[0,0,0,0,0];
      const tilt=motion.sample();const look=canMove&&!status?.studio?.target?tilt:null;
      if(look){values[3]=0;values[4]=0;}
      if(status?.studio?.target){values[3]=0;values[4]=0;}
      control.send({client,seq:++seq,axes:values,speed,look,lens:canMove?zoomDesired:null,lock_id:canMove?lockId:null});
    }else control.stop();
    await sleep(35); // Sample independently of acknowledgement round-trip time.
  }
}
async function statusLoop(){
  while(true){
    try{
      const pollRevision = follow.revision;
      const epoch=accessEpoch, nextStatus=await api('/api/status');
      if(epoch!==accessEpoch) continue;
      const wasOwner=owner;
      status=nextStatus;lastStatus=performance.now();connected=true;owner=status.owner===client;
      if(wasOwner&&!owner&&!paused) interruptControl('Control released');
      updateFraming();
      const fresh=status.preview_age_ms!==null&&status.preview_age_ms<1200;
      $('connection').setAttribute('aria-label',fresh?'Live view':'Waiting for live view');$('connection').classList.toggle('online',fresh);
      document.body.classList.toggle('stale',!fresh);
      $('release').disabled=status.state==='recording';
      const reviewing=!!status.studio?.reviewing,recording=status.state==='recording',playing=status.state==='playback';
      const mainAction=recording?'stop':reviewing?(playing?'pause':'play'):'record';
      if(recordRequest && (mainAction!==recordRequest || !owner))recordRequest=null;
      $('record').dataset.action=mainAction;$('record').setAttribute('aria-label',({record:'Record',stop:'Stop and save',play:'Play',pause:'Pause playback'})[mainAction]);
      $('record').title=$('record').getAttribute('aria-label');
      $('record').disabled=!owner||(!recording&&status.studio?.mode==='edit');
      for(const id of ['reset','retake'])$(id).disabled=!owner;
      settingsAvailability();
      $('settingsButton').disabled=recording;$('backStage').disabled=!owner||recording;$('backStage').hidden=status.studio?.mode==='edit'||reviewing;
      $('stageTitle').textContent=status.scene_name||'Scene';
      document.body.classList.toggle('recording',recording);document.body.classList.toggle('playing',playing);
      $('reviewPlay').setAttribute('aria-label',playing?'Pause':'Play');$('reviewPlay').disabled=!owner;
      $('reviewPlayGlyph').className=playing?'pause-glyph':'play-glyph';
      for(const id of ['previousFrame','nextFrame','retake'])$(id).disabled=!owner||playing;
      const time=n=>`${Math.floor(n/60).toString().padStart(2,'0')}:${(n%60).toFixed(1).padStart(4,'0')}`;
      const seconds=Math.floor(status.elapsed);
      const mmss=[Math.floor(seconds/60),seconds%60].map(n=>String(n).padStart(2,'0')).join(':');
      const nearLimit=recording && status.record_limit-status.elapsed<=5;
      $('elapsed').textContent='● '+mmss+(nearLimit?' · Saving soon':'');
      $('orientationNote').dataset.clock=recording?mmss:'';
      $('currentTime').textContent=time(Math.max(0,status.frame-1)/(status.fps||24));
      $('totalTime').textContent=time((status.take_frames?.[$('take').value]||status.frame_end||240)/(status.fps||24));
      $('reviewBar').hidden=!reviewing;
      $('openReview').disabled=!owner||recording;
      if(lockId&&status.navigation?.blocked_lock_id===lockId){zero();}
      follow.sync(status.navigation, pollRevision, recording);
      drawCompass(status.navigation, Math.abs(axes[0]) > .12);
      if(previousState==='recording'&&!recording&&owner&&!reviewPending){reviewPending=true;zero();studioUI.seek(1,status.take).finally(()=>{reviewPending=false;});}
      previousState=status.state;
      if(owner&&!paused&&status.studio?.mode==='shoot'&&!reviewing&&!guideOffered){
        guideOffered=true;
        if(!guideSeen())showGuide();
      }
      if($('take').dataset.list!==status.takes.join('|')){
        $('take').replaceChildren(...status.takes.map(name=>new Option(name,name)));$('take').dataset.list=status.takes.join('|');$('take').value=status.take;
      }
      if(status.error||status.network_error)message(status.error||status.network_error,true,'server');else {
        clearMessage('server');
        if(status.notice&&status.notice!==lastNotice){
          lastNotice=status.notice;
          if(/Control restored/.test(lastNotice))clearMessage('control');
          else if(/Control delayed|Control timed out/.test(lastNotice))message(lastNotice,false,'control');
          else if(!/^(Recording|Live view|Camera stopped|Control released|Start position saved|Ready for another take|Playback complete|Set updated|Control released by Blender)$/.test(lastNotice)&&!/^Take_\d+ saved$/.test(lastNotice))message(lastNotice);
        }
      }
      studioUI.update(status);
      exportUI.update(status.export||null);updateRecovery();
      syncControls();
      $('lensReadout').textContent=status.lens_mm.toFixed(0)+' mm';
      drawVertical(zoomDesired??status.lens_mm);$('lensStrip').setAttribute('aria-valuenow',(zoomDesired??status.lens_mm).toFixed(1));
      if(!owner)zero();
      if(!zoomRate&&zoomDesired!==null&&Math.abs(status.lens_mm-zoomDesired)<.1&&!zoomDragging)zoomDesired=null;
    }catch(e){health.status_failures++;healthEvent('status_error');$('connection').textContent='Status update delayed';$('connection').classList.remove('online');
      // A failed status GET is not a failed control stream. Keep the existing
      // 1.2s freshness gate; do not pause a healthy controller on one GET error.
      if(!lastStatus || performance.now()-lastStatus>1200){
        connected=false; document.body.classList.add('stale'); interruptControl('Reconnect and tap Take Control.');
      }
    }
    await sleep(250);
  }
}
async function frameLoop(){
  let last=-1,objectURL=null,samples=[];
  while(true){
    if(document.hidden || portrait.matches){await sleep(300);continue;}
    const begin=performance.now(),abort=new AbortController(),timer=setTimeout(()=>abort.abort(),2000);
    try{
      const response=await fetch(`/api/frame?after=${last}`,{headers,signal:abort.signal,cache:'no-store'});
      if(response.status===200){
        clearMessage('preview');const blob=await response.blob(),url=URL.createObjectURL(blob),probe=new Image();
        try {
          if (probe.decode) {probe.src=url;await probe.decode();}
          else await new Promise((resolve,reject)=>{
            probe.onload=resolve;probe.onerror=()=>reject(new Error('Could not decode preview'));probe.src=url;
          });
        } catch (error) {
          URL.revokeObjectURL(url);
          throw error;
        }
        $('preview').src=url;if(objectURL)URL.revokeObjectURL(objectURL);objectURL=url;last=Number(response.headers.get('X-Frame-Seq'));
        $('startupNotice').hidden=true;
        $('preview').dataset.viewId=response.headers.get('X-View-ID');
        glass.frame(probe);
        const now=performance.now();samples.push(now);samples=samples.filter(t=>now-t<5000);
        const fps=samples.length>1?(samples.length-1)/((now-samples[0])/1000):0;
        const age=Number(response.headers.get('X-Capture-Age-Ms'))+(now-begin);
        $('metrics').textContent=`Preview ${fps.toFixed(1)} fps · Round trip ${rtt.toFixed(0)} ms · Frame age ≤${age.toFixed(0)} ms`;
      }else if(response.status===401&&!objectURL){
        $('startupTitle').textContent='Pairing expired';
        $('startupHint').textContent='Scan the current code in Blender.';
      }else if(response.status!==204)throw new Error(`Preview HTTP ${response.status}`);
    }catch(e){health.preview_failures++;healthEvent('preview_error');message(`Preview delayed: ${e.message}`,false,'preview');await sleep(300);}finally{clearTimeout(timer);}
    await sleep(4);
  }
}
const padLayout=bindPadLayout();
$('editPads').onclick=async()=>{
  if(!owner || paused || settingsBusy) return;
  if(!await commitSettings()) return;
  $('settings').hidden=true; zero(); padLayout.open();
};
const exportUI=bindExport({action,headers,zero,message});
const studioUI=bindStudio({action,api,zero,message,getStatus:()=>status,headers,gyroEnabled:()=>motion.enabled,clearAxes});
if(token){
  $('startupTitle').textContent='Waiting for Blender';
  $('startupHint').textContent='Keep Blender open with the 3D Viewport visible.';
  setTimeout(()=>{
    if ($('startupNotice').hidden || $('startupTitle').textContent==='Pairing expired') return;
    if (!lastStatus) {
      $('startupTitle').textContent='Blender is offline';
      $('startupHint').textContent='Check that both devices share a network, then scan the code again.';
    } else if (status?.error) {
      $('startupTitle').textContent='Preview unavailable';
      $('startupHint').textContent=status.error;
    }
  }, 3500);
  updateRecovery(); inputLoop();statusLoop();frameLoop();
}else{$('accessGate').hidden=true;$('startupNotice').hidden=true;$('pairingPanel').hidden=false;$('connection').textContent='Not paired';}
