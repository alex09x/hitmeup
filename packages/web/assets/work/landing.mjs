/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */
import {el,anchor,button} from "./ui.mjs";

// How an accepted Ticket lands, in the order the API lists the modes.
export const LANDING_MODES=[
  ["direct","Direct push"],
  ["pr_green","PR, land on green checks"],
  ["pr_person","PR, merged by a person"],
  ["branch","Branch only"],
];
export const DEFAULT_LANDING="direct";
export const landingName=mode=>(LANDING_MODES.find(([m])=>m===mode)||[null,mode||"Direct push"])[1];

// A select of the four modes, set to `mode`.
export function landingSelect(label,mode){
  const input=el("select","field");
  input.setAttribute("aria-label",label);
  for(const [value,text] of LANDING_MODES){const o=el("option","",text);o.value=value;input.append(o);}
  input.value=LANDING_MODES.some(([m])=>m===mode)?mode:DEFAULT_LANDING;
  return {input,node:el("label","stack",label,input)};
}

// Only web links of GitHub are shown as links.
const web=url=>typeof url==="string"&&/^https:\/\//i.test(url)?url:null;
const link=(text,url)=>{const a=anchor(text,url,"link");a.target="_blank";a.rel="noopener noreferrer";return a;};

// The accept control of a Ticket in a project with a GitHub link: the mode
// the project lands with is preselected, and the person may choose another
// for this Ticket. `send` posts the move to Accepted with the chosen mode.
export function acceptControl(label,projectMode,send){
  const mode=landingSelect("Landing mode for this Ticket",projectMode);
  const box=el("div","stack landing-choice",mode.node);
  box.append(button(label,"btn btn--primary",()=>send({to:"accepted",landing:mode.input.value})));
  return box;
}

// What a Ticket's landing through GitHub shows, in words: the PR it waits on,
// the branch it went to, why it came back and the note about the folder.
export function githubLines(t){
  const g=t?.github;
  if(!g)return [];
  const pr=g.pr_number===null||g.pr_number===undefined?"the pull request":"pull request #"+g.pr_number;
  const out=[];
  const prLink=web(g.pr_url)?link(pr[0].toUpperCase()+pr.slice(1),g.pr_url):null;
  const branchLink=web(g.branch_url)?link("Branch "+(g.branch||""),g.branch_url):null;
  if(g.state==="waiting"){
    const word=g.landing==="pr_green"?"Waiting for the GitHub checks on "+pr+". The Queue lands it when they are green."
      :g.landing==="pr_person"?"Waiting for a person to merge "+pr+" on GitHub."
      :"Waiting on GitHub: "+pr+".";
    out.push({kind:"state",text:word});
    if(prLink)out.push({kind:"link",node:prLink});
    if(branchLink)out.push({kind:"link",node:branchLink});
  }else if(g.state==="merged"){
    out.push({kind:"state",text:"Merged on GitHub: "+pr+"."});
    if(prLink)out.push({kind:"link",node:prLink});
  }else if(g.state==="branch"){
    out.push({kind:"state",text:"The commit is on its own branch"+(g.branch?" "+g.branch:"")+" and no pull request was opened. A person decides the rest."});
    if(branchLink)out.push({kind:"link",node:branchLink});
  }else if(g.state==="closed"||g.state==="red"||g.state==="conflict"){
    const head=g.state==="closed"?"Returned: "+pr+" was closed without a merge."
      :g.state==="red"?"Returned: a GitHub check failed on "+pr+"."
      :"Returned: a merge conflict on GitHub.";
    out.push({kind:"state",text:head+(g.why?" "+g.why:"")});
    if(prLink)out.push({kind:"link",node:prLink});
  }
  if(g.folder_note)out.push({kind:"note",text:"Working folder: "+g.folder_note});
  return out;
}

// The panel the lines make, or null when the Ticket has no GitHub landing.
export function githubPanel(t){
  const lines=githubLines(t);
  if(!lines.length)return null;
  const section=el("section","panel github-state",el("h2","h3","On GitHub"));
  for(const l of lines)section.append(l.kind==="link"?el("p","note",l.node):el("p",l.kind==="note"?"note folder-note":"bodytext github-state__text",l.text));
  section.dataset.key="On GitHub";
  return section;
}
