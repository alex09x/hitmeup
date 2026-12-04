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
import {seatNotice} from "../assets/work/owner-seat.mjs";
import {whatHappened} from "../assets/work/decision.mjs";
import {stateText} from "../assets/work/board.mjs";

// A small DOM surface: nodes keep children, handlers and text.
class Node {
  constructor(tag){this.tagName=tag;this.children=[];this.handlers={};this.attrs={};}
  append(...nodes){for(const n of nodes)if(n!==null&&n!==undefined)this.children.push(n);}
  replaceChildren(...nodes){this.children=[];this.append(...nodes);}
  setAttribute(k,v){this.attrs[k]=v;}
  addEventListener(name,fn){this.handlers[name]=fn;}
  get textContent(){return this.children.map(n=>typeof n==="object"?n.textContent:String(n)).join(" ");}
  buttons(){return this.children.flatMap(n=>typeof n==="object"?[...(n.tagName==="button"?[n]:[]),...n.buttons()]:[]);}
}
const reason={agent_id:"a",agent_name:"lander",owner_id:"o",owner_name:"dave",group_id:"g",group_name:"ops",
  role:"none",needed_role:"member",fix:"give_seat",command:"hmu group give-seat ops lander"};

function render(r,api){
  const old=globalThis.document;
  globalThis.document={createElement:tag=>new Node(tag)};
  try{
    const calls=[];let refreshed=0;
    const ctx={scope:"/projects/site",signal:{aborted:false},refresh:async()=>{refreshed++;},
      api:async(path,opts)=>{calls.push([path,opts]);return api?api(path,opts):{};}};
    const box=seatNotice(ctx,r);
    return {box,calls,refreshed:()=>refreshed};
  }finally{globalThis.document=old;}
}
const tick=()=>new Promise(r=>setTimeout(r,0));

test("a blocked seat shows the reason and a Give seat button when the viewer may fix it",()=>{
  const {box}=render({...reason,can_give:true});
  assert.match(box.textContent,/Owner dave has no seat in group ops/);
  assert.match(box.textContent,/hmu group give-seat ops lander/);
  assert.deepEqual(box.buttons().map(b=>b.children[0]),["Give seat"]);
});

test("no button when the viewer may not fix it, or the fix is another one",()=>{
  for(const r of [{...reason,can_give:false},{...reason},{...reason,can_give:true,fix:"raise_role",role:"reader"}])
    assert.equal(render(r).box.buttons().length,0);
  assert.match(render({...reason,fix:"raise_role",role:"reader"}).box.textContent,/only a reader seat/);
});

test("clicking Give seat calls the route and refreshes",async()=>{
  const r=render({...reason,can_give:true});
  r.box.buttons()[0].handlers.click();
  await tick();
  assert.equal(r.calls.length,1);
  assert.equal(r.calls[0][0],"/projects/site/groups/ops/owner-seat");
  assert.equal(r.calls[0][1].method,"POST");
  assert.deepEqual(r.calls[0][1].body,{agent:"lander"});
  assert.equal(r.refreshed(),1);
});

test("the server's refusal is shown next to the button",async()=>{
  const text="dave has only a reader seat in group ops. Run: hmu group add ops dave";
  const r=render({...reason,can_give:true},async()=>{throw new Error(text);});
  const btn=r.box.buttons()[0];
  const old=globalThis.document;globalThis.document={createElement:tag=>new Node(tag)};
  try{btn.handlers.click();await tick();}finally{globalThis.document=old;}
  assert.match(r.box.textContent,/only a reader seat in group ops/);
  assert.equal(r.refreshed(),0);
  assert.notEqual(btn.disabled,true);
});

test("the Ticket text and the board line carry the reason",()=>{
  const t={state:"accepted",queue:"no_group_device",queue_blocker:reason};
  assert.match(whatHappened(t,null).join(" "),/Owner dave has no seat in group ops/);
  assert.match(stateText(t),/Owner dave has no seat in group ops/);
});

// ---- The Team page and the Ticket card, rendered whole.
const {drawDetail}=await import("../assets/work/detail.mjs");
const {team}=await import("../assets/work/team.mjs");

class Element {
  constructor(tag){this.tagName=tag;this.children=[];this.dataset={};this.handlers={};this.attributes={};this.classList={toggle(){},add(){}};}
  append(...nodes){for(const n of nodes)if(n!==null&&n!==undefined){this.children.push(n);if(n instanceof Element)n.parent=this;}}
  replaceChildren(...nodes){this.children=[];this.append(...nodes);}
  prepend(...nodes){this.children.unshift(...nodes);}
  add(){}
  setAttribute(name,value){this.attributes[name]=value;}
  addEventListener(name,fn){this.handlers[name]=fn;}
  get textContent(){return this.children.map(n=>typeof n==="object"?n.textContent:String(n)).join(" ");}
  set textContent(v){this.children=[v];}
  get nodeType(){return 1;}
  get isConnected(){return true;}
  getAttribute(name){return this.attributes[name];}
  hasAttribute(name){return name in this.attributes;}
  querySelectorAll(){return [];}
}
function all(node,predicate){return [node,...node.children.flatMap(n=>n instanceof Element?all(n,predicate):[])].filter(predicate);}
const giveButtons=root=>all(root,n=>n.tagName==="button"&&n.textContent==="Give seat");
function dom(t){
  const old=globalThis.document,oldNode=globalThis.Node,oldOption=globalThis.Option;
  globalThis.document={createElement:tag=>new Element(tag)};globalThis.Node=Element;
  globalThis.Option=class{constructor(text,value){this.text=text;this.value=value;}};
  t.after(()=>{globalThis.document=old;globalThis.Node=oldNode;globalThis.Option=oldOption;});
}
function context(read,calls,refreshed,fail){
  return {signal:new AbortController().signal,role:"owner",scope:"/projects/p",project:"p",request:"r",ticket:"1",
    link:()=>"/",refresh:async()=>{refreshed.n++;},
    api:async(path,opts)=>{
      if(opts?.method){calls.push({path,...opts});if(fail)throw new Error(fail);return {};}
      return read(path);
    }};
}
const seatFor=can=>({...reason,can_give:can});
const ticketView=blocker=>({rev:3,id:"t",code:"r",name:"r-1",title:"Ticket",state:"accepted",queue:"no_group_device",
  actions:{},comments:[],comments_local:true,comment_blocked:false,comment_fields:{},runs:[],log:[],criteria:[],
  queue_blocker:blocker});

test("the Team page shows the reason next to the blocked seat, with the button only when the viewer may fix it",async t=>{
  dom(t);
  const page=async can=>team({api:async()=>({places:[],seats:[{role:"builder",key:"b",agent:"lander",state:"Worker connected",
    method:"Runner",family:"anthropic",owner_seat:[seatFor(can)]}]}),scope:"/projects/p",project:"p",link:()=>"#",
    refresh:async()=>{},signal:new AbortController().signal});
  const may=await page(true);
  assert.match(may.textContent,/Owner dave has no seat in group ops/);
  assert.match(may.textContent,/hmu group give-seat ops lander/);
  assert.equal(giveButtons(may).length,1);
  const not=await page(false);
  assert.match(not.textContent,/Owner dave has no seat in group ops/);
  assert.equal(giveButtons(not).length,0);
});

test("the Ticket card shows the reason, and the button calls the route and refreshes",async t=>{
  dom(t);
  const calls=[],refreshed={n:0};
  const root=await drawDetail(context(async()=>ticketView(seatFor(true)),calls,refreshed));
  assert.match(root.textContent,/Why the Queue waits/);
  assert.match(root.textContent,/Owner dave has no seat in group ops/);
  const [give]=giveButtons(root);
  assert.ok(give);
  give.handlers.click();await tick();
  assert.equal(calls.length,1);
  assert.equal(calls[0].path,"/projects/p/groups/ops/owner-seat");
  assert.equal(calls[0].method,"POST");
  assert.deepEqual(calls[0].body,{agent:"lander"});
  assert.equal(refreshed.n,1);
  const none=await drawDetail(context(async()=>ticketView(seatFor(false)),[],{n:0}));
  assert.match(none.textContent,/Owner dave has no seat in group ops/);
  assert.equal(giveButtons(none).length,0);
});

test("on the Ticket card a refusal is shown next to the button and nothing refreshes",async t=>{
  dom(t);
  const text="dave has only a reader seat in group ops. Run: hmu group add ops dave",refreshed={n:0};
  const root=await drawDetail(context(async()=>ticketView(seatFor(true)),[],refreshed,text));
  const [give]=giveButtons(root);
  give.handlers.click();await tick();
  assert.match(root.textContent,/only a reader seat in group ops/);
  assert.equal(refreshed.n,0);
});
