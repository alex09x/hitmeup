/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */
// The sidebar: one Projects list of links to project boards (pinned first,
// then by name), the current project marked, no Board or Chats items, and the
// Cmd+K chooser opening the board or the settings of the picked project.
import {test,expect,beforeAll,afterAll} from "bun:test";
import {plugin} from "bun";
import {installDom,Element} from "./fake-dom";
plugin({name:"web-public-modules",setup(build){
  build.onResolve({filter:/route-text\.mjs$/},()=>({path:import.meta.dir+"/../assets/work/route-text.ts"}));
}});

const dom=installDom();
const doc=globalThis.document as any;
const nav=new Element("nav"),crumb=new Element("div"),dialog=new Element("dialog");
const store=new Map<string,string>();
(globalThis as any).localStorage={getItem:(k:string)=>store.get(k)??null,setItem:(k:string,v:string)=>void store.set(k,v)};
doc.querySelector=(selector:string)=>selector==="#chooser"?dialog:null;
const shown=new Element("button"),themes=new Element("div");
doc.getElementById=(id:string)=>({navigation:nav,breadcrumb:crumb,projects:shown,theme:themes} as any)[id]??null;
doc.createElementNS=(ns:string,tag:string)=>Object.assign(new Element(tag),{namespaceURI:ns});
// The brand mark is set through innerHTML, which the fake DOM only reads.
Object.defineProperty(Element.prototype,"innerHTML",{get(){return this.childNodes.map((n:any)=>n.outerHTML).join("");},set(_v:string){},configurable:true});
const keydown:((e:any)=>void)[]=[];
doc.addEventListener=(type:string,fn:(e:any)=>void)=>{if(type==="keydown")keydown.push(fn);};
dom.body.dataset.account="me";
dialog.open=false;
dialog.showModal=()=>{dialog.open=true;};
dialog.close=()=>{dialog.open=false;};
const {renderNav,initNav}=await import("../assets/work/nav.mjs");
afterAll(()=>dom.restore());

const projects=[{name:"zeta"},{name:"alpha",display_name:"Alpha Co"},{name:"mid"},{name:"beta"}];
const pin=(...names:string[])=>store.set("hmu.web.me.pins",JSON.stringify(names));
const rail=(place:any,list=projects,navigate=(_:any)=>{})=>{
  renderNav({projects:list,place,navigate,redraw:()=>{}});
  return nav;
};
const rows=()=>nav.querySelectorAll("a.nav__proj");
const hrefs=(list:Element[])=>list.map(a=>a.getAttribute("href"));

test("every project is a link to its board, with no Board or Chats items",()=>{
  pin();
  rail({view:"board",project:"alpha"});
  const rowList=rows();
  expect(rowList.length).toBe(4);
  expect(hrefs(rowList).sort()).toEqual(["/app/p/alpha","/app/p/beta","/app/p/mid","/app/p/zeta"]);
  expect(rowList.find(a=>a.getAttribute("href")==="/app/p/alpha")!.textContent).toBe("ALalphaAlpha Co");
  const text=nav.textContent;
  expect(text).toContain("Projects");
  for(const gone of ["Current project","Pinned","All projects","Chats"])expect(text).not.toContain(gone);
  const board=nav.querySelectorAll("a.nav__b").map(a=>a.textContent);
  expect(board.length).toBe(2);
  expect(board[0].startsWith("For you")).toBe(true);
  expect(board[1]).toBe("Settings");
  expect(nav.querySelectorAll("button").length).toBe(0);
  expect(nav.textContent).toContain("Account");
});

test("pinned projects come first, the rest by name",()=>{
  pin("zeta","mid");
  rail({view:"board",project:"beta"});
  expect(hrefs(rows())).toEqual(["/app/p/mid","/app/p/zeta","/app/p/alpha","/app/p/beta"]);
});

test("only the current project's row is current, on every project screen",()=>{
  pin();
  for(const place of [
    {view:"board",project:"mid"},
    {view:"request",project:"mid",request:"job"},
    {view:"ticket",project:"mid",request:"job",ticket:"2"},
    {view:"settings",project:"mid",tab:"team"},
  ]){
    rail(place);
    const current=rows().filter(a=>a.hasAttribute("aria-current"));
    expect(hrefs(current)).toEqual(["/app/p/mid"]);
  }
  rail({view:"waiting"});
  expect(rows().some(a=>a.hasAttribute("aria-current"))).toBe(false);
});

test("New project ends the list and opens the new-project screen",()=>{
  rail({view:"board",project:"mid"});
  const links=nav.querySelectorAll("a");
  const create=links.find(a=>a.textContent==="New project")!;
  expect(create.getAttribute("href")).toBe("/app/projects/new");
  const after=nav.descendants().indexOf(create);
  expect(nav.descendants().indexOf(rows().at(-1)!)).toBeLessThan(after);
});

test("For you and Settings keep their links",()=>{
  rail({view:"board",project:"mid"});
  const nb=nav.querySelectorAll("a.nav__b");
  expect(hrefs(nb)).toEqual(["/app/waiting","/app/p/mid/settings/team"]);
  expect(nav.querySelector("a.nav__me")!.getAttribute("href")).toBe("/");
});

test("the chooser opens the board, or the settings when settings are open",()=>{
  const opened:any[]=[];
  initNav();
  const choose=(place:any)=>{
    rail(place,projects,loc=>opened.push(loc));
    // Cmd+K handler is on the document; drive it the way the browser does.
    for(const fn of keydown)fn({metaKey:true,key:"k",preventDefault(){}});
    const row=dialog.querySelectorAll("button.prow__main").find(b=>b.textContent.startsWith("BE"))!;
    row.click();
    dialog.open=false;
  };
  choose({view:"ticket",project:"mid",request:"job",ticket:"1"});
  choose({view:"settings",project:"mid",tab:"people"});
  expect(opened).toEqual([{project:"beta"},{view:"settings",project:"beta",tab:"people"}]);
});
