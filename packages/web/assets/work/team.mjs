/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */
import {el,anchor,button,errorBox} from "./ui.mjs";
import {routeText,offersText,machineText,showLimits,showHeld} from "./route-text.mjs";
import {trackFields,showKept} from "./form-drafts.mjs";
import {seatNotice} from "./owner-seat.mjs";

const roles=[["coordinator","Plans"],["builder","Builds"],["reviewer","Reviews"],["queue","Lands"]];
export function reported(p){return p?.tool&&p?.model?p.tool+" · "+p.model:"Not reported";}
function destination(ctx,obj){
  if(!obj?.request)return null;
  return anchor(obj.name,ctx.link({project:ctx.project,request:obj.request,ticket:obj.ticket}),"link");
}
function seat(ctx,s){
  const row=el("section","team-seat"+(s.unenrolled?" team-seat--quiet":""));
  row.dataset.key=s.key;
  row.append(el("div","row",anchor(s.agent,ctx.link({view:"agent",project:ctx.project,agent:s.agent}),"link"),
    el("span","chip",s.state),destination(ctx,s.current)));
  if(s.unenrolled)return row;
  for(const r of s.owner_seat||[])row.append(seatNotice(ctx,r));
  const info=el("dl","team-facts");
  const add=(label,value,foot)=>info.append(el("div","",el("dt","",label),el("dd","",value),foot?el("small","note",foot):null));
  add("Launch",s.method);
  if(s.branch)add("Base",s.branch);
  add(s.machine||!s.last?.machine?"Machine":"Machine at last Run",s.machine||s.last?.machine||"Not reported");
  if(s.method!=="Queue"){
    // A worker team's seat: Jev picks each Run's agent and model among the machine's agents; the
    // recipe it was set up with (its tool and family) decides nothing, so it is not shown.
    if(s.worker_managed)
      add("Tool and model","Chosen by Jev for each Run","Among the machine's agents (My account → Agents); a review runs on another family's model");
    else{
      const provider=s.provider||s.last?.provider;
      add(s.provider||!s.last?.provider?"Tool and model":"Tool and model at last Run",reported(provider),provider?"Reported by the machine":null);
      add("Model family",s.family||"Not recorded");
    }
    if(s.models?.length)add("Models it may choose",offersText(s.models),"List price per million tokens, input / output");
  }
  row.append(info);
  if(s.last){
    row.append(el("p","note","Last Run · ",destination(ctx,s.last.item), " · "+s.last.purpose+" · "+s.last.state,
      " · "+reported(s.last.provider)+" · "+(s.last.family||"family not recorded")));
    const model=routeText(s.last.route);
    if(model)row.append(el("p","note","Model of the last Run · "+model));
  }else if(s.last_item)row.append(el("p","note","Last Queue activity · ",destination(ctx,s.last_item)));
  else if(s.last_report)row.append(el("p","note","Last report · "+(s.last_report.note||(s.last_report.ok?"Answered":"Run failed"))));
  return row;
}
const quote=value=>"'"+String(value).replaceAll("'","'\\''")+"'";
export function localCommands(project,name,method,repo,profile,device,family){
  const cli="hmu -p "+quote(project),address=quote(project+"/"+name);
  const agent=quote(name),as="hmu --as "+address;
  const work=["coordinator","builder","reviewer"].includes(method);
  const commands=[cli+" agent new "+agent+(work?" --roles "+method:""),"hmu agent enroll "+address];
  if(work){
    if(!device||!repo||!profile||!family)return commands.join("\n");
    commands.push(cli+" runner allow "+agent+" --device "+quote(device)+" --family "+quote(family),
      "# Write the local runner policy now, before either runner trust command.",
      as+" runner trust repo "+quote(repo),as+" runner trust profile "+quote(profile),as+" runner"+(method==="coordinator"?" --shape":""));
  }else if(method==="queue"){if(device&&repo)commands.push(cli+" queue enroll "+agent+" --device "+quote(device)+" --repo "+quote(repo),as+" queue");}
  else commands.push(as+" host");
  return commands.join("\n");
}
function addAgent(ctx){
  const details=el("details","panel",el("summary","h3","Add an agent"));
  details.dataset.action="local-commands";
  const name=el("input","field");name.placeholder="Agent name";name.setAttribute("aria-label","New agent name");
  const method=el("select","field");method.setAttribute("aria-label","Work role");
  for(const [v,text] of roles)method.add(new Option(text,v));
  const fields=["Device ID","Repository","Check profile","Model family"].map(label=>{
    const f=el("input","field");f.placeholder=label;f.setAttribute("aria-label",label);f.oninput=update;return f;
  });
  const [device,repo,profile,family]=fields;
  const commands=el("pre","work-text mono"),note=el("p","note","Enroll on the target machine. A project admin grants the role and approves the device. Enter the enrollment's device ID and project bindings for the remaining commands. Write the local policy before starting the worker.");
  function update(){
    for(const f of fields)f.hidden=method.value==="queue"&&(f===profile||f===family);
    commands.textContent=name.value.trim()?localCommands(ctx.project,name.value.trim(),method.value,repo.value.trim(),profile.value.trim(),device.value.trim(),family.value.trim()):"";
  }
  name.oninput=method.onchange=update;
  details.append(el("div","row",name,method),note,el("div","team-facts",...fields),commands);
  // The new agent and its bindings are a draft until the person leaves.
  const kept=trackFields({key:JSON.stringify(["add-agent",ctx.project]),label:"New agent",
    fields:{name,method,device,repo,profile,family},signal:ctx.signal,onRestore:()=>{details.open=true;update();}});
  if(kept)showKept(kept);
  return details;
}
function checkProfiles(profiles){
  const panel=el("details","panel",el("summary","h3","Check profiles"));
  panel.dataset.key="check-profiles:"+JSON.stringify(profiles);
  for(const profile of profiles){
    const list=el("ul","");
    for(const [position,argv] of profile.checks.entries()){
      const marker=profile.full_only?.includes(position)?el("span","note"," · Full test only"):null;
      list.append(el("li","",el("code","mono",argv.map(quote).join(" ")),marker));
    }
    panel.append(el("h3","h3",profile.name+" · revision "+profile.rev),
      profile.checks.length?list:el("p","note","No checks."));
  }
  return panel;
}
export async function team(ctx){
  const data=await ctx.api(ctx.scope+"/team",{signal:ctx.readSignal});
  const root=el("div","settings-stack");
  const group=el("select","field");group.setAttribute("aria-label","Planning group");
  for(const p of data.places)group.add(new Option("#"+p.name,p.name));
  const key="hmu.team.group."+ctx.project;
  let saved;try{saved=sessionStorage.getItem(key);}catch{}
  const first=data.places.find(p=>p.name===saved)||data.places.find(p=>p.planner)||data.places[0];
  if(first)group.value=first.name;
  const hint=el("span","note");
  const say=()=>{const p=data.places.find(v=>v.name===group.value);hint.textContent=p?(p.planner?"A Coordinator can take Requests in #":"No agent plans in #")+p.name+".":"No work group is available.";};
  group.onchange=()=>{try{sessionStorage.setItem(key,group.value);}catch{}say();};
  const planning=el("div","row",group,hint);planning.dataset.key="planning:"+JSON.stringify(data.places);
  say();root.append(planning);
  // Providers a machine holds back at its threshold: they go at the reset time.
  const held=el("div","stack team-held");held.dataset.key="held";
  showHeld(held,data.held,"note team-held-note");root.append(held);
  // Each machine of the team: how many agents work now, and its limits.
  for(const m of data.machines||[]){
    const line=el("p","note team-machine",machineText(m));line.dataset.key="machine:"+JSON.stringify(m);root.append(line);
    // Under the machine: the weekly limit of each provider, in the viewer's zone.
    const limits=el("div","team-limits");limits.dataset.key="limits:"+JSON.stringify([m.limits||[],m.budgets||[]]);
    showLimits(limits,m.limits,"note team-limit",Date.now,m.budgets);
    root.append(limits);
  }
  for(const [role,label] of roles){
    const rows=data.seats.filter(s=>s.role===role).sort((a,b)=>Number(!!a.unenrolled)-Number(!!b.unenrolled));
    const card=el("section","panel team-role",el("h2","h3",role==="queue"&&rows.length===1?"Lands on "+rows[0].branch:label));
    card.dataset.key=role;
    if(!rows.length)card.append(el("p","note","No seat for this role."));
    for(const s of rows)card.append(seat(ctx,s));
    root.append(card);
  }
  if(data.profiles?.length)root.append(checkProfiles(data.profiles));
  root.append(addAgent(ctx));return root;
}

export async function agent(ctx){
  const path=ctx.scope+"/agents/"+encodeURIComponent(ctx.agent);
  const v=await ctx.api(path,{signal:ctx.readSignal}),root=el("section","board-view");
  root.append(anchor("← Team",ctx.link({view:"settings",project:ctx.project,tab:"team"}),"back"),
    el("h1","h1",v.name),el("p","note",[v.kind,...v.roles,v.paused?"Paused":null].filter(Boolean).join(" · ")));
  const summary=el("div","panel",el("h2","h3","Agent"),el("p","","Owner · "+(v.owner?.name||"Not shown")),
    el("p","","Wake policy · "+(Array.isArray(v.wake_from)?v.wake_from.join(", ")||"Nobody":v.wake_from||"Not reported")));
  if(v.about)summary.append(el("p","",v.about));
  root.append(summary);
  if(v.runtime){
    const runtime=el("section","panel",el("h2","h3","Runtime"));
    for(const r of v.runtime.runners?.length?v.runtime.runners:[v.runtime.last].filter(Boolean))
      runtime.append(el("p","",[v.runtime.present?r.state:"Last known",r.machine,r.provider?reported(r.provider)+" (reported by the machine)":r.program].filter(Boolean).join(" · ")));
    root.append(runtime);
  }
  if(v.can_manage){
    const result=await ctx.api(path+"/devices",{signal:ctx.readSignal});
    const devices=el("section","panel",el("h2","h3","Devices"));
    for(const d of result.items||[]){
      let status="Never seen";
      if(d.revoked_at)status="Revoked";
      else if(d.last_seen_at)status="Last seen "+new Date(d.last_seen_at).toLocaleString();
      devices.append(el("p","",d.name+" · "+status));
    }
    if(!result.items?.length)devices.append(el("p","note","No enrolled devices."));
    const msg=el("div","note"),b=button(v.paused?"Resume agent":"Pause agent","btn btn--line",async()=>{
      b.disabled=true;
      try{await ctx.api(path+(v.paused?"/resume":"/pause"),{method:"POST",body:{},signal:ctx.signal});await ctx.refresh();}
      catch(e){if(!ctx.signal.aborted){msg.replaceChildren(errorBox(e));b.disabled=false;}}
    });
    const actions=el("div","row",b,msg);actions.dataset.action=String(v.paused);root.append(devices,actions);
  }
  return root;
}
