/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */
import {api,link,route,itemLocation} from "./data.mjs";
import {el,errorBox,button} from "./ui.mjs";
import {initNav,renderNav,rememberProject,lastProject} from "./nav.mjs";
import {drawBoard,updateBoard} from "./board.mjs";
import {drawWaiting} from "./waiting.mjs";
import {drawDetail} from "./detail.mjs";
import {decisions} from "./decisions.mjs";
import {counts,liveStatus,notice,clearNotices} from "./signals.mjs";
import {sync} from "./reconcile.mjs";
import {follow} from "./stream.mjs";
import {since,rereadAfterGap,refreshLimits} from "./route-text.mjs";
import {settings} from "./settings.mjs";
import {agent} from "./team.mjs";
import {newProject} from "./worker-project.mjs";
import {openChat} from "./chat.mjs";
import {unreadCounter,markVisibleReads} from "./chat-unread.mjs";
import {composer,messageActions,keepDraftProjects,keepDraftChats,clearChatDrafts,showUnplacedChats,keptEditIds} from "./chat-actions.mjs";
import {downloadFile} from "./chat-files.mjs";
import {noteVersion} from "./web-version.mjs";
import {watchVersion} from "./version-banner.mjs";
import {holdsDraft,showUnplaced,keepFormRoles} from "./form-drafts.mjs";
import {clearCommentDrafts} from "./comment-state.mjs";
import {agentsChanged} from "./agents-api.mjs";

const main=document.querySelector("#content"), connection=document.querySelector("#connection");
let projects=[],place={view:"home"},catalogueRead=false,session,discovery,visit,reading,store;
let root,board,chatScreen,chatRole,access,refreshMessage,verification,firstReadTimer,boardFrame,offline=false;
let mustDiscover=true,replaceWanted=false,latestRead;
const dirty=new Set(),events=new Map(),edits=new WeakSet();
const unread=unreadCounter(api,()=>counts(store,place,unread.value));
const focusedInput=n=>n.contains(document.activeElement)&&document.activeElement.matches("input,textarea,select");

function changedBanner(){
  if(refreshMessage?.isConnected)return;
  refreshMessage=button("Work changed. Read the new revision.","btn btn--line",()=>show("replace"));
  main.prepend(refreshMessage);
}
function ctxFor(p,signal){
  return {...place,api,link,go:navigate,lastProject:lastProject(projects),signal:visit.signal,sessionSignal:session.signal,readSignal:signal,refresh:()=>show("replace"),
    scope:"/projects/"+encodeURIComponent(p?.name||""),role:p?.role,user:p?.principal_id,
    waits:store.values.get(p?.name)||[],waitsKnown:store.values.has(p?.name)};
}
function nav(){
  const selected=place.project||lastProject(projects);
  unread.select(projects.find(p=>p.name===selected));
  renderNav({projects,place,navigate,redraw:nav});
  counts(store,place,unread.value);liveStatus(board,offline);
}
function endVisit(){
  reading?.abort();visit?.abort();cancelAnimationFrame(boardFrame);
  root=null;board=null;chatScreen=null;chatRole=null;access=null;refreshMessage=null;delete main.dataset.edited;
  replaceWanted=false;
  clearNotices();
}
function navigate(to) {
  const next=link(to);
  if(next!==location.pathname){history.replaceState({...history.state,y:scrollY},"");history.pushState(null,"",next);}
  void show();
}
function problem(e){
  endVisit();main.replaceChildren(errorBox(e),button("Try again","btn btn--line",()=>discover()));
}
function recheckFailed(e){
  if(!root||e.status===403||e.status===404){problem(e);return;}
  root.hidden=true;root.inert=true;
  verification?.remove();
  verification=el("div","row",errorBox(e),button("Check access again","btn btn--line",()=>discover()));
  main.prepend(verification);
}
async function discover(){
  discovery?.abort();reading?.abort();mustDiscover=true;const job=new AbortController();discovery=job;
  if(!catalogueRead)main.replaceChildren(el("p","note","Checking project access…"));
  try{
    const {items}=await api("/projects",{signal:job.signal});
    if(job.signal.aborted)return false;
    const different=JSON.stringify(items)!==JSON.stringify(projects);
    const picker=document.getElementById("chooser");
    if(different&&picker.open)picker.close();
    projects=items;keepDraftProjects(items);catalogueRead=true;
    // Kept forms of a project role that is gone go too, on every screen.
    keepFormRoles(name=>items.find(p=>p.name===name)?.role);
    store.catalogue(items);
    const current=route(location.pathname).project||lastProject(items);
    store.refresh([current,...items.map(p=>p.name)]);
    if(root)nav();
    mustDiscover=false;
    const ok=await show(root?"validate":"navigate");
    await Promise.all(items.map(p=>store.whenRead(p.name)));
    if(job.signal.aborted)return false;
    if(!ok||store.errors.size){mustDiscover=true;return false;}
    return true;
  }catch(e){if(!job.signal.aborted){mustDiscover=true;recheckFailed(e);}return false;}
  finally{if(discovery===job)discovery=null;}
}
function repaintBoard(next,ctx){
  const fresh=drawBoard(ctx,next,next.places);
  updateBoard(root,fresh,board,next,ctx);
}
function show(mode="navigate"){
  const result=draw(mode).then(ok=>{
    if(ok!==null)return ok;
    if(latestRead!==result)return latestRead;
    return !mustDiscover;
  });
  latestRead=result;
  return result;
}
async function draw(mode){
  if(mode==="replace")replaceWanted=true;
  if(!catalogueRead||mustDiscover){
    if(mode==="navigate"){
      const retry=verification?.isConnected;
      endVisit();place=route(location.pathname);nav();
      main.replaceChildren(el("p","note","Checking project access…"));
      if(!discovery||retry)void discover();
    }
    return false;
  }
  const local=mode!=="navigate"&&root;
  if(!local){
    endVisit();visit=new AbortController();place=route(location.pathname);
    if(place.view==="home"){
      const name=lastProject(projects);
      history.replaceState(null,"",link(name?{project:name}:{view:"waiting"}));place=route(location.pathname);
    }
    if(projects.some(p=>p.name===place.project))rememberProject(place.project);
    nav();main.replaceChildren(el("p","note","Loading…"));
  }
  reading?.abort();
  const job=new AbortController();reading=job;
  const signal=AbortSignal.any([job.signal,visit.signal]);
  try{
    const p=projects.find(p=>p.name===place.project);
    if(place.view==="missing"||(place.project&&!p)){
      endVisit();main.replaceChildren(el("h1","h1","This item is unavailable."));return true;
    }
    const ctx=ctxFor(p,signal);
    ctx.refreshing=Boolean(local);
    if(local&&place.view==="new-project"&&!replaceWanted){root.hidden=false;root.inert=false;return true;}
    if(place.view==="chat"){
      if(chatScreen&&chatRole!==p.role){
        endVisit();return show("navigate");
      }
      if(!chatScreen){
        chatRole=p.role;chatScreen=openChat({...ctx,chatTools:{composer,messageActions,downloadFile,keepDraftChats,showUnplacedChats,keptEditIds}});
        root=chatScreen.root;main.replaceChildren(root);markVisibleReads(root,ctx);
      }
      const shown=chatScreen;
      const committed=await shown.refresh({signal:job.signal,recheck:mode==="validate"});
      if(signal.aborted||shown!==chatScreen)return null;
      if(!committed)return false;
      refreshMessage?.remove();refreshMessage=null;replaceWanted=false;verification?.remove();
      return true;
    }
    if(place.view==="waiting"){
      if(!root){root=drawWaiting(ctx,store);main.replaceChildren(root);window.scrollTo(0,history.state?.y||0);}
      root.hidden=false;root.inert=false;verification?.remove();
      return true;
    }
    // Personal settings read again only by the signal of a changed machine.
    if(local&&mode==="live"&&place.view==="settings"&&!place.project)return true;
    let data=null,detail=null;
    switch(place.view){
      case "board":data=await api(ctx.scope+"/board",{signal});break;
      case "new-project":
        detail=await newProject({...ctx,go:async loc=>{
          if(!visit.signal.aborted&&await discover())navigate(loc);
        }});break;
      case "settings":detail=await settings(ctx);break;
      case "agent":detail=await agent(ctx);break;
      default:detail=await drawDetail(ctx);
    }
    if(signal.aborted||mustDiscover)return null;
    ctx.waits=store.values.get(p?.name)||[];ctx.waitsKnown=store.values.has(p?.name);
    const nextAccess=new Set(ctx.access||[]),sameRights=(access||[]).every(k=>nextAccess.has(k));
    const keep=local&&!replaceWanted,edited=main.dataset.edited==="true";
    const y=local?scrollY:history.state?.y||0;
    const focus=document.activeElement;
    const selection=window.getSelection();
    const held=keep&&selection&&!selection.isCollapsed?[selection.anchorNode,selection.anchorOffset,selection.focusNode,selection.focusOffset]:null;
    if(local&&board&&place.view==="board"){
      // The board is repainted in place even when its new revision was asked
      // for: the composer keeps its draft, height, sending lock and error.
      repaintBoard(data,ctx);
      if(replaceWanted){refreshMessage?.remove();refreshMessage=null;delete main.dataset.edited;replaceWanted=false;}
    }else if(keep){
      sync(root,detail,{keepForm:(old)=>sameRights&&(edits.has(old)||focusedInput(old)||holdsDraft(old)||Boolean(old.agentsDirty?.())||Boolean(old.keepOnRefresh?.()))});
    }else{
      root=detail||drawBoard(ctx,data,data.places);
      main.replaceChildren(root);refreshMessage=null;delete main.dataset.edited;
      replaceWanted=false;
    }
    if(keep&&edited&&mode!=="signals")changedBanner();
    root.hidden=false;root.inert=false;verification?.remove();
    // Limit blocks that waited detached are checked against the clock once mounted.
    refreshLimits(root);
    board=data;access=ctx.access;liveStatus(board,offline);counts(store,place,unread.value);
    if(focus.isConnected&&focus!==document.body&&document.activeElement===document.body)focus.focus({preventScroll:true});
    if(held && held[0]?.isConnected && held[2]?.isConnected && selection.isCollapsed){
      const limit=n=>n.nodeType===3?n.length:n.childNodes.length;
      selection.setBaseAndExtent(held[0],Math.min(held[1],limit(held[0])),held[2],Math.min(held[3],limit(held[2])));
    }
    if(scrollY!==y)window.scrollTo(0,y);
    // A kept draft of a form this role no longer sees is dropped unseen.
    showUnplaced(undefined,name=>projects.find(p=>p.name===name)?.role);
    return true;
  }catch(e){
    if(signal.aborted)return null;
    if(local&&(mode==="machines"||(mode==="live"&&e.status!==403&&e.status!==404))){changedBanner();connection.textContent=e.message;return false;}
    recheckFailed(e);
    return e.status===403||e.status===404;
  }finally{if(reading===job)reading=null;}
}
function totals(project){
  counts(store,place,unread.value);
  if(project!==place.project||place.view!=="board"||!root||!board)return;
  cancelAnimationFrame(boardFrame);
  boardFrame=requestAnimationFrame(()=>{
    if(!root||!board||place.view!=="board")return;
    repaintBoard(board,ctxFor(projects.find(p=>p.name===place.project),visit.signal));
  });
}
async function flush(){
  const ids=[...dirty];dirty.clear();
  const messages=[...events.values()];events.clear();
  store.refresh(ids);
  const p=projects.find(p=>p.name===place.project);
  const affected=projects.filter(proj=>ids.includes(proj.id)||ids.includes(proj.name));
  const checked=Promise.all(affected.map(proj=>store.whenRead(proj.name)));
  if(!p||!affected.includes(p)){
    await checked;
    if(affected.some(proj=>store.errors.has(proj.name)))throw Error("Waiting could not be refreshed.");
    return;
  }
  const active=visit;
  const [ok]=await Promise.all([place.view==="chat"?Promise.resolve(true):show("live"),checked]);
  if(affected.some(proj=>store.errors.has(proj.name))||(!ok&&visit===active))throw Error("Work could not be refreshed.");
  if(visit!==active)return;
  for(const item of messages){
    if(item.project!==p.id&&item.project!==p.name)continue;
    if(board){
      if(board.requests.some(r=>item.kind==="request"?r.code===item.name&&r.rev===item.rev:r.tickets.some(t=>t.name===item.name&&t.rev===item.rev)))
        notice(p.name,item,store);
      continue;
    }
    // Waiting is an already-authorized snapshot. For a terminal toast on
    // another screen verify only the changed item, never the whole board.
    if((store.values.get(p.name)||[]).some(w=>w.kind===item.kind&&w.name===item.name)){
      notice(p.name,item,store);continue;
    }
    if(!["accepted","done","queue","running","shaping"].includes(item.state))continue;
    const loc=itemLocation(p.name,item);
    if(!loc.request)continue;
    const path="/projects/"+encodeURIComponent(p.name)+"/requests/"+encodeURIComponent(loc.request)+(loc.ticket?"/tickets/"+encodeURIComponent(loc.ticket):"");
    try{
      const current=await api(path,{signal:active.signal});
      if(visit===active&&current.rev===item.rev)notice(p.name,item,store);
    }catch(e){if(!active.signal.aborted&&e.status!==403&&e.status!==404)throw e;}
  }
}
async function changed(event){
  if(event.type==="access"){endVisit();location.replace("/login?next="+encodeURIComponent(location.pathname));return;}
  if(event.type==="ready"||event.type==="reset"){
    // Also a resumed ready that is skipped below names the web version.
    noteVersion(event.data?.web_version);
    clearTimeout(firstReadTimer);
    // Agent catalogs that changed while the stream was away are not named
    // again: open agent settings read theirs again.
    agentsChanged({reset:true});
    // Machine reports are not replayed after a gap: open Settings and Team read them again.
    if(event.type==="ready"&&event.resumed&&!mustDiscover){
      const again=rereadAfterGap(place,Boolean(root));
      if(again&&!await show(again))throw Error("Machines could not be refreshed.");
      return;
    }
    if(event.type==="reset"){unread.reset();chatScreen?.recheck();}
    clearNotices();dirty.clear();events.clear();
    if(!await discover())throw Error("Project access could not be checked.");
    return;
  }
  if(event.type!=="work")return;
  // The machines whose agent catalog changed: their Settings read it again.
  if(event.data?.machines?.length)agentsChanged({machines:event.data.machines});
  if(mustDiscover&&!await discover())throw Error("Project access could not be checked.");
  const chatProjects=event.data.chat_projects||[],workProjects=event.data.projects||[];
  const selected=unread.project,p=projects.find(p=>p.name===place.project);
  const jobs=[];
  // The page of the account's own machines reads again when a machine changed.
  if(event.data?.machines?.length&&root&&place.view==="settings"&&!place.project&&place.tab==="machines")
    jobs.push(show("machines").then(ok=>{if(!ok)throw Error("Machines could not be refreshed.");}));
  if(selected&&(chatProjects.includes(selected.id)||chatProjects.includes(selected.name)))jobs.push(unread.read());
  if(place.view==="chat"&&p&&(chatProjects.includes(p.id)||chatProjects.includes(p.name))){
    jobs.push(show("live").then(ok=>{if(!ok)throw Error("Chats could not be refreshed.");}));
  }
  if(workProjects.length){
    for(const id of workProjects)dirty.add(id);
    for(const item of event.data.objects||[])events.set(item.project+"/"+item.kind+"/"+item.name,item);
    jobs.push(flush());
  }
  const results=await Promise.allSettled(jobs);
  const failed=results.find(r=>r.status==="rejected");
  if(failed)throw failed.reason;
}
document.addEventListener("click",e=>{
  const a=e.target.closest("a[href]");
  if(!a||e.button!==0||e.ctrlKey||e.metaKey||e.shiftKey||e.altKey||a.target||a.origin!==location.origin)return;
  if(a.pathname==="/app"||a.pathname.startsWith("/app/")){
    const to=route(a.pathname);if(to.view!=="missing"){e.preventDefault();navigate(to);}
  }
});
main.addEventListener("input",e=>{
  const group=e.target.closest("[data-action]")||e.target.closest("form");
  if(group){main.dataset.edited="true";edits.add(group);}
});
function start(){
  session=new AbortController();store=decisions(api,session.signal);store.listen(totals,session.signal);
  firstReadTimer=setTimeout(discover,1500);
  void follow(session.signal,changed,msg=>{
    offline=Boolean(msg);connection.textContent=msg;liveStatus(board,offline);
  });
  const tick=setInterval(()=>{
    if(document.visibilityState!=="visible"||mustDiscover||reading||!root)return;
    if(place.view==="agent"||(place.view==="settings"&&place.tab==="team"))void show("live");
    // A week whose reset time passed is said so without a new report.
    else if(place.view==="settings"&&!place.project&&place.tab==="machines")void show("machines");
  },15000);
  // A live Run's "for N s" counts on each second, with no read and no event.
  const clocks=setInterval(()=>{
    if(document.visibilityState!=="visible")return;
    for(const n of document.querySelectorAll("[data-since]"))n.textContent=since(Number(n.dataset.since),Date.now());
  },1000);
  session.signal.addEventListener("abort",()=>{clearInterval(tick);clearInterval(clocks);},{once:true});
}
initNav();
watchVersion();
window.addEventListener("popstate",()=>show());
window.addEventListener("pagehide",()=>{
  clearTimeout(firstReadTimer);dirty.clear();events.clear();
  discovery?.abort();session.abort();store.close();unread.reset();clearChatDrafts();clearCommentDrafts();endVisit();catalogueRead=false;
  main.replaceChildren();document.getElementById("navigation").replaceChildren();
});
window.addEventListener("pageshow",e=>{if(e.persisted)start();});
start();
