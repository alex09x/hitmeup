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
import {drawDetail} from "../assets/work/detail.mjs";
import {cancelBody} from "../assets/work/cancel.mjs";

// A small DOM surface, as in comments.test.mjs.
class Element {
  constructor(tag){this.tagName=tag;this.children=[];this.dataset={};this.handlers={};this.attributes={};this.classList={toggle(){},add(){}};}
  append(...nodes){for(const n of nodes)if(n!==null&&n!==undefined){this.children.push(n);if(n instanceof Element)n.parent=this;}}
  replaceChildren(...nodes){for(const n of this.children)if(n instanceof Element)n.parent=null;this.children=[];this.append(...nodes);}
  prepend(...nodes){this.children.unshift(...nodes);for(const n of nodes)if(n instanceof Element)n.parent=this;}
  setAttribute(name,value){this.attributes[name]=value;}
  addEventListener(name,fn){this.handlers[name]=fn;}
  get textContent(){return this.children.map(n=>typeof n==="object"?n.textContent:String(n)).join("");}
  get nodeType(){return 1;}
  get isConnected(){return this.connected??this.parent?.isConnected??true;}
  set isConnected(value){this.connected=value;}
  getAttribute(name){return name.startsWith("data-")?this.dataset[name.slice(5).replace(/-([a-z])/g,(_,c)=>c.toUpperCase())]:this.attributes[name];}
  hasAttribute(name){return this.getAttribute(name)!==undefined;}
  contains(node){return all(this,n=>n===node).length>0;}
  querySelectorAll(selector){return all(this,n=>n!==this&&n.hasAttribute(selector.slice(1,-1)));}
  querySelector(selector){return this.querySelectorAll(selector)[0];}
  remove(){if(this.parent)this.parent.children=this.parent.children.filter(n=>n!==this);this.parent=null;}
}
function all(node,predicate){return [node,...node.children.flatMap(n=>n instanceof Element?all(n,predicate):[])].filter(predicate);}
const buttons=(root,text)=>all(root,n=>n.tagName==="button"&&n.textContent===text);
const click=node=>node.handlers.click?.();
const tick=()=>new Promise(resolve=>setImmediate(resolve));
function dom(t){
  const old=globalThis.document,oldNode=globalThis.Node;
  globalThis.document={createElement:tag=>new Element(tag)};globalThis.Node=Element;
  t.after(()=>{if(old===undefined)delete globalThis.document;else globalThis.document=old;
    if(oldNode===undefined)delete globalThis.Node;else globalThis.Node=oldNode;});
}
const request=(over={})=>({rev:1,id:"r",code:"r",title:"Request",state:"building",may_post:true,may_cancel:true,
  comments_local:true,comment_blocked:false,comment_fields:{},comments:[],shape:{},tickets:[],...over});
async function page(obj,calls=[],extra={}){
  const api=async(path,opts)=>{if(opts?.method){calls.push({path,...opts});return {};}return obj;};
  const ctx={signal:new AbortController().signal,role:"owner",api,refresh:async()=>{},
    scope:"/projects/p",request:"r",project:"p",link:()=>"/",...extra};
  const root=await drawDetail(ctx);
  return Object.assign(root,{ctx});
}

test("the button shows where the view allows a cancel and nowhere else",async t=>{
  dom(t);
  for(const state of ["inbox","shaping","building"])
    assert.equal(buttons(await page(request({state})),"Cancel").length,1,state);
  for(const over of [{state:"done"},{state:"cancelled"},{cancel_pending:true},{may_cancel:false},{may_cancel:undefined}])
    assert.equal(buttons(await page(request(over)),"Cancel").length,0,JSON.stringify(over));
});

test("the confirmation states what is cancelled and going back sends nothing",async t=>{
  dom(t);const calls=[],root=await page(request(),calls);
  assert.ok(!root.textContent.includes("cannot be undone"));
  click(buttons(root,"Cancel")[0]);
  const text=all(root,n=>n.dataset.key==="cancel")[0].textContent;
  assert.ok(text.includes("Request and all its Tickets"));
  assert.ok(text.includes("Runs in progress will be stopped"));
  assert.ok(text.includes("This cannot be undone"));
  click(buttons(root,"Back")[0]);
  assert.equal(buttons(root,"Cancel").length,1);assert.equal(buttons(root,"Confirm cancel").length,0);
  assert.equal(calls.length,0);
});

test("confirming sends one move to cancelled with the reason, or without one",async t=>{
  dom(t);
  const calls=[],root=await page(request({rev:7}),calls);
  click(buttons(root,"Cancel")[0]);
  const reason=all(root,n=>n.tagName==="textarea"&&n.attributes["aria-label"]==="Reason for cancelling")[0];
  reason.value="  Не нужно  ";
  click(buttons(root,"Confirm cancel")[0]);await tick();
  assert.equal(calls.length,1);assert.equal(calls[0].path,"/projects/p/requests/r/move");
  assert.deepEqual(calls[0].body,{to:"cancelled",note:"Не нужно",if_rev:7});
  const bare=[],second=await page(request(),bare);
  click(buttons(second,"Cancel")[0]);click(buttons(second,"Confirm cancel")[0]);await tick();
  assert.deepEqual(bare[0].body,{to:"cancelled",if_rev:1});
  assert.deepEqual(cancelBody("   "),{to:"cancelled"});
});

// What a cancel does to an open page: the next read draws it, and the rights
// the page compares (access) lose what the cancel took away, so a kept form
// with a typed reason or note is replaced instead of left on a changed state.
test("a Request page read after a cancel shows cancelled, or the pending cancel",async t=>{
  dom(t);
  const live=await page(request({state:"building"}));
  assert.ok(live.ctx.access.includes("may-cancel"));
  assert.ok(!live.textContent.includes("Cancellation is pending"));
  const gone=await page(request({state:"cancelled",rev:2,may_cancel:false,tickets:[{id:"t",n:1,name:"r#1",title:"T",state:"cancelled"}]}));
  assert.ok(gone.textContent.includes("cancelled")&&!gone.textContent.includes("building"));
  assert.ok(gone.textContent.includes("r#1 · T · cancelled"));
  assert.equal(buttons(gone,"Отменить").length,0);
  assert.ok(!gone.ctx.access.includes("may-cancel"));
  const waiting=await page(request({state:"building",rev:2,cancel_pending:true,may_cancel:false}));
  assert.ok(waiting.textContent.includes("Cancellation is pending."));
  assert.equal(buttons(waiting,"Отменить").length,0);
  assert.ok(!waiting.ctx.access.includes("may-cancel"));
  // Old rights not all kept: the page replaces the kept forms.
  assert.ok(!live.ctx.access.every(k=>waiting.ctx.access.includes(k)));
});

test("a Ticket page read after a cancel shows cancelled and no actions",async t=>{
  dom(t);
  const ticket=(over={})=>({rev:3,id:"t1",code:"r",n:1,name:"r#1",title:"Job",state:"review",may_post:false,
    comments_local:true,comment_blocked:false,comment_fields:{},comments:[],criteria:[],runs:[],log:[],
    actions:{accept:true},...over});
  const before=await page(ticket(),[],{ticket:"1"});
  assert.ok(before.ctx.access.includes("action:accept"));
  const after=await page(ticket({state:"cancelled",rev:4,actions:{}}),[],{ticket:"1"});
  assert.ok(after.textContent.includes("cancelled"));
  assert.ok(!after.ctx.access.includes("action:accept"));
  assert.ok(!before.ctx.access.every(k=>after.ctx.access.includes(k)));
});
