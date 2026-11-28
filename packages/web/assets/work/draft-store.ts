/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */
// What the person typed and has not sent, asked from the modules that own it,
// never guessed from the visible screen. Before a reload for new web files
// the drafts are kept in this tab's session storage under the account; the
// next page takes them back once, and its owners claim them where they
// belong. Drafts of a screen the person left wait in memory the same way
// (see `park`). Recovery codes and other one-time data are never kept here.

/// One kept draft. `text` is what the person sees and can copy when the
/// draft cannot go back to its place.
export interface SavedDraft {
  kind: string;
  key: string;
  path: string;
  label: string;
  text: string;
  rev?: unknown;
  data?: any;
}

/// A module that owns drafts. `dirty` holds the automatic reload (also for
/// what is not kept, such as a search). `blockers` explain why even the
/// button may not reload now: a send under way, an unknown send result,
/// attached files, recovery codes on the screen.
export interface DraftSource {
  dirty(): boolean;
  blockers(): string[];
  save(): SavedDraft[];
}

export interface Pending {
  dirty: boolean;
  blockers: string[];
  drafts: SavedDraft[];
}

const STORE = "hmu.web.drafts";
const sources = new Set<DraftSource>();
let restored: SavedDraft[] | null = null;
// The drafts went into the storage for the next page: this page is going away,
// and what its screens leave on the way must not touch that storage.
let leaving = false;

const doc = () => (globalThis as any).document;
function storage(): Storage | null {
  try { return (globalThis as any).sessionStorage ?? null; } catch { return null; }
}
function account(): string {
  return String(doc()?.body?.dataset?.account || "");
}
export function here(): string {
  return String((globalThis as any).location?.pathname || "");
}

/// Register an owner of drafts, until `signal` ends if it is given.
export function addSource(source: DraftSource, signal?: AbortSignal): () => void {
  const drop = () => { sources.delete(source); };
  if (signal?.aborted) return drop;
  sources.add(source);
  signal?.addEventListener("abort", drop, {once: true});
  return drop;
}

function valid(d: any): d is SavedDraft {
  return d && typeof d.kind === "string" && typeof d.key === "string" &&
    typeof d.path === "string" && typeof d.text === "string";
}

/// The drafts kept by the previous page of this tab and account, not yet
/// claimed. They are taken out of the storage at once: they go back once.
export function savedDrafts(): SavedDraft[] {
  if (restored) return restored;
  restored = [];
  const store = storage();
  let raw: string | null = null;
  try { raw = store?.getItem(STORE) ?? null; store?.removeItem(STORE); } catch { raw = null; }
  if (!raw) return restored;
  try {
    const data = JSON.parse(raw);
    const mine = account();
    if (mine && data?.account === mine && Array.isArray(data.drafts)) restored = data.drafts.filter(valid);
  } catch { /* A damaged entry is dropped. */ }
  return restored;
}

/// Keep the drafts of a screen that went away, in memory with the kept drafts
/// of the previous page: they still hold the automatic reload, go into the
/// storage of a reload, and come back when their place is drawn again. A
/// newer draft of the same place replaces an older one.
export function park(drafts: SavedDraft[]): void {
  if (leaving) return;
  const list = savedDrafts();
  for (const draft of drafts) {
    if (!valid(draft)) continue;
    const at = list.findIndex(d => d.kind === draft.kind && d.key === draft.key);
    if (at >= 0) list.splice(at, 1);
    list.push(draft);
  }
}

/// Take the kept draft of one place.
export function claim(kind: string, key: string): SavedDraft | undefined {
  const list = savedDrafts();
  const at = list.findIndex(d => d.kind === kind && d.key === key);
  return at < 0 ? undefined : list.splice(at, 1)[0];
}

/// Take every kept draft of one kind.
export function claimKind(kind: string): SavedDraft[] {
  const list = savedDrafts();
  const taken = list.filter(d => d.kind === kind);
  restored = list.filter(d => d.kind !== kind);
  return taken;
}

/// Drop kept drafts the owner no longer allows, as after a lost access.
export function dropSaved(denied: (draft: SavedDraft) => boolean): void {
  restored = savedDrafts().filter(d => !denied(d));
}

/// Take the kept drafts that `wanted` picks.
export function take(wanted: (draft: SavedDraft) => boolean): SavedDraft[] {
  const list = savedDrafts();
  const taken = list.filter(wanted);
  restored = list.filter(d => !taken.includes(d));
  return taken;
}

/// Take the kept drafts of a screen that was drawn without their place.
/// Chat messages stay with the chat drafts, under the rules of chat access:
/// the chat screen shows them once it knows which chats are still allowed.
export function unplaced(path: string): SavedDraft[] {
  return take(d => d.path === path && d.kind !== "chat");
}

/// Everything that holds a reload, from every owner and every screen.
export function pending(): Pending {
  const out: Pending = {dirty: false, blockers: [], drafts: []};
  for (const source of [...sources]) {
    try {
      if (source.dirty()) out.dirty = true;
      out.blockers.push(...source.blockers());
      out.drafts.push(...source.save());
    } catch (error) {
      console.error(error);
      out.dirty = true;
      out.blockers.push("The drafts on the page could not be checked.");
    }
  }
  const left = savedDrafts();
  if (left.length) { out.dirty = true; out.drafts.push(...left); }
  out.blockers = [...new Set(out.blockers)];
  return out;
}

/// Keep `drafts` for the next page of this tab. `false` when the browser
/// refused: then the page must not reload.
export function persist(drafts: SavedDraft[]): boolean {
  const store = storage();
  // Nothing to keep: a refusing storage does not hold the reload.
  if (!drafts.length) { try { store?.removeItem(STORE); } catch { /* none */ } return true; }
  if (!store) return false;
  try {
    const mine = account();
    if (!mine) return false;
    const text = JSON.stringify({account: mine, drafts});
    store.setItem(STORE, text);
    leaving = store.getItem(STORE) === text;
    return leaving;
  } catch {
    return false;
  }
}

/// Tests start each page afresh; owners stay registered.
export function resetDrafts(): void { restored = null; leaving = false; }
