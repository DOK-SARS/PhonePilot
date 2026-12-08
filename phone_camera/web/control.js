// SPDX-FileCopyrightText: PhonePilot contributors
// SPDX-License-Identifier: GPL-3.0-or-later
// Continuous latest-value input. Preview/status never share this socket.
export function createControl({token,client,ack,fault,diagnostic=()=>{}}){
 let socket=null,ready=false,offset=null,lastAck=0,opened=0,retryAt=0,authSent=0;
 let lower=-Infinity,upper=Infinity;
 const sent=new Map();
 function stop(){
  const old=socket;socket=null;ready=false;offset=null;lower=-Infinity;upper=Infinity;sent.clear();
  if(old){old.onclose=old.onerror=old.onmessage=null;old.close();}
 }
 function fail(){stop();retryAt=performance.now()+500;fault();}
 return {
  stop,
  send(body){
   const now=performance.now();
   if(!socket){
    if(now<retryAt)return false;
    const ws=socket=new WebSocket(`${location.protocol==='https:'?'wss:':'ws:'}//${location.host}/api/control`);
    opened=now;lastAck=now;
    ws.onopen=()=>{authSent=performance.now();ws.send(JSON.stringify({token,client}));};
    ws.onmessage=e=>{
     if(socket!==ws)return;
     try{
      const m=JSON.parse(e.data),at=performance.now();
      const begin=m.ready?authSent:sent.get(m.seq);
      if(Number.isFinite(m.server_mono)&&begin!==undefined){
       // Server send time lies between our send and receive times. The old
       // receive-only estimate charged the downlink delay against input TTL.
       lower=Math.max(lower,m.server_mono-at/1000);
       upper=Math.min(upper,m.server_mono-begin/1000);
       if(upper<lower)upper=lower; // clock drift / timestamp resolution
       // Bounded midpoint: asymmetric links must never add more than 90 ms
       // to the old conservative estimate (server future limit is 500 ms).
       offset=lower+Math.min(.09,(upper-lower)/2);
       diagnostic({control_rtt_ms:at-begin,clock_bound_ms:Math.max(0,(upper-lower)*1000),clock_correction_ms:(offset-lower)*1000});
      }
      if(m.ready){ready=true;lastAck=at;return;}
      if(m.accepted){lastAck=at;if(begin!==undefined)ack(at-begin);}
      if(m.reason==='expired')diagnostic({expired:true});
      for(const seq of sent.keys())if(seq<=m.seq)sent.delete(seq);
     }catch{fail();}
    };
    ws.onclose=ws.onerror=()=>{if(socket===ws)fail();};
    return false;
   }
   if(now-(ready?lastAck:opened)>1200){fail();return false;}
   // No offline queue. Skip a tick when the previous bytes haven't drained.
   if(!ready)return false;
   if(socket.bufferedAmount>0){diagnostic({buffered:true});return false;}
   const payload={...body,until:now/1000+offset+.4};
   try{socket.send(JSON.stringify(payload));sent.set(body.seq,now);while(sent.size>64)sent.delete(sent.keys().next().value);return true;}
   catch{fail();return false;}
  }
 };
}
