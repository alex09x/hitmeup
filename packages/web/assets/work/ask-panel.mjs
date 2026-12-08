/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */
import {el,errorBox} from "./ui.mjs";

// The cross-project ask on the pages: the Ask form and the wait badge on the
// asking Ticket, the origin on the asked Request, and the thread both show.

const section=(title,...children)=>{
  const node=el("section","panel",el("h2","h3",title),...children);
  node.dataset.key=title;
  return node;
};

/// «waits for B/code · building»: the badge of a Ticket whose ask is open.
export function waitBadge(ask){
  if(!ask||!ask.open||!ask.waits_for)return null;
  return "waits for "+ask.waits_for+(ask.state?" · "+ask.state:"");
}

/// What an ended ask came to, as a line; null while it is open.
export function outcomeText(ask){
  if(!ask||ask.open||!ask.outcome)return null;
  const names={done:"done",cancelled:"cancelled",link_revoked:"link revoked",withdrawn:"withdrawn",answered:"answered"};
  const parts=[names[ask.outcome]||ask.outcome];
  if(ask.note)parts.push(ask.note);
  if(ask.answer)parts.push(ask.answer);
  return ask.project+" · "+parts.join(" · ");
}

// A draft key of this form is new whenever its words change: the same key is
// the same ask, and a changed text under one key is refused.
const newKey=()=>globalThis.crypto?.randomUUID?.()??String(Date.now())+Math.random();

/// The form «Ask another project». Not drawn unless the Ticket may ask, the
/// viewer may edit it and an active link exists.
export function askForm(ctx,t,path,keep){
  if(!t.actions?.ask||!(t.ask_projects||[]).length)return null;
  const project=el("select","field");project.setAttribute("aria-label","Linked project");
  for(const name of t.ask_projects){const o=new Option(name,name);project.add(o);}
  const title=el("input","field");title.setAttribute("aria-label","Ask title");title.required=true;
  const text=el("textarea","field");text.rows=4;text.required=true;text.setAttribute("aria-label","Ask text");
  const submit=el("button","btn btn--primary","Ask");submit.type="submit";
  const note=el("div","note");note.setAttribute("role","status");
  const form=el("form","stack",
    el("label","stack","Project",project),el("label","stack","Title",title),el("label","stack","Text",text),submit);
  let key=newKey(),busy=false;
  for(const f of [project,title,text])f.addEventListener("input",()=>{key=newKey();});
  form.addEventListener("submit",async e=>{
    e.preventDefault();
    if(busy||!title.value.trim()||!text.value.trim()||ctx.signal?.aborted)return;
    busy=true;submit.disabled=true;
    try{
      await ctx.api(path+"/ask",{method:"POST",signal:ctx.signal,
        body:{project:project.value,title:title.value.trim(),text:text.value.trim(),idempotency_key:key,if_rev:t.rev}});
      if(!ctx.signal?.aborted&&form.isConnected)await ctx.refresh();
    }catch(err){
      if(ctx.signal?.aborted)return;
      note.replaceChildren(errorBox(err));
    }finally{busy=false;submit.disabled=false;}
  });
  keep?.("ask","Ask another project",{project,title,text});
  return section("Ask another project",form,note);
}

/// The Ticket's ask: its badge, the state over there, the outcome, and the form.
export function askPanel(ctx,t,path,keep){
  const ask=t.ask;
  const form=askForm(ctx,t,path,keep);
  if(!ask)return form;
  const badge=waitBadge(ask),ended=outcomeText(ask);
  const rows=[el("p","bodytext ask-badge",badge||ended||"Asked "+ask.project)];
  if(ended&&badge===null&&ask.commits?.length)
    rows.push(el("ul","list",...ask.commits.map(c=>el("li","",[c.title,c.sha].filter(Boolean).join(" · ")))));
  const shown=section("Ask to "+ask.project,...rows);
  return form?el("div","stack",shown,form):shown;
}

/// Where the Request came from: the asking project, its Ticket and the person.
export function originPanel(origin){
  if(!origin)return null;
  const ticket=[origin.ticket?.name,origin.ticket?.title].filter(Boolean).join(" · ");
  const rows=[el("p","bodytext","from project "+origin.project+(ticket?", "+ticket:"")),
    el("p","bodytext","asked by "+origin.asked_by)];
  if(origin.answer_lost)rows.push(el("p","note","The answer has nowhere to go: the link to "+origin.project+" is revoked."));
  return section("Asked from "+origin.project,...rows);
}

/// One message line: who (and from which project), when it was placed.
function line(m){
  const who=m.author?.name+" · "+m.author?.project;
  return el("li","ask-message",el("strong","",who),el("span","note",m.pos==null?" · pending":" · #"+m.pos),
    el("p","bodytext work-text",String(m.body||"").replace(/\r\n?/g,"\n")));
}

/// The shared thread of the ask, in the order B assigned, with a post field
/// when the viewer has write access to this side's board.
export function threadPanel(ctx,url,messages,mayPost,keep){
  const list=(messages||[]).length?el("ul","list ask-thread",...messages.map(line)):el("p","bodytext","No messages yet.");
  const parts=[list];
  if(mayPost){
    const body=el("textarea","field");body.rows=2;body.required=true;body.setAttribute("aria-label","Message to the other project");
    const send=el("button","btn btn--line","Post");send.type="submit";
    const note=el("div","note");note.setAttribute("role","status");
    const form=el("form","stack",body,send);
    let busy=false;
    form.addEventListener("submit",async e=>{
      e.preventDefault();
      const text=body.value.trim();
      if(busy||!text||ctx.signal?.aborted)return;
      busy=true;send.disabled=true;
      try{
        await ctx.api(url,{method:"POST",signal:ctx.signal,body:{body:text}});
        body.value="";
        if(!ctx.signal?.aborted&&form.isConnected)await ctx.refresh();
      }catch(err){
        if(ctx.signal?.aborted)return;
        note.replaceChildren(errorBox(err));
      }finally{busy=false;send.disabled=false;}
    });
    keep?.("thread","Message to the other project",{body});
    parts.push(form,note);
  }
  return section("Thread",...parts);
}
