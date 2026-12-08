/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */
// Typed and chosen values of forms, given by the module that draws the form.
// A field counts as a draft when it differs from what the form showed when it
// was drawn: a prefilled field without a change is not a draft. A kept value
// goes back only to the same place at the same revision, into a field that
// still shows what it showed then; otherwise the text is shown for copying and
// never replaces newer data.
import {el, button} from "./ui.mjs";
import {addSource, claim, dropSaved, here, park, unplaced, type SavedDraft} from "./draft-store.mjs";

type Control = {value: string; checked?: boolean; type?: string; tagName?: string; isConnected?: boolean;
  options?: ArrayLike<{value: string}>; dispatchEvent?: (event: Event) => boolean; onchange?: any};
/// One input, textarea or select, or a group of radio buttons.
export type Field = Control | Control[];

export interface FormDraft {
  key: string;
  label: string;
  fields: Record<string, Field>;
  rev?: unknown;
  signal?: AbortSignal;
  /// An open editor is a draft even when nothing in it changed.
  open?: () => boolean;
  /// Why a reload must wait: a send of this form under way, an unknown result.
  blocker?: () => string | null;
  /// Fields kept with every draft of the form, changed or not, such as the
  /// group a new Request is written for. Such a value goes back as it was,
  /// never left to a newer default; when it cannot, nothing of the draft goes
  /// in and its text is shown for copying.
  always?: string[];
  /// After kept values went back into the fields.
  onRestore?: (values: Record<string, string>) => void;
  /// The project roles that may see this form. A kept draft of a form the
  /// person may no longer see is dropped, never shown for copying.
  project?: string;
  roles?: string[];
}

interface Tracked extends FormDraft { path: string; initial: Record<string, string>; }

const tracked = new Set<Tracked>();
const notes = new Set<{node: any; draft: SavedDraft}>();
const doc = () => (globalThis as any).document;

function read(field: Field): string {
  if (Array.isArray(field)) return field.find(c => c.checked)?.value ?? "";
  if (field.type === "checkbox") return field.checked ? "on" : "";
  return String(field.value ?? "");
}
function fire(control: Control) {
  if (typeof control.dispatchEvent === "function" && typeof Event === "function")
    control.dispatchEvent(new Event("change", {bubbles: true}));
  else if (typeof control.onchange === "function") control.onchange();
}
function fits(field: Field, value: string): boolean {
  if (Array.isArray(field)) return value === "" || field.some(c => c.value === value);
  if (String(field.tagName).toLowerCase() === "select" && field.options)
    return Array.from(field.options).some(o => o.value === value);
  return true;
}
function write(field: Field, value: string): boolean {
  if (Array.isArray(field)) {
    const pick = field.find(c => c.value === value);
    if (!pick) return value === "";
    pick.checked = true; fire(pick); return true;
  }
  if (field.type === "checkbox") { field.checked = value === "on"; fire(field); return true; }
  if (String(field.tagName).toLowerCase() === "select" && field.options &&
      !Array.from(field.options).some(o => o.value === value)) return false;
  field.value = value; fire(field); return true;
}
const controls = (t: Tracked): Control[] => Object.values(t.fields).flatMap(f => Array.isArray(f) ? f : [f]);
const live = (t: Tracked) => !t.signal?.aborted && controls(t).some(c => c.isConnected !== false);
const changed = (t: Tracked) => Object.entries(t.fields).some(([name, f]) => read(f) !== t.initial[name]);
const holds = (t: Tracked) => changed(t) || !!t.open?.();
const always = (t: {always?: string[]}, name: string) => !!t.always?.includes(name);
function values(t: Tracked): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [name, f] of Object.entries(t.fields))
    if (read(f) !== t.initial[name] || t.open?.() || always(t, name)) out[name] = read(f);
  return out;
}

function current(): Tracked[] {
  const seen = new Set<string>(), out: Tracked[] = [];
  for (const t of tracked) {
    if (!live(t) || seen.has(t.key)) continue;
    seen.add(t.key); out.push(t);
  }
  return out;
}

function saved(t: Tracked): SavedDraft {
  const kept = values(t), initial: Record<string, string> = {};
  for (const name of Object.keys(kept)) initial[name] = t.initial[name];
  return {kind: "form", key: t.key, path: t.path, label: t.label, rev: t.rev,
    data: {values: kept, initial, project: t.project, roles: t.roles},
    text: Object.entries(kept).filter(([name, v]) => v.trim() && (!always(t, name) || v !== t.initial[name]))
      .map(([, v]) => v).join("\n\n")};
}

addSource({
  dirty: () => current().some(holds) || [...notes].some(n => n.node.isConnected !== false),
  blockers: () => current().map(t => t.blocker?.() || "").filter(Boolean),
  save: () => [
    ...current().filter(holds).map(saved),
    ...[...notes].filter(n => n.node.isConnected !== false).map(n => n.draft),
  ],
});

/// A form whose screen went away keeps its draft: it holds the reload and
/// comes back when the form is drawn again. A newer form of the same place
/// drawn meanwhile owns the place instead.
function leave(entry: Tracked): void {
  if (!tracked.delete(entry)) return;
  if ([...tracked].some(t => t.key === entry.key && live(t))) return;
  try { if (holds(entry)) park([saved(entry)]); } catch (error) { console.error(error); }
}

/// Whether `node` holds a form with a draft: a refresh keeps such a form.
export function holdsDraft(node: any): boolean {
  if (typeof node?.contains !== "function") return false;
  return current().some(t => holds(t) && controls(t).some(c => node.contains(c)));
}

/// Follow a form drawn now, and put back what was kept for it. Returns a note
/// to show beside the form when the kept text could not go back.
export function trackFields(form: FormDraft): HTMLElement | null {
  const entry: Tracked = {...form, path: here(), initial: {}};
  for (const [name, f] of Object.entries(form.fields)) entry.initial[name] = read(f);
  for (const old of tracked) if (old.key === form.key && !live(old)) tracked.delete(old);
  tracked.add(entry);
  form.signal?.addEventListener("abort", () => leave(entry), {once: true});
  const saved = claim("form", form.key);
  if (!saved) return null;
  const kept: Record<string, string> = saved.data?.values || {};
  if (form.rev !== undefined && saved.rev !== form.rev) return keptNote(saved, "changed");
  // A value kept with the draft as its context (the group of a new Request)
  // that has no place now keeps the whole draft out of the form.
  for (const [name, value] of Object.entries(kept))
    if (always(form, name) && (!form.fields[name] || !fits(form.fields[name], value))) return keptNote(saved, "changed");
  // Without a revision, a field that shows other data than when the draft
  // was written keeps the new data; the kept value is shown for copying.
  const was: Record<string, string> | undefined = saved.data?.initial;
  const missed: string[] = [], newer: string[] = [], put: Record<string, string> = {};
  for (const [name, value] of Object.entries(kept)) {
    const f = form.fields[name];
    if (f && was && name in was && was[name] !== entry.initial[name] && !always(form, name)) newer.push(value);
    else if (!f || !write(f, value)) missed.push(value);
    else put[name] = value;
  }
  if (Object.keys(put).length) form.onRestore?.(put);
  const text = (list: string[]) => list.filter(v => v.trim()).join("\n\n");
  if (newer.length) return keptNote({...saved, text: text([...newer, ...missed])}, "changed");
  return missed.length ? keptNote({...saved, text: text(missed)}, "missing") : null;
}

/// The form changed `control` by itself, as a board choosing a new default
/// group after a live update: its value is the new unchanged state.
/// With `value`, the unchanged state is that value instead of what the control
/// shows now: a save settles what it sent, and a later edit stays a draft.
export function settle(control: Control, value?: string): void {
  for (const t of tracked)
    for (const [name, f] of Object.entries(t.fields))
      if (f === control || (Array.isArray(f) && f.includes(control))) t.initial[name] = value ?? read(f);
}

const reasons: Record<string, string> = {
  changed: "This place changed after the draft was saved. The text was not put over the new data; copy it if you need it.",
  missing: "This draft's place was not found. Copy the text if you need it.",
};

/// A kept text the person can read and copy. It stays until hidden, and it is
/// kept again if the page reloads before that.
export function keptNote(draft: SavedDraft, reason: "changed" | "missing"): HTMLElement {
  const text = el("pre", "work-text draft-kept__text", draft.text);
  const node = el("section", "draft-kept", el("strong", "", draft.label), el("p", "note", reasons[reason]), text);
  node.setAttribute("role", "note");
  const entry = {node, draft};
  const copy = button("Copy", "btn btn--line", () => {
    void (globalThis as any).navigator?.clipboard?.writeText?.(draft.text)?.catch?.(() => {});
  });
  const hide = button("Hide", "btn btn--line", () => { notes.delete(entry); node.remove(); });
  node.append(el("div", "row", copy, hide));
  notes.add(entry);
  return node;
}

/// The current role of the person in a project; `undefined` when not known.
export type RoleOf = (project: string) => string | undefined;

/// Whether a kept draft may be shown to a person whose roles `roleOf` gives:
/// a form drawn only for some roles is shown only while one of them is held.
export function allowed(draft: SavedDraft, roleOf?: RoleOf): boolean {
  const roles = draft.data?.roles;
  if (!Array.isArray(roles)) return true;
  const role = roleOf?.(String(draft.data?.project ?? ""));
  return role !== undefined && roles.includes(role);
}

/// Take away the kept texts on display that `denied` no longer allows, with
/// the copies a reload would keep of them.
export function dropNotes(denied: (draft: SavedDraft) => boolean): void {
  for (const entry of [...notes]) {
    if (!denied(entry.draft)) continue;
    notes.delete(entry);
    entry.node.remove?.();
  }
}

/// Drop kept form drafts whose project role is gone, as after a lost access:
/// also those of screens not on display, which would hold reloads unseen,
/// and those already shown for copying.
export function keepFormRoles(roleOf: RoleOf): void {
  const denied = (d: SavedDraft) => d.kind === "form" && !allowed(d, roleOf);
  dropSaved(denied);
  dropNotes(denied);
}

/// Show the kept drafts of the screen at `path` that found no place on it.
/// A draft of a form the person may no longer see is dropped unseen.
export function showUnplaced(path: string = here(), roleOf?: RoleOf): void {
  for (const draft of unplaced(path)) if (allowed(draft, roleOf)) showKept(keptNote(draft, "missing"));
}

/// Show a kept text above the screen, where redrawing the screen keeps it.
export function showKept(note: HTMLElement): void {
  const document = doc();
  let box = document?.getElementById?.("kept-drafts");
  if (!box) {
    box = el("div", "kept-drafts");
    box.id = "kept-drafts";
    const main = document?.getElementById?.("content");
    if (main?.parentNode) main.parentNode.insertBefore(box, main); else document?.body?.append?.(box);
  }
  box.append(note);
}

/// Tests start each page afresh.
export function resetForms(): void { tracked.clear(); notes.clear(); }
