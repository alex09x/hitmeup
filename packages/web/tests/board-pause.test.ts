/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */
// A paused project shows a banner on its board with the pause time and actor
// the server reports; Tickets the pause holds back say so as their waiting
// reason, a Run in progress stays as it is, and a resumed board has neither.
import {test,expect,beforeEach,afterEach} from "bun:test";
import {plugin} from "bun";
plugin({name:"web-public-modules",setup(build){
  build.onResolve({filter:/route-text\.mjs$/},()=>({path:import.meta.dir+"/../assets/work/route-text.ts"}));
}});
const {drawBoard}=await import("../assets/work/board.mjs");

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
    const event={type,target:this,preventDefault(){},...extra};
    for(const fn of this.handlers[type]??[])fn(event);
  }
  requestSubmit(){this.dispatch("submit");}
}
const all=(n:any):any[]=>[n,...n.children.filter((v:any)=>v instanceof Element).flatMap(all)];
const saved={document:globalThis.document,Option:(globalThis as any).Option};
let body:any;
beforeEach(()=>{
  body=new Element("body");
  globalThis.document={createElement:(tag:string)=>new Element(tag),body} as any;
  (globalThis as any).Option=class{text:string;value:string;constructor(t:string,v:string){this.text=t;this.value=v;}};
});
afterEach(()=>{globalThis.document=saved.document;(globalThis as any).Option=saved.Option;});

const WHY="The project is paused. New work waits until it is resumed.";
const PAUSED_AT=Date.UTC(2026,11,10,14,30);
const pause={paused_at:PAUSED_AT,paused_by:"p_mina",paused_by_name:"mina",why:WHY};
const ticket=(n:number,state:string,extra:any={})=>({id:"t"+n,n,name:"fern#"+n,title:"Ticket "+n,state,wait_reason:null,waits:null,blocked_by:[],...extra});
const tickets=()=>[
  ticket(1,"ready"),
  ticket(2,"running",{active_run:{id:"r1"}}),
  ticket(3,"ready",{wait_reason:"the agent codex-acp is not connected: no ACP answer"}),
];
function drawn(pause:any){
  const life=new AbortController();
  const ctx={project:"fern",scope:"/projects/fern",waits:[],link:()=>"#",signal:life.signal,api:async()=>({}),go:()=>{}};
  const data={requests:[{code:"fern",state:"building",title:"Fern",tickets:tickets()}],planner_places:["dev"],work_group_hints:[],pause};
  const root=drawBoard(ctx,data,["dev"]);
  body.append(root);
  return root;
}
const card=(root:any,name:string)=>root.querySelectorAll(".card").find((c:any)=>c.dataset.key==="ticket:"+name);
const text=(root:any,name:string)=>card(root,name).querySelector(".state__text").textContent;

test("a paused project shows a banner with the pause time and actor",()=>{
  const root=drawn(pause);
  const banner=root.querySelector(".pause-banner");
  expect(banner).toBeTruthy();
  expect(banner.textContent).toContain("Project paused");
  expect(banner.querySelector(".pause__at").textContent).toBe(new Date(PAUSED_AT).toLocaleString());
  expect(banner.querySelector(".pause__at").dataset.at).toBe(String(PAUSED_AT));
  expect(banner.querySelector(".pause__by").textContent).toBe("mina");
});

test("the banner falls back to the actor id when the server sends no name",()=>{
  const root=drawn({paused_at:PAUSED_AT,paused_by:"p_nell"});
  expect(root.querySelector(".pause__by").textContent).toBe("p_nell");
});

test("Tickets the pause holds back wait for the project pause; a Run in progress stays visible",()=>{
  const root=drawn(pause);
  expect(text(root,"fern#1")).toBe(WHY);
  expect(card(root,"fern#1").querySelector(".state").className).toContain("state--wait");
  // The Run already accepted goes on and is still shown as running.
  expect(text(root,"fern#2")).toBe("Run in progress");
  expect(card(root,"fern#2").className).toContain("card--working");
  // Another reason the Ticket waits stays its own.
  expect(text(root,"fern#3")).toBe("the agent codex-acp is not connected: no ACP answer");
});

test("after resume the banner and the pause waiting reason are gone",()=>{
  const paused=drawn(pause);
  expect(paused.querySelector(".pause-banner")).toBeTruthy();
  expect(text(paused,"fern#1")).toBe(WHY);
  body=new Element("body");
  const resumed=drawn(null);
  expect(resumed.querySelector(".pause-banner")).toBeNull();
  expect(resumed.textContent).not.toContain("Project paused");
  expect(text(resumed,"fern#1")).toBe("Waits for a Runner");
  expect(text(resumed,"fern#2")).toBe("Run in progress");
});
