/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// What wakes open streams (hitmeup-server hub.rs, the part routes need now):
// a changed credential makes every open stream check its own again.

export interface EventHub {
  /** Listeners woken when a token, device or session may have ended. */
  credentials: Set<() => void>;
}

export const newHub = (): EventHub => ({ credentials: new Set() });

/** Tell every open stream to check its credential again. */
export function credentialsChanged(h: EventHub): void {
  for (const f of h.credentials) f();
}
