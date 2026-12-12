/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A refused merge of a group: counted and logged for every reason, the limit of the same
// reason, the merge not repeated unchanged, the sync that survives a restart, the CI again
// after a sync, and the time the group entered merging.

import { expect, test } from "bun:test";
import { GROUP_MERGE_REFUSALS_MAX, type groups } from "@hitmeup/proto";
import { write } from "../src/conn.ts";
import { closeProject, openProject, setClock } from "../src/project/index.ts";
import { requestGroup } from "../src/project/request-groups.ts";
import { endJobs, endReport, reviewVerdict, sweepEnds } from "../src/project/request-groups-end.ts";
import { groupJournal } from "../src/project/request-groups-journal.ts";
import { createGroupsTx } from "../src/project/request-groups-write.ts";
import { type Board, newBoard } from "./board-support.ts";

const H1 = "a".repeat(40);
const H2 = "b".repeat(40);
const BASE = "c".repeat(40);
const BASE2 = "d".repeat(40);
const PR = { kind: "pr", head: H1, number: 7, url: "https://example.test/pull/7" } as const;

type Reason = groups.MergeRefusalReason;

/** A repository `web` and the working group g1 of two Requests, on a clock that ticks by 10. */
function stand(fullTest = true): Board {
  const b = newBoard();
  for (const n of [1, 2]) {
    const r = b.building(`R${n}`, `r${n}`);
    b.ticket(`T${n}`, r.id);
  }
  write(b.db, (c) => {
    c.run("UPDATE work_dispatch SET state='retired', ended_at=1");
    c.run(
      "INSERT INTO work_repos(name, url, base, set_by, set_at) VALUES ('web', 'u', 'main', 'A', 1)",
    );
    c.run("UPDATE work_requests SET issue_number=10+CAST(substr(code,2) AS INTEGER)");
    createGroupsTx(c, null, [{ requests: ["r1", "r2"], reason: "Together." }], "A", 50);
    c.run(
      "UPDATE request_groups SET state='working', branch='hmu/group/g1', branch_made_at=1 WHERE code='g1'",
    );
    c.run("UPDATE work_tickets SET state='done'");
    c.run("UPDATE work_requests SET state='done'");
    if (!fullTest)
      c.run(
        "INSERT INTO settings(key, value, updated_at, updated_by) VALUES ('group_full_test','false',1,'A')",
      );
  });
  let t = 1_000;
  setClock(b.db, () => {
    t += 10;
    return t;
  });
  return b;
}

const report = (b: Board, r: groups.EndReport) => endReport(b.db, "web", "g1", r, "A");
const jobs = (b: Board) => endJobs(b.db, "web");
const refuse = (b: Board, reason: Reason, head = H1, base = BASE) =>
  report(b, { kind: "merge_refused", head, base_sha: base, reason, detail: `why ${reason}` });
const row = (b: Board) =>
  write(b.db, (c) =>
    c
      .query<Record<string, string | number | null>, []>(
        `SELECT state, review_head, ci_green_at, end_note, merging_since, updated_at, refusals_total,
                refusals_same, refusal_reason, refusal_base, refusal_seen_base, sync_state, sync_old_head, sync_base
           FROM request_groups WHERE code='g1'`,
      )
      .get(),
  );
/** The refusals in the group's journal, with their reason and counts. */
const refusedEvents = (b: Board) => {
  const id =
    write(b.db, (c) =>
      c.query<{ id: string }, []>("SELECT id FROM request_groups WHERE code='g1'").get(),
    )?.id ?? "";
  return groupJournal(b.db, id).map((e) => ({
    seq: e.seq,
    kind: e.kind,
    column: e.reason,
    ...(JSON.parse(e.body) as { reason: string; total: number; same: number; stopped: boolean }),
  }));
};

/** The group to its merge: reviewed, its PR open, its CI green (no CI when `fullTest` is off). */
function toMerging(fullTest = true): Board {
  const b = stand(fullTest);
  sweepEnds(b.db);
  report(b, {
    kind: "diff",
    head: H1,
    diff: "diff --git a/a.txt b/a.txt\n",
    tickets: [{ ticket: "r1#1", files: ["a.txt"] }],
  });
  reviewVerdict(b.db, "g1", { head: H1, pass: true, findings: [] }, "A");
  report(b, PR);
  if (fullTest) report(b, { kind: "ci_green", head: H1 });
  return b;
}

test("c1: a refusal for any reason is counted and logged with its reason", () => {
  const b = toMerging();
  expect(row(b)).toMatchObject({ state: "merging", refusals_total: 0, refusal_reason: null });
  expect(refuse(b, "behind")).toEqual({ applied: true, state: "merging" });
  expect(row(b)).toMatchObject({
    refusals_total: 1,
    refusals_same: 1,
    refusal_reason: "behind",
    sync_state: "wanted",
    sync_old_head: H1,
    sync_base: BASE,
  });
  refuse(b, "conflict");
  // Another reason starts the same-reason count again; the total goes on.
  expect(row(b)).toMatchObject({ refusals_total: 2, refusals_same: 1, refusal_reason: "conflict" });
  refuse(b, "conflict");
  expect(row(b)).toMatchObject({ refusals_total: 3, refusals_same: 2, state: "merging" });
  const entry = (seq: number, reason: string, total: number, same: number) =>
    expect.objectContaining({ seq, kind: "merge_refused", column: reason, reason, total, same });
  expect(refusedEvents(b)).toEqual([
    entry(1, "behind", 1, 1),
    entry(2, "conflict", 2, 1),
    entry(3, "conflict", 3, 2),
  ]);
  // A refusal of another head, or of a group that is not merging, is stale.
  expect(refuse(b, "other", H2).applied).toBe(false);
  expect(row(b)?.refusals_total).toBe(3);
});

test("c1: the third refusal of the same reason sends the group to the lead, for every reason", () => {
  expect(GROUP_MERGE_REFUSALS_MAX).toBe(3);
  for (const reason of ["behind", "conflict", "other"] as const) {
    const b = toMerging();
    refuse(b, reason);
    refuse(b, reason);
    expect(row(b)?.state).toBe("merging");
    expect(refuse(b, reason)).toEqual({ applied: true, state: "waiting_for_person" });
    const g = row(b);
    expect(g?.end_note).toContain(reason);
    expect(g?.end_note).toContain(`why ${reason}`);
    expect(g).toMatchObject({ refusals_total: 3, refusals_same: 3, merging_since: null });
    // The journal has the three refusals with their reason; the last one stopped the group.
    expect(refusedEvents(b).map((e) => [e.column, e.same, e.stopped])).toEqual([
      [reason, 1, false],
      [reason, 2, false],
      [reason, 3, true],
    ]);
    expect(requestGroup(b.db, "g1")?.state).toBe("waiting_for_person");
    // The group has left merging: a late refusal changes nothing.
    expect(refuse(b, reason).applied).toBe(false);
    expect(jobs(b)).toEqual([]);
  }
  // Alternating reasons never reach the limit.
  const b = toMerging();
  for (const reason of ["behind", "other", "behind", "other", "behind"] as const) refuse(b, reason);
  expect(row(b)).toMatchObject({ state: "merging", refusals_total: 5, refusals_same: 1 });
});

test("c2: after a behind refusal a sync is offered, not the merge, also after a restart", () => {
  const b = toMerging();
  expect(jobs(b)).toMatchObject([{ action: "merge", head: H1, pr_number: 7, sync: null }]);
  refuse(b, "behind");
  const sync = { old_head: H1, base_sha: BASE };
  expect(jobs(b)).toMatchObject([{ code: "g1", action: "sync", head: H1, pr_number: 7, sync }]);
  const path = b.db.path;
  closeProject(b.db);
  const again = openProject(path);
  try {
    expect(endJobs(again, "web")).toMatchObject([{ action: "sync", sync }]);
    // The same sync is still asked for until the Queue reports a new head.
    expect(endJobs(again, "web")).toMatchObject([{ action: "sync", sync }]);
  } finally {
    closeProject(again);
  }
});

test("c2: a refused merge is not repeated unchanged: no merge job until the head or base moves", () => {
  const b = toMerging();
  refuse(b, "conflict", H1, BASE);
  expect(jobs(b)).toEqual([]);
  // A base the server does not know cannot show a change; the CI watcher's report can.
  write(b.db, (c) =>
    c.run(
      "INSERT INTO ci_base(repo, branch, state, head_sha, changed_at, updated_at) VALUES ('web','main','green',?1,1,1)",
      [BASE],
    ),
  );
  expect(jobs(b)).toEqual([]);
  write(b.db, (c) => c.run("UPDATE ci_base SET head_sha=?1", [BASE2]));
  expect(jobs(b)).toMatchObject([{ action: "merge", head: H1 }]);
  // Refused again on that base: no merge job.
  refuse(b, "conflict", H1, BASE2);
  expect(jobs(b)).toEqual([]);
});

test("c2: the base the refusal names is the attempted one, whatever the CI watcher knows", () => {
  const b = toMerging();
  const base = (sha: string) =>
    write(b.db, (c) =>
      c.run(
        `INSERT INTO ci_base(repo, branch, state, head_sha, changed_at, updated_at)
         VALUES ('web','main','green',?1,1,1)
         ON CONFLICT(repo) DO UPDATE SET head_sha=excluded.head_sha`,
        [sha],
      ),
    );
  // The watcher still has the older base; the Queue refused on the newer one.
  base(BASE);
  refuse(b, "other", H1, BASE2);
  expect(row(b)).toMatchObject({ refusal_base: BASE2, refusal_seen_base: BASE });
  expect(jobs(b)).toEqual([]);
  // The watcher catches up to the refused base: not a change.
  base(BASE2);
  expect(jobs(b)).toEqual([]);
  // A base beyond it is.
  base("e".repeat(40));
  expect(jobs(b)).toMatchObject([{ action: "merge", head: H1 }]);
});

test("c2: no merge job after a behind refusal until synced and ci_green on the new head", () => {
  const b = toMerging();
  refuse(b, "behind");
  expect(jobs(b).map((j) => j.action)).toEqual(["sync"]);
  expect(report(b, { kind: "synced", head: H2 })).toEqual({ applied: true, state: "full_test" });
  // The sync is done; the CI is asked for on the new head, not the merge.
  expect(jobs(b)).toMatchObject([{ action: "ci", head: H2, sync: null }]);
  expect(row(b)).toMatchObject({ sync_state: "idle", sync_old_head: null, sync_base: null });
  expect(report(b, { kind: "ci_green", head: H2 })).toEqual({ applied: true, state: "merging" });
  expect(jobs(b)).toMatchObject([{ action: "merge", head: H2 }]);
});

test("c3: after synced the group goes through the CI on the new head, also with no full test", () => {
  for (const fullTest of [true, false]) {
    const b = toMerging(fullTest);
    expect(row(b)?.state).toBe("merging");
    refuse(b, "behind");
    expect(report(b, { kind: "synced", head: H2 })).toEqual({ applied: true, state: "full_test" });
    expect(row(b)).toMatchObject({ state: "full_test", review_head: H2, ci_green_at: null });
    expect(() => report(b, { kind: "merged", sha: H1 })).toThrow("only after");
    // A stale report: the same head again, or a green of the old head.
    expect(report(b, { kind: "synced", head: H2 }).applied).toBe(false);
    expect(report(b, { kind: "ci_green", head: H1 }).applied).toBe(false);
    expect(row(b)?.state).toBe("full_test");
    expect(report(b, { kind: "ci_green", head: H2 })).toEqual({ applied: true, state: "merging" });
    expect(row(b)?.ci_green_at).not.toBeNull();
    expect(report(b, { kind: "merged", sha: H1 }).applied).toBe(true);
  }
});

test("c3: a stale synced changes nothing", () => {
  const b = toMerging();
  // The head the group has already.
  expect(report(b, { kind: "synced", head: H1 }).applied).toBe(false);
  expect(row(b)).toMatchObject({ state: "merging", review_head: H1 });
  // A group that is not merging.
  const w = stand();
  expect(report(w, { kind: "synced", head: H2 }).applied).toBe(false);
  expect(row(w)).toMatchObject({ state: "working", review_head: null });
  sweepEnds(w.db);
  expect(report(w, { kind: "synced", head: H2 }).applied).toBe(false);
  expect(row(w)?.state).toBe("group_review");
});

test("c4: merging_since is set on entering merging and cleared on leaving it", () => {
  // Without the CI the PR report enters merging.
  const direct = toMerging(false);
  const first = row(direct);
  expect(first?.state).toBe("merging");
  expect(first?.merging_since).toBe(first?.updated_at ?? null);
  expect(first?.merging_since).not.toBeNull();
  // With it, ci_green does; a refusal inside merging keeps the time.
  const b = toMerging();
  const since = row(b)?.merging_since as number;
  expect(since).toBeGreaterThan(0);
  refuse(b, "behind");
  expect(row(b)?.merging_since).toBe(since);
  // Leaving by the sync clears it; entering again stamps a later time.
  report(b, { kind: "synced", head: H2 });
  expect(row(b)).toMatchObject({ state: "full_test", merging_since: null });
  report(b, { kind: "ci_green", head: H2 });
  const second = row(b)?.merging_since as number;
  expect(second).toBeGreaterThan(since);
  // Leaving by a stop, and by the end.
  expect(report(b, { kind: "stopped", why: "PR retargeted" }).state).toBe("waiting_for_person");
  expect(row(b)?.merging_since).toBeNull();
  const done = toMerging();
  report(done, { kind: "merged", sha: H2 });
  report(done, { kind: "issue_closed", number: 11 });
  report(done, { kind: "issue_closed", number: 12 });
  expect(row(done)).toMatchObject({ state: "done", merging_since: null });
});
