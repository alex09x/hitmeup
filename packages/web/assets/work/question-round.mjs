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

// A question round the reviewer went through. The Request's shape carries
// `reviewed` (per question: answered_by, agent, option, why, handover) and
// `open` (the questions, from 1, that wait for a person). A round with no
// `reviewed` entries (person mode) is shown as before, every question open.
export const isReviewed=s=>Array.isArray(s?.reviewed)&&s.reviewed.length>0;

const oneLine=(text,n=200)=>{
  const t=String(text??"").replace(/\s+/g," ").trim();
  return t.length>n?t.slice(0,n-1)+"…":t;
};

// The options the reviewer already chose, as 0-based indexes by question.
export function reviewerChoices(s){
  const choices=[];
  for(const a of s.reviewed)if(a.answered_by==="reviewer"&&a.option!==null&&a.option!==undefined)choices[a.question-1]=a.option-1;
  return choices;
}

// The answer line for "use the recommended options": the reviewer's answer
// where there is one, the recommendation for each open question.
export const recommendedChoices=s=>{
  const mine=reviewerChoices(s);
  return s.questions.map((q,i)=>mine[i]??(q.recommended?q.recommended-1:0));
};

// One open question as a Decision card: the options with the recommended one
// marked, and why the reviewer handed it to a person.
function openCard(s,i,choices,picks,editable){
  const q=s.questions[i],handed=s.reviewed.find(a=>a.question===i+1);
  const card=el("fieldset","card card--decision stack",el("legend","decision-head",
    el("span","decision-label","Decision"),el("span","decision-question",q.text)));
  card.dataset.kind="decision";
  card.dataset.question=String(i+1);
  picks["q"+i]=[];
  const list=el("ol","decision-options");
  q.options.forEach((name,n)=>{
    const pick=el("input");pick.type="radio";pick.name="q"+i;pick.value=String(n);
    pick.required=true;pick.disabled=!editable;
    pick.onchange=()=>{choices[i]=n;};
    picks["q"+i].push(pick);
    const recommended=q.recommended===n+1;
    const row=el("li","decision-option"+(recommended?" decision-option--recommended":""),
      el("label","row",pick,(n+1)+". "+name),recommended?el("span","decision-mark","Recommended"):null);
    row.dataset.option=String(n+1);
    list.append(row);
  });
  card.append(list);
  if(handed?.why)card.append(el("p","note decision-why","Why a person decides: "+handed.why));
  return card;
}

// The read-only list of what is already answered: question, answer, who, why.
function answeredList(s){
  const rows=s.reviewed.filter(a=>a.option!==null&&a.option!==undefined).map(a=>{
    const q=s.questions[a.question-1]||{text:"",options:[]};
    const who=a.answered_by==="person"?"a person":(a.agent||"the reviewer");
    const li=el("li","decision-answered-row",
      el("span","decision-question",a.question+". "+q.text),
      el("span","decision-answer"," → "+(q.options[a.option-1]??"option "+a.option)),
      el("span","note"," · answered by "+who+" · "+oneLine(a.why)));
    li.dataset.question=String(a.question);
    return li;
  });
  if(!rows.length)return null;
  const list=el("ul","decision-answered",...rows);
  return el("section","stack",el("h3","h3","Answered"),list);
}

// The nodes of a reviewed round: Decision cards for the open questions first,
// then the read-only list of the answered ones. `choices` starts with the
// reviewer's picks so one send carries the whole round.
export function roundNodes(s,choices,picks,editable){
  const mine=reviewerChoices(s);
  mine.forEach((n,i)=>{choices[i]=n;});
  const open=Array.isArray(s.open)?s.open:[];
  const nodes=open.map(n=>openCard(s,n-1,choices,picks,editable));
  const done=answeredList(s);
  if(done)nodes.push(done);
  return nodes;
}
