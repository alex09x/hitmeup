/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Who may review a question round (no Rust counterpart): an enrolled reviewer
// of a model family other than the planner's, allowed to post in the Request's
// chat. Used when a round is routed and again while it waits for a claim.

import type { Database } from "bun:sqlite";
import { isKind } from "../error.ts";
import type { ProjectDb } from "./index.ts";
import type { Request } from "./work.ts";
import type { Planner } from "./work-plan-review.ts";
import { ROLE_REVIEWER } from "./work-run-assignment.ts";
import { senderTx } from "./work-sender.ts";
import { runnerTx } from "./work-setup.ts";

/** Whether `agent` of model family `family` may review a draft or round `planner` wrote. */
export function independent(planner: Planner, agent: string, family: string | null): boolean {
  return (
    planner.agent_id !== agent &&
    planner.family !== null &&
    family !== null &&
    planner.family.toLowerCase() !== family.toLowerCase()
  );
}

/** Whether some enrolled reviewer of another model family may review a round `planner` wrote in `r`'s chat. */
export function reviewerExists(
  c: Database,
  db: ProjectDb,
  r: Request,
  planner: Planner,
  now: number,
): boolean {
  const pairs = c
    .query<{ agent_id: string; device_id: string }, [string]>(
      `SELECT w.agent_id AS agent_id, w.device_id AS device_id FROM work_runners w
         JOIN functional_roles f ON f.principal_id=w.agent_id AND f.role=?1
         WHERE w.revoked_at IS NULL ORDER BY w.agent_id`,
    )
    .all(ROLE_REVIEWER);
  for (const { agent_id: agent, device_id: device } of pairs) {
    const runner = runnerTx(c, agent, device);
    if (runner === null || !independent(planner, agent, runner.family)) continue;
    try {
      senderTx(
        c,
        db.projectId,
        r.chat_id,
        { actor: agent, role: ROLE_REVIEWER, now },
        r.created_seq,
      );
      return true;
    } catch (e) {
      if (!isKind(e, "forbidden") && !isKind(e, "work_rule")) throw e;
    }
  }
  return false;
}
