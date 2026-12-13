/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The Queue reports a landing through GitHub: a PR waits, it merged, it came
// back, the branch alone was pushed, the folder's base was left alone. A report
// sent again after a restart (a new key) changes nothing.

import { expect, test } from "bun:test";
import { get, thread } from "./board.ts";
import { accepted, intent, queueDevice, step, take } from "./queue.ts";
import { allowed, ready, runner } from "./runs.ts";
import { expectError } from "./support.ts";
import { type Json, ok, type Team, team } from "./team.ts";

const PR = "https://github.com/acme/web/pull/7";
const BRANCH = "https://github.com/acme/web/tree/hitmeup/site-1";

const waiting = (): Json => ({
  action: "github_waiting",
  pr_number: 7,
  pr_url: PR,
  branch: "hitmeup/site-1",
  branch_url: BRANCH,
});

const ticket1 = (t: Team) => get(t, t.alex, "/requests/site/tickets/1");

/** site#1 accepted, claimed by a Queue device, with its landing intent recorded. */
async function landing(): Promise<[Team, string, Json]> {
  const t = await team();
  const list = allowed(await ready(t));
  const [b] = await runner(t, "builder", 1);
  await accepted(t, 1, b, list);
  const lander = await queueDevice(t, "lander", 2);
  const q = (await ok(take(t, lander, "one"))).entry as Json;
  await ok(step(t, lander, q, "intent", intent("a", "b", 0)));
  return [t, lander, q];
}

const log = async (t: Team) => ((await ticket1(t)).log as Json[]).length;

test("an entry waits on GitHub with its PR number, link and branch", async () => {
  const [t, lander, q] = await landing();
  const v = await ok(step(t, lander, q, "wait", waiting()));
  expect([v.state, v.phase]).toEqual(["queue", "landing"]);
  const view = await ticket1(t);
  expect(view.state).toBe("queue");
  expect(view.github).toEqual({
    state: "waiting",
    pr_number: 7,
    pr_url: PR,
    branch: "hitmeup/site-1",
    branch_url: BRANCH,
    why: null,
    folder_note: null,
    landing: "direct",
  });
  const words = await thread(t, t.alex, view.thread_id);
  expect(words.some((l) => l.includes(PR))).toBe(true);
  // The PR the pass waits on now replaces the one shown (the first was merged into another branch).
  const pr8 = "https://github.com/acme/web/pull/8";
  await ok(step(t, lander, q, "other", { ...waiting(), pr_number: 8, pr_url: pr8 }));
  const later = (await ticket1(t)).github as Json;
  expect([later.state, later.pr_number, later.pr_url]).toEqual(["waiting", 8, pr8]);
});

test("a merged PR makes the Ticket Done", async () => {
  const [t, lander, q] = await landing();
  await ok(step(t, lander, q, "wait", waiting()));
  const v = await ok(
    step(t, lander, q, "merged", { action: "github_merged", base: "b".repeat(40) }),
  );
  expect(v.state).toBe("done");
  const view = await ticket1(t);
  expect(view.state).toBe("done");
  expect((view.github as Json).state).toBe("merged");
  expect((view.github as Json).pr_number).toBe(7);
});

for (const [reason, state] of [
  ["closed", "review"],
  ["checks", "ready"],
  ["required_checks", "review"],
  ["conflict", "ready"],
] as const) {
  test(`a PR that came back (${reason}) returns the Ticket with the reported reason`, async () => {
    const [t, lander, q] = await landing();
    await ok(step(t, lander, q, "wait", waiting()));
    const why = `GitHub said: ${reason} on pull request 7.`;
    const body = { action: "github_returned", reason, why };
    const v = await ok(step(t, lander, q, "back", body));
    expect(v.state).toBe(state);
    const view = await ticket1(t);
    expect(view.state).toBe(state);
    expect(view.note).toBe(why);
    expect((view.github as Json).state).toBe(reason.endsWith("checks") ? "red" : reason);
    expect((view.github as Json).why).toBe(why);
  });
}

test("a branch-only landing makes the Ticket Done with the branch link on it", async () => {
  const [t, lander, q] = await landing();
  const body = { action: "github_branch", branch: "hitmeup/site-1", branch_url: BRANCH };
  const v = await ok(step(t, lander, q, "branch", body));
  expect(v.state).toBe("done");
  const view = await ticket1(t);
  expect(view.state).toBe("done");
  expect(view.github).toMatchObject({ state: "branch", branch_url: BRANCH, pr_number: null });
});

test("a note that the folder's base was left alone is shown on the Ticket", async () => {
  const [t, lander, q] = await landing();
  await ok(
    step(t, lander, q, "observed", {
      action: "observed",
      base: "b".repeat(40),
      contains_head: true,
    }),
  );
  const note = "The working folder has uncommitted changes, so its main branch was not moved.";
  await ok(step(t, lander, q, "note", { action: "folder_note", note }));
  const view = await ticket1(t);
  expect(view.state).toBe("done");
  expect((view.github as Json).folder_note).toBe(note);
  const words = await thread(t, t.alex, view.thread_id);
  expect(words.some((l) => l.includes("uncommitted changes"))).toBe(true);
});

test("the same report again after a restart changes nothing", async () => {
  const [t, lander, q] = await landing();
  const merged = { action: "github_merged", base: "b".repeat(40) };
  const reports: Json[] = [
    waiting(),
    { action: "github_returned", reason: "checks", why: "Check build failed." },
  ];
  // Waiting, repeated under new keys.
  await ok(step(t, lander, q, "w1", reports[0] as Json));
  const afterWait = [await log(t), (await ticket1(t)).rev];
  await ok(step(t, lander, q, "w2", reports[0] as Json));
  expect([await log(t), (await ticket1(t)).rev]).toEqual(afterWait);
  // Merged, repeated, and the folder note repeated.
  await ok(step(t, lander, q, "m1", merged));
  const note = { action: "folder_note", note: "Uncommitted changes: base left alone." };
  await ok(step(t, lander, q, "n1", note));
  const settled = [await log(t), (await ticket1(t)).rev];
  const lines = (await thread(t, t.alex, (await ticket1(t)).thread_id)).length;
  const again = await ok(step(t, lander, q, "m2", merged));
  expect(again.state).toBe("done");
  await ok(step(t, lander, q, "n2", note));
  expect([await log(t), (await ticket1(t)).rev]).toEqual(settled);
  expect((await thread(t, t.alex, (await ticket1(t)).thread_id)).length).toBe(lines);
});

test("a returned PR reported again does not return the Ticket twice", async () => {
  const [t, lander, q] = await landing();
  const body = { action: "github_returned", reason: "closed", why: "Closed by a person." };
  await ok(step(t, lander, q, "r1", body));
  const first = [await log(t), (await ticket1(t)).rev, (await ticket1(t)).fix_round];
  await ok(step(t, lander, q, "r2", body));
  expect([await log(t), (await ticket1(t)).rev, (await ticket1(t)).fix_round]).toEqual(first);
});
