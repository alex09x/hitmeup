/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */
import {el, button, field} from "./ui.mjs";
export {el, button, field};
export interface WorkerContext {
  api: (path: string, options?: any) => Promise<any>;
  scope?: string; role?: string; signal?: AbortSignal; readSignal?: AbortSignal;
  go?: (route: any) => void | Promise<void>;
  refresh?: () => Promise<unknown>;
}
export const roles = ["shape", "build", "review", "queue", "chat"];
export function message(e: any) { return e?.status === 403 ? "Insufficient rights. Ask an administrator." : e?.message || "Request failed. Try again."; }
export function status() {
  const n = el("p", "note"); n.setAttribute("role", "status"); n.setAttribute("aria-live", "polite"); return n;
}

export function select(label: string, entries: Array<[string, string]>) {
  const input = el("select", "field") as HTMLSelectElement;
  input.setAttribute("aria-label", label);
  for (const [value, text] of [["", "Select…"], ...entries]) {
    const option = el("option", "", text); option.value = value; input.append(option);
  }
  return {input, node: el("label", "stack", label, input)};
}
export function workers(data: any): any[] { return Array.isArray(data) ? data : data.items || data.workers || []; }
export function approved(w: any) { return !w.revoked_at && w.status !== "revoked" && w.approved !== false; }
export function templates(w: any): string[] { return (w?.report?.templates || []).map((t: any) => typeof t === "string" ? t : t.name).filter(Boolean); }
export function machinePicker(list: any[]) { return select("Approved machine", list.filter(approved).map(w => [w.id, w.name])); }
// Only public metadata is shown; never serialize a report wholesale.
export function reportView(report: any) {
  const root = el("div", "stack");
  const recipes=report?.recipes||report?.roles||[];
  if(recipes.length){
    const table=el("table","worker-recipes"),head=el("tr","",...["Role","Recipe","Tool and model","Family"].map(label=>el("th","",label)));
    table.append(el("thead","",head));
    const rows=el("tbody","");
    for(const r of recipes)rows.append(el("tr","",el("th","",r.role||r.name),el("td","",r.recipe),el("td","",[r.tool,r.model].filter(Boolean).join(" · ")),el("td","",r.family)));
    table.append(rows);root.append(table);
  }
  const names=templates({report});
  if(names.length)root.append(el("div","row",el("strong","note","Check templates"),...names.map(name=>el("span","chip",name))));
  return root;
}
export function overrideFields() {
  const fields = roles.map(role => ({role, ...field(role + " recipe override")}));
  return {node: el("fieldset", "panel", el("legend", "h3", "Optional role recipes"), ...fields.map(f => f.node)), fields,
    value: () => Object.fromEntries(fields.filter(f => f.input.value.trim()).map(f => [f.role, f.input.value.trim()]))};
}
