/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The merge reason of the worker lane on the paths besides a plain working
// group (no Rust counterpart): a merging group whose sync is wanted waits on
// the reason and merges on after it, so its landed merge still sends it to
// full_test, and the Queue keeps its sync job, whose `synced` clears the reason
// and sends the group to full_test; a report that comes while a Ticket waits keeps the reason in its
// own columns behind the Ticket's; a report of another attempt writes nothing,
// not even the withdrawal of an expired reason.

import { expect, test } from "bun:test";
import { GROUP_MERGE_REFUSAL_EXPIRY_MS as EXPIRY } from "@hitmeup/proto";
import { read, write } from "../src/conn.ts";
import { requestGroup } from "../src/project/request-groups.ts";
import { branchMade } from "../src/project/request-groups-branch.ts";
import { endJobs, endReport } from "../src/project/request-groups-end.ts";
import {
  claimMerge,
  mergeLanding,
  mergeReport,
  syncConflict,
  wantedMerges,
} from "../src/project/request-groups-merge.ts";
import { mergeRefused } from "../src/project/request-groups-merge-refused.ts";
import { startApprovedGroups } from "../src/project/request-groups-order.ts";
import { sweepWaits } from "../src/project/request-groups-wait.ts";
import { createGroupsTx } from "../src/project/request-groups-write.ts";
import { newBoard } from "./board-support.ts";

const OLD = "a".repeat(40);
const BASE = "b".repeat(40);
const HEAD = "c".repeat(40);
const CONFLICT = { branch: "hmu/group/g1", base: "main", paths: ["a.txt"] };
const MIN = 60_000;

/** Group g1 of repository `web` with a made branch, Ticket T1, a movable clock; merging with its sync wanted when `merging`. */
function stand(merging: boolean) {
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
  if (merging)
    write(b.db, (c) =>
      c
        .query(
          `UPDATE request_groups SET state='merging', updated_at=?4, review_head=?1, ci_green_at=5,
                  sync_state='wanted', sync_old_head=?1, sync_base=?2 WHERE code=?3`,
        )
        .run(OLD, BASE, "g1", at),
    );
  expect(syncConflict(b.db, "web", "g1", CONFLICT)?.state).toBe("wanted");
  const cols = () =>
    read(b.db, (c) =>
      c
        .query<
          { merge_refused: string | null; merge_refused_last: number | null; since: number | null },
          []
        >(
          "SELECT merge_refused, merge_refused_last, merging_since AS since FROM request_groups WHERE code='g1'",
        )
        .get(),
    );
  return {
    b,
    later: (ms: number) => {
      at += ms;
    },
    now: () => at,
    group: () => requestGroup(b.db, "g1"),
    refuse: (reason: string, attempt = 1) => mergeRefused(b.db, "g1", { attempt, reason }),
    sweep: () => write(b.db, (c) => sweepWaits(c, at)),
    cols,
    /** Ticket T1 waits for a person (`note`), or no longer (null). */
    ticketWaits: (note: string | null) =>
      write(b.db, (c) =>
        c
          .query("UPDATE work_tickets SET state='accepted', waits=?2, note=?3 WHERE id=?1")
          .run(t.id, note === null ? null : "person", note),
      ),
  };
}

test("c1, c2: a merging group waits on the reason, stays listed, and merges on after a claim; the landing sends it to full_test", () => {
  const s = stand(true);
  const since = s.cols()?.since ?? null;
  expect(since).not.toBeNull();
  expect(s.refuse("No place.")).toEqual({ applied: true, changed: true, state: "wanted" });
  expect(s.group()).toMatchObject({ state: "waiting_for_person" });
  expect(s.group()?.wait_reason).toContain("No place.");
  // A sweep keeps the wait; the lane still gets the job.
  s.later(MIN);
  expect(s.sweep()).toBe(0);
  expect(s.group()?.state).toBe("waiting_for_person");
  expect(wantedMerges(s.b.db).jobs.map((j) => j.code)).toEqual(["g1"]);
  const held = claimMerge(s.b.db, "g1", MIN)?.claim;
  if (held === undefined) throw new Error("not claimed");
  // Back to merging, from the time it first entered it.
  expect(s.group()).toMatchObject({ state: "merging", wait_reason: null });
  expect(s.cols()).toEqual({ merge_refused: null, merge_refused_last: null, since });
  mergeReport(s.b.db, "g1", {
    status: "ok",
    claim: held.claim,
    fence: held.fence,
    old_head: OLD,
    base_sha: BASE,
    head_sha: HEAD,
    ref: "refs/heads/hmu/merge-g1/r1",
    checks: [],
  });
  expect(mergeLanding(s.b.db, "web", "g1", { status: "landed", head_sha: HEAD })?.applied).toBe(
    true,
  );
  expect(s.group()).toMatchObject({ state: "full_test" });
});

test("c2, c3: a merging group that waits on the reason keeps its Queue sync job; synced clears the reason and sends it to full_test", () => {
  const s = stand(true);
  s.refuse("No place.");
  expect(s.group()?.state).toBe("waiting_for_person");
  // The Queue still brings the branch up to date while the lane does not take the merge.
  const jobs = endJobs(s.b.db, "web");
  expect(jobs.map((j) => [j.code, j.action, j.sync])).toEqual([
    ["g1", "sync", { old_head: OLD, base_sha: BASE }],
  ]);
  s.later(MIN);
  s.refuse("No place.");
  expect(endReport(s.b.db, "web", "g1", { kind: "synced", head: HEAD }, "queue")).toEqual({
    applied: true,
    state: "full_test",
  });
  expect(s.group()).toMatchObject({ state: "full_test", wait_reason: null });
  const head = read(s.b.db, (c) =>
    c.query<{ h: string }, []>("SELECT review_head AS h FROM request_groups WHERE code='g1'").get(),
  );
  expect(head?.h).toBe(HEAD);
  expect(s.cols()).toEqual({ merge_refused: null, merge_refused_last: null, since: null });
  // The merge is not served any more: a late heartbeat writes nothing, and a sweep keeps full_test.
  expect(s.refuse("No place.")?.applied).toBe(false);
  expect(wantedMerges(s.b.db).jobs).toEqual([]);
  s.sweep();
  expect(s.group()).toMatchObject({ state: "full_test", wait_reason: null });
});

test("c2: a working group that waits on the reason gets no Queue job and takes no synced report", () => {
  const s = stand(false);
  s.refuse("No place.");
  expect(endJobs(s.b.db, "web")).toEqual([]);
  expect(endReport(s.b.db, "web", "g1", { kind: "synced", head: HEAD }, "queue").applied).toBe(
    false,
  );
  expect(s.group()?.state).toBe("waiting_for_person");
});

test("c4: a merging group's reason not reported within the expiry is withdrawn and the group merges on", () => {
  const s = stand(true);
  const since = s.cols()?.since ?? null;
  s.refuse("No place.");
  s.later(EXPIRY + 1);
  expect(s.sweep()).toBeGreaterThan(0);
  expect(s.group()).toMatchObject({ state: "merging", wait_reason: null });
  expect(s.cols()).toEqual({ merge_refused: null, merge_refused_last: null, since });
  // A Ticket that waits does not stop a merging group: its Tickets are past waiting.
  s.ticketWaits("Needs a key.");
  expect(s.sweep()).toBe(0);
  expect(s.group()?.state).toBe("merging");
});

test("c7: a report while a Ticket waits keeps the reason behind the Ticket's, shown once the Ticket's wait ends", () => {
  const s = stand(false);
  s.ticketWaits("Needs a key.");
  s.sweep();
  const ticket = s.group()?.wait_reason;
  expect(ticket).toContain("Needs a key.");
  // The lane got the job before the Ticket began to wait: its report is the current attempt's.
  expect(s.refuse("No place.")).toEqual({ applied: true, changed: true, state: "wanted" });
  expect(s.group()).toMatchObject({ state: "waiting_for_person", wait_reason: ticket });
  expect(s.cols()?.merge_refused).toBe("No place.");
  expect(wantedMerges(s.b.db).jobs).toEqual([]);
  s.ticketWaits(null);
  s.sweep();
  expect(s.group()?.wait_reason).toContain("No place.");
  expect(wantedMerges(s.b.db).jobs.map((j) => j.code)).toEqual(["g1"]);
});

test("c6: a report of another attempt writes nothing, not even the withdrawal of an expired reason", () => {
  const s = stand(false);
  s.refuse("No place.");
  const last = s.now();
  const before = s.group();
  s.later(EXPIRY + MIN);
  expect(s.refuse("Old attempt.", 2)).toEqual({ applied: false, changed: false, state: "wanted" });
  expect(s.group()).toEqual(before);
  expect(s.cols()).toMatchObject({ merge_refused: "No place.", merge_refused_last: last });
  // The sweep withdraws it.
  s.sweep();
  expect(s.group()).toMatchObject({ state: "working", wait_reason: null });
});
