/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Why the worker lane does not take a group's wanted merge (no Rust
// counterpart): the report sets the reason and the group waits for a person;
// repeats refresh it, another reason replaces it, a stale attempt changes
// nothing; a reason not reported within the expiry is withdrawn; a claim, a
// result, a reset and the end of the group clear it; the merge stays listed so
// the lane can retry; a Ticket's reason keeps its priority in sweepWaits.

import { expect, test } from "bun:test";
import {
  GROUP_MERGE_REFUSAL_EXPIRY_MS as EXPIRY,
  GROUP_MERGE_REFUSAL_LEAD_DELAY_MS as LEAD,
} from "@hitmeup/proto";
import { read, write } from "../src/conn.ts";
import { requestGroup } from "../src/project/request-groups.ts";
import { branchBehind, branchMade } from "../src/project/request-groups-branch.ts";
import { sweepEnds } from "../src/project/request-groups-end.ts";
import {
  claimMerge,
  mergeReport,
  syncConflict,
  wantedMerges,
} from "../src/project/request-groups-merge.ts";
import { mergeRefused, refusalTells } from "../src/project/request-groups-merge-refused.ts";
import { startApprovedGroups } from "../src/project/request-groups-order.ts";
import { sweepWaits } from "../src/project/request-groups-wait.ts";
import { createGroupsTx } from "../src/project/request-groups-write.ts";
import { newBoard } from "./board-support.ts";

const CONFLICT = { branch: "hmu/group/g1", base: "main", paths: ["a.txt"] };
const MIN = 60_000;

/** Group g1 of repository `web`, started, its branch made, its merge wanted; a movable clock. */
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
  expect(syncConflict(b.db, "web", "g1", CONFLICT)?.state).toBe("wanted");
  const later = (ms: number) => {
    at += ms;
  };
  const group = () => requestGroup(b.db, "g1");
  const refuse = (reason: string, attempt = 1) => mergeRefused(b.db, "g1", { attempt, reason });
  const cols = () =>
    read(b.db, (c) =>
      c
        .query<
          {
            merge_refused: string | null;
            merge_refused_first: number | null;
            merge_refused_last: number | null;
            merge_refused_told: number;
          },
          []
        >(
          `SELECT merge_refused, merge_refused_first, merge_refused_last, merge_refused_told
             FROM request_groups WHERE code='g1'`,
        )
        .get(),
    );
  const sweep = () => write(b.db, (c) => sweepWaits(c, at));
  /** Ticket T1 waits for a person (`note`), or no longer (null). */
  const ticketWaits = (note: string | null) =>
    write(b.db, (c) =>
      c
        .query("UPDATE work_tickets SET state='accepted', waits=?2, note=?3 WHERE id=?1")
        .run(t.id, note === null ? null : "person", note),
    );
  const now = () => at;
  return { b, r, later, now, group, refuse, cols, sweep, ticketWaits };
}

const CLEARED = {
  merge_refused: null,
  merge_refused_first: null,
  merge_refused_last: null,
  merge_refused_told: 0,
};

test("c1: a report of the current attempt sets the reason; the group waits for a person with it", () => {
  const s = stand();
  expect(s.refuse("No place fits the job.")).toEqual({
    applied: true,
    changed: true,
    state: "wanted",
  });
  const g = s.group();
  expect(g?.state).toBe("waiting_for_person");
  expect(g?.wait_reason).toContain("No place fits the job.");
  expect(s.cols()).toEqual({
    merge_refused: "No place fits the job.",
    merge_refused_first: s.now(),
    merge_refused_last: s.now(),
    merge_refused_told: 0,
  });
});

test("c4: the same reason refreshes only its last time; another reason restarts the first time and the mark", () => {
  const s = stand();
  const first = s.now();
  s.refuse("No place.");
  s.later(MIN);
  expect(s.refuse("No place.")).toEqual({ applied: true, changed: false, state: "wanted" });
  expect(s.cols()).toMatchObject({ merge_refused_first: first, merge_refused_last: s.now() });
  write(s.b.db, (c) => c.run("UPDATE request_groups SET merge_refused_told=1"));
  s.later(MIN);
  expect(s.refuse("No git identity.")).toEqual({ applied: true, changed: true, state: "wanted" });
  expect(s.cols()).toEqual({
    merge_refused: "No git identity.",
    merge_refused_first: s.now(),
    merge_refused_last: s.now(),
    merge_refused_told: 0,
  });
  expect(s.group()?.wait_reason).toContain("No git identity.");
});

test("c6: a stale attempt, a merge not wanted or an unknown group change nothing", () => {
  const s = stand();
  expect(s.refuse("Old attempt.", 2)).toEqual({ applied: false, changed: false, state: "wanted" });
  expect(s.cols()).toEqual(CLEARED);
  expect(s.group()).toMatchObject({ state: "working", wait_reason: null });
  expect(mergeRefused(s.b.db, "g9", { attempt: 1, reason: "x" })).toBeNull();
  // Running: the lane holds it, a report changes nothing.
  claimMerge(s.b.db, "g1", MIN);
  expect(s.refuse("Late.")).toEqual({ applied: false, changed: false, state: "running" });
  expect(s.cols()).toEqual(CLEARED);
});

test("c2: while the reason stands the merge is still listed; a claim clears it and the group works on", () => {
  const s = stand();
  s.refuse("No place.");
  expect(wantedMerges(s.b.db).jobs.map((j) => [j.code, j.attempt])).toEqual([["g1", 1]]);
  const claim = claimMerge(s.b.db, "g1", MIN);
  expect(claim).toMatchObject({ applied: true, state: "running" });
  expect(s.group()).toMatchObject({ state: "working", wait_reason: null });
  expect(s.cols()).toEqual(CLEARED);
});

test("c3: a merge result, a reset and the end of the group clear the reason and the wait", () => {
  // A result: the reason is written under the running claim by hand, as no route can.
  const s = stand();
  const held = claimMerge(s.b.db, "g1", MIN)?.claim;
  if (held === undefined) throw new Error("not claimed");
  write(s.b.db, (c) =>
    c.run(`UPDATE request_groups SET state='waiting_for_person', wait_reason='Group g1 waits.',
             merge_refused='No place.', merge_refused_first=1, merge_refused_last=1`),
  );
  const report = { claim: held.claim, fence: held.fence, reason: "Markers." };
  expect(mergeReport(s.b.db, "g1", { status: "failed", ...report })?.applied).toBe(true);
  expect(s.group()).toMatchObject({ state: "working", wait_reason: null });
  expect(s.cols()).toEqual(CLEARED);
  // A reset: the branch is up to date with the base head the server knows.
  s.refuse("No place.", 2);
  expect(s.group()?.state).toBe("waiting_for_person");
  write(s.b.db, (c) =>
    c.run(`INSERT INTO ci_base(repo, branch, state, head_sha, changed_at, updated_at)
           VALUES ('web','main','green','aaa',1,1)`),
  );
  expect(branchBehind(s.b.db, "web", "g1", 0, "main", "aaa")).toBe(true);
  expect(s.group()).toMatchObject({ state: "working", wait_reason: null, merge_state: "idle" });
  expect(s.cols()).toEqual(CLEARED);
  // The end of the group: its Requests all cancelled, or all done.
  for (const end of ["cancelled", "done"]) {
    const e = stand();
    e.refuse("No place.");
    expect(e.group()?.state).toBe("waiting_for_person");
    write(e.b.db, (c) => c.query("UPDATE work_requests SET state=?1").run(end));
    sweepEnds(e.b.db);
    expect(e.group()?.state).toBe(end === "done" ? "group_review" : "done");
    expect(e.group()?.wait_reason).toBeNull();
    expect(e.cols()).toEqual(CLEARED);
  }
});

test("c4: a reason not reported within the expiry is withdrawn; one reported in time stays with its first time", () => {
  const s = stand();
  const first = s.now();
  s.refuse("No place.");
  s.later(EXPIRY - MIN);
  s.refuse("No place.");
  s.later(EXPIRY - MIN);
  s.sweep();
  expect(s.cols()).toMatchObject({ merge_refused: "No place.", merge_refused_first: first });
  expect(s.group()?.state).toBe("waiting_for_person");
  s.later(2 * MIN);
  expect(s.sweep()).toBeGreaterThan(0);
  expect(s.cols()).toEqual(CLEARED);
  expect(s.group()).toMatchObject({ state: "working", wait_reason: null });
  // The jobs route withdraws it too, and names the group.
  s.refuse("Again.");
  s.later(EXPIRY + 1);
  expect(wantedMerges(s.b.db)).toMatchObject({ withdrawn: ["g1"] });
  expect(s.group()).toMatchObject({ state: "working", wait_reason: null });
  // A late report of a reason that expired unswept counts from zero.
  s.refuse("Again.");
  s.later(EXPIRY + 1);
  const back = s.now();
  s.refuse("Again.");
  expect(s.cols()).toMatchObject({ merge_refused_first: back, merge_refused_last: back });
});

test("c5: a reason is due to the lead after the lead delay while refreshed, and not before", () => {
  const s = stand();
  s.refuse("No place.");
  const due = () => refusalTells(s.b.db).map((t) => [t.code, t.reason]);
  for (let waited = 0; waited + 4 * MIN < LEAD; waited += 4 * MIN) {
    s.later(4 * MIN);
    s.refuse("No place.");
    expect(due()).toEqual([]);
  }
  s.later(LEAD % (4 * MIN) || 4 * MIN);
  expect(due()).toEqual([["g1", "No place."]]);
  // Another reason counts from zero.
  s.refuse("Other.");
  expect(due()).toEqual([]);
});

test("c7: sweepWaits keeps a standing merge reason, lets a Ticket's reason show first, and sets and clears Ticket waits as before", () => {
  const s = stand();
  // A Ticket wait alone, as before: the group waits, then works again.
  s.ticketWaits("Needs a key.");
  s.sweep();
  expect(s.group()?.wait_reason).toContain("waits for a person: Needs a key.");
  s.ticketWaits(null);
  s.sweep();
  expect(s.group()).toMatchObject({ state: "working", wait_reason: null });
  // The merge reason stands; a sweep keeps it.
  s.refuse("No place.");
  expect(s.sweep()).toBe(0);
  expect(s.group()?.wait_reason).toContain("No place.");
  // A Ticket's reason comes first; the merge reason is kept in its columns, and the merge
  // is not listed (the group does not wait only on it).
  s.ticketWaits("Needs a key.");
  s.sweep();
  expect(s.group()?.wait_reason).toContain("Needs a key.");
  expect(s.cols()?.merge_refused).toBe("No place.");
  expect(wantedMerges(s.b.db).jobs).toEqual([]);
  // The Ticket's wait ends: the merge reason shows again.
  s.ticketWaits(null);
  s.sweep();
  expect(s.group()).toMatchObject({ state: "waiting_for_person" });
  expect(s.group()?.wait_reason).toContain("No place.");
  expect(wantedMerges(s.b.db).jobs.map((j) => j.code)).toEqual(["g1"]);
});
