/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */
import {el,anchor} from "./ui.mjs";
import {itemLocation,link} from "./data.mjs";
const stack=document.querySelector("#notices"),pill=document.querySelector("#live");
const seen=new Set();
export function clearNotices(){stack.replaceChildren();seen.clear();}
export function liveStatus(board,offline){
  const busy=board?.requests.some(r=>r.shape_running||r.tickets.some(t=>t.active_run||t.queue==="checking"||t.queue==="landing"));
  let label="Live";
  if(offline)label="Disconnected";else if(busy)label="Agents work";else if(board)label="No active Runs";
  if(pill.textContent!==label)pill.replaceChildren(el("i",""),label);
  pill.classList.toggle("live--on",Boolean(busy&&!offline));
}
export function counts(store,place,unread){
  const total=store?.total;
  const suffix=total===null||total===undefined?"…":String(total);
  const badge=document.querySelector("[data-work-count]");
  if(badge&&badge.textContent!==suffix)badge.textContent=suffix;
  badge?.parentElement.setAttribute("aria-label","For you · "+(total===null||total===undefined?"checking decisions":total+" decisions"));
  const n=unread?String(unread.count)+(unread.more?"+":""):"…";
  const chats=document.querySelector("[data-chat-count]");
  if(chats){chats.hidden=unread?.count===0;chats.textContent=n;chats.parentElement.setAttribute("aria-label","Chats · "+n+" unread");}
  const name=place.ticket?place.request+"#"+place.ticket:place.request||place.agent||({waiting:"For you",board:"Board",chat:"Chats",settings:"Settings"})[place.view]||"Workspace";
  const signals=[total>0?String(total):"",unread?.count?n+" unread":""].filter(Boolean).join(" · ");
  const title=(signals?"("+signals+") ":"")+name+" · "+(place.project?place.project+" · ":"")+"hitmeup";
  if(document.title!==title)document.title=title;
}
export function notice(project,item,store){
  if(!item.name||!["request","ticket"].includes(item.kind))return;
  const stamp=[project,item.kind,item.name,item.state,item.rev].join("/");
  if(seen.has(stamp))return;
  seen.add(stamp);if(seen.size>100)seen.delete(seen.values().next().value);
  const wait=store.values.get(project)?.find(r=>r.name===item.name);
  const text=wait?.why||({accepted:"Accepted",running:"Run in progress",shaping:"Shaping",done:"Done",queue:"In the Queue"})[item.state]||item.state||"Updated";
  const toast=el("div","toast",anchor(item.name,link(itemLocation(project,item)),"toast__link")," · "+text);
  toast.dataset.item=project+"/"+item.kind+"/"+item.name;
  for(const previous of [...stack.children])if(previous.dataset.item===toast.dataset.item)previous.remove();
  if(stack.children.length>=3)stack.firstElementChild.remove();
  stack.append(toast);
  setTimeout(()=>{
    if(!toast.isConnected)return;
    if(matchMedia("(prefers-reduced-motion: reduce)").matches)toast.remove();
    else toast.animate([{opacity:1},{opacity:0}],200).onfinish=()=>toast.remove();
  },5000);
}
