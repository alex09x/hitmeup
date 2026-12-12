/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// When a release train starts and what it takes: nothing before it is due;
// once due by hours, by group count or by an urgent group, exactly one train
// job; `startTrainNow` before the due time and its refusals; one repository
// per train; and the checks of a success (tag matches version, the CHANGELOG
// section names every member Request).

import { expect, test } from "bun:test";
import { setGroupUrgent } from "../src/project/request-groups-train.ts";
import { tagMatchesVersion } from "../src/project/request-groups-train-check.ts";
import { claimTrain, trainJobs } from "../src/project/request-groups-train-jobs.ts";
import { trainReport } from "../src/project/request-groups-train-report.ts";
import { startTrainNow } from "../src/project/request-groups-train-start.ts";
import { releaseTrain } from "../src/project/request-groups-train-view.ts";
import { HOUR, success, trainBoard } from "./release-train-support.ts";

test("c7: before it is due no job is listed and no train exists; once due by hours, one job", () => {
  const b = trainBoard();
  const g = [b.merge(["r1"]), b.merge(["r2"])];
  b.clock.t += 5 * HOUR;
  expect(trainJobs(b.db)).toEqual([]);
  expect(b.trains()).toBe(0);
  b.clock.t += HOUR;
  const jobs = trainJobs(b.db);
  expect(jobs.map((j) => [j.code, j.groups.map((x) => x.code)])).toEqual([["t1", g]]);
  expect(releaseTrain(b.db, "t1")?.reason).toBe("hours");
  expect(trainJobs(b.db)).toHaveLength(1);
  expect(b.trains()).toBe(1);
});

test("c7: once due by the group count, one job", () => {
  const b = trainBoard();
  for (const k of [1, 2, 3]) b.merge([`r${k}`]);
  expect(trainJobs(b.db)).toEqual([]);
  b.merge(["r4"]);
  const jobs = trainJobs(b.db);
  expect(jobs).toHaveLength(1);
  expect(jobs[0]?.groups).toHaveLength(4);
  expect(releaseTrain(b.db, "t1")).toMatchObject({ reason: "groups", due_at: b.clock.t });
});

test("c7: with the setting off no train starts", () => {
  const b = trainBoard([{ name: "web" }], false);
  for (const k of [1, 2, 3, 4]) b.merge([`r${k}`]);
  expect(b.row("g1")).toMatchObject({ state: "done", for_train: 0 });
  expect(trainJobs(b.db)).toEqual([]);
  expect(b.trains()).toBe(0);
});

test("c7: an urgent group makes the train due at once and takes the other waiting groups along", () => {
  const b = trainBoard();
  const old = b.merge(["r1"]);
  expect(trainJobs(b.db)).toEqual([]);
  const hot = b.merge(["r2"]);
  setGroupUrgent(b.db, hot, true, null, "OWN");
  const [job] = trainJobs(b.db);
  expect(job?.groups.map((g) => g.code).sort()).toEqual([old, hot].sort());
  expect(releaseTrain(b.db, "t1")?.reason).toBe("urgent");
});

test("c7: startTrainNow starts a train before the due time; refused when none waits or one is open", () => {
  const b = trainBoard();
  expect(() => startTrainNow(b.db, "OWN")).toThrow(/No merged group waits/);
  const g = b.merge(["r1"]);
  expect(() => startTrainNow(b.db, "NOBODY")).toThrow();
  const t = startTrainNow(b.db, "OWN");
  expect(t).toMatchObject({ code: "t1", state: "releasing", reason: "asked", repo: "web" });
  expect(t.groups.map((x) => x.code)).toEqual([g]);
  expect(trainJobs(b.db).map((j) => j.code)).toEqual(["t1"]);
  b.merge(["r2"]);
  expect(() => startTrainNow(b.db, "OWN")).toThrow(/t1 is open/);
  // Still open while it waits for a person.
  claimTrain(b.db, "t1", 1);
  trainReport(b.db, "t1", { attempt: 1, ok: false, steps: [], why: "no" });
  expect(() => startTrainNow(b.db, "OWN")).toThrow(/t1 is open/);
});

test("c10: one repository per train; the other repository's groups go in the next train", () => {
  const b = trainBoard([{ name: "web", github: "https://github.com/acme/web" }, { name: "api" }]);
  const w1 = b.merge(["r1"], { repo: "web" });
  const a1 = b.merge(["r2"], { repo: "api" });
  const w2 = b.merge(["r3"], { repo: "web" });
  const a2 = b.merge(["r4"], { repo: "api" });
  const [job, ...more] = trainJobs(b.db);
  expect(more).toEqual([]);
  expect(job).toMatchObject({ repo: "web", github: "https://github.com/acme/web" });
  expect(job?.groups.map((g) => g.code)).toEqual([w1, w2]);
  expect(releaseTrain(b.db, "t1")?.repo).toBe("web");
  const claim = claimTrain(b.db, "t1", 1);
  expect(claim.job).toMatchObject({ repo: "web", github: "https://github.com/acme/web" });
  trainReport(b.db, "t1", success(1, { changelog: "r1 and r3" }));
  for (const g of [w1, w2])
    expect(b.row(g)).toMatchObject({ release_repo: "web", release_tag: "v1.4.0" });
  for (const g of [a1, a2])
    expect(b.row(g)).toMatchObject({ train_id: null, release_tag: null, released_at: null });
  // The api groups wait; the next train (asked) takes them, with no GitHub link.
  const t2 = startTrainNow(b.db, "OWN");
  expect(t2).toMatchObject({ code: "t2", repo: "api" });
  expect(trainJobs(b.db)[0]).toMatchObject({ code: "t2", repo: "api", github: null });
  expect(t2.groups.map((g) => g.code)).toEqual([a1, a2]);
});

test("c10: an urgent group's repository goes first; groups whose repository cannot be told form their own train", () => {
  const b = trainBoard([{ name: "web" }, { name: "api" }]);
  const w = b.merge(["r1"], { repo: "web" });
  const lost = b.merge(["r2"]);
  const a = b.merge(["r3"], { repo: "api", urgent: true });
  expect(trainJobs(b.db)[0]?.groups.map((g) => g.code)).toEqual([a]);
  claimTrain(b.db, "t1", 1);
  trainReport(b.db, "t1", success(1, { changelog: "r3" }));
  expect(startTrainNow(b.db, "OWN").groups.map((g) => g.code)).toEqual([w]);
  claimTrain(b.db, "t2", 1);
  trainReport(b.db, "t2", success(1, { changelog: "r1", version: "1.5.0", tag: "v1.5.0" }));
  const t3 = startTrainNow(b.db, "OWN");
  expect(t3).toMatchObject({ repo: null });
  expect(t3.groups.map((g) => g.code)).toEqual([lost]);
  expect(trainJobs(b.db)[0]).toMatchObject({ code: "t3", repo: null, github: null });
});

test("c6: the tag must match the version", () => {
  for (const tag of ["1.4.0", "v1.4.0", "app-v1.4.0", "web/1.4.0", "@scope/pkg@1.4.0"])
    expect([tag, tagMatchesVersion(tag, "1.4.0")]).toEqual([tag, true]);
  for (const tag of ["v2.0.0-1.4.0", "2.0.0-1.4.0", "v2-1.4.0", "1.4.0-rc1"])
    expect([tag, tagMatchesVersion(tag, "1.4.0")]).toEqual([tag, false]);
});

/** A train t1 of groups (r1) and (r2 r3), claimed. */
function held() {
  const b = trainBoard();
  const codes = [b.merge(["r1"]), b.merge(["r2", "r3"])];
  startTrainNow(b.db, "OWN");
  claimTrain(b.db, "t1", 1);
  return { b, codes };
}

const LOG = "## 1.4.0\n- r1, r2 and r3";

for (const tag of ["1.4.0", "v1.4.0", "app-v1.4.0", "web/1.4.0", "@scope/pkg@1.4.0"]) {
  test(`c6: a success with tag ${tag} for version 1.4.0 is accepted`, () => {
    const { b } = held();
    expect(trainReport(b.db, "t1", success(1, { tag, changelog: LOG })).state).toBe("done");
    expect(releaseTrain(b.db, "t1")?.tag).toBe(tag);
  });
}

test("c6: a refused success changes nothing, keeps the train held, and the corrected report is accepted", () => {
  const { b, codes } = held();
  const before = releaseTrain(b.db, "t1");
  const rows = codes.map((g) => b.row(g));
  const refused = [
    ...["v2.0.0-1.4.0", "2.0.0-1.4.0", "v2-1.4.0", "1.4.0-rc1"].map((tag) =>
      success(1, { tag, changelog: LOG }),
    ),
    // r3 is missing; r10, xr2, r3-x and x-r3 are not r1, r2 and r3 as whole words.
    success(1, { changelog: "## 1.4.0\n- r1, r2" }),
    success(1, { changelog: "## 1.4.0\n- r10, xr2, r3" }),
    success(1, { changelog: "## 1.4.0\n- r1, r2, r3-x" }),
    success(1, { changelog: "## 1.4.0\n- r1, r2, x-r3" }),
    ...(["version", "changelog", "tag"] as const).map((k) => {
      const r = success(1, { changelog: LOG });
      delete r[k];
      return r;
    }),
  ];
  for (const r of refused) {
    expect(() => trainReport(b.db, "t1", r)).toThrow();
    expect(releaseTrain(b.db, "t1")).toEqual(before);
    expect(codes.map((g) => b.row(g))).toEqual(rows);
  }
  expect(before?.started_at).not.toBeNull();
  expect(() => trainReport(b.db, "t1", success(1, { tag: "v2-1.4.0", changelog: LOG }))).toThrow(
    /does not match the version/,
  );
  expect(() => trainReport(b.db, "t1", success(1, { changelog: "r1 r2" }))).toThrow(/r3/);
  expect(trainReport(b.db, "t1", success(1, { changelog: LOG }))).toEqual({
    applied: true,
    state: "done",
  });
});
