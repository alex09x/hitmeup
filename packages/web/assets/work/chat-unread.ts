/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */
type Project = {id:string,name:string,principal_id:string};
type Count = {count:number, more:boolean};
type Chat = {unread:number, unread_more:boolean};

export function sumUnread(rows:Chat[]):Count {
  return {count:rows.reduce((sum,c)=>sum+c.unread,0),more:rows.some(c=>c.unread_more)};
}

// Only the selected project's numeric total is retained. A notice during a
// read calls for another snapshot before its cursor can be acknowledged.
export function unreadCounter(api:Function,changed:()=>void){
  let project:Project|null=null, life=new AbortController();
  let value:Count|null=null, pending:Promise<void>|undefined, again=false;
  function reset(){
    life.abort();life=new AbortController();project=null;value=null;pending=undefined;again=false;
    changed();
  }
  function read():Promise<void>{
    if(!project)return Promise.resolve();
    again=true;
    if(pending)return pending;
    const {signal}=life, url="/projects/"+encodeURIComponent(project.name)+"/chats";
    const job=(async()=>{
      try{
        while(again&&!signal.aborted){
          again=false;
          const response=await api(url,{signal});
          if(!signal.aborted){value=sumUnread(response.items);changed();}
        }
      }catch(err){
        if(!signal.aborted){value=null;changed();throw err;}
      }finally{if(!signal.aborted)pending=undefined;}
    })();
    pending=job;return job;
  }
  function select(p:Project|undefined){
    if(project?.id===p?.id&&project?.principal_id===p?.principal_id)return;
    reset();project=p??null;if(project)void read().catch(()=>{});
  }
  return {select,read,reset,get value(){return value;},get project(){return project;}};
}

// Merely fetching a page must not consume unseen deliveries. Mark a message
// once it is on screen in the active document; acknowledgments are separate.
export function markVisibleReads(root:HTMLElement,ctx:any){
  const seen=new Set<string>(),queued=new Set<string>();
  const visible=new Set<string>(),attempts=new Map<string,number>(),timers=new Map<string,ReturnType<typeof setTimeout>>();
  let active=0;
  function pump(){
    if(ctx.signal.aborted||document.visibilityState!=="visible"||root.hidden||root.inert)return;
    for(const id of queued){
      if(active>=3)break;
      queued.delete(id);
      if(seen.has(id))continue;
      seen.add(id);active++;
      void ctx.api(ctx.scope+"/deliveries/"+encodeURIComponent(id)+"/read",{method:"POST",signal:ctx.signal})
        .catch(error=>{
          seen.delete(id);
          if(error.status>=400&&error.status<500&&error.status!==408&&error.status!==429)return;
          const attempt=(attempts.get(id)||0)+1;attempts.set(id,attempt);
          if(attempt<=3&&!ctx.signal.aborted){
            timers.set(id,setTimeout(()=>{
              timers.delete(id);
              if(visible.has(id)&&!ctx.signal.aborted){queued.add(id);pump();}
            },250*2**(attempt-1)));
          }
        }).finally(()=>{active--;pump();});
    }
  }
  const observer=new IntersectionObserver(entries=>{
    for(const entry of entries){
      const id=(entry.target as HTMLElement).dataset.messageId;
      if(!id)continue;
      if(entry.isIntersecting&&entry.target.isConnected){visible.add(id);if(!timers.has(id))queued.add(id);}
      else {visible.delete(id);queued.delete(id);}
    }
    pump();
  });
  function scan(){
    observer.disconnect();queued.clear();visible.clear();
    for(const el of root.querySelectorAll("[data-message-id][data-unread=true]"))observer.observe(el);
  }
  const changes=new MutationObserver(scan);
  changes.observe(root,{childList:true,subtree:true,attributes:true,attributeFilter:["data-unread","hidden","inert"]});
  document.addEventListener("visibilitychange",scan,{signal:ctx.signal});
  ctx.signal.addEventListener("abort",()=>{observer.disconnect();changes.disconnect();queued.clear();visible.clear();for(const timer of timers.values())clearTimeout(timer);timers.clear();},{once:true});
  scan();
}
