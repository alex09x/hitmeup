/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A role with unsettled work whose grant is gone or changed takes no new work.
// The worker says so once for each role and cause, not on every pass.

import { address, type InstallSlot } from "./worker-install.ts";

const WHY =
  "An occupied/recovering role lost or changed its grant. Resolve its journal before accepting new work.";

/** Say each newly lost role once; a role found again is forgotten, so a later loss is said again. */
export function sayLost(
  said: Map<string, string>,
  lost: InstallSlot[],
  out: (line: string) => void,
): void {
  const now = new Set<string>();
  for (const s of lost) {
    const who = address(s);
    const key = `${who}\0${s.role.role}`;
    const cause = JSON.stringify([s.grant, s.role]);
    now.add(key);
    if (said.get(key) === cause) continue;
    said.set(key, cause);
    out(`${who} takes no new work: ${WHY}\n`);
  }
  for (const key of [...said.keys()]) if (!now.has(key)) said.delete(key);
}
