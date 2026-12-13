/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// `POST /projects/{p}/request-groups/{g}/resume` over HTTP: a group that waits
// on its branch goes on with a current 0-behind measurement and stays waiting
// (with the Queue to measure again) on a stale one; a stale if_rev, a group
// that does not wait and a current measurement behind the base are refused.
// The note goes to the group journal.

import { expect, test } from "bun:test";
import { write } from "@hitmeup/store/src/conn.ts";
import { requestGroup } from "@hitmeup/store/src/project/request-groups.ts";
import { groupJournal } from "@hitmeup/store/src/project/request-groups-journal.ts";
import { syncConflict } from "@hitmeup/store/src/project/request-groups-merge.ts";
import { mergeRefused } from "@hitmeup/store/src/project/request-groups-merge-refused.ts";
import { getProjectDb } from "../src/projects.ts";
import { post } from "./board.ts";
import { queueDevice } from "./queue.ts";
import { ready } from "./runs.ts";
import { call, ok, team } from "./team.ts";

const HEAD = "a".repeat(40);
const URL = "/v1/projects/shop/request-groups/g1/resume";

/** Group g1 made, its merge refused by the worker lane: it waits for a person. */
async function stand() {
  const t = await team();
  await ready(t);
  const lander = await queueDevice(t, "lander", 3);
  await ok(
    call(t.srv, "POST", "/v1/projects/shop/request-groups", t.alex, {
      groups: [{ requests: ["site"], reason: "One page." }],
    }),
  );
  await ok(post(t, lander, "/queue/branches", { repo: "web" }));
  await ok(post(t, lander, "/queue/branches/g1/made", { repo: "web" }));
  const db = getProjectDb(t.srv.state.projects, t.pid);
  write(db, (c) =>
    c.run(
      `INSERT INTO ci_base(repo, branch, state, head_sha, changed_at, updated_at)
       VALUES ('web','main','green',?1,1,1)
       ON CONFLICT(repo) DO UPDATE SET head_sha=excluded.head_sha`,
      [HEAD],
    ),
  );
  syncConflict(db, "web", "g1", { branch: "hmu/group/g1", base: "main", paths: ["a.txt"] });
  mergeRefused(db, "g1", { attempt: 1, reason: "No place." });
  const group = () => requestGroup(db, "g1");
  expect(group()?.state).toBe("waiting_for_person");
  const measured = (behind: number | null, commit: string | null, age: number) =>
    write(db, (c) =>
      c.run(
        "UPDATE request_groups SET behind=?1, behind_commit=?2, behind_at=?3, behind_base='main'",
        [behind, commit, Date.now() - age],
      ),
    );
  const journal = () => groupJournal(db, group()?.id ?? "").map((e) => e.body);
  const resume = (body: Record<string, unknown>) => call(t.srv, "POST", URL, t.alex, body);
  return { group, measured, journal, resume };
}

test("c1: a current 0-behind measurement lifts the wait and the note is journaled", async () => {
  const s = await stand();
  s.measured(0, HEAD, 1_000);
  const r = await ok(s.resume({ note: "Fixed by hand." }));
  expect(r.state).not.toBe("waiting_for_person");
  expect(r.pending).toBe(false);
  expect(s.group()?.state).not.toBe("waiting_for_person");
  expect(s.journal().join("\n")).toContain("Fixed by hand.");
});

test("c1: a stale measurement leaves the group waiting, to be measured again; the note is journaled", async () => {
  const s = await stand();
  s.measured(0, HEAD, 60 * 60_000);
  const r = await ok(s.resume({ note: "Try again." }));
  expect(r.state).toBe("waiting_for_person");
  expect(r.pending).toBe(true);
  expect(s.group()?.state).toBe("waiting_for_person");
  expect(s.journal().join("\n")).toContain("Try again.");
});

test("c1: a stale if_rev is a version conflict and changes nothing", async () => {
  const s = await stand();
  s.measured(0, HEAD, 1_000);
  const rev = s.group()?.rev ?? 0;
  const res = await s.resume({ if_rev: rev + 5 });
  expect(res.status).toBe(409);
  expect(s.group()?.state).toBe("waiting_for_person");
});

test("c1: a current measurement behind the base is refused with the count", async () => {
  const s = await stand();
  s.measured(3, HEAD, 1_000);
  const res = await s.resume({ note: "No." });
  expect(res.status).toBeGreaterThanOrEqual(400);
  expect(JSON.stringify(await res.json())).toContain("3 commit");
  expect(s.group()?.state).toBe("waiting_for_person");
});

test("c1: a group that does not wait is refused", async () => {
  const s = await stand();
  s.measured(0, HEAD, 1_000);
  await ok(s.resume({}));
  const again = await s.resume({});
  expect(again.status).toBeGreaterThanOrEqual(400);
});
