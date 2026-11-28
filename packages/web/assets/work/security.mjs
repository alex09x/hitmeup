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
import {createPasskey} from "./webauthn.mjs";
import {addSource} from "./draft-store.mjs";
import {trackFields,showKept} from "./form-drafts.mjs";
// Plaintext codes live only in this signed-in page session, including while a
// rotation finishes after navigation. Never persist them in browser storage.
const sessions=new WeakMap();
function account(signal){
  let state=sessions.get(signal);
  if(!state){
    state={codes:[],busy:false,pending:false,listeners:new Set()};sessions.set(signal,state);
    // Shown codes and a change under way hold a reload; codes are never kept.
    addSource({dirty:()=>state.busy||state.pending||state.codes.length>0,save:()=>[],
      blockers:()=>state.pending?["Идёт выпуск новых кодов восстановления. Дождитесь его конца."]:
        state.codes.length?["На экране показаны коды восстановления. Сохраните их и нажмите «Hide codes»."]:
        state.busy?["Идёт изменение настроек безопасности. Дождитесь его конца."]:[]},signal);
    signal.addEventListener("abort",()=>{state.codes=[];state.listeners.clear();sessions.delete(signal);},{once:true});
  }
  return state;
}
export async function security(ctx){
  const sessionSignal=ctx.sessionSignal||ctx.signal,state=account(sessionSignal);
  const keys=await ctx.api("/me/passkeys",{signal:ctx.readSignal});
  const root=el("div","settings-stack"),note=el("div","note"),list=el("div","panel",el("h2","h3","Passkeys"));
  note.setAttribute("role","status");
  const changed=()=>{for(const render of state.listeners)render();};
  async function act(fn){
    if(state.busy||ctx.signal.aborted||sessionSignal.aborted)return;
    state.busy=true;changed();
    try{await fn();}catch(e){if(!ctx.signal.aborted)note.replaceChildren(errorBox(e));}
    finally{state.busy=false;changed();}
  }
  for(const key of keys.items){
    list.append(el("div","spread",el("div","stack",el("b","",key.name||"Passkey"),
      el("span","note",key.last_used_at?"Last used "+new Date(key.last_used_at).toLocaleString():"Never used")),
      button("Remove","btn btn--line",()=>act(async()=>{
        if(!confirm("Remove this passkey from your account?"))return;
        await ctx.api("/me/passkeys/"+encodeURIComponent(key.id),{method:"DELETE",signal:ctx.signal});await ctx.refresh();
      }))));
  }
  const label=el("input","field");label.placeholder="Passkey name";label.setAttribute("aria-label","Passkey name");
  list.append(el("div","row",label,button("Add a passkey","btn btn--line",()=>act(async()=>{
    const begin=await ctx.api("/me/passkeys/begin",{method:"POST",body:{},signal:ctx.signal});
    const credential=await createPasskey(begin.options,ctx.signal);
    await ctx.api("/me/passkeys/finish",{method:"POST",body:{ceremony_id:begin.ceremony_id,credential,name:label.value.trim()||null},signal:ctx.signal});
    await ctx.refresh();
  }))));
  // A typed passkey name is a form draft: it holds the automatic reload and
  // comes back after the button reloads the page.
  const kept=trackFields({key:"passkey-name",label:"Имя ключа доступа",fields:{name:label},signal:ctx.signal});
  if(kept)showKept(kept);
  const codes=el("div","stack"),count=el("p","note",String(keys.unused_recovery_codes)+" unused recovery codes");
  function render(){
    for(const b of root.querySelectorAll("button"))b.disabled=state.busy;
    if(state.pending){codes.replaceChildren(el("p","note","Making recovery codes. Return to Security to collect them if you leave this screen."));return;}
    if(!state.codes.length){codes.replaceChildren();return;}
    count.textContent=state.codes.length+" unused recovery codes";
    codes.replaceChildren(el("p","","Keep these codes somewhere private. They are shown once. They stay here until you hide them or end this page session."),
      el("pre","mono",state.codes.join("\n")),button("Hide codes","btn btn--line",()=>{if(!state.busy){state.codes=[];changed();}}));
  }
  state.listeners.add(render);
  ctx.signal.addEventListener("abort",()=>state.listeners.delete(render),{once:true});
  const recovery=el("section","panel",el("h2","h3","Recovery codes"),count,
    button("Make new recovery codes","btn btn--line",()=>act(async()=>{
      if(!confirm((state.codes.length?"You still have newly issued codes displayed here. ":"")+"Replace your current recovery codes? They stop working as soon as the new codes are issued. Keep this page open until the replacement finishes; you can return to Security to collect it."))return;
      state.pending=true;changed();
      try{
        const result=await ctx.api("/me/recovery-codes",{method:"POST",body:{},signal:sessionSignal});
        if(!sessionSignal.aborted)state.codes=result.recovery_codes;
      }finally{state.pending=false;changed();}
    })),codes);
  root.append(list,recovery,el("section","panel",el("h2","h3","Device approval"),
    el("p","note","Use the code shown by the device and check its details before approving."),
    anchor("Review a device code","/device","btn btn--line")),note);
  render();return root;
}
