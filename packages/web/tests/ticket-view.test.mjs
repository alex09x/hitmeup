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
import {decisionPanel} from "../assets/work/decision.mjs";
import {ocrLine} from "../assets/work/detail.mjs";

// A small DOM surface: a node keeps its children, and its text is theirs.
class Node {
  constructor(tag){this.tagName=tag;this.children=[];this.classList={add(){}};}
  append(...nodes){for(const n of nodes)if(n!==null&&n!==undefined)this.children.push(n);}
  get textContent(){return this.children.map(n=>typeof n==="object"?n.textContent:String(n)).join("");}
}

test("review Runs show the ocr record as text",()=>{
  const old=globalThis.document;
  globalThis.document={createElement:tag=>new Node(tag)};
  try{
    assert.equal(ocrLine({purpose:"review",ocr:{ran:true,remarks:0,secs:12.5}}).textContent,"ocr ran · 0 remarks · 12.5 seconds");
    const reason="<img src=x onerror=alert(1)>";
    const failed=ocrLine({purpose:"review",ocr:{ran:false,secs:0,reason}});
    assert.equal(failed.textContent,"ocr did not run · "+reason);
    assert.equal(typeof failed.children[0],"string");
    assert.equal(ocrLine({purpose:"review"}),null);
    assert.equal(ocrLine({purpose:"build",ocr:{ran:true,remarks:1,secs:1}}),null);
  }finally{globalThis.document=old;}
});

// What the panel puts on a Ticket's page: its text and the buttons it adds.
function panel(t,candidate=null){
  const old=globalThis.document;
  globalThis.document={createElement:tag=>new Node(tag)};
  try{
    const buttons=[],box=new Node("div"),side=new Node("aside");
    const add=(label,path,body)=>{buttons.push({label,path,body});box.append(new Node("button"));};
    const act={box,note:new Node("div"),add,withNote:add};
    decisionPanel({},t,candidate,act,side);
    return {buttons,text:side.textContent};
  }finally{globalThis.document=old;}
}

const moves=r=>r.buttons.map(b=>b.body?.to);

test("the review counter reset is offered only when the Ticket permits it",()=>{
  assert.deepEqual(panel({state:"done",actions:{reset_review_rounds:true}}).buttons,
    [{label:"Reset review rounds",path:"/review-rounds/reset",body:{}}]);
  assert.deepEqual(panel({state:"done",actions:{reset_review_rounds:false}}).buttons,[]);
});

test("every state that waits for a person has a button that moves it",()=>{
  const cases=[
    ["a Review that waits for a person",{state:"review",waits:"person",actions:{accept:true,return_local:true,cancel:true,supersede:true}},["accepted","ready","superseded","cancelled"]],
    ["a Ready Ticket whose Runs failed",{state:"ready",waits:"person",actions:{resume:true,cancel:true,supersede:true}},["ready","superseded","cancelled"]],
    ["a Ready Ticket whose candidate may go back to Review",{state:"ready",waits:"person",actions:{resume:true,to_review:true,cancel:true,supersede:true}},["ready","review","superseded","cancelled"]],
    ["a Ready Ticket with the Review move not offered",{state:"ready",actions:{to_review:false,cancel:true}},["cancelled"]],
    ["a Ready Ticket no Runner may take",{state:"ready",waits:"no_runner",actions:{cancel:true,supersede:true}},["superseded","cancelled"]],
    ["a Backlog Ticket whose blocker ended",{state:"backlog",waits:"person",actions:{release:true,cancel:true,supersede:true}},["ready","superseded","cancelled"]],
    ["a paused landing",{state:"queue",queue:"refused_person",actions:{resume_landing:true,cancel:true,supersede:true}},["queue","superseded","cancelled"]],
    ["an unknown landing",{state:"queue",queue:"unknown_person",actions:{resume_landing:true,cancel:true}},["queue","cancelled"]],
  ];
  for(const [name,t,expected] of cases){
    const r=panel(t);
    assert.deepEqual(moves(r),expected,name);
    assert.match(r.text,/Your decision/,name);
  }
});

test("a Ticket sent back for a fix after a base conflict shows its Review note",()=>{
  const note="The base moved and the candidate conflicts with it. Rebase on the current base and resolve the conflict. The fix round limit was reached. Cancel or supersede the Ticket.";
  const t={state:"review",waits:"person",note,fix_round:2,max_fix_rounds:2,rev:9,actions:{cancel:true,supersede:true},
    next_step:"The fix rounds are used up. Accept the candidate, or end the Ticket as Cancelled or Superseded."};
  const r=panel(t,{head_sha:"a".repeat(40),base_sha:"b".repeat(40),facts:{checks:[]}});
  assert.ok(r.text.includes(note));
  assert.match(r.text,/All 2 fix rounds are used/);
  assert.match(r.text,/Which button/);
  assert.deepEqual(moves(r),["superseded","cancelled"]);
});

test("a Ticket with no move for a person shows no decision panel",()=>{
  const r=panel({state:"done",actions:{}});
  assert.deepEqual(r.buttons,[]);
  assert.equal(r.text,"");
});
