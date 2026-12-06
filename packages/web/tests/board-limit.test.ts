/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */
// A board lane shows its first five cards; a lane with more has a control that
// reveals all of them, per lane, and the choice survives a live update. The
// board is mounted once; the control is clicked and live reads go through
// updateBoard on the same root.
import {test,expect,beforeEach,afterEach} from "bun:test";
import {plugin} from "bun";
import {installDom} from "./fake-dom";
plugin({name:"web-public-modules",setup(build){
  build.onResolve({filter:/route-text\.mjs$/},()=>({path:import.meta.dir+"/../assets/work/route-text.ts"}));
}});
const {drawBoard,updateBoard}=await import("../assets/work/board.mjs");

let dom:ReturnType<typeof installDom>;
beforeEach(()=>{dom=installDom();});
afterEach(()=>dom.restore());

const t=(code:string,n:number,state:string)=>({id:code+n,n,name:code+"#"+n,title:"T"+n,state,wait_reason:null,waits:null,blocked_by:[]});
const request=(code:string,state:string,tickets:any[]=[])=>({code,state,title:"R "+code,tickets});
const dataOf=(requests:any[])=>({requests,planner_places:["dev"],work_group_hints:[]});
function mount(project:string,data:any){
  const life=new AbortController();
  const ctx={project,scope:"/projects/"+project,waits:[],link:()=>"#",signal:life.signal,api:async()=>({}),go:()=>{}};
  const root=drawBoard(ctx,data,["dev"]);
  dom.body.append(root);
  let current=data;
  return {root,update(next:any){
    const old=current;current=next;
    updateBoard(root,drawBoard(ctx,next,["dev"]),old,next,ctx);
  }};
}
const lane=(root:any,grid:number,state:string)=>root.querySelectorAll(".lanes--"+grid+" .lane").find((l:any)=>l.dataset.state===state);
const keys=(l:any)=>l.querySelectorAll(".card").map((c:any)=>c.dataset.key);
const count=(l:any)=>l.querySelector(".lane__head").querySelector(".lane__n").textContent;
const more=(l:any)=>l.querySelector(".lane__more");
// Inbox: seven Requests; building: five; Tickets: seven backlog, five ready.
const crowded=()=>dataOf([
  ...Array.from({length:7},(_,i)=>request("in"+(i+1),"inbox")),
  ...Array.from({length:4},(_,i)=>request("bu"+(i+1),"building")),
  request("tk","building",[
    ...Array.from({length:7},(_,i)=>t("tk",i+1,"backlog")),
    ...Array.from({length:5},(_,i)=>t("tk",i+8,"ready"))]),
]);

test("a lane of five or fewer shows all its cards and no control",()=>{
  const {root}=mount("limit-a",crowded());
  expect(keys(lane(root,4,"building"))).toHaveLength(5);
  expect(more(lane(root,4,"building"))).toBeNull();
  expect(keys(lane(root,5,"ready"))).toHaveLength(5);
  expect(more(lane(root,5,"ready"))).toBeNull();
  expect(more(lane(root,4,"shaping"))).toBeNull();
});

test("a lane of more than five shows the first five in order, the full count and a collapsed control",()=>{
  const {root}=mount("limit-b",crowded());
  const inbox=lane(root,4,"inbox");
  expect(keys(inbox)).toEqual(["in1","in2","in3","in4","in5"].map(c=>"request:"+c));
  expect(count(inbox)).toBe("7");
  const button=more(inbox);
  expect(button.tagName).toBe("BUTTON");
  expect(button.type).toBe("button");
  expect(button.getAttribute("aria-expanded")).toBe("false");
  expect(button.textContent).toBe("Show all 7");
  expect(keys(lane(root,5,"backlog"))).toHaveLength(5);
  expect(count(lane(root,5,"backlog"))).toBe("7");
});

test("clicking a control reveals only its lane; clicking again restores five",()=>{
  const {root}=mount("limit-c",crowded());
  const control=more(lane(root,4,"inbox"));
  control.focus();
  control.click();
  const inbox=lane(root,4,"inbox");
  expect(keys(inbox)).toHaveLength(7);
  expect(count(inbox)).toBe("7");
  expect(more(inbox)).toBe(control);
  expect((document as any).activeElement).toBe(control);
  expect(control.getAttribute("aria-expanded")).toBe("true");
  expect(control.textContent).toBe("Show fewer");
  expect(keys(lane(root,5,"backlog"))).toHaveLength(5);
  expect(more(lane(root,5,"backlog")).getAttribute("aria-expanded")).toBe("false");
  expect(keys(lane(root,4,"building"))).toHaveLength(5);
  control.click();
  expect(keys(lane(root,4,"inbox"))).toHaveLength(5);
  expect(more(lane(root,4,"inbox")).getAttribute("aria-expanded")).toBe("false");
  expect(more(lane(root,4,"inbox")).textContent).toBe("Show all 7");
});

test("lanes expand independently, and another project is not affected",()=>{
  const a=mount("limit-d1",crowded());
  more(lane(a.root,4,"inbox")).click();
  more(lane(a.root,5,"backlog")).click();
  expect(keys(lane(a.root,4,"inbox"))).toHaveLength(7);
  expect(keys(lane(a.root,5,"backlog"))).toHaveLength(7);
  more(lane(a.root,4,"inbox")).click();
  expect(keys(lane(a.root,4,"inbox"))).toHaveLength(5);
  expect(keys(lane(a.root,5,"backlog"))).toHaveLength(7);
  expect(keys(lane(mount("limit-d2",crowded()).root,4,"inbox"))).toHaveLength(5);
});

test("live updates keep the expansion and the control follows the count across five",()=>{
  const {root,update}=mount("limit-e",crowded());
  const control=more(lane(root,4,"inbox"));
  control.click();
  const eight=crowded();
  eight.requests.push(request("in8","inbox"));
  update(eight);
  expect(keys(lane(root,4,"inbox"))).toHaveLength(8);
  expect(count(lane(root,4,"inbox"))).toBe("8");
  expect(more(lane(root,4,"inbox"))).toBe(control);
  expect(keys(lane(root,5,"backlog"))).toHaveLength(5);
  // A card moved to another lane.
  const moved=crowded();
  moved.requests.find(r=>r.code==="in1")!.state="shaping";
  update(moved);
  expect(count(lane(root,4,"inbox"))).toBe("6");
  expect(keys(lane(root,4,"inbox"))).toEqual(["in2","in3","in4","in5","in6","in7"].map(c=>"request:"+c));
  expect(keys(lane(root,4,"shaping"))).toEqual(["request:in1"]);
  expect(more(lane(root,4,"inbox")).getAttribute("aria-expanded")).toBe("true");
  // Cards removed down to five: the control goes; back to six: it returns expanded.
  update(dataOf(crowded().requests.filter(r=>!["in6","in7"].includes(r.code))));
  expect(keys(lane(root,4,"inbox"))).toHaveLength(5);
  expect(more(lane(root,4,"inbox"))).toBeNull();
  update(dataOf(crowded().requests.filter(r=>r.code!=="in7")));
  expect(keys(lane(root,4,"inbox"))).toHaveLength(6);
  expect(more(lane(root,4,"inbox")).getAttribute("aria-expanded")).toBe("true");
});

test("a collapsed lane stays collapsed through live updates",()=>{
  const {root,update}=mount("limit-g",crowded());
  const next=crowded();
  next.requests.splice(0,2);
  update(next);
  const inbox=lane(root,4,"inbox");
  expect(keys(inbox)).toEqual(["in3","in4","in5","in6","in7"].map(c=>"request:"+c));
  expect(more(inbox)).toBeNull();
  update(crowded());
  expect(keys(lane(root,4,"inbox"))).toHaveLength(5);
  expect(more(lane(root,4,"inbox")).getAttribute("aria-expanded")).toBe("false");
  expect(count(lane(root,4,"inbox"))).toBe("7");
});

test("cards keep their links",()=>{
  const card=lane(mount("limit-f",crowded()).root,4,"inbox").querySelector(".card");
  expect(card.tagName).toBe("A");
  expect(card.href).toBe("#");
});
