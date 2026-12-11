/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */
import {el,button,anchor,hue,errorBox,commitId} from "./ui.mjs";
import {itemLocation} from "./data.mjs";
import {sync} from "./reconcile.mjs";
import {authorForm} from "./repository-author.mjs";
import {stopPanel} from "./stop-panel.mjs";
import {issuePanel} from "./issue-approval.mjs";
import {leadFacts} from "./lead-panel.mjs";

export function drawWaiting(ctx, store) {
  const {values:index,errors:failed}=store;
  const list=el("div","ylist"),aside=el("aside","detail__side");
  const progress=el("p","note"),section=el("section","board-view",
    el("div","stack",el("div","h3","Workspace"),el("h1","h1","For you")),
    el("h2","h2","Decisions"),progress,el("div","detail",el("div","detail__main",list),aside));
  let selected=history.state?.selection, rows=[];
  let evidence, shown, asked=0;
  function preview(row) {
    const request=++asked;
    evidence?.abort();
    evidence=new AbortController();
    const signal=AbortSignal.any([ctx.signal,evidence.signal]);
    const same=shown===row?.key;
    shown=row?.key;
    if (!row){aside.replaceChildren();return;}
    const {project,item}=row, loc=itemLocation(project,item);
    const panel=el("div","stack",el("div","h3",project+" / "+item.name),
      el("h2","h1 h1--sm",item.title),el("p","note",item.why));
    const facts=el("div","stack");
    const link=anchor("Open in "+project+" →",ctx.link(loc),"btn btn--primary");
    if(!same||!aside.firstChild)aside.replaceChildren(panel,el("div","stack"),link);
    else sync(aside.firstChild,panel);
    if(item.repo_author){
      const box=aside.children[1];
      if(!same || box.firstChild?.dataset.repoAuthor!==item.repo_author.name)
        box.replaceChildren(authorForm(ctx,project,item.repo_author));
      return;
    }
    if(item.external){
      const box=aside.children[1];
      const old=box.firstChild;
      // A refreshed item may carry a new revision; the panel sends the one it was built with.
      const stale=old?.dataset.rev!==String(item.rev??"")||old?.dataset.decide!==String(item.may_decide===true);
      if(!same||!old||stale)box.replaceChildren(issuePanel(ctx,project,item,store,same?old?.statusNote:undefined));
      return;
    }
    if(item.stop){
      const box=aside.children[1];
      if(!same||!box.firstChild)box.replaceChildren(stopPanel(ctx,project,item,loc));
      return;
    }
    const scope="/projects/"+encodeURIComponent(project)+"/requests/"+encodeURIComponent(loc.request);
    const path=loc.ticket?scope+"/tickets/"+encodeURIComponent(loc.ticket):scope;
    ctx.api(path,{signal}).then(obj=>{
      if(signal.aborted||request!==asked)return;
      if(!loc.ticket){
        if(obj.shape?.plan?.goal)facts.append(el("p","",obj.shape.plan.goal));
        facts.append(el("p","note","State: "+obj.state+" · Revision "+obj.rev));
        sync(aside.children[1],facts);return;
      }
      facts.append(...leadFacts(obj));
      if(obj.next_step)facts.append(el("p","note decision-line",obj.next_step));
      const builds=obj.runs||[], id=obj.candidate||obj.accepted_candidate;
      const run=builds.find(r=>r.id===id);
      if(run){
        const checks=run.facts?.checks||[];
        facts.append(el("p","note","Candidate ",commitId(run.head_sha||id)),
          el("p","note",checks.length?checks.filter(c=>!c.skipped&&c.exit===0).length+" of "+checks.length+" checks passed":"Open the Ticket for check details."));
        if(run.report)facts.append(el("div","finding finding--ok",el("b","","Builder’s report"),el("p","",typeof run.report==="string"?run.report:JSON.stringify(run.report))));
      }
      const review=id&&builds.find(r=>r.candidate===id&&r.verdict);
      if(review){
        const v=review.verdict.criteria||[];
        facts.append(el("p","note","Review: "+v.filter(a=>a.outcome==="met").length+" of "+v.length+" criteria met."));
      }
      sync(aside.children[1],facts);
    }).catch(e=>{if(!signal.aborted)aside.children[1]?.replaceChildren(errorBox(e));});
  }
  function paint(updated) {
    const projects=store.projects;
    rows=[...index].flatMap(([project,items])=>items.map(item=>({project,item,key:project+"/"+item.name})))
      .sort((a,b)=>(a.item.since||"").localeCompare(b.item.since||"")||a.key.localeCompare(b.key));
    const settled=index.size+failed.size===projects.length;
    let current=rows.find(r=>r.key===selected);
    if(!current&&(!selected||settled)){
      current=rows[0];selected=current?.key;
    }
    const focused=list.contains(document.activeElement)?document.activeElement.dataset.key:null;
    const buttons=rows.map(row=>{
      const {project,item,key}=row;
      const b=button("","yrow"+(key===selected?" yrow--on":""),()=>{
        selected=key;history.replaceState({...history.state,selection:key},"");paint();
        if(matchMedia("(max-width:900px)").matches)aside.scrollIntoView({block:"start"});
      });
      b.dataset.key=key;
      b.setAttribute("aria-pressed",String(key===selected));
      b.append(el("span","yrow__top",el("span","yrow__proj "+hue(project),project),el("span","mono note",item.name)),
        el("span","card__title",item.title),el("span","decision-line",item.why));
      return b;
    });
    const nextList=el("div","ylist",...buttons);
    if(!rows.length)nextList.append(el("p","panel note",index.size===projects.length?"Nothing waits for your decision.":"Waiting for project responses."));
    sync(list,nextList);
    if(focused){
      const target=[...list.children].find(b=>b.dataset.key===focused)||[...list.children].find(b=>b.dataset.key===selected);
      if(target!==document.activeElement)target?.focus({preventScroll:true});
    }
    const complete=index.size===projects.length;
    const scope=projects.length+(projects.length===1?" project":" projects");
    progress.textContent=complete?rows.length+(rows.length===1?" decision across ":" decisions across ")+scope:
      "Checked "+index.size+" of "+scope+(failed.size?". Could not read "+failed.size+".":"…");
    if(current?.key!==shown || (updated && updated===current?.project))preview(current);
  }
  paint();
  store.listen(paint,ctx.signal);
  return section;
}
