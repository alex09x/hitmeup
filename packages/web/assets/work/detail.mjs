/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */
import {el,anchor,button,errorBox,hue,commitId,journalTime} from "./ui.mjs";
import {reported} from "./team.mjs";
import {detailComments} from "./comments.mjs";
import {cancelControl} from "./cancel.mjs";
import {routeText,routeShort,activityLines,usageText,since} from "./route-text.mjs";
import {trackFields,showKept} from "./form-drafts.mjs";
import {addSource,dropSaved} from "./draft-store.mjs";

// A typed note, specification or chosen answer is a draft of this revision,
// for the role that saw its form.
function keep(ctx,obj,path,name,label,fields){
  const kept=trackFields({key:JSON.stringify([path,name]),label,fields,rev:obj.rev,signal:ctx.signal,
    ...(ctx.project&&ctx.role?{project:ctx.project,roles:[ctx.role]}:{})});
  if(kept)showKept(kept);
}
// The kept forms of the object at `path`, whatever their name.
const formOf=path=>d=>d.kind==="form"&&d.key.startsWith(JSON.stringify([path]).slice(0,-1)+",");

// Writes whose result is unknown, by object: the answer was lost, or the
// screen was left while it was under way, so the server may have applied it.
// Such a write holds every reload, on every screen, until a read of the
// object shows another revision than the one it was written for, or a later
// write of the object gets an answer.
const unknownWrites=new Map();
const uncertain=err=>!err?.status||err.status>=500||err.status===408;
function holdUnknown(path,rev,label){
  unknownWrites.get(path)?.drop();
  const drop=addSource({dirty:()=>true,save:()=>[],
    blockers:()=>["Whether the changes to "+label+" were saved is unknown. Open "+label+", check it and save again if needed."]});
  unknownWrites.set(path,{rev,drop});
}
function settleUnknown(path,rev){
  const held=unknownWrites.get(path);
  if(held&&(rev===undefined||held.rev!==rev)){held.drop();unknownWrites.delete(path);}
}
/// Tests start each page afresh.
export function resetUnknownWrites(){for(const held of unknownWrites.values())held.drop();unknownWrites.clear();}

/// Whether the person scrolled a Run's list up, by Run: a list that is not
/// scrolled up follows its new lines.
const scrolledUp=new Map();

/// A Run's activity: each entry on its line, a command's output in a console
/// block (open while it runs or while it is short), the newest at the bottom.
function runList(r,did){
  const live=r.state==="claimed"||r.state==="running";
  // The time of a live Run counts on by itself, each second (app.mjs, tick).
  const started=Date.parse(r.created_at),clock=el("span","since",since(started,Date.now()));
  clock.dataset.since=String(started);
  const head=live?[el("span","run-mark"),did.heading+" · ",clock]:[did.heading];
  const list=el("details","work-activity"+(live?" work-activity--live":""),el("summary","",...head));
  const entries=r.activity?.entries||[];
  did.lines.forEach((text,i)=>{
    const e=entries[i];list.append(el("div","mono",text));
    if(!e?.output)return;
    const lines=e.output.split("\n").length;
    const block=el("details","console",el("summary","",lines+(lines===1?" line":" lines")+" of output"),el("pre","console__out",e.output));
    block.open=e.state==="running"||lines<=12;list.append(block);
  });
  list.open=live||(did.lines.length>0&&did.lines.length<=10);
  if(live){
    list.onscroll=()=>scrolledUp.set(r.id,list.scrollTop+list.clientHeight<list.scrollHeight-8);
    setTimeout(()=>{if(!scrolledUp.get(r.id))list.scrollTop=list.scrollHeight;},0);
  }
  return list;
}

const enc=encodeURIComponent;
const panel=(title,...children)=>{
  const section=el("section","panel",el("h2","h3",title),...children);
  section.dataset.key=title;
  return section;
};
const line=(text)=>el("p","bodytext",text);
function checkStatus(check){
  if(check.skipped)return "Skipped";
  if(check.exit===0)return "Passed";
  return check.exit===null||check.exit===undefined?"No exit status":"Exit "+check.exit;
}
const list=(items)=>el("ul","list",...items.map(t=>el("li","",t)));
function facts(rows){
  return el("dl","facts",...rows.filter(([,v])=>v!=null&&v!=="").map(([k,v])=>el("div","",el("dt","",k),el("dd","",v instanceof Node?v:String(v)))));
}
function journal(obj) {
  const sources=new Map((obj.sources||obj.shape_runs||[]).map(s=>[s.id,s]));
  const rows=(obj.log||[]).map(e=>{
    const time=journalTime(e.at);
    const s=sources.get(e.run_id);
    const attribution=s?[s.agent,s.purpose,reported(s.provider),s.family||"family not recorded"].join(" · "):null;
    return el("li","",time," · "+[e.by,e.op,e.from&&e.to?e.from+" → "+e.to:null,e.note,attribution].filter(Boolean).join(" · "));
  });
  return panel("Thread activity",rows.length?el("ul","list",...rows):line("No changes yet."));
}
function actions(ctx,obj,path){
  const box=el("div","row"),note=el("div","note");
  note.setAttribute("role","status");
  let busy=false,stale=false;
  async function send(target,body,method) {
    if(busy||stale||ctx.signal.aborted)return;
    busy=true;
    // A save of a specification, answers or a note under way holds every
    // reload, also the button's, until its answer and the new read are in.
    const label=obj.name||obj.code||"";
    const settled=addSource({dirty:()=>true,save:()=>[],
      blockers:()=>["Changes to "+label+" are being saved. Wait until it ends."]});
    const controls=[...box.querySelectorAll("button,input,textarea,select,fieldset")].filter(e=>!e.disabled);
    controls.forEach(e=>e.disabled=true);
    let answered=false;
    try{
      await ctx.api(target,{method,body:{...body,if_rev:obj.rev},signal:ctx.signal});
      answered=true;settleUnknown(path);
      if(!ctx.signal.aborted && box.isConnected)await ctx.refresh();
    }catch(err){
      // Without an answer the write may have been applied: it stays held.
      if(!answered){if(uncertain(err))holdUnknown(path,obj.rev,label);else settleUnknown(path);}
      if(ctx.signal.aborted)return;
      stale=err.status===409 && err.code==="work.stale";
      note.replaceChildren(errorBox(err));
      if(stale)note.append(button("Read the new revision","btn btn--line",ctx.refresh));
    }finally{settled();busy=false;if(!stale)controls.forEach(e=>e.disabled=false);}
  }
  function add(label,suffix,body,cls="btn btn--primary",target=path,method="POST"){
    box.append(button(label,cls,()=>send(target+suffix,body,method)));
  }
  function withNote(label,suffix,body,target=path){
    const msg=el("textarea","field");msg.rows=2;msg.required=true;msg.setAttribute("aria-label",label+" note");
    const form=el("form","stack");const submit=el("button","btn btn--line",label);
    form.append(el("label","stack","What should change?",msg),submit);
    form.addEventListener("submit",e=>{e.preventDefault();if(msg.value.trim())void send(target+suffix,{...body,note:msg.value.trim()},"POST");});
    keep(ctx,obj,path,"note:"+label,"Note «"+label+"»",{note:msg});
    box.append(form);
  }
  return {box,note,add,send,withNote};
}

export function answerBody(round,options){
  return {round,choices:options.map((n,i)=>(i+1)+String.fromCharCode(97+n)).join(",")};
}
function questions(s,act,path,mayPost,ctx,obj){
  const pending=s.status==="questions", choices=[],form=el("form","stack"),picks={};
  for(const [i,q] of s.questions.entries()){
    const set=el("fieldset","stack",el("legend","",q.text));
    picks["q"+i]=[];
    q.options.forEach((name,n)=>{
      const pick=el("input");pick.type="radio";pick.name="q"+i;pick.value=String(n);
      pick.required=true;pick.disabled=!pending||!mayPost;
      pick.checked=!pending&&s.answers?.[i]===n+1;
      pick.onchange=()=>{choices[i]=n;};
      picks["q"+i].push(pick);
      set.append(el("label","row",pick,name+(q.recommended===n+1?" · recommended":"")));
    });
    form.append(set);
  }
  if(pending&&mayPost){
    const save=el("button","btn btn--primary","Send answers");save.type="submit";form.append(save);
    form.onsubmit=e=>{e.preventDefault();void act.send(path+"/answer",answerBody(s.round,choices),"POST");};
    act.add("Use all recommended answers","/answer",{round:s.round,recommended:true},"btn btn--line");
    keep(ctx,obj,path,"answers:"+s.round,"Answers to questions",picks);
  }
  act.box.prepend(form);
  return panel(pending?"Questions · round "+s.round:"Answered questions",act.box,act.note);
}
function request(ctx,r,path) {
  const s=r.shape||{}, may=r.may_post&&!r.cancel_pending;
  const comments=detailComments(ctx,r,path);
  const body=el("div","detail__main"), side=el("aside","detail__side"),act=actions(ctx,r,path);
  // The whole text as written: its line breaks kept (CRLF and a lone CR
  // become LF, which pre-wrap shows), a long word wrapped.
  if(r.text)body.append(panel("Request",el("p","bodytext work-text request-text",r.text.replace(/\r\n?/g,"\n"))));
  if(r.spec)body.append(panel("Specification",comments.field("spec",r.spec,"div","work-text")));
  // A plan Run shows what its agent does, as a build Run does on its Ticket.
  if(r.shape_runs?.length)body.append(panel("Coordinator Runs",...r.shape_runs.map(s=>{
    const d=el("details","work-run",el("summary","",[s.agent,s.state,reported(s.provider),routeShort(s.route),s.family||"family not recorded",s.machine].filter(Boolean).join(" · ")));
    d.dataset.key=s.id;
    const did=activityLines(s.activity);
    if(did)d.append(runList(s,did));
    if(s.route)d.append(line("Model · "+routeText(s.route)));
    const spent=usageText(s.usage);
    if(spent)d.append(line("Usage · "+spent));
    d.open=s.state==="running"||s.state==="claimed";
    return d;
  })));
  if(s.questions?.length){
    const q=actions(ctx,r,path);
    const form=questions(s,q,path,may,ctx,r);form.dataset.action=r.rev;body.append(form);
  }
  if(Array.isArray(s.plan)){
    body.append(panel("Draft Ticket plan",...s.plan.map((t,i)=>el("section","work-plan",
      comments.field("plan."+(i+1)+".title",t.title,"h3","",String(i+1)+". "),
      comments.field("plan."+(i+1)+".text",t.text||""),
      el("ul","list",...(t.criteria||[]).map((c,n)=>el("li","",comments.field("plan."+(i+1)+".criterion."+(n+1),c)))),
      facts([["Profile",t.profile],["Waits for",(t.blocked_by||[]).join(", ")]])))));
  }
  if(r.tickets?.length)body.append(panel("Tickets",...r.tickets.map(t=>anchor(t.name+" · "+t.title+" · "+t.state,
    ctx.link({project:ctx.project,request:r.code,ticket:t.n}),"trow"))));
  if(r.delegated && !["cancelled","done"].includes(r.state))
    side.append(line("Linked work needs the machine owner’s consent."));
  if(!r.delegated && r.coordinator===false && (r.state==="inbox"||(r.state==="shaping"&&!r.spec_rev)))
    side.append(line("No agent plans work in "+r.chat+". You write the specification and the Tickets."));
  if(may&&r.state==="inbox"&&!r.delegated)act.add("Start shaping","/move",{to:"shaping"});
  if(may&&r.state==="shaping"){
    if(!r.comment_blocked && !r.comment_pending && !s.why && (s.status==="draft"||(!["questions","running","offered"].includes(s.status)&&r.spec_rev>0))){
      act.add(s.status==="draft"?"Accept the plan":"Accept the specification","/move",{to:"building"});
      if(s.status==="draft"&&!r.comments_local)act.withNote("Return the draft","/return",{});
    }
    if(!r.delegated&&!r.comment_pending&&(!s.status||s.status==="manual")){
      const spec=el("textarea","field");spec.value=r.spec||"";spec.setAttribute("aria-label","Specification");
      act.box.append(spec,button("Save specification","btn btn--line",()=>{if(spec.value.trim())void act.send(path+"/spec",{spec:spec.value},"PUT");}));
      keep(ctx,r,path,"spec","Spec edit",{spec});
    }
  }
  if(may&&r.state==="building"&&(r.tickets||[]).every(t=>["done","cancelled","superseded"].includes(t.state))&&!r.delegated)
    act.add("Close this Request","/move",{to:"done"});
  if(comments.controlsAvailable)act.box.append(comments.returnControls());
  if(r.may_cancel===true&&!r.cancel_pending&&["inbox","shaping","building"].includes(r.state))act.box.append(cancelControl(body=>act.send(path+"/move",body,"POST")));
  if(act.box.children.length)side.append(el("h2","h3","Your decision"),act.box,act.note);
  side.classList.toggle("panel--you",act.box.children.length>0);
  side.dataset.action=r.rev;
  if(s.why||r.cancel_pending)side.append(line(r.cancel_pending?"Cancellation is pending.":s.why));
  body.append(comments.earlier(),journal(r));
  return el("div","detail",body,side);
}
function evidence(run,comments) {
  const checks=run.facts?.checks||[];
  return panel("Candidate",facts([["Commit",commitId(run.head_sha)],["Base",commitId(run.base_sha)],["Ref",run.ref],
    ["Profile",run.profile?run.profile+" · rev "+run.profile_rev:null],["Builder",run.by],["Family",run.family],["Tool and model · reported by the machine",reported(run.provider)]]),
    el("h3","h3","Checks"),checks.length?list(checks.map(c=>(c.argv||[]).join(" ")+" · "+
       checkStatus(c))):line("No check results were reported."),
    el("h3","h3","Builder’s report"),comments.field("report",run.report||"No report was submitted."));
}
function ticket(ctx,t,path,candidate) {
  const comments=detailComments(ctx,t,path);
  const main=el("div","detail__main"),side=el("aside","detail__side");
  side.dataset.action=t.rev;
  if(t.text)main.append(panel("Ticket",comments.field("ticket.text",t.text)));
  const rev=(t.runs||[]).find(r=>candidate&&r.purpose==="review"&&r.candidate===candidate.id&&r.verdict);
  if(candidate)main.append(evidence(candidate,comments));
  else main.append(panel("Candidate",line("No current build candidate.")));
  const vals=new Map((rev?.verdict?.criteria||[]).map(v=>[v.id,v]));
  const criteria=(t.criteria||[]).map((c,i)=>typeof c==="string"?{id:"c"+(i+1),text:c}:c);
  if(vals.has("preserve_base")&&!criteria.some(c=>c.id==="preserve_base"))
    criteria.push({id:"preserve_base",text:"Preserve the base branch in conflicted files."});
  // Each criterion is a box the review ticks: met, not met (with its reason),
  // could not be checked, or not reviewed yet for this candidate.
  const met=criteria.filter(c=>vals.get(c.id)?.outcome==="met").length;
  const head=rev?[rev.by,rev.family,met+" of "+criteria.length+" met"].filter(Boolean).join(" · "):"Not reviewed yet for this candidate.";
  main.append(panel("Criteria and review",line(head),...criteria.map(c=>{
    const v=vals.get(c.id),k=({met:"met",not_met:"no",cannot_check:"cannot"})[v?.outcome]||"none";
    const word=({met:"Met",no:"Not met",cannot:"Can't check",none:"To check"})[k];
    const box=el("span","criterion__box",({met:"✓",no:"✕",cannot:"?",none:""})[k]);
    box.setAttribute("aria-hidden","true");
    const body=el("div","criterion__body",comments.field("criterion."+c.id,c.text));
    if(v?.reason&&k!=="met")body.append(el("small","criterion__why",v.reason));
    const row=el("div","work-criterion criterion criterion--"+k,box,body,el("span","criterion__word",word));
    row.setAttribute("aria-label",c.id+": "+word);
    return row;
  })));
  const findings=rev?.verdict?.findings||[];
  if(findings.length)main.append(panel("Findings",el("ul","list",...findings.map((f,i)=>el("li","",
    [f.path,f.line].filter(Boolean).join(":")+" · ",comments.field("finding."+(i+1),f.text))))));
  if(t.delegation?.report)main.append(panel("Report from "+t.delegation.peer,line(t.delegation.report)));
  const act=actions(ctx,t,path),a=t.actions||{};
  if(a.accept)act.add(candidate?"Accept candidate":"Accept manual Ticket","/move",{to:"accepted"});
  if(a.return_local&&!t.comments_local)act.withNote("Return for a fix","/move",{to:"ready"});
  if(a.return_peer)act.withNote("Return to "+t.delegation.peer,"/delegations/return",{ticket:t.name},ctx.scope);
  if(a.resume)act.add("Resume at this revision","/move",{to:"ready"});
  if(comments.controlsAvailable)act.box.append(comments.returnControls());
  if(act.box.children.length){
    const checks=candidate?.facts?.checks;
    const checked=checks?.length?checks.filter(c=>!c.skipped&&c.exit===0).length+" of "+checks.length+" passed":null;
    side.classList.add("panel--you");
    const rounds=t.max_fix_rounds?"Fix round "+(t.fix_round||0)+" of "+t.max_fix_rounds:null;
    side.append(el("h2","h3","Your decision"),facts([["Revision",t.rev],["Candidate",commitId(candidate?.head_sha)],["Checks",checked],["Fixes",rounds]]));
    // At the limit of fix rounds: what the reviewer still found not met.
    if(t.open_criteria?.length)side.append(el("h3","h3","Not met"),...t.open_criteria.map(c=>el("p","note open-criterion",c.id+": "+(c.reason||"no reason given"))));
    side.append(act.box,act.note);
  }
  if(t.runs?.length)main.append(panel("Runs",...t.runs.map(r=>{
    const d=el("details","work-run",el("summary","",[r.purpose,r.by,r.state,reported(r.provider),routeShort(r.route),r.family||"family not recorded"].filter(Boolean).join(" · ")));
    d.dataset.key=r.id;
    d.append(facts([["Run",r.id],["Model",routeText(r.route)],["Usage",usageText(r.usage)],["Base",commitId(r.base_sha)],["Head",commitId(r.head_sha)],["Started",r.created_at],["Ended",r.ended_at],["Reason",r.why]]));
    const did=activityLines(r.activity);
    if(did)d.append(runList(r,did));
    if(r.state==="claimed")d.open=true;
    if(r.report)d.append(line(r.report));
    if(r.facts)d.append(el("pre","work-text",JSON.stringify(r.facts,null,2)));
    return d;
  })));
  main.append(comments.earlier(),journal(t));
  return el("div","detail",main,side);
}

const viewerNames=new WeakMap();
async function viewerName(ctx){
  if(!ctx.user)return "";
  if(!viewerNames.has(ctx.signal)){
    viewerNames.set(ctx.signal,ctx.api(ctx.scope+"/members",{signal:ctx.signal})
      .then(result=>result.items?.find(m=>m.id===ctx.user)?.name||"")
      .catch(()=>{viewerNames.delete(ctx.signal);return "";}));
  }
  return viewerNames.get(ctx.signal);
}
export async function drawDetail(ctx){
  const base=ctx.scope+"/requests/"+enc(ctx.request),path=ctx.ticket?base+"/tickets/"+enc(ctx.ticket):base;
  const obj=await ctx.api(path,{signal:ctx.readSignal||ctx.signal});
  if(obj.comments?.length)ctx.userName=await viewerName(ctx);
  // A read at another revision shows what an unknown write did.
  settleUnknown(path,obj.rev);
  // Kept forms of an object this person may no longer write to are dropped
  // unseen, like the forms themselves; the project role alone is not enough.
  if(!obj.may_post)dropSaved(formOf(path));
  ctx.access=[obj.id,ctx.role,...(obj.tickets||[]).map(t=>t.id)];
  if(obj.may_post)ctx.access.push("may-post");
  // What the page offers is a right too: when a cancel (done elsewhere, or
  // pending) takes the button or a Ticket's actions away, a kept form with a
  // typed reason or note is replaced, not left standing on a changed state.
  if(!ctx.ticket&&obj.may_cancel===true&&!obj.cancel_pending)ctx.access.push("may-cancel");
  if(ctx.ticket)for(const [name,on] of Object.entries(obj.actions||{}))if(on)ctx.access.push("action:"+name);
  ctx.access.push("comments:"+JSON.stringify([obj.comments_local,ctx.role]));
  const root=el("section","board-view",
    anchor("← Work board",ctx.link({project:ctx.project}),"back"),
    el("div","row",el("span","tag "+hue(ctx.request),obj.name||obj.code),el("span","chip",obj.state),el("span","chip mono","rev "+obj.rev)),
    el("h1","h1 work-title",obj.title));
  if(obj.thread_id&&(obj.chat||obj.chat_id))root.append(anchor("Open conversation",
    ctx.link({view:"chat",project:ctx.project,chat:obj.chat||obj.chat_id,thread:obj.thread_id}),"link"));
  if(ctx.ticket){
    root.append(anchor("Request "+ctx.request,ctx.link({project:ctx.project,request:ctx.request}),"link"));
    const id=obj.candidate||obj.accepted_candidate;
    let candidate=id&&(obj.runs||[]).find(r=>r.id===id);
    if(id&&!candidate)candidate=await ctx.api(ctx.scope+"/runs/"+enc(id),{signal:ctx.readSignal||ctx.signal});
    root.append(ticket(ctx,obj,path,candidate));
  } else root.append(request(ctx,obj,path));
  return root;
}
