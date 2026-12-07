/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */
import {el,button,conversationTime} from "./ui.mjs";
import {renderMarkdown} from "./report-view.mjs";
import {sentenceRanges,readableFragment,anchorAt,validAnchor,visitDrafts,hasDrafts,bindRevision,returnBody,reviewDrafts,operation,ambiguous} from "./comment-state.mjs";

export function detailComments(ctx,obj,path){
  const rights=JSON.stringify([ctx.role,obj.may_post,obj.comments_local]);
  const state=visitDrafts(ctx.signal,path,rights),fields=obj.comment_fields||{},threads=obj.comments||[];
  const person=!!obj.may_post&&obj.comments_local===true;
  const writable=person&&obj.comment_can_return!==false;
  const manual=person&&obj.comment_manual_recovery&&obj.comment_pending;
  const canSettle=obj.comment_can_settle??!obj.comment_pending;
  const scalars=Object.fromEntries(Object.entries(fields).map(([k,v])=>[k,Array.from(v)]));
  if(!hasDrafts(state)&&state.conflictRev!==obj.rev)state.conflictRev=null;
  const alive=()=>state.active&&!ctx.signal.aborted;
  const editable=()=>alive()&&writable&&!state.busy&&!ambiguous(state);
  const mutable=()=>editable()&&mounted();
  if(!hasDrafts(state)&&!ambiguous(state))state.rev=obj.rev;
  const stale=()=>state.rev!==obj.rev||state.conflictRev!==null;
  const views=new Map(),controls=new Set(),headings=new Map(),markdown=new Set();
  let detached;
  const mounted=()=>[...views.values(),...controls,detached].some(n=>n&&n.isConnected!==false);
  const canReturn=()=>writable&&(!obj.comment_pending||obj.comment_can_retry);
  const canDiscard=()=>alive()&&mounted()&&!state.busy&&!ambiguous(state);
  function owned(node,key){
    node.dataset.key=key;node.dataset.commentUi="true";node.dataset.action=String(obj.rev);
    return node;
  }
  function repaint(){
    refreshRevision();
    for(const [target,node] of views)node.replaceChildren(...fieldChildren(target));
    for(const node of controls)renderControls(node);
    if(detached)renderDetached();
  }
  function refreshRevision(){if(!hasDrafts(state)&&!ambiguous(state)&&state.conflictRev===null)state.rev=obj.rev;}
  async function send(name,suffix,body){
    const pending=state.operations.get(name);
    let allowed=canSettle;
    if(name==="return")allowed=canReturn();
    else if(name==="retire")allowed=obj.comment_can_retire;
    if(!alive()||!mounted()||!person||state.busy||(!pending?.ambiguous&&!allowed))return;
    if(stale()&&!pending?.ambiguous)return;
    if(ambiguous(state)&&!pending?.ambiguous)return;
    const op=operation(state,name,body);state.busy=true;state.error="";repaint();
    let committed=false;
    try{
      await ctx.api(path+suffix,{method:"POST",body:op.body,key:op.key,signal:ctx.signal});
      committed=true;
      state.operations.delete(name);
      if(name==="return"){state.drafts=[];state.editor=null;state.note="";state.rev=null;}
      if(alive())await ctx.refresh();
    }catch(err){
      if(!alive())return;
      if(committed){state.error="Saved. Read the new revision to refresh the page.";return;}
      // A transport failure or server failure may have committed the operation.
      op.ambiguous=!err.status||err.status>=500;
      if(!op.ambiguous)state.operations.delete(name);
      state.error=op.ambiguous?"Delivery uncertain. Retry the same submission before editing.":err.message;
      if(err.status===409){state.conflictRev=obj.rev;state.error="This revision changed. Read the new revision and review your saved drafts.";}
    }finally{state.busy=false;if(alive())state.paint();}
  }
  function open(anchor,thread_id){
    if(!mutable()||stale()||state.editor)return;
    bindRevision(state,obj.rev);state.editor={anchor,thread_id,body:"",quote:threads.find(t=>t.id===thread_id)?.original?.quote};repaint();
    if(typeof document.querySelector==="function")document.querySelector('[data-comment-focus="editor"]')?.focus();
  }
  function editor(){
    const draft=state.editor,area=el("textarea","field");area.value=draft.body;
    area.dataset.commentFocus="editor";area.setAttribute("aria-label",draft.thread_id?"Reply":"Comment");
    area.oninput=()=>{if(mutable())draft.body=area.value;};
    const add=button("Add the comment","btn btn--primary",()=>{
      if(!mutable()||!draft.body.trim())return;
      state.drafts.push({...draft,body:draft.body.trim(),id:crypto.randomUUID()});state.editor=null;repaint();
    });
    const cancel=button("Cancel","btn btn--line",()=>{if(canDiscard()){state.editor=null;repaint();}});
    area.disabled=add.disabled=!editable();cancel.disabled=state.busy||ambiguous(state);
    return el("div","comment-editor stack",area,el("div","row",add,cancel));
  }
  function pending(draft){
    const remove=button("Remove","btn btn--line",()=>{if(canDiscard()){state.drafts=state.drafts.filter(d=>d!==draft);repaint();}});
    remove.disabled=state.busy||ambiguous(state);
    return el("div","comment-draft",el("p","note","Pending comment"),el("p","bodytext",draft.body),remove);
  }
  function thread(t){
    const box=el("section","comment-thread");box.dataset.key=t.id;
    box.append(el("p","note",t.settled?"Settled":t.last_disposition==="done"?"Answered · done":t.last_disposition==="not_done"?"Answered · not done":"Open comment"));
    for(const m of t.messages||[]){
      const who=m.by&&m.by===ctx.userName?"You":m.by||"Unknown participant";
      const head=el("div","comment-head",el("strong","",who));
      const status=m.disposition?.replaceAll("_"," ")||(m.kind==="settled"?"settled":"");
      if(status)head.append(" · ",status);
      const time=conversationTime(m.at);
      if(time)head.append(" · ",time);
      box.append(el("div","comment-message",head,el("p","bodytext",m.body)));
    }
    for(const d of state.drafts.filter(d=>d.thread_id===t.id))box.append(pending(d));
    if(state.editor?.thread_id===t.id)box.append(editor());
    else if(writable&&!t.settled){
      const reply=button("Reply","btn btn--line",()=>open(null,t.id));reply.dataset.commentFocus="reply:"+t.id;reply.disabled=!editable()||stale();box.append(reply);
    }
    if(person&&!t.settled){
      const settle=button("Settle","btn btn--line",()=>void send("settle:"+t.id,"/comments/"+encodeURIComponent(t.id)+"/settle",{if_rev:obj.rev}));
      settle.dataset.commentFocus="settle:"+t.id;settle.disabled=state.busy||hasDrafts(state)||!canSettle||ambiguous(state)||stale();box.append(settle);
    }
    return box;
  }
  function bindSentence(sentence,target,anchor){
    if(!writable||!readableFragment(anchor.quote))return;
    sentence.dataset.commentFocus="sentence:"+target+":"+anchor.range.start;sentence.tabIndex=0;sentence.setAttribute("role","button");sentence.setAttribute("aria-label","Comment on: "+anchor.quote);
    sentence.onclick=()=>open(anchor);sentence.onkeydown=e=>{if(e.key==="Enter"||e.key===" "){e.preventDefault();open(anchor);}};
  }
  // The Markdown view: visible pieces are source ranges; a sentence that is cut
  // by markup is several spans that open the same comment. What hangs on an
  // anchor is drawn after the first block that ends past the anchor start.
  function markdownChildren(target){
    const chars=scalars[target],ranges=sentenceRanges(chars),items=[];
    const add=(a,make)=>{if(validAnchor(a,scalars)&&a.target===target)items.push({start:a.range.start,make});};
    for(const t of threads)add(t.anchor,()=>thread(t));
    for(const d of state.drafts)if(!d.thread_id)add(d.anchor,()=>pending(d));
    if(state.editor?.anchor)add(state.editor.anchor,editor);
    items.sort((a,b)=>a.start-b.start);
    const take=(end,all)=>{
      const out=[];
      while(items.length&&(all||items[0].start<end))out.push(items.shift().make());
      return out;
    };
    const takeIn=r=>{
      const out=[];
      for(let i=0;i<items.length;){
        if(items[i].start>=r.start&&items[i].start<r.end)out.push(items.splice(i,1)[0].make());else i++;
      }
      return out;
    };
    const takeEnded=end=>{
      const out=[];
      for(let i=0;i<items.length;){
        const r=ranges.find(r=>items[i].start>=r.start&&items[i].start<r.end);
        if(r&&r.end<=end)out.push(items.splice(i,1)[0].make());else i++;
      }
      return out;
    };
    const out=renderMarkdown(fields[target],{
      leaf:(text,s,e,plain)=>ranges.filter(r=>r.start<e&&r.end>s).flatMap(r=>{
        const sentence=el("span","comment-sentence",chars.slice(Math.max(r.start,s),Math.min(r.end,e)).join(""));
        bindSentence(sentence,target,anchorAt(target,chars,r));
        // A thread follows the sentence that holds its anchor start: right
        // after a plain text leaf that ends it, else after the top-level inline
        // element (bold, link, code) where the sentence ends.
        return plain&&r.end<=e?[sentence,...takeIn(r)]:[sentence];
      }),
      inlineEnd:takeEnded,
      after:(s,e,last)=>take(e,last),
    });
    return [...out,...take(0,true)];
  }
  function fieldChildren(target){
    if(markdown.has(target))return markdownChildren(target);
    const chars=scalars[target],out=[];
    for(const range of sentenceRanges(chars)){
      const anchor=anchorAt(target,chars,range),sentence=el("span","comment-sentence",anchor.quote);
      bindSentence(sentence,target,anchor);
      out.push(sentence);
      const here=a=>a?.target===target&&a.range.start>=range.start&&a.range.start<range.end;
      for(const t of threads.filter(t=>validAnchor(t.anchor,scalars)&&here(t.anchor)))out.push(thread(t));
      for(const d of state.drafts.filter(d=>!d.thread_id&&validAnchor(d.anchor,scalars)&&here(d.anchor)))out.push(pending(d));
      if(state.editor?.anchor&&validAnchor(state.editor.anchor,scalars)&&here(state.editor.anchor))out.push(editor());
    }
    if(headings.has(target))return [el("h3","",headings.get(target),...out.filter(n=>n.tagName==="SPAN"||n.tagName==="span")),
      ...out.filter(n=>n.tagName!=="SPAN"&&n.tagName!=="span")];
    return out;
  }
  function field(target,fallback,tag="div",cls="bodytext",prefix="",asMarkdown=false){
    if(typeof fields[target]!=="string")return asMarkdown?el(tag,cls+" md",...renderMarkdown(String(fallback??""))):el(tag,cls,prefix,fallback);
    if(asMarkdown)markdown.add(target);
    if(tag==="h3")headings.set(target,prefix);
    const node=owned(el(tag==="h3"?"div":tag,cls+" comment-field"),"comment-field:"+target);views.set(target,node);
    node.commentRefresh=()=>{refreshRevision();node.replaceChildren(...fieldChildren(target));};
    node.replaceChildren(...fieldChildren(target));return node;
  }
  function renderControls(node){
    refreshRevision();
    node.replaceChildren();
    if(!person)return;
    if(manual){
      let message="The planner stopped. Settle the remaining comments to continue by hand.";
      if(writable&&obj.comment_can_retry)message="The planner stopped. Return the remaining comments for another attempt, or settle them to continue by hand.";
      node.append(el("p","note",message));
    }
    if(hasDrafts(state)){
      const discard=button("Discard local drafts","btn btn--line",()=>{
        if(!canDiscard())return;
        state.drafts=[];state.editor=null;state.note="";
        if(state.conflictRev!==obj.rev)state.conflictRev=null;
        repaint();
      });
      discard.disabled=state.busy||ambiguous(state);node.append(discard);
      if(!writable)node.append(el("p","note","Your local drafts cannot be returned here. Copy any text you need before discarding them."),
        el("pre","work-text",[state.note,...state.drafts.map(d=>d.body),state.editor?.body].filter(Boolean).join("\n\n")));
    }
    if(obj.comment_can_retire){
      const drop=button("Finish the comment return","btn btn--line",()=>void send("retire","/comment-retire",{if_rev:obj.rev}));
      drop.disabled=state.busy||hasDrafts(state)||ambiguous(state)||stale();node.append(drop);
    }
    if(!writable){
      if(state.operations.get("return")?.ambiguous){
        const retry=button("Retry return","btn btn--line",()=>void send("return","/comment-return",returnBody(state)));
        retry.disabled=state.busy;node.append(retry);
      }
      retrySettles(node);
      if(state.error)node.append(el("p","error",state.error),button("Read the new revision","btn btn--line",ctx.refresh));
      return;
    }
    const note=el("textarea","field");note.value=state.note;note.dataset.commentFocus="note";note.setAttribute("aria-label","Return note");
    note.disabled=!editable();
    const n=state.drafts.length;
    let label=obj.name?"Return for a fix":"Return the draft";
    if(manual)label="Return remaining comments";
    if(n)label="Return with "+n+(n===1?" comment":" comments");
    function submitReturn(){const body=returnBody(state);if(manual&&!body.note&&!body.comments.length)body.note="Retry the remaining comments.";void send("return","/comment-return",body);}
    const sendButton=button(label,"btn btn--line",submitReturn);
    const replay=state.operations.get("return")?.ambiguous;
    const returnDisabled=()=>state.busy||(!replay&&(!canReturn()||stale()||(!manual&&!n&&!state.note.trim())||!!state.editor||ambiguous(state)));
    sendButton.disabled=returnDisabled();
    note.oninput=()=>{if(mutable()){bindRevision(state,obj.rev);state.note=note.value;sendButton.disabled=returnDisabled();}};
    node.append(el("label","stack","Return note",note),sendButton);
    if(stale()&&hasDrafts(state))node.append(el("p","note","Drafts are from revision "+state.rev+". Review them against revision "+obj.rev+"."),
      button("Review drafts at this revision","btn btn--line",()=>{
        if(!mutable())return;
        if(!reviewDrafts(state,obj))state.error="Earlier text changed. Remove the affected drafts and comment on the new text.";
        repaint();
      }));
    if(obj.comment_blocked)node.append(el("p","note","An open comment was not done. Settle it or return it with feedback."));
    if(state.error)node.append(el("p","error",state.error),button("Read the new revision","btn btn--line",ctx.refresh));
    retrySettles(node);
  }
  function retrySettles(node){
    for(const [name,op] of state.operations)if(op.ambiguous&&name!=="return"){
      const retry=name==="retire"
        ?button("Retry finishing the return","btn btn--line",()=>void send(name,"/comment-retire",op.body))
        :button("Retry settle","btn btn--line",()=>void send(name,"/comments/"+encodeURIComponent(name.slice(7))+"/settle",op.body));
      retry.disabled=state.busy;node.append(retry);
    }
  }
  function returnControls(){const node=owned(el("div","comment-return stack"),"comment-return");controls.add(node);node.commentRefresh=()=>renderControls(node);renderControls(node);return node;}
  function renderDetached(){
    detached.replaceChildren();
    const old=threads.filter(t=>!validAnchor(t.anchor,fields)||!views.has(t.anchor.target));
    const drafts=state.drafts.filter(d=>!d.thread_id&&(!validAnchor(d.anchor,fields)||!views.has(d.anchor.target)));
    if(old.length||drafts.length){
      detached.append(el("h2","h3","Earlier text"));
      if(obj.shape?.status==="questions")detached.append(el("p","note","The plan is temporarily hidden while questions are being answered. Its comments remain here."));
      for(const t of old)detached.append(el("blockquote","bodytext",t.original?.quote||""),thread(t));
      for(const d of drafts)detached.append(el("blockquote","bodytext",d.anchor.quote),pending(d));
    }
    for(const d of state.drafts.filter(d=>d.thread_id&&!threads.some(t=>t.id===d.thread_id)))
      detached.append(el("h2","h3","Earlier text reply"),el("blockquote","bodytext",d.quote||d.thread_id),pending(d));
    if(state.editor?.anchor&&!validAnchor(state.editor.anchor,fields))detached.append(el("h2","h3","Earlier text draft"),el("blockquote","bodytext",state.editor.anchor.quote),editor());
    if(state.editor?.thread_id&&!threads.some(t=>t.id===state.editor.thread_id))detached.append(el("h2","h3","Earlier text reply"),editor());
  }
  function earlier(){detached=owned(el("section","comment-earlier"),"comment-earlier");detached.commentRefresh=renderDetached;renderDetached();return detached;}
  // Only connected views receive asynchronous completion repaints. A detached
  // refresh must not replace the callback for the conversation still on screen.
  state.painters??=new Set();
  for(const paint of state.painters)if(!paint.mounted())state.painters.delete(paint);
  state.painters.add({mounted,repaint});
  state.paint=()=>{for(const paint of state.painters)if(paint.mounted())paint.repaint();};
  return {field,returnControls,earlier,writable,controlsAvailable:person&&(manual||writable||obj.comment_can_retire||hasDrafts(state)||ambiguous(state))};
}
