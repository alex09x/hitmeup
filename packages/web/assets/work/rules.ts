/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */
// Project settings › Rules: the text every agent of the project gets with its
// card, the knowledge-base entry keys it names, and the history of both. An owner or
// admin edits and saves; anyone who sees the project reads.
import {el, button, status, message} from "./worker-ui.mjs";
import type {WorkerContext} from "./worker-ui.ts";
import {trackFields, showKept, settle} from "./form-drafts.mjs";
import {keyList, revisionList, parseKeys, type RulesRevision} from "./rules-parts.mjs";

interface Rules {revision: number; text: string; keys: string[]; author?: string | null; at?: string | null}

/// The editor of an owner or admin: the text, the keys, and Save. A save the
/// server refuses shows its text and leaves what was typed where it is.
function editor(ctx: WorkerContext, rules: Rules): HTMLElement {
  const note = status(), text = el("textarea", "field work-text") as HTMLTextAreaElement;
  const keys = el("input", "field") as HTMLInputElement;
  text.value = rules.text; keys.value = rules.keys.join(" ");
  text.setAttribute("aria-label", "Rules"); keys.setAttribute("aria-label", "Entry keys");
  let saving = false, base = rules.revision;
  const save = button("Save rules", "btn btn--primary", async () => {
    if (saving) return;
    saving = save.disabled = true; note.textContent = "";
    // What is sent is the snapshot taken now; typing during the save is newer.
    const sent = {text: text.value, keys: keys.value};
    try {
      const saved = await ctx.api(ctx.scope + "/rules", {method: "PUT", signal: ctx.signal,
        body: {base, text: sent.text, keys: parseKeys(sent.keys)}});
      // What was sent is now what the server holds: no longer a draft. An edit
      // made meanwhile stays one, over the new revision.
      settle(text, sent.text); settle(keys, sent.keys);
      if (typeof saved?.revision === "number") base = saved.revision;
      note.textContent = "Rules saved as revision " + (saved?.revision ?? "") + ".";
      if (ctx.refresh) await ctx.refresh();
    } catch (e) { note.textContent = message(e); }
    finally { saving = save.disabled = false; }
  });
  const form = el("div", "stack", el("label", "stack", "How to build and check, what done means, how to release, what to do after landing", text),
    el("label", "stack", "Named knowledge-base entry keys, separated by spaces or commas", keys), save, note);
  const kept = trackFields({key: JSON.stringify(["rules", ctx.scope]), label: "Project rules", fields: {text, keys}, rev: rules.revision,
    signal: ctx.signal, project: (ctx as any).project, roles: ["owner", "admin"],
    blocker: () => saving ? "The rules are being saved. Wait until it ends." : null});
  if (kept) showKept(kept);
  return form;
}

/// The Rules tab of a project's settings.
export async function rulesSettings(ctx: WorkerContext): Promise<HTMLElement> {
  const root = el("section", "panel", el("h2", "h3", "Rules"));
  if (!ctx.scope) { root.append("Choose a project first."); return root; }
  try {
    const signal = ctx.readSignal || ctx.signal;
    const [rules, history]: [Rules, {revisions?: RulesRevision[]}] = await Promise.all([
      ctx.api(ctx.scope + "/rules", {signal}), ctx.api(ctx.scope + "/rules/revisions", {signal})]);
    const canEdit = ["owner", "admin"].includes(ctx.role || "");
    root.append(el("p", "note", rules.revision
      ? "Revision " + rules.revision + (rules.author ? " by " + rules.author : "") + ". Every agent of the project gets these rules with its card."
      : "No rules saved yet. A project without rules works as it always did."));
    if (canEdit) root.append(editor(ctx, {...rules, keys: rules.keys || []}));
    else root.append(el("pre", "work-text", rules.text || "No rules saved."),
      el("p", "note", "Only an owner or an admin of the project changes the rules."));
    root.append(el("h3", "h3", "Knowledge-base entries"), keyList(rules.keys || []),
      el("h3", "h3", "Revisions"), revisionList(history.revisions || [], rules.revision));
  } catch (e) { root.append(el("p", "error", message(e))); }
  return root;
}
