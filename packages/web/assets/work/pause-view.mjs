/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */
// The project pause as the server reports it ({paused_at, paused_by,
// paused_by_name, why}): the facts line shared by the board banner and the
// project settings, and the reason a card waits while the project is paused.
import {el} from "./ui.mjs";

const FALLBACK_WHY="The project is paused. New work waits until it is resumed.";
const endStates=["done","cancelled","superseded"];

/// When the pause began, in the reader's locale.
export function pausedAtText(pause){
  const date=new Date(pause.paused_at);
  return Number.isFinite(date.getTime())?date.toLocaleString():"an unknown time";
}

/// Who paused the project: the name the server gives, else the id it stored.
export const pausedByText=pause=>pause.paused_by_name||pause.paused_by||"unknown";

/// «Paused <time> by <actor>», as two parts so each can be found on its own.
export function pauseFacts(pause){
  const at=el("span","pause__at",pausedAtText(pause));
  at.dataset.at=String(pause.paused_at);
  const by=el("span","pause__by",pausedByText(pause));
  return el("span","note pause__facts","Paused ",at," by ",by);
}

/// The banner on top of the board; null while the project runs.
export function pauseBanner(pause){
  if(!pause)return null;
  const banner=el("div","pause-banner",el("b","","Project paused"),pauseFacts(pause),
    el("span","note",pause.why||FALLBACK_WHY," Runs already accepted go on."));
  banner.setAttribute("role","status");
  banner.dataset.key="pause";
  return banner;
}

/// The reason a card waits because of the pause, or null. Only work the pause
/// holds back: a Ticket ready, in review or in the Queue, and a Request an
/// agent would shape, none of it in progress and none waiting for another reason.
export function pausedWhy(item,pause,isRequest){
  if(!pause||endStates.includes(item.state))return null;
  if(item.active_run||item.shape_running||item.queue==="checking"||item.queue==="landing")return null;
  if(item.wait_reason||item.waits||item.ask||item.queue_blocker||item.queue_problem||item.delegation)return null;
  const held=isRequest?(item.state==="inbox"||item.state==="shaping")&&item.coordinator!==false
    :["ready","review","queue","accepted"].includes(item.state);
  return held?pause.why||FALLBACK_WHY:null;
}
