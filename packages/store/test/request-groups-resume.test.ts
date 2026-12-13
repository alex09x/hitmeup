/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A group that waits on its branch leaves the wait on a fresh measurement only
// (no Rust counterpart): the Queue's 0-behind report at the current base head
// releases it with no person; a person's resume lifts the wait on such a
// measurement, and on a stale, unknown or older-head one only asks the Queue to
// measure again; a current count above 0 refuses the resume. Waiting groups are
// measured again once their measurement is older than the re-check age.

import { expect, test } from "bun:test";
import { GROUP_BRANCH_RECHECK_MS as RECHECK } from "@hitmeup/proto";
import { read, write } from "../src/conn.ts";
import { CONFLICT_NOTE } from "../src/project/queue-group-conflict.ts";
import { requestGroup } from "../src/project/request-groups.ts";
import {
  behindBranchIn,
  branchBehind,
  branchMade,
  madeBranches,
} from "../src/project/request-groups-branch.ts";
import { groupJournal } from "../src/project/request-groups-journal.ts";
import { syncConflict } from "../src/project/request-groups-merge.ts";
import { mergeRefused } from "../src/project/request-groups-merge-refused.ts";
import { startApprovedGroups } from "../src/project/request-groups-order.ts";
import { resumeGroup } from "../src/project/request-groups-resume.ts";
import { createGroupsTx } from "../src/project/request-groups-write.ts";
import { newBoard } from "./board-support.ts";

const HEAD = "a".repeat(40);
const NEW = "b".repeat(40);
const MIN = 60_000;

/**
 * Group g1 of repository `web`, started, its branch made, the base head HEAD known; its Ticket
 * waits for the lead on the group conflict; the worker lane refuses its merge Run, so the group
 * waits for a person; a movable clock.
 */
function stand(merging = false) {
  const b = newBoard();
  const r = b.building("R1", "r1");
  const t = b.ticket("T1", r.id);
  write(b.db, (c) => {
    c.run(
      "INSERT INTO principals(id, name, kind, account_id, role, created_at) VALUES ('OWN', 'owner', 'human', 'acc', 'owner', 1)",
    );
    c.run(
      "INSERT INTO work_repos(name, url, base, set_by, set_at) VALUES ('web', 'u', 'main', 'A', 1)",
    );
  });
  write(b.db, (c) => createGroupsTx(c, null, [{ requests: ["r1"], reason: "One." }], "A", 50));
  startApprovedGroups(b.db);
  expect(branchMade(b.db, "web", "g1")).toBe(true);
  let at = Date.now();
  b.db.clock = () => at;
  const later = (ms: number) => {
    at += ms;
  };
  const head = (sha: string) =>
    write(b.db, (c) =>
      c.run(
        `INSERT INTO ci_base(repo, branch, state, head_sha, changed_at, updated_at)
         VALUES ('web','main','green',?1,1,1)
         ON CONFLICT(repo) DO UPDATE SET head_sha=excluded.head_sha`,
        [sha],
      ),
    );
  head(HEAD);
  const conflict = { branch: "hmu/group/g1", base: "main", paths: ["a.txt"] };
  if (merging) {
    // A merging group whose sync is wanted: the merge Run serves it.
    write(b.db, (c) => c.run("UPDATE request_groups SET state='merging', sync_state='wanted'"));
  }
  expect(syncConflict(b.db, "web", "g1", conflict)?.state).toBe("wanted");
  const conflictNote = `${CONFLICT_NOTE}The base does not merge.`;
  write(b.db, (c) =>
    c
      .query("UPDATE work_tickets SET state='accepted', waits='lead', note=?2 WHERE id=?1")
      .run(t.id, conflictNote),
  );
  expect(mergeRefused(b.db, "g1", { attempt: 1, reason: "No place." })?.applied).toBe(true);
  const group = () => requestGroup(b.db, "g1");
  expect(group()?.state).toBe("waiting_for_person");
  const id = group()?.id ?? "";
  const ticket = () =>
    read(b.db, (c) =>
      c
        .query<{ state: string; waits: string | null; note: string | null }, [string]>(
          "SELECT state, waits, note FROM work_tickets WHERE id=?1",
        )
        .get(t.id),
    );
  const refused = () =>
    read(b.db, (c) =>
      c
        .query<{ merge_refused: string | null; merge_refused_merging: number | null }, []>(
          "SELECT merge_refused, merge_refused_merging FROM request_groups WHERE code='g1'",
        )
        .get(),
    );
  const behind = (n: number, commit?: string) => branchBehind(b.db, "web", "g1", n, "main", commit);
  const hint = () => read(b.db, (c) => behindBranchIn(c, "web", r.chat_id, at));
  const journal = () => groupJournal(b.db, id);
  const resume = (note: string | null = "Fixed by hand.", ifRev: number | null = null) =>
    resumeGroup(b.db, "g1", ifRev, note, "OWN");
  /** The Ticket waits for a person. */
  const personWaits = () =>
    write(b.db, (c) =>
      c.query("UPDATE work_tickets SET waits='person', note='Needs a key.' WHERE id=?1").run(t.id),
    );
  /** The group's last measurement, as the Queue would have left it. */
  const measured = (n: number | null, commit: string | null, age: number) =>
    write(b.db, (c) =>
      c.run(
        "UPDATE request_groups SET behind=?1, behind_commit=?2, behind_at=?3, behind_base='main'",
        [n, commit, n === null ? null : at - age],
      ),
    );
  return {
    b,
    later,
    measured,
    head,
    group,
    ticket,
    refused,
    behind,
    hint,
    journal,
    resume,
    personWaits,
    conflictNote,
  };
}

type Stand = ReturnType<typeof stand>;

/** The group still waits on its merge reason, in its phase; the conflict Ticket still waits. */
function stillWaits(s: Stand, merging = false) {
  expect(s.group()?.state).toBe("waiting_for_person");
  expect(s.refused()?.merge_refused).toBe("No place.");
  expect(s.refused()?.merge_refused_merging !== null).toBe(merging);
  expect(s.ticket()).toEqual({ state: "accepted", waits: "lead", note: s.conflictNote });
}

/** The group went on in its phase with no merge reason; the conflict Ticket waits for admission. */
function wentOn(s: Stand, phase: "working" | "merging") {
  expect(s.group()).toMatchObject({ state: phase, wait_reason: null });
  expect(s.refused()).toEqual({ merge_refused: null, merge_refused_merging: null });
  expect(s.ticket()).toEqual({ state: "accepted", waits: null, note: null });
}

test("c1: a 0-behind report at the current base head releases a waiting group with no person", () => {
  for (const merging of [false, true]) {
    const s = stand(merging);
    stillWaits(s, merging);
    expect(s.behind(0, HEAD)).toBe(true);
    wentOn(s, merging ? "merging" : "working");
    const last = s.journal().at(-1);
    expect(last?.kind).toBe("group_released");
    expect(JSON.parse(last?.body ?? "{}")).toMatchObject({ group: "g1", commit: HEAD, freed: 1 });
  }
});

test("c2: a 0 report at another commit or at none, or a report behind > 0, frees and lifts nothing", () => {
  const s = stand();
  const entries = s.journal().length;
  expect(s.behind(0, NEW)).toBe(true);
  stillWaits(s);
  expect(s.behind(0)).toBe(true);
  stillWaits(s);
  expect(s.behind(3, HEAD)).toBe(true);
  stillWaits(s);
  expect(s.group()?.merge_state).toBe("wanted");
  expect(s.journal()).toHaveLength(entries);
});

test("c3: resume on a current 0-behind measurement lifts the wait, keeps the phase, frees the Ticket and journals the note", () => {
  for (const merging of [false, true]) {
    const s = stand(merging);
    // Measured 0 behind at the head; the lane then refuses again, so the group waits.
    expect(s.behind(0, HEAD)).toBe(true);
    write(s.b.db, (c) =>
      c.run(
        `UPDATE request_groups SET state='waiting_for_person', wait_reason='Group g1 waits.',
               merge_refused='No place.', merge_refused_merging=?1`,
        [merging ? 1 : null],
      ),
    );
    write(s.b.db, (c) =>
      c.query("UPDATE work_tickets SET waits='lead', note=?1").run(s.conflictNote),
    );
    const rev = s.group()?.rev ?? 0;
    const r = s.resume("The branch is fine now.", rev);
    expect(r.pending).toBe(false);
    expect(r.group.rev).toBeGreaterThan(rev);
    wentOn(s, merging ? "merging" : "working");
    const last = s.journal().at(-1);
    expect(last?.kind).toBe("group_resumed");
    expect(JSON.parse(last?.body ?? "{}")).toMatchObject({
      by: "OWN",
      note: "The branch is fine now.",
      outcome: "resumed",
      freed: 1,
    });
  }
});

test.each([["working"], ["merging"]] as const)(
  "c4: resume requests a fresh measurement for a waiting %s group",
  (phase) => {
    const merging = phase === "merging";
    const cases: [string, (s: Stand) => void][] = [
      ["unknown", (s) => s.measured(null, null, 0)],
      ["unknown", (s) => s.measured(0, null, 0)],
      ["stale", (s) => s.measured(0, HEAD, RECHECK + MIN)],
      ["older base head", (s) => s.measured(0, NEW, 0)],
    ];
    for (const [why, before] of cases) {
      const s = stand(merging);
      before(s);
      const entries = s.journal().length;
      const rev = s.group()?.rev ?? 0;
      const r = s.resume("Please look again.");
      expect(r.pending).toBe(true);
      expect(r.group.rev).toBe(rev + 1);
      stillWaits(s, merging);
      expect(s.hint()).toBe("g1");
      expect(madeBranches(s.b.db, "web")).toEqual([{ code: "g1", branch: "hmu/group/g1" }]);
      expect(s.journal()).toHaveLength(entries + 1);
      expect(JSON.parse(s.journal().at(-1)?.body ?? "{}")).toMatchObject({
        note: "Please look again.",
        outcome: "measure_requested",
        why,
      });
      // A later report behind > 0 keeps the wait (the person may resume again); a 0 at the
      // current head lifts it with no person.
      expect(s.behind(2, HEAD)).toBe(true);
      stillWaits(s, merging);
      expect(s.hint()).toBeNull();
      expect(s.behind(0, HEAD)).toBe(true);
      wentOn(s, phase);
      expect(s.journal().at(-1)?.kind).toBe("group_released");
    }
  },
);

test("c5: resume refused on a stale if_rev, a group not waiting, a Ticket waiting for a person, or a current count behind; nothing changes", () => {
  const s = stand();
  const snapshot = () => ({ g: s.group(), j: s.journal(), t: s.ticket(), r: s.refused() });
  const rev = s.group()?.rev ?? 0;
  let before = snapshot();
  expect(() => s.resume("x", rev + 7)).toThrow();
  expect(snapshot()).toEqual(before);
  // A current measurement behind the base: the error names the count.
  s.behind(4, HEAD);
  before = snapshot();
  expect(() => s.resume("x")).toThrow("4 commit(s) behind");
  expect(snapshot()).toEqual(before);
  // A Ticket that waits for a person keeps the group: resume refuses.
  const p = stand();
  p.behind(0, NEW);
  p.personWaits();
  const pBefore = { g: p.group(), j: p.journal(), t: p.ticket() };
  expect(() => p.resume("x")).toThrow("waits for a person");
  expect({ g: p.group(), j: p.journal(), t: p.ticket() }).toEqual(pBefore);
  // Released: the group is not waiting any more.
  const w = stand();
  w.behind(0, HEAD);
  const wBefore = { g: w.group(), j: w.journal() };
  expect(() => w.resume("x")).toThrow("not waiting");
  expect({ g: w.group(), j: w.journal() }).toEqual(wBefore);
});

for (const behind of [0, 2]) {
  test.each([["working refusal"], ["merging refusal"], ["conflict Ticket"]] as const)(
    `c6: a group with a %s rechecks a current-head count of ${behind} after the interval`,
    (wait) => {
      const s = stand(wait === "merging refusal");
      if (wait === "conflict Ticket") {
        write(s.b.db, (c) =>
          c.run(`UPDATE request_groups SET state='working', wait_reason=NULL, merge_refused=NULL,
                   merge_refused_first=NULL, merge_refused_last=NULL`),
        );
      }
      s.measured(behind, HEAD, RECHECK - 1);
      expect(s.hint()).toBeNull();
      s.later(2);
      expect(s.hint()).toBe("g1");

      // A base move makes even a recent measurement due again.
      s.measured(behind, HEAD, 0);
      s.head(NEW);
      expect(s.hint()).toBe("g1");
    },
  );
}

test("c6: an ordinary working branch wakes on a positive count and ignores the age of a zero count", () => {
  const s = stand();
  expect(s.behind(0, HEAD)).toBe(true);
  wentOn(s, "working");
  s.later(RECHECK + 1);
  expect(s.hint()).toBeNull();
  expect(s.behind(2, HEAD)).toBe(true);
  expect(s.hint()).toBe("g1");
});
