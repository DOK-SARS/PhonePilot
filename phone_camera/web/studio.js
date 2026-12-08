// SPDX-FileCopyrightText: PhonePilot contributors
// SPDX-License-Identifier: GPL-3.0-or-later
export function bindStudio({action,api,zero,message,getStatus,headers,gyroEnabled,clearAxes}){
 const $=id=>document.getElementById(id);
 let state=null,kind=null,commandChain=Promise.resolve(),openShot=null,shotURL=null,lastObjects='',lastShots='',identity='',tableURL=null;
 const current=()=>state?.objects.find(o=>o.id===state.selected);
 function run(name,data={}){
  const result=commandChain.then(()=>action(name,data)).catch(()=>null);
  commandChain=result;return result;
 }
 function clearPlacement(){kind=null;$('cancelPlace').hidden=true;$('placementMarker').hidden=true;document.querySelectorAll('[data-kind]').forEach(b=>b.classList.remove('selected'));$('placeHelp').textContent='';}
 let editClosed=false,reviewClosed=false;
 const needsResume=()=>!!((editClosed&&getStatus()?.studio?.mode==='edit')||(reviewClosed&&getStatus()?.studio?.reviewing));
 function renderEditor(status){
  if(!status?.studio)return;
  const s=status.studio,visible=s.mode==='edit'&&!editClosed;
  if(!s.reviewing)reviewClosed=false;
  if(reviewClosed){document.body.classList.remove('reviewing');$('reviewBar').hidden=true;}
  $('continueShoot').disabled=false;
  document.body.dataset.studioMode=needsResume()?'shoot':s.mode;
  $('editPanel').hidden=!visible;$('editPaused').hidden=!visible||!gyroEnabled();
  $('backStage').hidden=visible||(s.reviewing&&!reviewClosed);
  if(needsResume()){
   $('pickSurface').hidden=true;
   for(const id of ['record','reset','capture','openReview','settingsButton'])$(id).disabled=true;
  }
 }
 async function mode(name){zero();clearPlacement();$('galleryPanel').hidden=true;$('tablePanel').hidden=true;$('reviewExtras').hidden=true;const result=await run('studio_mode',{mode:name});if(result&&name==='edit')editClosed=false;renderEditor(getStatus());return result;}
 async function edit(){showTool(state?.objects.length?'move':'add');await mode('edit');}
 $('closeEdit').onclick=()=>{
  // Closing local UI must never depend on ownership or a successful network request.
  zero();clearPlacement();editClosed=true;renderEditor(getStatus());
  if(getStatus()?.owner===window.studioClient)void mode('shoot');
 };
 $('addToggle').onclick=()=>showTool($('addTools').open?'move':'add');
 $('locateObject').onclick=()=>{zero();run('studio_locate',{object:state?.selected});};
 $('editWatch').onclick=async()=>{
  const id=current()?.id;
  if(id && await mode('shoot')) await run('studio_target',{object:id});
 };
 document.querySelectorAll('[data-mode]').forEach(b=>b.onclick=()=>mode(b.dataset.mode));
 $('continueShoot').onclick=()=>{
  zero();reviewClosed=true;renderEditor(getStatus());
  if(getStatus()?.owner===window.studioClient)void mode('shoot');
 };

 document.querySelectorAll('[data-kind]').forEach(b=>b.onclick=()=>{kind=b.dataset.kind;$('cancelPlace').hidden=false;$('placeHelp').textContent='Tap the ground to place it.';document.querySelectorAll('[data-kind]').forEach(x=>x.classList.toggle('selected',x===b));});
 $('cancelPlace').onclick=()=>showTool(state?.objects.length?'move':'add');
 function frameRect(){const im=$('preview'),r=im.getBoundingClientRect(),scale=Math.min(r.width/im.naturalWidth,r.height/im.naturalHeight);const w=im.naturalWidth*scale,h=im.naturalHeight*scale;return {x:r.left+(r.width-w)/2,y:r.top+(r.height-h)/2,w,h};}
 let down=null;
 $('pickSurface').onpointerdown=e=>{down=[e.clientX,e.clientY];e.currentTarget.setPointerCapture(e.pointerId);};
 $('pickSurface').onpointercancel=()=>{down=null;};
 $('pickSurface').onpointerup=async e=>{
  if(!down||Math.hypot(e.clientX-down[0],e.clientY-down[1])>10){down=null;return;}down=null;
  const f=frameRect(),point=[(e.clientX-f.x)/f.w,(e.clientY-f.y)/f.h];
  if(!point.every(v=>Number.isFinite(v)&&v>=0&&v<=1)){message('Tap inside the camera frame.');return;}
  if(state.mode==='edit')zero();else clearAxes();
  const packet={point,view_id:$('preview').dataset.viewId};
  $('placementMarker').hidden=false;const vr=$('viewfinder').getBoundingClientRect();$('placementMarker').style.left=(e.clientX-vr.left)+'px';$('placementMarker').style.top=(e.clientY-vr.top)+'px';
  const result=await run(kind?'studio_add':'studio_select',kind?{...packet,kind}:packet);
  $('placementMarker').hidden=true;if(result)showTool('move');
 };
 $('objects').onchange=async()=>{
  const id=$('objects').value;
  if(id && await run('studio_select',{object:id}))showTool('move');
 };
 $('saveIdentity').onclick=()=>run('studio_identity',{object:state.selected,name:$('objectName').value});
 $('objectName').onkeydown=e=>{if(e.key==='Enter'&&!e.isComposing){$('saveIdentity').click();e.target.blur();}};
 let transformMode='move',previousId=null,previousName='';
 function showTool(mode){
  clearPlacement();
  transformMode=mode;
  $('addTools').open=mode==='add';
  $('addToggle').setAttribute('aria-expanded',String(mode==='add'));
  const editable=!!current()&&!current().external;
  $('transformTools').hidden=!editable||mode==='add';
  for(const b of document.querySelectorAll('[data-transform]'))b.setAttribute('aria-pressed',String(b.dataset.transform===mode));
  for(const panel of document.querySelectorAll('[data-transform-panel]'))panel.hidden=panel.dataset.transformPanel!==mode;
  $('transformLabel').textContent=({move:'Move object',rotate:'Rotate object',scale:'Scale object',identity:'Name and color'})[mode]||'Adjust object';
 }
 for(const b of document.querySelectorAll('[data-transform]'))b.onclick=()=>showTool(b.dataset.transform);
 showTool('move');
 $('duplicate').onclick=()=>run('studio_duplicate');$('deleteProp').onclick=()=>run('studio_delete');$('undoProp').onclick=()=>run('studio_undo');
 async function transform(change){const o=current();if(o){const delta=change(o),result=await run('studio_transform',{object:o.id,...delta});if(result){if(delta.position)o.position=delta.position;if(delta.yaw!==undefined)o.rotation[2]=delta.yaw;if(delta.scale!==undefined)o.scale=[delta.scale,delta.scale,delta.scale];}}}
 document.querySelectorAll('[data-nudge]').forEach(b=>b.onclick=()=>transform(o=>{
  const [x,y,z]=b.dataset.nudge.split(',').map(Number),q=getStatus().pose.quaternion_wxyz;
  // Camera horizontal right and forward; keep editor gestures independent of camera motion.
  const [w,a,c,d]=q,fx=-2*(a*d+w*c),fy=2*(w*a-c*d),len=Math.hypot(fx,fy)||1;
  const forward=[fx/len,fy/len],right=[forward[1],-forward[0]],step=+$('propStep').value;
  return {position:[o.position[0]+step*(right[0]*x+forward[0]*y),o.position[1]+step*(right[1]*x+forward[1]*y),o.position[2]+step*z]};
 }));
 document.querySelectorAll('[data-step]').forEach(b=>b.onclick=()=>{$('propStep').value=b.dataset.step;document.querySelectorAll('[data-step]').forEach(x=>x.setAttribute('aria-pressed',String(x===b)));});
 // Absolute changes are committed on release, so dragging never queues stale transforms.
 $('rotationRange').oninput=()=>$('rotationValue').textContent=$('rotationRange').value+'°';
 $('rotationRange').onchange=()=>transform(()=>({yaw:+$('rotationRange').value*Math.PI/180}));
 $('scaleRange').oninput=()=>$('scaleValue').textContent=(+$('scaleRange').value).toFixed(2)+'×';
 $('scaleRange').onchange=()=>transform(()=>({scale:+$('scaleRange').value}));
 $('watchTarget').onclick=async()=>{if(!state.target&&!current()){message('Tap a subject in the viewfinder, then tap Track.');return;}clearAxes();await run('studio_target',{object:state.target?null:state.selected});};
 async function capture(){zero();const result=await run('studio_capture');if(result)message('Saving still…');}
 $('capture').onclick=capture;$('captureReview').onclick=capture;
 async function seek(frame,take=$('take').value){zero();reviewClosed=false;const result=await run('studio_seek',{take,frame:Math.round(frame)});if(result)$('take').value=take;return result;}
 $('seekFrame').oninput=()=>$('frameLabel').textContent=`${$('seekFrame').value} / ${$('seekFrame').max}`;
 $('seekFrame').onchange=()=>seek(+$('seekFrame').value);
 $('previousFrame').onclick=()=>seek(Math.max(1,+$('seekFrame').value-1));$('nextFrame').onclick=()=>seek(Math.min(+$('seekFrame').max,+$('seekFrame').value+1));
 $('take').onchange=()=>seek(1);
 let libraryTab='takes',lastTakes='';
 function drawLibrary(){
  const status=getStatus();
  if(!status || !state)return;
  const takes=libraryTab==='takes';
  $('takeList').hidden=!takes;$('shotList').hidden=takes;
  for(const b of document.querySelectorAll('[data-library]'))b.setAttribute('aria-pressed',String(b.dataset.library===libraryTab));
  const empty=takes?!status.takes.length:!state.shots.length;
  $('libraryEmpty').hidden=!empty;
  if(empty)$('libraryEmpty').textContent=takes?'No takes yet. Tap Record to shoot your first take.':'No stills yet. Tap the camera icon to capture one.';
  const key=JSON.stringify([status.takes,status.take_durations]);
  if(key===lastTakes)return;
  lastTakes=key;
  $('takeList').replaceChildren(...[...status.takes].reverse().map(name=>{
   const b=document.createElement('button');
   const seconds=status.take_durations?.[name];
   b.textContent=Number.isFinite(seconds)?name+' · '+seconds.toFixed(1)+' s':name;
   b.onclick=async()=>{if(await seek(1,name))$('galleryPanel').hidden=true;};
   return b;
  }));
 }
 function openReview(){zero();libraryTab='takes';$('reviewExtras').hidden=true;$('galleryPanel').hidden=false;$('shotDetail').hidden=true;drawLibrary();}
 for(const b of document.querySelectorAll('[data-library]'))b.onclick=()=>{libraryTab=b.dataset.library;$('shotDetail').hidden=true;drawLibrary();};
 $('openGallery').onclick=openReview;
 $('closeGallery').onclick=()=>$('galleryPanel').hidden=true;
 $('closeTable').onclick=()=>$('tablePanel').hidden=true;
 $('objectTable').onclick=async()=>{
  zero();const result=await run('studio_object_table',{take:$('take').value});if(!result)return;
  const text=[`${result.take||'Current set'} Object guide`,'Colors identify stand-ins. Use the intended materials and wardrobe in the final shot.','',...result.objects.map(o=>`${o.color} ${o.kind} → ${o.name} (ID: ${o.id})`)];
  if(new Set(result.objects.map(o=>o.color)).size<result.objects.length)text.push('Some stand-ins share a color. Use their positions to tell them apart.');
  $('tableText').value=text.join('\n');if(tableURL)URL.revokeObjectURL(tableURL);tableURL=URL.createObjectURL(new Blob(['\ufeff'+text.join('\n')],{type:'text/plain;charset=utf-8'}));
  $('downloadTable').href=tableURL;$('downloadTable').download=`${result.take||'Set'}-objects.txt`;$('tablePanel').hidden=false;
 };
 $('copyTable').onclick=async()=>{try{await navigator.clipboard.writeText($('tableText').value);message('Object guide copied.');}catch{$('tableText').focus();$('tableText').select();message('Touch and hold to copy, or download the text file.');}};
 async function showShot(shot){
  try{
   const response=await fetch(`/api/snapshots/${shot.id}.png`,{headers,cache:'no-store'});
   if(!response.ok)throw Error('Could not load still');const blob=await response.blob();
   if(shotURL)URL.revokeObjectURL(shotURL);shotURL=URL.createObjectURL(blob);openShot=shot;
   $('shotImage').src=shotURL;$('downloadShot').href=shotURL;$('downloadShot').download=`Still-${shot.id.slice(0,8)}.png`;
   $('shotCaption').textContent=`${shot.width}×${shot.height} · ${shot.take?shot.take+' frame '+shot.frame:'Live still'} · ${shot.created}`;
   $('shotDetail').hidden=false;
  }catch(e){message(e.message);}
 }
 $('restoreShot').onclick=async()=>{if(openShot){zero();const result=await run('studio_restore_shot',{shot:openShot.id});if(result){$('galleryPanel').hidden=true;await mode('shoot');}}};
 return {mode,edit,seek,openReview,needsResume,update(status){
  state=status.studio;if(!state)return;
  const owner=status.owner===window.studioClient; // Set by the existing authenticated controller.
  document.body.classList.toggle('reviewing',state.reviewing);
  $('pickSurface').hidden=needsResume()||!owner||state.reviewing||!['edit','shoot'].includes(state.mode)||status.state==='recording';
  document.querySelectorAll('[data-mode]').forEach(b=>{b.classList.toggle('selected',b.dataset.mode===state.mode);b.disabled=!owner||status.state==='recording';});
  const target=state.objects.find(o=>o.id===state.target);
  $('watchTarget').hidden=state.mode!=='shoot'||state.reviewing||status.state==='recording';
  $('watchTarget').setAttribute('aria-pressed',String(!!target));
  $('watchTarget').setAttribute('aria-label',target?'Untrack':'Track Subject');
  $('watchTargetLabel').textContent=target?'Untrack':'Track';
  $('watchTarget').title=target?`Stop tracking: ${target.name}`:current()?`Track: ${current().name}`:'Tap a subject in the viewfinder';
  const frozen=state.mode!=='shoot'||state.reviewing;
  if(frozen){zero();}
  const list=state.objects.map(o=>o.id+o.name).join('|');
  if(list!==lastObjects){const placeholder=new Option('Select object','');placeholder.disabled=true;$('objects').replaceChildren(placeholder,...state.objects.map(o=>new Option(o.name,o.id)));lastObjects=list;}
  const empty=!state.objects.length;
  document.querySelector('.selected-row').hidden=empty;
  $('addToggle').hidden=empty;
  if(empty && state.mode==='edit' && transformMode!=='add')showTool('add');
  $('objects').value=state.selected||'';
  $('objects').disabled=!owner||!state.objects.length;
  $('transformTools').disabled=!owner||!current()||current().external;
  const o=current(),key=o?JSON.stringify([o.id,o.name,o.color_key]):'';
  const editable=!!o&&!o.external;
  document.querySelector('.transform-tabs').hidden=!editable;
  $('transformTools').hidden=!editable||transformMode==='add';
  $('assetHint').hidden=!o?.external;
  $('editWatch').hidden=!o;$('editWatch').disabled=!owner;
  for(const id of ['duplicate','deleteProp'])$(id).hidden=!editable;
  $('undoProp').hidden=!state.undo_count;
  if(o?.id!==previousId){
   previousId=o?.id;
   if(transformMode!=='add')showTool('move');
   $('objectName').value=o?.name||'';
  }
  $('selectedColor').style.background=(state.palette||[]).find(p=>p[0]===o?.color_key)?.[2]||'#b8c7d0';
  $('locateObject').hidden=!o;
  $('locateObject').disabled=!owner||!o;
  if(document.activeElement!==$('rotationRange')){$('rotationRange').value=o?.rotation?Math.atan2(Math.sin(o.rotation[2]),Math.cos(o.rotation[2]))*180/Math.PI:0;$('rotationRange').oninput();}
  if(document.activeElement!==$('scaleRange')){$('scaleRange').value=o?.scale?.[0]||1;$('scaleRange').oninput();}
  if(key!==identity){
   identity=key;
   if(o?.name!==previousName && $('objectName').value===previousName)$('objectName').value=o?.name||'';
   previousName=o?.name||'';
   $('colorPalette').replaceChildren(...(state.palette||[]).map(([id,label,hex])=>{const b=document.createElement('button');b.type='button';b.style.background=hex;b.title=label;b.setAttribute('aria-label',label);b.setAttribute('aria-pressed',String(o?.color_key===id));b.onclick=()=>run('studio_identity',{object:o?.id,color_key:id});return b;}));
  }
  document.querySelectorAll('[data-kind]').forEach(b=>b.disabled=!owner);
  for(const id of ['duplicate','deleteProp'])$(id).disabled=!owner||!current()||current().external;
  $('watchTarget').disabled=!owner;
  document.querySelectorAll('[data-transform]').forEach(b=>b.disabled=!owner||!current());
  $('undoProp').disabled=!owner||!state.undo_count;
  const capturing=state.capture?.state==='pending';
  for(const id of ['capture','captureReview'])$(id).disabled=!owner||capturing||status.state==='recording'||status.state==='playback';
  $('objectTable').disabled=!owner||!$('take').value;
  $('seekFrame').disabled=!owner||!$('take').value||status.state==='recording';
  $('seekFrame').max=status.take_frames?.[$('take').value]||status.frame_end||240;
  if(document.activeElement!==$('seekFrame'))$('seekFrame').value=status.frame;
  $('frameLabel').textContent=`Frame ${$('seekFrame').value} / ${$('seekFrame').max}`;
  $('seekFrame').style.setProperty('--progress',`${100*(+$('seekFrame').value-1)/Math.max(1,+$('seekFrame').max-1)}%`);
  const p=state.selection_point,f=frameRect(),vr=$('viewfinder').getBoundingClientRect();
  const valid=v=>v&&v.every(n=>Number.isFinite(n)&&n>=0&&n<=1);
  $('selectionMarker').hidden=!valid(p)||state.reviewing||!current()||(state.mode==='shoot'&&state.selected===state.target);
  const tp=state.target_point;$('targetMarker').hidden=!valid(tp)||state.reviewing||!target||state.mode!=='shoot';
  if(valid(tp)){$('targetMarker').style.left=f.x-vr.left+tp[0]*f.w+'px';$('targetMarker').style.top=f.y-vr.top+tp[1]*f.h+'px';}
  if(valid(p)){$('selectionMarker').style.left=f.x-vr.left+p[0]*f.w+'px';$('selectionMarker').style.top=f.y-vr.top+p[1]*f.h+'px';}
  const d=state.direction_point;$('directionMarker').hidden=true;
  if(valid(d)&&valid(p)){$('directionMarker').style.left=f.x-vr.left+d[0]*f.w+'px';$('directionMarker').style.top=f.y-vr.top+d[1]*f.h+'px';$('directionMarker').style.transform=`translate(-50%,-50%) rotate(${Math.atan2((d[0]-p[0])*f.w,-(d[1]-p[1])*f.h)*180/Math.PI}deg)`;}
  const shots=state.shots.map(s=>s.id).join('|');
  if(shots!==lastShots){$('shotList').replaceChildren(...[...state.shots].reverse().map((s,i)=>{const button=document.createElement('button');button.textContent=`Still ${state.shots.length-i} · ${s.take?'Frame '+s.frame:'Live'}`;button.onclick=()=>showShot(s);return button;}));lastShots=shots;}
  if(state.capture?.state==='error')message(state.capture.error);
  if(!$('galleryPanel').hidden)drawLibrary();
  renderEditor(status);
 }};
}
