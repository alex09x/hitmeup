/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */
// The board shows the CI state of the base branch: green, or red since a
// commit with the link to the failed run.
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

const SHA="0123456789abcdef0123456789abcdef01234567";
const RUN="https://github.com/o/r/actions/runs/42";
const green={repo:"o/r",branch:"main",state:"green",head_sha:SHA,first_red_sha:null,last_green_sha:SHA,run_url:null,request:null};
const red={repo:"o/r",branch:"main",state:"red",head_sha:"fedcba9876543210fedcba9876543210fedcba98",first_red_sha:SHA,last_green_sha:null,run_url:RUN,request:"R1"};
const dataOf=(base_ci?:any[])=>({requests:[],planner_places:["dev"],work_group_hints:[],base_ci});
const lines=(root:any)=>root.querySelectorAll(".ci-base .ci-base__line");
const ctxOf=()=>({project:"ci-a",scope:"/projects/ci-a",waits:[],link:()=>"#",signal:new AbortController().signal,api:async()=>({}),go:()=>{}});

test("green base CI shows a green marker",()=>{
  const root=drawBoard(ctxOf(),dataOf([green]),["dev"]);
  dom.body.append(root);
  const [line]=lines(root);
  expect(line.dataset.state).toBe("green");
  expect(line.textContent).toContain("green");
  expect(root.querySelectorAll(".ci-base a")).toEqual([]);
});

test("red base CI shows the first red commit and the failed run link, then turns green in place",()=>{
  const ctx=ctxOf();
  const first=dataOf([red]);
  const root=drawBoard(ctx,first,["dev"]);
  dom.body.append(root);
  const [line]=lines(root);
  expect(line.dataset.state).toBe("red");
  expect(line.textContent).toContain("since");
  expect(line.querySelector("code").title).toBe(SHA);
  expect(line.querySelector("a").href).toBe(RUN);
  const next=dataOf([green]);
  updateBoard(root,drawBoard(ctx,next,["dev"]),first,next,ctx);
  expect(lines(root).map((n:any)=>n.dataset.state)).toEqual(["green"]);
  // An older server sends no field: nothing is drawn.
  expect(lines(drawBoard(ctx,dataOf(),["dev"]))).toEqual([]);
});
