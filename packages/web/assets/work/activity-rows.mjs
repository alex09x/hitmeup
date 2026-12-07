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
import {clock} from "./run-activity.mjs";
import {verdictNode} from "./verdict-note.mjs";

// The rows of a Run's activity: an action with its output, and a Runner's
// check card. Used by the steps and by the flat lists of the filters.

const TAG={command:"Run",read:"Read",edit:"Edit",search:"Find",tool:"Tool",check:"Check"};

export function chip(cls,text){return el("span","act-chip act-chip--"+cls,text);}

// What a command said: open while it runs or while it is short.
export function output(r){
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

/** One action; `key` is its refresh key (the steps and a flat list each have their own). */
export function row(r,start,key="e"+r.n){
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
  node.dataset.key=key;
  return node;
}

// A check is a card once its fact came, so it has ended: until then its
// entry is a command of the last step.
function checkStatus(r){
  if(r.skipped)return ["Check skipped","skipped"];
  return r.passed?["Check passed","ok"]:["Check failed","failed"];
}

const SHELLS=new Set(["sh","bash","zsh","bun","node","python","python3","deno"]);

/** A check line as its script name: no env, VAR=value words or folder. */
export function scriptName(line){
  const words=String(line||"").split(/\s+/).filter(Boolean);
  while(words.length&&(/^(?:\S*\/)?env$/.test(words[0])||/^[A-Za-z_][A-Za-z0-9_]*=/.test(words[0])||(words[0].startsWith("-")&&words.length>1)))words.shift();
  const base=w=>(w||"").split("/").filter(Boolean).at(-1)||w||"";
  if(words.length>1&&SHELLS.has(base(words[0]))&&!words.includes("-c")){
    const next=words.slice(1).find(w=>!w.startsWith("-"));
    if(next)return base(next);
  }
  return base(words[0])||String(line||"");
}

/** The last non-empty line of a check's output; "" when there is none. */
export function summaryLine(text){
  const lines=String(text||"").split("\n").map(l=>l.trim()).filter(Boolean);
  return lines.at(-1)||"";
}

// Only a check that did not pass tells how it ended.
function exitText(r){
  if(r.passed)return "";
  return typeof r.exit==="number"?"exit "+r.exit:"no exit status";
}

export function check(r,i,start){
  const [word,cls]=checkStatus(r);
  // A check with no entry in the list (r.n is -1) has no time of its own.
  const entry=r.n>=0;
  const facts=[r.secs===undefined?"":Math.round(r.secs)+" s",entry?clock(r.at,start):""].filter(Boolean).join(" · ");
  const node=el("div","act-check act-check--"+cls,
    el("div","act-check__head",el("strong","",word),el("span","act-check__facts mono",facts)),
    el("div","act-line mono act-check__cmd",scriptName(r.shown||r.text)));
  const summary=summaryLine(r.output);
  if(summary)node.append(el("p","act-check__summary mono",summary));
  const why=exitText(r);
  if(why)node.append(el("span","act-check__exit mono",why));
  // The full line on hover.
  node.title=r.shown||r.text||r.title;
  const out=output(r);if(out){out.open=!r.passed;node.append(out);}
  node.dataset.key=entry?"e"+r.n:"c"+i;
  return node;
}

/** A note of the agent as a row of a flat list. */
export function noteRow(m,start){
  const first=m.note.split("\n")[0]||m.note;
  const text=el("p","act-note act-note--flat",m.note);text.title=first;
  // A verdict is shown in words, its JSON folded; any other note as it is.
  const words=verdictNode(m.note);
  const node=el("div","act-row act-row--note",el("span","act-tag act-tag--note","Note"),el("div","act-main",words||text),
    el("span","act-end",el("span","act-at mono",clock(m.at,start))));
  node.dataset.key="f"+m.n;
  return node;
}
