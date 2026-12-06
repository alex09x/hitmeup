/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */
import {position,sync} from "./reconcile.mjs";
const reduced=()=>matchMedia("(prefers-reduced-motion: reduce)").matches;
const ease="cubic-bezier(.2,.8,.2,1)";
const flights=new WeakMap();
const layouts=new WeakMap(),models=new WeakMap();
export function rememberGrid(grid){
  layouts.set(grid,grid.innerHTML);
  for(const c of grid.querySelectorAll(".card"))models.set(c,c.outerHTML);
  return grid;
}
function animate(node,frames,duration,easing="ease-out"){
  return node.animate(frames,{duration,easing});
}
export function arrive(node){
  if(!reduced())animate(node,[{opacity:0,transform:"translateY(6px)"},{opacity:1,transform:"none"}],280);
}

function removeCard(card,rect){
  // A grant may have ended. Only a blank silhouette survives the removal.
  card.remove();
  if(reduced()||!rect.width)return;
  const ghost=document.createElementNS("http://www.w3.org/2000/svg","svg");
  ghost.setAttribute("class","work-exit");ghost.setAttribute("aria-hidden","true");
  ghost.setAttribute("width",rect.width);ghost.setAttribute("height",rect.height);
  document.body.append(ghost);
  const transform="translate("+rect.x+"px,"+rect.y+"px)";
  animate(ghost,[{transform,opacity:1},{transform,opacity:0}],160).onfinish=()=>ghost.remove();
}
function laneState(card){return card.closest(".lane").dataset.state;}

function ring(node){
  const mark=document.createElement("i");mark.className="landing-ring";mark.setAttribute("aria-hidden","true");
  node.append(mark);animate(mark,[{opacity:1},{opacity:0}],1400).onfinish=()=>mark.remove();
}
export function queueFlight(node,from){
  const previous=flights.get(node);
  if(previous){previous.animation.cancel();flights.delete(node);}
  node.classList.remove("queue-flight","card--flying");
  if(reduced())return;
  const to=node.getBoundingClientRect();
  if(!from.width||!to.width||!from.height||!to.height)return;
  const start="translate("+(from.x-to.x)+"px,"+(from.y-to.y)+"px) scale("+from.width/to.width+","+from.height/to.height+")";
  node.classList.add("queue-flight");
  const flight=animate(node,[{transform:start,transformOrigin:"top left"},{transform:"none",transformOrigin:"top left"}],360,ease);
  flights.set(node,{animation:flight,queue:true});
  void flight.finished.then(()=>{
    if(flights.get(node)?.animation!==flight)return;
    flights.delete(node);node.classList.remove("queue-flight");
    if(node.isConnected&&node.matches(".card"))ring(node);
  },()=>{});
}
export function updateLanes(grid,fresh,before=new Map(),crossings=new Map(),deferred){
  const signature=layouts.get(fresh);
  if(layouts.get(grid)===signature)return;
  layouts.set(grid,signature);
  const existing=new Map([...grid.querySelectorAll(".card")].map(c=>[c.dataset.key,c]));
  const rectangles=new Map([...existing.values()].map(c=>[c,before.get(c)||c.getBoundingClientRect()]));
  const prior=new Map([...existing.values()].map(c=>[c,laneState(c)]));
  const wanted=new Set([...fresh.querySelectorAll(".card")].map(c=>c.dataset.key));
  for(const [id,c] of existing)if(!wanted.has(id))removeCard(c,rectangles.get(c));
  for(const [i,lane] of [...grid.children].entries()){
    const dest=fresh.children[i],head=lane.firstElementChild,num=head.querySelector(".lane__n");
    if(num.textContent!==dest.querySelector(".lane__n").textContent){
      sync(head,dest.firstElementChild);
      if(!reduced())animate(num,[{opacity:0,transform:"translateY(4px)"},{opacity:1,transform:"none"}],200);
    }
    const empty=lane.querySelector(".lane__none"),blank=dest.querySelector(".lane__none");
    if(empty&&!blank)empty.remove();
    if(!empty&&blank)lane.append(blank);
    // The lane's expand control stays the same node (its focus is kept) and
    // is the last child: the cards go before it.
    const more=lane.querySelector(".lane__more"),moreNew=dest.querySelector(".lane__more");
    if(more&&!moreNew)more.remove();
    else if(more)sync(more,moreNew);
    else if(moreNew)lane.append(moreNew);
    let next=lane.querySelector(".lane__more");
    const cards=[...dest.querySelectorAll(".card")],inLane=new Set(cards.map(m=>m.dataset.key));
    for(const model of cards.reverse()){
      const c=existing.get(model.dataset.key);
      if(!c){lane.insertBefore(model,next);arrive(model);next=model;continue;}
      const state=c.querySelector(".state"),label=state.querySelector(".state__text"),oldText=label.textContent;
      if(models.get(c)!==models.get(model)){
        const flying=c.classList.contains("card--flying"),queue=c.classList.contains("queue-flight");
        sync(c,model);if(flying)c.classList.add("card--flying");if(queue)c.classList.add("queue-flight");models.set(c,models.get(model));
      }
      // Ignore outgoing siblings when the next card already has its place.
      let sibling=c.nextElementSibling;
      while(sibling && sibling.matches(".card") && !inLane.has(sibling.dataset.key))sibling=sibling.nextElementSibling;
      if(c.parentNode!==lane||sibling!==next)position(lane,c,next);
      if(!reduced()&&oldText!==label.textContent&&prior.get(c)===lane.dataset.state){
        const before=document.createElement("span");before.className="previous-state";
        before.textContent=oldText;before.setAttribute("aria-hidden","true");state.append(before);
        animate(before,[{opacity:1},{opacity:0}],160).onfinish=()=>before.remove();
        animate(label,[{opacity:0},{opacity:1}],160);
      }
      next=c;
    }
  }
  const start=()=>{
    if(reduced())return;
    for(const c of existing.values()){
      if(!c.isConnected||crossings.has(c))continue;
      const moved=prior.get(c)!==laneState(c);
      const previous=flights.get(c);
      if(previous?.queue){queueFlight(c,rectangles.get(c));continue;}
      if(previous&&!moved){
        const at=c.getBoundingClientRect(),matrix=new DOMMatrixReadOnly(getComputedStyle(c).transform==="none"?undefined:getComputedStyle(c).transform);
        if(Math.abs(at.left+scrollX-matrix.m41-previous.x)+Math.abs(at.top+scrollY-matrix.m42-previous.y)<1)continue;
      }
      if(previous){previous.animation.cancel();flights.delete(c);c.classList.remove("card--flying","queue-flight");}
      const box=c.getBoundingClientRect(),old=rectangles.get(c);
      const dx=old.x-box.x,dy=old.y-box.y;
      if(!moved&&Math.abs(dx)+Math.abs(dy)<1)continue;
      if(moved)c.classList.add("card--flying");
      const a=animate(c,[{transform:"translate("+dx+"px,"+dy+"px)"},{transform:"none"}],moved?360:220,ease);
      flights.set(c,{animation:a,x:box.x+scrollX,y:box.y+scrollY});
      a.onfinish=()=>{
        if(flights.get(c)?.animation!==a)return;
        flights.delete(c);c.classList.remove("card--flying");
        if(moved)ring(c);
      };
    }
  };
  if(deferred)deferred.push(start);else start();
}
