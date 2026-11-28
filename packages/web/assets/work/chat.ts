/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */
import {el,anchor,button,errorBox} from "./ui.mjs";
import {chatKey,sendAddress,title,sameChat,messageView,timeline,presentMessages,workLink} from "./chat-view.mjs";
import {trackFields,showUnplaced,showKept} from "./form-drafts.mjs";
import {trackedSend,pendingSend,forgetSend,onSends} from "./pending-sends.mjs";

function threadHeading(ctx:any,summary:any,messages:any[]){
  if(summary?.work)return el("span","chat-thread-title",workLink(ctx,summary.work)," ",summary.work.title);
  const root=summary?.root||messages.find(m=>m.id===m.thread);
  if(!root)return "Conversation";
  const lead=root.deleted?"Message deleted":(root.body||"Message").replace(/\s+/g," ").trim();
  const words=lead.split(" ");const snippet=Array.from(words.slice(0,9).join(" ")).slice(0,90).join("");
  return (root.from?.name||"Message")+" · "+snippet+(lead.length>snippet.length?"…":"");
}
const enc=encodeURIComponent;
// How far back a chat reads to find the message of a kept edit.
const KEPT_EDIT_PAGES=20;
const writers=new Set(["owner","admin","member"]);
export function openChat(ctx: any) {
  const root=el("section","chat-screen"+(ctx.chat?" chat-screen--detail":"")+(ctx.thread?" chat-screen--thread":""));
  const list=el("aside","chat-list"), detail=el("section","chat-detail"), heading=el("header","chat-heading");
  const pins=el("section","chat-pins"), transcript=el("div","chat-transcript"), compose=el("div","chat-compose"), status=el("div","chat-status");
  transcript.setAttribute("aria-label",ctx.thread?"Thread messages":"Chat messages");
  status.setAttribute("role","status");
  detail.append(heading,pins,transcript,compose);root.append(list,detail,status);
  let generation=0, pages=1, next: string|null=null, composer: HTMLElement|null=null, composerKey="", writable=false;
  let active=ctx.chat || "", draft=active.startsWith("dm:@"), selected: any=null, rights="", lease=0;
  const log=timeline(transcript),actions=writers.has(ctx.role)?[newConversation(false),newConversation(true)]:[];
  const older=button("Load older messages","btn btn--line",async()=>{older.disabled=true;pages++;try{await refresh();}catch{pages=Math.max(1,pages-1);}finally{older.disabled=false;}});
  const location=(chat?: string,thread?: string)=>({view:"chat",project:ctx.project,...(chat?{chat}:{}),...(thread?{thread}:{})});
  const alive=()=>!ctx.signal?.aborted;
  let currentRead:AbortController|null=null,scopeSeen="",verified=true;
  let validationPending=false,latest:Promise<boolean>|null=null;
  let catalogueBlocked=false;
  function suspend(){validationPending=true;verified=false;writable=false;root.inert=true;root.dataset.rechecking="true";}
  function recheck(){catalogueBlocked=true;generation++;currentRead?.abort();suspend();}
  const clear=()=>{lease++;log.reset();selected=null;writable=false;composer=null;composerKey="";rights="";heading.replaceChildren();pins.replaceChildren();transcript.replaceChildren();compose.replaceChildren();};
  ctx.signal?.addEventListener("abort",()=>{generation++;clear();list.replaceChildren();status.replaceChildren();},{once:true});
  function navigate(chat?: string,thread?: string){if(alive())ctx.go(location(chat,thread));}
  function drawList(items: any[]) {
    list.replaceChildren(el("h1","h2","Chats"));
    for(const [kind,label] of [["group","Groups"],["dm","Direct"]]) {
      const section=el("section","chat-list__group",el("h2","h3",label));
      for(const item of items.filter(v=>v.kind===kind)) {
        const label=el("span","chat-list__name",el("span","",title(item)));
        const link=anchor("",ctx.link(location(item.ref)),"chat-list__item");link.append(label);
        link.dataset.chatRef=item.ref;
        if(item.ref===active)link.setAttribute("aria-current","page");
        if(item.last)link.append(el("small","note",(item.last.from?.name?item.last.from.name+": ":"")+item.last.preview));
        if(item.unread){
          const count=item.unread+(item.unread_more?"+":"");const badge=el("span","chat-unread",count);
          badge.setAttribute("aria-label",count+" unread messages");label.append(badge);
        }
        section.append(link);
      }
      if(!items.some(v=>v.kind===kind))section.append(el("p","note","No conversations yet."));
      list.append(section);
    }
    list.append(...actions);
  }
  function newConversation(group: boolean) {
    const box=el("details","chat-new",el("summary","",group?"New group":"New direct message"));
    const input=el("input","field");input.setAttribute("aria-label",group?"Group name":"Recipient address");input.placeholder=group?"Group name":"@address";
    const feedback=el("div","note");
    // Creating a group outlives this screen: while it runs or its result is
    // unknown it holds the reload, and the same name goes again with its key.
    const sendId=JSON.stringify(["new-group",ctx.scope,ctx.project,ctx.user]);
    const reasons={busy:"A group is being created in project "+ctx.project+". Wait until it ends.",
      unknown:"Whether the group in project "+ctx.project+" was created is unknown. Open the project's chats and press «Create group» again."};
    const paint=()=>{if(!ctx.signal?.aborted)start.disabled=group&&pendingSend(sendId)?.busy===true;};
    const start=button(group?"Create group":"Continue","btn btn--line",async()=>{
      if(!alive() || !writers.has(ctx.role) || start.disabled)return;
      const value=input.value.trim();if(!value)return;
      start.disabled=true;
      try {
        if(group){
          const result:any=await trackedSend(sendId,ctx.project,{name:value},reasons,
            key=>ctx.api(ctx.scope+"/groups",{method:"POST",body:{name:value},key}));
          if(alive())navigate("#"+(result.name || value.replace(/^#/,"")));
        }else{
          if(!/^@[^\s,]+$/.test(value))throw new Error("Enter one complete @address.");
          // A GET resolves an existing authorized DM without creating one.
          navigate("dm:"+value);
        }
      }catch(e){if(alive())feedback.replaceChildren(errorBox(e));}
      finally{paint();}
    });
    if(group){
      onSends(paint,ctx.signal);paint();
      const unsettled=pendingSend(sendId);
      if(unsettled){input.value=(unsettled.data as any)?.name??"";box.open=true;
        if(unsettled.unknown)feedback.replaceChildren(reasons.unknown);}
      // Another name is another group: the unknown creation is given up.
      input.addEventListener("input",()=>forgetSend(sendId,(data:any)=>data?.name===input.value.trim()));
    }
    // A typed group name or address is a draft; it comes back after a reload.
    const kept=trackFields({key:JSON.stringify([group?"new-group":"new-dm",ctx.project,ctx.user]),label:group?"New group":"New direct message",
      fields:{name:input},signal:ctx.signal,onRestore:()=>{box.open=true;},project:ctx.project,roles:[...writers]});
    box.append(input,start,feedback);if(kept)showKept(kept);return box;
  }
  function drawComposer(address: string, replyTo?: string) {
    if(!writable || !ctx.chatTools?.composer){compose.replaceChildren(el("p","note",writable?"Message composer unavailable.":"This conversation is read only."));return;}
    const key=chatKey(ctx.project,selected?.ref || active,ctx.thread);
    if(key===composerKey && composer)return;
    // Actions from a previous rights snapshot cannot mutate after revocation.
    const allowed=rights;
    const actionCtx={...ctx,chat:selected?.ref || active,api:(path: string,opts: any={})=>{
      if(!alive() || !writable || rights!==allowed) return Promise.reject(new Error("Chat permissions changed. Refresh this conversation."));
      return ctx.api(path,{...opts,signal:ctx.signal});
    }};
    // A new direct message created since the route named its address takes
    // the draft written to that address.
    const routed=ctx.chat||"",former=routed.startsWith("dm:@")&&routed!==(selected?.ref||active)?
      {address:routed,key:chatKey(ctx.project,routed,ctx.thread)}:undefined;
    composer=ctx.chatTools.composer(actionCtx,{address,replyTo,key,former,onSent:async(receipt: any)=>{
      if(!alive() || rights!==allowed)return;
      const message=receipt?.message || receipt;
      if(draft && message?.chat?.id){draft=false;navigate(message.chat.kind==="dm"?message.chat.id:"#"+message.chat.name);}
      await refresh();
    }});
    composerKey=key;compose.replaceChildren(composer);
  }
  function refresh(options:{signal?:AbortSignal,recheck?:boolean}={}):Promise<boolean>{
    const task=readSnapshot(options).then(ok=>ok===undefined&&latest&&latest!==task?latest:ok===true);
    latest=task;return task;
  }
  async function readSnapshot(options:{signal?:AbortSignal,recheck?:boolean}) {
    if(options.recheck){catalogueBlocked=false;suspend();}
    else if(catalogueBlocked)return false;
    const revision=++generation;
    currentRead?.abort();
    currentRead=new AbortController();
    const signal=AbortSignal.any([ctx.signal,currentRead.signal,...(options.signal?[options.signal]:[])]);
    const read=async(path:string)=>{signal.throwIfAborted();const result=await ctx.api(ctx.scope+path,{signal});signal.throwIfAborted();return result;};

    if(!alive())return;
    status.replaceChildren();
    // Check every new snapshot. The server also checks each write.
    let items:any[]=[];
    try {
      const data=await read("/chats");
      if(signal.aborted||revision!==generation)return;
      items=data.items || [];
      ctx.chatTools?.keepDraftChats?.(ctx,items);
      selected=items.find((v: any)=>v.ref===active||v.id===active);
      const scope=selected?JSON.stringify([selected.id,selected.my_role,selected.may_post,selected.may_pin,selected.read_scope]):"";
      if(scopeSeen&&scopeSeen!==scope){
        clear();verified=false;
        selected=items.find((c:any)=>c.ref===active||c.id===active);
      }
      scopeSeen=scope;
      if(draft && !selected) {
        // By-name reads never create a DM. A missing thread is a local draft.
        try {
          const page=await read("/chats/"+enc(active)+"/messages?limit=50");
          if(signal.aborted || revision!==generation)return;
          const m=page.items?.[0];
          if(m){
            items=(await read("/chats")).items || [];
            selected=items.find((v:any)=>v.id===m.chat.id);
            if(selected){draft=false;active=selected.ref;}
          }
        }catch(e: any){if(e.status!==404)throw e;}
      }
      if(signal.aborted || revision!==generation)return;
      drawList(items);
      if(!active){clear();heading.append(el("h2","h2","Your conversations"));transcript.append(el("p","note","Choose a group or direct message."));validationPending=false;delete root.dataset.rechecking;root.hidden=false;root.inert=false;return true;}
      // Directory membership is not an authorization check for a deep link.
      // The scoped message read enforces the access floor; absent permission
      // metadata permits reading only, never new mutation controls.
      if(!selected && !draft && ctx.thread){
        const parent=await read("/messages/"+enc(ctx.thread));
        const chat=parent.chat;
        if(chat && (chat.id===active || (chat.kind==="group"&&"#"+chat.name===active)))
          selected={...chat,ref:active,may_post:false,may_pin:false};
      }
      if(!selected && !draft)throw Object.assign(new Error("This conversation is no longer available."),{status:404});
      const canPost=draft?writers.has(ctx.role):(selected.may_post??(writers.has(ctx.role)&&["member","admin"].includes(selected.my_role)));
      if(selected)active=selected.ref;
      let messages: any[]=[], pinned: any[]=[], replyTo=ctx.thread,threadSummary:any=null;
      const summaries:Record<string,any>={};
      if(!draft){
        if(ctx.thread){
          // The route chooses the reply target, even when it is a nested reply.
          const parent=await read("/messages/"+enc(ctx.thread));
          if(!sameChat(parent,selected))throw new Error("The thread belongs to another conversation.");
          const thread=await read("/threads/"+enc(parent.id)+"?summaries=1");
          threadSummary=thread.thread_summary;
          messages=(thread.items || []).filter((m: any)=>sameChat(m,selected));
          if(!messages.some(m=>m.id===parent.id))messages.unshift(parent);
          next=null;
        }else{
          // A kept edit of a message on an older page reads back to it, so
          // that its editor opens in place instead of a text to copy.
          const wanted:string[]=ctx.chatTools?.keptEditIds?.(ctx)||[];
          const missing=()=>wanted.some(id=>!messages.some(m=>m.id===id));
          let cursor: string|null=null,page=0;
          for(;;){
            const result=await read("/chats/"+enc(active)+"/messages?limit=50&summaries=1"+(cursor?"&before="+enc(cursor):""));
            Object.assign(summaries,result.thread_summaries);
            messages=[...(result.items || []),...messages];cursor=result.next;page++;
            if(!cursor || (page>=pages && (page>=KEPT_EDIT_PAGES || !missing())))break;
          }
          pages=Math.max(pages,page);
          next=cursor;
        }
        const result=await read("/chats/"+enc(active)+"/pins");
        pinned=(result.items || []).map((pin: any)=>pin.message).filter((msg: any)=>msg && sameChat(msg,selected));
      }
      if(signal.aborted || revision!==generation)return;
      const newRights=JSON.stringify([lease,active,ctx.role,selected?.my_role,canPost,selected?.may_pin]);
      if(rights && rights!==newRights){compose.replaceChildren();composer=null;composerKey="";}
      rights=newRights;writable=canPost;
      heading.replaceChildren(anchor(ctx.thread?"← Back to conversation":"← Back to chats",ctx.link(ctx.thread?location(active):location()),"back"),
        el("div","chat-project",ctx.project),el("h1","h1",ctx.thread?threadHeading(ctx,threadSummary,messages):selected?title(selected):active.slice(3)));
      const canModerate=ctx.role==="owner" || ctx.role==="admin" || selected?.my_role==="admin";
      const canPin=selected?.may_pin??false;
      const render=(msg: any,parentPreview:string)=>{
        const snapshot=rights;
        const toolsCtx={...ctx,chat:active,api:(path: string,opts: any={})=>{
          if(!alive() || !verified || snapshot!==rights || !selected) return Promise.reject(new Error("Chat permissions changed."));
          return ctx.api(path,{...opts,signal:ctx.signal});
        }};
        return messageView(toolsCtx,msg,{canPost,canPin,canModerate,parentPreview,wake:msg.my_delivery?.wake===true,
          onReply:()=>{if(alive() && snapshot===rights)navigate(active,msg.id);},onChanged:refresh});
      };
      verified=true;root.hidden=false;
      pins.replaceChildren();
      if(pinned.length)pins.append(el("strong","h3","Pinned"),...pinned.map(m=>anchor((m.body||"Pinned message").slice(0,80),ctx.link(location(active,m.id)),"chip")));
      const pinnedIds=new Set(pinned.map(m=>m.id));
      const unique=[...new Map(messages.map(m=>[m.id,{...m,pinned:pinnedIds.has(m.id)}])).values()].sort((a:any,b:any)=>a.seq-b.seq);
      drawComposer(selected?sendAddress(selected):active,replyTo);
      log.update(presentMessages(unique,summaries,Boolean(ctx.thread)),rights,render,(next&&!ctx.thread)?older:null,
        draft?"Write the first message. Nothing is created until you send.":"No messages yet.");
      validationPending=false;delete root.dataset.rechecking;root.inert=false;
      // Kept drafts of this screen whose message or place is gone stay
      // readable, while this role may still post there.
      showUnplaced(undefined,(name:string)=>name===ctx.project?ctx.role:undefined);
      ctx.chatTools?.showUnplacedChats?.(ctx,items,writers.has(ctx.role));
      return true;
    }catch(e){
      if(signal.aborted || revision!==generation)return;
      if(signal.aborted)return;
      const listed=Boolean(selected)&&items.includes(selected);
      if(!selected||e.status===403||e.status===404||validationPending){clear();list.replaceChildren();}
      // A thread that is gone in a chat the list still gives: its kept
      // reply and other kept texts of this screen stay readable for copying.
      if(e.status===404&&listed){
        showUnplaced(undefined,(name:string)=>name===ctx.project?ctx.role:undefined);
        ctx.chatTools?.showUnplacedChats?.(ctx,items,writers.has(ctx.role));
      }
      delete root.dataset.rechecking;
      root.hidden=false;root.inert=false;
      status.replaceChildren(errorBox(e),button("Retry","btn btn--line",()=>void refresh().catch(()=>{})));
      if(e.status!==403&&e.status!==404)throw e;
      validationPending=false;return true;
    }
  }
  return {root,refresh,recheck};
}
