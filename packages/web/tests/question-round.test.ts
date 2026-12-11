/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */
// A question round the reviewer went through: the questions left to a person
// are Decision cards with the recommendation and the reviewer's why; the
// answered ones are a read-only list. A round with no reviewer record (person
// mode) is not a reviewed round, so every question stays open as before.
import {test,expect,beforeEach,afterEach} from "bun:test";
import {isReviewed,roundNodes,recommendedChoices} from "../assets/work/question-round.mjs";

class Element {
  tagName:string;children:any[]=[];dataset:any={};className="";name="";value="";type="";
  required=false;disabled=false;onchange:any=null;
  constructor(tag:string){this.tagName=tag;}
  append(...nodes:any[]){for(const n of nodes)if(n!=null)this.children.push(n);}
  get textContent():string{return this.children.map(n=>typeof n==="object"?n.textContent:String(n)).join("");}
  find(test:(n:any)=>boolean):any[]{
    return this.children.filter(n=>typeof n==="object").flatMap(n=>[...(test(n)?[n]:[]),...n.find(test)]);
  }
  cls(name:string){return this.find(n=>n.className.split(" ").includes(name));}
}
const saved=globalThis.document;
beforeEach(()=>{globalThis.document={createElement:(t:string)=>new Element(t)} as any;});
afterEach(()=>{globalThis.document=saved;});

const questions=[
  {text:"Which database?",options:["SQLite","Postgres"],recommended:1},
  {text:"Which port?",options:["8080","9090","Random"],recommended:3},
  {text:"Keep the old route?",options:["Yes","No"],recommended:2},
];
const partial={status:"questions",round:1,questions,open:[2],reviewed:[
  {question:1,answered_by:"reviewer",agent:"rev",option:1,why:"The rules name SQLite.",handover:null},
  {question:2,answered_by:"person",agent:null,option:null,why:"Equal options, a real choice.",handover:null},
  {question:3,answered_by:"reviewer",agent:"rev",option:2,why:"An earlier decision removed it.\nNo callers left.",handover:null},
]};
const wholePerson={...partial,open:[1,2,3],reviewed:questions.map((_,i)=>
  ({question:i+1,answered_by:"person",agent:null,option:null,why:"The reviewer did not finish.",handover:null}))};
const personMode={status:"questions",round:1,questions,open:[],reviewed:[]};

test("a partial round shows only the handed-over questions as cards, with the recommendation and the why",()=>{
  expect(isReviewed(partial)).toBe(true);
  const choices:number[]=[],picks:any={};
  const nodes=roundNodes(partial,choices,picks,true);
  const root=new Element("div");root.append(...nodes);
  const cards=root.cls("card--decision");
  expect(cards.length).toBe(1);
  expect(cards[0].dataset.question).toBe("2");
  expect(cards[0].textContent).toContain("Which port?");
  expect(cards[0].textContent).toContain("Why a person decides: Equal options, a real choice.");
  expect(cards[0].cls("decision-option").length).toBe(3);
  const marked=cards[0].cls("decision-option--recommended");
  expect(marked.length).toBe(1);
  expect(marked[0].dataset.option).toBe("3");
  expect(marked[0].textContent).toContain("Recommended");
  expect(Object.keys(picks)).toEqual(["q1"]);
  expect(picks.q1.every((p:any)=>!p.disabled&&p.required)).toBe(true);
});

test("the answered questions are a read-only list with the answer, who and a one-line why",()=>{
  const choices:number[]=[];
  const root=new Element("div");root.append(...roundNodes(partial,choices,{},true));
  const rows=root.cls("decision-answered-row");
  expect(rows.map(r=>r.dataset.question)).toEqual(["1","3"]);
  expect(rows[0].textContent).toBe("1. Which database? → SQLite · answered by rev · The rules name SQLite.");
  expect(rows[1].textContent).toContain("→ No");
  expect(rows[1].textContent).toContain("An earlier decision removed it. No callers left.");
  expect(rows[1].textContent).not.toContain("\n");
  expect(root.find(n=>n.tagName==="input").length).toBe(3);
  // The reviewer's options ride along with the person's pick.
  expect(choices[0]).toBe(0);
  expect(choices[2]).toBe(1);
  expect(recommendedChoices(partial)).toEqual([0,2,1]);
});

test("a round the reviewer handed back whole shows every question as an open card",()=>{
  const root=new Element("div");root.append(...roundNodes(wholePerson,[],{},true));
  expect(root.cls("card--decision").map(c=>c.dataset.question)).toEqual(["1","2","3"]);
  expect(root.cls("decision-answered").length).toBe(0);
});

test("in person mode there is no reviewed round, so every question is open as before",()=>{
  expect(isReviewed(personMode)).toBe(false);
  expect(isReviewed({status:"questions",round:1,questions})).toBe(false);
});
