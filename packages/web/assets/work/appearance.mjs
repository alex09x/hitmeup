/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */
import {el,button,pref,save} from "./ui.mjs";
export const themes=["paper","mist","graphite","midnight","carbon"];
const display=s=>s[0].toUpperCase()+s.slice(1);
export function choose(scheme){
  if(!themes.includes(scheme))return;
  document.body.dataset.scheme=scheme;save("theme",scheme);
  for(const b of document.querySelectorAll("[data-theme-value]"))
    b.setAttribute("aria-pressed",String(b.dataset.themeValue===scheme));
}
export function swatches(){
  const group=el("div","row theme-swatches");group.setAttribute("role","group");group.setAttribute("aria-label","Colour scheme");
  for(const scheme of themes){
    const b=button("","btn btn--line",()=>{choose(scheme);const pop=b.closest("details");if(pop){pop.open=false;pop.querySelector("summary")?.focus();}});
    b.dataset.themeValue=scheme;b.setAttribute("aria-pressed",String(document.body.dataset.scheme===scheme));
    b.append(el("i","swatch sw-"+scheme),display(scheme));group.append(b);
  }
  return group;
}
export function initAppearance(){
  const saved=pref("theme","paper");
  document.body.dataset.scheme=themes.includes(saved)?saved:"paper";
  document.getElementById("theme").append(swatches());
}
