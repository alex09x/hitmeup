/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */
import {drawBoard,updateBoard} from "../assets/work/board.mjs";
import {drawWaiting} from "../assets/work/waiting.mjs";
import {swatches} from "../assets/work/appearance.mjs";
import {renderNav} from "../assets/work/nav.mjs";
import {link} from "../assets/work/data.mjs";
import {queueFlight} from "../assets/work/motion.mjs";

const check=(value,message)=>{if(!value)throw Error(message);};
const tick=()=>new Promise(resolve=>setTimeout(resolve,0));
export async function verify(){
  const life=new AbortController();
  let fail;
  const ctx={project:"site",scope:"/projects/site",waits:[],link,signal:life.signal,
    api:()=>new Promise((_,reject)=>fail=reject),go:()=>{throw Error("unexpected navigation");}};
  const empty={requests:[],planner_places:[],work_group_hints:[]};
  const root=drawBoard(ctx,empty,["all"]);document.body.append(root);
  const input=root.querySelector(".compose textarea"),form=root.querySelector("form"),select=root.querySelector("select");
  check(input&&!input.hasAttribute("maxlength"),"composer is a textarea without a length limit");
  input.value="Keep draft\n"+"line\n".repeat(6);input.dispatchEvent(new Event("input"));
  const grown=input.style.height;
  check(parseFloat(grown)>40,"draft grows with its lines: "+grown);
  form.requestSubmit();
  const fresh={...empty,planner_places:["dev"]};
  updateBoard(root,drawBoard(ctx,fresh,["dev"]),empty,fresh,ctx);
  check(input.isConnected&&input.value.startsWith("Keep draft\n")&&input.disabled,"pending draft and controls");
  check(input.style.height===grown,"refresh keeps the draft height");
  check(select.options.length===1&&select.options[0].value==="#dev","pending options refresh");
  fail(Error("Submission failed"));await tick();
  check(!input.disabled&&!select.disabled,"failed submission enables current controls");
  check(root.textContent.includes("Submission failed"),"submission error visible");
  updateBoard(root,drawBoard(ctx,fresh,["dev"]),fresh,fresh,ctx);
  check(root.textContent.includes("Submission failed"),"refresh preserves error");
  updateBoard(root,drawBoard(ctx,empty,[]),fresh,empty,ctx);
  // The last group is gone: the send error stays and the missing group is named.
  check(root.textContent.includes("Submission failed")&&root.textContent.includes("A local group is needed"),"error and missing group both shown");
  check(input.value.startsWith("Keep draft\n"),"draft kept without groups");
  check(form.querySelector("button").disabled,"empty composer disabled");
  root.remove();

  const planned=drawBoard(ctx,empty,["all"]);document.body.append(planned);
  updateBoard(planned,drawBoard(ctx,fresh,["all","dev"]),empty,fresh,ctx);
  check(planned.querySelector("select").value==="#dev","new preferred planner option");planned.remove();

  history.replaceState({selection:"site/job#1"},"");
  let notify,reads=0;
  const store={projects:[{name:"site"},{name:"lab"}],values:new Map(),errors:new Map(),listen:fn=>notify=fn};
  const waiting=drawWaiting({...ctx,api:async()=>{reads++;return {candidate:"run",runs:[{id:"run",facts:{checks:[{exit:0,skipped:true},{exit:0}]}}]};}},store);
  document.body.append(waiting);
  store.values.set("site",[{kind:"ticket",name:"job#1",title:"Selected Ticket",why:"Review"}]);notify("site");await tick();
  check(waiting.querySelector("aside a")?.getAttribute("href")==="/app/p/site/r/job/t/1","restored selection opens preview");
  check(waiting.textContent.includes("1 of 2 checks passed"),"skipped checks excluded");
  const row=waiting.querySelector(".yrow");row.focus();row.click();
  store.values.set("lab",[{kind:"request",name:"other",title:"Other",why:"Shape"}]);notify("lab");
  check(document.activeElement.dataset.key==="site/job#1"&&reads===1,"unrelated update preserves focus and preview");
  waiting.remove();

  const nav=document.createElement("nav");nav.id="navigation";
  nav.innerHTML='<a aria-label="For you · 7 decisions"><span data-work-count>7</span></a>';
  const crumb=document.createElement("div");crumb.id="breadcrumb";document.body.append(nav,crumb);
  renderNav({projects:[{id:"site",name:"site"}],place:{view:"settings",tab:"security"}});
  check(nav.querySelector("[data-work-count]").textContent==="7","nav rerender preserves count");
  check(nav.querySelector("[data-work-count]").parentElement.getAttribute("aria-label").includes("7 decisions"),"count accessible name");
  check(!nav.querySelector("[aria-current]"),"security does not claim Team is current");

  const menu=document.createElement("details");menu.innerHTML="<summary>Appearance</summary>";menu.append(swatches());document.body.append(menu);
  menu.open=true;const swatch=menu.querySelector("[data-theme-value=mist]");swatch.focus();swatch.click();
  check(!menu.open&&document.activeElement===menu.firstElementChild&&document.body.dataset.scheme==="mist","Appearance returns focus");

  const node=document.createElement("a");node.className="card";node.style.cssText="display:block;width:100px;height:50px";document.body.append(node);
  const from=node.getBoundingClientRect();queueFlight(node,{...from.toJSON(),x:from.x+200});
  const first=node.getAnimations()[0];check(first,"queue flight starts");
  const visual=node.getBoundingClientRect();queueFlight(node,visual);
  check(first.playState==="idle"&&node.getAnimations().length===1,"interrupted queue flight replaces animation");
  const completion=node.getAnimations()[0];completion.finish();await completion.finished;
  check(!node.classList.contains("queue-flight"),"queue flight cleanup");
  life.abort();
}
