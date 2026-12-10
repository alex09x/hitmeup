/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The release of a group after its merge: a project whose rules define a
// release sends the merged group to exactly one release Run, a success ends
// it as released, a failure leaves it waiting for a person with the reason, and
// the retry keeps the steps already recorded; a project whose rules define none
// ends the group as merged and no Run is listed.

import { expect, test } from "bun:test";
import type { groups } from "@hitmeup/proto";
import { write } from "../src/conn.ts";
import { requestGroup } from "../src/project/request-groups.ts";
import { endReport } from "../src/project/request-groups-end.ts";
import {
  claimRelease,
  releaseJobs,
  releaseReport,
  retryRelease,
} from "../src/project/request-groups-release.ts";
import { createGroupsTx } from "../src/project/request-groups-write.ts";
import { rulesSave } from "../src/project/rules.ts";
import { setProjectSetting } from "../src/project/settings.ts";
import { type Board, newBoard } from "./board-support.ts";

const H2 = "b".repeat(40);

/**
 * Group g1 (Requests r1, r2 with issues 11, 12) merged, its issues still open.
 * `rules` is saved first; `on` is the project's setting `release_after_group_merge`.
 */
function merged(
  rules: { text: string; keys: string[] } | null,
  on = true,
  keys: string[] = [],
): Board {
  const b = newBoard();
  for (const n of [1, 2]) b.ticket(`T${n}`, b.building(`R${n}`, `r${n}`).id);
  write(b.db, (c) => {
    c.run(
      "INSERT INTO work_repos(name, url, base, set_by, set_at) VALUES ('web', 'u', 'main', 'A', 1)",
    );
    c.run("UPDATE work_requests SET issue_number=10+CAST(substr(code,2) AS INTEGER)");
    c.run(
      "INSERT INTO principals(id, name, kind, account_id, role, created_at) VALUES ('OWN', 'owner', 'human', 'acc', 'owner', 1)",
    );
    createGroupsTx(c, null, [{ requests: ["r1", "r2"], reason: "Together." }], "A", 50);
    c.run("UPDATE work_tickets SET state='done'");
    c.run("UPDATE work_requests SET state='done'");
    c.run(
      `UPDATE request_groups SET state='merging', branch='hmu/group/g1', branch_made_at=1,
              merged_at=5, merge_sha='${H2}', pr_url='https://example.test/pull/7' WHERE code='g1'`,
    );
  });
  if (rules !== null) rulesSave(b.db, rules, "A");
  if (on) setProjectSetting(b.db, "release_after_group_merge", true, "OWN");
  if (keys.length > 0) setProjectSetting(b.db, "release_rules_keys", keys, "OWN");
  return b;
}

const close = (b: Board) => {
  for (const n of [11, 12]) endReport(b.db, "web", "g1", { kind: "issue_closed", number: n }, "A");
};
const state = (b: Board) => requestGroup(b.db, "g1")?.state;
const RELEASE = { text: "Release: bump the version, update CHANGELOG, tag, roll out.", keys: [] };
const ok = (steps: string[], attempt = 1): groups.ReleaseReport => ({
  attempt,
  ok: true,
  steps: steps.map((name) => ({ name, detail: "" })),
});

test("c1: after the merge exactly one release Run starts, with the Requests and issues of the group", () => {
  const b = merged(RELEASE);
  close(b);
  expect(state(b)).toBe("releasing");
  const [job, ...more] = releaseJobs(b.db);
  expect(more).toEqual([]);
  expect(job).toMatchObject({
    code: "g1",
    merge_sha: H2,
    attempt: 1,
    issues: [11, 12],
    steps: [],
  });
  expect(job?.requests.map((r) => r.code)).toEqual(["r1", "r2"]);
  // One Run holds the group; a second claim, and the list, show nothing more.
  expect(claimRelease(b.db, "g1")).toMatchObject({ applied: true, state: "releasing" });
  expect(claimRelease(b.db, "g1").applied).toBe(false);
  expect(releaseJobs(b.db)).toEqual([]);
});

test("the setting on with release keys and no rules text starts a release", () => {
  const b = merged(null, true, ["operations", "versioning"]);
  close(b);
  expect(state(b)).toBe("releasing");
  expect(releaseJobs(b.db)).toHaveLength(1);
});

test("c2: a successful release ends the group as released", () => {
  const b = merged(RELEASE);
  close(b);
  claimRelease(b.db, "g1");
  expect(releaseReport(b.db, "g1", ok(["version bump", "tag"]))).toEqual({
    applied: true,
    state: "done",
  });
  const g = requestGroup(b.db, "g1");
  expect(g?.released_at).not.toBeNull();
  expect(g?.release_steps.map((s) => s.name)).toEqual(["version bump", "tag"]);
  expect(g?.end_note).toContain("Released");
  // Reported again: nothing changes, no Run is listed.
  expect(releaseReport(b.db, "g1", ok(["rollout"])).applied).toBe(false);
  expect(releaseJobs(b.db)).toEqual([]);
});

test("a report from a Run that holds no claim changes nothing", () => {
  const b = merged(RELEASE);
  close(b);
  expect(releaseReport(b.db, "g1", ok(["tag"])).applied).toBe(false);
  expect(state(b)).toBe("releasing");
});

test("c3: a failed release waits for a person with the reason; the retry keeps the recorded steps", () => {
  const b = merged(RELEASE);
  close(b);
  claimRelease(b.db, "g1");
  const failed = releaseReport(b.db, "g1", {
    attempt: 1,
    ok: false,
    steps: [{ name: "version bump", detail: "1.4.0" }],
    why: "The rollout host refused the key.",
  });
  expect(failed).toEqual({ applied: true, state: "waiting_for_person" });
  const g = requestGroup(b.db, "g1");
  expect(g?.end_note).toContain("The rollout host refused the key.");
  expect(g?.release_failed_at).not.toBeNull();
  expect(g?.released_at).toBeNull();
  // Waiting: no Run is listed until a person retries.
  expect(releaseJobs(b.db)).toEqual([]);
  const again = retryRelease(b.db, "g1", g?.rev ?? null, "OWN");
  expect(again.state).toBe("releasing");
  const [job] = releaseJobs(b.db);
  expect(job).toMatchObject({ attempt: 2, steps: [{ name: "version bump", detail: "1.4.0" }] });
  // The second Run reports a step already recorded again, and a new one: the record keeps one of each.
  claimRelease(b.db, "g1");
  releaseReport(b.db, "g1", ok(["Version bump", "rollout"], 2));
  expect(requestGroup(b.db, "g1")?.release_steps.map((s) => s.name)).toEqual([
    "version bump",
    "rollout",
  ]);
  expect(state(b)).toBe("done");
});

test("a retry is only for a failed release", () => {
  const b = merged(RELEASE);
  close(b);
  expect(() => retryRelease(b.db, "g1", null, "OWN")).toThrow("did not fail");
});

test("a Run that never reports is not replaced: the group waits for a person, and a late report is ignored", () => {
  const b = merged(RELEASE);
  close(b);
  claimRelease(b.db, "g1");
  write(b.db, (c) => c.run("UPDATE request_groups SET release_started_at=1 WHERE code='g1'"));
  // No new Run is listed or claimed by itself.
  expect(releaseJobs(b.db)).toEqual([]);
  expect(claimRelease(b.db, "g1")).toMatchObject({ applied: false, state: "waiting_for_person" });
  const g = requestGroup(b.db, "g1");
  expect(g?.state).toBe("waiting_for_person");
  expect(g?.release_failed_at).not.toBeNull();
  expect(g?.end_note).toContain("did not report");
  // The old Run's late report changes nothing.
  expect(releaseReport(b.db, "g1", ok(["tag"])).applied).toBe(false);
  // A person's retry starts the next claim; the old claim's report is still ignored.
  retryRelease(b.db, "g1", null, "OWN");
  claimRelease(b.db, "g1");
  expect(releaseReport(b.db, "g1", ok(["tag"], 1)).applied).toBe(false);
  expect(state(b)).toBe("releasing");
  expect(releaseReport(b.db, "g1", ok(["tag"], 2)).applied).toBe(true);
  expect(state(b)).toBe("done");
});

test("c4: with the setting off (the default) the group ends as merged, with no Run", () => {
  const rules = [
    null,
    { text: "Write tests. Keep files short.", keys: [] },
    // Words that talk about a release do not start one: only the setting does.
    { text: "Release: bump the version, update CHANGELOG, tag, roll out.", keys: ["operations"] },
    { text: "Update CHANGELOG on every PR.", keys: ["hitmeup-release-runbook"] },
  ];
  for (const r of rules) {
    const b = merged(r, false, ["hitmeup-release-runbook"]);
    close(b);
    expect(state(b)).toBe("done");
    expect(requestGroup(b.db, "g1")?.released_at).toBeNull();
    expect(releaseJobs(b.db)).toEqual([]);
  }
});

test("the setting is read when the group ends, not the rules text", () => {
  const b = merged({ text: "Deploy to production after merging.", keys: [] }, true);
  close(b);
  expect(state(b)).toBe("releasing");
});
