/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */
// A Ticket the machine's routing refused waits on the board with the reason
// (family, limit, not connected, command awaiting approval); it is gone once
// the Ticket is taken again.
import {test,expect,beforeEach,afterEach} from "bun:test";
import {plugin} from "bun";
plugin({name:"web-public-modules",setup(build){
  build.onResolve({filter:/route-text\.mjs$/},()=>({path:import.meta.dir+"/../assets/work/route-text.ts"}));
}});
const {drawBoard,stateText}=await import("../assets/work/board.mjs");

// A small DOM surface: enough for the board's composer, no browser.
class Element {
  tagName:string;children:any[]=[];dataset:any={};attributes:any={};handlers:any={};style:any={};
  className="";value="";disabled=false;parent:any=null;options:any[]=[];
  scrollHeight=0;offsetHeight=0;clientHeight=0;
  constructor(tag:string){this.tagName=tag;}
  append(...nodes:any[]){for(const n of nodes){if(n==null)continue;this.children.push(n);if(n instanceof Element)n.parent=this;}}
  replaceChildren(...nodes:any[]){this.children=[];this.append(...nodes);}
  setAttribute(k:string,v:any){this.attributes[k]=String(v);}
  getAttribute(k:string){return this.attributes[k]??null;}
  hasAttribute(k:string){return k in this.attributes;}
  addEventListener(k:string,fn:any){(this.handlers[k]??=[]).push(fn);}
  get textContent():string{return this.children.map(n=>typeof n==="object"?n.textContent:String(n)).join("");}
  set textContent(v:string){this.replaceChildren(v);}
  get innerHTML(){return "";}
  get isConnected(){return this.parent?this.parent.isConnected:this.tagName==="body";}
  get elements(){return all(this).filter(n=>["textarea","select","button","input"].includes(n.tagName));}
  add(option:any){this.options.push(option);if(this.options.length===1)this.value=option.value;}
  matches(simple:string){
    const [tag,...classes]=simple.split(".");
    const own=this.className.split(" ");
    return (!tag||tag===this.tagName)&&classes.every(c=>own.includes(c));
  }
  querySelectorAll(selector:string){
    const parts=selector.split(" "),last=parts.pop()!;
    return all(this).filter(n=>n!==this&&n.matches(last)&&parts.every(p=>{
      for(let a=n.parent;a;a=a.parent)if(a.matches(p))return true;return false;}));
  }
  querySelector(selector:string){return this.querySelectorAll(selector)[0]??null;}
  dispatch(type:string,extra:any={}){
    let prevented=false;
    const event={type,target:this,preventDefault(){prevented=true;},...extra};
    for(const fn of this.handlers[type]??[])fn(event);
    return prevented;
  }
  requestSubmit(){this.dispatch("submit");}
}
const all=(n:any):any[]=>[n,...n.children.filter((v:any)=>v instanceof Element).flatMap(all)];
const tick=()=>new Promise(resolve=>setTimeout(resolve,0));
const saved={document:globalThis.document,Option:(globalThis as any).Option};
let body:any;
beforeEach(()=>{
  body=new Element("body");
  globalThis.document={createElement:(tag:string)=>new Element(tag),body} as any;
  (globalThis as any).Option=class{text:string;value:string;constructor(t:string,v:string){this.text=t;this.value=v;}};
});
afterEach(()=>{globalThis.document=saved.document;(globalThis as any).Option=saved.Option;});

const REASONS=[
  "no enabled agent of another family than the build's (anthropic) may review it",
  "the openai weekly limit has 4 % left, under the floor of 10 %",
  "every agent that may take this work is over its weekly limit",
  "the agent codex-acp is not connected: no ACP answer",
  "the command of the agent claude awaits approval on the machine",
];
const ticket=(wait_reason:string|null,state="ready")=>({id:"t1",n:1,name:"site#1",title:"Build it",state,wait_reason,waits:null,blocked_by:[]});
function drawn(t:any){
  const life=new AbortController();
  const ctx={project:"site",scope:"/projects/site",waits:[],link:()=>"#",signal:life.signal,api:async()=>({}),go:()=>{}};
  const root=drawBoard(ctx,{requests:[{code:"site",state:"building",title:"Site",tickets:[t]}],planner_places:["dev"],work_group_hints:[]},["dev"]);
  body.append(root);
  return root.querySelectorAll(".card").find((c:any)=>c.dataset.ticket);
}
const text=(card:any)=>card.querySelector(".state__text").textContent;

for(const reason of REASONS){
  test("a refused Ticket waits on the board with: "+reason,()=>{
    expect(stateText(ticket(reason))).toBe(reason);
    const card=drawn(ticket(reason));
    expect(text(card)).toBe(reason);
    expect(card.querySelector(".state").className).toContain("state--wait");
  });
}

test("the reason is gone from the board once the Ticket can run",()=>{
  expect(text(drawn(ticket(REASONS[0])))).toBe(REASONS[0]);
  expect(text(drawn(ticket(null)))).toBe("Waits for a Runner");
  expect(text(drawn(ticket(null,"running")))).toBe("Run in progress");
});
