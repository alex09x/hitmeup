/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

import { expect, test } from "bun:test";
import { read, write } from "../src/conn.ts";
import { CONFLICT_NOTE } from "../src/project/queue-group-conflict.ts";
import { requestGroup } from "../src/project/request-groups.ts";
import { branchBehind, branchMade, pendingBranches } from "../src/project/request-groups-branch.ts";
import { branchesToDelete } from "../src/project/request-groups-cancelled.ts";
import { cancelGroupMerge, mergeGroups } from "../src/project/request-groups-combine.ts";
import { joinProblem, openGroupsTx } from "../src/project/request-groups-join.ts";
import { groupJournal } from "../src/project/request-groups-journal.ts";
import {
  claimMerge,
  MANUAL_MAX,
  MERGE_GRACE_MS,
  mergeLanding,
  mergeReport,
  readyMerges,
  syncConflict,
  wantedMerges,
} from "../src/project/request-groups-merge.ts";
import { mergeTells, mergeTold } from "../src/project/request-groups-merge-tell.ts";
import { startApprovedGroups } from "../src/project/request-groups-order.ts";
import { createGroupsTx } from "../src/project/request-groups-write.ts";
import { lineIn, newBoard } from "./board-support.ts";

const OLD = "a".repeat(40);
const BASE = "b".repeat(40);
const HEAD = "c".repeat(40);
const CONFLICT = { branch: "hmu/group/g1", base: "main", paths: ["a.txt", "b.txt"] };
const LEASE = 60_000;
const REFUSED = { status: "refused", head_sha: HEAD, reason: "Push refused." } as const;

/** Group g1 of repository `web`, started, its branch made; a Ticket of it; a movable clock. */
function stand() {
  const b = newBoard();
  const r = b.building("R1", "r1");
  const t = b.ticket("T1", r.id);
  write(b.db, (c) =>
    c.run(
      "INSERT INTO work_repos(name, url, base, set_by, set_at) VALUES ('web', 'u', 'main', 'A', 1)",
    ),
  );
  write(b.db, (c) => createGroupsTx(c, null, [{ requests: ["r1"], reason: "One." }], "A", 50));
  startApprovedGroups(b.db);
  expect(branchMade(b.db, "web", "g1")).toBe(true);
  let at = Date.now();
  b.db.clock = () => at;
  const later = (ms: number) => {
    at += ms;
  };
  const group = () => requestGroup(b.db, "g1");
  const conflict = () => syncConflict(b.db, "web", "g1", CONFLICT);
  const claim = () => claimMerge(b.db, "g1", LEASE);
  /** The claim's id and fence, from a fresh claim. */
  const held = () => {
    const c = claim()?.claim;
    if (c === undefined) throw new Error("not claimed");
    return { claim: c.claim, fence: c.fence };
  };
  const ok = (h: { claim: string; fence: number }) =>
    mergeReport(b.db, "g1", {
      status: "ok",
      ...h,
      old_head: OLD,
      base_sha: BASE,
      head_sha: HEAD,
      ref: "refs/heads/hmu/merge-g1/r1",
      checks: [],
    });
  const fail = (h: { claim: string; fence: number }) =>
    mergeReport(b.db, "g1", { status: "failed", ...h, reason: "Conflict markers left." });
  /** The Ticket waits on the conflict, as the landing's red leaves it. */
  const park = () =>
    write(b.db, (c) =>
      c
        .query("UPDATE work_tickets SET state='accepted', waits='lead', note=?2 WHERE id=?1")
        .run(t.id, `${CONFLICT_NOTE}The base does not merge.`),
    );
  const ticket = () =>
    read(b.db, (c) =>
      c
        .query<{ waits: string | null; note: string | null }, [string]>(
          "SELECT waits, note FROM work_tickets WHERE id=?1",
        )
        .get(t.id),
    );
  /** The Queue reports the branch 0 behind, measured at the base head the server knows. */
  const upToDate = () => {
    write(b.db, (c) =>
      c.run(
        `INSERT INTO ci_base(repo, branch, state, head_sha, changed_at, updated_at)
         VALUES ('web','main','green',?1,1,1) ON CONFLICT(repo) DO NOTHING`,
        [BASE],
      ),
    );
    return branchBehind(b.db, "web", "g1", 0, "main", BASE);
  };
  return { b, r, later, group, conflict, claim, held, ok, fail, park, ticket, upToDate };
}

test("c2: a sync conflict with no Ticket makes a merge wanted; repeats while wanted, running, ready or failed change nothing", () => {
  const s = stand();
  expect(s.group()).toMatchObject({ merge_state: "idle", merge_attempts: 0, merge_note: null });
  expect(s.conflict()).toEqual({ applied: true, state: "wanted", failed: [] });
  const wanted = wantedMerges(s.b.db);
  expect(wanted.jobs).toEqual([
    { code: "g1", ...CONFLICT, repo: "web", attempt: 1, profile: null },
  ]);
  expect(s.conflict()).toEqual({ applied: false, state: "wanted", failed: [] });
  const h = s.held();
  expect(s.conflict()).toEqual({ applied: false, state: "running", failed: [] });
  s.ok(h);
  expect(s.conflict()).toEqual({ applied: false, state: "ready", failed: [] });
  expect(s.group()?.merge_state).toBe("ready");
  // Through two failed attempts to failed: a further report keeps the manual wait.
  mergeLanding(s.b.db, "web", "g1", {
    status: "refused",
    head_sha: HEAD,
    reason: "Wrong parents.",
  });
  s.fail(s.held());
  expect(s.group()?.merge_state).toBe("failed");
  expect(s.conflict()).toEqual({ applied: false, state: "failed", failed: [] });
  expect(wantedMerges(s.b.db).jobs).toEqual([]);
  expect(s.claim()).toMatchObject({ applied: false, state: "failed" });
  // Another repository or an unknown group is not this one.
  expect(syncConflict(s.b.db, "other", "g1", CONFLICT)).toBeNull();
  expect(syncConflict(s.b.db, "web", "g9", CONFLICT)).toBeNull();
});

function withSource(s: ReturnType<typeof stand>) {
  const { db } = s.b;
  s.b.building("R2", "r2");
  write(db, (c) => {
    c.run("UPDATE principals SET role='owner' WHERE id='A'");
    createGroupsTx(c, null, [{ requests: ["r2"], reason: "Source work." }], "A", 51);
  });
  startApprovedGroups(db);
  expect(branchMade(db, "web", "g2")).toBe(true);
  return db;
}

test("a branch merge transfers Requests only after landing, and refusal and staleness permit retries", () => {
  const s = stand();
  const db = withSource(s);
  const snapshot = () =>
    ["g1", "g2"].map((code) => {
      const g = requestGroup(db, code);
      return { state: g?.state, requests: g?.requests, rev: g?.rev, end: g?.end_note };
    });
  const before = snapshot();
  expect(mergeGroups(db, "g2", "g1", "A").status).toBe("pending");
  expect(wantedMerges(db).jobs).toMatchObject([
    { code: "g1", branch: "hmu/group/g1", base: "hmu/group/g2", consolidation: true },
  ]);
  expect(s.ok(s.held())?.state).toBe("ready");
  expect(readyMerges(db, "web")[0]).toMatchObject({ consolidation: true, base: "hmu/group/g2" });
  expect(snapshot()).toEqual(before);
  expect(mergeLanding(db, "web", "g1", REFUSED)?.state).toBe("wanted");
  expect(snapshot()).toEqual(before);
  s.ok(s.held());
  expect(mergeLanding(db, "web", "g1", { status: "stale", head_sha: HEAD })?.state).toBe("wanted");
  expect(snapshot()).toEqual(before);
  s.ok(s.held());
  expect(mergeLanding(db, "web", "g1", REFUSED)?.state).toBe("failed");
  expect(snapshot()).toEqual(before);
  expect(mergeGroups(db, "g2", "g1", "A").target.merge_state).toBe("wanted");
  s.ok(s.held());
  expect(mergeLanding(db, "web", "g1", { status: "landed", head_sha: HEAD })?.state).toBe("idle");
  const target = requestGroup(db, "g1");
  const source = requestGroup(db, "g2");
  expect(target?.requests.map((r) => r.code)).toEqual(["r1", "r2"]);
  expect(target?.requests[1]?.reason).toBe("Source work.");
  expect(source).toMatchObject({ state: "done", requests: [] });
  for (const g of [target, source]) expect(groupJournal(db, g?.id ?? "")).toHaveLength(1);
  expect(mergeLanding(db, "web", "g1", { status: "landed", head_sha: HEAD })?.applied).toBe(false);
});

test("a pending group merge can be cancelled, and its source branch is deleted once it lands", () => {
  const s = stand();
  const db = withSource(s);
  expect(mergeGroups(db, "g2", "g1", "A").status).toBe("pending");
  // Pending groups take no joins.
  expect(read(db, (c) => joinProblem(c, "g1", 1, "Fits."))).toContain("merge pending");
  expect(read(db, openGroupsTx).map((g) => g.code)).toEqual([]);
  s.ok(s.held());
  expect(() => cancelGroupMerge(db, "g1", "A")).toThrow();
  mergeLanding(db, "web", "g1", REFUSED);
  s.ok(s.held());
  mergeLanding(db, "web", "g1", REFUSED);
  expect(requestGroup(db, "g1")?.merge_state).toBe("failed");
  expect(cancelGroupMerge(db, "g2", "A").target.merge_state).toBe("idle");
  expect(() => cancelGroupMerge(db, "g2", "A")).toThrow();
  expect(read(db, (c) => joinProblem(c, "g1", 1, "Fits."))).toBeNull();
  expect(read(db, branchesToDelete)).toEqual([]);
  // A new merge lands: the source branch is then to be deleted.
  expect(mergeGroups(db, "g2", "g1", "A").status).toBe("pending");
  s.ok(s.held());
  mergeLanding(db, "web", "g1", { status: "landed", head_sha: HEAD });
  expect(read(db, branchesToDelete).map((g) => g.code)).toEqual(["g2"]);
});

test("a proposed target can receive a working group's branch without starting work", () => {
  const s = stand();
  const db = withSource(s);
  write(db, (c) =>
    c.run(
      "UPDATE request_groups SET state='proposed', branch=NULL, branch_made_at=NULL WHERE code='g1'",
    ),
  );
  expect(mergeGroups(db, "g2", "g1", "A").status).toBe("pending");
  expect(wantedMerges(db).jobs).toEqual([]);
  expect(pendingBranches(db, "web")).toEqual([{ code: "g1", branch: "hmu/group/g1" }]);
  expect(branchMade(db, "web", "g1")).toBe(true);
  expect(s.ok(s.held())?.state).toBe("ready");
  expect(mergeLanding(db, "web", "g1", { status: "landed", head_sha: HEAD })?.state).toBe("idle");
  expect(requestGroup(db, "g1")?.state).toBe("proposed");
  expect(requestGroup(db, "g2")?.state).toBe("done");
});

test("c3: claim, the Run's ok and the landing move the state; an older claim's report and repeats change nothing", () => {
  const s = stand();
  s.conflict();
  const first = s.claim();
  expect(first).toMatchObject({ applied: true, state: "running" });
  expect(first?.claim?.job.attempt).toBe(1);
  // One Run holds it: a second claim changes nothing.
  expect(s.claim()).toMatchObject({ applied: false, state: "running" });
  const h = { claim: first?.claim?.claim as string, fence: first?.claim?.fence as number };
  // A report naming another claim or fence changes nothing.
  expect(s.ok({ claim: "OTHER", fence: h.fence })).toMatchObject({ applied: false });
  expect(s.ok({ claim: h.claim, fence: h.fence + 1 })).toMatchObject({ applied: false });
  expect(s.ok(h)).toEqual({ applied: true, state: "ready", failed: [] });
  expect(s.ok(h)).toEqual({ applied: false, state: "ready", failed: [] });
  expect(s.fail(h)).toEqual({ applied: false, state: "ready", failed: [] });
  expect(readyMerges(s.b.db, "web")).toEqual([
    {
      code: "g1",
      branch: CONFLICT.branch,
      base: "main",
      old_head: OLD,
      base_sha: BASE,
      head_sha: HEAD,
      ref: "refs/heads/hmu/merge-g1/r1",
      checks: [],
    },
  ]);
  expect(readyMerges(s.b.db, "other")).toEqual([]);
  // A landing of another commit is not this one; the landing of the commit makes it idle.
  expect(mergeLanding(s.b.db, "web", "g1", { status: "landed", head_sha: OLD })).toMatchObject({
    applied: false,
    state: "ready",
  });
  expect(mergeLanding(s.b.db, "web", "g1", { status: "landed", head_sha: HEAD })).toEqual({
    applied: true,
    state: "idle",
    failed: [],
  });
  expect(readyMerges(s.b.db, "web")).toEqual([]);
  // The same landing again, or any landing report now, changes nothing.
  expect(mergeLanding(s.b.db, "web", "g1", { status: "landed", head_sha: HEAD })).toMatchObject({
    applied: false,
    state: "idle",
  });
  expect(mergeLanding(s.b.db, "web", "g1", { status: "stale", head_sha: HEAD })).toMatchObject({
    applied: false,
  });
  expect(mergeLanding(s.b.db, "other", "g1", { status: "stale", head_sha: HEAD })).toBeNull();
  // The old claim's report after the landing changes nothing.
  expect(s.ok(h)).toMatchObject({ applied: false, state: "idle" });
  expect(s.group()).toMatchObject({ merge_state: "idle", merge_attempts: 0 });
});

test("c4: two failed attempts (a failed Run, a refused landing, an expired lease) end in the manual wait", () => {
  const s = stand();
  s.park();
  s.conflict();
  // A failed Run: one attempt; the next claim is attempt 2.
  expect(s.fail(s.held())).toEqual({ applied: true, state: "wanted", failed: [] });
  expect(s.group()?.merge_attempts).toBe(1);
  expect(wantedMerges(s.b.db).jobs[0]?.attempt).toBe(2);
  // A lease that ran out, plus the grace: the second attempt; the merge turns failed once.
  expect(s.claim()?.claim?.job.attempt).toBe(2);
  s.later(LEASE + MERGE_GRACE_MS - 1);
  expect(wantedMerges(s.b.db).failed).toEqual([]);
  s.later(2);
  expect(wantedMerges(s.b.db)).toEqual({ jobs: [], failed: ["g1"], withdrawn: [] });
  expect(wantedMerges(s.b.db).failed).toEqual([]);
  const g = s.group();
  expect(g).toMatchObject({ merge_state: "failed", merge_attempts: 2 });
  const note = String(g?.merge_note);
  for (const part of [
    "hmu/group/g1",
    "main",
    "a.txt, b.txt",
    "check out",
    "merge the base main",
    "push the branch",
  ])
    expect(note).toContain(part);
  // The waiting Ticket still waits for the lead, with the same text after the conflict note.
  expect(s.ticket()).toEqual({ waits: "lead", note: `${CONFLICT_NOTE}${note}` });
});

test("c4: with the longest names and paths the steps stay whole, the same on the Ticket and the card", () => {
  const s = stand();
  s.park();
  const branch = `hmu/${"b".repeat(251)}`;
  const base = `m${"a".repeat(254)}`;
  const paths = Array.from({ length: 50 }, (_, i) => `${i}/${"p".repeat(497)}`.slice(0, 500));
  syncConflict(s.b.db, "web", "g1", { branch, base, paths });
  s.fail(s.held());
  s.fail(s.held());
  const note = String(s.group()?.merge_note);
  expect(note.length).toBeLessThanOrEqual(MANUAL_MAX);
  for (const part of [branch, base, "check out", "resolve the conflicts", "push the branch"])
    expect(note).toContain(part);
  expect(note).toContain(paths[0]?.slice(0, 40) as string);
  expect(note).toMatch(/and \d+ more\.$/);
  const ticket = s.ticket();
  expect(ticket).toEqual({ waits: "lead", note: `${CONFLICT_NOTE}${note}` });
  expect(String(ticket?.note).length).toBeLessThanOrEqual(1_000);
});

test("c4: a Run's report after its lease and grace is the failed attempt, not a result", () => {
  const s = stand();
  s.park();
  s.conflict();
  const first = s.held();
  s.later(LEASE + MERGE_GRACE_MS + 1);
  expect(s.ok(first)).toEqual({ applied: false, state: "wanted", failed: [] });
  expect(s.group()).toMatchObject({ merge_state: "wanted", merge_attempts: 1 });
  const second = s.held();
  s.later(LEASE + MERGE_GRACE_MS + 1);
  expect(s.ok(second)).toEqual({ applied: false, state: "failed", failed: ["g1"] });
  expect(s.group()).toMatchObject({ merge_state: "failed", merge_attempts: 2 });
  expect(s.ticket()?.note).toBe(`${CONFLICT_NOTE}${s.group()?.merge_note}`);
});

test("c4: the turn to failed is kept until one line tells the lead, whoever reported it", () => {
  const s = stand();
  s.conflict();
  expect(mergeTells(s.b.db)).toEqual([]);
  s.fail(s.held());
  expect(mergeTells(s.b.db)).toEqual([]);
  s.fail(s.held());
  const note = String(s.group()?.merge_note);
  expect(mergeTells(s.b.db)).toEqual([{ code: "g1", chat_id: s.r.chat_id, note }]);
  const line = (id: string) => lineIn(s.r.chat_id, id, id, Date.now());
  expect(mergeTold(s.b.db, "g1", line("TELL1"), 4_000)).toBe("TELL1");
  // Told once: a later call writes nothing.
  expect(mergeTells(s.b.db)).toEqual([]);
  expect(mergeTold(s.b.db, "g1", line("TELL2"), 4_000)).toBeNull();
  // A reset before the line was written drops it.
  s.upToDate();
  s.conflict();
  s.fail(s.held());
  s.fail(s.held());
  expect(mergeTells(s.b.db)).toHaveLength(1);
  s.upToDate();
  expect(mergeTells(s.b.db)).toEqual([]);
});

test("c4: a refused landing counts one failed attempt", () => {
  const s = stand();
  s.conflict();
  s.ok(s.held());
  expect(mergeLanding(s.b.db, "web", "g1", REFUSED)).toEqual({
    applied: true,
    state: "wanted",
    failed: [],
  });
  s.ok(s.held());
  expect(mergeLanding(s.b.db, "web", "g1", REFUSED)).toEqual({
    applied: true,
    state: "failed",
    failed: ["g1"],
  });
});

test("c5: a stale landing makes the merge wanted again with no attempt counted, however many times", () => {
  const s = stand();
  s.conflict();
  s.fail(s.held());
  for (let i = 0; i < 12; i++) {
    s.ok(s.held());
    // A late stale or refused report about another merge commit changes nothing.
    const other = { status: "stale", head_sha: OLD } as const;
    expect(mergeLanding(s.b.db, "web", "g1", other)).toMatchObject({ applied: false });
    expect(mergeLanding(s.b.db, "web", "g1", { ...REFUSED, head_sha: OLD })).toMatchObject({
      applied: false,
      state: "ready",
    });
    expect(mergeLanding(s.b.db, "web", "g1", { status: "stale", head_sha: HEAD })).toEqual({
      applied: true,
      state: "wanted",
      failed: [],
    });
    expect(s.group()).toMatchObject({ merge_state: "wanted", merge_attempts: 1 });
  }
  expect(wantedMerges(s.b.db).jobs[0]?.attempt).toBe(2);
});

test("c6: the branch 0 behind its base frees the waiting Tickets and resets the merge state and attempts", () => {
  const s = stand();
  s.park();
  s.conflict();
  s.fail(s.held());
  s.fail(s.held());
  expect(s.group()?.merge_state).toBe("failed");
  // Still behind: nothing resets.
  expect(branchBehind(s.b.db, "web", "g1", 2, "main")).toBe(true);
  expect(s.group()).toMatchObject({ merge_state: "failed", merge_attempts: 2 });
  // 0 behind, but not measured at the base head the server knows: nothing resets.
  expect(branchBehind(s.b.db, "web", "g1", 0, "main")).toBe(true);
  expect(s.group()).toMatchObject({ merge_state: "failed", merge_attempts: 2 });
  expect(s.ticket()?.waits).toBe("lead");
  expect(s.upToDate()).toBe(true);
  expect(s.group()).toMatchObject({ merge_state: "idle", merge_attempts: 0, merge_note: null });
  expect(s.ticket()).toEqual({ waits: null, note: null });
  // A new conflict starts again from attempt 1.
  expect(s.conflict()).toMatchObject({ applied: true, state: "wanted" });
  expect(wantedMerges(s.b.db).jobs[0]?.attempt).toBe(1);
  // A running claim is dropped by the reset: its report changes nothing.
  const h = s.held();
  expect(s.upToDate()).toBe(true);
  expect(s.ok(h)).toMatchObject({ applied: false, state: "idle" });
});
