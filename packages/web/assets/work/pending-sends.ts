/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */
// Sends that outlive the screen they started on, such as a new Request or a
// new group. A send under way, and a send whose result is unknown, hold the
// reload with their reason until they are settled: the send ends, or the
// person sends the same again with the same key, or gives it up. Leaving the
// screen settles nothing, so a send is never cut off by it.
import {addSource} from "./draft-store.mjs";

export interface Reasons {
  /// Why a reload waits while the send is under way.
  busy: string;
  /// Why a reload waits while its result is unknown, and how to settle it.
  unknown: string;
}

export interface Send {
  id: string;
  project: string;
  /// The idempotency key: a repeat of the same data uses it again.
  key: string;
  data: unknown;
  busy: boolean;
  unknown: boolean;
  reasons: Reasons;
}

const sends = new Map<string, Send>();
const watchers = new Set<() => void>();

addSource({
  dirty: () => sends.size > 0,
  blockers: () => [...sends.values()].map(s => s.busy ? s.reasons.busy : s.reasons.unknown),
  save: () => [],
});

function changed() {
  for (const watch of [...watchers]) {
    try { watch(); } catch (error) { console.error(error); }
  }
}

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/// Whether an error leaves the result of a send unknown: no answer, a
/// server failure, a timeout or a limit.
export function uncertain(error: any): boolean {
  const status = error?.status;
  return !status || status >= 500 || status === 408 || status === 429;
}

/// The send `id` not settled yet.
export function pendingSend(id: string): Send | undefined { return sends.get(id); }

/// Send `data` once under `id`. A send of the same data whose result is
/// unknown goes again with its key; other data starts a new send. A known
/// refusal or a success settles it; an unknown result keeps it.
export async function trackedSend<T>(id: string, project: string, data: unknown, reasons: Reasons,
    send: (key: string) => Promise<T>): Promise<T> {
  let entry = sends.get(id);
  if (entry?.busy) throw new Error(reasons.busy);
  if (!entry || !same(entry.data, data)) entry = {id, project, key: crypto.randomUUID(), data, busy: false, unknown: false, reasons};
  entry.reasons = reasons; entry.busy = true; entry.unknown = false;
  sends.set(id, entry);
  changed();
  try {
    const result = await send(entry.key);
    if (sends.get(id) === entry) sends.delete(id);
    return result;
  } catch (error) {
    if (sends.get(id) === entry) {
      if (uncertain(error)) entry.unknown = true; else sends.delete(id);
    }
    throw error;
  } finally {
    entry.busy = false;
    changed();
  }
}

/// The person gave up a send whose result is unknown, as by changing what it
/// would send. A send under way stays until it ends.
export function forgetSend(id: string, keep?: (data: unknown) => boolean): void {
  const entry = sends.get(id);
  if (!entry || entry.busy || keep?.(entry.data)) return;
  sends.delete(id);
  changed();
}

/// Drop the sends of projects the person may no longer use.
export function keepSendProjects(allowed: (project: string) => boolean): void {
  for (const [id, entry] of sends) if (!entry.busy && !allowed(entry.project)) sends.delete(id);
  changed();
}

/// Hear each change of the sends, until `signal` ends.
export function onSends(watch: () => void, signal?: AbortSignal): void {
  if (signal?.aborted) return;
  watchers.add(watch);
  signal?.addEventListener("abort", () => watchers.delete(watch), {once: true});
}

/// Tests start each page afresh.
export function resetSends(): void { sends.clear(); watchers.clear(); }
