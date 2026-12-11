/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The short human "next step" of a Ticket that waits for a person, and the
// moves a person has in that state (the ticket view's `next_step`).

import type { ProjectDb } from "@hitmeup/store/src/project/index.ts";
import { personMayAct, type Ticket } from "@hitmeup/store/src/project/work.ts";
import { workRun } from "@hitmeup/store/src/project/work-runs.ts";
import { conflicted, evidence } from "./runs-core.ts";

/** Whether the candidate of `t` is the resolution of a merge conflict that nobody checked. */
export function conflictUnchecked(db: ProjectDb, t: Ticket): boolean {
  const id = t.candidate_id ?? t.accepted_candidate_id;
  const run = id === null ? null : workRun(db, id);
  if (run === null) return false;
  try {
    return conflicted(evidence(run));
  } catch {
    return false;
  }
}

/** What a person does next with `t`, in a sentence; null when it waits for no person. */
export function nextStep(
  db: ProjectDb,
  t: Ticket,
  queue: string | null,
  max: number,
  delegated: boolean,
): string | null {
  if (t.state === "queue" && queue === "refused_person") {
    return "The queue is paused: the remote refused the landing three times. Fix the cause, then press Resume landing, or end the Ticket.";
  }
  if (t.state === "queue" && queue === "unknown_person") {
    return "The landing result is unknown. Make sure an enrolled Queue device is running, then press Resume landing: the Queue releases the entry and reads the base again to see whether the candidate landed. Or end the Ticket (a cancel then waits for the remote outcome).";
  }
  if (t.state === "review" && t.waits === "person") {
    if (delegated) {
      return "The peer returned a result. Check the candidate, then accept it or return it.";
    }
    if (conflictUnchecked(db, t)) {
      return "The agent resolved a merge conflict and no one has checked the resolution. Read the diff against the base: Accept candidate if it keeps what the base had, Return for a fix if not.";
    }
    if (t.failed_reviews > 0) {
      return "The reviewer could not finish a verdict. Check the candidate yourself, then accept it or return it for a fix.";
    }
    if (t.escalated && t.fix_round >= max) {
      return "A stronger agent was tried and the criteria are still not met (or none was available). Read the open criteria, then accept the candidate, return it once more, or end the Ticket as Cancelled or Superseded.";
    }
    if (t.note?.startsWith("The review return limit was reached")) {
      return "Automatic review is paused at the return limit. Read the review history, then accept the candidate, return it for a fix, or end the Ticket as Cancelled or Superseded.";
    }
    return "No reviewer takes this by itself. Check the candidate and its checks, then accept it or return it for a fix.";
  }
  if (t.state === "ready" && t.escalated && !personMayAct(t.waits)) {
    return "A stronger agent builds the fix. Wait for it: accept, return or cancel is offered only if it fails review or none is available.";
  }
  if (t.state === "ready" && t.waits === "lead") {
    return "Its Runs ended with no green result several times in a row: it waits for the lead. You may still act: read why, then press Resume to start it again, or end the Ticket. If its candidate passed every check and needs no change, press Back to Review (hmu ticket move NAME review) to have it reviewed again.";
  }
  if (t.state === "ready" && t.waits === "person") {
    return "Its Runs ended with no green result several times in a row. Read why, then press Resume to start it again, or end the Ticket. If its candidate passed every check and needs no change, press Back to Review (hmu ticket move NAME review) to have it reviewed again.";
  }
  if (t.state === "backlog" && t.waits === "person") {
    return "A Ticket it waited for was cancelled or superseded. Press Move to Ready to go on without it, or end the Ticket.";
  }
  if (t.waits === "no_runner") {
    return "No Runner is allowed to take this Ticket. Allow a Runner for it, or end the Ticket.";
  }
  return null;
}
