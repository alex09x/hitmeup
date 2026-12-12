/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The release workflow on a tag: a successful run publishes the group's
// release with the release link, a failed run leaves the group waiting for a
// person with the reason and the run link (a person retries it), a tag with
// no group is ignored, and a published release does not change again.

import { expect, test } from "bun:test";
import { write } from "../src/conn.ts";
import { requestGroup } from "../src/project/request-groups.ts";
import { endReport } from "../src/project/request-groups-end.ts";
import {
  claimRelease,
  releaseReport,
  retryRelease,
} from "../src/project/request-groups-release.ts";
import { awaitedReleaseTags, releaseTagReport } from "../src/project/request-groups-release-tag.ts";
import { createGroupsTx } from "../src/project/request-groups-write.ts";
import { rulesSave } from "../src/project/rules.ts";
import { setProjectSetting } from "../src/project/settings.ts";
import { type Board, newBoard } from "./board-support.ts";

const RUN = "https://github.com/o/r/actions/runs/9";
const REL = "https://github.com/o/r/releases/tag/v1.4.0";

/** Group g1 released on the old per-group path by a Run that reported the tag v1.4.0. */
function released(tag: string | null = "v1.4.0"): Board {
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
              merged_at=5, merge_sha='${"b".repeat(40)}', pr_url='https://example.test/pull/7' WHERE code='g1'`,
    );
  });
  rulesSave(b.db, { text: "Release: tag it.", keys: [] }, "A");
  setProjectSetting(b.db, "release_after_group_merge", true, "OWN");
  for (const n of [11, 12]) endReport(b.db, "web", "g1", { kind: "issue_closed", number: n }, "A");
  // The old per-group path: a group that was releasing when the train came.
  write(b.db, (c) =>
    c.run("UPDATE request_groups SET state='releasing', for_train=0 WHERE code='g1'"),
  );
  claimRelease(b.db, "g1");
  releaseReport(b.db, "g1", {
    attempt: 1,
    ok: true,
    steps: [{ name: "tag", detail: "" }],
    ...(tag === null ? {} : { tag }),
  });
  return b;
}

const WEB_TAG = { repo: "web", tag: "v1.4.0" };
const good = { tag: "v1.4.0", ok: true, run_url: RUN, release_url: REL };
const bad = { tag: "v1.4.0", ok: false, run_url: RUN, why: 'Workflow "release" failure.' };

test("the tag of the release report is stored on the group", () => {
  const b = released();
  expect(requestGroup(b.db, "g1")).toMatchObject({ state: "done", release_tag: "v1.4.0" });
  expect(awaitedReleaseTags(b.db)).toEqual([WEB_TAG]);
  // No tag reported: nothing is awaited.
  expect(awaitedReleaseTags(released(null).db)).toEqual([]);
});

test("c1: a successful tag run publishes the release with its link", () => {
  const b = released();
  expect(releaseTagReport(b.db, "web", good)).toEqual({ applied: true, code: "g1", state: "done" });
  const g = requestGroup(b.db, "g1");
  expect(g?.release_url).toBe(REL);
  expect(g?.release_published_at).not.toBeNull();
  expect(g?.released_at).not.toBeNull();
  expect(awaitedReleaseTags(b.db)).toEqual([]);
});

test("c2: a failed tag run keeps the group waiting for a person with the reason and the run link", () => {
  const b = released();
  expect(releaseTagReport(b.db, "web", bad)).toEqual({
    applied: true,
    code: "g1",
    state: "waiting_for_person",
  });
  const g = requestGroup(b.db, "g1");
  expect(g).toMatchObject({
    state: "waiting_for_person",
    release_run_url: RUN,
    release_workflow_why: bad.why,
    release_published_at: null,
    release_url: null,
    released_at: null,
  });
  expect(g?.release_failed_at).not.toBeNull();
  expect(g?.end_note).toContain(RUN);
  expect(g?.end_note).toContain(bad.why);
  // The same failed run again changes nothing; the tag is still awaited.
  const rev = g?.rev;
  expect(releaseTagReport(b.db, "web", bad).applied).toBe(false);
  expect(requestGroup(b.db, "g1")?.rev).toBe(rev as number);
  expect(awaitedReleaseTags(b.db)).toEqual([WEB_TAG]);
  // A person retries it as any failed release; the failure is cleared.
  const again = retryRelease(b.db, "g1", rev ?? null, "OWN");
  expect(again).toMatchObject({ state: "releasing", release_run_url: null });
});

test("a later successful run of a failed tag publishes it", () => {
  const b = released();
  releaseTagReport(b.db, "web", bad);
  const ok = releaseTagReport(b.db, "web", { ...good, run_url: `${RUN}0` });
  expect(ok).toEqual({ applied: true, code: "g1", state: "done" });
  expect(requestGroup(b.db, "g1")).toMatchObject({
    state: "done",
    release_url: REL,
    release_failed_at: null,
    release_workflow_why: null,
  });
});

test("c3: a tag with no group is ignored, and a published release does not change again", () => {
  const b = released();
  const rev = requestGroup(b.db, "g1")?.rev;
  expect(releaseTagReport(b.db, "web", { ...good, tag: "v9.9.9" })).toEqual({
    applied: false,
    code: null,
    state: null,
  });
  expect(requestGroup(b.db, "g1")?.rev).toBe(rev as number);
  releaseTagReport(b.db, "web", good);
  const done = requestGroup(b.db, "g1");
  expect(releaseTagReport(b.db, "web", good).applied).toBe(false);
  expect(releaseTagReport(b.db, "web", bad).applied).toBe(false);
  expect(
    releaseTagReport(b.db, "web", { ...good, release_url: "https://x.test/other" }).applied,
  ).toBe(false);
  expect(requestGroup(b.db, "g1")).toEqual(done);
});

test("the same tag in another repository is not this group's release", () => {
  const b = released();
  expect(requestGroup(b.db, "g1")?.release_repo).toBe("web");
  const rev = requestGroup(b.db, "g1")?.rev;
  const none = { applied: false, code: null, state: null };
  // Success in repo B: repo A's group stays unpublished.
  expect(releaseTagReport(b.db, "api", good)).toEqual(none);
  // Failure in repo B: repo A's group is not set to waiting_for_person.
  expect(releaseTagReport(b.db, "api", bad)).toEqual(none);
  expect(requestGroup(b.db, "g1")).toMatchObject({
    state: "done",
    release_published_at: null,
    release_workflow_why: null,
    rev: rev as number,
  });
  expect(awaitedReleaseTags(b.db)).toEqual([WEB_TAG]);
  // The group's own repository still publishes it.
  expect(releaseTagReport(b.db, "web", good).applied).toBe(true);
});
