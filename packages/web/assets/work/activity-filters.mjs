/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

import {el} from "./ui.mjs";
import {row,noteRow} from "./activity-rows.mjs";

// The filter bar with the counts, the flat list of one kind of action, and
// the files the agent changed.

/** The bar: a button per filter with its count; `chosen` is pressed. */
export function filterBar(filters,chosen,choose){
  const bar=el("div","act-filters");
  bar.setAttribute("role","group");bar.setAttribute("aria-label","Show");
  for(const f of filters){
    const b=el("button","act-filter"+(f.key===chosen?" is-on":""),f.label,el("span","act-filter__n mono",String(f.count)));
    b.type="button";b.dataset.key="f-"+f.key;b.dataset.filter=f.key;
    b.setAttribute("aria-pressed",String(f.key===chosen));
    b.addEventListener("click",()=>choose(f.key));
    bar.append(b);
  }
  return bar;
}

/** The actions of one filter, oldest first, each with its time. */
export function flatList(marks,start){
  if(!marks.length)return el("p","act-empty","Nothing of this kind in this Run.");
  const box=el("div","act-rows act-flat");
  for(const m of marks)box.append(m.kind==="note"?noteRow(m,start):row(m.row,start,"f"+m.n));
  return box;
}

/** "Files changed": each file once, with how often it was edited. */
export function changedFiles(files){
  if(!files.length)return null;
  const list=el("ul","act-files__list mono",...files.map(f=>{
    const li=el("li","",el("span","act-place",f.place),el("span","act-name",f.name),f.edits>1?el("span","act-files__n","×"+f.edits):null);
    li.title=f.path;li.dataset.key="file-"+f.path;
    return li;
  }));
  const box=el("section","act-files",el("h4","act-files__h","Files changed",el("span","act-files__c mono",String(files.length))),list);
  box.dataset.key="files";
  return box;
}
