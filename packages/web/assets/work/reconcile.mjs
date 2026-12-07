/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */
const key=n=>n.nodeType===1?(n.dataset.key||n.getAttribute("href")||""):"";

// The <details> the person opened or closed: a click on a summary (Enter and
// Space on it click too). A refresh leaves them as they are.
const toggled=new WeakSet();
/** Notes a person's toggle of the <details> whose summary `event` hit. */
export function noteToggle(event){
  const summary=event.target?.closest?.("summary"),box=summary?.parentElement;
  if(box?.tagName==="DETAILS"&&box.firstElementChild===summary)toggled.add(box);
}
globalThis.document?.addEventListener?.("click",noteToggle,true);
const same=(a,b)=>a&&a.nodeType===b.nodeType&&a.nodeName===b.nodeName&&key(a)===key(b);

// Moving a connected DOM node with moveBefore also keeps its focus and selection.
export function position(parent,node,before=null){
  if(node.parentNode===parent&&node.nextSibling===before)return;
  if(node.isConnected&&parent.isConnected&&parent.moveBefore)parent.moveBefore(node,before);
  else parent.insertBefore(node,before);
}

function text(node,value){
  const old=node.data;
  if(old===value)return;
  let a=0,b=0;
  while(a<old.length&&a<value.length&&old[a]===value[a])a++;
  while(b<old.length-a&&b<value.length-a&&old[old.length-b-1]===value[value.length-b-1])b++;
  node.replaceData(a,old.length-a-b,value.slice(a,value.length-b));
}

export function sync(old,next,options={}){
  if(old.nodeType===3){text(old,next.data);return;}
  if(old.nodeType!==1)return;
  // Kept weekly limits take the new data and its reset timer; the old timer stops.
  if(old.limitsLive&&next.limitsLive&&old.limitsLive!==next.limitsLive)old.limitsLive.take(next.limitsLive);
  // Comment inputs live in visit state. Install current revision handlers even
  // when the rendered text is equal, retaining the active editor selection.
  if(old.hasAttribute("data-comment-ui")||next.hasAttribute("data-comment-ui")){
    next.commentRefresh?.();
    const focus=old.contains(document.activeElement)?document.activeElement:null;
    const id=focus?.dataset.commentFocus,start=focus?.selectionStart,end=focus?.selectionEnd;
    old.replaceWith(next);
    if(id){const input=next.querySelector('[data-comment-focus="'+id+'"]');
      if(input){input.focus({preventScroll:true});if(typeof start==="number")input.setSelectionRange(start,end);}}
    return;
  }
  // Each decision owns its handlers, input state and revision. Install these
  // together. A dirty form keeps the revision against which it was edited.
  if(old.hasAttribute("data-action")||next.hasAttribute("data-action")){
    if(options.keepForm?.(old,next)){
      // Preserve unrelated form edits, but comment controls are restored from
      // visit state and must receive the freshly displayed revision handlers.
      const wantedComments=[...next.querySelectorAll("[data-comment-ui]")];
      for(const current of old.querySelectorAll("[data-comment-ui]"))
        if(!wantedComments.some(n=>key(n)===key(current)))current.remove();
      for(const wanted of wantedComments){
        const current=[...old.querySelectorAll("[data-comment-ui]")].find(n=>key(n)===key(wanted));
        if(current)sync(current,wanted,options);
      }
      return;
    }
    if(!old.isEqualNode(next)||next.querySelector("[data-comment-ui]"))old.replaceWith(next);
    return;
  }
  if(old.isEqualNode(next)&&!next.querySelector("[data-comment-ui]"))return;
  // A <details> keeps what the person opened or closed. One they did not
  // touch takes the render's `open` when it is marked to follow it
  // (data-fold="follow"); else it opens with the render but never closes.
  const kept=a=>old.tagName==="DETAILS"&&a.name==="open";
  if(old.tagName==="DETAILS"&&!toggled.has(old)){
    if(next.hasAttribute("open"))old.setAttribute("open","");
    else if(next.dataset.fold==="follow")old.removeAttribute("open");
  }
  for(const a of [...old.attributes]){
    if(kept(a))continue;
    if(!next.hasAttribute(a.name))old.removeAttribute(a.name);
  }
  for(const a of next.attributes){
    if(kept(a))continue;
    if(old.getAttribute(a.name)!==a.value)old.setAttribute(a.name,a.value);
  }
  let cursor=old.firstChild;
  for(const wanted of [...next.childNodes]){
    let node=cursor;
    if(!same(node,wanted)){
      node=key(wanted)?[...old.childNodes].find(n=>same(n,wanted)):null;
      if(node)position(old,node,cursor);
      else{old.insertBefore(wanted,cursor);continue;}
    }
    const after=node.nextSibling;
    sync(node,wanted,options);cursor=after;
  }
  while(cursor){const after=cursor.nextSibling;cursor.remove();cursor=after;}
}
