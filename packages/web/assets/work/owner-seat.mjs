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

// The server computes why an agent may not act in a group (its owner has no
// seat there) and whether the viewer may fix it; this only renders that.

/** One plain sentence: who has no seat where, and what to do. */
export function seatReasonText(r){
  const owner=r.owner_name||"its owner";
  if(r.fix==="add_to_project")
    return owner+" is not a member of this project, so "+r.agent_name+" may not act in group "+r.group_name+". Add them to the project first.";
  if(r.fix==="raise_role")
    return "Owner "+owner+" has only a reader seat in group "+r.group_name+", so "+r.agent_name+" may not act there. Raise the seat to member.";
  return "Owner "+owner+" has no seat in group "+r.group_name+", so "+r.agent_name+" may not act there. Give the owner a member seat.";
}

/** The reason, the command that mends it, and (when the server says the viewer may) the Give seat button. */
export function seatNotice(ctx,r,cls="note"){
  const box=el("div","stack owner-seat",el("p",cls,seatReasonText(r)));
  if(r.command)box.append(el("p","note mono",r.command));
  if(r.can_give!==true||r.fix!=="give_seat")return box;
  const msg=el("div","note");msg.setAttribute("role","status");
  const give=button("Give seat","btn btn--line",async()=>{
    give.disabled=true;
    try{
      await ctx.api(ctx.scope+"/groups/"+encodeURIComponent(r.group_name)+"/owner-seat",
        {method:"POST",body:{agent:r.agent_name},signal:ctx.signal});
      await ctx.refresh();
    }catch(e){
      if(ctx.signal?.aborted)return;
      msg.replaceChildren(errorBox(e));give.disabled=false;
    }
  });
  box.append(el("div","row",give,msg));
  return box;
}
