/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Trains and the old per-group releases kept apart: only one train is held at
// a time; an open legacy release holds back the trains of its repository (also
// when a repository cannot be told); a legacy group that is done never blocks
// a train; and the retry of a legacy release waits while a train of its
// repository is held.

import { expect, test } from "bun:test";
import { write } from "../src/conn.ts";
import {
  claimRelease,
  releaseJobs,
  releaseReport,
  retryRelease,
} from "../src/project/request-groups-release.ts";
import { awaitedReleaseTags, releaseTagReport } from "../src/project/request-groups-release-tag.ts";
import { claimTrain, trainJobs } from "../src/project/request-groups-train-jobs.ts";
import { retryTrain, trainReport } from "../src/project/request-groups-train-report.ts";
import { startTrainNow } from "../src/project/request-groups-train-start.ts";
import { releaseTrain } from "../src/project/request-groups-train-view.ts";
import { HOUR, RUN, success, trainBoard } from "./release-train-support.ts";

const GH = [{ name: "web", github: "https://github.com/acme/web" }];

test("c5: a train reopened by its tag's failure and retried is not listed or claimed while a newer one is held", () => {
  const b = trainBoard(GH);
  for (const k of [1, 2, 3, 4]) b.merge([`r${k}`]);
  trainJobs(b.db);
  claimTrain(b.db, "t1", 1);
  trainReport(b.db, "t1", success(1, { changelog: "r1 r2 r3 r4" }));
  for (const k of [5, 6, 7, 8]) b.merge([`r${k}`]);
  expect(trainJobs(b.db).map((j) => j.code)).toEqual(["t2"]);
  expect(claimTrain(b.db, "t2", 1).applied).toBe(true);
  releaseTagReport(b.db, "web", { tag: "v1.4.0", ok: false, run_url: RUN, why: "red" });
  expect(releaseTrain(b.db, "t1")?.state).toBe("waiting_for_person");
  retryTrain(b.db, "t1", null, "OWN");
  expect(trainJobs(b.db)).toEqual([]);
  expect(claimTrain(b.db, "t1", 2)).toEqual({ applied: false, state: "releasing" });
  // The newer train's Run reports: the older one is listed and claimed.
  trainReport(
    b.db,
    "t2",
    success(1, { version: "1.5.0", tag: "v1.5.0", changelog: "r5 r6 r7 r8" }),
  );
  const [job, ...more] = trainJobs(b.db);
  expect(more).toEqual([]);
  expect(job).toMatchObject({ code: "t1", attempt: 2 });
  expect(claimTrain(b.db, "t1", 2).applied).toBe(true);
});

test("c5: the older train is listed again once the newer train's claim expired", () => {
  const b = trainBoard(GH);
  for (const k of [1, 2, 3, 4]) b.merge([`r${k}`]);
  trainJobs(b.db);
  claimTrain(b.db, "t1", 1);
  trainReport(b.db, "t1", success(1, { changelog: "r1 r2 r3 r4" }));
  for (const k of [5, 6, 7, 8]) b.merge([`r${k}`]);
  trainJobs(b.db);
  claimTrain(b.db, "t2", 1);
  releaseTagReport(b.db, "web", { tag: "v1.4.0", ok: false, run_url: RUN, why: "red" });
  retryTrain(b.db, "t1", null, "OWN");
  expect(trainJobs(b.db)).toEqual([]);
  b.clock.t += 48 * HOUR;
  expect(trainJobs(b.db).map((j) => j.code)).toEqual(["t1"]);
  expect(releaseTrain(b.db, "t2")?.state).toBe("waiting_for_person");
});

test("c5: a stale claim of a newer train listed before the older one was retried does not apply", () => {
  const b = trainBoard(GH);
  for (const k of [1, 2, 3, 4]) b.merge([`r${k}`]);
  trainJobs(b.db);
  claimTrain(b.db, "t1", 1);
  trainReport(b.db, "t1", success(1, { changelog: "r1 r2 r3 r4" }));
  for (const k of [5, 6, 7, 8]) b.merge([`r${k}`]);
  expect(trainJobs(b.db).map((j) => j.code)).toEqual(["t2"]);
  // Before t2's claim arrives, t1 is reopened by its tag and retried.
  releaseTagReport(b.db, "web", { tag: "v1.4.0", ok: false, run_url: RUN, why: "red" });
  retryTrain(b.db, "t1", null, "OWN");
  expect(trainJobs(b.db).map((j) => j.code)).toEqual(["t1"]);
  const rev = releaseTrain(b.db, "t2")?.rev;
  expect(claimTrain(b.db, "t2", 1)).toEqual({ applied: false, state: "releasing" });
  expect(releaseTrain(b.db, "t2")).toMatchObject({ rev, started_at: null });
  expect(claimTrain(b.db, "t1", 2).applied).toBe(true);
  trainReport(b.db, "t1", success(2, { changelog: "r1 r2 r3 r4" }));
  expect(claimTrain(b.db, "t2", 1).applied).toBe(true);
});

test("c11: a legacy group releasing is claimed by its code, keeps its steps and blocks the trains of its repository", () => {
  const b = trainBoard(GH);
  const old = b.merge(["r0"]);
  b.legacy(old, "releasing");
  write(b.db, (c) =>
    c
      .query("UPDATE request_groups SET release_steps=?2, release_attempts=1 WHERE code=?1")
      .run(old, JSON.stringify([{ name: "version bump", detail: "1.3.0" }])),
  );
  for (const k of [1, 2, 3, 4]) b.merge([`r${k}`]);
  expect(trainJobs(b.db)).toEqual([]);
  expect(b.trains()).toBe(0);
  expect(() => startTrainNow(b.db, "OWN")).toThrow(/single group/);
  const [job] = releaseJobs(b.db);
  expect(job).toMatchObject({ kind: "group", code: old, attempt: 2 });
  expect(job?.steps).toEqual([{ name: "version bump", detail: "1.3.0" }]);
  expect(claimRelease(b.db, old, 2).applied).toBe(true);
  // A failure waits for a person: still blocking.
  releaseReport(b.db, old, { attempt: 2, ok: false, steps: [], why: "no" });
  expect(trainJobs(b.db)).toEqual([]);
  retryRelease(b.db, old, null, "OWN");
  claimRelease(b.db, old, 3);
  const steps = [
    { name: "Version bump", detail: "" },
    { name: "tag", detail: "v1.3.0" },
  ];
  expect(releaseReport(b.db, old, { attempt: 3, ok: true, steps, tag: "v1.3.0" }).state).toBe(
    "done",
  );
  expect(b.row(old)).toMatchObject({
    state: "done",
    for_train: 0,
    train_id: null,
    release_repo: "web",
  });
  expect(b.row(old)?.released_at).toBe(b.clock.t);
  // Its release is over: the due train starts, without the legacy group.
  const [t] = trainJobs(b.db);
  expect(t?.code).toBe("t1");
  expect(t?.groups.map((g) => g.code)).not.toContain(old);
});

test("c11: a legacy release whose repository cannot be told blocks every train", () => {
  const b = trainBoard([{ name: "web" }, { name: "api" }]);
  const old = b.merge(["r0"]);
  b.legacy(old, "waiting_for_person");
  for (const k of [1, 2, 3, 4]) b.merge([`r${k}`], { repo: "web" });
  expect(trainJobs(b.db)).toEqual([]);
  expect(b.trains()).toBe(0);
  // Another repository's legacy release does not block web.
  b.legacy(old, "waiting_for_person", { repo: "api" });
  expect(trainJobs(b.db).map((j) => j.repo)).toEqual(["web"]);
});

test("c11: a train whose repository cannot be told is held back by any open legacy release", () => {
  const b = trainBoard([{ name: "web" }, { name: "api" }]);
  const old = b.merge(["r0"], { repo: "api" });
  b.legacy(old, "releasing");
  for (const k of [1, 2, 3, 4]) b.merge([`r${k}`]);
  expect(trainJobs(b.db)).toEqual([]);
  b.legacy(old, "done");
  expect(trainJobs(b.db).map((j) => j.repo)).toEqual([null]);
});

test("c12: a legacy group that is done, with or without a tag, published or not, never blocks or joins a train", () => {
  const b = trainBoard(GH);
  const plain = b.merge(["r0"]);
  const tagged = b.merge(["r9"]);
  b.legacy(plain, "done");
  b.legacy(tagged, "done", { tag: "v1.3.0", repo: "web" });
  expect(awaitedReleaseTags(b.db)).toEqual([{ repo: "web", tag: "v1.3.0" }]);
  for (const k of [1, 2, 3, 4]) b.merge([`r${k}`]);
  const [job, ...more] = trainJobs(b.db);
  expect(more).toEqual([]);
  expect(job?.groups.map((g) => g.code)).not.toContain(plain);
  expect(job?.groups.map((g) => g.code)).not.toContain(tagged);
  expect(claimTrain(b.db, "t1", 1).applied).toBe(true);
  for (const g of [plain, tagged]) expect(b.row(g)).toMatchObject({ for_train: 0, train_id: null });
});

test("c13: a legacy tag failure after a train started: the train waits, and the legacy retry waits for the train's Run", () => {
  const b = trainBoard(GH);
  const old = b.merge(["r0"]);
  b.legacy(old, "done", { tag: "v1.3.0", repo: "web" });
  for (const k of [1, 2, 3, 4]) b.merge([`r${k}`]);
  expect(trainJobs(b.db).map((j) => j.code)).toEqual(["t1"]);
  expect(claimTrain(b.db, "t1", 1).applied).toBe(true);
  const bad = { tag: "v1.3.0", ok: false, run_url: RUN, why: "red" };
  expect(releaseTagReport(b.db, "web", bad)).toMatchObject({ applied: true, code: old });
  // The train is held: the legacy retry is refused and names it.
  expect(() => retryRelease(b.db, old, null, "OWN")).toThrow(/t1/);
  trainReport(b.db, "t1", { attempt: 1, ok: false, interrupted: true, steps: [] });
  // The legacy group waits for a person: the train is neither listed nor claimed.
  expect(trainJobs(b.db)).toEqual([]);
  expect(claimTrain(b.db, "t1", 2).applied).toBe(false);
  // The train's Run reported: the retry is accepted; the legacy release runs first.
  expect(retryRelease(b.db, old, null, "OWN").state).toBe("releasing");
  expect(trainJobs(b.db)).toEqual([]);
  expect(claimTrain(b.db, "t1", 2).applied).toBe(false);
  expect(releaseJobs(b.db).map((j) => j.code)).toEqual([old]);
  expect(claimRelease(b.db, old, 1).applied).toBe(true);
  releaseReport(b.db, old, { attempt: 1, ok: true, steps: [], tag: "v1.3.0" });
  expect(trainJobs(b.db).map((j) => j.code)).toEqual(["t1"]);
  expect(claimTrain(b.db, "t1", 2).applied).toBe(true);
});
