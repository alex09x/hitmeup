/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */
import {el} from "./ui.mjs";
import {countsText,clock} from "./run-activity.mjs";
import {overview} from "./run-overview.mjs";
import {verdictNode,verdictHead} from "./verdict-note.mjs";
import {noteToggle} from "./reconcile.mjs";
import {chip,row,check} from "./activity-rows.mjs";
import {statsRow,timeline} from "./activity-overview.mjs";
import {planLine} from "./plan-journal.mjs";
import {filterBar,flatList,changedFiles} from "./activity-filters.mjs";

// A Run's activity (run-activity.ts, run-overview.ts): the overview of the
// Run (large numbers, timeline), the filters, then the Run's story: one fold
// per note of the agent with what it did under it, the Runner's checks, the
// files changed. Every fold and output is a <details> with a key that follows
// its default (`data-fold`) until the person opens or closes it
// (reconcile.mjs): a live Run's step folds when the next one starts.
//
// A refresh keeps the old nodes (reconcile.mjs), and with them their click
// handlers: those read the Run's latest model and the filter its person
// chose from the maps below, never what was drawn when they were made.

const models=new Map();
const chosen=new Map();

function step(s,cut,last,live,start){
  const cls="act-step"+(s.note?"":" act-step--start")+(s.counts.blocked>1?" act-step--blocked":"")+(s.counts.failed?" act-step--failed":"");
  // Only the first step can be without a note.
  const words=s.note?verdictNode(s.note):null;
  const note=el("p","act-note",(words&&verdictHead(s.note))||s.note||(cut?"Earlier actions":"Start"));
  if(s.note)note.title=s.note;
  const span=el("span","act-span mono",clock(s.at,start)+"–"+(last&&live?"now":clock(s.end,start)));
  // A note with no action after it has nothing to unfold: a plain line.
  if(!s.rows.length){
    const line=el("div",cls+" act-step--note",el("div","act-head",el("span","act-dot"),el("div","act-what",words||note),span));
    line.dataset.key=s.key;
    return line;
  }
  const sum=el("p","act-sum",countsText(s.counts));
  if(s.counts.blocked)sum.append(chip("blocked",s.counts.blocked+" blocked by hook"));
  if(s.counts.failed)sum.append(chip("failed",s.counts.failed+" failed"));
  // The control that opens the step; the whole head is its target.
  const toggle=el("span","act-toggle");
  toggle.setAttribute("aria-hidden","true");
  const head=el("summary","act-head",el("span","act-dot"),el("div","act-what",note,sum),span,toggle);
  head.setAttribute("tabindex","0");
  const fold=el("details",cls,head,
    el("div","act-rows",...(words?[words]:[]),...s.rows.map(r=>row(r,start))));
  fold.dataset.key=s.key;fold.dataset.fold="follow";
  // Open: the step that goes on now, and a step with a failure.
  fold.open=(last&&live)||s.counts.failed>0;
  return fold;
}

const hide=(node,on)=>on?node.setAttribute("hidden",""):node.removeAttribute("hidden");

// What the view below the filters shows: All keeps the steps, the others a flat list.
function view(m,key){
  const o=m.o,s=o.story;
  const flat=el("div","act-flat",...(key==="all"?[]:[flatList(o.lists[key]||[],o.origin)]));
  flat.dataset.key="flat";
  const steps=el("div","act-steps",...s.steps.map((x,i)=>step(x,m.hidden>0,i===s.steps.length-1,m.live&&!s.checks.length,o.origin)));
  // One step only: nothing to fold.
  if(s.steps.length===1)steps.firstChild.open=true;
  // The steps stay in the page under a flat filter (hidden), so what the
  // person opened is still there when All comes back.
  steps.dataset.key="steps";
  hide(steps,key!=="all");
  return [steps,flat];
}

// A fold the person did not touch follows the render: opening one from here
// counts as the person's own, or the next refresh would fold it again.
function unfold(box){
  if(box.tagName!=="DETAILS"||box.open)return;
  box.open=true;
  noteToggle({target:box.firstElementChild});
}

function show(node){
  for(let a=node;a&&!(a.className||"").split(" ").includes("act");a=a.parentNode)unfold(a);
  node.scrollIntoView?.({block:"center",behavior:"smooth"});
  node.classList.add("act-hit");
  setTimeout(()=>node.classList.remove("act-hit"),1600);
}

function find(root,key,inChecks){
  return root.querySelector((inChecks?".act-checks ":".act-view ")+'[data-key="'+key+'"]');
}

// A click on a mark of the timeline: the action in the list, its step open.
function pick(id,n,from){
  const m=models.get(id),root=from.closest(".act"),mark=m?.o.marks.find(x=>x.n===n);
  if(!m||!root||!mark)return;
  const slot=root.querySelector(".act-view");
  let key=chosen.get(id)||"all";
  let target=key==="all"?null:find(root,"f"+n);
  // The action is not in this flat list: back to All, where every one is.
  if(!target&&key!=="all"){chosen.set(id,"all");paint(id,root);key="all";}
  if(!target)target=mark.step==="checks"?find(root,"e"+n,true):find(root,mark.kind==="note"?mark.step:"e"+n);
  if(target&&slot)show(target);
}

function choose(id,key,root){
  chosen.set(id,key);
  paint(id,root);
}

// The filter bar and the view after a choice.
function paint(id,root){
  const m=models.get(id),key=chosen.get(id)||"all";
  if(!m||!root)return;
  root.querySelector(".act-filters")?.replaceWith(filterBar(m.o.filters,key,k=>choose(id,k,root)));
  const slot=root.querySelector(".act-view"),next=view(m,key);
  if(!slot)return;
  const steps=[...slot.children].find(c=>c.dataset.key==="steps"),flat=[...slot.children].find(c=>c.dataset.key==="flat");
  if(!steps||!flat){slot.replaceChildren(...next);return;}
  // Keep the step nodes: only hide them and swap the flat list.
  hide(steps,key!=="all");
  const checks=root.querySelector(".act-checks");
  if(checks)hide(checks,key!=="all");
  flat.replaceChildren(...next[1].childNodes);
}

/** The body of Run `r`'s activity list; `live` while the Run goes on. */
export function activityBody(r,live,now=Date.now()){
  const entries=r.activity?.entries||[];
  const id=String(r.id??"");
  const start=Date.parse(r.created_at)||entries[0]?.at||now;
  const end=live?now:(Date.parse(r.ended_at)||entries.at(-1)?.at||now);
  // The list keeps the last entries of a long Run: say what is left out.
  const hidden=(r.activity?.total??entries.length)-entries.length;
  const o=overview(entries,r.facts?.checks||[],{start,end,live,hidden});
  const m={o,live,hidden};
  models.set(id,m);
  // A filter that is gone (older page, other Run) is All.
  let key=chosen.get(id)||"all";
  if(!o.filters.some(f=>f.key===key))key="all";
  const body=el("div","act",statsRow(o));
  // The plan approval entries of the Request journal: who decided and why.
  for(const e of r.plan_entries||[]){
    const text=planLine(e);
    if(text!==null)body.append(el("p","act-plan",text));
  }
  if(hidden>0)body.append(el("p","act-cut","The first "+hidden+(hidden===1?" entry is":" entries are")+
    " not shown. The counts are for the last "+entries.length+". The timeline starts at the first entry shown."));
  const slot=el("div","act-view",...view(m,key));
  slot.dataset.key="view";
  const bar=filterBar(o.filters,key,k=>{choose(id,k,body);});
  body.append(timelineBox(o,id),bar,slot);
  if(o.story.checks.length){
    // The Runner's checks belong to All: a flat filter hides them.
    const cards=el("div","act-checks",...o.story.checks.map((x,i)=>check(x,i,o.origin)));
    hide(cards,key!=="all");
    body.append(cards);
  }
  const files=changedFiles(o.changed);
  if(files)body.append(files);
  return body;
}

function timelineBox(o,id){
  const box=timeline(o,(n,from)=>pick(id,n,from));
  box.dataset.key="timeline";
  return box;
}
