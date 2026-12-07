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
import {story,countsText,clock} from "./run-activity.mjs";

// A Run's activity drawn as its story (run-activity.ts): the counts of the
// whole Run, then one fold per note of the agent with what it did under it,
// then the Runner's checks. Every fold and output is a <details> with a key
// that follows its default (`data-fold`) until the person opens or closes it
// (reconcile.mjs): a live Run's step folds when the next one starts.

const TAG={command:"Run",read:"Read",edit:"Edit",search:"Find",tool:"Tool",check:"Check"};

function chip(cls,text){return el("span","act-chip act-chip--"+cls,text);}

// What a command said: open while it runs or while it is short.
function output(r){
  if(!r.output)return null;
  const lines=r.output.split("\n").length;
  const box=el("details","console",el("summary","",lines+(lines===1?" line":" lines")+" of output"),el("pre","console__out",r.output));
  box.dataset.key="out";box.dataset.fold="follow";
  box.open=r.running||lines<=4;
  return box;
}

// A refused command did not run: that is not a failure.
function rowChip(r){
  if(r.blocked)return chip("blocked","blocked by hook");
  if(r.running)return chip("running","running");
  return r.failed?chip("failed","failed"):null;
}

function row(r,start){
  const line=el("div","act-line mono");
  if(r.place)line.append(el("span","act-place",r.place+(r.kind==="command"?" › ":"")));
  line.append(el("span",r.kind==="read"||r.kind==="edit"?"act-name":"act-text",r.text));
  line.title=r.title;
  const main=el("div","act-main",line);
  // The hook's reason stands for the output of the command it refused.
  if(r.blocked)main.append(el("p","act-why",r.blocked));
  const out=output(r);if(out)main.append(out);
  const node=el("div","act-row act-row--"+r.kind+(r.blocked?" act-row--blocked":"")+(r.failed?" act-row--failed":""),
    el("span","act-tag act-tag--"+r.kind,TAG[r.kind]),main,el("span","act-end",rowChip(r),el("span","act-at mono",clock(r.at,start))));
  node.dataset.key="e"+r.n;
  return node;
}

function step(s,cut,last,live,start){
  const cls="act-step"+(s.note?"":" act-step--start")+(s.counts.blocked>1?" act-step--blocked":"")+(s.counts.failed?" act-step--failed":"");
  // Only the first step can be without a note.
  const note=el("p","act-note",s.note||(cut?"Earlier actions":"Start"));
  if(s.note)note.title=s.note;
  const span=el("span","act-span mono",clock(s.at,start)+"–"+(last&&live?"now":clock(s.end,start)));
  // A note with no action after it has nothing to unfold: a plain line.
  if(!s.rows.length){
    const line=el("div",cls+" act-step--note",el("div","act-head",el("span","act-dot"),el("div","act-what",note),span));
    line.dataset.key=s.key;
    return line;
  }
  const sum=el("p","act-sum",countsText(s.counts));
  if(s.counts.blocked)sum.append(chip("blocked",s.counts.blocked+" blocked by hook"));
  if(s.counts.failed)sum.append(chip("failed",s.counts.failed+" failed"));
  const fold=el("details",cls,el("summary","act-head",el("span","act-dot"),el("div","act-what",note,sum),span),
    el("div","act-rows",...s.rows.map(r=>row(r,start))));
  fold.dataset.key=s.key;fold.dataset.fold="follow";
  // Open: the step that goes on now, and a step with a failure.
  fold.open=(last&&live)||s.counts.failed>0;
  return fold;
}

// A check is a card once its fact came, so it has ended: until then its
// entry is a command of the last step.
function checkStatus(r){
  if(r.skipped)return ["Check skipped","skipped"];
  return r.passed?["Check passed","ok"]:["Check failed","failed"];
}

function check(r,i,start){
  const [word,cls]=checkStatus(r);
  // A check with no entry in the list (r.n is -1) has no time of its own.
  const entry=r.n>=0;
  const facts=[r.secs===undefined?"":Math.round(r.secs)+" s",entry?clock(r.at,start):""].filter(Boolean).join(" · ");
  const node=el("div","act-check act-check--"+cls,
    el("div","act-check__head",el("strong","",word),el("span","act-check__facts mono",facts)),
    el("div","act-line mono act-check__cmd",r.text));
  node.title=r.title;
  const out=output(r);if(out){out.open=!r.passed;node.append(out);}
  node.dataset.key=entry?"e"+r.n:"c"+i;
  return node;
}

/** The body of Run `r`'s activity list; `live` while the Run goes on. */
export function activityBody(r,live,now=Date.now()){
  const entries=r.activity?.entries||[];
  const start=Date.parse(r.created_at)||entries[0]?.at||now;
  const end=live?now:(Date.parse(r.ended_at)||entries.at(-1)?.at||now);
  const s=story(entries,r.facts?.checks||[],end);
  const c=s.counts;
  const did=[countsText(c),c.notes&&c.notes+(c.notes===1?" note":" notes")].filter(Boolean).join(" · ");
  const top=el("p","act-counts",did&&el("span","",did));
  if(c.blocked)top.append(chip("blocked",c.blocked+" blocked by hook"));
  if(c.failed)top.append(chip("failed",c.failed+" failed"));
  if(s.settings.length)top.append(el("span","act-set mono",s.settings.join(" · ")));
  const body=el("div","act",top);
  // The list keeps the last entries of a long Run: say what is left out.
  const hidden=(r.activity?.total??entries.length)-entries.length;
  if(hidden>0)body.append(el("p","act-cut","The first "+hidden+(hidden===1?" entry is":" entries are")+
    " not shown. The counts are for the last "+entries.length+"."));
  const steps=el("div","act-steps",...s.steps.map((x,i)=>step(x,hidden>0,i===s.steps.length-1,live&&!s.checks.length,start)));
  // One step only: nothing to fold.
  if(s.steps.length===1)steps.firstChild.open=true;
  body.append(steps);
  if(s.checks.length)body.append(el("div","act-checks",...s.checks.map((x,i)=>check(x,i,start))));
  return body;
}
