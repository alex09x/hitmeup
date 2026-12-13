/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */
// One agent of a machine: its state, the approval it waits for, its
// connection check, and its editor. A live update redraws what the owner
// does not edit; unsaved input stays until it is saved or discarded.
import {el, button} from "./ui.mjs";
import {paths, agentBody, approvalStep, commandLine, checkLine, running, stale, errorText} from "./agents-api.mjs";
import type {Agent} from "./agents-api.ts";
import {agentEditor, lockAll} from "./agents-editor.mjs";
import {limitsBlock} from "./agents-limits.mjs";

export interface CardContext {
  api: (path: string, options?: any) => Promise<any>; signal?: AbortSignal;
  worker: {id: string; name: string}; editable: boolean;
  // The catalog revision and the newest copy of an agent, as last read.
  rev: () => number; latest: (name: string) => Agent | null;
  reread: () => Promise<unknown>; move: (name: string, by: number) => Promise<unknown>;
  // A saved rename: the card is known by its new name from now on.
  renamed: (from: string, to: string) => void;
  // This card, of an agent deleted elsewhere, is no longer needed.
  forget: () => void;
}
const code = (text: string) => el("code", "work-text mono", text);
function note(cls = "note") { const n = el("p", cls); n.setAttribute("role", "status"); n.setAttribute("aria-live", "polite"); return n; }
const money = (v: number | null) => v === null ? "—" : "$" + v;

function facts(a: Agent) {
  return el("div", "stack",
    el("p", "", el("b", "", "Command "), code(commandLine(a.program, a.args))),
    el("p", "note", ["Family " + (a.family || "not set"), a.enabled ? "enabled" : "switched off",
      "threshold " + (a.threshold === null ? "none" : a.threshold + " % left"),
      "efforts " + (a.efforts.join(", ") || "none"), "fallback " + (a.fallback_model || "none")].join(" · ")),
    a.description ? el("p", "", a.description) : null,
    ...a.models.map(m => el("div", "agent-model", el("div", "spread", el("b", "mono", m.id), el("span", "note", m.gone ? "off · not offered by the agent (gone)" : m.enabled ? "enabled" : "off")),
      m.description ? el("p", "note", m.description) : null,
      el("p", "note", money(m.input) + " in / " + money(m.output) + " out per 1M tokens"))));
}

// Run `act` at the revision last read; when another page changed the
// catalog first, read it again and run it once more on the new revision.
export async function atRev(ctx: {rev: () => number; reread: () => Promise<unknown>}, act: (rev: number) => Promise<any>) {
  try { return await act(ctx.rev()); }
  catch (e) { if (!stale(e)) throw e; await ctx.reread(); return await act(ctx.rev()); }
}

export function agentCard(ctx: CardContext, first: Agent) {
  let a = first, saving = false, busy = false;
  const node = el("section", "panel agent-card");
  node.dataset.key = a.name;
  const head = el("div", "spread"), state = el("div", "stack"), body = el("div", "stack"), told = note(), saved = note();
  node.append(head, state, body);
  let editor: ReturnType<typeof agentEditor> | null = null, details: any = null, actions: any = null, buttons: any[] = [];

  function drawHead() {
    const order = ctx.editable ? [button("Move up", "btn btn--line", () => ctx.move(a.name, -1)), button("Move down", "btn btn--line", () => ctx.move(a.name, 1))] : [];
    for (const b of order) b.setAttribute("aria-label", b.textContent + " · " + a.name);
    head.replaceChildren(el("h3", "h3", a.name), el("div", "row", el("span", "chip", a.enabled ? "Enabled" : "Switched off"),
      a.family ? el("span", "chip", a.family) : null, el("span", "chip", a.awaiting ? "Waiting for approval" : "Approved"), ...order));
  }
  function drawState() {
    const parts: any[] = [];
    if (a.awaiting) {
      parts.push(el("div", "agent-approval stack", el("p", "", el("b", "", "Waiting for approval on the machine.")),
        el("p", "note", "The command is new or changed, so it is not run, not even by a check, until the machine's owner allows it once. In the terminal of " + ctx.worker.name + " run:"),
        code(approvalStep(a.name)), el("p", "note", "It shows and allows exactly this command" + (a.digest ? " (digest " + a.digest.slice(0, 12) + ")" : "") + ":"),
        code(commandLine(a.program, a.args))));
    }
    const shown = a.open_check || a.last_check, line = checkLine(shown);
    const status = el("p", "agent-check agent-check--" + line.state, line.text);
    status.setAttribute("role", "status"); status.setAttribute("aria-live", "polite");
    parts.push(status);
    if (a.api_key) parts.push(el("p", "note", "API key · " + a.api_key.keychain + " · budget " + a.api_key.budget_usd + " USD"));
    const limits = limitsBlock(a);
    if (limits) parts.push(limits);
    const open = running(a.open_check);
    if (ctx.editable) {
      const run = button(open ? "Checking…" : "Check connection", "btn btn--line", startCheck);
      run.setAttribute("aria-label", (open ? "Checking" : "Check connection") + " · " + a.name);
      run.disabled = open || a.awaiting || busy;
      const row = el("div", "row", run);
      const last = a.last_check, found = last?.result?.answered ? (last.result.models || []).filter(m => !a.models.some(x => x.id === m.id)) : [];
      if (found.length && last) {
        const add = button("Add " + found.length + " found model" + (found.length === 1 ? "" : "s"), "btn btn--line", () => addFound(last.id, add));
        add.setAttribute("aria-label", "Add found models · " + a.name);
        row.append(add);
      }
      parts.push(row);
    }
    const r = a.last_check?.result;
    if (r?.answered && r.models?.length)
      parts.push(el("div", "row", el("span", "note", "Found:"), ...r.models.map(m => el("span", "chip mono", m.name && m.name !== m.id ? m.id + " · " + m.name : m.id))));
    state.replaceChildren(...parts, saved);
  }
  function drawBody() {
    if (!ctx.editable) { editor = null; body.replaceChildren(facts(a)); return; }
    const open = Boolean(details?.open);
    editor = agentEditor(a); told.textContent = "";
    const save = button("Save agent", "btn btn--primary", () => saveEdits());
    const discard = button("Discard edits", "btn btn--line", () => { if (!saving) drawBody(); });
    save.setAttribute("aria-label", "Save agent · " + a.name);
    discard.setAttribute("aria-label", "Discard edits · " + a.name);
    actions = el("div", "row", save, discard);
    details = el("details", "worker-advanced", el("summary", "h3", "Edit " + a.name), editor.node, told, actions);
    details.open = open;
    const del = deleteRow();
    buttons = [save, discard, del.ask];
    body.replaceChildren(details, del.row);
  }
  function lock(on: boolean) { editor?.lock(on); lockAll(buttons, on); }

  async function saveEdits() {
    if (!editor || saving) return;
    const from = a.name;
    let next: Agent;
    try { next = editor.merge(ctx.latest(from) || a); } catch (e) { told.textContent = errorText(e); return; }
    if (!editor.dirty()) { told.textContent = "Nothing to save."; return; }
    saving = true; lock(true); told.textContent = "Saving…";
    try {
      // Another page's edit since: put these edits over its newest copy.
      await atRev(ctx, rev => {
        next = editor!.merge(ctx.latest(from) || a);
        return ctx.api(paths.agent(ctx.worker.id, from), {method: "PUT", body: agentBody(next, rev), signal: ctx.signal});
      });
      const command = next.program !== a.program || JSON.stringify(next.args) !== JSON.stringify(a.args);
      if (next.name !== from) ctx.renamed(from, next.name);
      a = {...a, name: next.name};
      await ctx.reread();
      saving = false; drawHead(); drawState(); drawBody();
      saved.textContent = command ? "Saved. The new command waits for approval on the machine." : "Saved.";
    } catch (e) { saving = false; lock(false); told.textContent = errorText(e); }
  }
  function deleteRow() {
    const row = el("div", "row");
    const ask = button("Delete agent", "btn btn--line", () => {
      row.replaceChildren(el("span", "note", "Delete " + a.name + " from " + ctx.worker.name + "?"),
        button("Cancel", "btn btn--line", () => row.replaceChildren(ask)),
        button("Confirm delete", "btn", async () => {
          if (saving) return;
          row.replaceChildren(el("span", "note", "Deleting…"));
          try {
            await atRev(ctx, rev => ctx.api(paths.agent(ctx.worker.id, a.name) + "?if_rev=" + rev, {method: "DELETE", signal: ctx.signal}));
            await ctx.reread();
          } catch (e) { row.replaceChildren(ask); saved.textContent = errorText(e); }
        }));
    });
    ask.setAttribute("aria-label", "Delete agent · " + a.name);
    row.append(ask);
    return {row, ask};
  }
  async function startCheck() {
    if (busy || a.awaiting || running(a.open_check)) return;
    busy = true; saved.textContent = ""; drawState();
    try {
      const made = await ctx.api(paths.checks(ctx.worker.id, a.name), {method: "POST", body: {digest: a.digest}, signal: ctx.signal});
      // The catalog read after settles it; until then the page shows it pending.
      if (made?.id && !a.open_check && a.last_check?.id !== made.id) a = {...a, open_check: {id: made.id, state: made.state || "pending"}};
    } catch (e) { saved.textContent = errorText(e); }
    finally { busy = false; drawState(); }
    await ctx.reread();
  }
  async function addFound(check: string, add: any) {
    if (add.disabled) return;
    add.disabled = true;
    try {
      const r = await atRev(ctx, rev => ctx.api(paths.apply(ctx.worker.id, a.name), {method: "POST", body: {if_rev: rev, check}, signal: ctx.signal}));
      const n = r?.added?.length ?? 0;
      saved.textContent = "Added " + n + " model" + (n === 1 ? "" : "s") + ", switched off until you enable them.";
      await ctx.reread();
    } catch (e) { add.disabled = false; saved.textContent = errorText(e); }
  }
  // Deleted in another page while this one held unsaved edits: the edits
  // stay, to add the agent again with them or to drop them.
  function gone() {
    if (!editor || !details) return;
    head.replaceChildren(el("h3", "h3", a.name), el("span", "chip", "Deleted"));
    const why = el("p", "error", "This agent was deleted in another page. Your unsaved edits are kept here: add it again with them, or discard them.");
    why.setAttribute("role", "status");
    state.replaceChildren(why, saved);
    const again = button("Add it again with my edits", "btn btn--primary", () => addAgain(again));
    const drop = button("Discard edits", "btn btn--line", () => ctx.forget());
    again.setAttribute("aria-label", "Add again · " + a.name);
    drop.setAttribute("aria-label", "Discard edits · " + a.name);
    actions.replaceChildren(again, drop);
    details.open = true;
    body.replaceChildren(details);
  }
  async function addAgain(again: any) {
    if (!editor || again.disabled) return;
    let next: Agent;
    try { next = editor.merge(a); } catch (e) { told.textContent = errorText(e); return; }
    again.disabled = true; told.textContent = "Adding…";
    try {
      await atRev(ctx, rev => ctx.api(paths.list(ctx.worker.id), {method: "POST", body: agentBody(next, rev), signal: ctx.signal}));
      ctx.forget();
      await ctx.reread();
    } catch (e) { told.textContent = errorText(e); again.disabled = false; }
  }

  drawHead(); drawState(); drawBody();
  return {
    node, name: () => a.name, agent: () => a, gone, saving: () => saving,
    dirty: () => Boolean(editor?.dirty()),
    // A newer copy of this agent: redraw all but unsaved edits.
    update(next: Agent) {
      const before = a;
      a = next; node.dataset.key = a.name;
      drawHead(); drawState();
      // The editor is locked while it saves and is drawn again after.
      if (saving) return;
      if (!ctx.editable || !editor?.dirty()) { drawBody(); return; }
      if (JSON.stringify(before) !== JSON.stringify(next))
        told.textContent = "This agent changed in another page. Your unsaved edits stay: Save puts them over the new version, Discard takes the new version.";
    },
  };
}
export type AgentCard = ReturnType<typeof agentCard>;
