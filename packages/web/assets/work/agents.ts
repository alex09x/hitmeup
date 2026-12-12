/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */
// «Agents» of the machine-level Settings: the agents of each machine in
// their order, adding one, the machine's parallel limits, and live updates
// from the work stream that keep what the owner has not saved yet. A hint
// that comes before the section is ready, or a read that fails, is followed
// by another read, so the page does not stay stale.
import {el} from "./ui.mjs";
import {paths, normalizeCatalog, onAgents, errorText, running} from "./agents-api.mjs";
import type {Catalog, Hint} from "./agents-api.ts";
import {agentCard, atRev} from "./agents-card.mjs";
import type {AgentCard} from "./agents-card.ts";
import {limitsForm, addForm, note} from "./agents-forms.mjs";
import {summaryBlock} from "./agents-limits.mjs";

export interface AgentsContext { api: (path: string, options?: any) => Promise<any>; signal?: AbortSignal; readSignal?: AbortSignal }
interface Machine { id: string; name: string; can_edit: boolean }
// How long after a failed read the next one starts, how often a machine
// with a running check is read while its stream is quiet, and how often a
// quiet catalog and the list of machines are read anyway, so a hint the
// page never got leaves it stale only for a while.
export const timing = {retry: [2000, 5000, 10000, 30000], checking: 4000, idle: 30000, machines: 60000};

// A read that says the machine is not this account's to see any more.
const lostRead = (e: any) => e?.status === 403 || e?.status === 404;

function machineSection(ctx: AgentsContext, w: Machine, dropped: () => boolean = () => false, lost: () => void = () => {}) {
  const root = el("section", "panel stack agents-machine", el("h2", "h3", w.name));
  root.dataset.key = w.id;
  const summary = el("div", "agents-summary");
  const list = el("div", "stack"), problem = el("p", "error"), status = note();
  problem.setAttribute("role", "alert");
  // Kept drafts of deleted agents are known by their card, not by name: a
  // recreated agent of the same name may be deleted again with its own draft.
  const cards = new Map<string, AgentCard>(), orphans = new Set<AgentCard>();
  let ordered: AgentCard[] = [], catalog: Catalog | null = null, reading: Promise<boolean> | null = null, again = false;
  let failures = 0, timer: any = null;
  const formCtx = {api: ctx.api, signal: ctx.signal, worker: w, rev: () => catalog?.rev ?? 0, catalog: () => catalog, reread: () => reread()};
  const limits = limitsForm(formCtx);
  let add: ReturnType<typeof addForm> | null = null;
  root.append(problem);

  function apply(next: Catalog) {
    const first = !catalog;
    catalog = next;
    problem.textContent = "";
    if (first) {
      root.append(el("p", "note", next.editable ? "The order is used only when Jev does not answer." : "Read only: only the machine's owner changes its agents."));
      root.append(summary, list, limits.node);
      if (next.editable) { add = addForm(formCtx); root.append(add.node); }
      root.append(status);
    }
    for (const [name, card] of cards) if (!next.agents.some(a => a.name === name) && !card.saving()) {
      // Deleted elsewhere: a card with unsaved edits stays, so they are not lost.
      if (next.editable && card.dirty()) {
        status.textContent = "The agent " + name + " you were editing was deleted in another page. Your edits are kept below.";
        card.gone(); orphans.add(card);
      }
      cards.delete(name);
    }
    ordered = next.agents.map(a => {
      const card = cards.get(a.name);
      if (card) { card.update(a); return card; }
      const made: AgentCard = agentCard({api: ctx.api, signal: ctx.signal, worker: w, editable: next.editable, rev: () => catalog?.rev ?? 0,
        latest: name => catalog?.agents.find(x => x.name === name) || null, reread, move, renamed, forget: () => forget(made)}, a);
      cards.set(a.name, made); return made;
    });
    draw();
    summary.replaceChildren(...[summaryBlock(next.agents)].filter(Boolean) as HTMLElement[]);
    limits.update(next.limits, next.agents.map(a => a.name), next.editable);
  }
  // Cards move as nodes, so an open editor keeps its input.
  function draw() {
    const nodes = [...ordered, ...orphans.values()].map(c => c.node);
    list.replaceChildren(...(nodes.length ? nodes : [el("p", "note", "No agents on this machine yet.")]));
  }
  function forget(card: AgentCard) { if (orphans.delete(card)) { status.textContent = ""; draw(); } }
  function renamed(from: string, to: string) {
    const card = cards.get(from);
    if (card) { cards.delete(from); cards.set(to, card); }
  }
  let gone = false;
  const alive = () => !ctx.signal?.aborted && !dropped() && !gone;
  function later(ms: number) {
    clearTimeout(timer);
    if (!alive()) return;
    timer = setTimeout(() => { timer = null; void reread(); }, ms);
  }
  ctx.signal?.addEventListener("abort", () => clearTimeout(timer), {once: true});
  async function readOnce(): Promise<boolean> {
    try {
      apply(normalizeCatalog(await ctx.api(paths.read(w.id), {signal: ctx.signal}), w.can_edit));
      failures = 0;
      return true;
    } catch (e: any) {
      if (!alive()) return false;
      failures++;
      // Revoked or no longer shared: the machine list decides what stays.
      if (lostRead(e)) lost();
      problem.textContent = errorText(e) + (catalog ? " What is shown may be out of date; reading again…" : " Reading again…");
      return false;
    }
  }
  // One read at a time; hints that come during a read get one more read.
  // A failed read is tried again later, and a running check is followed
  // until it ends, even if no hint comes.
  function reread(): Promise<boolean> {
    if (reading) { again = true; return reading; }
    reading = (async () => {
      let ok = false;
      do { again = false; ok = await readOnce(); } while (again && alive());
      reading = null;
      if (!ok) later(timing.retry[Math.min(failures, timing.retry.length) - 1]);
      else later(catalog?.agents.some(a => running(a.open_check)) ? timing.checking : timing.idle);
      return ok;
    })();
    return reading;
  }
  async function move(name: string, by: number) {
    try {
      await atRev({rev: () => catalog?.rev ?? 0, reread}, rev => {
        const names = (catalog?.agents || []).map(a => a.name), at = names.indexOf(name), to = at + by;
        if (at < 0 || to < 0 || to >= names.length) return Promise.resolve(null);
        [names[at], names[to]] = [names[to], names[at]];
        return ctx.api(paths.list(w.id), {method: "PATCH", body: {if_rev: rev, order: names}, signal: ctx.signal});
      });
      status.textContent = "";
      await reread();
    } catch (e) { status.textContent = errorText(e); }
  }
  // Off the machine list but holding unsaved input: kept on screen, not read.
  function lose() {
    if (gone) return;
    gone = true; clearTimeout(timer);
    problem.textContent = "This machine is no longer available to you. Your unsaved input is kept here; it cannot be saved.";
  }
  return {root, reread, lose, isGone: () => gone, ready: () => Boolean(catalog),
    dirty: () => [...cards.values(), ...orphans.values()].some(c => c.dirty()) || limits.dirty() || Boolean(add?.dirty())};
}

export async function agentsSettings(ctx: AgentsContext): Promise<HTMLElement> {
  const root = el("section", "stack agents-settings", el("h2", "h3", "Agents"),
    el("p", "note", "For every run Jev picks the agent, model and effort among the enabled, approved and connected agents, by their descriptions, prices and weekly limits. Roles are not bound to agents."));
  // The settings screen keeps this section, with its unsaved input, as one piece.
  root.setAttribute("data-action", "agents");
  const body = el("div", "stack");
  root.append(body);
  type Section = {worker: Machine} & ReturnType<typeof machineSection>;
  let sections: Section[] = [], built = false, missed = false, listing: Promise<void> | null = null;
  // Listen before the first reads: a hint that comes before they are done
  // is not dropped; it gets one more read when they are.
  let shown = false, builtAt = 0;
  // A section the screen replaced (it kept another one) stops listening
  // and reading: once it was on the page, or a while after it was built.
  function dropped() {
    const connected = (root as any).isConnected;
    if (connected) shown = true;
    return connected === false && built && (shown || Date.now() - builtAt > 5000);
  }
  const stop = onAgents((h: Hint) => {
    if (!built) { missed = true; return; }
    if (dropped()) { stop(); return; }
    if (h.reset) { void relist(); for (const s of sections) void s.reread(); return; }
    for (const key of h.machines || []) {
      const s = sections.find(s => s.worker.id === key && !s.isGone());
      if (s) void s.reread(); else void relist();
    }
  }, ctx.signal);
  const section = (w: Machine): Section => ({worker: w, ...machineSection(ctx, w, dropped, () => void relist())});
  // Only the first read uses the draw's own signal: a stream reset aborts it
  // while this section may stay on the page, so later reads use the visit's.
  const machines = async (signal = ctx.signal): Promise<Machine[]> =>
    ((await ctx.api(paths.machines, {signal}))?.items || [])
      .filter((w: any) => w?.id && !w.revoked_at).map((w: any) => ({id: String(w.id), name: String(w.name || w.id), can_edit: w.can_edit === true}));
  // The machines again: a new one gets its section, a gone one loses it
  // unless it holds unsaved input.
  function relist(): Promise<void> {
    if (listing) return listing;
    listing = (async () => {
      try {
        const list = await machines();
        const next: Section[] = [];
        for (const w of list) {
          const had = sections.find(s => s.worker.id === w.id && s.worker.can_edit === w.can_edit && !s.isGone());
          if (had) { next.push(had); continue; }
          const made = section(w);
          next.push(made); void made.reread();
        }
        // A machine that is gone stops being read; with unsaved input its
        // section stays, saying why.
        for (const s of sections) if (!next.includes(s)) { s.lose(); if (s.dirty()) next.push(s); }
        sections = next;
        body.replaceChildren(...(sections.length ? sections.map(s => s.root) : [empty()]));
      } catch (e) {
        if (!ctx.signal?.aborted && !dropped()) {
          setTimeout(() => { if (!ctx.signal?.aborted && !dropped()) void relist(); }, timing.retry[1]);
        }
      }
      finally { listing = null; }
    })();
    return listing;
  }
  const empty = () => el("p", "note", "No machines enrolled, and none serves your projects. Enroll a machine to give it agents.");
  // The machines are read again now and then, as each catalog is, whether
  // the first read worked or not.
  let tick: any = null;
  const every = () => { clearTimeout(tick); tick = setTimeout(() => {
    if (ctx.signal?.aborted || dropped()) return;
    void relist().finally(every);
  }, timing.machines); };
  ctx.signal?.addEventListener("abort", () => clearTimeout(tick), {once: true});
  (root as any).agentsDirty = () => sections.some(s => s.dirty());
  let list: Machine[];
  try { list = await machines(ctx.readSignal || ctx.signal); }
  catch (e) {
    // Shown until a read again (by a hint, or a little later) succeeds.
    built = true; builtAt = Date.now(); body.append(el("p", "error", errorText(e) + " Reading again…"));
    setTimeout(() => { if (!ctx.signal?.aborted && !dropped()) void relist(); }, timing.retry[0]);
    every();
    return root;
  }
  sections = list.map(section);
  body.replaceChildren(...(sections.length ? sections.map(s => s.root) : [empty()]));
  await Promise.all(sections.map(s => s.reread()));
  built = true; builtAt = Date.now();
  if (missed) { void relist(); for (const s of sections) void s.reread(); }
  every();
  return root;
}
