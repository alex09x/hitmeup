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
const {drawBoard,setShowCancelled}=await import("../assets/work/board.mjs");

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

const t=(code:string,n:number,state:string)=>({id:code+n,n,name:code+"#"+n,title:"T"+n,state,wait_reason:null,waits:null,blocked_by:[]});
const data={requests:[
  {code:"site",state:"building",title:"Live",tickets:[t("site",1,"ready"),t("site",2,"cancelled")]},
  {code:"gone",state:"cancelled",title:"Dropped",tickets:[t("gone",1,"cancelled"),t("gone",2,"done"),t("gone",3,"superseded")]},
],planner_places:["dev"],work_group_hints:[]};
function draw(project:string){
  const life=new AbortController();
  const ctx={project,scope:"/projects/"+project,waits:[],link:()=>"#",signal:life.signal,api:async()=>({}),go:()=>{}};
  const root=drawBoard(ctx,data,["dev"]);
  body.append(root);
  return root;
}
const lane=(root:any,grid:number,state:string)=>root.querySelectorAll(".lanes--"+grid+" .lane").find((l:any)=>l.dataset.state===state);
const keys=(l:any)=>l.querySelectorAll(".card").map((c:any)=>c.dataset.key);
const count=(l:any)=>l.querySelector(".lane__head").querySelector(".lane__n").textContent;

test("off: a cancelled Request and its cancelled Tickets are in no lane, counts follow",()=>{
  setShowCancelled("off",false);
  const root=draw("off");
  expect(root.querySelector(".cancelled-toggle input").checked).toBe(false);
  const all=root.querySelectorAll(".card").map((c:any)=>c.dataset.key);
  expect(all).not.toContain("request:gone");
  expect(all).not.toContain("ticket:site#2");
  expect(all).not.toContain("ticket:gone#1");
  expect(keys(lane(root,4,"done"))).toEqual([]);
  expect(count(lane(root,4,"done"))).toBe("0");
  expect(count(lane(root,4,"building"))).toBe("1");
});

test("off: done and superseded Tickets of a cancelled Request stay",()=>{
  setShowCancelled("keep",false);
  const root=draw("keep");
  expect(keys(lane(root,5,"done")).sort()).toEqual(["ticket:gone#2","ticket:gone#3"]);
  expect(count(lane(root,5,"done"))).toBe("2");
});

test("on: they show in the Done lane dimmed, and the choice survives a redraw",()=>{
  setShowCancelled("on",true);
  for(let i=0;i<2;i++){
    const root=draw("on");
    expect(root.querySelector(".cancelled-toggle input").checked).toBe(true);
    const done=lane(root,4,"done");
    expect(keys(done)).toEqual(["request:gone"]);
    expect(done.querySelector(".card").className).toContain("card--gone");
    expect(keys(lane(root,5,"done"))).toContain("ticket:gone#1");
    expect(keys(lane(root,5,"done"))).toContain("ticket:site#2");
    expect(count(lane(root,5,"done"))).toBe("4");
  }
});

// The same board before and after a cancel arrives on the stream: the next
// read draws no card of the Request or its Tickets; a cancel that stays
// pending leaves them where they are.
test("a cancel read from the stream takes the Request and its Tickets off the board",()=>{
  setShowCancelled("live",false);
  const mk=(state:string,ticket:string)=>({requests:[
    {code:"site",state,title:"Live",tickets:[t("site",1,ticket),t("site",2,ticket==="cancelled"?"cancelled":"backlog")]}],
    planner_places:["dev"],work_group_hints:[]});
  const drawn=(d:any)=>{
    const life=new AbortController();
    const ctx={project:"live",scope:"/projects/live",waits:[],link:()=>"#",signal:life.signal,api:async()=>({}),go:()=>{}};
    const root=drawBoard(ctx,d,["dev"]);body.append(root);
    return root.querySelectorAll(".card").map((c:any)=>c.dataset.key).sort();
  };
  expect(drawn(mk("building","ready"))).toEqual(["request:site","ticket:site#1","ticket:site#2"]);
  expect(drawn(mk("cancelled","cancelled"))).toEqual([]);
  // Pending: the Request keeps its state and its Tickets.
  expect(drawn({...mk("building","review"),requests:[{...mk("building","review").requests[0],cancel_pending:true}]}))
    .toEqual(["request:site","ticket:site#1","ticket:site#2"]);
});
