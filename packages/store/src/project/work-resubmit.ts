/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A fix round that changes no code: the fix Run ends "unchanged", naming the
// candidate's head, and the Ticket goes back to Review with that same
// candidate (its commit, its checks that already passed, no new check run).
// The round was counted when the review returned the Ticket, so this end
// counts no round and no failed Run.

import type { Database } from "bun:sqlite";
import type { Ticket } from "./work.ts";
import { buildReady, candidateRunTx, type Finished, settleBuild } from "./work-review.ts";
import { acceptCappedFixTx } from "./work-review-cap.ts";
import type { End } from "./work-run-route.ts";
import type { Run } from "./work-runs.ts";
import { rule } from "./work-sender.ts";

/** Whether the saved `facts` of a build say that every check passed: there are checks, none failed, none skipped. */
export function checksGreen(c: Database, facts: string | null): boolean {
  if (facts === null) return false;
  return (
    c
      .query<{ ok: number }, [string]>(
        `SELECT json_valid(?1) AND coalesce(json_type(?1,'$.checks')='array',0)
              AND NOT EXISTS(SELECT 1 FROM json_each(?1,'$.checks') d
                             WHERE coalesce(json_extract(d.value,'$.left'),0)=0
                               AND (coalesce(json_extract(d.value,'$.exit'),-1)<>0
                                OR coalesce(json_extract(d.value,'$.skipped'),0)<>0)) AS ok`,
      )
      .get(facts)?.ok === 1
  );
}

/**
 * The candidate that fix Run `run` of `t` sends back unchanged: the Ticket's
 * fix source, while it fits the Ticket's inputs, with all its checks green
 * and the head `head`. A rule error for anything else.
 */
export function fixCandidateTx(c: Database, t: Ticket, run: Run, head: string): Run {
  if (run.purpose !== "fix") throw rule("Only a fix Run can end with the code unchanged.");
  const source = t.fix_source_id === null ? null : candidateRunTx(c, t, t.fix_source_id);
  if (source === null) {
    throw rule(
      "This Ticket has no candidate with the current inputs to send back to review unchanged.",
    );
  }
  if (source.head_sha !== head) {
    throw rule("The head named is not the head of the candidate this fix returns.");
  }
  if (!checksGreen(c, source.facts)) {
    throw rule("The candidate's checks did not all pass, so it cannot go back to review.");
  }
  // An unavailable base diff does not stop it here: buildReady sends it to the lead.
  return source;
}

/**
 * End fix Run `run` as "code unchanged": the Ticket goes to Review with its
 * fix source as the candidate, a review opens when one may happen (else a
 * person is waited for), and the failed Runs in a row are reset.
 */
export function resubmit(
  tx: Database,
  project: string,
  t: Ticket,
  run: Run,
  end: Extract<End, { kind: "unchanged" }>,
  now: number,
): Finished {
  const candidate = fixCandidateTx(tx, t, run, end.head_sha);
  const accepted = acceptCappedFixTx(tx, t, candidate.id, candidate.facts, now);
  if (accepted !== null) return ["accepted", false, accepted, null];
  const [state] = settleBuild(tx, t, true, false, now);
  const waits = buildReady(tx, project, t, candidate, candidate.facts, now);
  return [state, waits, null, null];
}
