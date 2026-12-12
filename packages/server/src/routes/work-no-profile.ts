/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A Ticket in Ready with no usable check profile: nobody takes it, so the
// board, the waiting list and the Ticket list say so. Computed when a view is
// built; the stored `waits` of the Ticket is never touched.

import { work as proto } from "@hitmeup/proto";
import type { Ticket } from "@hitmeup/store/src/project/work.ts";
import { workProfiles } from "@hitmeup/store/src/project/work-setup.ts";
import type { InProject } from "../projects.ts";
import { type Waits, waits } from "./work-board-parts.ts";

type Json = Record<string, unknown>;

/** The names of the profiles of the project, by name. */
export function profileNames(ip: InProject): string[] {
  return workProfiles(ip.db).map((p) => p.name);
}

/** True when `t` is in Ready and its profile is missing or names no profile. */
export function lacksProfile(t: Ticket, names: readonly string[]): boolean {
  return t.state === "ready" && (t.profile === null || !names.includes(t.profile));
}

/** The edit command and what to say about the profile to pass. */
function fix(t: Ticket, names: readonly string[]): { cmd: string; text: string } {
  const n = proto.ticketName(t.code, t.n);
  const only = names.length === 1 ? (names[0] as string) : "PROFILE";
  let text = `Existing profiles: ${names.join(", ")}.`;
  if (names.length === 0) text = "The project has no check profile yet.";
  else if (names.length === 1) text = `The only profile is ${only}.`;
  return { cmd: `ticket edit ${n} --profile ${only}`, text };
}

/** The waiting item of a Ticket in Ready with no usable profile, or null. */
export function noProfileWait(hmu: string, t: Ticket, names: readonly string[]): Waits | null {
  if (!lacksProfile(t, names)) return null;
  const n = proto.ticketName(t.code, t.n);
  const f = fix(t, names);
  const have =
    t.profile === null
      ? "has no check profile"
      : `names the profile ${t.profile}, which does not exist`;
  const why = `waits: no check profile. No Runner takes it: it ${have}. ${f.text} Set one.`;
  return waits(hmu, ["ticket", n, t.title], t.updated_at, why, [`ticket show ${n}`, f.cmd]);
}

/** Put `no_profile` and the edit command on the card of a Ticket that lacks a profile. */
export function markNoProfile(card: Json, hmu: string, t: Ticket, names: readonly string[]): void {
  if (!lacksProfile(t, names)) return;
  card.no_profile = true;
  card.no_profile_do = `${hmu} ${fix(t, names).cmd}`;
}
