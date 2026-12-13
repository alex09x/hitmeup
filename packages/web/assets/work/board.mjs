/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */
import {el, anchor, hue, errorBox,commitId} from "./ui.mjs";
import {sync} from "./reconcile.mjs";
import {arrive,rememberGrid,updateLanes,queueFlight} from "./motion.mjs";
import {trackFields,showKept} from "./form-drafts.mjs";
import {showHeld,limitWaitText} from "./route-text.mjs";
import {seatReasonText} from "./owner-seat.mjs";
import {waitBadge} from "./ask-panel.mjs";
import {limitLane,toggleLane} from "./lane-limit.mjs";
import {trackedSend,pendingSend,forgetSend,onSends} from "./pending-sends.mjs";
import {groupsSection} from "./groups-board.mjs";
import {ciBaseLines} from "./ci-base.mjs";
import {decisionCard,isDecision} from "./plan-call.mjs";
import {pauseBanner,pausedWhy} from "./pause-view.mjs";

const reqCols = ["inbox","shaping","building","done"];
const ticketCols = ["backlog","ready","running","review","done"];
const endStates = ["done","cancelled","superseded"];
// «Show cancelled»: a view choice of the open page, per project; every
// draw reads it, so the board's live repaints keep it.
const showCancelled=new Map();
// The latest data a drawn board stands for: the toggle's handler reads it, so
// a toggle mounted before a stream update redraws with the current snapshot.
const snapshots=new WeakMap();
export function setShowCancelled(project,on){showCancelled.set(project,on===true);}
const NEED_GROUP="A local group is needed to send a Request.";
// The group a new Request goes to: the first group with a planner other than
// «all», then any group with a planner, then the first group.
export function defaultGroup(groups,planners){
  return groups.find(name=>name!=="all"&&planners.includes(name))||groups.find(name=>planners.includes(name))||groups[0]||"";
}
const cap = s => s.charAt(0).toUpperCase() + s.slice(1);

function lanes(states, cards, empty, project, kind) {
  const grid = el("div","lanes lanes--" + states.length);
  for (const state of states) {
    const items = cards.filter(x => x.column === state);
    const head = el("div","lane__head",cap(state),el("span","lane__n",String(items.length)));
    const lane = el("section","lane",head);
    lane.dataset.state=state;
    const {shown,more} = limitLane(project,kind,state,items.map(x => x.node));
    if (!items.length) lane.append(el("div","lane__none",empty));
    else lane.append(...shown);
    if (more) lane.append(more);
    grid.append(lane);
  }
  return rememberGrid(grid);
}

export function stateText(t) {
  if(endStates.includes(t.state))return cap(t.state);
  if (t.delegation && ["admitted","building","returned","checking","review","blocked"].includes(t.delegation.state))
    return "Linked work needs the machine owner’s consent";
  if (t.queue_blocker) return seatReasonText(t.queue_blocker);
  if (t.queue_problem) return t.queue_problem;
  // An open ask: who it waits for and what state that Request is in.
  const asked = waitBadge(t.ask);
  if (asked) return asked;
  if (t.wait_reason) return t.wait_reason;
  if (t.waits === "person") return t.next_step || "Waits for a person";
  if (t.waits === "lead") return t.next_step || "Waits for the lead";
  if (t.delegation && !["refused","cancelled"].includes(t.delegation.state))
    return [t.delegation.state,t.delegation.peer].filter(Boolean).join(" · ");
  // Only a Ticket that has not ended holds it back, and a Run in progress
  // shows as such: its blockers are behind it.
  const open = (t.blocked_by || []).some(b => !endStates.includes(typeof b === "string" ? "" : b?.state));
  if (t.state !== "running" && (open || t.blocked_by_hidden)) return "Waits for another Ticket";
  return ({ready:"Waits for a Runner",running:"Run in progress",review:"In review",done:"Landed"})[t.state] || cap(t.state);
}

function card(item, req, ctx, pause) {
  const isRequest = !req;
  // A plan the reviewer sent to a person is a Decision card of its own kind.
  if (isRequest && item.state==="shaping" && isDecision(item)) return decisionCard(item,ctx);
  const code = req?.code || item.code;
  const id = isRequest ? code : item.name;
  const ended=endStates.includes(item.state);
  const wait = !ended && ctx.waits.find(w => w.name === id);
  // A card whose work goes on now (an agent plans or builds it, or the
  // Queue checks or lands it) pulses; which agent and model is in the item.
  const working = !ended && !!(item.active_run || item.shape_running || item.queue==="checking" || item.queue==="landing");
  const quiet = item.state==="done" || item.state==="cancelled" || item.state==="superseded";
  const css = ["card",hue(code),isRequest?"card--req":"",wait?"card--you":"",quiet?"card--done":"",
    item.state==="cancelled"||item.state==="superseded"?"card--gone":"",working?"card--working":""].join(" ");
  const href = ctx.link({project:ctx.project,request:code,ticket:item.n});
  const node = anchor("",href,css);
  node.dataset.request = code;
  node.dataset.key=(isRequest?"request:":"ticket:")+id;
  node.dataset.kind=isRequest?"request":"ticket";
  if(!isRequest)node.dataset.ticket=item.id;
  node.append(el("span","card__tag",id),el("span","card__title",item.title));
  // A cancelled or superseded Ticket is not work to land: it counts neither
  // as landed nor in the total, and gets no cell.
  const live = (item.tickets || []).filter(t => t.state!=="cancelled" && t.state!=="superseded");
  const total = live.length;
  const landed = live.filter(t => t.state==="done").length;
  if (isRequest && total) {
    const cells=el("span","cells");
    cells.setAttribute("aria-hidden","true");
    for(const ticket of live){
      const segment=el("i",ticket.state==="done"?"on":"");
      segment.dataset.key=ticket.name;cells.append(segment);
    }
    node.append(cells);
    if (!quiet) node.append(el("small","note",landed + " of " + total + " Tickets landed"));
  }
  const manual=isRequest&&!item.delegated&&item.coordinator===false&&
    (item.state==="inbox"||(item.state==="shaping"&&!item.spec_rev));
  const message = manual?"No agent plans here. You write the specification and Tickets.":wait?.why || pausedWhy(item,pause,isRequest) || (isRequest ? cap(item.state) : stateText(item));
  const style = wait ? "you" : ({running:"run",review:"review",done:"done"})[item.state] || "wait";
  // In the Done lane "Done" says nothing new; a cancelled card still says so.
  if (item.state!=="done") node.append(el("span","state state--"+style,el("span","state__dot"),el("span","state__text",message)));
  // Only a weekly limit holds it back: it stays in its column and says on whom.
  if (item.limit_wait && !ended) node.append(el("small","note limit-wait",limitWaitText(item.limit_wait)));
  if (item.plan_review_route?.same_family_review)
    node.append(el("small","note",item.plan_review_route.summary));
  // The card says only whether the work goes on (it pulses) or waits; the
  // agent, the model and every command are in the Ticket and the Request.
  return {column:endStates.includes(item.state)?"done":item.state,node};
}

// The draft grows with what is written, up to a part of the window (CSS
// max-height); past that it scrolls inside. The height is set inline.
export function grow(input){
  input.style.height="auto";
  const frame=input.offsetHeight-input.clientHeight;
  input.style.height=(input.scrollHeight+frame)+"px";
}

function composer(ctx, groups, planners, hints) {
  const form = el("form","compose");
  // A Request of any length: the server takes its title from the first line.
  const input = el("textarea","field field--grow");
  input.rows = 1;
  input.required = true;
  input.setAttribute("aria-label","New Request");
  input.placeholder = "Write what you need, in your own words.";
  input.addEventListener("input",()=>grow(input));
  // Enter sends, Shift+Enter is a new line; Enter that ends an IME
  // composition only ends it.
  input.addEventListener("keydown",e=>{
    if(e.key!=="Enter"||e.shiftKey||e.altKey||e.ctrlKey||e.metaKey)return;
    if(e.isComposing||e.keyCode===229)return;
    e.preventDefault();
    if(form.dataset.sending!=="true")form.requestSubmit();
  });
  // Chosen when the form is drawn; a refresh of the board moves it.
  const group=defaultGroup(groups,planners);
  const submit = el("button","btn btn--primary","Add a Request");
  submit.type = "submit";
  const note = el("div","note");
  if (!groups.length) {
    submit.disabled = true;
    note.textContent = NEED_GROUP;
  }
  form.dataset.group=group?"#"+group:"";
  form.append(input,submit);
  // The send of a new Request outlives the board: leaving does not cut it
  // off, and while it runs or its result is unknown it holds the reload
  // until it is settled (see pending-sends).
  const sendId=JSON.stringify(["request",ctx.project,ctx.user]);
  const reasons={busy:"A new Request is being sent in project "+ctx.project+". Wait until it ends.",
    unknown:"Whether the new Request in project "+ctx.project+" was sent is unknown. Open the project's board and press «Add a Request» again."};
  function paintSend(){
    if(ctx.signal.aborted)return;
    const busy=pendingSend(sendId)?.busy===true;
    if(busy)form.dataset.sending="true";else delete form.dataset.sending;
    input.disabled=busy;submit.disabled=busy||!form.dataset.group;
  }
  // A board read draws a fresh composer to compare with: only a form with a
  // send of its own to show follows the sends.
  let following=false;
  const follow=()=>{if(!following){following=true;onSends(paintSend,ctx.signal);}};
  if(pendingSend(sendId))follow();
  paintSend();
  if(pendingSend(sendId)?.unknown)note.replaceChildren(reasons.unknown);
  form.addEventListener("submit",async e => {
    e.preventDefault();
    const title = input.value.trim(), chat = form.dataset.group||"";
    if (!title || !chat || submit.disabled || pendingSend(sendId)?.busy) return;
    follow();
    try {
      const r = await trackedSend(sendId,ctx.project,{title,chat},reasons,
        key=>ctx.api(ctx.scope+"/requests",{method:"POST",key,body:{title,chat}}));
      if (!ctx.signal.aborted && form.isConnected) ctx.go({project:ctx.project,request:r.code});
    } catch (e) {
      if (ctx.signal.aborted) return;
      // The error stays visible even if a refresh took the last group away.
      note.replaceChildren(errorBox(e));
      if(!form.dataset.group)note.append(el("p","",NEED_GROUP));
    }
  });
  // Another text is another Request: the unknown send is given up.
  input.addEventListener("input",()=>forgetSend(sendId,data=>data.title===input.value.trim()));
  const kept=trackFields({key:sendId,label:"New Request in "+ctx.project,
    fields:{title:input},signal:ctx.signal,
    onRestore:()=>{
      (globalThis.requestAnimationFrame||setTimeout)(()=>{if(input.isConnected)grow(input);});
    }});
  if(kept)showKept(kept);
  const wrapper=el("div","stack",form,note);
  if(groups.every(name=>name==="all")){
    const withPlanner=hints.filter(name=>planners.includes(name));
    const names=(withPlanner.length?withPlanner:hints).map(name=>"#"+name).join(", ");
    wrapper.append(el("p","note","Ask a project admin for a seat in a work group"+(names?", such as "+names: "")+"."));
  }
  return wrapper;
}

export function drawBoard(ctx, data, groups) {
  const waits=anchor("Waits for you ",ctx.link({view:"waiting"}),"btn btn--you");
  waits.title="Decisions in "+ctx.project;
  waits.append(el("span","count",ctx.waitsKnown===false?"…":String(ctx.waits.length)));
  // Providers a machine of the project holds back at its threshold; the notes
  // leave at the reset time and are kept in place by updateBoard.
  const held=el("div","stack held");held.dataset.key="held";
  showHeld(held,data.held,"note held-note");
  // The limits of every agent are drawn in the global agents list, not here.
  if(data.held?.length)held.append(el("p","note held-link",anchor("Limits of every agent: the agents list",ctx.link({view:"settings",tab:"agents"}),"")));
  // Work that stands because a role of the team is unavailable, with the reason.
  const blockers=el("div","stack blockers");blockers.dataset.key="blockers";
  for(const b of data.blockers||[])blockers.append(el("p","note blocker",b.text));
  const activity=el("div","stack lane-activity");activity.dataset.key="lane-activity";
  if(data.lane_activity){
    const a=data.lane_activity;
    const counts=(v)=>v.idle_passes+" idle passes, "+v.runs_taken+" Runs taken";
    activity.append(el("p","note","Past hour: "+counts(a)));
    for(const lane of a.lanes||[]){
      const label=lane.worker+" · "+lane.repo+" · "+lane.role+" lane "+(lane.lane+1);
      activity.append(el("p","note",label+" · "+counts(lane)+(lane.why?" · "+lane.why:"")));
    }
  }
  // The project pause: a banner with its time and actor while it lasts.
  const paused=el("div","stack pause-host");paused.dataset.key="pause-host";
  paused.append(...[pauseBanner(data.pause)].filter(Boolean));
  const ci=ciBaseLines(data,ctx);
  const shownCancelled=showCancelled.get(ctx.project)===true;
  const toggle=el("label","check cancelled-toggle");
  const box=el("input","");
  box.type="checkbox";box.checked=shownCancelled;
  box.setAttribute("aria-label","Show cancelled");
  toggle.append(box," Show cancelled");
  const section = el("section","board-view",el("div","spread",el("div","stack",el("div","h3",ctx.project),el("h1","h1","Work board")),waits),paused,ci,held,blockers,activity,composer(ctx,groups,data.planner_places,data.work_group_hints),toggle);
  box.addEventListener("change",()=>{
    setShowCancelled(ctx.project,box.checked);
    const now=snapshots.get(section);
    updateBoard(section,drawBoard(now.ctx,now.data,now.groups),now.data,now.data,now.ctx);
  });
  // One listener on the root serves every lane control, also those a later
  // read mounts; it redraws from the latest snapshot.
  section.addEventListener("click",e=>{
    const key=e.target?.dataset?.more;
    const now=snapshots.get(section);
    if(!key||!now)return;
    toggleLane(key);
    updateBoard(section,drawBoard(now.ctx,now.data,now.groups),now.data,now.data,now.ctx);
  });
  snapshots.set(section,{ctx,data,groups});
  // Cancelled Requests and Tickets are off the lanes unless the toggle is on.
  // The Tickets are taken from every Request: a cancelled Request keeps its
  // done and superseded Tickets on the Ticket board.
  const requests = shownCancelled?data.requests:data.requests.filter(r=>r.state!=="cancelled");
  const tickets = data.requests.flatMap(r => r.tickets.filter(t=>shownCancelled||t.state!=="cancelled").map(t => [t,r]));
  const reqGrid = lanes(reqCols,requests.map(r => card(r,null,ctx,data.pause)),"No Requests",ctx.project,"requests");
  const tGrid = lanes(ticketCols,tickets.map(([t,r]) => card(t,r,ctx,data.pause)),"No Tickets",ctx.project,"tickets");
  function highlight(code) {
    for (const c of tGrid.querySelectorAll(".card"))
      c.classList.toggle("card--rel",c.dataset.request===code);
  }
  for (const [event,clear] of [["focusin",false],["focusout",true],["pointerover",false],["pointerleave",true]]) {
    reqGrid.addEventListener(event,e => highlight(clear?null:e.target.closest(".card")?.dataset.request));
  }
  const queue = el("div","queue",el("span","queue__label","Queue"));
  const pending = tickets.filter(([t]) => ["queue","accepted"].includes(t.state));
  if (!pending.length) queue.append("No Tickets are waiting to land.");
  for (const [t,r] of pending){
    const description=t.queue==="landing"?"landing on "+(t.queue_branch||"the base branch"):String(t.queue||t.state).replaceAll("_"," ");
    const tag=anchor(t.name+" · "+description,ctx.link({project:ctx.project,request:r.code,ticket:t.n}),"tag "+hue(r.code));
    tag.dataset.key="ticket:"+t.name;tag.dataset.ticket=t.id;queue.append(tag);
  }
  section.append(groupsSection(ctx,data),el("h2","h2","Requests"),reqGrid,el("h2","h2","Tickets"),queue,tGrid);
  return section;
}

// Keep the editable composer, both lane grids and cards mounted across reads.
export function updateBoard(root,fresh,oldData,data,ctx){
  if(snapshots.has(fresh))snapshots.set(root,snapshots.get(fresh));
  const oldBoxes=new Map([...root.querySelectorAll(".card")].map(c=>[c,c.getBoundingClientRect()]));
  const ticketBoxes=new Map([...root.querySelectorAll("[data-ticket]")].map(c=>[c,c.getBoundingClientRect()]));
  const draft=root.querySelector(".compose textarea");
  const draftHeight=draft.style.height;
  const oldForm=root.querySelector("form");
  const newForm=fresh.querySelector("form");
  const wrapper=oldForm.parentElement;
  const sending=oldForm.dataset.sending==="true";
  const shown=wrapper.querySelector(".error");
  const note=shown?.parentElement,savedError=shown?.cloneNode(true);
  sync(wrapper,newForm.parentElement);
  // The fresh composer has no inline height: keep the one the draft grew to.
  if(draftHeight&&draft.isConnected)draft.style.height=draftHeight;
  // A shown send error stays, also when the last group is gone.
  if(savedError&&note.isConnected){
    const template=note.cloneNode(false);
    template.append(savedError);
    if(!newForm.dataset.group)template.append(el("p","",NEED_GROUP));
    sync(note,template);
  }
  // The group follows the fresh board data.
  oldForm.dataset.group=newForm.dataset.group;
  if(sending){
    oldForm.dataset.sending="true";
    for(const field of oldForm.elements)field.disabled=true;
  }
  sync(root.querySelector(".btn--you"),fresh.querySelector(".btn--you"));
  // The held notes appear and go in place; the draft above is not touched.
  const heldHost=root.querySelector(".held"),heldFresh=fresh.querySelector(".held");
  if(heldHost&&heldFresh)sync(heldHost,heldFresh);
  const pauseHost=root.querySelector(".pause-host"),pauseFresh=fresh.querySelector(".pause-host");
  if(pauseHost&&pauseFresh)sync(pauseHost,pauseFresh);
  const blockHost=root.querySelector(".blockers"),blockFresh=fresh.querySelector(".blockers");
  sync(root.querySelector(".lane-activity"),fresh.querySelector(".lane-activity"));
  if(blockHost&&blockFresh)sync(blockHost,blockFresh);
  const ciHost=root.querySelector(".ci-base"),ciFresh=fresh.querySelector(".ci-base");
  if(ciHost&&ciFresh)sync(ciHost,ciFresh);
  // The groups repaint in place: their handlers stay on the mounted section.
  const groupsHost=root.querySelector(".groups"),groupsFresh=fresh.querySelector(".groups");
  if(groupsHost&&groupsFresh)sync(groupsHost,groupsFresh);
  const strip=root.querySelector(".queue"),template=fresh.querySelector(".queue");
  const models=new Map([...fresh.querySelectorAll("[data-ticket]")].map(node=>[node.dataset.ticket,node]));
  const crossings=new Map();
  for(const node of root.querySelectorAll("[data-ticket]")){
    const model=models.get(node.dataset.ticket);
    if(!model||node.matches(".card")===model.matches(".card"))continue;
    const toCard=model.matches(".card");
    crossings.set(node,ticketBoxes.get(node));
    const dest=toCard?root.querySelector(".lanes--5 .lane[data-state='"+CSS.escape(model.closest(".lane").dataset.state)+"']"):strip;
    dest.moveBefore?dest.moveBefore(node,null):dest.append(node);
    sync(node,model.cloneNode(true));
  }
  const grids=fresh.querySelectorAll(".lanes");
  const animations=[];
  root.querySelectorAll(".lanes").forEach((g,i)=>updateLanes(g,grids[i],oldBoxes,crossings,animations));
  const oldHrefs=new Set([...strip.querySelectorAll("a")].map(a=>a.href));
  const receipts=[...strip.querySelectorAll(".queue-landed")];
  // Receipts survive later invalidations until their four seconds are up.
  const visible=new Set(data.requests.flatMap(r=>r.tickets.map(t=>t.id)));
  for(const receipt of receipts)if(visible.has(receipt.dataset.receipt))template.append(receipt.cloneNode(true));
  sync(strip,template);
  for(const a of strip.querySelectorAll("a"))if(!oldHrefs.has(a.href)&&!crossings.has(a))arrive(a);
  const previous=new Map(oldData.requests.flatMap(r=>r.tickets.map(t=>[t.id,t.state])));
  for(const r of data.requests)for(const t of r.tickets){
    if(!t.landing||!previous.has(t.id)||previous.get(t.id)==="done")continue;
    const link=anchor(t.name+" · landed on "+t.landing.branch+" · ",ctx.link({project:ctx.project,request:r.code,ticket:t.n}),"queue-landed");
    link.dataset.receipt=t.id;
    link.append(commitId(t.landing.head));strip.append(link);arrive(link);
    setTimeout(()=>{
      if(!link.isConnected)return;
      if(matchMedia("(prefers-reduced-motion: reduce)").matches)link.remove();
      else link.animate([{opacity:1},{opacity:0}],200).onfinish=()=>link.remove();
    },4000);
  }
  for(const start of animations)start();
  for(const [node,box] of crossings)if(node.isConnected)queueFlight(node,box);
}
