/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Group review may reopen one done Ticket at most `group_reopens_max` times:
// each reopening raises the Ticket's count, and at the limit the next return
// leaves the Ticket done and the group waits for a person with a note that
// names the limit and the count. A return by the group's CI reopens the Ticket
// with a new cycle as well, but it is never counted and never refused.

import { expect, test } from "bun:test";
import type { groups } from "@hitmeup/proto";
import { write } from "../src/conn.ts";
import { workLeadPending } from "../src/project/lead-runs.ts";
import { groupTx, requestGroup } from "../src/project/request-groups.ts";
import { transferGroupTx } from "../src/project/request-groups-consolidation.ts";
import { endJobs, endReport, reviewVerdict, sweepEnds } from "../src/project/request-groups-end.ts";
import { createGroupsTx } from "../src/project/request-groups-write.ts";
import { workLog, workTicketById } from "../src/project/work.ts";
import { workDispatchOpen } from "../src/project/work-dispatch.ts";
import { workKeepDoneAfterReview } from "../src/project/work-review-cap.ts";
import { workerReadyHint } from "../src/project/worker-team.ts";
import { type Board, newBoard } from "./board-support.ts";
import { leadWorld } from "./lead-support.ts";

const H1 = "a".repeat(40);
const PR = { kind: "pr", head: H1, number: 7, url: "https://example.test/pull/7" } as const;

/** Requests r1 and r2 with a Ticket each (T1, T2) in the working group g1; `max` is group_reopens_max. */
function stand(max?: number, cap = 10): Board {
  const b = newBoard();
  for (const n of [1, 2]) {
    const r = b.building(`R${n}`, `r${n}`);
    b.ticket(`T${n}`, r.id);
  }
  groupStand(b, ["r1", "r2"], cap, max);
  return b;
}

function groupStand(b: Board, requests: string[], cap: number, max?: number): void {
  write(b.db, (c) => {
    c.run("UPDATE work_dispatch SET state='retired', ended_at=1");
    c.run(
      "INSERT INTO work_repos(name, url, base, set_by, set_at) VALUES ('web', 'u', 'main', 'A', 1)",
    );
    c.run("UPDATE work_requests SET issue_number=10+CAST(substr(code,2) AS INTEGER)");
    createGroupsTx(c, null, [{ requests, reason: "Review the group as a whole." }], "A", 50);
    c.run(
      "UPDATE request_groups SET state='working', branch='hmu/group/g1', branch_made_at=1 WHERE code='g1'",
    );
    if (max !== undefined)
      c.run(
        "INSERT INTO settings(key, value, updated_at, updated_by) VALUES ('group_reopens_max',?1,1,'A')",
        [String(max)],
      );
    c.run(
      "INSERT INTO settings(key, value, updated_at, updated_by) VALUES ('max_review_rounds',?1,1,'A')",
      [String(cap)],
    );
  });
}

/** Every Ticket and Request lands (again), with old-cycle counters on T2 and a stale note. */
const landAll = (b: Board) =>
  write(b.db, (c) => {
    c.run("UPDATE work_tickets SET state='done'");
    c.run(
      `UPDATE work_tickets SET lead_rounds=2, failed_runs=1, review_returns=1, failed_reviews=1,
              escalated=1, note='The lead used 2 of 2 rounds; a person decides.' WHERE id='T2'`,
    );
    c.run("UPDATE work_requests SET state='done'");
  });

const report = (b: Board, r: groups.EndReport) => endReport(b.db, "web", "g1", r, "A");
const diff = (b: Board) =>
  report(b, {
    kind: "diff",
    head: H1,
    diff: "diff --git a/b.txt b/b.txt\n",
    tickets: [
      { ticket: "r1#1", files: ["a.txt"] },
      { ticket: "r2#1", files: ["b.txt"] },
    ],
  });

/** The group lands, is reviewed, and the review finds a problem in T2's file. */
function reviewReturns(b: Board) {
  landAll(b);
  sweepEnds(b.db);
  diff(b);
  return reviewVerdict(
    b.db,
    "g1",
    {
      head: H1,
      pass: false,
      findings: [{ file: "b.txt", severity: "critical", why: "The footer ignores the header." }],
    },
    "A",
  );
}

const reopens = (b: Board, id: string) =>
  write(
    b.db,
    (c) =>
      c
        .query<{ n: number }, [string]>("SELECT group_reopens AS n FROM work_tickets WHERE id=?1")
        .get(id)?.n,
  );
const cycle = (b: Board, id: string) =>
  write(b.db, (c) =>
    c
      .query<Record<string, number>, [string]>(
        `SELECT lead_rounds, failed_runs, review_returns, failed_reviews, escalated
           FROM work_tickets WHERE id=?1`,
      )
      .get(id),
  );
const RESET = {
  lead_rounds: 0,
  failed_runs: 0,
  review_returns: 0,
  failed_reviews: 0,
  escalated: 0,
};

test.each([0, 2, 3])(
  "a group review with %i prior rounds counts once and respects the cumulative limit",
  (prior) => {
    const b = stand(undefined, 3);
    landAll(b);
    write(b.db, (c) =>
      c.query("UPDATE work_tickets SET review_rounds=?1 WHERE id='T1'").run(prior),
    );
    sweepEnds(b.db);
    diff(b);
    const v: groups.ReviewVerdict = {
      head: H1,
      pass: false,
      findings: [
        { file: "a.txt", severity: "critical", why: "The combined changes break the heading." },
        { file: "a.txt", severity: "critical", why: "The combined changes fail the test." },
      ],
    };
    expect(reviewVerdict(b.db, "g1", v, "A")).toEqual({
      applied: true,
      state: prior === 0 ? "working" : "waiting_for_person",
    });
    expect(reviewVerdict(b.db, "g1", v, "A").applied).toBe(false);
    expect(workTicketById(b.db, "T1")).toMatchObject({
      review_rounds: prior + 1,
      state: prior === 0 ? "ready" : "done",
      waits: prior === 0 ? null : "person",
    });
    expect(workTicketById(b.db, "T2")?.review_rounds).toBe(0);
    expect(workDispatchOpen(b.db).some((d) => d.ticket_id === "T1")).toBe(prior === 0);
    expect(workLeadPending(b.db)).toEqual([]);
    if (prior > 0)
      expect(workTicketById(b.db, "T1")?.note).toContain("No coordinator is available");
  },
);

test("an unattributed critical group finding counts against the fallback Ticket before routing", () => {
  const b = stand(undefined, 3);
  landAll(b);
  write(b.db, (c) => c.run("UPDATE work_tickets SET review_rounds=2 WHERE id='T2'"));
  sweepEnds(b.db);
  diff(b);
  const v: groups.ReviewVerdict = {
    head: H1,
    pass: false,
    findings: [
      { file: "elsewhere.txt", severity: "critical", why: "A test failed." },
      { file: "b.txt", severity: "minor", why: "Consider clearer wording." },
    ],
  };
  expect(reviewVerdict(b.db, "g1", v, "A")).toEqual({ applied: true, state: "waiting_for_person" });
  expect(reviewVerdict(b.db, "g1", v, "A").applied).toBe(false);
  expect(workTicketById(b.db, "T1")?.review_rounds).toBe(0);
  expect(workTicketById(b.db, "T2")).toMatchObject({
    state: "done",
    waits: "person",
    review_rounds: 3,
  });
  expect(reopens(b, "T2")).toBe(0);
  expect(workTicketById(b.db, "T2")?.note).toContain("A test failed.");
});

test("a group verdict at the cap offers one lead Run on a Done Ticket, then a person decides", () => {
  const l = leadWorld();
  const { b, db } = l;
  const ticket = l.ticket();
  groupStand(b, [ticket.code], 3);
  landAll(b);
  l.sql((c) => c.run("UPDATE work_tickets SET review_rounds=2 WHERE id='T1'"));
  sweepEnds(db);
  report(b, {
    kind: "diff",
    head: H1,
    diff: "diff --git a/a.txt b/a.txt\n",
    tickets: [{ ticket: `${ticket.code}#${ticket.n}`, files: ["a.txt"] }],
  });
  const v: groups.ReviewVerdict = {
    head: H1,
    pass: false,
    findings: [{ file: "a.txt", severity: "critical", why: "The heading is missing." }],
  };
  expect(reviewVerdict(db, "g1", v, "A")).toEqual({ applied: true, state: "waiting_for_person" });
  expect(reviewVerdict(db, "g1", v, "A").applied).toBe(false);
  expect(l.ticket()).toMatchObject({ state: "done", waits: "lead", review_rounds: 3 });
  const runs = workLeadPending(db);
  expect(runs).toHaveLength(1);
  const [run] = runs;
  if (!run) throw new Error("No lead Run for the group verdict");
  expect(run).toMatchObject({ ticket_id: ticket.id, cause: "review_cap" });
  expect(
    workerReadyHint(
      db,
      ticket.chat_id,
      "web",
      {
        role: "coordinator",
        agent_id: l.boss.agent,
        device_id: l.boss.device,
        label: "coordinator",
        family: l.boss.family,
      },
      run.created_at,
    ),
  ).toBe(run.id);

  const result = l.end(l.claim(run), { kind: "replan", reason: "A person should decide." });
  expect(result.ticket).toMatchObject({ state: "done", waits: "person", review_rounds: 3 });
  expect(workKeepDoneAfterReview(db, ticket.id, result.ticket.rev, b.by(30))).toMatchObject({
    state: "done",
    waits: null,
    note: "A person kept the Ticket Done after review.",
    review_rounds: 3,
  });
  expect(l.runs()).toEqual([{ id: run.id, round: run.round, state: "done" }]);
  expect(workDispatchOpen(db)).toEqual([]);
});

test("c7: the last allowed group-review reopening works and raises the count; the next is refused for a person", () => {
  const b = stand(2);
  for (const n of [1, 2]) {
    expect(reviewReturns(b)).toEqual({ applied: true, state: "working" });
    expect(workTicketById(b.db, "T2")?.state).toBe("ready");
    expect(reopens(b, "T2")).toBe(n);
    expect(cycle(b, "T2")).toEqual(RESET);
  }
  // The count is at the limit (2 of 2): the third return leaves T2 done.
  const third = reviewReturns(b);
  expect(third.state).toBe("waiting_for_person");
  expect(workTicketById(b.db, "T2")?.state).toBe("done");
  expect(reopens(b, "T2")).toBe(2);
  const g = requestGroup(b.db, "g1");
  expect(g?.state).toBe("waiting_for_person");
  expect(g?.end_note).toContain("r2#1");
  expect(g?.end_note).toContain("2 of 2");
  expect(g?.end_note).toContain("group_reopens_max");
  expect(g?.end_note).toContain("a person decides");
  expect(g?.end_note).toContain("The footer ignores the header.");
  // No reopening happened: no third send-back in the journal, no third fix of it, none open.
  expect(workLog(b.db, "T2").filter((e) => e.op === "group_fix")).toHaveLength(2);
  const fixes = write(b.db, (c) =>
    c
      .query<{ n: number; open: number }, []>(
        `SELECT count(*) AS n, count(*) FILTER (WHERE landed_at IS NULL) AS open
           FROM request_group_fixes WHERE ticket_id='T2'`,
      )
      .get(),
  );
  expect(fixes).toEqual({ n: 2, open: 0 });
});

test("a mixed group review hands capped findings to a person after the other fix lands", () => {
  const b = stand(1);
  expect(reviewReturns(b).state).toBe("working");
  landAll(b);
  sweepEnds(b.db);
  diff(b);
  expect(
    reviewVerdict(
      b.db,
      "g1",
      {
        head: H1,
        pass: false,
        findings: [
          { file: "b.txt", severity: "critical", why: "The footer still ignores the header." },
          { file: "a.txt", severity: "critical", why: "The title is missing." },
        ],
      },
      "A",
    ),
  ).toEqual({ applied: true, state: "working" });
  expect(workTicketById(b.db, "T1")?.state).toBe("ready");
  expect(reopens(b, "T1")).toBe(1);
  expect(workTicketById(b.db, "T2")?.state).toBe("done");
  expect(reopens(b, "T2")).toBe(1);
  sweepEnds(b.db);
  expect(requestGroup(b.db, "g1")?.state).toBe("working");

  landAll(b);
  sweepEnds(b.db);
  const group = requestGroup(b.db, "g1");
  expect(group?.state).toBe("waiting_for_person");
  expect(group?.end_note).toContain("r2#1");
  expect(group?.end_note).toContain("1 of 1");
  expect(group?.end_note).toContain("group_reopens_max");
  expect(group?.end_note).toContain("The footer still ignores the header.");
  expect(endJobs(b.db, "web")).toEqual([]);
  sweepEnds(b.db);
  expect(requestGroup(b.db, "g1")).toEqual(group);
});

test("the default limit is 3 group-review reopenings", () => {
  const b = stand();
  for (const n of [1, 2, 3]) {
    reviewReturns(b);
    expect(reopens(b, "T2")).toBe(n);
  }
  expect(reviewReturns(b).state).toBe("waiting_for_person");
  expect(requestGroup(b.db, "g1")?.end_note).toContain("3 of 3");
});

test("consolidation carries pending review refusals from both groups to the person", () => {
  const b = stand();
  b.building("R3", "r3");
  write(b.db, (c) => {
    createGroupsTx(c, null, [{ requests: ["r3"], reason: "Separate." }], "A", 51);
    c.run("UPDATE request_groups SET pending_reopen_refusal='r2#1 used 3 of 3.' WHERE code='g1'");
    c.run("UPDATE request_groups SET pending_reopen_refusal='r3#1 used 3 of 3.' WHERE code='g2'");
    const target = groupTx(c, "g1");
    const source = groupTx(c, "g2");
    if (target === null || source === null) throw new Error("missing group");
    transferGroupTx(c, source, target, "A", 52);
  });
  landAll(b);
  sweepEnds(b.db);
  expect(requestGroup(b.db, "g1")).toMatchObject({
    state: "waiting_for_person",
    end_note: "r2#1 used 3 of 3. r3#1 used 3 of 3.",
  });
});

test("c4/c5: a group-CI return at the limit still reopens with a new cycle and leaves the count", () => {
  const b = stand(1);
  write(b.db, (c) => c.run("UPDATE work_tickets SET group_reopens=1 WHERE id='T2'"));
  landAll(b);
  sweepEnds(b.db);
  diff(b);
  reviewVerdict(b.db, "g1", { head: H1, pass: true, findings: [] }, "A");
  report(b, PR);
  const red = report(b, {
    kind: "ci_red",
    head: H1,
    why: "GitHub check failed: test",
    files: ["b.txt"],
  });
  expect(red).toEqual({ applied: true, state: "working" });
  const t2 = workTicketById(b.db, "T2");
  expect(t2).toMatchObject({ state: "ready", purpose: "fix" });
  expect(t2?.note).not.toContain("The lead used 2 of 2 rounds");
  expect(cycle(b, "T2")).toEqual(RESET);
  expect(reopens(b, "T2")).toBe(1);
  const entry = workLog(b.db, "T2")
    .filter((e) => e.op === "group_fix")
    .at(-1);
  expect([entry?.from_state, entry?.to_state]).toEqual(["done", "ready"]);
  expect(entry?.note).toContain("lead_rounds 2, failed_runs 1, review_returns 1");
});
