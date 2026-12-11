/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */
import {el,anchor,button,hue,errorBox} from "./ui.mjs";

// The kind of a Request card whose plan the reviewer sent to a person: the
// server marks it with `card_kind` and the question (`plan_question`) only
// while the call is open.
export const DECISION_KIND="decision";
export const isDecision=item=>item?.card_kind===DECISION_KIND&&!!item.plan_question;

// One option of the question: the number, the text, and a click that picks it.
function optionRow(q,n,send){
  const recommended=q.recommended===n;
  const row=el("li","decision-option"+(recommended?" decision-option--recommended":""));
  row.dataset.option=String(n);
  const pick=button(n+". "+q.options[n-1],"btn "+(recommended?"btn--primary":"btn--line"),()=>send({kind:"pick",option:n}));
  row.append(pick);
  if(recommended)row.append(el("span","decision-mark","Recommended"));
  return row;
}

// The Decision card: question, options, the recommended one with its reason,
// one click to pick an option, and a second control to return the draft with a note.
export function decisionCard(item,ctx){
  const q=item.plan_question;
  const node=el("div","card card--req card--you card--decision "+hue(item.code));
  node.dataset.request=item.code;
  node.dataset.key="request:"+item.code;
  node.dataset.kind=DECISION_KIND;
  const head=el("div","decision-head",
    el("span","card__tag",item.code),
    el("span","decision-label","Decision"));
  const title=anchor(item.title,ctx.link({project:ctx.project,request:item.code}),"card__title");
  const problem=el("div","decision-problem");
  const send=async body=>{
    problem.replaceChildren();
    try{
      await ctx.api(ctx.scope+"/requests/"+encodeURIComponent(item.code)+"/plan-decision",
        {method:"POST",body:{...body,if_rev:item.rev}});
    }catch(error){
      if(!ctx.signal?.aborted)problem.replaceChildren(errorBox(error));
    }
  };
  const options=el("ol","decision-options",...q.options.map((_,i)=>optionRow(q,i+1,send)));
  const why=el("p","note decision-why","Why "+q.recommended+": "+q.why);
  const note=el("textarea","field");
  note.rows=2;
  note.setAttribute("aria-label","Note for returning the draft");
  const back=button("Return the draft with a note","btn btn--line decision-return",()=>{
    const text=note.value.trim();
    if(!text){problem.replaceChildren(el("p","error","Write what to change."));return;}
    return send({kind:"return",note:text});
  });
  node.append(head,title,el("p","decision-question",q.text),options,why,note,back,problem);
  return {column:"shaping",node};
}
