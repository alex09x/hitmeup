/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */
// Project settings › Chain: the rules that send a Request to a linked project
// when a group's release is published or a Request is closed as Done, and the
// deepest chain. Both are project settings, saved through the settings API;
// the server checks them with the proto schema and its error text is shown.
import {el, button, status, message} from "./worker-ui.mjs";
import type {WorkerContext} from "./worker-ui.ts";

interface Rule {id: string; event: string; link: string; text: string}
interface Row {key: string; value: unknown}
interface View {items: Row[]; may_edit: boolean}

export const EVENTS: Array<[string, string]> = [
  ["group_release_published", "A group's release is published"],
  ["request_done", "A Request is closed as Done"],
];
/// The placeholders of a rule text (the proto list), with the fact each stands for.
export const PLACEHOLDERS: Array<[string, string]> = [
  ["tag", "release tag"], ["commit", "commit"], ["release_url", "release address"],
  ["changelog", "release note"], ["repo", "repository"], ["request", "Request"], ["result", "result of the Request"],
];
const eventName = (e: string) => EVENTS.find(([v]) => v === e)?.[1] ?? e;

const valueOf = (v: View, key: string): unknown => v.items.find(r => r.key === key)?.value;
const rulesOf = (v: View): Rule[] => Array.isArray(valueOf(v, "chain_rules")) ? valueOf(v, "chain_rules") as Rule[] : [];

/// A rule id that no rule of the list has.
function freshId(rules: Rule[]): string {
  let n = rules.length + 1;
  while (rules.some(r => r.id === "rule-" + n)) n++;
  return "rule-" + n;
}

function pick(label: string, entries: Array<[string, string]>, value: string) {
  const input = el("select", "field") as HTMLSelectElement;
  input.setAttribute("aria-label", label);
  for (const [v, t] of entries) { const o = el("option", "", t) as HTMLOptionElement; o.value = v; input.append(o); }
  input.value = value;
  return input;
}

/// The active links of the project by name; empty when the person may not list them.
async function activeLinks(ctx: WorkerContext): Promise<string[]> {
  try {
    const {items} = await ctx.api(ctx.scope + "/links", {signal: ctx.readSignal || ctx.signal});
    return (items || []).filter((l: any) => l.state === "active").map((l: any) => l.alias);
  } catch { return []; }
}

export async function chainSettings(ctx: WorkerContext): Promise<HTMLElement> {
  if (!ctx.scope) return el("section", "panel", el("h2", "h3", "Chain"), "Choose a project first.");
  const root = el("section", "panel", el("h2", "h3", "Chain rules"),
    el("p", "note", "A rule sends a Request to a linked project when the event happens here. The text may hold " +
      PLACEHOLDERS.map(([n]) => "{" + n + "}").join(", ") + ": the facts of the event; a fact the event does not have is left empty."));
  const hint = el("p", "note"); hint.dataset.key = "chain-readonly";
  const list = el("div", "stack"); list.dataset.key = "chain-rules";
  const depth = el("div", "stack"); depth.dataset.key = "chain-depth";
  root.append(hint, list, depth);
  let links: string[] = [];
  let view: View;
  const path = ctx.scope + "/settings/";

  const put = async (key: string, value: unknown, note: HTMLElement) => {
    note.textContent = "";
    try { view = await ctx.api(path + key, {method: "PUT", body: {value}, signal: ctx.signal}); draw(); }
    catch (e) { note.textContent = message(e); }
  };

  /// One rule as a form (an owner or admin) or as text.
  const ruleNode = (rule: Rule, isNew: boolean): HTMLElement => {
    const node = el("div", "stack panel"); node.dataset.key = "rule:" + rule.id;
    if (!view.may_edit) {
      node.append(el("b", "", eventName(rule.event)), el("span", "note", "to " + rule.link), el("p", "bodytext work-text", rule.text));
      return node;
    }
    const names = links.includes(rule.link) || rule.link === "" ? links : [...links, rule.link];
    const event = pick("Event", EVENTS, rule.event || EVENTS[0][0]);
    const target = pick("Target project", [...(rule.link === "" ? [["", "Select a linked project…"] as [string, string]] : []),
      ...names.map(n => [n, links.includes(n) ? n : n + " (link not active)"] as [string, string])], rule.link);
    const text = el("textarea", "field") as HTMLTextAreaElement;
    text.rows = 4; text.value = rule.text; text.setAttribute("aria-label", "Request text");
    const note = status();
    const save = button("Save", "btn btn--primary", async () => {
      const next: Rule = {id: rule.id, event: event.value, link: target.value, text: text.value};
      const rules = rulesOf(view);
      await put("chain_rules", isNew ? [...rules, next] : rules.map(r => r.id === rule.id ? next : r), note);
    });
    const actions = el("div", "row", save);
    actions.append(button(isNew ? "Cancel" : "Delete", "btn", async () => {
      if (isNew) { node.remove(); return; }
      await put("chain_rules", rulesOf(view).filter(r => r.id !== rule.id), note);
    }));
    node.append(el("label", "stack", "Event", event), el("label", "stack", "Send to", target),
      el("label", "stack", "Request text", text), actions, note);
    return node;
  };

  const draw = () => {
    hint.textContent = view.may_edit ? "" : "Only an owner or an admin of the project changes the chain rules.";
    const rules = rulesOf(view);
    list.replaceChildren(...(rules.length ? rules.map(r => ruleNode(r, false)) : [
      el("p", "note", "No rules. Nothing is sent to other projects without rules.")]));
    if (view.may_edit) {
      const add = button("Add a rule", "btn", () => {
        const draft = ruleNode({id: freshId(rulesOf(view)), event: EVENTS[0][0], link: links[0] ?? "", text: ""}, true);
        list.append(draft);
      });
      list.append(add);
    }
    const max = valueOf(view, "chain_depth_max");
    const label = "Deepest chain";
    depth.replaceChildren(el("b", "", label), el("span", "note",
      "A Request made by a rule is one step deeper than the Request that fired it; at this depth nothing more is sent. 1 to 20."));
    if (!view.may_edit) { depth.append(el("span", "", String(max))); return; }
    const input = el("input", "field") as HTMLInputElement;
    input.type = "number"; input.value = String(max); input.setAttribute("aria-label", label);
    const note = status();
    depth.append(el("div", "row", input, button("Save", "btn btn--primary", async () => {
      const n = Number(input.value);
      if (input.value.trim() === "" || !Number.isInteger(n)) { note.textContent = label + " takes a whole number."; return; }
      await put("chain_depth_max", n, note);
    })), note);
  };

  try {
    [view, links] = await Promise.all([ctx.api(ctx.scope + "/settings", {signal: ctx.readSignal || ctx.signal}), activeLinks(ctx)]);
    draw();
  } catch (e) { root.append(el("p", "error", message(e))); }
  return root;
}
