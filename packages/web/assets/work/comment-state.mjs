/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */
import {addSource,claim,here,park} from "./draft-store.mjs";

const visits=new WeakMap();
// Comment drafts of the screen on display: an open editor is a draft too.
const live=new Set();
addSource({
  dirty:()=>[...live].some(s=>s.active&&(hasDrafts(s)||s.busy||ambiguous(s))),
  blockers:()=>[...live].filter(s=>s.active).flatMap(s=>s.busy?["Идёт отправка комментариев. Дождитесь её конца."]:
    ambiguous(s)?["Результат отправки комментариев неизвестен. Повторите отправку на этом экране."]:[]),
  save:()=>[...live].filter(s=>s.active&&hasDrafts(s)).map(saved),
});
function saved(s){
  return {kind:"comments",key:s.path,path:s.page,label:"Комментарии",
    text:[s.note,...s.drafts.map(d=>d.body),s.editor?.body].filter(Boolean).join("\n\n"),rev:s.rev,
    data:{rev:s.rev,rights:s.rights,drafts:s.drafts,editor:s.editor,note:s.note}};
}

// All offsets on the wire count Unicode scalar values, never UTF-16 units.
export function sentenceRanges(text){
  const chars=Array.isArray(text)?text:Array.from(text),out=[];
  let start=0,linePrefix=true,digits=false;
  for(let i=0;i<chars.length;i++){
    const c=chars[i],listMarker=c==="."&&linePrefix&&digits;
    if(c==="\n"||/[。！？]/u.test(c)||(!listMarker&&/[.!?]/u.test(c)&&(i+1===chars.length||/\s/u.test(chars[i+1])))){
      const end=i+1;
      out.push({start,end});
      start=end;
    }
    if(c==="\n"){linePrefix=true;digits=false;}
    else if(linePrefix){
      if(/[0-9]/u.test(c))digits=true;
      else if(digits||(!/\s/u.test(c)&&c!==">"))linePrefix=false;
    }
  }
  if(start<chars.length)out.push({start,end:chars.length});
  return out;
}
// Classify Markdown structure without changing the original wire text or offsets.
export function readableFragment(text){
  const content=text.replace(/^\s*(?:>\s*)*(?:#{1,6}\s*|(?:[-+*]|\d+[.)])(?:\s+|$)(?:\[[ xX]\]\s*)?)?/u,"");
  return /[^\s#>*_`~+\-\[\]().!?:|=\\]/u.test(content);
}
export function anchorAt(target,text,range){
  return {target,quote:(Array.isArray(text)?text:Array.from(text)).slice(range.start,range.end).join(""),range:{...range}};
}
export function validAnchor(anchor,fields){
  const text=fields?.[anchor?.target],r=anchor?.range;
  const chars=typeof text==="string"?Array.from(text):text;
  return Array.isArray(chars)&&Number.isInteger(r?.start)&&Number.isInteger(r?.end)&&
    r.start>=0&&r.end>r.start&&r.end<=chars.length&&
    chars.slice(r.start,r.end).join("")===anchor.quote;
}
export function visitDrafts(signal,path,rights){
  let state=visits.get(signal);
  if(!state||state.path!==path||state.rights!==rights){
    if(state){state.active=false;live.delete(state);}
    state={path,rights,active:true,rev:null,conflictRev:null,drafts:[],editor:null,note:"",operations:new Map(),busy:false,error:"",page:here()};
    visits.set(signal,state);
    const current=state;live.add(current);
    // Left for another screen, the drafts wait for this screen in memory:
    // they still hold reloads and come back when it is drawn again.
    signal.addEventListener?.("abort",()=>{if(live.delete(current)&&current.active&&hasDrafts(current))park([saved(current)]);},{once:true});
    // Drafts kept over a reload come back at the revision they were written
    // for; a newer revision goes through the review of drafts. Other rights
    // drop them, as they drop the drafts of a page that stays open.
    const kept=claim("comments",path);
    if(kept&&kept.data?.rights===rights){state.drafts=kept.data?.drafts||[];state.editor=kept.data?.editor||null;state.note=kept.data?.note||"";state.rev=kept.data?.rev??null;}
  }
  return state;
}
// The page goes away: its comment drafts are no longer on any screen.
export function clearCommentDrafts(){live.clear();}
export function hasDrafts(state){return !!(state.drafts.length||state.editor||state.note);}
export function bindRevision(state,rev){if(state.rev===null)state.rev=rev;}
export function returnBody(state){
  return {if_rev:state.rev,note:state.note.trim(),comments:state.drafts.map(d=>d.thread_id?
    {thread_id:d.thread_id,body:d.body.trim()}:{anchor:d.anchor,body:d.body.trim()})};
}
export function reviewDrafts(state,obj){
  if(state.drafts.some(d=>d.thread_id?!(obj.comments||[]).some(t=>t.id===d.thread_id&&!t.settled):!validAnchor(d.anchor,obj.comment_fields)))return false;
  if(state.editor?.thread_id&&!(obj.comments||[]).some(t=>t.id===state.editor.thread_id&&!t.settled))return false;
  if(state.editor?.anchor&&!validAnchor(state.editor.anchor,obj.comment_fields))return false;
  if(state.conflictRev===obj.rev)return false;
  state.rev=obj.rev;state.conflictRev=null;state.operations.clear();state.error="";return true;
}
export function operation(state,name,body){
  let op=state.operations.get(name);
  if(!op){op={key:globalThis.crypto.randomUUID(),body:structuredClone(body)};state.operations.set(name,op);}
  return op;
}
export function ambiguous(state){return [...state.operations.values()].some(op=>op.ambiguous);}
