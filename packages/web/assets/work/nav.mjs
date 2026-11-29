/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */
import {el,anchor,button,hue,pref,save} from "./ui.mjs";
import {link} from "./data.mjs";
import {sync} from "./reconcile.mjs";
import {initAppearance} from "./appearance.mjs";

function brand() {
  const wrap=el("div","brand");
  // The three paths are the approved mark. Theme colours follow the wordmark.
  wrap.innerHTML='<svg width="30" height="30" aria-hidden="true" viewBox="0 0 32 32"><path d="M10 2H20.1A7 7 0 0 0 30 11.9V22a8 8 0 0 1-8 8H10a8 8 0 0 1-8-8V10a8 8 0 0 1 8-8z" fill="var(--tint)"/><circle cx="25" cy="7" r="4.6" fill="var(--you)"/><path d="M10.5 8.5V24M10.5 19c0-3 2-5 5-5s5 2 5 5v5" fill="none" stroke="var(--on-tint)" stroke-width="3.3" stroke-linecap="round" stroke-linejoin="round"/></svg>';
  wrap.append("hitmeup");
  return wrap;
}
const dialog = document.querySelector("#chooser");
let latest, origin;
const key = name => document.body.dataset.account + "." + name;
const memory = name => {
  const names = pref(key(name),[]);
  return Array.isArray(names) ? names : [];
};
function recent(p) {
  if (p) save(key("recent"),[p,...memory("recent").filter(x=>x!==p)].slice(0,8));
}

export function rememberProject(p) { recent(p); }
export function lastProject(projects) {
  return memory("recent").find(n=>projects.some(p=>p.name===n)) || projects[0]?.name;
}
function badge(p) {return el("span","pav "+hue(p.name),p.name.slice(0,2).toUpperCase());}
function projectSelector(trigger) {
  if (!latest || dialog.open) return;
  origin = trigger;
  const {projects,place}=latest;
  let selected=0,filter="All",names=[];
  const head=el("h2","jump__head","Switch project"); head.id="chooser-title";
  const close=button("Close","link",()=>dialog.close());
  const input=el("input","field"); input.placeholder="Find a project";input.setAttribute("aria-label","Find a project");
  const pills=el("div","row"),count=el("span","note mono"),list=el("div","work-choices");
  function draw() {
    const pins=memory("pins"),recent=memory("recent");
    const ordered=filter==="Recent"?recent.map(n=>projects.find(p=>p.name===n)).filter(Boolean):
        projects.filter(p=>filter!=="Pinned"||pins.includes(p.name)).sort((a,b)=>a.name.localeCompare(b.name));
    const q=input.value.toLocaleLowerCase();
    names=ordered.filter(p=>[p.name,p.display_name].some(v=>v?.toLocaleLowerCase().includes(q)));
    selected=Math.max(0,Math.min(selected,names.length-1));
    count.textContent=names.length+" projects";
    pills.replaceChildren(...["All","Pinned","Recent"].map(f=>{
      const b=button(f,"pill"+(filter===f?" pill--on":""),()=>{filter=f;selected=0;draw();input.focus()});
      b.setAttribute("aria-pressed",String(filter===f));return b;
    }),count);
    list.replaceChildren(...names.map((p,i)=>{
      const name=el("div","switchp__copy",el("b","",p.name));
      if(p.display_name && p.display_name!==p.name)name.append(el("small","",p.display_name));
      // What the project is about, as its owner said it (or Prepare made it).
      if(p.description){const about=el("small","prow__about",p.description);about.setAttribute("title",p.description);name.append(about);}
      const open=button("","prow__main",()=>{dialog.close();latest.navigate(place.view==="chat"?{view:"chat",project:p.name}:place.view==="settings"||place.view==="agent"?{view:"settings",project:p.name,tab:place.tab}:{project:p.name});});
      open.append(badge(p),name);
      const star=button(pins.includes(p.name)?"★":"☆","prow__star",()=>{
        const on=pins.includes(p.name);
        save(key("pins"),on?pins.filter(n=>n!==p.name):[...pins,p.name]);
        draw();latest.redraw();input.focus();
      });
      star.setAttribute("aria-label",(pins.includes(p.name)?"Unpin ":"Pin ")+p.name);
      star.setAttribute("aria-pressed",String(pins.includes(p.name)));
      if (place.project===p.name)open.setAttribute("aria-current","true");
      return el("div","prow"+(selected===i?" prow--on":""),open,star);
    }));
    if (!names.length)list.append(el("p","note","No matching projects."));
  }
  input.oninput=()=>{selected=0;draw();};
  input.onkeydown=e=>{
    if(e.key==="Enter"&&names[selected]) {e.preventDefault();list.children[selected].querySelector("button").click();}
    if(e.key==="ArrowUp"||e.key==="ArrowDown") {e.preventDefault();selected+=e.key==="ArrowDown"?1:-1;draw();list.children[selected]?.scrollIntoView({block:"nearest"});}
  };
  const create=button("New project","btn btn--line",()=>{dialog.close();latest.navigate({view:"new-project"});});
  dialog.replaceChildren(el("div","spread",head,close),input,pills,list,create);
  draw();dialog.showModal();input.focus();
}
export function initNav() {
  initAppearance();
  const open=document.getElementById("projects");
  open.onclick=()=>projectSelector(open);
  dialog.addEventListener("close",()=>{(origin?.isConnected?origin:open).focus();});
  document.addEventListener("keydown",e=>{
    if((e.metaKey||e.ctrlKey)&&e.key.toLowerCase()==="k"){
      e.preventDefault();
      if(dialog.open)dialog.close();else projectSelector(document.activeElement);
    }
  });
}

export function renderNav(state) {
  latest=state;
  const {projects,place}=state;
  const p=projects.find(p=>p.name===(place.project||lastProject(projects)));
  const mounted=document.getElementById("navigation"),rail=mounted.cloneNode(false);
  const nav=(label,loc,on)=>{
    const a=anchor("",link(loc),"nav__b"+(on?" nav__b--on":""));
    const icon=document.createElementNS("http://www.w3.org/2000/svg","svg");
    icon.setAttribute("viewBox","0 0 24 24");icon.setAttribute("aria-hidden","true");
    const path=document.createElementNS(icon.namespaceURI,"path");
    let shape="M4 13l2.5-8h11L20 13v6H4z M4 13h4.5l1 2.5h5l1-2.5H20";
    if(loc.view==="settings")shape="M3 7h5m4 0h9M8 4h4v6H8zM3 17h11m4 0h3m-7-3h4v6h-4z";
    else if(loc.view==="chat")shape="M5 4h14a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2h-9l-5 4v-4H4a1 1 0 0 1-1-1V6a2 2 0 0 1 2-2Z";
    else if(loc.project)shape="M3 4h18v16H3z M9 4v16 M15 4v16";
    path.setAttribute("d",shape);
    icon.append(path);a.append(icon,label);
    for(const [view,key] of [["waiting","workCount"],["chat","chatCount"]])if(loc.view===view){
      const old=mounted.querySelector(view==="waiting"?"[data-work-count]":"[data-chat-count]");
      const count=el("span","nav__n",old?.textContent||"…");count.dataset[key]="";a.append(count);
      const label=old?.parentElement.getAttribute("aria-label");if(label)a.setAttribute("aria-label",label);
    }
    if(on&&link(loc)===link(place))a.setAttribute("aria-current","page");
    return a;
  };
  rail.replaceChildren(brand(),el("div","nav__label","Workspace"),
    nav("For you",{view:"waiting"},place.view==="waiting"),el("div","nav__label","Current project"));
  if(p){
    const pick=button("","switchp nav__hide",e=>projectSelector(e.currentTarget));
    pick.setAttribute("aria-label","Switch project, current project "+p.name);
    pick.append(badge(p),el("span","switchp__copy",el("b","",p.name),el("small","",p.display_name||"Current project")));
    rail.append(pick,nav("Board",{project:p.name},["board","ticket","request"].includes(place.view)),nav("Chats",{view:"chat",project:p.name},place.view==="chat"));
  }
  const pinned=memory("pins").map(name=>projects.find(p=>p.name===name)).filter(Boolean).slice(0,3);
  if(pinned.length)rail.append(el("div","nav__label","Pinned"));
  for(const pin of pinned)rail.append(anchor(pin.name,link({project:pin.name}),"nav__pin nav__hide"));
  rail.append(button("All projects · "+projects.length,"nav__pin nav__hide",e=>projectSelector(e.currentTarget)),
    el("div","nav__grow"),nav("Settings",p?{project:p.name,view:"settings",tab:"team"}:{view:"settings",tab:"appearance"},["settings","agent"].includes(place.view)),anchor("Account","/","nav__me nav__hide"));
  sync(mounted,rail);
  const where=document.getElementById("breadcrumb");
  const label=place.ticket?place.request+"#"+place.ticket:place.request||place.agent||({"new-project":"New project",waiting:"For you",board:"Board",chat:"Chats",settings:"Settings"})[place.view]||"Workspace";
  const next=where.cloneNode(false);
  next.append(place.project||"Workspace",el("span","top__slash","/"),el("b","",label));
  sync(where,next);
}
