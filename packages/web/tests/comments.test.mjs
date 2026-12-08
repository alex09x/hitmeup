/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */
import assert from "node:assert/strict";
import test from "node:test";
import {sentenceRanges,anchorAt,validAnchor,visitDrafts,bindRevision,returnBody,reviewDrafts,operation} from "../assets/work/comment-state.mjs";
import {detailComments} from "../assets/work/comments.mjs";
import {drawDetail} from "../assets/work/detail.mjs";
import {sync} from "../assets/work/reconcile.mjs";

test("full-width sentences and inline numbers split without treating every period as a list",()=>{
  const quotes=text=>sentenceRanges(text).map(r=>anchorAt("spec",text,r).quote);
  assert.deepEqual(quotes("第一句。第二句！第三句？"),["第一句。","第二句！","第三句？"]);
  assert.deepEqual(quotes("How many? 2. Next question."),["How many?"," 2."," Next question."]);
  assert.deepEqual(quotes("> 12. A list.\n2. Next."),["> 12. A list.","\n","2. Next."]);
  const token="a.".repeat(30000);assert.equal(sentenceRanges(token).length,1);
});

test("review rejects an open reply to a settled or missing thread",()=>{
  const state=visitDrafts(new AbortController().signal,"/detail","writer");
  state.rev=1;state.editor={thread_id:"c",body:"Keep this"};
  for(const comments of [[],[{id:"c",settled:true}]])assert.equal(reviewDrafts(state,{rev:2,comments}),false);
  assert.equal(state.rev,1);assert.equal(state.editor.body,"Keep this");
  assert.equal(reviewDrafts(state,{rev:2,comments:[{id:"c",settled:false}]}),true);
});

test("typing a return note cannot override pending permissions",t=>{
  dom(t);const ui=detailComments(context(),{...detail(),comment_pending:true},"/detail"),controls=ui.returnControls();
  type(all(controls,n=>n.tagName==="textarea")[0],"Please fix");
  assert.equal(find(controls,"Return the draft").disabled,true);
});

test("manual recovery exposes all local text and discard unlocks retirement",async t=>{
  dom(t);const calls=[],ctx=context(async(path,opts)=>calls.push({path,...opts}));
  const ui=detailComments(ctx,detail(),"/detail");addDraft(ui);
  type(all(ui.returnControls(),n=>n.tagName==="textarea")[0],"My note");
  const next=detailComments(ctx,{...detail(2),comment_can_return:false,comment_pending:true,
    comment_manual_recovery:true,comment_can_retry:false,comment_can_retire:true},"/detail"),controls=next.returnControls();
  assert.ok(controls.textContent.includes("Fix this"));assert.ok(controls.textContent.includes("My note"));
  assert.ok(!controls.textContent.includes("another attempt"));assert.ok(find(controls,"Finish the comment return").disabled);
  click(find(controls,"Discard local drafts"));click(find(controls,"Finish the comment return"));await tick();
  assert.equal(calls[0].path,"/detail/comment-retire");assert.equal(calls[0].body.if_rev,2);
});

test("draft-free settle and retirement conflicts clear only on a newer revision",async t=>{
  dom(t);
  for(const kind of ["settle","retire"]){
    let fail=true;const calls=[],ctx=context(async(path,opts)=>{calls.push({path,...opts});if(fail)throw Object.assign(new Error("Conflict"),{status:409});});
    const obj={...detail(),comment_can_retire:kind==="retire",comments:[{id:"c",messages:[]}]};
    const ui=detailComments(ctx,obj,"/detail"),node=kind==="settle"?ui.earlier():ui.returnControls(),label=kind==="settle"?"Settle":"Finish the comment return";
    click(find(node,label));await tick();assert.ok(find(node,label).disabled);
    fail=false;const next=detailComments(ctx,{...obj,rev:2},"/detail"),fresh=kind==="settle"?next.earlier():next.returnControls();
    click(find(fresh,label));await tick();assert.equal(calls[1].body.if_rev,2);
  }
});

test("a detached refresh cannot steal the mounted completion repaint",async t=>{
  dom(t);let finish;const ctx=context(()=>new Promise(resolve=>{finish=resolve;}));
  const ui=detailComments(ctx,detail(),"/detail");addDraft(ui);const controls=ui.returnControls();controls.isConnected=true;
  click(find(controls,"Return with 1 comment"));
  const next=detailComments(ctx,detail(2),"/detail"),detached=next.returnControls();detached.isConnected=false;
  finish({});await tick();
  assert.ok(find(controls,"Return the draft"));assert.ok(detached.textContent.includes("1 comment"));
  const host=new Element("div");host.isConnected=true;host.append(controls);
  delete detached.connected;
  sync(controls,detached);assert.ok(find(detached,"Return the draft"));
  type(all(detached,n=>n.tagName==="textarea")[0],"Fresh note");
  assert.equal(find(detached,"Return the draft").disabled,false);
});

test("reconciliation removes vanished comment controls even when preserving a dirty form",t=>{
  dom(t);const old=new Element("aside"),next=new Element("aside");old.dataset.action="1";next.dataset.action="2";
  const controls=detailComments(context(),detail(),"/detail").returnControls();old.append(controls);
  sync(old,next,{keepForm:()=>true});assert.equal(old.children.length,0);
});

test("reconciliation keeps sentence, reply, settle and editor focus",t=>{
  dom(t);const ctx=context(),obj={...detail(),comments:[{id:"c",anchor:anchorAt("spec",detail().comment_fields.spec,{start:0,end:13}),messages:[]}]};
  for(const id of ["sentence:spec:0","reply:c","settle:c"]){
    const host=new Element("div"),old=detailComments(ctx,obj,"/detail").field("spec",""),next=detailComments(ctx,obj,"/detail").field("spec","");host.append(old);
    all(old,n=>n.dataset.commentFocus===id)[0].focus();sync(old,next);
    assert.equal(document.activeElement.dataset.commentFocus,id);assert.ok(next.contains(document.activeElement));
  }
  const host=new Element("div"),ui=detailComments(ctx,obj,"/editor"),old=ui.field("spec","");host.append(old);
  all(old,n=>n.attributes.role==="button")[0].onclick();const area=all(old,n=>n.tagName==="textarea")[0];
  type(area,"Unsaved text");area.setSelectionRange(2,5);area.focus();
  const next=detailComments(ctx,{...obj,rev:2},"/editor").field("spec","");sync(old,next);
  assert.equal(document.activeElement.value,"Unsaved text");assert.equal(document.activeElement.selectionStart,2);assert.equal(document.activeElement.selectionEnd,5);
});

test("title conversations stay outside the heading and fields convert to scalars once",t=>{
  dom(t);const text="😀 Sentence. ".repeat(1000),original=Array.from;let converted=0;
  Array.from=function(value,...args){if(value===text)converted++;return original(value,...args);};
  try{
    const ui=detailComments(context(),{...detail(),comment_fields:{title:text}},"/detail"),field=ui.field("title",text,"h3","","1. ");
    assert.equal(converted,1);all(field,n=>n.attributes.role==="button")[0].onclick();
    assert.equal(all(field,n=>n.tagName==="h3")[0].textContent,"1. "+text);
    assert.equal(all(all(field,n=>n.tagName==="h3")[0],n=>n.tagName==="textarea").length,0);
    assert.equal(all(field,n=>n.tagName==="textarea").length,1);
  }finally{Array.from=original;}
});

test("reconciling a sidebar does not repaint an already installed focused field",t=>{
  dom(t);const ctx=context(),host=new Element("div"),old=detailComments(ctx,detail(),"/detail"),next=detailComments(ctx,detail(),"/detail");
  const before=old.field("spec",""),after=next.field("spec",""),controls=old.returnControls(),freshControls=next.returnControls();host.append(before,controls);
  all(before,n=>n.attributes.role==="button")[0].focus();sync(before,after);const focused=document.activeElement;
  sync(controls,freshControls);assert.equal(document.activeElement,focused);assert.ok(after.contains(focused));
});

test("sentence ranges preserve displayed text and use scalar half-open offsets",()=>{
  const text="😀 First.\n\nSecond sentence! Last 🦊",ranges=sentenceRanges(text);
  assert.equal(ranges.map(r=>anchorAt("spec",text,r).quote).join(""),text);
  assert.deepEqual(ranges[0],{start:0,end:8});
  for(const range of ranges)assert.ok(validAnchor(anchorAt("spec",text,range),{spec:text}));
  assert.equal(validAnchor({target:"spec",quote:"😀",range:{start:0,end:2}},{spec:text}),false);
  for(const range of [{start:-1,end:1},{start:0,end:100},{start:1,end:1},{start:0.5,end:2}])
    assert.equal(validAnchor({target:"spec",quote:"x",range},{spec:text}),false);
});

test("drafts survive refresh within the same visit, path and rights",()=>{
  const signal=new AbortController().signal,state=visitDrafts(signal,"/a","writer");
  state.drafts.push({body:"keep"});bindRevision(state,3);bindRevision(state,4);
  assert.equal(visitDrafts(signal,"/a","writer"),state);assert.equal(state.rev,3);
  assert.equal(visitDrafts(new AbortController().signal,"/a","writer").drafts.length,0);
  assert.equal(visitDrafts(signal,"/a","reader").drafts.length,0);assert.equal(state.active,false);
  assert.equal(visitDrafts(signal,"/b","writer").drafts.length,0);
});

test("return body contains only wire fields and stale anchors require explicit review",()=>{
  const state=visitDrafts(new AbortController().signal,"/a","writer");
  state.rev=7;state.note="  Please fix  ";
  const anchor=anchorAt("plan.1.text","Do it.",{start:0,end:6});
  state.drafts=[{id:"local",anchor,body:"  Clarify  "},{id:"reply",thread_id:"c7",body:"  Still needed  "}];
  assert.deepEqual(returnBody(state),{if_rev:7,note:"Please fix",comments:[{anchor,body:"Clarify"},{thread_id:"c7",body:"Still needed"}]});
  assert.equal(reviewDrafts(state,{rev:8,comment_fields:{"plan.1.text":"New text."},comments:[{id:"c7"}]}),false);
  assert.equal(state.rev,7);assert.equal(state.drafts.length,2);
  assert.equal(reviewDrafts(state,{rev:8,comment_fields:{"plan.1.text":"Do it."},comments:[{id:"c7"}]}),true);
  assert.equal(state.rev,8);
  assert.equal(reviewDrafts(state,{rev:9,comment_fields:{"plan.1.text":"Do it."},comments:[{id:"c7",settled:true}]}),false);
});

test("ambiguous operations retain immutable body and key",()=>{
  const state={operations:new Map()},body={if_rev:2,comments:[{body:"original"}]};
  const first=operation(state,"return",body);body.comments[0].body="changed";
  const replay=operation(state,"return",{if_rev:3,comments:[]});
  assert.equal(first,replay);assert.equal(replay.body.if_rev,2);assert.equal(replay.body.comments[0].body,"original");
  assert.ok(replay.key);assert.notEqual(operation(state,"settle:c1",{if_rev:2}).key,replay.key);
});

// A small DOM surface exercises the production UI handlers without a browser dependency.
class Element {
  constructor(tag){this.tagName=tag;this.children=[];this.dataset={};this.handlers={};this.attributes={};this.classList={toggle(){},add(){}};}
  append(...nodes){for(const n of nodes)if(n!==null&&n!==undefined){this.children.push(n);if(n instanceof Element)n.parent=this;}}
  replaceChildren(...nodes){for(const n of this.children)if(n instanceof Element)n.parent=null;this.children=[];this.append(...nodes);}
  setAttribute(name,value){this.attributes[name]=value;}
  addEventListener(name,fn){this.handlers[name]=fn;}
  get textContent(){return this.children.map(n=>typeof n==="object"?n.textContent:String(n)).join("");}
  get nodeType(){return 1;}
  get isConnected(){return this.connected??this.parent?.isConnected;}
  set isConnected(value){this.connected=value;}
  getAttribute(name){return name.startsWith("data-")?this.dataset[name.slice(5).replace(/-([a-z])/g,(_,c)=>c.toUpperCase())]:this.attributes[name];}
  hasAttribute(name){return this.getAttribute(name)!==undefined;}
  contains(node){return all(this,n=>n===node).length>0;}
  querySelectorAll(selector){return all(this,n=>n!==this&&n.hasAttribute(selector.slice(1,-1)));}
  querySelector(selector){const match=selector.match(/^\[data-comment-focus="(.*)"\]$/);return match?all(this,n=>n.dataset.commentFocus===match[1])[0]:this.querySelectorAll(selector)[0];}
  focus(){document.activeElement=this;}
  setSelectionRange(start,end){this.selectionStart=start;this.selectionEnd=end;}
  remove(){if(this.parent)this.parent.children=this.parent.children.filter(n=>n!==this);this.parent=null;}
  replaceWith(next){const parent=this.parent,index=parent.children.indexOf(this);this.parent=null;parent.children[index]=next;next.parent=parent;}
}
function all(node,predicate){return [node,...node.children.flatMap(n=>n instanceof Element?all(n,predicate):[])].filter(predicate);}
function find(node,text){const b=all(node,n=>n.tagName==="button"&&n.textContent===text)[0];assert.ok(b,"button "+text);return b;}
function click(node){assert.ok(!node.disabled,"control enabled");return node.handlers.click?.();}
function type(node,value){node.value=value;node.oninput();}
const tick=()=>new Promise(resolve=>setImmediate(resolve));
function dom(t){
  const old=globalThis.document,oldNode=globalThis.Node;
  globalThis.document={createElement:tag=>new Element(tag)};globalThis.Node=Element;
  t.after(()=>{if(old===undefined)delete globalThis.document;else globalThis.document=old;
    if(oldNode===undefined)delete globalThis.Node;else globalThis.Node=oldNode;});
}
function context(api=async()=>({})){return {signal:new AbortController().signal,role:"owner",api,refresh:async()=>{}};}
const detail=(rev=1)=>({rev,may_post:true,comments_local:true,comment_blocked:false,comment_fields:{spec:"One sentence. Two sentences."},comments:[]});
function addDraft(ui){const field=ui.field("spec","");all(field,n=>n.attributes.role==="button")[0].onclick();type(all(field,n=>n.tagName==="textarea")[0],"Fix this");click(find(field,"Add the comment"));return field;}

test("real comment UI stages inline comments and replies until explicit return",async t=>{
  dom(t);const calls=[],ctx=context(async(path,opts)=>calls.push({path,...opts}));
  const obj=detail();obj.comments=[{id:"thread",anchor:anchorAt("spec",obj.comment_fields.spec,{start:14,end:28}),original:{quote:"old"},messages:[{kind:"answer",body:"Resolved?",by:"agent",disposition:"done",at:"now"}],settled:false}];
  const ui=detailComments(ctx,obj,"/detail"),field=addDraft(ui),controls=ui.returnControls();
  click(find(field,"Reply"));type(all(field,n=>n.tagName==="textarea")[0],"Not yet");click(find(field,"Add the comment"));
  assert.equal(calls.length,0);assert.ok(field.textContent.includes("Resolved?"));
  click(find(controls,"Return with 2 comments"));await tick();
  assert.equal(calls.length,1);assert.equal(calls[0].path,"/detail/comment-return");assert.ok(calls[0].key);
  assert.deepEqual(calls[0].body,{if_rev:1,note:"",comments:[{anchor:anchorAt("spec",obj.comment_fields.spec,{start:0,end:13}),body:"Fix this"},{thread_id:"thread",body:"Not yet"}]});
});

test("UI refresh preserves stale drafts, explicit review enables return",async t=>{
  dom(t);const calls=[],ctx=context(async(path,opts)=>calls.push(opts));
  addDraft(detailComments(ctx,detail(),"/detail"));
  const next=detailComments(ctx,detail(2),"/detail"),field=next.field("spec",""),controls=next.returnControls();
  assert.ok(field.textContent.includes("Fix this"));assert.ok(find(controls,"Return with 1 comment").disabled);
  click(find(controls,"Review drafts at this revision"));click(find(controls,"Return with 1 comment"));await tick();
  assert.equal(calls[0].body.if_rev,2);
});

test("transport failure replays identical key/body even after a new displayed revision",async t=>{
  dom(t);const calls=[],ctx=context(async(path,opts)=>{calls.push(opts);if(calls.length===1)throw new TypeError("lost response");});
  const ui=detailComments(ctx,detail(),"/detail");addDraft(ui);click(find(ui.returnControls(),"Return with 1 comment"));await tick();
  const next=detailComments(ctx,detail(3),"/detail");next.field("spec","");click(find(next.returnControls(),"Return with 1 comment"));await tick();
  assert.equal(calls.length,2);assert.equal(calls[0].key,calls[1].key);assert.deepEqual(calls[0].body,calls[1].body);assert.equal(calls[1].body.if_rev,1);
});

test("detached answers remain visible and settle is a separate explicit POST",async t=>{
  dom(t);const calls=[],ctx=context(async(path,opts)=>calls.push({path,...opts})),obj=detail(6);
  obj.comments=[{id:"a/b",anchor:null,original:{quote:"Earlier sentence"},settled:false,messages:[{kind:"answer",body:"Changed it",by:"builder",disposition:"done"}]}];
  const ui=detailComments(ctx,obj,"/detail");ui.field("spec","");const earlier=ui.earlier();
  assert.ok(earlier.textContent.includes("Earlier text"));assert.ok(earlier.textContent.includes("Changed it"));assert.equal(calls.length,0);
  click(find(earlier,"Settle"));await tick();assert.equal(calls[0].path,"/detail/comments/a%2Fb/settle");assert.deepEqual(calls[0].body,{if_rev:6});assert.ok(calls[0].key);
});

test("detail renderer uses all Request comment target keys",async t=>{
  dom(t);const obj={...detail(),id:"r",code:"r",title:"Request",state:"shaping",spec:"Spec",shape:{status:"draft",plan:[{title:"Title",text:"Text",criteria:["Criterion"]}]},
    comment_fields:{spec:"Spec","plan.1.title":"Title","plan.1.text":"Text","plan.1.criterion.1":"Criterion"}};
  const root=await drawDetail({...context(async()=>obj),scope:"/projects/p",request:"r",project:"p",link:()=>"/"});
  assert.deepEqual(all(root,n=>n.dataset.key?.startsWith("comment-field:")).map(n=>n.dataset.key),Object.keys(obj.comment_fields).map(k=>"comment-field:"+k));
});

test("Request and Ticket pages have no Open conversation link and title the change log History",async t=>{
  dom(t);const base={...detail(),thread_id:"th",chat:"c1",chat_id:"c1",comment_fields:{}};
  const request={...base,id:"r",code:"r",title:"Request",state:"shaping",spec:"Spec",shape:{status:"draft"}};
  const ticket={...base,id:"t",name:"r#1",title:"Ticket",state:"review",text:"T",criteria:[],runs:[]};
  for(const [obj,extra] of [[request,{}],[ticket,{ticket:"1"}]]){
    const root=await drawDetail({...context(async()=>obj),scope:"/projects/p",request:"r",...extra,project:"p",link:()=>"/"});
    const text=root.textContent;
    assert.ok(!text.includes("Open conversation"));
    assert.ok(!text.includes("Thread activity"));
    assert.ok(all(root,n=>n.textContent==="History").length>0);
  }
});

test("cancelling the last stale editor allows a new comment on the displayed revision",t=>{
  dom(t);const ctx=context(),old=detailComments(ctx,detail(),"/detail"),field=old.field("spec","");
  all(field,n=>n.attributes.role==="button")[0].onclick();
  const next=detailComments(ctx,detail(2),"/detail"),updated=next.field("spec","");
  click(find(updated,"Cancel"));all(updated,n=>n.attributes.role==="button")[1].onkeydown({key:"Enter",preventDefault(){}});
  assert.equal(all(updated,n=>n.tagName==="textarea").length,1);
  assert.equal(visitDrafts(ctx.signal,"/detail",JSON.stringify([ctx.role,true,true])).rev,2);
});

test("detail renderer uses Ticket text, criterion, report and finding keys",async t=>{
  dom(t);const run={id:"build",purpose:"build",report:"Report"},review={id:"review",purpose:"review",candidate:"build",verdict:{criteria:[],findings:[{path:"a.rs",line:1,text:"Finding"}]}};
  const obj={...detail(),id:"t",name:"r#1",title:"Ticket",state:"review",text:"Ticket text",candidate:"build",runs:[run,review],criteria:[{id:"c1",text:"Criterion"}],
    comment_fields:{"ticket.text":"Ticket text","criterion.c1":"Criterion",report:"Report","finding.1":"Finding"}};
  const root=await drawDetail({...context(async()=>obj),scope:"/projects/p",request:"r",ticket:"1",project:"p",link:()=>"/"});
  assert.deepEqual(all(root,n=>n.dataset.key?.startsWith("comment-field:")).map(n=>n.dataset.key).sort(),Object.keys(obj.comment_fields).map(k=>"comment-field:"+k).sort());
});

test("a Run shows its tokens and cost on a Ticket and on a plan Run, and nothing when its agent said none",async t=>{
  dom(t);const spent={used:12345,size:200000,cost:{amount:0.45,currency:"USD"}},tokens={used:100,size:1000};
  const ticket={...detail(),id:"t",name:"r#1",title:"Ticket",state:"building",text:"Ticket text",criteria:[],comment_fields:{},
    runs:[{id:"a",purpose:"build",usage:spent},{id:"b",purpose:"build",usage:tokens},{id:"c",purpose:"build",usage:null},{id:"d",purpose:"build"}]};
  const page=await drawDetail({...context(async()=>ticket),scope:"/projects/p",request:"r",ticket:"1",project:"p",link:()=>"/"});
  const shown=(root,id)=>all(root,n=>n.dataset.key===id)[0].textContent;
  assert.ok(shown(page,"a").includes("Context 12,345 of 200,000 tokens · cost 0.45 USD"));
  assert.ok(shown(page,"b").includes("Context 100 of 1,000 tokens")&&!shown(page,"b").includes("cost"));
  for(const id of ["c","d"])assert.ok(!shown(page,id).includes("Context")&&!shown(page,id).includes("Usage"),id);
  const request={...detail(),id:"r",code:"r",title:"Request",state:"shaping",spec:"Spec",shape:{status:"running"},comment_fields:{spec:"Spec"},
    shape_runs:[{id:"s1",agent:"planner",state:"running",usage:spent},{id:"s2",agent:"planner",state:"done",usage:tokens},{id:"s3",agent:"planner",state:"done"}]};
  const plan=await drawDetail({...context(async()=>request),scope:"/projects/p",request:"r",project:"p",link:()=>"/"});
  assert.ok(shown(plan,"s1").includes("Usage · Context 12,345 of 200,000 tokens · cost 0.45 USD"));
  assert.ok(shown(plan,"s2").includes("Context 100 of 1,000 tokens")&&!shown(plan,"s2").includes("cost"));
  assert.ok(!shown(plan,"s3").includes("Context"));
});

test("rights loss clears drafts and disables handlers from the former writable view",async t=>{
  dom(t);const calls=[],ctx=context(async(path,opts)=>calls.push(opts));
  const old=detailComments(ctx,detail(),"/detail");addDraft(old);const oldControls=old.returnControls();
  const readOnly=detailComments(ctx,{...detail(),may_post:false},"/detail");
  assert.equal(readOnly.returnControls().children.length,0);
  assert.equal(all(readOnly.field("spec",""),n=>n.attributes.role==="button").length,0);
  click(find(oldControls,"Return with 1 comment"));await tick();assert.equal(calls.length,0);
});

test("lost return response remains replayable when the refreshed Request has no return action",async t=>{
  dom(t);const calls=[],ctx=context(async(path,opts)=>{calls.push({path,...opts});if(calls.length===1)throw new TypeError("lost response");});
  const ui=detailComments(ctx,detail(),"/projects/p/requests/r");addDraft(ui);
  click(find(ui.returnControls(),"Return with 1 comment"));await tick();
  const obj={...detail(2),id:"r",code:"r",title:"Request",state:"shaping",comment_can_return:false,comment_pending:true,shape:{status:"running"}};
  ctx.api=async(path,opts)=>{if(!opts.method)return obj;calls.push({path,...opts});};
  const root=await drawDetail({...ctx,scope:"/projects/p",request:"r",project:"p",link:()=>"/"});
  const controls=all(root,n=>n.dataset.key==="comment-return")[0];assert.ok(controls);
  click(find(controls,"Retry return"));await tick();
  assert.equal(calls.length,2);assert.equal(calls[1].key,calls[0].key);assert.deepEqual(calls[1].body,calls[0].body);
  assert.equal(all(controls,n=>n.tagName==="button"&&n.textContent==="Retry return").length,0);
});

test("lost settle response remains replayable after thread is settled and return is unavailable",async t=>{
  dom(t);const calls=[],ctx=context(async(path,opts)=>{calls.push({path,...opts});if(calls.length===1)throw new TypeError("lost response");});
  const obj={...detail(),comments:[{id:"a/b",settled:false,messages:[]}]};
  const ui=detailComments(ctx,obj,"/detail");click(find(ui.earlier(),"Settle"));await tick();
  const next=detailComments(ctx,{...obj,rev:2,comment_can_return:false,comment_pending:true,comments:[{id:"a/b",settled:true,messages:[]}]},"/detail");
  assert.equal(all(next.earlier(),n=>n.tagName==="button"&&n.textContent==="Settle").length,0);
  assert.equal(next.controlsAvailable,true);const controls=next.returnControls();
  click(find(controls,"Retry settle"));await tick();
  assert.equal(calls.length,2);assert.equal(calls[1].path,calls[0].path);assert.equal(calls[1].key,calls[0].key);assert.deepEqual(calls[1].body,calls[0].body);
});

test("blank and Markdown marker fragments are inert while original scalar targets remain intact",t=>{
  dom(t);const text="\n \n#\n---\n>\n- [x]\n1.\n# Heading 😀.\n1. List 🦊.\n- Item.\n",obj=detail();obj.comment_fields.spec=text;
  const ctx=context(),ui=detailComments(ctx,obj,"/detail"),field=ui.field("spec","");
  assert.equal(field.textContent,text);
  const targets=all(field,n=>n.attributes.role==="button");
  assert.deepEqual(targets.map(n=>n.textContent),["# Heading 😀.","1. List 🦊.","- Item."]);
  for(const target of targets){
    target.onclick();
    const draft=all(field,n=>n.tagName==="textarea")[0];type(draft,"Comment");click(find(field,"Add the comment"));
  }
  const state=visitDrafts(ctx.signal,"/detail",JSON.stringify([ctx.role,true,true]));
  assert.equal(state.drafts.length,3);
  for(const draft of state.drafts){
    assert.ok(validAnchor(draft.anchor,{spec:text}));
    assert.equal(draft.anchor.range.start,Array.from(text.slice(0,text.indexOf(draft.anchor.quote))).length);
  }
  for(const range of sentenceRanges(text))assert.ok(validAnchor(anchorAt("spec",text,range),{spec:text}));
  assert.equal(sentenceRanges(text).map(r=>anchorAt("spec",text,r).quote).join(""),text);
});

test("conversation headers identify the viewer and format stored millisecond timestamps",t=>{
  dom(t);const at=1795648842555,obj={...detail(),shape:{status:"questions"},comments:[{id:"old",anchor:null,original:{quote:"Plan text"},messages:[
    {kind:"comment",by:"webcheck",body:"Make it seven.",at},{kind:"answer",by:"planner",disposition:"done",body:"Seven terms.",at:String(at+60000)},
    {kind:"comment",by:"alex",body:"Thanks.",at:"unknown"}]}]};
  const earlier=detailComments({...context(),userName:"webcheck"},obj,"/detail").earlier();
  assert.ok(earlier.textContent.includes("The plan is temporarily hidden while questions are being answered."));
  const times=all(earlier,n=>n.tagName==="time");
  assert.equal(times.length,2);
  const clock=new Intl.DateTimeFormat(undefined,{hour:"numeric",minute:"2-digit"});
  assert.equal(times[0].textContent,clock.format(at));
  assert.equal(times[0].dateTime,new Date(at).toISOString());
  assert.ok(earlier.textContent.includes("You · "+clock.format(at)));
  assert.ok(earlier.textContent.includes("planner · done · "+clock.format(at+60000)));
  assert.ok(earlier.textContent.includes("alex"));
  assert.ok(!earlier.textContent.includes(String(at)));
});

test("manual shaping allows settlement, finishing the return and retrying the remaining comments",async t=>{
  dom(t);const calls=[],ctx=context(async(path,opts)=>calls.push({path,...opts}));
  const obj={...detail(),comment_pending:true,comment_manual_recovery:true,comment_can_settle:true,comment_can_retry:true,
    comments:[{id:"t",anchor:anchorAt("spec","One sentence. Two sentences.",{start:0,end:13}),original:{quote:"One sentence."},messages:[]}]};
  const ui=detailComments(ctx,obj,"/detail"),field=ui.field("spec",""),controls=ui.returnControls();
  assert.equal(find(field,"Settle").disabled,false);
  click(find(controls,"Return remaining comments"));await new Promise(resolve=>setTimeout(resolve,0));
  assert.equal(calls[0].path,"/detail/comment-return");assert.equal(calls[0].body.if_rev,1);
  const next=detailComments(ctx,{...obj,rev:2,comment_can_return:false,comment_can_retire:true},"/detail");
  click(find(next.returnControls(),"Finish the comment return"));await new Promise(resolve=>setTimeout(resolve,0));
  assert.equal(calls[1].path,"/detail/comment-retire");assert.equal(calls[1].body.if_rev,2);
});
