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
import {drawDetail} from "../assets/work/detail.mjs";
import {activityBody} from "../assets/work/activity-view.mjs";
import {PLAN_OPS,planLine} from "../assets/work/plan-journal.mjs";

// The plan approval entries of the journal: who decided and why.
class Element {
  constructor(tag){this.tagName=tag;this.children=[];this.dataset={};this.style={};this.handlers={};this.attributes={};this.classList={toggle(){},add(){}};}
  append(...nodes){for(const n of nodes)if(n!==null&&n!==undefined){this.children.push(n);if(n instanceof Element)n.parent=this;}}
  replaceChildren(...nodes){this.children=[];this.append(...nodes);}
  prepend(...nodes){this.children.unshift(...nodes);}
  setAttribute(name,value){this.attributes[name]=value;}
  removeAttribute(name){delete this.attributes[name];}
  addEventListener(name,fn){this.handlers[name]=fn;}
  get textContent(){return this.children.map(n=>typeof n==="object"?n.textContent:String(n)).join("");}
  get nodeType(){return 1;}
  get isConnected(){return true;}
  getAttribute(name){return this.attributes[name];}
  hasAttribute(name){return this.attributes[name]!==undefined;}
  querySelectorAll(){return [];}
  querySelector(){return undefined;}
}
function dom(t){
  const old=globalThis.document,oldNode=globalThis.Node;
  globalThis.document={createElement:tag=>new Element(tag)};globalThis.Node=Element;
  t.after(()=>{if(old===undefined)delete globalThis.document;else globalThis.document=old;
    if(oldNode===undefined)delete globalThis.Node;else globalThis.Node=oldNode;});
}
const entry=(op,by,note,from="shaping",to="building")=>({rev:3,op,by,from,to,note,at:"2026-12-06T10:00:00Z"});
const request=log=>({rev:1,id:"r",code:"r",title:"Request",state:"building",comments:[],comment_fields:{},shape:{},tickets:[],log});
async function page(log){
  const ctx={signal:new AbortController().signal,role:"owner",api:async()=>request(log),refresh:async()=>{},
    scope:"/projects/p",request:"r",project:"p",link:()=>"/"};
  return drawDetail(ctx);
}

test("the detail view names the approving reviewer and its reason, and the person and the option",async t=>{
  dom(t);
  const text=(await page([
    entry("plan_approved","reviewer-a","Approved by reviewer-a (codex): Every item is covered."),
    entry("plan_decided","Mira","Mira decided the question \"Which store?\" (asked by reviewer-a). Chosen option 2: Postgres. The plan is approved."),
  ])).textContent;
  assert.ok(text.includes("Plan approved by the reviewer, by reviewer-a"));
  assert.ok(text.includes("Every item is covered."));
  assert.ok(text.includes("Plan decided by a person, by Mira"));
  assert.ok(text.includes("Chosen option 2: Postgres"));
});

test("the activity view shows a plan approval line with the actor",t=>{
  dom(t);
  const body=activityBody({id:"r1",created_at:"2026-12-06T10:00:00Z",activity:{entries:[]},
    plan_entries:[entry("plan_approved","reviewer-a","Approved by reviewer-a (codex): Covered.")]},false);
  assert.ok(body.textContent.includes("Plan approved by the reviewer, by reviewer-a: Approved by reviewer-a (codex): Covered."));
  assert.equal(planLine({op:"comment",by:"x"}),null);
});

test("the lead's journal entries of a plan have labels",()=>{
  for(const op of ["plan_review_lead","plan_lead_approved","plan_lead_edited","plan_lead_person_call"])
    assert.equal(typeof PLAN_OPS[op],"string",op);
  assert.equal(planLine({op:"plan_lead_approved",by:"lead-a",note:"Covered."}),"Plan approved by the lead, by lead-a: Covered.");
  assert.equal(planLine({op:"plan_lead_edited",by:"lead-a",note:""}),"Lead edited and accepted the plan, by lead-a");
  assert.equal(planLine({op:"plan_lead_person_call",by:"lead-a",note:"Which store?"}),"Lead asks a person to decide, by lead-a: Which store?");
  assert.equal(planLine({op:"plan_review_lead",by:"reviewer-a"}),"Plan sent to the lead, by reviewer-a");
});
