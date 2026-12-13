/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */
// The fields of an agent and of its models. Each form knows the agent it
// was drawn from, so it can tell its unsaved edits and put only those over
// the newest copy of the agent when it is saved.
import {el, button} from "./ui.mjs";
import {EFFORTS, FAMILIES, price, priceText, percentOrNull, readApiKey, expiryText, BUDGET_DEFAULT_USD, checkCommand, checkFamily, checkName} from "./agents-api.mjs";
import type {Agent, ApiKeySetting, Model} from "./agents-api.ts";

export interface Control { input: any; node: any; read: () => any; initial: any }
export const same = (a: any, b: any) => JSON.stringify(a) === JSON.stringify(b);
export const changed = (c: Control) => !same(c.read(), c.initial);
// Inputs and buttons of a form, switched off while what they hold is sent.
export function lockAll(nodes: any[], on: boolean) { for (const n of nodes) if (n) n.disabled = on; }

function line(label: string, value: string): Control {
  const input = el("input", "field") as HTMLInputElement;
  input.value = value; input.setAttribute("aria-label", label);
  return {input, node: el("label", "stack", label, input), read: () => input.value, initial: value};
}
function area(label: string, value: string, rows = 3): Control {
  const input = el("textarea", "field") as HTMLTextAreaElement;
  input.value = value; input.setAttribute("aria-label", label); input.setAttribute("rows", String(rows));
  return {input, node: el("label", "stack", label, input), read: () => input.value, initial: value};
}
export function tick(label: string, on: boolean): Control {
  const input = el("input", "") as HTMLInputElement;
  input.type = "checkbox"; input.checked = on; input.setAttribute("aria-label", label);
  return {input, node: el("label", "row", input, label), read: () => input.checked, initial: on};
}
function choose(label: string, entries: Array<[string, string]>, value: string): Control {
  const input = el("select", "field") as HTMLSelectElement;
  input.setAttribute("aria-label", label);
  for (const [v, t] of entries) { const o = el("option", "", t) as HTMLOptionElement; o.value = v; input.append(o); }
  input.value = value;
  return {input, node: el("label", "stack", label, input), read: () => input.value, initial: value};
}
// The family is typed: the known ones are offered, and any other short word
// (such as mistral) is taken, as the server takes it.
let lists = 0;
function familyField(label: string, value: string): Control {
  const c = line(label, value), list = el("datalist", "");
  list.id = "agent-families-" + ++lists;
  for (const f of FAMILIES) { const o = el("option", "") as HTMLOptionElement; o.value = f; list.append(o); }
  c.input.setAttribute("list", list.id); c.input.setAttribute("autocomplete", "off");
  c.input.setAttribute("placeholder", "anthropic, openai, google, mistral…");
  c.node.append(list);
  return {...c, read: () => c.input.value.trim().toLowerCase()};
}

// One input per argument, in order. Nothing typed is dropped: a blank
// argument is an argument too, kept and sent as it is, until it is removed.
export function argsEditor(args: string[], key: string) {
  const rows: Array<{input: any}> = [];
  const list = el("div", "stack agent-args"), node = el("fieldset", "panel", el("legend", "h3", "Arguments"));
  let locked = false, buttons: any[] = [];
  function row(value: string) {
    const input = el("input", "field mono") as HTMLInputElement;
    input.value = value;
    return {input};
  }
  function draw() {
    buttons = [];
    list.replaceChildren(...rows.map((r, i) => {
      r.input.setAttribute("aria-label", "Argument " + (i + 1) + key);
      const remove = button("Remove", "btn btn--line", () => { if (locked) return; rows.splice(rows.indexOf(r), 1); draw(); });
      remove.setAttribute("aria-label", "Remove argument " + (i + 1) + key); remove.disabled = locked; buttons.push(remove);
      return el("div", "row", r.input, remove);
    }));
    if (!rows.length) list.append(el("p", "note", "No arguments."));
  }
  for (const a of args) rows.push(row(a));
  const add = button("Add an argument", "btn btn--line", () => { if (locked) return; rows.push(row("")); draw(); });
  add.setAttribute("aria-label", "Add an argument" + key);
  draw();
  node.append(list, add);
  const read = () => rows.map(r => r.input.value as string);
  return {node, read, initial: [...args], dirty: () => !same(read(), args),
    inputs: () => [...rows.map(r => r.input), add, ...buttons], lock(on: boolean) { locked = on; lockAll([add, ...buttons, ...rows.map(r => r.input)], on); }};
}

export interface SettingsValues {
  name: string; program: string; args: string[]; family: string; description: string; enabled: boolean; threshold: number | null;
  review_threshold: number | null;
  api_key: ApiKeySetting | null;
}
// Name, launch command, family, description, enabled and threshold: what an
// agent has before it has models. `key` labels the controls of one agent.
export function settingsFields(a: Partial<Agent> | null, key = "") {
  const suffix = key ? " · " + key : "";
  const c = {
    name: line("Name" + suffix, a?.name || ""),
    program: line("Program path" + suffix, a?.program || ""),
    family: familyField("Family" + suffix, a?.family || ""),
    description: area("Description for Jev" + suffix, a?.description || ""),
    enabled: tick("Enabled" + suffix, a?.enabled !== false),
    threshold: line("Skip under % of the weekly limit left" + suffix, a?.threshold == null ? "" : String(a.threshold)),
    review_threshold: line("Review weekly threshold (%)" + suffix, a?.review_threshold == null ? "" : String(a.review_threshold)),
    keychain: line("Keychain service" + suffix, a?.api_key?.keychain || ""),
    budget: line("Budget in USD" + suffix, a?.api_key ? String(a.api_key.budget_usd) : ""),
    expiry: line("Expiry date" + suffix, expiryText(a?.api_key?.expires_at)),
  };
  const args = argsEditor(a?.args || [], suffix);
  const node = el("div", "stack", c.name.node, c.program.node, args.node,
    el("p", "note", "The program and its plain arguments only. No keys or logins: the agent signs in itself on the machine."),
    c.family.node, c.description.node, c.enabled.node, c.threshold.node, c.review_threshold.node,
    el("p", "note", "The weekly threshold defaults to 5%. Leave the review threshold empty to use the same threshold for reviews."),
    el("fieldset", "panel", el("legend", "h3", "API budget"), c.keychain.node, c.budget.node, c.expiry.node,
      el("p", "note", "Only for an agent that runs on an API credit: the name of its Keychain service (it starts with hitmeup-), the budget (" + BUDGET_DEFAULT_USD +
        " when empty) and the date the credit ends (YYYY-MM-DD). Empty fields: no API setting. This page never takes or shows the credential itself.")));
  function values(): SettingsValues {
    // The name is checked and sent as typed: a blank around it is refused, not cut.
    const name = c.name.read(), program = c.program.read().trim(), list = args.read();
    const wrong = checkName(name);
    if (wrong) throw new Error(wrong);
    const bad = checkCommand(program, list);
    if (bad) throw new Error(bad);
    const odd = checkFamily(c.family.read());
    if (odd) throw new Error(odd);
    const description = c.description.read().trim();
    if (!description) throw new Error("Describe the agent for Jev: what it is good at.");
    if (/[\u0000-\u001f\u007f]/.test(description)) throw new Error("The description is one line.");
    return {name, program, args: list, family: c.family.read(), description, enabled: c.enabled.read(),
      threshold: percentOrNull(c.threshold.read(), "The threshold"),
      review_threshold: percentOrNull(c.review_threshold.read(), "The review threshold"),
      api_key: apiValue()};
  }
  const apiChanged = () => changed(c.keychain) || changed(c.budget) || changed(c.expiry);
  // Untouched fields keep the setting as loaded, so an expiry that is not a
  // midnight date survives an unrelated edit.
  function apiValue(): ApiKeySetting | null {
    const was = a?.api_key ?? null;
    if (!apiChanged()) return was;
    const v = readApiKey(c.keychain.read(), c.budget.read(), c.expiry.read());
    if (v && was && !changed(c.expiry)) v.expires_at = was.expires_at ?? null;
    return v;
  }
  const controls = Object.values(c);
  return {node, values, args, apiChanged, inputs: () => [...controls.map(x => x.input), ...args.inputs()],
    lock: (on: boolean) => { lockAll(controls.map(x => x.input), on); args.lock(on); },
    dirty: () => controls.some(changed) || args.dirty()};
}

// The fields of one model row. A new row also names its id.
function modelRow(m: Model | null, agentKey: string) {
  const id = m ? null : line("New model id · " + agentKey, "");
  const who = m ? m.id : "new model";
  const gone = m?.gone === true;
  const enabled = tick("Model enabled · " + who, m ? m.enabled && !gone : true);
  if (gone) enabled.input.disabled = true;
  const description = line("Model description · " + who, m?.description || "");
  const input = line("Input $ per 1M tokens · " + who, priceText(m?.input ?? null));
  const output = line("Output $ per 1M tokens · " + who, priceText(m?.output ?? null));
  let removed = false;
  const controls = [enabled, description, input, output, ...(id ? [id] : [])];
  const head = m ? el("div", "spread", el("b", "mono", m.id), gone ? el("span", "note", "Not offered by the agent (gone)") : null) : id!.node;
  const node = el("div", "agent-model", head, el("div", "row", enabled.node, description.node, input.node, output.node));
  function body(): Model {
    const v: Model = {id: m ? m.id : id!.read().trim(), enabled: enabled.read() && !gone, ...(gone ? {gone: true} : {}), description: description.read().trim(),
      input: price(input.read()), output: price(output.read())};
    if ((v.input === null) !== (v.output === null)) throw new Error("Give both prices of " + (v.id || "the new model") + ", or none.");
    return v;
  }
  return {model: m, node, controls, body, removed: () => removed, remove: () => { removed = true; },
    // A new row's Enabled tick is input too: a live redraw must not drop it.
    // A gone model's tick stays switched off, also when the form is unlocked.
    lockable: controls.filter(c => !(gone && c === enabled)),
    blank: () => !m && controls.every(c => !changed(c)),
    dirty: () => m ? removed || controls.some(changed) : !removed && controls.some(changed)};
}

// The whole editor of an agent: settings, efforts, fallback and models.
export function agentEditor(a: Agent) {
  const settings = settingsFields(a, a.name);
  const efforts = EFFORTS.map(e => ({effort: e, ...tick("Effort " + e + " · " + a.name, a.efforts.includes(e))}));
  const fallback = choose("Fallback model · " + a.name, [["", "None"], ...a.models.map(m => [m.id, m.id] as [string, string])], a.fallback_model);
  const rows = a.models.map(m => modelRow(m, a.name));
  const list = el("div", "stack");
  let locked = false, removes: any[] = [];
  function draw() {
    removes = [];
    list.replaceChildren(...rows.filter(r => !r.removed()).map(r => {
      const remove = button("Remove", "btn btn--line", () => { if (locked) return; r.remove(); draw(); });
      remove.setAttribute("aria-label", "Remove model " + (r.model?.id || "new"));
      remove.disabled = locked; removes.push(remove);
      return el("div", "stack", r.node, remove);
    }));
  }
  draw();
  const add = button("Add a model by hand", "btn btn--line", () => { if (locked) return; rows.push(modelRow(null, a.name)); draw(); });
  add.setAttribute("aria-label", "Add a model by hand · " + a.name);
  const node = el("div", "stack", settings.node,
    el("fieldset", "panel agent-efforts", el("legend", "h3", "Efforts"), el("div", "row", ...efforts.map(e => e.node))),
    el("fieldset", "panel", el("legend", "h3", "Models"),
      el("p", "note", "Prices are US dollars per million tokens. Only enabled models are chosen; the fallback is used when Jev does not answer."),
      list, add, fallback.node));
  const effortValue = () => efforts.filter(e => e.read()).map(e => e.effort);
  const dirty = () => settings.dirty() || efforts.some(changed) || changed(fallback) || rows.some(r => r.dirty());
  // The edits put over `latest` (the newest copy of this agent; the one it
  // was drawn from when the agent is gone): what was not edited stays.
  function merge(latest: Agent): Agent {
    const v = settings.values(), next: Agent = structuredClone(latest);
    for (const k of ["name", "family", "description", "enabled", "threshold", "review_threshold"] as const) if (!same(v[k], a[k])) (next as any)[k] = v[k];
    if (settings.apiChanged()) { if (v.api_key) next.api_key = v.api_key; else delete next.api_key; }
    if (v.program !== a.program || !same(v.args, a.args)) { next.program = v.program; next.args = v.args; }
    if (!same(effortValue(), a.efforts)) next.efforts = effortValue();
    if (fallback.read() !== a.fallback_model) next.fallback_model = fallback.read();
    for (const r of rows) {
      if (r.removed()) { if (r.model) next.models = next.models.filter(m => m.id !== r.model!.id); continue; }
      if (!r.model && r.blank()) continue;
      const body = r.body();
      if (!body.id) throw new Error("Enter the id of the new model.");
      const at = next.models.findIndex(m => m.id === body.id);
      if (!r.model) {
        if (at >= 0 || rows.some(o => o !== r && !o.removed() && (o.model?.id === body.id))) throw new Error("The model " + body.id + " is listed twice.");
        next.models.push(body);
      } else if (r.dirty()) {
        if (at >= 0) next.models[at] = body; else next.models.push(body);
      }
    }
    if (next.fallback_model && !next.models.some(m => m.id === next.fallback_model && m.enabled))
      throw new Error("The fallback model must be an enabled model of the list.");
    return next;
  }
  const lock = (on: boolean) => {
    locked = on; settings.lock(on);
    lockAll([...efforts.map(e => e.input), fallback.input, add, ...removes, ...rows.flatMap(r => r.lockable.map(c => c.input))], on);
  };
  return {node, dirty, merge, lock, rows};
}
