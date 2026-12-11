/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The repeat request of a lead Run: the same rerun.json a reviewer writes, served
// by the same executor (runRepeats) with the same bounds. The result text comes
// back in the same session, before the lead gives its decision. No decision
// kind is added: the request is a turn that ends without a decision.

import { MAX_REQUESTS_PER_REVIEW, REPEAT_MAX } from "@hitmeup/proto";
import { at } from "./json.ts";
import { type Ending, RERUN, RERUN_ENV, withRepeats } from "./runner-review-rerun.ts";

/** How a lead Run ends after its repeat requests: with its decision. */
export const LEAD_ENDING: Ending = {
  scope: "lead Run",
  tail: "Give your decision as before (the decision file, or your last message if you cannot write it). Then stop.\n",
};

/** Whether the hand-off `h` of a lead Run came to the lead through a reviewer's cannot_check. */
export function cameFromCannotCheck(h: unknown): boolean {
  return at(at(h, "ticket"), "cause") === "cannot_check";
}

/**
 * The part of the lead prompt that describes the repeat request. Only a Ticket
 * that came to the lead through cannot_check gets it, and only when the
 * program keeps one session (`session`), so the result can reach the lead.
 */
export function leadRepeatSection(h: unknown, session = true): string {
  if (!session || !cameFromCannotCheck(h)) return "";
  return `This Ticket came to you because a reviewer gave cannot_check. When the criterion it could not check is a repetition criterion, such as 'test X passes N times in a row, one at a time', do not decide on a guess: ask the Runner for the repeated run. Write ${RERUN} (its path is in the environment variable ${RERUN_ENV}) with {"tests":["path/to/x.test.ts"],"times":N,"one_by_one":true}, where times is 1 to ${REPEAT_MAX} and every path is a test file of the candidate, then stop without a decision. The Runner runs the test file(s) N times, one at a time, with the project's own test command, in the candidate's checkout, and sends you the result of every repeat with the machine load as your next prompt. Judge the criterion from those per-repeat results, then give your decision in the same way as without a request. A request over ${REPEAT_MAX} repeats is refused and nothing runs. At most ${MAX_REQUESTS_PER_REVIEW} repeat requests are served in one lead Run. The request is not a decision and adds no decision kind.\n`;
}

/**
 * The follow-up of a lead Run. `take()` reads and removes the request file
 * (undefined: none), `run` executes a valid request and gives its result text.
 * A turn without a request ends the session: the decision is read from its file.
 */
export function leadFollow(
  take: () => string | undefined,
  run: Parameters<typeof withRepeats>[2],
  inner: (said: string) => Promise<string | undefined> = async () => undefined,
): (said: string) => Promise<string | undefined> {
  return withRepeats(inner, take, run, LEAD_ENDING);
}
