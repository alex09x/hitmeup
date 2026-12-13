/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Where a Ticket goes when reviews cannot settle it (no Rust counterpart):
// the stronger agent's build also failed review, no stronger agent was
// available, or a review could not check the criteria. It goes to the lead
// when the project has an agent that can take the coordinator role; the
// round limit is kept by openRoundTx (a Ticket whose rounds are used waits
// for a person with the summary). Otherwise it waits for a person as before.

import type { Database } from "bun:sqlite";
import { isKind } from "../error.ts";
import {
  handOverTx,
  type LeadCause,
  leadRoundsMaxTx,
  leadRoundsTx,
  openRoundTx,
} from "./lead-core.ts";
import type { By, Ticket } from "./work.ts";
import { senderTx } from "./work-sender.ts";
import { runnerTx } from "./work-setup.ts";
import { ROLE } from "./work-shape.ts";

/** Whether an enrolled agent of the coordinator role may act in the chat of Ticket `t` now. */
export function leadAvailable(c: Database, project: string, t: Ticket, now: number): boolean {
  const pairs = c
    .query<{ agent_id: string; device_id: string }, [string]>(
      `SELECT w.agent_id AS agent_id, w.device_id AS device_id FROM work_runners w JOIN functional_roles f
            ON f.principal_id=w.agent_id AND f.role=?1 WHERE w.revoked_at IS NULL ORDER BY w.agent_id`,
    )
    .all(ROLE);
  for (const { agent_id: agent, device_id: device } of pairs) {
    if (runnerTx(c, agent, device) === null) continue;
    try {
      senderTx(c, project, t.chat_id, { actor: agent, role: ROLE, now }, t.request_seq);
      return true;
    } catch (e) {
      if (!isKind(e, "forbidden") && !isKind(e, "work_rule")) throw e;
    }
  }
  return false;
}

/**
 * Hand Ticket `t` to the lead for `cause` after a change that already raised
 * the Ticket's revision by one (`t` is the Ticket as it was before). Whether
 * the Ticket now waits for the lead or, with its rounds used, for a person:
 * false when no agent can take the coordinator role, and nothing is changed.
 */
export function routeToLeadTx(
  c: Database,
  project: string,
  t: Ticket,
  cause: LeadCause,
  actor: string,
  now: number,
): boolean {
  const by = { actor, role: null, now };
  // Rounds used: the person gets the round summary whether or not a coordinator exists.
  if (leadRoundsTx(c, t.id) >= leadRoundsMaxTx(c)) {
    handOverTx(c, t, by, true);
    return true;
  }
  if (!leadAvailable(c, project, t, now)) return false;
  openRoundTx(c, t, cause, by, true);
  return true;
}

/** A capped critical finding gets one recommendation, or goes straight to a person. */
export function routeReviewCapTx(
  c: Database,
  t: Ticket,
  by: By,
  bumped: boolean,
  detail: string,
): string {
  const project = c
    .query<{ value: string }, []>("SELECT value FROM meta WHERE key='project_id'")
    .get();
  if (project !== null && leadAvailable(c, project.value, t, by.now)) {
    const note = `${detail} A person decides after the lead's recommendation.`;
    openRoundTx(c, t, "review_cap", by, bumped, note);
    return note;
  }
  const note = `${detail} No coordinator is available. A person decides.`;
  handOverTx(c, t, by, bumped, note);
  return note;
}
