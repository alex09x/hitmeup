/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */
// Work settings in two layers. Project settings › Work: every setting with its
// effective value, whether it comes from the global defaults or the project,
// a save (the project's override) and a reset to the global value. Account ›
// Global defaults: the same rows for the whole server; the server's owner
// edits them, anyone else reads them.
import {el, button, status, message} from "./worker-ui.mjs";
import type {WorkerContext} from "./worker-ui.ts";
import {mainCheckControl} from "./main-check-form.mjs";
import {link} from "./data.mjs";
import {pauseFacts} from "./pause-view.mjs";

type Value = number | boolean | string | string[] | null | Record<string, unknown>;
interface Row {key: string; value: Value; source?: string; global?: Value; default?: Value; set?: boolean}
interface Pause {paused_at: number; paused_by: string; paused_by_name?: string | null; why?: string}
interface View {items: Row[]; may_edit: boolean; pause?: Pause | null}

/// What a row is called and, for a choice, the values it takes.
const ABOUT: Record<string, {label: string; unit?: string; choices?: string[]; help?: string}> = {
  github_poll_interval_s: {label: "GitHub poll interval", unit: "seconds"},
  ci_watch_interval_s: {label: "CI watch interval", unit: "seconds"},
  grouping: {label: "Group issues"},
  group_max_issues: {label: "Most issues in a group"},
  ticket_test_scope: {label: "Ticket test scope", choices: ["affected", "full"]},
  group_full_test: {label: "Full test at the end of a group"},
  review_failures_before_escalation: {label: "Ticket review returns before lead escalation"},
  groups_need_approval: {label: "A person approves groups"},
  run_limit_planner_s: {label: "Run time limit: planner", unit: "seconds"},
  run_limit_builder_s: {label: "Run time limit: builder", unit: "seconds"},
  run_limit_reviewer_s: {label: "Run time limit: reviewer", unit: "seconds"},
  run_limit_grouper_s: {label: "Run time limit: grouper", unit: "seconds"},
  run_limit_release_s: {label: "Run time limit: release", unit: "seconds"},
  release_after_group_merge: {label: "Release after a group merge"},
  release_rules_keys: {label: "Knowledge-base entry keys of the release rules"},
  chain_rules: {label: "Chain rules"},
  chain_depth_max: {label: "Deepest chain"},
  plan_approval: {label: "Plan approval", choices: ["auto", "person"], help: "auto: a reviewer agent approves Request plans; person: a person accepts or returns each plan."},
  plan_review_rounds: {label: "Plan review rounds"},
  agent_tool_hints: {label: "Agent tool hints", help: "Advice added to the prompts of builder and reviewer agents: which code tools to use, where to build, how to run tests. Empty adds nothing."},
  deploy_rule: {label: "Deploy rule", help: "JSON. How the worker deploys this project by itself: deploy (argv array, no shell), trigger (landing, group_release or schedule), schedule_minutes, repo, migrations_check, healthcheck, rollback, quiet_threshold, quiet_limit_s, quiet_hold_last_s. Commands may use {commit}, {repo} and {project}. Empty: no rule."},
  main_check: {label: "Main check", help: "The full check the stand runs on the head of the base branch: command (one argument per line, no shell), the check profile, least minutes between runs, time limit, whether it also runs where GitHub CI exists, and the repository when the project binds several. Reset: no check."},
  lead_rounds_max: {label: "Lead rounds per Ticket"},
  group_reopens_max: {label: "Group review reopenings per Ticket", help: "1 to 10. How many times group review may reopen one done Ticket; at the limit a person decides. Reopenings by the group's CI are not counted."},
  max_review_rounds: {label: "Review rounds per Ticket", help: "1 to 10. Counts individual reviews and group reviews with findings for the Ticket."},
  lead_model: {label: "Lead agent model", help: "Empty: the strongest model of the machine's catalog."},
  queue_batch_max: {label: "Most Tickets landed in one batch", help: "1 to 10. 1: no batches, the Queue lands one Ticket at a time."},
  release_train_hours: {label: "Release train: hours since the last release", unit: "hours", help: "At least 1. The merged groups that wait are released when this many hours have passed since the last release."},
  release_train_groups: {label: "Release train: waiting groups", help: "At least 1. The release train is due at once when this many merged groups wait for a release."},
};
const labelOf = (key: string) => ABOUT[key]?.label ?? key;
const shown = (v: Value) => v === null ? "none" : typeof v === "object" && !Array.isArray(v) ? JSON.stringify(v) : Array.isArray(v) ? (v.length === 0 ? "none" : v.join(" ")) : typeof v === "boolean" ? (v ? "on" : "off") : String(v);

/// The control of a row, and how to read what it holds (a refusal throws).
function control(row: Row) {
  const about = ABOUT[row.key], dflt = row.value;
  if (row.key === "deploy_rule") {
    const input = el("textarea", "field") as HTMLTextAreaElement;
    input.rows = 8; input.value = dflt === null ? "" : JSON.stringify(dflt, null, 2);
    return {input, read: (): Value => {
      if (input.value.trim() === "") throw new Error("Enter a rule as JSON, or reset the setting to have none.");
      try { return JSON.parse(input.value); } catch { throw new Error("The deploy rule is not valid JSON."); }
    }};
  }
  if (row.key === "main_check") return mainCheckControl(dflt);
  if (Array.isArray(dflt)) {
    const input = el("input", "field") as HTMLInputElement;
    input.type = "text"; input.value = dflt.join(" "); input.placeholder = "key-one key-two";
    return {input, read: (): Value => input.value.split(/[\s,]+/).filter(k => k !== "")};
  }
  if (typeof dflt === "number") {
    const input = el("input", "field") as HTMLInputElement;
    input.type = "number"; input.value = String(dflt);
    return {input, read: (): Value => {
      const n = Number(input.value);
      if (input.value.trim() === "" || !Number.isInteger(n)) throw new Error(labelOf(row.key) + " takes a whole number.");
      return n;
    }};
  }
  if (typeof dflt === "string" && about?.choices === undefined) {
    const input = el("textarea", "field") as HTMLTextAreaElement;
    input.rows = 4; input.value = dflt;
    return {input, read: (): Value => input.value};
  }
  const input = el("select", "field") as HTMLSelectElement;
  const options: Array<[string, string]> = typeof dflt === "boolean" ? [["true", "on"], ["false", "off"]]
    : (about?.choices || [String(dflt)]).map(c => [c, c]);
  for (const [value, text] of options) { const o = el("option", "", text) as HTMLOptionElement; o.value = value; input.append(o); }
  input.value = String(dflt);
  return {input, read: (): Value => typeof dflt === "boolean" ? input.value === "true" : input.value};
}

/// What a row says about where its value comes from.
function sourceOf(row: Row, scoped: boolean): string {
  if (scoped) return row.source === "project" ? "project" : "global";
  return row.set ? "server" : "built-in";
}

interface Mode {path: string; scoped: boolean; ctx: WorkerContext; title: string; blurb: string; resetText: string; readOnly: string}

function renderRow(m: Mode, row: Row, may: boolean, apply: (v: View) => void): HTMLElement {
  const source = sourceOf(row, m.scoped);
  const note = status();
  const name = el("b", "", labelOf(row.key));
  // On a project's Work tab the global source is a link to that row on the global page.
  const tag = m.scoped && source === "global" ? el("a", "chip", source) : el("span", "chip", source);
  tag.dataset.source = source;
  if (m.scoped && source === "global") {
    (tag as HTMLAnchorElement).href = link({view: "settings", tab: "defaults"}) + "#setting:" + row.key;
    tag.title = "Open this setting in the global defaults";
  }
  const out = el("div", "spread", el("span", "stack", name,
    el("span", "note", ABOUT[row.key]?.unit ? "in " + ABOUT[row.key].unit : ABOUT[row.key]?.help ?? "")), tag);
  const node = el("div", "stack", out); node.dataset.key = "setting:" + row.key; node.id = "setting:" + row.key;
  const reference = m.scoped ? row.global : row.default;
  if (!may) {
    node.append(el("span", "", shown(row.value) + (ABOUT[row.key]?.unit ? " " + ABOUT[row.key].unit : "")));
    return node;
  }
  const {input, read} = control(row);
  input.setAttribute("aria-label", labelOf(row.key));
  let busy = false;
  const send = async (init: any) => {
    if (busy) return; busy = true; note.textContent = "";
    try { apply(await m.ctx.api(m.path + "/" + row.key, {...init, signal: m.ctx.signal})); }
    catch (e) { note.textContent = message(e); busy = false; }
  };
  const save = button("Save", "btn btn--primary", async () => {
    let value: Value;
    try { value = read(); } catch (e) { note.textContent = message(e); return; }
    await send({method: "PUT", body: {value}});
  });
  const actions = el("div", "row", input, save);
  if (source === "project" || (!m.scoped && row.set)) {
    const reset = button(m.resetText, "btn", () => send({method: "DELETE"}));
    reset.title = reference === undefined ? "" : (m.scoped ? "Global value: " : "Built-in default: ") + shown(reference);
    actions.append(reset);
  }
  node.append(actions, note);
  return node;
}

/// Whether the project is paused, when and by whom, and the control that
/// pauses or resumes it (for an owner or an admin of the project only).
function pausePanel(m: Mode, view: View, reload: () => Promise<void>): HTMLElement {
  const pause = view.pause ?? null;
  const note = status();
  const state = el("b", "", pause ? "Paused" : "Running");
  state.dataset.key = "pause-state";
  const box = el("div", "stack", el("div", "spread", el("span", "stack", el("b", "", "Project pause"),
    el("span", "note", "A paused project starts no new shaping, building, review or Queue work. Runs already accepted finish.")), state));
  box.dataset.key = "project-pause";
  if (pause) box.append(pauseFacts(pause));
  if (!view.may_edit) return box;
  const action = pause ? "resume" : "pause";
  const control = button(pause ? "Resume project" : "Pause project", pause ? "btn" : "btn btn--primary", async () => {
    note.textContent = "";
    try { await m.ctx.api(m.ctx.scope + "/" + action, {method: "POST", body: {}, signal: m.ctx.signal}); await reload(); }
    catch (e) { note.textContent = message(e); }
  });
  box.append(el("div", "row", control), note);
  return box;
}

async function screen(m: Mode): Promise<HTMLElement> {
  const root = el("section", "panel", el("h2", "h3", m.title), el("p", "note", m.blurb));
  const list = el("div", "stack");
  const pausing = el("div", "stack");
  const reload = async () => { draw(await m.ctx.api(m.path, {signal: m.ctx.readSignal || m.ctx.signal})); };
  const draw = (view: View) => {
    if (m.scoped) pausing.replaceChildren(pausePanel(m, view, reload));
    // A project's chain rules and depth limit have their own tab (Chain).
    const rows = m.scoped ? view.items.filter(r => !r.key.startsWith("chain_")) : view.items;
    list.replaceChildren(...rows.map(r => renderRow(m, r, view.may_edit, draw)));
    hint.textContent = view.may_edit ? "" : m.readOnly;
  };
  const hint = el("p", "note"); hint.dataset.key = "settings-readonly";
  root.append(pausing, hint, list);
  try { draw(await m.ctx.api(m.path, {signal: m.ctx.readSignal || m.ctx.signal})); }
  catch (e) { root.append(el("p", "error", message(e))); }
  return root;
}

/// The Work tab of a project's settings.
export async function workSettings(ctx: WorkerContext): Promise<HTMLElement> {
  if (!ctx.scope) return el("section", "panel", el("h2", "h3", "Work"), "Choose a project first.");
  return screen({ctx, path: ctx.scope + "/settings", scoped: true, title: "Work",
    blurb: "Every setting with the value this project uses. A row set here is the project's own; the others follow the global defaults.",
    resetText: "Reset to global", readOnly: "Only an owner or an admin of the project changes these settings."});
}

/// The Global defaults tab of the account settings.
export async function globalDefaults(ctx: WorkerContext): Promise<HTMLElement> {
  return screen({ctx, path: "/settings", scoped: false, title: "Global defaults",
    blurb: "The defaults of every project on this server. A project may override any of them.",
    resetText: "Reset to default", readOnly: "Only the server's owner changes the global defaults."});
}
