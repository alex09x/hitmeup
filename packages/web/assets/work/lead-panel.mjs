/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */
import {el,errorBox} from "./ui.mjs";

// The lead part of the Ticket card: the rounds used out of the limit, each
// decision of the lead from the journal with its kind and reason, and the
// question the lead left for a person with a control to answer it.

/// The journal ops of the lead's decisions, and how the card names each kind.
export const LEAD_KINDS={
  lead_rewrite:"Rewrite",lead_split:"Split",lead_replan:"Replan",lead_close:"Close",
  lead_accept:"Accept",lead_ask:"Ask",lead_failed:"Failed",lead_expired:"Expired",
};

/// «Waits for the lead»: why a Ticket in the lead's hands is not waiting for a person.
export const LEAD_WAIT="Waits for the lead, not for a person";

/// The lead decisions of a Ticket's journal, oldest first: {kind, reason, at, answer}.
/// The person's answer to a question is attached to the decision it answers.
export function leadDecisions(log){
  const out=[];
  for(const e of log||[]){
    if(Object.hasOwn(LEAD_KINDS,e.op))out.push({kind:LEAD_KINDS[e.op],op:e.op,reason:e.note||"",at:e.at,answer:null});
    else if(e.op==="lead_answer"){
      const last=out.findLast(d=>d.op==="lead_ask"&&d.answer===null);
      if(last)last.answer=e.note||"";
    }
  }
  return out;
}

const section=(title,...children)=>{
  const node=el("section","panel lead-panel",el("h2","h3",title),...children);
  node.dataset.key=title;
  return node;
};

/// The open question: its options with the recommended one marked, optional
/// words, and the button that sends the answer through the answer route.
function questionForm(ctx,t,path,keep){
  const q=t.lead.question,mayAnswer=t.may_post===true;
  const rows=[el("p","bodytext lead-question",q.question)];
  const picks=[];
  let chosen=q.recommended-1;
  const set=el("fieldset","stack");
  q.options.forEach((name,i)=>{
    const pick=el("input");pick.type="radio";pick.name="lead-option";pick.value=String(i+1);
    pick.disabled=!mayAnswer;pick.checked=i===chosen;
    pick.onchange=()=>{chosen=i;};
    picks.push(pick);
    set.append(el("label","row lead-option"+(i+1===q.recommended?" lead-option--recommended":""),pick,
      name+(i+1===q.recommended?" · recommended":"")));
  });
  const form=el("form","stack",set);
  rows.push(form);
  const note=el("div","note");note.setAttribute("role","status");
  if(mayAnswer){
    const words=el("textarea","field");words.rows=2;words.setAttribute("aria-label","Your words (optional)");
    const send=el("button","btn btn--primary","Send answer");send.type="submit";
    form.append(el("label","stack","Your words (optional)",words),send);
    let busy=false;
    form.addEventListener("submit",async e=>{
      e.preventDefault();
      if(busy||ctx.signal?.aborted)return;
      busy=true;send.disabled=true;
      const text=words.value.trim();
      try{
        await ctx.api(path+"/lead/answer",{method:"POST",signal:ctx.signal,
          body:{option:chosen+1,...(text?{text}:{}),if_rev:t.rev}});
        if(!ctx.signal?.aborted&&form.isConnected)await ctx.refresh();
      }catch(err){
        if(ctx.signal?.aborted)return;
        note.replaceChildren(errorBox(err));
      }finally{busy=false;send.disabled=false;}
    });
    keep?.("lead-answer","Answer to the lead",{words});
  }
  rows.push(note);
  return section("The lead asks",...rows);
}

/// The lead part of a Ticket card, or null when the lead has not touched the Ticket.
export function leadPanel(ctx,t,path,keep){
  const lead=t.lead;
  const decisions=leadDecisions(t.log);
  const used=lead?.rounds_used??0;
  if(!lead||(used===0&&!decisions.length&&!lead.question&&t.waits!=="lead"))return null;
  const parts=[el("p","bodytext lead-rounds","Lead rounds · "+used+" of "+lead.rounds_max)];
  if(t.waits==="lead")parts.push(el("p","bodytext lead-wait",LEAD_WAIT));
  if(decisions.length)parts.push(el("ul","list lead-decisions",...decisions.map(d=>
    el("li","lead-decision",el("b","",d.kind)," · "+(d.reason||"No reason recorded")+(d.answer?" · Answer: "+d.answer:"")))));
  const head=section("Lead",...parts);
  return lead.question?el("div","stack",head,questionForm(ctx,t,path,keep)):head;
}

/// Lines of the Waiting page preview: who the Ticket waits for, and the lead's question.
export function leadFacts(obj){
  const out=[];
  if(obj.waits==="lead")out.push(el("p","note decision-line",LEAD_WAIT));
  const q=obj.lead?.question;
  if(q){
    out.push(el("p","note","The lead asks: "+q.question));
    out.push(el("ul","list",...q.options.map((o,i)=>el("li","",o+(i+1===q.recommended?" · recommended":"")))));
  }
  return out;
}
