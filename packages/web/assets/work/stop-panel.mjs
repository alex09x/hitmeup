/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */
import {el,button,errorBox} from "./ui.mjs";

// A conversation between projects that stopped at the round limit, in 'For you':
// the thread, what each side proposes, and (for the asking project) the two
// decisions: accept the answer of the other project, or order it to do the work.
export function stopPanel(ctx, project, item, loc) {
  const stop=item.stop, note=el("p","note");
  note.setAttribute("role","status");
  const thread=el("div","stack",...(stop.thread||[]).map(m=>
    el("p","note",(m.author?.name||"?")+" ("+(m.author?.project||"?")+"): "+(m.body||""))));
  const sides=["asked","asking"].map(side=>{
    const p=stop.positions?.[side]||{};
    const kids=[el("b","",(p.project||side)+(p.text?" proposes":" has no answer")),el("p","",p.text||"")];
    if(p.question)kids.push(el("p","note","Last question: "+p.question));
    return el("div","finding",...kids);
  });
  const box=el("div","stack",
    el("h3","h3","Stopped after "+stop.rounds+" of "+stop.rounds_max+" rounds"),thread,...sides);
  if(!(stop.decide||[]).length||!loc.ticket){
    box.append(el("p","note","The asking project decides: it accepts the answer or orders the work."));
    return box;
  }
  const path="/projects/"+encodeURIComponent(project)+"/requests/"+encodeURIComponent(loc.request)+
    "/tickets/"+encodeURIComponent(loc.ticket)+"/ask/decide";
  const buttons=[];
  const send=async decision=>{
    buttons.forEach(b=>{b.disabled=true;});
    try{
      await ctx.api(path,{method:"POST",signal:ctx.signal,body:{decision}});
      note.textContent=decision==="accept"?"Accepted the answer.":"Ordered the work.";
      if(ctx.refresh)await ctx.refresh();
    }catch(e){
      if(!ctx.signal?.aborted)note.replaceChildren(errorBox(e));
      buttons.forEach(b=>{b.disabled=false;});
    }
  };
  if(stop.decide.includes("accept"))buttons.push(button("Accept the answer","btn btn--primary",()=>send("accept")));
  buttons.push(button("Order the work","btn",()=>send("work")));
  box.append(...buttons,note);
  return box;
}
