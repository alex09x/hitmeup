/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The Run branches of a closed Request, as the Queue of a repository asks for
// them (no Rust counterpart): `POST …/queue/cleanup` `{repo}` lists, for
// Requests that are closed (landed in main, or their group released) and not
// yet reported cleaned, the branches `hmu/<ticket>/<run>` of all their
// Tickets, cancelled and replaced ones included. `POST
// …/queue/cleanup/{code}/done` `{repo}` reports a Request cleaned: it is not
// listed again.

import { z } from "zod";

/** The request of the list and of the report: the repository of the Queue. */
export const CleanupRequest = z.strictObject({ repo: z.string().min(1).max(200) });
export type CleanupRequest = z.infer<typeof CleanupRequest>;

/** One Run branch of a closed Request. */
export const RunBranch = z.strictObject({
  /** The Ticket the Run belongs to, as the Queue names it (`site#1`). */
  ticket: z.string().min(1),
  /** The state of that Ticket: `done`, `cancelled`, `superseded`, … */
  ticket_state: z.string().min(1),
  run: z.string().min(1),
  /** The branch without `refs/heads/`: `hmu/<ticket>/<run>`. */
  branch: z.string().min(1),
  /** A landing Ticket that has not landed still refers to this branch: keep it. */
  held: z.boolean(),
  /** The Ticket that holds the branch; null when `held` is false. */
  held_by: z.string().nullable(),
});
export type RunBranch = z.infer<typeof RunBranch>;

/** A closed Request with the branches its Tickets left in the repository. */
export const ClosedRequest = z.strictObject({
  /** The Request's code. */
  request: z.string().min(1),
  /** Why it is closed: its own landing in main, or the release of its group. */
  closed_by: z.enum(["landed", "group_released"]),
  branches: z.array(RunBranch),
});
export type ClosedRequest = z.infer<typeof ClosedRequest>;

/** The answer of the list. */
export const CleanupList = z.strictObject({ requests: z.array(ClosedRequest) });
export type CleanupList = z.infer<typeof CleanupList>;

/** The answer of the report: false when the Request was reported cleaned already. */
export const CleanupDone = z.strictObject({ applied: z.boolean() });
export type CleanupDone = z.infer<typeof CleanupDone>;
