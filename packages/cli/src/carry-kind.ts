/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// What a carry-over is kept for and what it holds: the subject of a Run (the
// Ticket of a build and of a lead Run, the Request of a shape Run, the question
// of a coordinator job), and the kind of saved folder a Run continues in (a
// build Run's checkout, or the files a planning Run wrote).

import { str } from "./runner-place.ts";
import type { ResumeRecord } from "./saved-work.ts";

/** The subject of a build Run: its Ticket. */
export const ticketOf = (h: unknown) => str(h, "ticket", "id") || str(h, "ticket", "name");

/**
 * The subject a Run's carry-over is kept for: the Request of a shape Run (and
 * of a plan review or plan lead round), the question message of a coordinator
 * job, else the Ticket.
 */
export function subjectOf(h: unknown): string {
  const purpose = str(h, "run", "purpose");
  if (purpose === "shape" || purpose === "plan_review" || purpose === "plan_lead")
    return str(h, "request", "id") || str(h, "request", "name") || str(h, "request", "code");
  if (purpose === "coordinate") return str(h, "job", "message");
  return ticketOf(h);
}

/**
 * The identity a Run takes and leaves carry-overs by: its claim when the
 * hand-off names one (a coordinator job: its question and fence), else its id.
 */
export const claimIdOf = (h: unknown): string => str(h, "run", "claim") || str(h, "run", "id");

/** The kind of saved folder a Run continues in: a build Run's checkout, or the files a planning Run wrote. */
export interface CarryKind {
  /** Why the saved record is not of this kind; undefined when it is. */
  foreign: (r: ResumeRecord) => string | undefined;
  /** Whether the agent of the saved Run (its folder, its record) is past its work. */
  done: (folder: string, r: ResumeRecord) => boolean;
}
