/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The end of a group: the whole-group review, the one PR after it passed, the
// CI, the one merge, the closing of the issues, and the send-back of a problem
// to the Ticket whose landed changes it concerns. Each report is safe to
// repeat, and a step out of order is refused.

import { expect, test } from "bun:test";
import type { groups } from "@hitmeup/proto";
import { write } from "../src/conn.ts";
import { requestGroup } from "../src/project/request-groups.ts";
import {
  endJobs,
  endReport,
  reviewJobs,
  reviewVerdict,
  sweepEnds,
} from "../src/project/request-groups-end.ts";
import { createGroupsTx } from "../src/project/request-groups-write.ts";
import { workRequest, workTicketById } from "../src/project/work.ts";
import { workDispatchOpen } from "../src/project/work-dispatch.ts";
import { publishMinorTx, rememberMinorTx } from "../src/project/work-review-cap.ts";
import { type Board, newBoard } from "./board-support.ts";

const H1 = "a".repeat(40);
const H2 = "b".repeat(40);
const PR = { kind: "pr", head: H1, number: 7, url: "https://example.test/pull/7" } as const;

/** A repository `web`, Requests r1 and r2 (issues 11 and 12) with a Ticket each, and the working group g1 of them. */
function stand(): Board {
  const b = newBoard();
  for (const n of [1, 2]) {
    const r = b.building(`R${n}`, `r${n}`);
    b.ticket(`T${n}`, r.id);
  }
  write(b.db, (c) => {
    // The Tickets were made Ready with a build intent; these tests start from none.
    c.run("UPDATE work_dispatch SET state='retired', ended_at=1");
    c.run(
      "INSERT INTO work_repos(name, url, base, set_by, set_at) VALUES ('web', 'u', 'main', 'A', 1)",
    );
    c.run("UPDATE work_requests SET issue_number=10+CAST(substr(code,2) AS INTEGER)");
    createGroupsTx(c, null, [{ requests: ["r1", "r2"], reason: "Together." }], "A", 50);
    c.run(
      "UPDATE request_groups SET state='working', branch='hmu/group/g1', branch_made_at=1 WHERE code='g1'",
    );
  });
  return b;
}

/** Every Request and Ticket of the group landed. */
const landAll = (b: Board) =>
  write(b.db, (c) => {
    c.run("UPDATE work_tickets SET state='done'");
    c.run("UPDATE work_requests SET state='done'");
  });

const state = (b: Board) => requestGroup(b.db, "g1")?.state;
const job = (b: Board) => endJobs(b.db, "web")[0];
const report = (b: Board, r: groups.EndReport) => endReport(b.db, "web", "g1", r, "A");
const setting = (b: Board, key: string, value: string) =>
  write(b.db, (c) =>
    c.run("INSERT INTO settings(key, value, updated_at, updated_by) VALUES (?1,?2,1,'A')", [
      key,
      value,
    ]),
  );
const diff = (b: Board, head = H1) =>
  report(b, {
    kind: "diff",
    head,
    diff: "diff --git a/a.txt b/a.txt\n",
    tickets: [
      { ticket: "r1#1", files: ["a.txt"] },
      { ticket: "r2#1", files: ["b.txt"] },
    ],
  });
const verdict = (b: Board, v: Partial<groups.ReviewVerdict> = {}) =>
  reviewVerdict(b.db, "g1", { head: H1, pass: true, findings: [], ...v }, "A");

/** The group, landed, through the review and the PR to the CI. */
function toCi(b: Board): void {
  landAll(b);
  sweepEnds(b.db);
  diff(b);
  verdict(b);
  report(b, PR);
}

test("a group goes to its review only when every Request is done and every fix has landed", () => {
  const b = stand();
  expect(sweepEnds(b.db)).toBe(0);
  write(b.db, (c) => c.run("UPDATE work_requests SET state='done' WHERE code='r1'"));
  expect(sweepEnds(b.db)).toBe(0);
  expect(state(b)).toBe("working");
  landAll(b);
  expect(sweepEnds(b.db)).toBe(1);
  expect(state(b)).toBe("group_review");
  // The Queue is asked for the whole diff first; nothing else.
  expect(job(b)).toMatchObject({ code: "g1", action: "diff", branch: "hmu/group/g1" });
  expect(job(b)?.requests.map((r) => r.issue_number)).toEqual([11, 12]);
  // A second sweep changes nothing.
  expect(sweepEnds(b.db)).toBe(0);
});

test("c1: the PR is opened only after the review of that diff passed", () => {
  const b = stand();
  landAll(b);
  sweepEnds(b.db);
  // No diff yet: no PR, no verdict to give.
  expect(() => report(b, PR)).toThrow("only after its review passed");
  expect(diff(b).applied).toBe(true);
  // The agent has the whole diff; the Queue has nothing to do until a verdict.
  expect(job(b)).toBeUndefined();
  expect(reviewJobs(b.db).map((j) => [j.code, j.head, j.diff, j.tickets.length])).toEqual([
    ["g1", H1, "diff --git a/a.txt b/a.txt\n", 2],
  ]);
  expect(() => report(b, PR)).toThrow("only after its review passed");
  // A verdict on another head changes nothing; the right one lets the PR open.
  expect(verdict(b, { head: H2 }).applied).toBe(false);
  const reviewRev = reviewJobs(b.db)[0]?.review_rev ?? 0;
  expect(verdict(b, { review_rev: reviewRev - 1 }).applied).toBe(false);
  expect(verdict(b, { review_rev: reviewRev }).applied).toBe(true);
  expect(verdict(b).applied).toBe(false);
  expect(job(b)).toMatchObject({ action: "pr", head: H1 });
  // A PR for a head the review did not pass on is not recorded.
  expect(report(b, { ...PR, head: H2 }).applied).toBe(false);
  expect(report(b, PR)).toEqual({ applied: true, state: "full_test" });
  expect(requestGroup(b.db, "g1")?.pr_url).toBe(PR.url);
  expect(report(b, PR).applied).toBe(false);
});

test("c2: the merge waits for a green CI, happens once, and the issues are closed after it", () => {
  const b = stand();
  toCi(b);
  expect(job(b)).toMatchObject({ action: "ci", head: H1, pr_number: 7 });
  expect(() => report(b, { kind: "merged", sha: H2 })).toThrow("only after");
  // A green report about another head is stale.
  expect(report(b, { kind: "ci_green", head: H2 }).applied).toBe(false);
  expect(report(b, { kind: "ci_green", head: H1 })).toEqual({ applied: true, state: "merging" });
  expect(job(b)).toMatchObject({ action: "merge", pr_number: 7 });
  expect(report(b, { kind: "merged", sha: H2 })).toEqual({ applied: true, state: "merging" });
  // Restart safety: the same merge reported again is nothing new, and the group stays put.
  expect(report(b, { kind: "merged", sha: H2 }).applied).toBe(false);
  expect(requestGroup(b.db, "g1")?.merged_at).not.toBeNull();
  expect(job(b)).toMatchObject({ action: "close_issues", issues: [11, 12] });
  report(b, { kind: "issue_closed", number: 11 });
  expect(job(b)).toMatchObject({ action: "close_issues", issues: [12] });
  expect(state(b)).toBe("merging");
  expect(report(b, { kind: "issue_closed", number: 12 }).state).toBe("done");
  expect(job(b)).toBeUndefined();
  // Everything again after a restart: nothing moves.
  expect(report(b, { kind: "merged", sha: H2 }).applied).toBe(false);
  expect(state(b)).toBe("done");
});

test("a nonblocking observation leaves Done Tickets alone and the group can open its PR", () => {
  const b = stand();
  write(b.db, (c) => rememberMinorTx(c, "T1", ["Already fixed in an individual round."]));
  landAll(b);
  sweepEnds(b.db);
  diff(b);
  expect(() =>
    verdict(b, {
      findings: [
        { file: "a.txt", why: "Invalid or missing severity", severity: "other" as "minor" },
      ],
    }),
  ).toThrow("severity");
  expect(workTicketById(b.db, "T1")?.review_rounds).toBe(0);
  const answer = {
    findings: [{ file: "a.txt", severity: "minor" as const, why: "Consider a clearer example." }],
  };
  expect(verdict(b, answer).applied).toBe(true);
  expect(verdict(b, answer).applied).toBe(false);
  expect(job(b)?.action).toBe("pr");
  expect(workTicketById(b.db, "T1")).toMatchObject({ state: "done", review_rounds: 1 });
  expect(workTicketById(b.db, "T2")).toMatchObject({ state: "done", review_rounds: 0 });
  expect(
    write(b.db, (c) => c.query("SELECT text FROM work_requests WHERE state='inbox'").all()),
  ).toEqual([{ text: "Review of r1#1\n\na.txt: Consider a clearer example." }]);
});

test("group minor findings create fresh work when the existing follow-up has landed", () => {
  const b = stand();
  const original = workTicketById(b.db, "T1");
  if (!original) throw new Error("No source Ticket");
  write(b.db, (c) => publishMinorTx(b.db, c, original, "A", 80, ["Individual observation"]));
  landAll(b);
  write(b.db, (c) => c.run("UPDATE work_tickets SET review_rounds=3 WHERE id='T1'"));
  sweepEnds(b.db);
  diff(b);
  const v = { findings: [{ file: "a.txt", severity: "minor" as const, why: "Group observation" }] };
  expect(verdict(b, v).applied).toBe(true);
  expect(verdict(b, v).applied).toBe(false);
  expect(workTicketById(b.db, "T1")).toMatchObject({ state: "done", review_rounds: 4 });
  expect(
    write(b.db, (c) =>
      c.query("SELECT state,text FROM work_tickets WHERE title LIKE 'Follow up on %'").all(),
    ),
  ).toEqual([
    {
      state: "done",
      text: "Review of r1#1\n\nIndividual observation",
    },
  ]);
  expect(
    write(b.db, (c) => c.query("SELECT text FROM work_requests WHERE state='inbox'").all()),
  ).toEqual([{ text: "Review of r1#1\n\na.txt: Group observation" }]);
});

test("c3: an observation on a Request in Building gives a Ready follow-up with a build intent", () => {
  const b = stand();
  landAll(b);
  sweepEnds(b.db);
  report(b, {
    kind: "diff",
    head: H1,
    diff: "diff --git a/b.txt b/b.txt\n",
    tickets: [{ ticket: "r2#1", files: ["b.txt"] }],
  });
  write(b.db, (c) => c.run("UPDATE work_requests SET state='building' WHERE code='r2'"));
  const answer = {
    observations: [
      { file: "b.txt", severity: "minor" as const, why: "Consider a clearer footer." },
    ],
  };
  expect(verdict(b, answer).applied).toBe(true);
  const rows = write(b.db, (c) =>
    c
      .query(
        `SELECT t.state AS state, t.request_id AS request,
                (SELECT count(*) FROM work_dispatch d WHERE d.ticket_id=t.id AND d.state='open' AND d.purpose='build') AS intents
           FROM work_tickets t WHERE t.title LIKE 'Follow up on %'`,
      )
      .all(),
  );
  expect(rows).toEqual([{ state: "ready", request: "R2", intents: 1 }]);
});

test("an issue is closed only after the merge, and only the Queue of the repository reports", () => {
  const b = stand();
  toCi(b);
  expect(() => report(b, { kind: "issue_closed", number: 11 })).toThrow("after the group's merge");
  expect(() => endReport(b.db, "other", "g1", { kind: "ci_green", head: H1 }, "A")).toThrow();
  expect(endJobs(b.db, "other")).toEqual([]);
});

test("c4: with the full test at the end off, the merge does not wait for the CI", () => {
  const b = stand();
  setting(b, "group_full_test", "false");
  landAll(b);
  sweepEnds(b.db);
  diff(b);
  verdict(b);
  // The PR is open and the group goes straight to its merge.
  expect(report(b, PR)).toEqual({ applied: true, state: "merging" });
  expect(job(b)).toMatchObject({ action: "merge" });
  expect(report(b, { kind: "merged", sha: H2 }).applied).toBe(true);
  expect(
    write(b.db, (c) =>
      c.query("SELECT ci_green_at AS t, merged_at IS NOT NULL AS m FROM request_groups").get(),
    ),
  ).toEqual({ t: null, m: 1 });
});

test("c3: a finding of the review goes back to the Ticket that landed the file, and the group waits for the fix", () => {
  const b = stand();
  landAll(b);
  sweepEnds(b.db);
  diff(b);
  const sent = verdict(b, {
    pass: false,
    findings: [{ file: "b.txt", severity: "critical", why: "The footer ignores the header." }],
  });
  expect(sent).toEqual({ applied: true, state: "working" });
  const t2 = workTicketById(b.db, "T2");
  expect(t2).toMatchObject({ state: "ready", purpose: "fix" });
  expect(t2?.note).toContain("The footer ignores the header.");
  expect(workTicketById(b.db, "T1")?.state).toBe("done");
  expect(workRequest(b.db, "R2")?.state).toBe("building");
  expect(workRequest(b.db, "R1")?.state).toBe("done");
  // The fix is a Run of its own to do.
  expect(workDispatchOpen(b.db).map((i) => [i.ticket_id, i.purpose])).toEqual([["T2", "fix"]]);
  expect(requestGroup(b.db, "g1")?.end_note).toContain("sent back to r2#1");
  // The end steps do not start again while the fix has not landed.
  expect(sweepEnds(b.db)).toBe(0);
  expect(state(b)).toBe("working");
  expect(job(b)).toBeUndefined();
  // The fix lands: the Request is done again and the group's review is asked for again, on the new head.
  write(b.db, (c) => {
    c.run("UPDATE work_tickets SET state='done' WHERE id='T2'");
    c.run("UPDATE work_requests SET state='done' WHERE code='r2'");
  });
  expect(sweepEnds(b.db)).toBe(1);
  expect(state(b)).toBe("group_review");
  expect(job(b)).toMatchObject({ action: "diff" });
  expect(diff(b, H2).applied).toBe(true);
  expect(verdict(b, { head: H2 }).applied).toBe(true);
});

test("a finding that no landed file explains goes to the group's last Ticket and is shown to a person", () => {
  const b = stand();
  landAll(b);
  sweepEnds(b.db);
  diff(b);
  verdict(b, {
    pass: false,
    findings: [{ file: "elsewhere.txt", severity: "critical", why: "Wrong." }],
  });
  expect(workTicketById(b.db, "T2")).toMatchObject({ state: "ready", review_rounds: 1 });
  expect(requestGroup(b.db, "g1")?.end_note).toContain("could not be attributed");
  expect(requestGroup(b.db, "g1")?.end_note).toContain("A person should look at it");
});

test("c3: a failing CI check goes back to the Ticket whose file it names, and the PR stays the same", () => {
  const b = stand();
  toCi(b);
  const red = report(b, {
    kind: "ci_red",
    head: H1,
    why: "GitHub check failed: test",
    files: ["a.txt"],
  });
  expect(red).toEqual({ applied: true, state: "working" });
  expect(workTicketById(b.db, "T1")).toMatchObject({ state: "ready", purpose: "fix" });
  expect(workTicketById(b.db, "T2")?.state).toBe("done");
  expect(workRequest(b.db, "R1")?.state).toBe("building");
  // A report of the same red check again is stale: the group is in work.
  expect(report(b, { kind: "ci_red", head: H1, why: "x", files: [] }).applied).toBe(false);
  expect(sweepEnds(b.db)).toBe(0);
  write(b.db, (c) => {
    c.run("UPDATE work_tickets SET state='done' WHERE id='T1'");
    c.run("UPDATE work_requests SET state='done' WHERE code='r1'");
  });
  expect(sweepEnds(b.db)).toBe(1);
  // The old PR is kept: the next PR report for the new head moves it on.
  expect(requestGroup(b.db, "g1")?.pr_url).toBe(PR.url);
  expect(state(b)).toBe("group_review");
});

test("c3: a mixed CI report sends the attributable path to its Ticket and the rest to the last one, for a person", () => {
  const b = stand();
  toCi(b);
  report(b, {
    kind: "ci_red",
    head: H1,
    why: "GitHub check failed: test",
    files: ["a.txt", "unrelated.md"],
  });
  expect(workTicketById(b.db, "T1")).toMatchObject({ state: "ready", purpose: "fix" });
  expect(workTicketById(b.db, "T2")?.state).toBe("ready");
  expect(requestGroup(b.db, "g1")?.end_note).toContain("could not be attributed");
  expect(requestGroup(b.db, "g1")?.end_note).toContain("A person should look at it");
});

test("a failing check that names no file of the group becomes a fix of the last Ticket, for a person to see", () => {
  const b = stand();
  toCi(b);
  report(b, { kind: "ci_red", head: H1, why: "GitHub check failed: lint", files: ["nowhere.ts"] });
  expect(workTicketById(b.db, "T2")?.state).toBe("ready");
  expect(requestGroup(b.db, "g1")?.end_note).toContain("could not be attributed");
});
