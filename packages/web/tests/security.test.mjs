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
import {security} from "../assets/work/security.mjs";
import {createPasskey} from "../assets/work/webauthn.mjs";

class Element {
  constructor(tag){this.tag=tag;this.children=[];this.events={};this.value="";}
  append(...children){this.children.push(...children);}
  replaceChildren(...children){this.children=children;}
  setAttribute(){}
  addEventListener(name,fn){this.events[name]=fn;}
  querySelectorAll(tag){return this.children.flatMap(c=>c instanceof Element?[...(c.tag===tag?[c]:[]),...c.querySelectorAll(tag)]:[]);}
  get textContent(){return this.children.map(c=>c instanceof Element?c.textContent:c).join("");}
  set textContent(value){this.children=[value];}
  click(){if(!this.disabled)return this.events.click?.();}
}
const find=(root,label)=>root.querySelectorAll("button").find(b=>b.textContent===label);
const tick=()=>new Promise(resolve=>setImmediate(resolve));
function globals(t,values){
  for(const [key,value] of Object.entries(values)){
    const before=Object.getOwnPropertyDescriptor(globalThis,key);
    Object.defineProperty(globalThis,key,{configurable:true,writable:true,value});
    t.after(()=>{if(before)Object.defineProperty(globalThis,key,before);else delete globalThis[key];});
  }
}

test("rotation survives navigation and atomic refresh, warns before replacement, and clears with session",async t=>{
  globals(t,{confirm:()=>true,document:{createElement:tag=>new Element(tag)}});
  const session=new AbortController();let visit=new AbortController(),resolveRotation,postedSignal;
  const api=async(path,options)=>{
    if(path==="/me/passkeys")return {items:[{id:"one",name:"Phone"}],unused_recovery_codes:1};
    if(path==="/me/recovery-codes"){
      postedSignal=options.signal;
      return new Promise(resolve=>{resolveRotation=resolve;});
    }
    return {};
  };
  const ctx=()=>({api,signal:visit.signal,sessionSignal:session.signal,readSignal:visit.signal,refresh:async()=>{root=await security(ctx());}});
  let root=await security(ctx());
  const rotating=find(root,"Make new recovery codes").click();
  assert.equal(postedSignal,session.signal);
  visit.abort();visit=new AbortController();root=await security(ctx());
  assert.equal(find(root,"Make new recovery codes").disabled,true);
  resolveRotation({recovery_codes:["private-one"]});await rotating;
  assert.match(root.textContent,/private-one/);
  await find(root,"Remove").click();
  assert.match(root.textContent,/private-one/);
  let warning;
  globalThis.confirm=message=>{warning=message;return false;};
  await find(root,"Make new recovery codes").click();
  assert.match(warning,/newly issued codes displayed/);
  session.abort();visit.abort();
  const next=new AbortController();root=await security({...ctx(),signal:next.signal,sessionSignal:next.signal,readSignal:next.signal});
  assert.doesNotMatch(root.textContent,/private-one/);
  next.abort();
});

test("leaving Security cancels its native registration prompt",async t=>{
  let promptSignal;
  globals(t,{document:{createElement:tag=>new Element(tag)},navigator:{credentials:{create:({signal})=>{
    promptSignal=signal;
    return new Promise((_,reject)=>signal.addEventListener("abort",()=>reject(signal.reason),{once:true}));
  }}}});
  const visit=new AbortController(),session=new AbortController();
  const root=await security({signal:visit.signal,sessionSignal:session.signal,readSignal:visit.signal,api:async path=>
    path==="/me/passkeys"?{items:[],unused_recovery_codes:0}:{options:{publicKey:{challenge:"AA",user:{id:"AA"}}}}});
  const adding=find(root,"Add a passkey").click();await tick();
  assert.equal(promptSignal,visit.signal);visit.abort();await adding;session.abort();
});

test("the WebAuthn helper passes an optional cancellation signal",async t=>{
  const signal=new AbortController().signal;
  globals(t,{navigator:{credentials:{create:async options=>{
    assert.equal(options.signal,signal);throw new Error("prompt reached");
  }}}});
  await assert.rejects(createPasskey({publicKey:{challenge:"AA",user:{id:"AA"}}},signal),/prompt reached/);
});
