/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */
import {headers,apiUrl} from "./data.mjs";
import {noteAnswer,noteVersion} from "./web-version.mjs";

// Fetch lets the browser send the same CSRF and version headers as its REST calls.
export async function readEvents(body,receive) {
  const reader=body.pipeThrough(new TextDecoderStream()).getReader();
  let buffer="",type="message",data=[],id="";
  try{
    for(;;){
      const {value,done}=await reader.read();
      if(done)break;
      buffer+=value;
      let nl;
      while((nl=buffer.indexOf("\n"))>=0){
        const line=buffer.slice(0,nl).replace(/\r$/,"");buffer=buffer.slice(nl+1);
        if(!line){
          if(data.length){const payload=JSON.parse(data.join("\n"));await receive({type,data:payload,id});}
          type="message";data=[];continue;
        }
        const pos=line.indexOf(":");
        const field=pos===-1?line:line.slice(0,pos);
        const text=pos===-1?"":line.slice(pos+1).replace(/^ /,"");
        if(field==="event")type=text;
        if(field==="id")id=text;
        if(field==="data")data.push(text);
      }
    }
  }finally{reader.releaseLock();}
}

export async function follow(signal,notify,status) {
  let cursor="",delay=1000;
  while(!signal.aborted){
    const ctrl=new AbortController();
    let opened;
    try {
      const h={...headers(),Accept:"text/event-stream"};
      if(cursor)h["Last-Event-ID"]=cursor;
      const response=await fetch(apiUrl("/work-stream"),{headers:h,credentials:"same-origin",cache:"no-store",signal:AbortSignal.any([ctrl.signal,signal])});
      if(signal.aborted)return;
      noteAnswer(response);
      if(response.status===401||response.status===403){await notify({type:"access"});return;}
      if(!response.ok || !response.headers.get("content-type")?.startsWith("text/event-stream"))
        throw new Error("Cannot open the update stream.");
      opened=performance.now();
      status("");
      await readEvents(response.body,async event=>{
        if(signal.aborted)return;
        // The first event of each connection names the web version, also when
        // the page skips a resumed ready or the first check fails.
        noteVersion(event.data?.web_version);
        await notify({...event,resumed:event.type==="ready"&&Boolean(h["Last-Event-ID"])});
        if(event.id)cursor=event.id;
      });
    } catch(e){if(signal.aborted)return;}
    finally{ctrl.abort();}
    if(signal.aborted)return;
    if(opened!==undefined && performance.now()-opened>=15000)delay=1000;
    status("Live updates are disconnected. Reconnecting…");
    await new Promise(resolve=>{
      function stop(){clearTimeout(timer);signal.removeEventListener("abort",stop);resolve();}
      const timer=setTimeout(stop,delay);
      signal.addEventListener("abort",stop,{once:true});
    });
    delay=Math.min(delay*2,30000);
  }
}
