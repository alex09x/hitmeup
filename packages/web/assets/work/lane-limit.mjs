/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */
// A board lane shows its first five cards; a lane with more has a control
// that reveals all of them. «Expanded» is a view choice of the open page, per
// project and lane; every draw reads it, so live repaints keep it.
import {el} from "./ui.mjs";

export const LANE_LIMIT=5;
const expanded=new Set();
const laneKey=(project,grid,state)=>[project,grid,state].join("|");
export function toggleLane(key){
  if(expanded.has(key))expanded.delete(key);else expanded.add(key);
}

// The cards of a lane that are drawn, and its control (null up to the limit).
export function limitLane(project,grid,state,nodes){
  if(nodes.length<=LANE_LIMIT)return {shown:nodes,more:null};
  const key=laneKey(project,grid,state),open=expanded.has(key);
  const more=el("button","btn btn--line lane__more",open?"Show fewer":"Show all "+nodes.length);
  more.type="button";
  more.dataset.key="more:"+state;
  more.dataset.more=key;
  more.setAttribute("aria-expanded",String(open));
  more.setAttribute("aria-label",(open?"Show only the first "+LANE_LIMIT+" cards of ":"Show all "+nodes.length+" cards of ")+state);
  return {shown:open?nodes:nodes.slice(0,LANE_LIMIT),more};
}
