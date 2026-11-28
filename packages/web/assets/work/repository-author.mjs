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
import {trackFields,showKept} from "./form-drafts.mjs";

export function authorFields(author) {
  const name=field("Git author name",author?.name||""), email=field("Git author email",author?.email||"");
  name.input.required=true;email.input.required=true;email.input.type="email";
  return {name,email,value(){
    const n=name.input.value.trim(),e=email.input.value.trim();
    return n && /^[^\s@<>]+@[^\s@<>]+$/u.test(e) ? {name:n,email:e} : null;
  }};
}

export function authorForm(ctx,project,repo) {
  const fields=authorFields(repo.author), note=el("p","note");
  note.setAttribute("role","status");
  const form=el("form","stack",el("h3","h3","Git author · "+repo.name),fields.name.node,fields.email.node);
  let saving=false;
  const save=button("Save Git author","btn btn--primary",async()=>{
    if(save.disabled)return;
    const author=fields.value();
    if(!author){note.textContent="Enter the Git author’s name and email.";return;}
    save.disabled=saving=true;
    try{
      await ctx.api("/projects/"+encodeURIComponent(project)+"/repos/"+encodeURIComponent(repo.name)+"/author",
        {method:"PUT",signal:ctx.signal,body:{url:repo.url,base:repo.base,author}});
      note.textContent="Git author saved.";
      if(ctx.refresh)await ctx.refresh();
    }catch(e){if(!ctx.signal?.aborted)note.replaceChildren(errorBox(e));}
    finally{save.disabled=saving=false;}
  });
  form.dataset.repoAuthor=repo.name;
  form.addEventListener("submit",e=>{e.preventDefault();save.click();});
  form.append(save,note);
  // A changed author is a draft of this repository binding, as the server
  // gave it: a binding changed since then shows the draft for copying. Only
  // an owner sees this form.
  const kept=trackFields({key:JSON.stringify(["author",project,repo.name]),label:"Git author · "+repo.name,
    fields:{name:fields.name.input,email:fields.email.input},signal:ctx.signal,
    rev:JSON.stringify([repo.url??null,repo.base??null,repo.author?.name??null,repo.author?.email??null]),
    project,roles:["owner"],
    blocker:()=>saving?"The repository author of "+repo.name+" is being saved. Wait until it ends.":null});
  if(kept)showKept(kept);
  return form;
}

export async function repositoryAuthors(ctx) {
  const root=el("section","stack");
  if(ctx.role!=="owner")return root;
  try{
    const data=await ctx.api(ctx.scope+"/repos",{signal:ctx.readSignal||ctx.signal});
    for(const repo of data.items||[])root.append(authorForm(ctx,ctx.project,repo));
  }catch(e){if(!ctx.signal?.aborted)root.append(errorBox(e));}
  return root;
}
