/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */
import {anchor, conversationTime, el} from "./ui.mjs";
import {arrive} from "./motion.mjs";

export const chatKey = (project: string, chat: string, thread?: string) => JSON.stringify([project,chat,thread || null]);
export function sendAddress(chat: any) {
  // The stable DM id is itself an authorized send address. Never derive an
  // address from a display name, especially for federated participants.
  return chat?.kind === "dm" ? chat.id : chat?.ref;
}
export function title(chat: any) {
  return chat.kind === "dm" ? (chat.with || []).map((p: any)=>p.name || p.address || p.id).join(", ") || "Direct message" : chat.ref;
}
export function sameChat(msg: any, chat: any) {
  return msg.chat?.id === chat.id && msg.chat?.kind === chat.kind;
}
// Keep the visible row and its screen offset when older pages are prepended.
export function timeline(transcript:HTMLElement){
  const rows=new Map<string,{seq:number,stamp:string,node:HTMLElement}>();
  let newest:number|null=null;
  function reset(){rows.clear();newest=null;}
  function update(messages:any[],rights:string,render:Function,older:HTMLElement|null,empty:string){
    const atEnd=transcript.scrollHeight-transcript.clientHeight-transcript.scrollTop<=48;
    const y=transcript.scrollTop,top=transcript.getBoundingClientRect?.().top;
    const sequence=new Map(messages.map(m=>[m.id,m.seq]));
    const first=Array.from(transcript.children).find((n:any)=>n.dataset?.messageId&&sequence.get(n.dataset.messageId)===rows.get(n.dataset.messageId)?.seq&&n.getBoundingClientRect?.().bottom>top) as HTMLElement|undefined;
    const offset=first?.getBoundingClientRect?.().top;
    const byId=new Map(messages.map(m=>[m.id,m]));
    const nodes:HTMLElement[]=older?[older]:[];
    for(const m of messages){
      const parent=byId.get(m.reply_to);
      const preview=parent?(parent.from?.name||"Someone")+" · "+(parent.deleted?"Message deleted":(parent.body||"Message").replace(/\s+/g," ").slice(0,85)):"";
      const stamp=JSON.stringify([m,preview,rights]);
      let item=rows.get(m.id);
      if(item?.stamp!==stamp){
        const node=render(m,preview);
        if(item && item.node.dataset.actionRights===rights && !m.deleted){
          const action:any=item.node.querySelector?.(".chat-actions");
          if(action?.retainAction)node.querySelector?.(".chat-actions")?.replaceWith(action);
        }
        node.dataset.actionRights=rights;
        if(!item&&newest!==null&&m.seq>newest&&typeof node.animate==="function")arrive(node);
        item={seq:m.seq,stamp,node};rows.set(m.id,item);
      }
      nodes.push(item.node);
    }
    for(const id of rows.keys())if(!byId.has(id))rows.delete(id);
    if(!messages.length)nodes.push(el("p","note",empty));
    if(typeof transcript.insertBefore==="function"){
      const keep=new Set(nodes);
      for(const node of [...transcript.children])if(!keep.has(node as HTMLElement))node.remove();
      nodes.forEach((node,i)=>{if(transcript.children[i]!==node)transcript.insertBefore(node,transcript.children[i]||null);});
    }else transcript.replaceChildren(...nodes);
    if(newest===null||atEnd)transcript.scrollTop=transcript.scrollHeight;
    else if(first&&offset!==undefined){
      const now=rows.get(first.dataset.messageId!)?.node.getBoundingClientRect?.().top;
      if(now!==undefined)transcript.scrollTop+=now-offset;
    }else transcript.scrollTop=y;
    newest=messages.at(-1)?.seq??0;
  }
  return {reset,update};
}
export function workLink(ctx:any,work:any){
  const loc={project:ctx.project,request:work.request,...(work.ticket?{ticket:String(work.ticket)}:{})};
  return anchor(work.code||work.request,ctx.link(loc),"chat-work-code");
}
export function presentMessages(messages:any[],summaries:Record<string,any>,inThread:boolean){
  const rows=new Map<string,any>();
  for(const m of messages){
    const s=summaries[m.thread||m.id];
    if(!inThread&&s?.work&&s.root&&m.work_event){
      rows.set(s.root_id,{...s.root,id:s.root_id,seq:m.seq,workGroup:s});
    }else{
      rows.set(m.id,{...m,replyInfo:!inThread&&s?.root_id===m.id&&s.replies>0?s:null});
    }
  }
  return [...rows.values()].sort((a,b)=>a.seq-b.seq);
}
function activity(label:string,n:number,at:any){
  const noun=n===1?label:label==="reply"?"replies":"updates";
  const meta=el("span","chat-thread-count",String(n)+" "+noun);
  const time=conversationTime(at);if(time)meta.append(" · last ",time);
  return meta;
}
export function messageView(ctx: any, msg: any, options: any) {
  const target=ctx.link({view:"chat",project:ctx.project,chat:ctx.chat,thread:msg.id});
  if(msg.workGroup){
    const s=msg.workGroup, heading=anchor(s.work.title,target,"chat-work-title");
    const open=anchor("",target,"chat-summary-link");open.append(activity("update",s.updates,s.last_at));
    const box=el("article","chat-work-summary",el("div","chat-work-head",workLink(ctx,s.work),heading),open);
    box.dataset.messageId=msg.id;box.dataset.workThread=s.root_id;
    return box;
  }
  if(ctx.thread&&msg.work_event){
    const event=el("p","chat-event",el("span","chat-event-mark","·"),el("span","",msg.deleted?"Message deleted":msg.body),conversationTime(msg.created_at));
    event.dataset.messageId=msg.id;return event;
  }
  const wake=msg.my_delivery?.wake===true;
  const row=el("article","chat-message"+(wake?" chat-message--you":""));
  row.dataset.message=row.dataset.messageId=msg.id;row.dataset.unread=String(msg.my_delivery?.unread===true);
  const who=msg.from?.name || msg.from?.address || msg.from?.id || "Unknown sender";
  const isAgent=msg.from?.kind==="agent"||msg.from?.kind==="service";
  const avatar=el("span","av"+(isAgent?" av--agent":""),Array.from(who)[0]?.toUpperCase());
  avatar.setAttribute("aria-hidden","true");
  const body=el("div","chat-message__copy");
  body.append(el("header","chat-message__by",el("strong","",who),isAgent?el("span","badge","agent"):null,conversationTime(msg.created_at),
    msg.edited_at ? el("span","note","edited") : null));
  if(msg.reply_to&&(!ctx.thread||msg.reply_to!==msg.thread))body.append(anchor("↳ "+(options.parentPreview||"Reply to message"),ctx.link({view:"chat",project:ctx.project,chat:ctx.chat,thread:msg.reply_to}),"chat-parent"));
  body.append(el("div","chat-message__body",msg.deleted ? "Message deleted" : msg.body ?? "Content unavailable"));
  for(const f of msg.deleted?[]:msg.attachments||[]){
    if(f.expired||f.available===false)body.append(el("span","chat-file",f.name+(f.expired?" · expired":" · unavailable")));
    else{
      const get=el("button","chat-file",f.name);get.type="button";
      get.setAttribute("aria-label","Download "+f.name);
      get.addEventListener("click",async()=>{get.disabled=true;
        try{await ctx.chatTools.downloadFile(ctx,f);}
        catch(err){if(!ctx.signal.aborted)get.after(el("span","error",err.message));}
        finally{get.disabled=false;}
      });body.append(get);
    }
  }
  if(msg.replyInfo){
    const more=anchor("",target,"chat-summary-link");more.append(activity("reply",msg.replyInfo.replies,msg.replyInfo.last_at));
    body.append(more);
  }
  const tools=el("div","chat-tools");
  if(ctx.chatTools?.messageActions)tools.append(ctx.chatTools.messageActions(ctx,msg,options));
  if(!ctx.thread)tools.append(anchor("Open thread",target,"chat-thread-link"));
  const reveal=el("button","chat-more","⋯");reveal.type="button";
  reveal.setAttribute("aria-label","Message actions");reveal.setAttribute("aria-expanded","false");
  let expanded=false;const toggle=()=>{expanded=!expanded;row.dataset.expanded=String(expanded);reveal.setAttribute("aria-expanded",String(expanded));};
  reveal.addEventListener("click",toggle);
  row.addEventListener("click",(e:MouseEvent)=>{
    if(globalThis.matchMedia?.("(max-width:900px)").matches&&!(e.target as Element).closest("button,a,input,textarea"))toggle();
  });
  body.append(tools);row.append(reveal);
  row.append(avatar,body);return row;
}
