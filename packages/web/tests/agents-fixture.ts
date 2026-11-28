/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */
// A small DOM and an in-memory server of a machine's agent catalog for the
// tests of the «Agents» settings. Each change moves the revision and is told
// to every open page, as the work stream tells it (`machines`).
import {agentsChanged} from "../assets/work/agents-api.ts";

export class Element {
  children: any[] = []; attributes: any = {}; handlers: any = {}; style: any = {}; dataset: any = {};
  value = ""; checked = false; disabled = false; type = ""; className = ""; open = false; id = "";
  constructor(public tagName: string) {}
  append(...nodes: any[]) { this.children.push(...nodes.filter(n => n != null)); }
  replaceChildren(...nodes: any[]) { this.children = []; this.append(...nodes); }
  setAttribute(k: string, v: any) { this.attributes[k] = String(v); }
  getAttribute(k: string) { return this.attributes[k] ?? null; }
  addEventListener(k: string, fn: any) { this.handlers[k] = fn; }
  click() { return this.disabled ? undefined : this.handlers.click?.(); }
  get textContent(): string { return this.children.map(n => n instanceof Element ? n.textContent : String(n)).join(""); }
  set textContent(v: string) { this.children = [v]; }
}
export const dom = () => ({createElement: (t: string) => new Element(t)}) as any;
export const all = (n: any): any[] => [n, ...n.children.filter((v: any) => v instanceof Element).flatMap(all)];
export const byLabel = (n: any, label: string) => all(n).find(v => v.attributes["aria-label"] === label);
export const buttonText = (n: any, text: string) => all(n).find(v => v.tagName === "button" && (v.textContent === text || v.attributes["aria-label"] === text));
export const settle = async () => { for (let i = 0; i < 30; i++) await new Promise(r => setTimeout(r, 0)); };

const fail = (status: number, message: string, code = "") => Object.assign(new Error(message), {status, code});
const ACP = "/opt/bin/claude-agent-acp";
// What crosses the wire: JSON, as `fetch` sends it and `res.json()` reads it.
const wire = (v: any) => JSON.parse(JSON.stringify(v));

// The server as `/me/agent-machines`, the viewer read and the owner's
// catalog routes answer. A viewer (a member of a project the machine
// serves) knows it by another key and reads it only.
export function server({viewer = false} = {}) {
  const w = "w1", key = viewer ? "vkey" : w;
  let rev = 3, n = 0;
  const agents: any[] = [
    {name: "claude-code", command: {program: ACP}, protocol: "acp", family: "anthropic", description: "Builds well.", enabled: true,
      fallback_model: "sonnet", position: 0, efforts: ["low", "medium", "high"], approval: "approved", digest: "d".repeat(64),
      models: [{id: "sonnet", enabled: true, description: "Fast", price: {input_usd: 3, output_usd: 15}}]},
    {name: "codex", command: {program: "/opt/bin/codex-acp", args: ["--quiet"]}, protocol: "acp", family: "openai", description: "Reviews.",
      enabled: true, weekly_threshold: 0.1, position: 1, efforts: ["medium", "high"], approval: "awaiting", digest: "e".repeat(64), models: []},
  ];
  let concurrency: any = {total: 4, per_agent: {codex: 2}};
  const checks: any[] = [], calls: any[] = [];
  // `gone`: the machine was revoked or is no longer shared with this account.
  const state = {quiet: false, failReads: 0, gone: false};
  const tell = () => { rev++; if (!state.quiet) agentsChanged({machines: [key]}); };
  const find = (name: string) => agents.find(a => a.name === name) || (() => { throw fail(404, "This machine has no agent `" + name + "`."); })();
  const fresh = (r: number) => { if (r !== rev) throw fail(409, "This item changed since it was read.", "work.stale"); };
  function view() {
    const byAgent: any = Object.create(null);
    for (const a of agents) {
      const mine = checks.filter(c => c.agent === a.name && c.digest === a.digest);
      const open = [...mine].reverse().find(c => ["pending", "taken"].includes(c.state)) || null;
      const last = [...mine].reverse().find(c => !["pending", "taken"].includes(c.state)) || null;
      if (open || last) byAgent[a.name] = {open: structuredClone(open), last: structuredClone(last)};
    }
    return {worker_id: key, rev, agents: structuredClone(agents), concurrency: wire(concurrency), checks: byAgent, can_edit: !viewer};
  }
  const digestOf = (c: any) => "x" + JSON.stringify(c);
  async function api(path: string, o: any = {}) {
    const method = o.method || "GET";
    if (o.body !== undefined) o = {...o, body: wire(o.body)};
    calls.push([method, path, o.body]);
    const [raw, query = ""] = path.split("?");
    // What `fetch` sends: `.` and `..` segments are folded away before the server sees them.
    const route = new URL(raw, "http://page.test").pathname;
    const p = route.split("/").map(decodeURIComponent);
    if (route === "/me/agent-machines") return {items: state.gone ? [] : [{id: key, name: "Studio", can_edit: !viewer}]};
    if (state.gone) throw fail(403, "Only the account that enrolled this machine sees and edits its agents.");
    if (route === "/me/agent-machines/" + key + "/agents") {
      if (state.failReads > 0) { state.failReads--; throw fail(503, "The server is busy."); }
      return view();
    }
    if (viewer || route.startsWith("/me/agent-machines")) throw fail(403, "Only the account that enrolled this machine sees and edits its agents.");
    const list = "/me/workers/" + w + "/agents";
    if (route === list && method === "POST") {
      fresh(o.body.if_rev);
      const {if_rev, ...a} = o.body;
      agents.push({...a, position: agents.length, approval: "awaiting", digest: digestOf(a.command)}); tell(); return view();
    }
    if (route === list && method === "PATCH") {
      fresh(o.body.if_rev);
      if (o.body.order) agents.sort((x, y) => o.body.order.indexOf(x.name) - o.body.order.indexOf(y.name));
      if (o.body.concurrency) concurrency = wire(o.body.concurrency);
      tell(); return view();
    }
    const a = find(p[5]);
    if (p.length === 6 && method === "PUT") {
      fresh(o.body.if_rev);
      const {if_rev, ...next} = o.body;
      const moved = JSON.stringify(next.command) !== JSON.stringify(a.command);
      Object.keys(a).forEach(k => { if (!["position", "approval", "digest"].includes(k)) delete a[k]; });
      Object.assign(a, next);
      if (moved) { a.approval = "awaiting"; a.digest = digestOf(next.command); }
      tell(); return view();
    }
    if (p.length === 6 && method === "DELETE") { fresh(Number(query.split("=")[1])); agents.splice(agents.indexOf(a), 1); delete concurrency.per_agent[a.name]; tell(); return view(); }
    if (p[6] === "checks" && method === "POST") {
      if (a.approval !== "approved") throw fail(409, "The command of `" + a.name + "` is waiting for approval on the machine, so it is not checked.", "agent.awaiting_approval");
      const c = {id: "c" + ++n, agent: a.name, digest: o.body.digest, state: "pending", result: null, reason: null};
      checks.push(c); rev--; tell(); return structuredClone(c);
    }
    if (p[6] === "models" && p[7] === "apply") {
      fresh(o.body.if_rev);
      const c = checks.find(c => c.id === o.body.check), added: string[] = [];
      for (const m of c.result.models) if (!a.models.some((x: any) => x.id === m.id)) { a.models.push({id: m.id, enabled: false}); added.push(m.id); }
      tell(); return {...view(), added};
    }
    throw fail(404, "Unknown path " + method + " " + path);
  }
  // The machine took a check and sent what it found.
  function machineAnswers(id: string, result: any, reason: string | null = null) {
    const c = checks.find(c => c.id === id);
    c.state = "done"; c.result = result; c.reason = reason;
    rev--; tell();
  }
  return {api, calls, agents, checks, state, rev: () => rev, machineAnswers, concurrency: () => wire(concurrency),
    // The owner allowed the command in the machine's terminal.
    approve: (name: string) => { find(name).approval = "approved"; tell(); },
    // Another page changed it: through the API, so the revision moves.
    elsewhere: (change: (list: any[]) => void) => { change(agents); tell(); }};
}
