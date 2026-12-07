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

// A reviewer's verdict given as a note of the Run, shown in words. The parse
// is a small copy of verdictInWords (packages/cli/src/runner-review.ts): the
// whole text, the last fenced block, or the text from the first `{` to the
// last `}`, accepted when the JSON has a `criteria` array.

const isObj=v=>typeof v==="object"&&v!==null&&!Array.isArray(v);
const OUTCOMES=["met","not_met","cannot_check"];
const optText=v=>v===undefined||v===null||typeof v==="string";
const okCriterion=c=>isObj(c)&&typeof c.id==="string"&&OUTCOMES.includes(c.outcome)
  &&(c.outcome==="not_met"?typeof c.reason==="string":optText(c.reason));
const okFinding=f=>isObj(f)&&typeof f.path==="string"&&typeof f.text==="string"
  &&Number.isInteger(f.line);

/** The verdict object in `text`, with its JSON text; null when it is not one. */
export function parseVerdict(text){
  if(typeof text!=="string")return null;
  const t=text.trim();
  if(t==="")return null;
  const fenced=[...t.matchAll(/```[a-z]*\n([\s\S]*?)```/g)].at(-1)?.[1];
  const [from,to]=[t.indexOf("{"),t.lastIndexOf("}")];
  const inside=from>=0&&to>from?t.slice(from,to+1):undefined;
  for(const s of [t,fenced?.trim(),inside]){
    if(s===undefined)continue;
    try{
      const v=JSON.parse(s);
      if(isObj(v)&&Array.isArray(v.criteria))return {verdict:v,json:s};
    }catch{/* Not JSON: the next form. */}
  }
  return null;
}

/** The summary of a verdict object: the headline and the lists; null if malformed. */
export function summary(v){
  if(!isObj(v)||!Array.isArray(v.criteria)||!v.criteria.every(okCriterion))return null;
  const list=v.findings===undefined?[]:v.findings;
  if(!Array.isArray(list)||!list.every(okFinding))return null;
  const met=v.criteria.filter(c=>c.outcome==="met").length;
  const open=v.criteria.filter(c=>c.outcome!=="met")
    .map(c=>({id:c.id,outcome:c.outcome,reason:c.reason??""}));
  const found=list.map(f=>({path:f.path,line:f.line==null?"":String(f.line),text:f.text}));
  let head="Verdict: "+met+" of "+v.criteria.length+" criteria met";
  if(!open.length&&!found.length)head+=", no findings";
  return {head,open,found};
}

const words=o=>o.replace("_"," ");

/** One line of the headline: the verdict in words, or null when `text` is no verdict. */
export function verdictHead(text){
  try{
    const p=parseVerdict(text);
    return p?summary(p.verdict)?.head??null:null;
  }catch{return null;}
}

/** The node of a verdict note: words, lists, the JSON folded; null for any other text. */
export function verdictNode(text){
  try{
    const p=parseVerdict(text);
    if(!p)return null;
    const s=summary(p.verdict);
    if(!s)return null;
    const box=el("div","act-verdict",el("p","act-verdict__head",s.head));
    if(s.open.length)box.append(el("ul","act-verdict__list act-verdict__criteria",...s.open.map(c=>
      el("li","",el("span","mono",c.id),": "+words(c.outcome)+(c.reason?" — "+c.reason:"")))));
    if(s.found.length)box.append(el("ul","act-verdict__list act-verdict__findings",...s.found.map(f=>
      el("li","",el("span","mono",f.path+(f.line?":"+f.line:"")),f.text?" — "+f.text:""))));
    box.append(el("details","act-verdict__json",el("summary","","Original JSON"),el("pre","console__out",p.json)));
    return box;
  }catch{return null;}
}
