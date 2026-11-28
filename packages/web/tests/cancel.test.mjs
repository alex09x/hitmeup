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
async function page(obj,calls=[]){
  const api=async(path,opts)=>{if(opts?.method){calls.push({path,...opts});return {};}return obj;};
  const ctx={signal:new AbortController().signal,role:"owner",api,refresh:async()=>{},
    scope:"/projects/p",request:"r",project:"p",link:()=>"/"};
  return drawDetail(ctx);
}

test("the button shows where the view allows a cancel and nowhere else",async t=>{
  dom(t);
  for(const state of ["inbox","shaping","building"])
    assert.equal(buttons(await page(request({state})),"Отменить").length,1,state);
  for(const over of [{state:"done"},{state:"cancelled"},{cancel_pending:true},{may_cancel:false},{may_cancel:undefined}])
    assert.equal(buttons(await page(request(over)),"Отменить").length,0,JSON.stringify(over));
});

test("the confirmation states what is cancelled and going back sends nothing",async t=>{
  dom(t);const calls=[],root=await page(request(),calls);
  assert.ok(!root.textContent.includes("нельзя отменить"));
  click(buttons(root,"Отменить")[0]);
  const text=all(root,n=>n.dataset.key==="cancel")[0].textContent;
  assert.ok(text.includes("Request и все его Tickets"));
  assert.ok(text.includes("Runs будут остановлены"));
  assert.ok(text.includes("Это нельзя отменить"));
  click(buttons(root,"Назад")[0]);
  assert.equal(buttons(root,"Отменить").length,1);assert.equal(buttons(root,"Подтвердить отмену").length,0);
  assert.equal(calls.length,0);
});

test("confirming sends one move to cancelled with the reason, or without one",async t=>{
  dom(t);
  const calls=[],root=await page(request({rev:7}),calls);
  click(buttons(root,"Отменить")[0]);
  const reason=all(root,n=>n.tagName==="textarea"&&n.attributes["aria-label"]==="Причина отмены")[0];
  reason.value="  Не нужно  ";
  click(buttons(root,"Подтвердить отмену")[0]);await tick();
  assert.equal(calls.length,1);assert.equal(calls[0].path,"/projects/p/requests/r/move");
  assert.deepEqual(calls[0].body,{to:"cancelled",note:"Не нужно",if_rev:7});
  const bare=[],second=await page(request(),bare);
  click(buttons(second,"Отменить")[0]);click(buttons(second,"Подтвердить отмену")[0]);await tick();
  assert.deepEqual(bare[0].body,{to:"cancelled",if_rev:1});
  assert.deepEqual(cancelBody("   "),{to:"cancelled"});
});
