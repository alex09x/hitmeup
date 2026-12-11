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
import {swatches} from "./appearance.mjs";
import {team} from "./team.mjs";
import {security} from "./security.mjs";
import {machineSettings,projectTeamSettings} from "./worker-settings.mjs";
import {repositoryAuthors} from "./repository-author.mjs";
import {repoLinks} from "./repo-link.mjs";
import {agentsSettings} from "./agents.mjs";
import {rulesSettings} from "./rules.mjs";
import {chainSettings} from "./chain-rules.mjs";
import {workSettings,globalDefaults} from "./work-settings.mjs";
const tabs={team:"Team",work:"Work",rules:"Rules",chain:"Chain",defaults:"Global defaults",people:"People",appearance:"Appearance",security:"Security",machines:"Machines and team",agents:"Agents"};
export async function settings(ctx){
  const personal=!ctx.project;
  const root=el("section","board-view",el("h1","h1","Settings")),scopes=el("nav","row"),nav=el("nav","tabs");
  scopes.setAttribute("aria-label","Settings scope");nav.setAttribute("aria-label","Settings tabs");
  const project=ctx.project||ctx.lastProject;
  if(project)scopes.append(anchor("Project · "+project,ctx.link({project,view:"settings",tab:"team"}),"pill"+(personal?"":" pill--on")));
  scopes.append(anchor("My account",ctx.link({view:"settings",tab:"appearance"}),"pill"+(personal?" pill--on":"")));
  for(const t of personal?["machines","agents","defaults","appearance","security"]:["team","work","rules","chain","people"]){
    const a=anchor(tabs[t],ctx.link({view:"settings",project:ctx.project,tab:t}),"tab"+(ctx.tab===t?" tab--on":""));
    if(ctx.tab===t)a.setAttribute("aria-current","page");nav.append(a);
  }
  root.append(scopes,nav);
  if(ctx.tab==="appearance")root.append(el("section","panel",el("h2","h3","Colour scheme"),swatches()));
  if(ctx.tab==="security")root.append(await security(ctx));
  if(ctx.tab==="machines")root.append(await machineSettings(ctx));
  if(ctx.tab==="agents")root.append(await agentsSettings(ctx));
  if(ctx.tab==="team"){
    const [configuration,seats,authors,links]=await Promise.all([projectTeamSettings(ctx),team(ctx),repositoryAuthors(ctx),repoLinks(ctx)]);
    root.append(configuration,links,authors,seats);
  }
  if(ctx.tab==="work")root.append(await workSettings(ctx));
  if(ctx.tab==="defaults")root.append(await globalDefaults(ctx));
  if(ctx.tab==="chain")root.append(await chainSettings(ctx));
  if(ctx.tab==="rules")root.append(await rulesSettings(ctx));
  if(ctx.tab==="people"){
    const {items}=await ctx.api(ctx.scope+"/members",{signal:ctx.readSignal});
    const panel=el("section","panel",el("h2","h3","People"));
    for(const p of items.filter(p=>p.kind==="human"))panel.append(el("div","spread",el("b","",p.name),el("span","note",[p.role,...p.roles||[]].filter(Boolean).join(" · "))));
    root.append(panel);
  }
  return root;
}
