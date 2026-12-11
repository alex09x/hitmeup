/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */
// A Request whose plan the reviewer sent to a person is a Decision card on the
// board: its own kind, the question, the options, the recommendation and its
// reason; one click picks an option, a second control returns the draft.
import {test,expect,beforeEach,afterEach} from "bun:test";
import {plugin} from "bun";
plugin({name:"web-public-modules",setup(build){
  build.onResolve({filter:/route-text\.mjs$/},()=>({path:import.meta.dir+"/../assets/work/route-text.ts"}));
}});
const {drawBoard}=await import("../assets/work/board.mjs");

// A small DOM surface: enough for the board and its cards, no browser.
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
  requestSubmit(){}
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

const question={text:"Which database holds the pages?",options:["SQLite file","Postgres server","Plain files"],recommended:2,why:"No storage is named."};
const decided={code:"shop",state:"shaping",title:"Pages",rev:7,tickets:[],card_kind:"decision",plan_question:question};
const ordinary={code:"blog",state:"shaping",title:"Blog",rev:2,tickets:[],card_kind:null,plan_question:null};
const calls:any[]=[];
function drawn(){
  calls.length=0;
  const life=new AbortController();
  const ctx={project:"site",scope:"/projects/site",waits:[],link:()=>"#",signal:life.signal,
    api:async(path:string,o:any)=>{calls.push([path,o]);return {};},go:()=>{}};
  const root=drawBoard(ctx,{requests:[ordinary,decided],planner_places:["dev"],work_group_hints:[]},["dev"]);
  body.append(root);
  return root;
}
const cardOf=(root:any,code:string)=>root.querySelectorAll(".card").find((c:any)=>c.dataset.request===code);

test("a person call is a Decision card with the question, every option, the recommendation and its reason",()=>{
  const card=cardOf(drawn(),"shop");
  expect(card.dataset.kind).toBe("decision");
  expect(card.className).toContain("card--decision");
  const text=card.textContent;
  expect(text).toContain("Decision");
  expect(text).toContain(question.text);
  for(const [i,o] of question.options.entries())expect(text).toContain((i+1)+". "+o);
  const marked=card.querySelectorAll(".decision-option--recommended");
  expect(marked.length).toBe(1);
  expect(marked[0].dataset.option).toBe("2");
  expect(marked[0].textContent).toContain("Recommended");
  expect(text).toContain("No storage is named.");
});

test("an ordinary draft card has another kind marker and no question",()=>{
  const root=drawn();
  const plain=cardOf(root,"blog");
  expect(plain.dataset.kind).toBe("request");
  expect(plain.dataset.kind).not.toBe(cardOf(root,"shop").dataset.kind);
  expect(plain.className).not.toContain("card--decision");
  expect(plain.querySelectorAll(".decision-option").length).toBe(0);
});

test("one click on an option sends the person decision with the Request rev and option number",()=>{
  const card=cardOf(drawn(),"shop");
  const third=card.querySelectorAll(".decision-option")[2];
  third.querySelector("button").handlers.click[0]();
  expect(calls).toEqual([["/projects/site/requests/shop/plan-decision",
    {method:"POST",body:{kind:"pick",option:3,if_rev:7}}]]);
});

test("the second control returns the draft with a note",()=>{
  const card=cardOf(drawn(),"shop");
  const back=card.querySelector(".decision-return");
  back.handlers.click[0]();
  expect(calls.length).toBe(0);
  card.querySelector("textarea").value="  Keep it small.  ";
  back.handlers.click[0]();
  expect(calls).toEqual([["/projects/site/requests/shop/plan-decision",
    {method:"POST",body:{kind:"return",note:"Keep it small.",if_rev:7}}]]);
});
