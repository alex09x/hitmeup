/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */
import {el,anchor,hue,errorBox} from "./ui.mjs";
import {chainLines} from "./chain-lines.mjs";

// Groups of Requests on the board: a card per group with its Requests (and
// their issue numbers), the grouper's reasons and the state. A person who owns
// or administers the project moves a Request to another group (the Move
// button, or drag the Request onto the group) or takes it out into a group of
// its own; both only for a group that is not in work. A proposed group is
// approved here when the project requires approval.

const OPEN=["proposed","approved"];
const STATES={proposed:"Proposed",approved:"Approved",working:"In work",group_review:"Group review",
  full_test:"Full test",merging:"Merging",releasing:"Releasing",done:"Done",waiting_for_person:"Waits for a person"};
// A finished group is "Released" after its release, "Merged" when the project's rules define none.
export const groupStateText=(g,needApproval)=>
  g.state==="proposed"&&needApproval?"Proposed, waits for approval":
  g.state==="done"&&g.released_at?"Released":
  g.state==="done"&&g.merged_at&&!g.released_at?"Merged":
  g.state==="waiting_for_person"&&g.release_failed_at?"Release failed, waits for a person":
  STATES[g.state]||g.state;
// "behind main by 3 commits": the base is the one the Queue measured against; empty when the count is 0, unknown or the group is done.
export const behindText=g=>
  Number.isInteger(g.behind)&&g.behind>0&&g.state!=="done"&&typeof g.behind_base==="string"&&g.behind_base?
    "The group branch is behind "+g.behind_base+" by "+g.behind+(g.behind===1?" commit":" commits"):"";
// The group merge Run when the base does not merge into the group branch: empty while idle; failed carries the manual steps.
const MERGE={wanted:"A merge Run will merge the base into the group branch.",
  running:"A merge Run is merging the base into the group branch.",
  ready:"The merge of the base waits for the Queue to land it."};
export const mergeText=g=>
  g.merge_state==="failed"?(g.merge_note||"The merge Run failed: the lead merges the base by hand."):
  MERGE[g.merge_state]||"";
const movable=g=>OPEN.includes(g.state);
const tone=g=>g.state==="done"?"done":g.state==="waiting_for_person"||(g.state==="proposed")?"you":
  movable(g)?"wait":"run";

function row(g,r,ctx,data,manage){
  const li=el("li","group__req");
  li.dataset.key="req:"+r.code;li.dataset.request=r.code;
  const issue=r.issue_number?el("span","mono note","#"+r.issue_number):null;
  li.append(anchor(r.code,ctx.link({project:ctx.project,request:r.code}),"tag "+hue(r.code)),
    issue," ",el("span","",r.title),
    el("small","note"," · "+r.request_state));
  if(r.reason)li.append(el("small","note group__why","Why here: "+r.reason));
  if(manage&&movable(g)){
    li.setAttribute("draggable","true");
    const others=data.request_groups.filter(o=>o.code!==g.code&&movable(o));
    if(others.length){
      const pick=el("select","field group__to");
      pick.setAttribute("aria-label","Move "+r.code+" to");
      for(const o of others)pick.add(new Option(o.code,o.code));
      const go=el("button","btn btn--line","Move");
      go.type="button";go.dataset.act="move";
      li.append(pick,go);
    }
    if(g.requests.length>1){
      const out=el("button","btn btn--line","Take out");
      out.type="button";out.dataset.act="out";
      li.append(out);
    }
  }
  return li;
}

function card(g,ctx,data,manage){
  const node=el("section","group "+hue(g.code));
  node.dataset.key="group:"+g.code;node.dataset.group=g.code;
  node.dataset.rev=String(g.rev);node.dataset.state=g.state;
  node.dataset.movable=String(movable(g));
  const head=el("div","spread",el("span","card__tag",g.code),
    el("span","state state--"+tone(g),el("span","state__dot"),el("span","state__text",groupStateText(g,data.groups_need_approval===true))));
  node.append(head,el("p","note group__reason","Why these together: "+g.reason));
  if(data.release_train?.waiting?.some(w=>w.code===g.code))node.append(el("p","note","Waits for release"));
  if(g.urgent)node.append(el("p","note","Urgent"));
  if(manage&&data.release_train){
    const urgent=el("button","btn btn--line",g.urgent?"Clear urgent":"Mark urgent");
    urgent.type="button";urgent.dataset.act="urgent";urgent.dataset.urgent=String(!g.urgent);node.append(urgent);
  }
  const list=el("ul","stack group__reqs");
  for(const r of g.requests)list.append(row(g,r,ctx,data,manage));
  node.append(list);
  // A Ticket of the group waits for a person, so the group waits; say why.
  if(g.state==="waiting_for_person"&&g.wait_reason){
    const why=el("p","note group__wait",g.wait_reason);
    why.dataset.wait="ticket";
    node.append(why);
  }
  // How far the group branch is behind the base, as the Queue measured it; nothing when 0 or unknown.
  const lag=behindText(g);
  if(lag){
    const p=el("p","note group__behind",lag);
    p.dataset.behind=String(g.behind);
    node.append(p);
  }
  if(g.stuck===true){
    const p=el("p","note group__stuck","Stuck: in merging for more than an hour"+
      (g.refusals_total?" ("+g.refusals_total+" refused"+(g.refusal_reason?", last: "+g.refusal_reason:"")+")":""));
    p.dataset.stuck="true";
    node.append(p);
  }
  const merging=mergeText(g);
  if(merging){
    const p=el("p","note group__merge",merging);
    p.dataset.merge=g.merge_state;
    node.append(p);
  }
  const steps=g.release_steps||[];
  if(g.released_at||g.release_failed_at||steps.length){
    const rel=el("p","note group__release",
      (g.released_at?"Released":g.release_failed_at?"Release failed":"Release")+
      (g.end_note?": "+g.end_note:steps.length?": "+steps.map(s=>s.name).join(", "):""));
    rel.dataset.release=g.released_at?"done":g.release_failed_at?"failed":"running";
    node.append(rel);
  }
  const chain=chainLines(g.chain);
  if(chain)node.append(chain);
  if(manage&&g.state==="waiting_for_person"&&g.release_failed_at){
    const retry=el("button","btn btn--primary","Retry release");
    retry.type="button";retry.dataset.act="retry";
    node.append(retry);
  }
  if(manage&&g.state==="waiting_for_person"){
    const note=el("input","input group__resume-note");
    note.type="text";note.placeholder="Note (optional)";note.maxLength=4000;
    note.setAttribute("aria-label","Resume note");
    const resume=el("button","btn","Resume");
    resume.type="button";resume.dataset.act="resume";
    node.append(note,resume);
  }
  if(manage&&g.state==="proposed"&&data.groups_need_approval===true){
    const ok=el("button","btn btn--primary","Approve");
    ok.type="button";ok.dataset.act="approve";
    node.append(ok);
  }
  return node;
}

/** The groups of the board data: `.groups` (what a repaint syncs) and a note for the last action's error. */
export function groupsSection(ctx,data){
  const items=data.request_groups||[];
  const manage=data.may_manage_groups===true;
  const host=el("div","stack groups");host.dataset.key="groups";
  const train=data.release_train;
  if(train){
    const block=el("section","stack next-release",el("h2","h2","Next release"));
    for(const g of train.waiting)block.append(el("p","note",g.code+(g.urgent?" · Urgent":"")));
    if(train.due)block.append(el("p","note","Due: "+new Date(train.due.at).toLocaleString()+" · "+train.due.label));
    if(train.train){
      block.append(el("p","note","Train: "+train.train.state+" · "+train.train.label));
      for(const step of train.train.steps||[])block.append(el("p","note",step.name+": "+step.state));
    }
    if(manage){const button=el("button","btn btn--primary","Release now");button.type="button";button.dataset.act="release-now";block.append(button);}
    host.append(block);
  }
  if(items.length){
    host.append(el("h2","h2","Groups"));
    for(const g of items)host.append(card(g,ctx,data,manage));
  }
  const note=el("p","note group-note");note.setAttribute("role","status");note.dataset.key="group-note";
  const wrap=el("div","stack group-wrap",host,note);
  let dragged=null,busy=false;
  const path=code=>ctx.scope+"/requests/"+encodeURIComponent(code)+"/group/";
  const rev=card=>{const n=Number(card?.dataset.rev);return Number.isInteger(n)?{if_rev:n}:{};};
  async function act(button,call,done){
    if(busy)return;
    busy=true;button.disabled=true;note.replaceChildren();
    try{
      await call();
      note.textContent=done;
      ctx.refresh?.();
    }catch(e){
      if(!ctx.signal?.aborted)note.replaceChildren(errorBox(e));
      button.disabled=false;
      // The groups may have changed: read them again, then decide on what is shown.
      ctx.refresh?.();
    }finally{busy=false;}
  }
  const move=(button,request,to)=>{
    const target=host.querySelector("[data-group='"+to+"']");
    return act(button,()=>ctx.api(path(request)+"move",{method:"POST",signal:ctx.signal,body:{to,...rev(target)}}),
      "Moved "+request+" to "+to+".");
  };
  host.addEventListener("click",e=>{
    const button=e.target?.closest?.("button[data-act]");
    if(!button||!manage)return;
    const cardNode=button.closest(".group"),li=button.closest(".group__req");
    const kind=button.dataset.act;
    if(kind==="release-now")
      void act(button,()=>ctx.api(ctx.scope+"/release-train/now",{method:"POST",signal:ctx.signal}),"Release requested.");
    else if(kind==="urgent")
      void act(button,()=>ctx.api(ctx.scope+"/request-groups/"+encodeURIComponent(cardNode.dataset.group)+"/urgent",
        {method:"POST",signal:ctx.signal,body:{urgent:button.dataset.urgent==="true",...rev(cardNode)}}),"Urgent flag updated.");
    else if(kind==="approve")
      void act(button,()=>ctx.api(ctx.scope+"/request-groups/"+encodeURIComponent(cardNode.dataset.group)+"/approve",
        {method:"POST",signal:ctx.signal,body:rev(cardNode)}),"Approved "+cardNode.dataset.group+".");
    else if(kind==="retry")
      void act(button,()=>ctx.api(ctx.scope+"/request-groups/"+encodeURIComponent(cardNode.dataset.group)+"/release/retry",
        {method:"POST",signal:ctx.signal,body:rev(cardNode)}),"Retrying the release of "+cardNode.dataset.group+".");
    else if(kind==="resume"){
      const text=cardNode.querySelector(".group__resume-note")?.value.trim();
      void act(button,()=>ctx.api(ctx.scope+"/request-groups/"+encodeURIComponent(cardNode.dataset.group)+"/resume",
        {method:"POST",signal:ctx.signal,body:{...rev(cardNode),...(text?{note:text}:{})}}),"Resume requested for "+cardNode.dataset.group+".");
    }else if(kind==="move"){
      const to=li.querySelector("select")?.value;
      if(to)void move(button,li.dataset.request,to);
    }else if(kind==="out")
      void act(button,()=>ctx.api(path(li.dataset.request)+"take-out",{method:"POST",signal:ctx.signal,body:rev(cardNode)}),
        "Took "+li.dataset.request+" out into a group of its own.");
  });
  host.addEventListener("dragstart",e=>{
    const li=e.target?.closest?.(".group__req");
    if(!manage||!li||li.getAttribute("draggable")!=="true")return;
    dragged=li.dataset.request;
    e.dataTransfer?.setData?.("text/plain",dragged);
  });
  host.addEventListener("dragover",e=>{
    const target=e.target?.closest?.(".group");
    if(manage&&dragged&&target?.dataset.movable==="true")e.preventDefault();
  });
  host.addEventListener("drop",e=>{
    const target=e.target?.closest?.(".group"),request=dragged;
    dragged=null;
    if(!manage||!request||target?.dataset.movable!=="true")return;
    e.preventDefault();
    const from=host.querySelector("[data-request='"+request+"']")?.closest(".group");
    if(from===target)return;
    void move({},request,target.dataset.group);
  });
  host.addEventListener("dragend",()=>{dragged=null;});
  return wrap;
}
