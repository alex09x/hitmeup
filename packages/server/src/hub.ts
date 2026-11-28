/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Wakes open streams when a project's event log grows (hitmeup-server
// hub.rs). The signal only carries the project id; streams read the log
// themselves, so a lost signal costs a re-read, never an event. An empty id
// says that credentials changed: every stream checks its own again.

export interface EventHub {
  /** Called with the project id of new events, or "" when credentials changed. */
  listeners: Set<(projectId: string) => void>;
  /** Counts every signal, for work that follows any change. */
  changes: number;
}

export const newHub = (): EventHub => ({ listeners: new Set(), changes: 0 });

function send(h: EventHub, projectId: string): void {
  h.changes += 1;
  for (const f of h.listeners) f(projectId);
}

/** Signal new events in `projectId`. */
export const notify = (h: EventHub, projectId: string) => send(h, projectId);

/** Signal that credentials changed (a device revoked, a session ended). */
export const credentialsChanged = (h: EventHub) => send(h, "");

/** Listen to every signal; the returned function stops listening. */
export function subscribe(h: EventHub, f: (projectId: string) => void): () => void {
  h.listeners.add(f);
  return () => h.listeners.delete(f);
}
