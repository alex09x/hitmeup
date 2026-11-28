/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */
import {el, button} from "./ui.mjs";
import {uploadFile, MAX_FILES, MAX_FILE_BYTES} from "./chat-files.mjs";
import {addSource, claim, dropSaved, here, park, take, savedDrafts} from "./draft-store.mjs";
import {keptNote, showKept, dropNotes} from "./form-drafts.mjs";
import {keepSendProjects} from "./pending-sends.mjs";

const visits = new WeakMap();
const drafts = new Map();
// Open message editors and message actions of the chats on screen.
const editors = new Set<any>();
// The project and principal of a kept edit, from its key.
function editOwner(d){
  try{const [,project,user]=JSON.parse(d.key);return JSON.stringify([project,user]);}catch{return "";}
}
export function keepDraftProjects(projects){
  const allowed=new Set(projects.map(p=>JSON.stringify([p.name,p.principal_id])));
  for(const [key,state] of drafts)if(!allowed.has(JSON.stringify([state.project,state.user])))drafts.delete(key);
  // Kept chat messages and edits go too, also those shown for copying.
  const denied=d=>(d.kind==="chat"&&!allowed.has(JSON.stringify([d.data?.project,d.data?.user])))||
    (d.kind==="edit"&&!allowed.has(editOwner(d)));
  dropSaved(denied);dropNotes(denied);
  keepSendProjects(name=>projects.some(p=>p.name===name));
}
/// The messages of this chat screen with a kept edit not yet back in place.
export function keptEditIds(ctx){
  const owner=JSON.stringify([ctx.scope,ctx.project,ctx.user]),screen=here();
  return savedDrafts().filter(d=>d.kind==="edit"&&d.path===screen).flatMap(d=>{
    try{const [scope,project,user,id]=JSON.parse(d.key);return JSON.stringify([scope,project,user])===owner?[id]:[];}
    catch{return [];}
  });
}
export function keepDraftChats(ctx,items){
  const denied=new Set(items.filter(chat=>chat.may_post===false).map(chat=>chat.kind==="dm"?chat.id:chat.ref));
  for(const [key,state] of drafts)if(state.project===ctx.project&&state.user===ctx.user&&
      denied.has(state.address))drafts.delete(key);
  const closed=d=>d.kind==="chat"&&d.data?.project===ctx.project&&d.data?.user===ctx.user&&denied.has(d.data?.address);
  dropSaved(closed);dropNotes(closed);
}
// Every chat draft counts, also of chats that are not on screen. Attached
// files cannot be kept over a reload: they are sent or removed first.
addSource({
  dirty: () => [...drafts.values()].some(s => s.text.trim() || s.files.length || s.busy || s.pending) ||
    [...editors].some(e => e.live() && e.holds()),
  blockers: () => [
    ...[...drafts.values()].flatMap(s => {
      const where = s.address + " (проект " + s.project + ")";
      if (s.busy) return ["Идёт отправка сообщения в чат " + where + ". Дождитесь её конца."];
      if (s.pending) return ["Результат отправки сообщения в чат " + where + " неизвестен. Нажмите «Retry send» в этом чате."];
      if (s.files.length) return ["В чате " + where + " есть прикреплённые неотправленные файлы. Отправьте их или уберите."];
      return [];
    }),
    ...[...editors].filter(e => e.live()).flatMap(e => e.blocker() || []),
  ],
  save: () => [
    ...[...drafts].filter(([, s]) => s.text.trim()).map(([slot, s]) => ({kind: "chat", key: slot, path: s.path || "",
      label: "Сообщение в чат " + s.address, text: s.text,
      data: {project: s.project, user: s.user, address: s.address, text: s.text}})),
    ...[...editors].filter(e => e.live() && e.editing()).map(e => e.save()),
  ],
});
export function clearChatDrafts(){drafts.clear();editors.clear();}
const uncertain = error => !error.status || error.status >= 500 || error.status === 408;
const identity = ctx => JSON.stringify([ctx.scope, ctx.project, ctx.user]);

/// The kept chat drafts of this screen that found no composer, while their
/// chat still lets this principal post: shown for copying, never sent.
/// `items` are the chats the server lists now; `mayStart` allows a draft of a
/// direct message not created yet.
export function showUnplacedChats(ctx, items, mayStart) {
  const open = new Set(items.filter(c => c.may_post !== false).map(c => c.kind === "dm" ? c.id : c.ref));
  const mine = d => d.kind === "chat" && d.path === here() && d.data?.project === ctx.project && d.data?.user === ctx.user;
  const allowed = d => open.has(d.data?.address) || (mayStart && String(d.data?.address).startsWith("dm:@"));
  for (const draft of take(d => mine(d) && allowed(d))) showKept(keptNote(draft, "missing"));
}

export function composer(ctx, {address, replyTo, key, onSent, former}) {
  const owner = identity(ctx), slot = JSON.stringify([owner, address, replyTo?.id ?? replyTo, key]);
  const previous=visits.get(ctx.signal);
  if(previous)previous.active=false;
  const view={active:true};
  visits.set(ctx.signal,view);
  // A draft kept over a reload comes back only into a composer the chat
  // still gives to the same account, project and principal. A new direct
  // message created since then takes the draft written to its address.
  const formerSlot = former ? JSON.stringify([owner, former.address, replyTo?.id ?? replyTo, former.key]) : "";
  const kept=drafts.has(slot)?undefined:(claim("chat",slot)??(formerSlot&&!drafts.has(formerSlot)?claim("chat",formerSlot):undefined));
  const state=drafts.get(slot)||{project:ctx.project,user:ctx.user,address,text:kept?.data?.text||"",files:[],busy:false,pending:null,notice:"",path:here()};
  drafts.set(slot,state);
  const alive=()=>view.active&&!ctx.signal.aborted&&identity(ctx)===owner&&drafts.get(slot)===state;
  ctx.signal.addEventListener("abort",()=>{
    view.active=false;
    if(state.view===view)state.repaint=null;
    if(!state.busy&&!state.pending&&!state.text&&!state.files.length&&drafts.get(slot)===state)drafts.delete(slot);
  },{once:true});
  const box = el("form", "chat-composer-form"), area = el("textarea", "field"), files = el("input", "field");
  const list = el("div", "stack"), notice = el("p", "note");
  notice.setAttribute("role", "status"); area.setAttribute("aria-label", replyTo ? "Reply" : "Message");
  area.value = state.text; files.type = "file"; files.multiple = true; files.setAttribute("aria-label", "Attach files");
  area.placeholder=replyTo?"Write a reply…":"Write a message. Use @name to call an agent.";
  area.rows=2;files.hidden=true;
  const attach=button("Attach","btn btn--line",()=>files.click());
  const send = button("Send", "btn btn--primary", () => void submit());
  area.onkeydown=e=>{if(e.key==="Enter"&&!e.shiftKey&&!e.isComposing){e.preventDefault();void submit();}};
  function paint() {
    area.disabled = files.disabled = attach.disabled = state.busy || !!state.pending || !alive();
    send.disabled = state.busy || !alive() || (!state.pending && !state.text.trim());
    send.textContent = state.pending ? "Retry send" : "Send"; notice.textContent = state.notice;
    list.replaceChildren(...state.files.map(file => el("div", "row", el("span", "note", file.name),
      button("Remove " + file.name, "btn btn--line", () => {
        if (!alive() || state.busy || state.pending) return;
        state.files = state.files.filter(f => f !== file); paint();
      }))));
  }
  area.oninput = () => { if (alive() && !state.busy && !state.pending) {state.text = area.value;state.notice="";paint();} };
  files.onchange = () => {
    if (!alive() || state.busy || state.pending) return;
    const chosen = Array.from(files.files || []);
    if (chosen.length + state.files.length > MAX_FILES || chosen.some(f => f.size > MAX_FILE_BYTES)) state.notice = "Choose at most 10 files, each no larger than 50 MiB.";
    else {state.files.push(...chosen); state.notice = "";}
    files.value = ""; paint();
  };
  async function submit() {
    if (!alive() || state.busy || (!state.pending && !state.text.trim())) return;
    state.busy = true; state.notice = "Sending…"; paint();
    let receipt;
    try {
      if (!state.pending) {
        const attachments = [];
        for (const [index,file] of state.files.entries()) {state.notice=`Uploading ${index+1} of ${state.files.length}: ${file.name}`;paint();attachments.push(await uploadFile(ctx, file)); if (!alive()) return;}
        state.pending = {key: crypto.randomUUID(), body: {chat: address, body: state.text,
          ...(replyTo ? {reply_to: replyTo.id ?? replyTo} : {}), attachments}};
      }
      const op = state.pending;
      receipt = await ctx.api(ctx.scope + "/messages", {method: "POST", key: op.key, body: structuredClone(op.body), signal: ctx.signal});
      if (drafts.get(slot)!==state || state.pending !== op) return;
      state.pending = null; state.text = ""; state.files = []; area.value = "";
      state.notice = receipt.status === "proposed" || receipt.proposed || receipt.proposal ? "Proposed. The chat’s keeper decides whether it is posted." : "Sent.";
    } catch (error) {
      if (drafts.get(slot)!==state) return;
      if (state.pending && uncertain(error)) state.notice = "Delivery uncertain. Retry the same send before editing.";
      else {state.pending = null; state.notice = error.message || "Could not send. Your draft is kept.";}
    } finally {state.busy = false; state.repaint?.();}
    if (receipt && alive()) {
      try {await onSent?.(receipt);} catch {if (alive()) {state.notice += " Refresh to see the latest messages."; paint();}}
    }
  }
  box.onsubmit = event => {event.preventDefault(); void submit();};
  state.view=view;state.repaint=()=>{if(alive()){area.value=state.text;paint();}};
  box.append(area,files,list,el("div","chat-compose__actions",attach,send),notice);paint();return box;
}

export function messageActions(ctx, msg, {onReply, onChanged, canPost, canPin = false, wake = false, canModerate = false}) {
  const owner = identity(ctx), alive = () => !ctx.signal.aborted && identity(ctx) === owner;
  const box = el("div", "chat-actions row"), notice = el("p", "note"), controls = [];
  notice.setAttribute("role", "status");
  const path = ctx.scope + "/messages/" + encodeURIComponent(msg.id), own = !!ctx.user && msg.from?.id === ctx.user;
  let busy = false, pending = null, editing = false;
  let closeEditor = null, editor = null, original = "", keptText = null;
  // The revision of the message an edit is written for: its text and when it
  // was last edited, so that a text edited and then changed back still counts
  // as another revision.
  const revision = msg.edited_at ?? null;
  Object.defineProperty(box,"retainAction",{get:()=>busy||!!pending||editing||keptText?.isConnected===true});
  // An open editor or a kept text stays in view, also where the actions of a
  // message are folded away (a narrow screen).
  const showOpen = () => {if (editing || keptText?.isConnected) box.dataset.open = "true"; else delete box.dataset.open;};
  const editKey = JSON.stringify([ctx.scope, ctx.project, ctx.user, msg.id]), screen = here();
  const entry = {
    live: () => !ctx.signal.aborted && box.isConnected !== false,
    editing: () => editing,
    holds: () => editing || busy || !!pending,
    blocker: () => busy ? "Идёт сохранение действия с сообщением. Дождитесь его конца."
      : pending ? "Результат действия с сообщением неизвестен. Нажмите «Retry action» у этого сообщения." : null,
    save: () => ({kind: "edit", key: editKey, path: screen, label: "Правка сообщения", text: editor?.value || "",
      data: {body: editor?.value || "", original, revision}}),
  };
  editors.add(entry);
  // An editor left open on a screen the person left waits for that screen.
  ctx.signal.addEventListener("abort", () => {if (editors.delete(entry) && editing) park([entry.save()]);}, {once: true});
  function add(label, action) {const node = button(label, "btn btn--line", action); controls.push(node); box.append(node); return node;}
  function paint() {for (const control of controls) control.disabled = busy || !!pending || !alive();}
  async function run(suffix, method, body, label) {
    if (!alive() || busy) return;
    const op = pending || {path: suffix, method, body: structuredClone(body), key: crypto.randomUUID(), label};
    busy = true; notice.textContent = "Saving…"; paint();
    try {
      await ctx.api(op.path, {method: op.method, body: structuredClone(op.body), key: op.key, signal: ctx.signal});
      pending = null; if (!alive()) return;
      if(op.method==="PATCH")closeEditor?.();
      notice.textContent = op.label;
      try {await onChanged?.();} catch {notice.textContent += " Refresh to see the change.";}
    } catch (error) {
      if (!alive()) return;
      pending = uncertain(error) ? op : null;
      notice.textContent = pending ? "Result uncertain. Retry the same action." : error.message;
    } finally {busy = false; if (alive()) {paint(); retry.hidden = !pending; retry.disabled = !pending;}}
  }
  if (canPost && !msg.deleted) add("Reply", () => {if (alive() && !busy && !pending) onReply(msg);});
  if (canPin && !msg.deleted) add(msg.pinned ? "Unpin" : "Pin", () => void run(path + "/pin", msg.pinned ? "DELETE" : "PUT", undefined, msg.pinned ? "Unpinned." : "Pinned."));
  if (own && !msg.deleted) add("Edit", () => openEditor());
  function openEditor(text?: string) {
    if (!alive() || busy || pending || editing) return;
    editing=true;original=msg.body || "";
    editor = el("textarea", "field"); editor.value = text ?? original; editor.setAttribute("aria-label", "Edit message");
    const save = button("Save edit", "btn btn--primary", () => {if (editor.value.trim()) void run(path, "PATCH", {body: editor.value}, "Edited.");});
    const cancel = button("Cancel edit", "btn btn--line", () => {if(!busy&&!pending)closeEditor?.();});
    closeEditor=()=>{
      editing=false;
      for(const node of [editor,save,cancel]){node.remove();const i=controls.indexOf(node);if(i>=0)controls.splice(i,1);}
      closeEditor=null;editor=null;showOpen();
    };
    box.append(editor, save, cancel); controls.push(editor, save, cancel);showOpen();
  }
  if ((own || canModerate) && !msg.deleted) add("Delete", () => {
    if (alive() && !busy && !pending && globalThis.confirm("Delete this message?")) void run(path, "DELETE", undefined, "Deleted.");
  });
  if (wake === true) add("Done for me", () => void run(ctx.scope + "/deliveries/" + encodeURIComponent(msg.id) + "/ack", "POST", {}, "Acknowledged."));
  if (own || msg.can_trace === true || ctx.audit === true) add("Who got it", async () => {
    if (!alive() || busy || pending) return;
    busy = true; paint();
    try {const trace = await ctx.api(path + "/trace", {signal: ctx.signal}); if (alive()) notice.textContent = trace.items?.map(row=>[row.recipient?.name||row.recipient?.id||"Unknown recipient",row.attention==="wake"?"wake":"quiet",row.state].filter(Boolean).join(" · ")).join("\n")||"No delivery recorded.";}
    catch (error) {if (alive()) notice.textContent = error.message;}
    finally {busy = false; if (alive()) paint();}
  });
  const retry = button("Retry action", "btn btn--line", () => {if (pending) void run(pending.path, pending.method, pending.body, pending.label);});
  retry.hidden = retry.disabled = true; box.append(retry, notice);
  // A kept edit reopens only on the revision it was written for: the same
  // text and the same last edit. Otherwise its text is shown for copying.
  const kept = own && !msg.deleted ? claim("edit", editKey) : undefined;
  const same = kept && (kept.data?.original ?? "") === (msg.body || "") && (kept.data?.revision ?? null) === revision;
  if (same) openEditor(kept.data?.body ?? kept.text);
  else if (kept) {
    keptText = keptNote(kept, "changed"); box.append(keptText);
    keptText.querySelector?.("button:last-child")?.addEventListener?.("click", () => queueMicrotask(showOpen));
    showOpen();
  }
  return box;
}
