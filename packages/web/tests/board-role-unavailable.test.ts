/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */
// A role of the team that its machine cannot install stops the work: the board
// says so with the reason, and the line is gone once the role installs again.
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

const TEXT="Work is stopped: the build role is unavailable: waiting for unfinished work under the old template";
const dataOf=(blockers?:any[])=>({requests:[],planner_places:["dev"],work_group_hints:[],blockers});
const notes=(root:any)=>root.querySelectorAll(".blockers .blocker").map((n:any)=>n.textContent);

test("the board shows the blocker text of an unavailable role, and drops it with the report",()=>{
  const life=new AbortController();
  const ctx={project:"role-a",scope:"/projects/role-a",waits:[],link:()=>"#",signal:life.signal,api:async()=>({}),go:()=>{}};
  const first=dataOf([{kind:"role_unavailable",role:"build",repo:"main",why:"x",text:TEXT}]);
  const root=drawBoard(ctx,first,["dev"]);
  dom.body.append(root);
  expect(notes(root)).toEqual([TEXT]);
  const next=dataOf([]);
  updateBoard(root,drawBoard(ctx,next,["dev"]),first,next,ctx);
  expect(notes(root)).toEqual([]);
  // An older server sends no field: nothing is drawn.
  expect(notes(drawBoard(ctx,dataOf(),["dev"]))).toEqual([]);
});
