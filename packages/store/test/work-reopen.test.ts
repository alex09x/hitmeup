/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A done Ticket that group review reopens begins a new cycle: its lead rounds,
// failed Runs, review returns and the marks of the old cycle start from 0, the
// journal of the reopening keeps the old values, the note holds only the new
// reason, and the next build that reaches Review gets a lead Run again.

import { expect, test } from "bun:test";
import { write } from "../src/conn.ts";
import { workLeadAnswer, workLeadOf } from "../src/project/lead-answer.ts";
import { workLeadPending } from "../src/project/lead-runs.ts";
import { sendBackTx } from "../src/project/request-groups-fix.ts";
import { createGroupsTx } from "../src/project/request-groups-write.ts";
import { workRequest } from "../src/project/work.ts";
import { type LeadWorld, leadWorld } from "./lead-support.ts";

const OLD_NOTE =
  "The lead used 2 of 2 rounds; a person decides. The full base diff is unavailable. A person must check the resolution.";

/** T1 used both lead rounds (lead_rounds_max 2), waits for a person, then landed: done with the old cycle. */
function doneAfterTwoRounds(): LeadWorld {
  const l = leadWorld();
  l.round(null, "the lead gave up");
  l.round(null, "the lead gave up again");
  expect(l.used()).toBe(2);
  expect(l.ticket().waits).toBe("person");
  expect(l.log("lead_limit")).toHaveLength(1);
  // The Request is in group g1 (grouped while it was still building).
  write(l.db, (c) => createGroupsTx(c, null, [{ requests: ["R-1"], reason: "One." }], "A", 50));
  l.sql((c) => {
    c.run(
      `UPDATE work_tickets SET state='done', waits=NULL, holder=NULL, failed_runs=3, review_returns=2,
              failed_reviews=1, escalated=1, note=?1, accepted_candidate_id=candidate_id WHERE id='T1'`,
      [OLD_NOTE],
    );
    c.run("UPDATE work_requests SET state='done' WHERE id='R1'");
    c.run("UPDATE work_requests SET issue_number=11 WHERE id='R1'");
  });
  return l;
}

/** The name of T1 (`code#1`). */
const nameOf = (l: LeadWorld): string =>
  l.sql(
    (c) =>
      c
        .query<{ n: string }, []>(
          "SELECT r.code || '#' || t.n AS n FROM work_tickets t JOIN work_requests r ON r.id=t.request_id WHERE t.id='T1'",
        )
        .get()?.n ?? "",
  );

/** Group review of group g1 sends a problem in `a.txt` back to T1. */
function groupReviewReturns(l: LeadWorld, source: "review" | "ci" = "review"): string[] {
  const name = nameOf(l);
  return write(l.db, (c) => {
    const g = c
      .query<{ id: string; code: string }, []>("SELECT id, code FROM request_groups")
      .get();
    if (g === null) throw new Error("no group");
    return sendBackTx(
      c,
      g,
      source,
      "c".repeat(40),
      [{ file: "a.txt", why: "The footer ignores the header." }],
      [{ ticket: name, files: ["a.txt"] }],
      "A",
      5_000,
    );
  });
}

/** T1's counters and marks of its cycle, as stored. */
const counters = (l: LeadWorld) =>
  l.sql((c) =>
    c
      .query<Record<string, number>, []>(
        `SELECT lead_rounds, failed_runs, review_returns, failed_reviews, escalated
           FROM work_tickets WHERE id='T1'`,
      )
      .get(),
  );
const RESET = {
  lead_rounds: 0,
  failed_runs: 0,
  review_returns: 0,
  failed_reviews: 0,
  escalated: 0,
};

test("c1: group review reopens a Ticket with lead_rounds 2 of 2: its counters are 0 and the next Review gets a lead Run", () => {
  const l = doneAfterTwoRounds();
  expect(groupReviewReturns(l)).toEqual([nameOf(l)]);
  expect(l.ticket()).toMatchObject({ state: "ready", purpose: "fix", waits: null });
  expect(counters(l)).toEqual(RESET);
  expect(workRequest(l.db, "R1")?.state).toBe("building");
  // The next build reaches Review; the Ticket goes to the lead again, not to a person.
  l.built();
  expect(l.ticket().state).toBe("review");
  const run = l.open();
  expect(run).not.toBeNull();
  expect(run?.round).toBe(1);
  expect(l.ticket().waits).toBe("lead");
  expect(l.log("lead_limit")).toHaveLength(1);
  // The lead's own rounds of the old cycle are kept.
  expect(l.runs().filter((r) => r.state === "failed")).toHaveLength(2);
});

test("a question from the new round one is shown and answerable with old rounds in history", () => {
  const l = doneAfterTwoRounds();
  groupReviewReturns(l);
  l.built();
  const run = l.open();
  if (run === null) throw new Error("no lead run opened after reopening");
  expect(run.round).toBe(1);
  l.end(l.claim(run), {
    kind: "ask",
    reason: "Both locations fit the request.",
    question: "Where should the heading go?",
    options: ["Main page", "About page"],
    recommended: 1,
  });
  expect(workLeadOf(l.db, "T1")?.question).toMatchObject({
    run_id: run.id,
    round: 1,
    question: "Where should the heading go?",
  });
  const answered = workLeadAnswer(
    l.db,
    "T1",
    l.ticket().rev,
    { option: 2, text: "Keep the main page as it is." },
    { actor: "B", role: null, now: 0 },
    l.lines(),
  );
  expect(answered.waits).toBe("lead");
  expect(workLeadPending(l.db)).toMatchObject([{ ticket_id: "T1", round: 2 }]);
  const view = workLeadOf(l.db, "T1");
  expect(view?.question).toBeNull();
  expect(view?.rounds.filter((round) => round.kind === "failed")).toHaveLength(2);
  expect(view?.rounds.find((round) => round.kind === "ask")?.answer).toEqual({
    option: 2,
    text: "Keep the main page as it is.",
  });
});

test("c2: the journal entry of the reopening records the old lead_rounds, failed_runs and review_returns", () => {
  const l = doneAfterTwoRounds();
  groupReviewReturns(l);
  const entry = l.log("group_fix").at(-1);
  expect([entry?.from_state, entry?.to_state]).toEqual(["done", "ready"]);
  expect(entry?.note).toContain("lead_rounds 2");
  expect(entry?.note).toContain("failed_runs 3");
  expect(entry?.note).toContain("review_returns 2");
  expect(entry?.note).toContain("failed_reviews 1");
  expect(entry?.note).toContain("escalated 1");
  expect(entry?.note).toContain("The footer ignores the header.");
});

test("c3: after a reopening the note holds only the new reason", () => {
  const l = doneAfterTwoRounds();
  expect(l.ticket().note).toContain("The full base diff is unavailable");
  groupReviewReturns(l);
  const note = l.ticket().note ?? "";
  expect(note).toContain("The footer ignores the header.");
  expect(note).not.toContain("The full base diff is unavailable");
  expect(note).not.toContain("The lead used 2 of 2 rounds; a person decides");
  expect(note.startsWith("The group review of group")).toBe(true);
});

test("c4: a group-CI reopening resets the cycle the same way and does not count", () => {
  const l = doneAfterTwoRounds();
  expect(groupReviewReturns(l, "ci")).toEqual([nameOf(l)]);
  expect(l.ticket().state).toBe("ready");
  expect(counters(l)).toEqual(RESET);
  const note = l.ticket().note ?? "";
  expect(note.startsWith("The CI of the group's PR of group")).toBe(true);
  expect(note).not.toContain("The full base diff is unavailable");
  expect(l.log("group_fix").at(-1)?.note).toContain("lead_rounds 2");
  const reopens = l.sql(
    (c) =>
      c.query<{ n: number }, []>("SELECT group_reopens AS n FROM work_tickets WHERE id='T1'").get()
        ?.n,
  );
  expect(reopens).toBe(0);
});
