/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// One release Run per train: merged groups wait, one train job lists them all,
// an accepted success ends the train at once (no waiting for the tag's CI),
// the tag's CI only publishes or sends the train back to a person, a failure
// keeps the steps for the retry, and a group merged while a train is open goes
// with the next one.

import { expect, test } from "bun:test";
import { read } from "../src/conn.ts";
import { awaitedReleaseTags, releaseTagReport } from "../src/project/request-groups-release-tag.ts";
import { claimTrain, trainJobs } from "../src/project/request-groups-train-jobs.ts";
import { retryTrain, trainReport } from "../src/project/request-groups-train-report.ts";
import { releaseTrain } from "../src/project/request-groups-train-view.ts";
import { failure, HOUR, REL, RUN, success, trainBoard } from "./release-train-support.ts";

const LOG = "## 1.4.0\n- r1: one\n- r2, r3: two\n- r4 (three)";

/** Three groups (r1; r2 r3; r4) merged in `web` and the hours passed: one train is due. */
function threeDue(github?: string) {
  const b = trainBoard([{ name: "web", ...(github === undefined ? {} : { github }) }]);
  const codes = [b.merge(["r1"]), b.merge(["r2", "r3"]), b.merge(["r4"])];
  b.clock.t += 7 * HOUR;
  return { b, codes };
}

/** `b`'s train t1 claimed and released with LOG. */
function released(b: ReturnType<typeof trainBoard>) {
  expect(claimTrain(b.db, "t1", 1).applied).toBe(true);
  expect(trainReport(b.db, "t1", success(1, { changelog: LOG }))).toEqual({
    applied: true,
    state: "done",
  });
}

test("c1: three merged groups wait; one train job lists them all; one success releases them together", () => {
  const { b, codes } = threeDue("https://github.com/acme/web");
  for (const g of codes) expect(b.row(g)).toMatchObject({ state: "done", for_train: 1 });
  const [job, ...more] = trainJobs(b.db);
  expect(more).toEqual([]);
  expect(job).toMatchObject({
    kind: "train",
    code: "t1",
    attempt: 1,
    repo: "web",
    github: "https://github.com/acme/web",
    issues: [1, 2, 3, 4],
    steps: [],
  });
  expect(job?.groups.map((g) => g.code)).toEqual(codes);
  expect(job?.groups[1]).toMatchObject({
    branch: `hmu/group/${codes[1]}`,
    merge_sha: (codes[1] as string).padEnd(40, "0"),
    pr_url: `https://github.com/acme/web/pull/${(codes[1] as string).slice(1)}`,
  });
  expect(job?.groups[1]?.requests.map((r) => [r.code, r.issue_number])).toEqual([
    ["r2", 2],
    ["r3", 3],
  ]);
  // The listing again gives the same one train, no second one.
  expect(trainJobs(b.db).map((j) => j.code)).toEqual(["t1"]);
  expect(b.trains()).toBe(1);
  released(b);
  const t = releaseTrain(b.db, "t1");
  expect(t).toMatchObject({ state: "done", version: "1.4.0", tag: "v1.4.0", changelog: LOG });
  expect(t?.released_at).toBe(b.clock.t);
  expect(t?.groups.map((g) => g.code)).toEqual(codes);
  for (const g of codes)
    expect(b.row(g)).toMatchObject({
      state: "done",
      release_tag: "v1.4.0",
      release_repo: "web",
      released_at: b.clock.t,
    });
});

for (const github of ["https://github.com/acme/web", undefined]) {
  test(`c2: right after the success the next due train starts without the tag's CI (GitHub link: ${github ?? "none"})`, () => {
    const { b } = threeDue(github);
    trainJobs(b.db);
    released(b);
    expect(releaseTrain(b.db, "t1")?.state).toBe("done");
    // Four new groups wait: due at once, though no tag report came for t1.
    const next = [b.merge(["s1"]), b.merge(["s2"]), b.merge(["s3"]), b.merge(["s4"])];
    const [job, ...more] = trainJobs(b.db);
    expect(more).toEqual([]);
    expect(job?.code).toBe("t2");
    expect(job?.groups.map((g) => g.code)).toEqual(next);
    expect(releaseTrain(b.db, "t2")?.reason).toBe("groups");
  });
}

test("c3: a successful tag run publishes the train and its groups once; a repeat changes nothing", () => {
  const { b, codes } = threeDue("https://github.com/acme/web");
  trainJobs(b.db);
  released(b);
  expect(awaitedReleaseTags(b.db)).toEqual([{ repo: "web", tag: "v1.4.0" }]);
  const good = { tag: "v1.4.0", ok: true, run_url: RUN, release_url: REL };
  b.clock.t += HOUR;
  expect(releaseTagReport(b.db, "web", good)).toEqual({ applied: true, code: "t1", state: "done" });
  const t = releaseTrain(b.db, "t1");
  expect(t).toMatchObject({ state: "done", release_url: REL, published_at: b.clock.t });
  for (const g of codes)
    expect(b.row(g)).toMatchObject({ release_url: REL, release_published_at: b.clock.t });
  expect(awaitedReleaseTags(b.db)).toEqual([]);
  const rev = t?.rev ?? 0;
  b.clock.t += HOUR;
  expect(releaseTagReport(b.db, "web", good)).toEqual({
    applied: false,
    code: "t1",
    state: "done",
  });
  expect(releaseTagReport(b.db, "web", { ...good, ok: false, why: "x" }).applied).toBe(false);
  expect(releaseTrain(b.db, "t1")?.rev).toEqual(rev);
  expect(releaseTrain(b.db, "t1")?.published_at).toBe(b.clock.t - HOUR);
});

test("c4: a failed tag run sends the train to a person; a repeat changes nothing; the retry keeps the steps", () => {
  const { b, codes } = threeDue("https://github.com/acme/web");
  trainJobs(b.db);
  released(b);
  const bad = { tag: "v1.4.0", ok: false, run_url: RUN, why: 'Workflow "release" failed.' };
  expect(releaseTagReport(b.db, "web", bad)).toEqual({
    applied: true,
    code: "t1",
    state: "waiting_for_person",
  });
  const t = releaseTrain(b.db, "t1");
  expect(t).toMatchObject({ state: "waiting_for_person", released_at: null });
  expect(t?.end_note).toContain('Workflow "release" failed.');
  expect(t?.end_note).toContain(RUN);
  for (const g of codes) expect(b.row(g)?.released_at).toBeNull();
  // Still awaited: a later green run of the tag publishes it.
  expect(awaitedReleaseTags(b.db)).toEqual([{ repo: "web", tag: "v1.4.0" }]);
  expect(releaseTagReport(b.db, "web", bad).applied).toBe(false);
  expect(releaseTrain(b.db, "t1")?.rev).toEqual(t?.rev ?? 0);
  // No new train while it waits, however many groups wait.
  for (const k of [1, 2, 3, 4]) b.merge([`s${k}`]);
  expect(trainJobs(b.db)).toEqual([]);
  expect(b.trains()).toBe(1);
  expect(retryTrain(b.db, "t1", t?.rev ?? null, "OWN").state).toBe("releasing");
  const [job] = trainJobs(b.db);
  expect(job).toMatchObject({ code: "t1", attempt: 2 });
  expect(job?.steps.map((s) => s.name)).toEqual(["version", "changelog", "tag"]);
});

test("c4: the same failed run sent again after the retry and the next success changes nothing", () => {
  const { b, codes } = threeDue("https://github.com/acme/web");
  trainJobs(b.db);
  released(b);
  const bad = { tag: "v1.4.0", ok: false, run_url: RUN, why: "red" };
  releaseTagReport(b.db, "web", bad);
  retryTrain(b.db, "t1", null, "OWN");
  expect(claimTrain(b.db, "t1", 2).applied).toBe(true);
  b.clock.t += HOUR;
  expect(trainReport(b.db, "t1", success(2, { changelog: LOG })).state).toBe("done");
  const t = releaseTrain(b.db, "t1");
  const rows = codes.map((g) => b.row(g));
  expect(awaitedReleaseTags(b.db)).toEqual([{ repo: "web", tag: "v1.4.0" }]);
  // The watcher sends the old red run of the tag again: the train stays done.
  expect(releaseTagReport(b.db, "web", bad)).toEqual({ applied: false, code: "t1", state: "done" });
  expect(releaseTrain(b.db, "t1")).toEqual(t);
  expect(codes.map((g) => b.row(g))).toEqual(rows);
  expect(t?.released_at).toBe(b.clock.t);
  // A new red run of the tag still sends it to a person; a green one publishes it.
  const red2 = { ...bad, run_url: `${RUN}2` };
  expect(releaseTagReport(b.db, "web", red2).state).toBe("waiting_for_person");
  const good = { tag: "v1.4.0", ok: true, run_url: `${RUN}3`, release_url: REL };
  expect(releaseTagReport(b.db, "web", good)).toEqual({ applied: true, code: "t1", state: "done" });
});

test("a retry with a different tag clears the old workflow URL", () => {
  const { b, codes } = threeDue("https://github.com/acme/web");
  trainJobs(b.db);
  released(b);
  releaseTagReport(b.db, "web", { tag: "v1.4.0", ok: false, run_url: RUN, why: "red" });
  retryTrain(b.db, "t1", null, "OWN");
  expect(claimTrain(b.db, "t1", 2).applied).toBe(true);
  expect(
    trainReport(b.db, "t1", success(2, { version: "1.5.0", tag: "v1.5.0", changelog: LOG }))
      .applied,
  ).toBe(true);
  expect(releaseTrain(b.db, "t1")?.tag).toBe("v1.5.0");
  read(b.db, (c) => {
    expect(
      c
        .query("SELECT run_url FROM release_trains WHERE id=?")
        .get(releaseTrain(b.db, "t1")?.id ?? ""),
    ).toEqual({ run_url: null });
    for (const g of codes)
      expect(
        c.query("SELECT release_tag, release_run_url FROM request_groups WHERE code=?").get(g),
      ).toEqual({ release_tag: "v1.5.0", release_run_url: null });
  });
});

test("c4: a later green run of a failed tag publishes the train and restores released_at", () => {
  const { b, codes } = threeDue("https://github.com/acme/web");
  trainJobs(b.db);
  released(b);
  releaseTagReport(b.db, "web", { tag: "v1.4.0", ok: false, run_url: RUN, why: "red" });
  b.clock.t += HOUR;
  const good = { tag: "v1.4.0", ok: true, run_url: `${RUN}1`, release_url: REL };
  expect(releaseTagReport(b.db, "web", good).applied).toBe(true);
  expect(releaseTrain(b.db, "t1")).toMatchObject({ state: "done", released_at: b.clock.t });
  for (const g of codes) expect(b.row(g)?.released_at).toBe(b.clock.t);
});

test("c8: a failure waits for a person with its steps; the retry gives them to the next attempt", () => {
  const { b } = threeDue();
  trainJobs(b.db);
  claimTrain(b.db, "t1", 1);
  expect(trainReport(b.db, "t1", failure(1, ["version"]))).toEqual({
    applied: true,
    state: "waiting_for_person",
  });
  const t = releaseTrain(b.db, "t1");
  expect(t?.end_note).toContain("The tag push was refused.");
  expect(t?.steps.map((s) => s.name)).toEqual(["version"]);
  expect(trainJobs(b.db)).toEqual([]);
  // A retry of a train that does not wait for a person is refused.
  expect(() => retryTrain(b.db, "t9", null, "OWN")).toThrow(/no release train/);
  expect(() => retryTrain(b.db, "t1", null, "NOBODY")).toThrow();
  retryTrain(b.db, "t1", null, "OWN");
  expect(() => retryTrain(b.db, "t1", null, "OWN")).toThrow(/does not wait/);
  expect(trainJobs(b.db)[0]).toMatchObject({ attempt: 2, steps: [{ name: "version" }] });
  expect(claimTrain(b.db, "t1", 1).applied).toBe(false);
  expect(claimTrain(b.db, "t1", 2).applied).toBe(true);
  // Reports of the older attempt change nothing.
  const rev = releaseTrain(b.db, "t1")?.rev ?? 0;
  expect(trainReport(b.db, "t1", success(1, { changelog: LOG }))).toEqual({
    applied: false,
    state: "releasing",
  });
  expect(trainReport(b.db, "t1", failure(1)).applied).toBe(false);
  expect(releaseTrain(b.db, "t1")?.rev).toEqual(rev);
  expect(
    trainReport(b.db, "t1", success(2, { changelog: LOG, steps: ["Version", "tag"] })).state,
  ).toBe("done");
  expect(releaseTrain(b.db, "t1")?.steps.map((s) => s.name)).toEqual(["version", "tag"]);
});

test("c8: a held train whose Run does not report within the limit and the grace waits for a person", () => {
  const { b } = threeDue();
  trainJobs(b.db);
  claimTrain(b.db, "t1", 1);
  trainReport(b.db, "t1", { attempt: 1, ok: false, interrupted: true, steps: [] });
  claimTrain(b.db, "t1", 2);
  b.clock.t += 30 * 60 * 1000;
  expect(trainJobs(b.db)).toEqual([]);
  expect(releaseTrain(b.db, "t1")?.state).toBe("releasing");
  b.clock.t += 24 * HOUR;
  expect(trainJobs(b.db)).toEqual([]);
  const t = releaseTrain(b.db, "t1");
  expect(t).toMatchObject({ state: "waiting_for_person", started_at: null });
  expect(t?.end_note).toContain("did not report");
  expect(trainReport(b.db, "t1", success(2, { changelog: LOG })).applied).toBe(false);
});

test("c8: an interrupted report keeps the train releasing and free, steps kept", () => {
  const { b } = threeDue();
  trainJobs(b.db);
  claimTrain(b.db, "t1", 1);
  expect(
    trainReport(b.db, "t1", {
      attempt: 1,
      ok: false,
      interrupted: true,
      steps: [{ name: "version", detail: "" }],
    }),
  ).toEqual({ applied: true, state: "releasing" });
  expect(trainJobs(b.db)[0]).toMatchObject({ attempt: 2, steps: [{ name: "version" }] });
});

test("c9: a group merged while a train is open goes with the next train", () => {
  const { b, codes } = threeDue();
  trainJobs(b.db);
  const late = b.merge(["r9"]);
  expect(releaseTrain(b.db, "t1")?.groups.map((g) => g.code)).toEqual(codes);
  expect(b.row(late)).toMatchObject({ state: "done", for_train: 1, train_id: null });
  released(b);
  b.clock.t += 7 * HOUR;
  const [job] = trainJobs(b.db);
  expect(job?.code).toBe("t2");
  expect(job?.groups.map((g) => g.code)).toEqual([late]);
});
