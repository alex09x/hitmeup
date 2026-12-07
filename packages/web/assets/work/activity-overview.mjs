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

// The overview of a Run (design 1c): the row of large numbers and the
// timeline with one mark per action (run-overview.ts has the numbers).

const pct=(t,span)=>span>0?Math.min(100,Math.max(0,t/span*100)).toFixed(2)+"%":"0%";

// One is "1 command", not "1 commands".
const one=label=>label.replace(/^files /,"file ").replace(/^(\w+ )?(commands|refusals|notes)$/,(_,a,w)=>(a||"")+w.slice(0,-1));

/** The large numbers, each with its caption; the settings of the Run (when
 *  there are any) are a small pale caption at the right end of the row. */
export function statsRow(o){
  const row=el("div","act-stats",...o.stats.map(s=>{
    const node=el("div","act-stat act-stat--"+s.key+(s.value?"":" act-stat--zero"),
      el("strong","act-stat__n",String(s.value)),el("span","act-stat__l",s.value===1?one(s.label):s.label));
    node.dataset.key="s-"+s.key;
    return node;
  }));
  if(o.story.settings.length)row.append(el("span","act-set mono",o.story.settings.join(" · ")));
  return row;
}

const KIND={command:"Command",read:"Read",edit:"Edit",note:"Note",blocked:"Hook refusal",check:"Check"};

function markNode(m,span,pick){
  const b=el("button","act-mark act-mark--"+m.kind+(m.row?.failed?" act-mark--failed":""));
  b.type="button";
  b.style.left=pct(m.t,span);
  b.title=m.time+" · "+m.text;
  b.setAttribute("aria-label",KIND[m.kind]+" at "+m.time+": "+m.text);
  b.dataset.key="m"+m.n;
  b.addEventListener("click",()=>pick(m.n,b));
  return b;
}

/** The timeline: a mark per action, a caption on a long pause, the time labels. */
export function timeline(o,pick){
  const track=el("div","act-track");
  for(const p of o.pauses){
    const gap=el("div","act-pause",el("span","act-pause__text mono",p.caption));
    gap.style.left=pct(p.from,o.span);gap.style.width=(o.span>0?Math.min(100,(p.to-p.from)/o.span*100):0).toFixed(2)+"%";
    gap.title=p.caption;
    gap.dataset.key="p"+p.from;
    track.append(gap);
  }
  for(const m of o.marks)track.append(markNode(m,o.span,pick));
  const ticks=el("div","act-ticks mono");
  for(const t of o.ticks){
    const tick=el("span","act-tick",t.label);tick.style.left=pct(t.t,o.span);ticks.append(tick);
  }
  const end=el("span","act-tick act-tick--end",o.endLabel);end.style.left="100%";
  ticks.append(end);
  const box=el("div","act-time"+(o.live?" act-time--live":""),track,ticks);
  box.setAttribute("role","group");box.setAttribute("aria-label","Run timeline");
  return box;
}
