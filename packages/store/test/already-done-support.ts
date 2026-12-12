/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Short ways to end a build "already done" and to review that claim, for the
// tests of work-already-done.ts.

import type { VerdictOutcome } from "../src/project/work-run-route.ts";
import type { Run } from "../src/project/work-runs.ts";
import { sha, type World } from "./resubmit-support.ts";

export const EVIDENCE = "  src/page.ts:12 renders the heading; test/page.test.ts checks it.  ";

/** The main head an already-done build checked. */
export const MAIN = sha("c");

export const alreadyDone = (head = MAIN, evidence = EVIDENCE) => ({
  kind: "already_done" as const,
  head_sha: head,
  evidence,
});

/** A verdict text with criterion c1 as `outcome`. */
export const verdictText = (outcome: VerdictOutcome) =>
  JSON.stringify({
    criteria: [
      {
        id: "c1",
        outcome,
        reason: outcome === "not_met" ? "The heading is not on main" : null,
      },
    ],
    findings: [],
  });

/** A build of the Ticket that ends already done at `head`: the Run as it ended. */
export function claimedDone(w: World, head = MAIN): Run {
  const run = w.claim("build", w.builder);
  w.end(run, w.builder, alreadyDone(head));
  return w.run(run.id);
}

/** A review Run of the Ticket's candidate, claimed by the reviewer. */
export function reviewRun(w: World): Run {
  return w.claim("review", w.reviewer, w.ticket().candidate_id);
}

/** End review `run` with `outcome`, checked at base = head = `at` (the candidate's head by default). */
export function settleAt(w: World, run: Run, outcome: VerdictOutcome, at?: string) {
  const build = w.run(run.candidate_id ?? "");
  const head = at ?? build.head_sha ?? "";
  return w.end(run, w.reviewer, {
    kind: "review",
    candidate: w.ticket().candidate_id ?? "",
    base_sha: at ?? build.base_sha ?? "",
    head_sha: head,
    verdict: verdictText(outcome),
    outcome,
  });
}

/** The open intents of Ticket T1: their purposes. */
export const openIntents = (w: World) =>
  w.sql((c) =>
    c
      .query<{ p: string }, []>(
        "SELECT purpose AS p FROM work_dispatch WHERE ticket_id='T1' AND state='open' ORDER BY created_at",
      )
      .all()
      .map((r) => r.p),
  );

/** How many completed reviews returned Ticket T1. */
export const returns = (w: World) =>
  w.sql(
    (c) =>
      c.query<{ n: number }, []>("SELECT review_returns AS n FROM work_tickets WHERE id='T1'").get()
        ?.n,
  );
