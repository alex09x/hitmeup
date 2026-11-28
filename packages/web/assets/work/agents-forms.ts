/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */
// The forms of a machine beside its agents: its limits of parallel runs and
// adding an agent. Unsaved values stay through live updates.
import {el, button} from "./ui.mjs";
import {paths, agentBody, wholeOrNull, errorText, limitOf, withLimit, copyLimits, EFFORTS} from "./agents-api.mjs";
import type {Catalog, Limits} from "./agents-api.ts";
import {settingsFields, lockAll} from "./agents-editor.mjs";
import {atRev} from "./agents-card.mjs";

export interface FormContext {
  api: (path: string, options?: any) => Promise<any>; signal?: AbortSignal;
  worker: {id: string; name: string};
  rev: () => number; catalog: () => Catalog | null; reread: () => Promise<unknown>;
}
export function note() { const n = el("p", "note"); n.setAttribute("role", "status"); n.setAttribute("aria-live", "polite"); return n; }
const field = (label: string, v: number | null) => {
  const input = el("input", "field") as HTMLInputElement; input.value = v === null ? "" : String(v); input.setAttribute("aria-label", label);
  return {input, node: el("label", "stack", label, input), initial: input.value};
};

// The most runs at once on the machine, and per agent (empty: no own limit).
export function limitsForm(ctx: FormContext) {
  const node = el("fieldset", "panel agents-limits", el("legend", "h3", "Parallel runs"));
  const status = note();
  let base: Limits = {total: 1, per_agent: {}}, names: string[] = [], controls: Array<{name: string | null; input: any; initial: string}> = [];
  const legend = () => el("legend", "h3", "Parallel runs");
  function draw(limits: Limits, agents: string[], editable: boolean) {
    base = {total: limits.total, per_agent: copyLimits(limits.per_agent)}; names = agents;
    if (!editable) {
      const each = agents.filter(n => limitOf(limits.per_agent, n) !== null).map(n => n + " " + limitOf(limits.per_agent, n));
      node.replaceChildren(legend(), el("p", "note", "At most " + limits.total + " runs at once on this machine" + (each.length ? "; per agent: " + each.join(", ") : "") + "."));
      controls = []; return;
    }
    const total = field("Most runs at once on " + ctx.worker.name, limits.total);
    const per = agents.map(n => ({name: n, ...field("Most runs at once · " + n, limitOf(limits.per_agent, n))}));
    controls = [{name: null, ...total}, ...per];
    const save = button("Save limits", "btn btn--primary", async () => {
      if (save.disabled) return;
      const lock = (on: boolean) => lockAll([save, ...controls.map(c => c.input)], on);
      lock(true); status.textContent = "Saving…";
      try {
        await atRev(ctx, rev => {
          // Only the values edited here go over the newest limits.
          const latest = ctx.catalog()?.limits || base, next = {total: latest.total, per_agent: latest.per_agent};
          for (const c of controls) {
            if (c.input.value === c.initial) continue;
            const v = wholeOrNull(c.input.value, c.name ? "The limit of " + c.name : "The machine limit", 1, 64);
            if (c.name === null) { if (v === null) throw new Error("Enter the machine limit: a whole number from 1 to 64."); next.total = v; }
            else next.per_agent = withLimit(next.per_agent, c.name, v);
          }
          const known = new Set(ctx.catalog()?.agents.map(a => a.name) || names);
          for (const k of Object.keys(next.per_agent)) if (!known.has(k)) next.per_agent = withLimit(next.per_agent, k, null);
          return ctx.api(paths.list(ctx.worker.id), {method: "PATCH", body: {if_rev: rev, concurrency: next}, signal: ctx.signal});
        });
        controls = []; status.textContent = "Limits saved.";
        await ctx.reread();
      } catch (e) { status.textContent = errorText(e); lock(false); }
    });
    save.setAttribute("aria-label", "Save limits · " + ctx.worker.name);
    node.replaceChildren(legend(), el("div", "row", total.node, ...per.map(p => p.node)),
      el("p", "note", "Empty per agent: only the machine limit applies."), save, status);
  }
  const dirty = () => controls.some(c => c.input.value !== c.initial);
  return {node, dirty, update(limits: Limits, agents: string[], editable: boolean) {
    if (editable && dirty()) {
      if (JSON.stringify(limits) !== JSON.stringify(base) || JSON.stringify(agents) !== JSON.stringify(names))
        status.textContent = "The limits or agents changed in another page. Your unsaved values stay until you save them.";
      return;
    }
    draw(limits, agents, editable);
  }};
}

// A new agent goes last in order, with every effort on and no models yet.
export function addForm(ctx: FormContext) {
  const node = el("details", "worker-advanced");
  let fields = settingsFields(null, "new agent on " + ctx.worker.name);
  const status = note();
  function draw() {
    const create = button("Add agent", "btn btn--primary", async () => {
      if (create.disabled) return;
      let values;
      try { values = fields.values(); } catch (e) { status.textContent = errorText(e); return; }
      const lock = (on: boolean) => { lockAll([create], on); fields.lock(on); };
      lock(true); status.textContent = "Adding…";
      const agent = {...values, efforts: [...EFFORTS], fallback_model: "", models: [], digest: "", awaiting: true, open_check: null, last_check: null};
      try {
        await atRev(ctx, rev => ctx.api(paths.list(ctx.worker.id), {method: "POST", body: agentBody(agent, rev), signal: ctx.signal}));
        fields = settingsFields(null, "new agent on " + ctx.worker.name); draw(); node.open = false;
        status.textContent = "Agent added. Its command waits for approval on the machine before it is run.";
        await ctx.reread();
      } catch (e) { lock(false); status.textContent = errorText(e); }
    });
    create.setAttribute("aria-label", "Add agent · " + ctx.worker.name);
    node.replaceChildren(el("summary", "h3", "Add an agent"), fields.node, create, status);
  }
  draw();
  return {node, dirty: () => fields.dirty()};
}
