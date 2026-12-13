/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Batch landing on GitHub (no Rust counterpart): one PR and one wait for a
// green batch, one fast-forward push; bisect over prefixes for a red one;
// a chain cut when members stop holding; and the replay after a restart,
// which reads the base first and comes to the same result.

import { afterAll, beforeEach, expect, setDefaultTimeout, spyOn, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Failure } from "../src/failure.ts";
import { landBatch } from "../src/queue-batch-green.ts";
import type { BatchItem } from "../src/queue-batch-types.ts";
import { Git } from "../src/runner-git.ts";
import { git } from "./fake-github.ts";
import { actions, BRANCH, batchIo, item, type Stand, stand } from "./queue-batch-support.ts";

setDefaultTimeout(60_000);

/** Every push of the base (`main`), as the spec pushed. */
const realPush = Git.prototype.pushWithLease;
let basePushes: string[] = [];
const spy = spyOn(Git.prototype, "pushWithLease").mockImplementation(function (
  this: Git,
  ...a: Parameters<Git["pushWithLease"]>
) {
  if (a[3].endsWith(":refs/heads/main")) basePushes.push(a[3]);
  return realPush.apply(this, a);
});
beforeEach(() => {
  basePushes = [];
});
afterAll(() => spy.mockRestore());

/** The head of item `i` (0-based). */
const hd = (s: Stand, i: number): string => (s.items[i] as BatchItem).head;
const ids = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => from + i);
const all = (act: string, which: number[]) => which.map((i) => `${100 + i}:${act}`);
const waiting = (r: ReturnType<typeof batchIo>) =>
  r.reports.filter(([, b]) => b.action === "github_waiting").map(([id]) => id);
const pullAsks = (s: Stand, from = 0) => s.fake.log.slice(from).filter((l) => l.includes("/pulls"));
const checkAsks = (s: Stand, from = 0) =>
  s.fake.log.slice(from).filter((l) => l.includes("/check-runs"));
/** Whether every commit whose checks were asked about was the batch branch's tip right then. */
const onBranch = (s: Stand) => s.probes().every(([sha, tip]) => sha === tip);
/** Whether the store holds the commit `sha`. */
const inStore = (s: Stand, sha: string) =>
  Bun.spawnSync(["git", "cat-file", "-e", `${sha}^{commit}`], { cwd: s.folder }).exitCode === 0;

/** A workflow run of `head` whose `lint` job failed on a test; the one rerun of it can be scripted. */
function failedRun(s: Stand, head: string) {
  return s.fake.actions.addRun({
    sha: head,
    ref: BRANCH,
    event: "pull_request",
    conclusion: "failure",
    jobs: [
      { id: 7001, name: "build", status: "completed", conclusion: "success", log: "ok\n" },
      {
        id: 7002,
        name: "lint",
        status: "completed",
        conclusion: "failure",
        log: "bun test v1\n(fail) parses an empty input [2.10ms]\n",
      },
    ],
  });
}

test("four green items: one PR, one wait, one base push, four github_merged, four linear commits", async () => {
  const s = stand();
  const r = batchIo(s);
  const out = await landBatch(r.io, s.items);
  expect(actions(out)).toEqual(all("github_merged", ids(1, 4)));
  for (const st of out.steps) expect(st.step.base).toBe(hd(s, 3));
  expect(s.fake.pulls).toHaveLength(1);
  expect(s.fake.pulls[0]?.title).toContain("t#1 and 3 more");
  expect(s.checked()).toEqual([hd(s, 3)]);
  expect(basePushes).toEqual([`${hd(s, 3)}:refs/heads/main`]);
  expect(s.main()).toBe(hd(s, 3));
  expect(git(s.fake.remote, "rev-list", "--count", `${s.base}..main`)).toBe("4");
  expect(git(s.fake.remote, "rev-list", "--merges", `${s.base}..main`)).toBe("");
  expect(waiting(r)).toEqual([101, 102, 103, 104]);
  expect(s.branchThere()).toBe(false);
  s.fake.stop();
});

test("item 3 breaks the checks: it returns naming them, 1-2 land by one push, 4 goes back, at most 3 waits", async () => {
  const s = stand();
  s.checks(3);
  const r = batchIo(s);
  const out = await landBatch(r.io, s.items);
  expect(actions(out)).toEqual([
    ...all("github_merged", [1, 2]),
    "103:github_returned",
    "104:observed",
  ]);
  const back = out.steps[2]?.step ?? {};
  expect(back.reason).toBe("required_checks");
  expect(String(back.why)).toContain("lint");
  expect(String(back.why)).toContain(hd(s, 2).slice(0, 12));
  expect(out.steps[3]?.step.contains_head).toBe(false);
  expect(s.checked().length).toBeLessThanOrEqual(3);
  expect(s.checked()).toEqual([hd(s, 3), hd(s, 1), hd(s, 2)]);
  expect(onBranch(s)).toBe(true);
  expect(basePushes).toEqual([`${hd(s, 1)}:refs/heads/main`]);
  expect(s.main()).toBe(hd(s, 1));
  expect(s.fake.pulls).toHaveLength(1);
  expect(s.branchThere()).toBe(false);
  s.fake.stop();
});

test("the first item breaks the checks: it returns and nothing is merged or pushed", async () => {
  const s = stand();
  s.checks(1);
  const out = await landBatch(batchIo(s).io, s.items);
  expect(actions(out)).toEqual(["101:github_returned", ...all("observed", [2, 3, 4])]);
  expect(basePushes).toEqual([]);
  expect(s.main()).toBe(s.base);
  expect(s.branchThere()).toBe(false);
  s.fake.stop();
});

test("a red that passes on the one rerun lands the batch and reports the flaky test once", async () => {
  const s = stand();
  const h4 = hd(s, 3);
  s.checks(4);
  const run = failedRun(s, h4);
  s.fake.actions.onRerun = () =>
    s.fake.setRuns(h4, [
      { name: "build", status: "completed", conclusion: "success" },
      { name: "lint", status: "completed", conclusion: "success" },
    ]);
  const r = batchIo(s);
  const out = await landBatch(r.io, s.items);
  expect(actions(out)).toEqual(all("github_merged", ids(1, 4)));
  expect(s.fake.actions.reruns).toEqual([run.id]);
  expect(r.flaky).toHaveLength(1);
  expect(r.flaky[0]?.tests).toEqual([{ name: "parses an empty input", check: "lint" }]);
  expect(basePushes).toHaveLength(1);
  s.fake.stop();
});

test("a base that moved with nothing landed: every item goes back, no PR and no push", async () => {
  const s = stand();
  s.setMain(s.commit(s.base, "other.txt"));
  const moved = s.main();
  const out = await landBatch(batchIo(s).io, s.items);
  expect(actions(out)).toEqual(all("observed", ids(1, 4)));
  for (const st of out.steps)
    expect(st.step).toEqual({ action: "observed", base: moved, contains_head: false });
  expect(pullAsks(s)).toEqual([]);
  expect(basePushes).toEqual([]);
  expect(s.main()).toBe(moved);
  expect(s.branchThere()).toBe(false);
  s.fake.stop();
});

test("a broken link (item 3 not built on item 2) pushes only the head of item 2", async () => {
  const s = stand();
  const h3 = s.commit(s.base, "t3b.txt");
  const h4 = s.commit(h3, "t4b.txt");
  s.items[2] = item(s.folder, s.fake.remote, 3, s.base, h3);
  s.items[3] = item(s.folder, s.fake.remote, 4, h3, h4);
  s.checks();
  const out = await landBatch(batchIo(s).io, s.items);
  expect(actions(out)).toEqual([...all("github_merged", [1, 2]), ...all("observed", [3, 4])]);
  expect(s.checked()).toEqual([hd(s, 1)]);
  expect(basePushes).toEqual([`${hd(s, 1)}:refs/heads/main`]);
  expect(s.main()).toBe(hd(s, 1));
  expect(s.branchThere()).toBe(false);
  s.fake.stop();
});

test("renew keeps 2 of 4 during the wait: the head of item 2 is published, awaited and pushed, never item 4", async () => {
  const s = stand();
  const r = batchIo(s, { kept: (n) => (n === 1 ? 4 : 2) });
  const out = await landBatch(r.io, s.items);
  expect(actions(out)).toEqual([...all("github_merged", [1, 2]), ...all("observed", [3, 4])]);
  expect(waiting(r)).toEqual([101, 102, 103, 104, 101, 102]);
  // The checks awaited after the cut are those of item 2, with the batch branch republished to it.
  expect(s.checked()).toEqual([hd(s, 1)]);
  expect(s.probes().length).toBeGreaterThan(0);
  expect(s.probes().every(([sha, tip]) => sha === hd(s, 1) && tip === hd(s, 1))).toBe(true);
  expect(basePushes).toEqual([`${hd(s, 1)}:refs/heads/main`]);
  expect(s.main()).toBe(hd(s, 1));
  const p = Bun.spawnSync(["git", "merge-base", "--is-ancestor", hd(s, 3), "main"], {
    cwd: s.fake.remote,
  });
  expect(p.exitCode).toBe(1);
  s.fake.stop();
});

test("a resumed batch counts kept from its first item: base at item 2, kept 2 pushes nothing, kept 3 only item 3", async () => {
  for (const kept of [2, 3]) {
    const s = stand();
    s.setMain(hd(s, 1));
    basePushes = [];
    const out = await landBatch(batchIo(s, { kept: () => kept }).io, s.items);
    expect(actions(out)).toEqual([
      ...all("github_merged", ids(1, kept)),
      ...all("observed", ids(kept + 1, 4)),
    ]);
    expect(basePushes).toEqual(kept === 2 ? [] : [`${hd(s, 2)}:refs/heads/main`]);
    expect(s.checked()).toEqual(kept === 2 ? [] : [hd(s, 2)]);
    expect(onBranch(s)).toBe(true);
    if (kept === 2) expect(pullAsks(s)).toEqual([]);
    expect(s.main()).toBe(hd(s, kept - 1));
    expect(s.branchThere()).toBe(false);
    s.fake.stop();
  }
});

test("renew keeps 0: nothing is pushed", async () => {
  for (const kept of [() => 0, (n: number) => (n === 1 ? 4 : 0)]) {
    const s = stand();
    const out = await landBatch(batchIo(s, { kept }).io, s.items);
    expect(actions(out)).toEqual(all("observed", ids(1, 4)));
    expect(basePushes).toEqual([]);
    expect(s.main()).toBe(s.base);
    expect(s.branchThere()).toBe(false);
    s.fake.stop();
  }
});

test("restart after the push, no step sent: all four merged, no PR, no push, no wait", async () => {
  const s = stand();
  const crash = batchIo(s, { vars: { HMU_QUEUE_ENDS_AFTER_BATCH_PUSH: "1" } });
  const e = await landBatch(crash.io, s.items).catch((x: Failure) => x);
  expect((e as Failure).errorCode).toBe("client.test");
  expect(s.main()).toBe(hd(s, 3));
  basePushes = [];
  const mark = s.fake.log.length;
  const out = await landBatch(batchIo(s).io, s.items);
  expect(actions(out)).toEqual(all("github_merged", ids(1, 4)));
  for (const st of out.steps) expect(st.step.base).toBe(hd(s, 3));
  expect(pullAsks(s, mark)).toEqual([]);
  expect(checkAsks(s, mark)).toEqual([]);
  expect(basePushes).toEqual([]);
  expect(s.branchThere()).toBe(false);
  s.fake.stop();

  // The base set directly to the head of item 4: the same, and no PR at all.
  const d = stand();
  d.setMain(hd(d, 3));
  const r = batchIo(d);
  const again = await landBatch(r.io, d.items);
  expect(actions(again)).toEqual(all("github_merged", ids(1, 4)));
  expect(d.fake.pulls).toEqual([]);
  expect(pullAsks(d)).toEqual([]);
  expect(checkAsks(d)).toEqual([]);
  expect(r.reports).toEqual([]);
  expect(basePushes).toEqual([]);
  d.fake.stop();
});

test("partial settlements: what is on the base is merged, the rest lands from the new base by one push", async () => {
  for (const landed of [1, 2, 3]) {
    const s = stand();
    s.setMain(hd(s, landed - 1));
    basePushes = [];
    const r = batchIo(s);
    const out = await landBatch(r.io, s.items);
    expect(actions(out)).toEqual(all("github_merged", ids(1, 4)));
    expect(out.steps[0]?.step.base).toBe(hd(s, landed - 1));
    expect(out.steps[3]?.step.base).toBe(hd(s, 3));
    expect(basePushes).toEqual([`${hd(s, 3)}:refs/heads/main`]);
    expect(waiting(r)).toEqual(ids(landed + 1, 4).map((i) => 100 + i));
    expect(s.checked()).toEqual([hd(s, 3)]);
    expect(git(s.fake.remote, "rev-list", "--count", `${s.base}..main`)).toBe("4");
    s.fake.stop();
  }
});

test("items 1-2 on the base and another commit after them: 1-2 merged, 3-4 back, no push", async () => {
  const s = stand();
  s.setMain(s.commit(hd(s, 1), "other.txt"));
  const moved = s.main();
  basePushes = [];
  const out = await landBatch(batchIo(s).io, s.items);
  expect(actions(out)).toEqual([...all("github_merged", [1, 2]), ...all("observed", [3, 4])]);
  expect(out.steps[2]?.step).toEqual({ action: "observed", base: moved, contains_head: false });
  expect(basePushes).toEqual([]);
  expect(pullAsks(s)).toEqual([]);
  expect(s.main()).toBe(moved);
  s.fake.stop();
});

test("restart after a bisect prefix push: the prefix merges, the red item returns again with no second rerun", async () => {
  const s = stand();
  s.checks(3);
  const runs = [failedRun(s, hd(s, 3)), failedRun(s, hd(s, 2))];
  const crash = batchIo(s, { vars: { HMU_QUEUE_ENDS_AFTER_BATCH_PUSH: "1" } });
  const e = await landBatch(crash.io, s.items).catch((x: Failure) => x);
  expect((e as Failure).errorCode).toBe("client.test");
  expect(s.main()).toBe(hd(s, 1));
  expect([...s.fake.actions.reruns].sort()).toEqual(runs.map((x) => x.id).sort());
  expect(s.branchThere()).toBe(true);
  basePushes = [];
  const out = await landBatch(batchIo(s).io, s.items);
  expect(actions(out)).toEqual([
    ...all("github_merged", [1, 2]),
    "103:github_returned",
    "104:observed",
  ]);
  expect(String(out.steps[2]?.step.why)).toContain("lint");
  expect(s.fake.actions.reruns).toHaveLength(2);
  expect(basePushes).toEqual([]);
  expect(s.main()).toBe(hd(s, 1));
  expect(s.branchThere()).toBe(false);
  s.fake.stop();
});

test("restart after a bisect push (last probe green), and again after its cleanup: one PR, item 4 returns, no second rerun", async () => {
  const s = stand();
  s.checks(4);
  const run = failedRun(s, hd(s, 3));
  const crash = batchIo(s, { vars: { HMU_QUEUE_ENDS_AFTER_BATCH_PUSH: "1" } });
  const e = await landBatch(crash.io, s.items).catch((x: Failure) => x);
  expect((e as Failure).errorCode).toBe("client.test");
  expect(s.main()).toBe(hd(s, 2));
  // The branch went back to the red head before the push: the push does not merge the PR.
  expect(git(s.fake.remote, "rev-parse", BRANCH)).toBe(hd(s, 3));
  expect(s.fake.actions.reruns).toEqual([run.id]);
  basePushes = [];
  const mark = s.fake.log.length;
  const out = await landBatch(batchIo(s).io, s.items);
  expect(actions(out)).toEqual([...all("github_merged", [1, 2, 3]), "104:github_returned"]);
  expect(String(out.steps[3]?.step.why)).toContain("lint");
  expect(s.fake.pulls).toHaveLength(1);
  expect(s.fake.pulls[0]?.mergedSha).toBeUndefined();
  const asked = checkAsks(s, mark).map((l) => /\/commits\/([0-9a-f]+)\//.exec(l)?.[1]);
  expect([...new Set(asked)]).toEqual([hd(s, 3)]);
  expect(s.fake.actions.reruns).toEqual([run.id]);
  expect(basePushes).toEqual([]);
  expect(s.branchThere()).toBe(false);
  // Again after the branch went (which closed the PR), no step sent: the PR reopens, never a second.
  expect(s.fake.pulls[0]?.closed).toBe(true);
  const at3 = s.fake.log.length;
  // GitHub answers 503 to the first two reopens: they are asked again before the checks are awaited.
  s.fake.reopenUnavailable = 2;
  const r3 = batchIo(s);
  expect((await landBatch(r3.io, s.items)).steps).toEqual(out.steps);
  expect(s.fake.reopenUnavailable).toBe(0);
  expect(s.fake.pulls).toHaveLength(1);
  expect(s.fake.log.slice(at3)).toContain("-- pull 1 open");
  expect(r3.reports.map(([id, b]) => [id, b.pr_number])).toEqual([[104, 1]]);
  expect(s.fake.actions.reruns).toEqual([run.id]);
  expect([basePushes, s.main(), s.branchThere(), s.fake.pulls[0]?.closed]).toEqual([
    [],
    hd(s, 2),
    false,
    true,
  ]);
  s.fake.stop();
});

test("a refused base push: refused for the first item, unknown for the rest, the branch goes", async () => {
  const s = stand();
  const reject = 'while read o n r; do [ "$r" = refs/heads/main ] && exit 1; done\nexit 0\n';
  writeFileSync(join(s.fake.remote, "hooks", "pre-receive"), `#!/bin/sh\n${reject}`, {
    mode: 0o755,
  });
  const out = await landBatch(batchIo(s).io, s.items);
  expect(actions(out)).toEqual(["101:refused", ...all("unknown", [2, 3, 4])]);
  expect(out.steps[0]?.step.base).toBe(s.base);
  const why = out.steps[0]?.step.why;
  for (const st of out.steps.slice(1)) expect(st.step.why).toBe(why);
  expect(basePushes).toEqual([`${hd(s, 3)}:refs/heads/main`]);
  expect(s.main()).toBe(s.base);
  expect(s.branchThere()).toBe(false);
  s.fake.stop();
});

test("a staged commit missing from the store goes back with the items after it; one on the base merges without its ref", async () => {
  const s = stand();
  s.setMain(hd(s, 0));
  // The commits of items 3 and 4 (and the ref of item 1) are gone from the store.
  for (const i of [0, 2, 3]) git(s.folder, "update-ref", "-d", (s.items[i] as BatchItem).ref);
  git(s.folder, "checkout", "-q", "--detach", s.base);
  git(s.folder, "reflog", "expire", "--expire=now", "--all");
  git(s.folder, "gc", "-q", "--prune=now");
  expect([0, 1, 2, 3].map((i) => inStore(s, hd(s, i)))).toEqual([true, true, false, false]);
  const out = await landBatch(batchIo(s).io, s.items);
  expect(actions(out)).toEqual([...all("github_merged", [1, 2]), ...all("observed", [3, 4])]);
  expect(out.steps[2]?.step).toEqual({ action: "observed", base: hd(s, 0), contains_head: false });
  expect(basePushes).toEqual([`${hd(s, 1)}:refs/heads/main`]);
  expect(s.main()).toBe(hd(s, 1));
  s.fake.stop();
});
