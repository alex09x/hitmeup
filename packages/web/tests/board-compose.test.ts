/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */
// "Add a Request" on the board: one field of many lines and of any length.
// Enter sends the whole text, Shift+Enter and an IME composition do not;
// a failed send keeps the text and shows the error.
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

function board(api:any){
  const life=new AbortController(),gone:any[]=[];
  const ctx={project:"site",scope:"/projects/site",waits:[],link:()=>"#",signal:life.signal,api,go:(v:any)=>gone.push(v)};
  const root=drawBoard(ctx,{requests:[],planner_places:["dev"],work_group_hints:[]},["dev"]);
  body.append(root);
  return {root,gone,life,field:root.querySelector(".compose textarea"),form:root.querySelector("form")};
}
const key=(field:any,extra:any={})=>field.dispatch("keydown",{key:"Enter",shiftKey:false,isComposing:false,keyCode:13,...extra});

test("a long text of many lines is sent whole with Enter, once",async()=>{
  const calls:any[]=[];let answer:any;
  const {field,gone}=board((path:string,opts:any)=>{calls.push({path,...opts});return new Promise(r=>answer=r);});
  expect(field.tagName).toBe("textarea");
  expect(field.hasAttribute("maxlength")).toBe(false);
  expect(field.maxLength).toBeUndefined();
  expect(field.getAttribute("aria-label")).toBe("New Request");
  const text="Rebuild the checkout page\n\n"+"Every step of it, word by word. ".repeat(600)+"\nThe end.";
  field.value=text;field.scrollHeight=180;field.offsetHeight=38;field.clientHeight=36;
  field.dispatch("input");
  expect(field.style.height).toBe("182px");
  // Shift+Enter is a new line; Enter that ends an IME composition is not a send.
  expect(key(field,{shiftKey:true})).toBe(false);
  expect(key(field,{isComposing:true})).toBe(false);
  expect(key(field,{keyCode:229})).toBe(false);
  expect(calls.length).toBe(0);
  expect(key(field)).toBe(true);
  expect(calls.length).toBe(1);
  expect(calls[0].path).toBe("/projects/site/requests");
  expect(calls[0].method).toBe("POST");
  expect(calls[0].body).toEqual({title:text,chat:"#dev"});
  expect(calls[0].key).toBeTruthy();
  // No second send while the first one is on its way.
  expect(field.disabled).toBe(true);
  key(field);
  expect(calls.length).toBe(1);
  answer({code:"rebuild"});await tick();
  expect(gone).toEqual([{project:"site",request:"rebuild"}]);
});

test("a failed send keeps the text in the field and shows the error",async()=>{
  const calls:any[]=[];
  const {root,field}=board(async(path:string,opts:any)=>{
    calls.push(opts);
    throw Object.assign(new Error("`title` and `text` together are longer than 16000 characters."),{status:400});
  });
  const text="Line one\nLine two";
  field.value=text;key(field);await tick();
  expect(calls.length).toBe(1);
  expect(field.value).toBe(text);
  expect(field.disabled).toBe(false);
  expect(root.querySelector(".error").textContent).toContain("16000 characters");
  // Sent again after a refusal: a new key, the same text.
  key(field);await tick();
  expect(calls.length).toBe(2);
  expect(calls[1].body.title).toBe(text);
  expect(calls[1].key).not.toBe(calls[0].key);
});

test("the form has no group select",()=>{
  const {root}=board(async()=>({}));
  expect(root.querySelector("select")).toBeNull();
});

test("the default group is the first planner group other than all, then any planner group, then the first group",async()=>{
  const sent=async(groups:string[],planners:string[])=>{
    const calls:any[]=[];
    const life=new AbortController();
    const ctx={project:"site",scope:"/projects/site",waits:[],link:()=>"#",signal:life.signal,api:async(p:string,o:any)=>{calls.push(o);return {code:"x"};},go:()=>{}};
    const root=drawBoard(ctx,{requests:[],planner_places:planners,work_group_hints:[]},groups);
    body.append(root);
    const field=root.querySelector(".compose textarea");
    field.value="Do it";key(field);await tick();
    life.abort();
    return calls[0].body;
  };
  expect(await sent(["all","dev","ops"],["all","ops"])).toEqual({title:"Do it",chat:"#ops"});
  expect(await sent(["dev","all"],["all"])).toEqual({title:"Do it",chat:"#all"});
  expect(await sent(["dev","ops"],[])).toEqual({title:"Do it",chat:"#dev"});
  expect(await sent(["all","dev"],[])).toEqual({title:"Do it",chat:"#all"});
});

test("with no groups the submit is disabled and the message does not name a thread",()=>{
  const life=new AbortController();
  const ctx={project:"site",scope:"/projects/site",waits:[],link:()=>"#",signal:life.signal,api:async()=>({}),go:()=>{}};
  const root=drawBoard(ctx,{requests:[],planner_places:[],work_group_hints:[]},[]);
  const submit=root.querySelector(".compose button");
  expect(submit.disabled).toBe(true);
  const text=root.querySelector(".compose").parent.textContent;
  expect(text).toContain("A local group is needed");
  expect(text.toLowerCase()).not.toContain("thread");
});

test("a send left on its way or with an unknown result holds the reload after the board is gone",async()=>{
  const {pending}=await import("../assets/work/draft-store.ts");
  const calls:any[]=[];let fail:any,answer:any;
  const first=board((path:string,opts:any)=>{calls.push(opts);return new Promise((r,j)=>{answer=r;fail=j;});});
  first.field.value="Ship it";key(first.field);
  // Leaving the board neither cuts the send off nor forgets it.
  first.life.abort();body.children=body.children.filter((n:any)=>n!==first.root);first.root.parent=null;
  expect(calls[0].signal).toBeUndefined();
  expect(pending().blockers.join(" ")).toContain("A new Request is being sent in project site");
  fail(new TypeError("offline"));await tick();
  expect(pending().blockers.join(" ")).toContain("Whether the new Request in project site was sent is unknown");
  // Back on the board the same text goes again with the same key.
  const again=board((path:string,opts:any)=>{calls.push(opts);return new Promise(r=>answer=r);});
  expect(again.root.textContent).toContain("unknown");
  again.field.value="Ship it";key(again.field);
  expect(calls[1].key).toBe(calls[0].key);
  answer({code:"ship"});await tick();
  expect(pending().blockers.join(" ")).not.toContain("in project site");
  expect(again.gone).toEqual([{project:"site",request:"ship"}]);
});

test("a Request card counts only live Tickets: cancelled and superseded ones are not work to land", () => {
  const ctx={project:"site",scope:"/projects/site",waits:[],link:()=>"#",signal:new AbortController().signal,api:async()=>({}),go:()=>{}};
  const tickets=["done","done","cancelled","superseded","running"].map((state,i)=>({id:"t"+i,name:"agents#"+(i+1),title:"T"+i,state}));
  const data={requests:[{id:"r1",code:"agents",title:"Agents",state:"building",chat:"#dev",tickets}],planner_places:["dev"],work_group_hints:[]};
  const root:any=drawBoard(ctx,data,["dev"]);
  expect(root.textContent).toContain("2 of 3 Tickets landed");
  const cells=all(root).find((n:any)=>n.className==="cells");
  expect(cells.children.length).toBe(3);
});
