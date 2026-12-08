// SPDX-FileCopyrightText: PhonePilot contributors
// SPDX-License-Identifier: GPL-3.0-or-later
export function bindExport({action,headers,zero,message}){
 const $=id=>document.getElementById(id);
 let job=null,targetTake='',video=null,videoURL=null,controller=null,generation=0;
 let loading=false,requesting=false,localError='',stoppedId='',received=0,totalBytes=0,downloadOnly=false;
 const busy=()=>job&&['queued','preparing','rendering','cancelling'].includes(job.state);
 const current=()=>busy()||job?.take===targetTake?job:null;
 function render(){
  const item=current(),running=busy();
  $('exportTake').textContent=item?.take||targetTake||'No takes yet';
  let text=!item?'Export this take at its recorded aspect ratio.':item.state==='complete'?`Video ready · ${item.width} × ${item.height}`:item.state==='cancelled'?'Export canceled. Take saved.':item.state==='error'?item.error:item.state==='cancelling'?'Canceling export…':item.state==='rendering'?`Rendering · ${item.progress}%`:'Preparing export…';
  if(item?.state==='complete'&&!video)text=stoppedId===item.id?'Download paused. The video is on your computer.':'Preparing download…';
  if(loading)text=totalBytes?`Downloading · ${Math.min(100,Math.round(received/totalBytes*100))}%`:'Downloading…';
  $('exportStatus').textContent=localError||text;
  $('exportProgress').hidden=!running&&!loading;
  $('exportProgress').value=loading?(totalBytes?received/totalBytes*100:0):item?.progress||0;
  $('startExport').hidden=!!item&&['complete','queued','preparing','rendering','cancelling'].includes(item.state);
  $('startExport').textContent=item?.state==='error'?'Retry export':'Export video';
  $('startExport').disabled=requesting||!targetTake;
  $('saveVideo').hidden=item?.state!=='complete'||loading;
  $('saveVideo').textContent=video?'Save video':localError?'Retry download':'Resume download';
  $('saveVideo').disabled=requesting;
  $('cancelExport').hidden=!running&&!loading;
  $('cancelExport').textContent=loading?'Cancel download':item?.state==='cancelling'?'Canceling…':'Cancel export';
  $('cancelExport').disabled=requesting||item?.state==='cancelling';
  $('exportNote').textContent=running?'Shooting resumes when the export finishes.':loading?'You can return to the viewfinder while the video downloads.':video?'Choose where to save the video.':'';
  $('exportNote').hidden=!$('exportNote').textContent;
 }
 function open(task=false){zero();targetTake=task&&job?job.take:busy()?job.take:$('take').value;$('exportPanel').hidden=false;$('reviewExtras').hidden=true;localError='';render();maybeReceive();}
 $('openExport').onclick=()=>open();
 $('closeExport').onclick=()=>$('exportPanel').hidden=true;
 $('startExport').onclick=async()=>{
  if(requesting)return;zero();requesting=true;localError='';render();
  try{const result=await action('export_video',{take:targetTake});update(result.export);}
  catch(e){localError=e.message;}finally{requesting=false;render();}
 };
 function stopTransfer(){generation++;controller?.abort();controller=null;loading=false;}
 async function receive(){
  const item=current();if(!item||item.state!=='complete'||loading||video)return;
  const id=item.id,stamp=++generation;controller=new AbortController();const abort=controller,signal=abort.signal;
  loading=true;stoppedId='';localError='';received=0;totalBytes=0;render();
  const timer=setTimeout(()=>abort.abort(),120000);
  try{
   const response=await fetch(`/api/exports/${id}/video.mp4`,{headers,signal,cache:'no-store'});
   if(!response.ok)throw Error('Download failed. Check your connection and retry.');
   totalBytes=Number(response.headers.get('Content-Length'))||0;
   const reader=response.body.getReader(),chunks=[];
   while(true){const {done,value}=await reader.read();if(done)break;chunks.push(value);received+=value.length;if(stamp===generation)render();}
   if(stamp!==generation||job?.id!==id)return;
   video=new File(chunks,item.filename||item.take+'.mp4',{type:'video/mp4'});
   videoURL=URL.createObjectURL(video);
  }catch(e){if(stamp===generation){stoppedId=id;localError=e.name==='AbortError'?'Download interrupted. Tap Retry download.':e.message;}}
  finally{clearTimeout(timer);if(stamp===generation){loading=false;controller=null;render();}}
 }
 function maybeReceive(){const item=current();if(!$('exportPanel').hidden&&item?.state==='complete'&&!video&&!loading&&stoppedId!==item.id)void receive();}
 $('cancelExport').onclick=async()=>{
  if(loading){stoppedId=job.id;stopTransfer();localError='';render();return;}
  if(!busy()||requesting)return;
  requesting=true;localError='';render();
  try{const result=await action('cancel_export',{job:job.id});update(result.export);}
  catch(e){localError='Check your connection and try canceling again.';}
  finally{requesting=false;render();}
 };
 $('saveVideo').onclick=async()=>{
  if(!video){void receive();return;}
  if(!downloadOnly&&navigator.canShare?.({files:[video]})){
   try{await navigator.share({files:[video],title:job.take});}
   catch(e){if(e.name!=='AbortError'){downloadOnly=true;localError='Sharing is unavailable. Tap Save video again to download.';render();}}
  }else{
   const link=document.createElement('a');link.href=videoURL;link.download=video.name;document.body.append(link);link.click();link.remove();
  }
 };
 function update(next){
  if(next?.id!==job?.id){stopTransfer();localError='';stoppedId='';video=null;downloadOnly=false;if(videoURL)URL.revokeObjectURL(videoURL);videoURL=null;}
  job=next;render();maybeReceive();
 }
 return {update,open:()=>open(true),busy};
}
