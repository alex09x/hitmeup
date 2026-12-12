/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */
import {el, button, message, status, field, select, templates, workers, machinePicker, reportView, roles, approved} from "./worker-ui.mjs";
import type {WorkerContext} from "./worker-ui.ts";
import {authorFields} from "./repository-author.mjs";
import {trackFields,showKept} from "./form-drafts.mjs";
import {showLimits} from "./route-text.mjs";

function displaySeen(at:string|number|undefined){
  if(!at)return "Never";
  const date=new Date(at);return Number.isFinite(date.getTime())?date.toLocaleString():"Unknown";
}
// The weekly limits of the machine's providers, in the viewer's time zone.
export function limitsBlock(limits:any,now?:number,budgets?:any){
  const block=el("div","stack worker-limits",el("strong","note","Weekly limits"));
  block.dataset.key="limits";
  showLimits(block,limits,"note worker-limit",()=>now===undefined?Date.now():now,budgets);
  return block;
}
export async function machineSettings(ctx: WorkerContext): Promise<HTMLElement> {
  const root = el("section", "board-view", el("h1", "h1", "Machines"));
  const setup=el("details","panel worker-advanced",el("summary","h3","Set up a Mac"),
    el("p","note","Approve a machine and its repository and check template from Terminal."),
    ...["hmu worker enroll --name NAME","hmu worker trust folder PATH","hmu worker trust template NAME --file CHECKS.json"].map(c=>el("code","work-text mono",c)));
  root.append(setup);
  try {
    const list = workers(await ctx.api("/me/workers", {signal: ctx.readSignal || ctx.signal}));
    if (!list.length) root.append(el("p", "note", "No machines enrolled. Enroll locally to get started."));
    for (const w of list) {
      const note = status(), actions = el("div", "stack"), zone = el("div", "stack", actions, note);
      // A live refresh keeps this zone while a revoke is asked, runs or failed, or holds focus.
      let hold = false;
      zone.dataset.action = "machine-revoke:" + w.id;
      (zone as any).keepOnRefresh = () => hold || Boolean(zone.contains?.(document.activeElement));
      const card = el("section", "panel", el("h2", "h3", w.name),
        el("p", "note", "Last seen · " + (displaySeen(w.last_seen_at??w.last_seen))),
        el("p", "note", "1 slot · " + (w.report?.active || w.active_item?.title || (w.revoked_at?"Revoked":w.report?"Idle at last report":"No report yet"))), limitsBlock(w.report?.limits,undefined,w.report?.budgets), reportView(w.report), zone);
      card.dataset.key = "machine:" + w.id;
      const revoke = button("Revoke machine", "btn", () => {
        hold = true; note.textContent = "";
        actions.replaceChildren(el("p", "note", "Revoke this machine's access?"), button("Cancel", "btn", () => { hold = false; actions.replaceChildren(revoke); }),
          button("Confirm revoke", "btn", async () => {
            actions.replaceChildren();
            try { await ctx.api("/me/workers/" + encodeURIComponent(w.id), {method: "DELETE", signal: ctx.signal}); note.textContent = "Machine revoked."; hold = false; }
            catch(e) { note.textContent = message(e); actions.append(revoke); }
          }));
      });
      if (!w.revoked_at && w.status !== "revoked") actions.append(revoke); else note.textContent = "Machine revoked.";
      root.append(card);
    }
  } catch(e) {
    // A refresh of a shown page keeps its cards: the caller shows the error beside them.
    if (ctx.refreshing && !(ctx.readSignal || ctx.signal)?.aborted) throw e;
    root.append(el("p", "error", message(e)));
  }
  return root;
}

export async function projectTeamSettings(ctx: WorkerContext): Promise<HTMLElement> {
  const root = el("section", "panel", el("h2", "h3", "Worker team")), note = status();
  if (!ctx.scope) { root.append("Choose a project first."); return root; }
  try {
    const state = await ctx.api(ctx.scope + "/worker-team", {signal: ctx.readSignal || ctx.signal});
    const managed=state.mode==="team",active=state.roles||[];
    root.append(el("p","note",managed?"This project uses your team.":"Manual team"));
    if(managed){
      // Who signs each step in the project; the agent and model of each Run are Jev's choice.
      const verbs={shape:"Plans",build:"Builds",review:"Reviews",queue:"Lands"};
      for(const role of active.filter(r=>r.role!=="chat"||r.unavailable))root.append(el("p","worker-role-summary",el("strong","",verbs[role.role]||role.role),
        role.agent?" · @"+role.agent:"",
        role.unavailable?el("span","error worker-role-unavailable"," · unavailable: "+role.unavailable):""));
      // Settings the machine's routing file lacks (owners and admins only: the server sends none to others).
      const missing:any[]=state.missing||[];
      if(missing.length){
        const box=el("div","worker-missing",el("p","note","This machine's routing file lacks these settings:"));
        for(const m of missing)box.append(el("p","worker-missing-item",el("strong","",m.key)," · "+m.effect+" Example: ",el("code","",m.example)));
        root.append(box);
      }
      root.append(el("p","note","For every Run Jev picks the agent, model and effort among this machine's agents (My account → Agents); a review always runs on another family's model."));
    }
    if(!["owner","admin"].includes(ctx.role||""))return root;
    const list=workers(state.available_workers||await ctx.api("/me/workers",{signal:ctx.readSignal||ctx.signal})).filter(approved);
    if(!list.length){root.append(el("p","note","Enroll a machine in My account to use a worker team here."));return root;}
    const machine=machinePicker(list),group=field("Working group",state.group||"dev");
    machine.input.value=state.worker_id||list[0].id;
    const repo=state.repo||state.available_repos?.[0]||{};
    const repoName=field("Repository binding",repo.name||"work"),url=field("Repository URL or local path",repo.url||""),base=field("Base branch",repo.base||"main");
    const template=select("Check template",[]);
    const author=ctx.role==="owner"&&!managed?authorFields(repo.author):null;
    function refreshTemplates(){
      const available=templates(list.find(w=>w.id===machine.input.value));
      template.input.replaceChildren();
      for(const v of ["",...available]){const option=el("option","",v||"Select…");option.value=v;template.input.append(option);}
      template.input.value=available.includes(state.profile?.name)?state.profile.name:available.length===1?available[0]:"";
    }
    machine.input.addEventListener("change",refreshTemplates);refreshTemplates();
    const candidates=state.available_principals||[];
    const choices=(role:string)=>[
      ...active.filter(r=>r.role===role).map(r=>[r.agent_id||r.principal_id,r.agent||r.principal_name]),
      ...candidates.map(c=>[c.id,c.name])
    ].filter(([id])=>id);
    const adopt=roles.map(role=>({role,...select("Adopt existing "+role+" principal (optional)",choices(role))}));
    const save=button(managed?"Save team settings":"Adopt worker team","btn btn--primary",async()=>{
      if(save.disabled)return;
      if(author&&!author.value()){note.textContent="Enter the Git author name and email.";return;}
      if(!template.input.value||!url.input.value.trim()||!group.input.value.trim()){note.textContent="Choose a check template, repository and working group.";return;}
      save.disabled=saving=true;
      try{
        const selected=Object.fromEntries(adopt.filter(a=>a.input.value).map(a=>[a.role,a.input.value]));
        await ctx.api(ctx.scope+"/worker-team",{method:"PUT",signal:ctx.signal,body:{worker_id:machine.input.value,group:group.input.value.trim(),
          repo:{name:repoName.input.value.trim(),url:url.input.value.trim(),base:base.input.value.trim(),...(author?{author:author.value()}:{})},template:template.input.value,
          ...(Object.keys(selected).length?{adopt:selected}:{})}});
        note.textContent="Worker team saved.";if(ctx.refresh)await ctx.refresh();
      }catch(e){note.textContent=message(e);}finally{save.disabled=saving=false;}
    });
    let saving=false;
    const form=el("details","worker-advanced",el("summary","h3",managed?"Team settings":"Use a worker team"),
      machine.node,group.node,repoName.node,url.node,base.node,template.node);
    if(author)form.append(author.name.node,author.email.node);
    if(!managed)form.append(el("p","note","Choose existing agents to adopt. Leave a role empty to create its project seat."),...adopt.map(a=>a.node));
    form.append(save,note);root.append(form);
    // Changed fields are a draft; the machine comes back before its template.
    const fields:Record<string,any>={machine:machine.input,template:template.input,group:group.input,repo:repoName.input,url:url.input,base:base.input};
    if(author){fields.authorName=author.name.input;fields.authorEmail=author.email.input;}
    for(const a of adopt)fields["adopt:"+a.role]=a.input;
    // A draft with the Git author belongs to the owner's form only.
    const kept=trackFields({key:JSON.stringify(["worker-team",ctx.scope,author?"author":""]),label:"Team settings",fields,signal:ctx.signal,
      project:(ctx as any).project,roles:author?["owner"]:["owner","admin"],
      blocker:()=>save.disabled&&saving?"The team settings are being saved. Wait until it ends.":null,
      onRestore:()=>{(form as any).open=true;}});
    if(kept)showKept(kept);
  }catch(e){root.append(el("p","error",message(e)));}
  return root;
}
