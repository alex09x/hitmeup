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

// A link to the issue is shown only when it is a web link.
export function issueLink(url,text){
  if(typeof url!=="string"||!/^https?:\/\//i.test(url))return el("span","",text);
  const a=el("a","",text);a.href=url;a.rel="noreferrer noopener";
  return a;
}

// What a Request card says of its GitHub issue: the link and the author. A
// Request that came another way has no issue fields and shows nothing.
export function issueInfo(r){
  if(!r.issue_url&&!r.issue_number&&!r.issue_author)return null;
  const label=r.issue_number?"Issue #"+r.issue_number:"GitHub issue";
  const box=el("p","note",issueLink(r.issue_url,label));
  if(r.issue_author)box.append(" · by "+r.issue_author);
  if(r.approval==="pending")box.append(" · external author, waits for approval");
  box.dataset.issue="";
  return box;
}

// A Request made from an issue of an author the project does not trust, in
// 'For you': it waits for a person. Its text is not shown here (agents may not
// read it before approval either); the owner or an admin approves or rejects.
// Both moves refresh the list and the counter of the navigation.
export function issuePanel(ctx,project,item,store,previous){
  const note=el("p","note");note.setAttribute("role","status");
  if(previous)note.replaceChildren(...previous.childNodes);
  const box=el("div","stack",
    el("h3","h3","External author, waits for approval"),
    el("p","note","Issue by "+(item.issue_author||"an unknown author")+". "),
    ...(item.issue_url?[el("p","note",issueLink(item.issue_url,"Open the issue on GitHub"))]:[]));
  box.dataset.rev=String(item.rev??"");
  box.dataset.decide=String(item.may_decide===true);
  if(item.may_decide!==true){
    box.append(el("p","note","The owner or an admin of the project decides."));
    return box;
  }
  const path="/projects/"+encodeURIComponent(project)+"/requests/"+encodeURIComponent(item.name);
  const buttons=[];
  const send=async(verb,done)=>{
    buttons.forEach(b=>{b.disabled=true;});
    try{
      await ctx.api(path+"/"+verb,{method:"POST",signal:ctx.signal,body:typeof item.rev==="number"?{if_rev:item.rev}:{}});
      note.textContent=done;
      store?.refresh([project]);
    }catch(e){
      if(!ctx.signal?.aborted){
        note.replaceChildren(errorBox(e));
        // The Request may have moved: read the list again, then decide on what is shown.
        store?.refresh([project]);
      }
      buttons.forEach(b=>{b.disabled=false;});
    }
  };
  buttons.push(button("Approve","btn btn--primary",()=>send("approve","Approved.")),
    button("Reject","btn",()=>send("reject","Rejected.")));
  box.append(...buttons,note);
  box.statusNote=note;
  return box;
}
