/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */
import {el,button,errorBox,field} from "./ui.mjs";
import {landingSelect,landingName} from "./landing.mjs";

// The body of a link change from the form: an empty field clears it.
export function linkBody(github,folder,landing){
  return {github:github.trim()||null,folder:folder.trim()||null,landing};
}

// One repository binding: its GitHub link, working folder and landing mode.
// An owner or admin changes them at any time; others see the link and mode
// (the folder is a path on the owner's machine: the server leaves it out).
export function repoLinkForm(ctx,project,repo,mayEdit){
  const root=el("section","panel repo-link",el("h2","h3","Repository · "+repo.name));
  root.dataset.repoLink=repo.name;
  const facts=el("div","stack",
    el("p","note","GitHub repository · "+(repo.github||"not linked")),
    ...(mayEdit?[el("p","note","Folder · "+(repo.folder||"none"))]:[]),
    el("p","note","Landing mode · "+landingName(repo.landing)));
  root.append(facts);
  if(!mayEdit)return root;
  const github=field("GitHub repository",repo.github||""),folder=field("Folder on the machine",repo.folder||"");
  const mode=landingSelect("Landing mode",repo.landing);
  const note=el("p","note");note.setAttribute("role","status");
  const form=el("form","stack",github.node,folder.node,mode.node);
  let saving=false;
  const save=button("Save repository settings","btn btn--primary",async()=>{
    if(saving)return;
    saving=true;save.disabled=true;
    try{
      await ctx.api("/projects/"+encodeURIComponent(project)+"/repos/"+encodeURIComponent(repo.name)+"/link",
        {method:"PUT",signal:ctx.signal,body:linkBody(github.input.value,folder.input.value,mode.input.value)});
      note.textContent="Repository settings saved.";
      if(ctx.refresh)await ctx.refresh();
    }catch(e){if(!ctx.signal?.aborted)note.replaceChildren(errorBox(e));}
    finally{saving=false;save.disabled=false;}
  });
  form.addEventListener("submit",e=>{e.preventDefault();save.click();});
  form.append(save,note);root.append(form);
  return root;
}

// The repository panels of the project settings. A project that has no
// GitHub link shows an admin the same form, to switch it to one; anyone else
// sees only a binding that has a link.
export async function repoLinks(ctx){
  const root=el("section","stack");
  const mayEdit=ctx.role==="owner"||ctx.role==="admin";
  try{
    const data=await ctx.api(ctx.scope+"/repos",{signal:ctx.readSignal||ctx.signal});
    for(const repo of data.items||[])if(mayEdit||repo.github)root.append(repoLinkForm(ctx,ctx.project,repo,mayEdit));
  }catch(e){if(!ctx.signal?.aborted)root.append(errorBox(e));}
  return root;
}
