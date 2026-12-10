/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The grouper's routes: the job a machine reads (issues, size limit, the
// grouper's run time limit), a valid decision that makes groups with their
// reasons, an invalid one that is refused and makes none, and the fallback
// that makes every Request a group of its own.

import { expect, test } from "bun:test";
import { get, send } from "./board.ts";
import { machineOf, sessionOf } from "./catalog.ts";
import { ready } from "./runs.ts";
import { expectError } from "./support.ts";
import { call, type Json, ok, team } from "./team.ts";

const BATCH = "/v1/worker/projects/shop/repos/web/issues/batch";
const JOBS = "/v1/worker/group-jobs";
const groupsOf = (b: string) => `/v1/worker/projects/shop/batches/${b}/groups`;

const issue = (n: number): Json => ({
  number: n,
  title: `Issue ${n}`,
  text: `Text of issue ${n}.`,
  url: `https://github.com/acme/shop/issues/${n}`,
  author: "Acme",
});

async function stand(max = 5) {
  const t = await team();
  await ready(t);
  await ok(
    send(t, "PUT", t.alex, "/repos/web/link", {
      github: "https://github.com/Acme/Shop",
      issues_intake: true,
      issues_auto: true,
    }),
  );
  const set = (key: string, value: unknown) =>
    ok(call(t.srv, "PUT", `/v1/projects/shop/settings/${key}`, t.alex, { value }));
  await set("grouping", true);
  await set("group_max_issues", max);
  await set("run_limit_grouper_s", 90);
  const machine = await sessionOf(t.srv, await machineOf(t.srv, t.alex, 71));
  const handed = await ok(call(t.srv, "POST", BATCH, machine, { issues: [1, 2, 3, 4].map(issue) }));
  const batch = handed.batch as string;
  const jobs = async () => (await ok(call(t.srv, "GET", JOBS, machine))).items as Json[];
  const decide = (groups: unknown) => call(t.srv, "POST", groupsOf(batch), machine, { groups });
  const groups = async () => (await get(t, t.alex, "/request-groups")).items as Json[];
  const codes = ((await jobs())[0]?.issues as Json[]).map((i) => i.code as string);
  return { t, machine, batch, jobs, decide, groups, codes };
}

test("the job lists the batch with each issue's title and text, the size limit and the grouper's time limit", async () => {
  const s = await stand(3);
  const [job, ...rest] = await s.jobs();
  expect(rest).toEqual([]);
  expect(job).toMatchObject({
    project: "shop",
    batch: s.batch,
    max_issues: 3,
    run_limit_s: 90,
  });
  expect((job?.issues as Json[]).map((i) => [i.number, i.title, i.text])).toEqual([
    [1, "Issue 1", "Text of issue 1."],
    [2, "Issue 2", "Text of issue 2."],
    [3, "Issue 3", "Text of issue 3."],
    [4, "Issue 4", "Text of issue 4."],
  ]);
});

test("a valid decision makes the groups with their reasons; the batch no longer waits", async () => {
  const s = await stand();
  const [a, b, c, d] = s.codes as [string, string, string, string];
  const r = await s.decide([
    { requests: [a, c], reason: "Both are about the login page." },
    { requests: [b], reason: "Alone: billing." },
    { requests: [d], reason: "Alone: docs typo." },
  ]);
  expect(r.status).toBe(201);
  const made = (await s.groups()).map((g) => [
    g.reason,
    (g.requests as Json[]).map((x) => x.code),
    g.batch_id,
  ]);
  expect(made).toEqual([
    ["Both are about the login page.", [a, c], s.batch],
    ["Alone: billing.", [b], s.batch],
    ["Alone: docs typo.", [d], s.batch],
  ]);
  expect(await s.jobs()).toEqual([]);
});

test("an answer that leaves out, repeats, invents or oversizes is refused and makes no group", async () => {
  const s = await stand(2);
  const [a, b, c, d] = s.codes as [string, string, string, string];
  const refused = async (groups: unknown, text: string) => {
    const r = await s.decide(groups);
    await expectError(r, 422, "work.move_refused");
    expect(JSON.stringify(await s.groups())).toBe("[]");
    expect(await s.jobs()).toHaveLength(1);
    return text;
  };
  // Leaves out d.
  await refused(
    [
      { requests: [a, b], reason: "x" },
      { requests: [c], reason: "y" },
    ],
    "left out",
  );
  // Names b twice.
  await refused(
    [
      { requests: [a, b], reason: "x" },
      { requests: [b, c], reason: "y" },
      { requests: [d], reason: "z" },
    ],
    "twice",
  );
  // A code that is no Request of the batch.
  await refused(
    [
      { requests: [a, b], reason: "x" },
      { requests: [c, "r999"], reason: "y" },
      { requests: [d], reason: "z" },
    ],
    "unknown",
  );
  // Three in one group, over the limit of two.
  await refused(
    [
      { requests: [a, b, c], reason: "x" },
      { requests: [d], reason: "y" },
    ],
    "too large",
  );
  // The body itself must be a decision.
  await expectError(await s.decide([]), 400, "request.invalid");
  // And a correct answer after the refusals goes through.
  expect(
    (
      await s.decide([
        { requests: [a, b], reason: "x" },
        { requests: [c, d], reason: "y" },
      ])
    ).status,
  ).toBe(201);
  expect(await s.groups()).toHaveLength(2);
});

test("the fallback makes each Request a group of its own, the reason saying grouping failed", async () => {
  const s = await stand();
  const r = await call(s.t.srv, "POST", `${groupsOf(s.batch)}/fallback`, s.machine, {
    why: "the agent answered no JSON",
  });
  expect(r.status).toBe(201);
  const all = await s.groups();
  expect(all).toHaveLength(4);
  for (const g of all) {
    expect((g.requests as Json[]).length).toBe(1);
    expect(String(g.reason)).toContain("Grouping failed");
    expect(String(g.reason)).toContain("the agent answered no JSON");
  }
  expect(await s.jobs()).toEqual([]);
  // Nothing waits any more: a second fallback or decision is refused.
  await expectError(
    await call(s.t.srv, "POST", `${groupsOf(s.batch)}/fallback`, s.machine, { why: "again" }),
    422,
    "work.move_refused",
  );
});

test("only a machine of a project's admin reads jobs and decides", async () => {
  const s = await stand();
  const bob = await sessionOf(s.t.srv, await machineOf(s.t.srv, s.t.bob, 72));
  expect(((await ok(call(s.t.srv, "GET", JOBS, bob))).items as Json[]).length).toBe(0);
  const denied = await call(s.t.srv, "POST", groupsOf(s.batch), bob, {
    groups: [{ requests: s.codes, reason: "x" }],
  });
  expect(denied.status).toBe(404);
});
