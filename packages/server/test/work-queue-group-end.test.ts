/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The end of a group over HTTP: the Queue device reads what the group needs,
// the machine's reviewer gives a verdict on the whole diff, the PR opens only
// after a pass, the merge only after a green CI, the issues close after the
// merge, and a review finding or a red check goes back as a fix to the Ticket
// it concerns. Reports repeated after a restart change nothing.

import { expect, test } from "bun:test";
import { write } from "@hitmeup/store/src/conn.ts";
import { getProjectDb } from "../src/projects.ts";
import { get, post } from "./board.ts";
import { machineOf, sessionOf } from "./catalog.ts";
import { queueDevice } from "./queue.ts";
import { ready, runner } from "./runs.ts";
import { call, type Json, ok, team } from "./team.ts";

const H1 = "a".repeat(40);
const H2 = "b".repeat(40);
const FILES = [{ ticket: "site#1", files: ["index.html"] }];

async function stand(bare = false) {
  const t = await team();
  await ready(t);
  if (bare) {
    // The Ticket's profile has no checks: a project whose Tickets are actions by its rules.
    const path = "/v1/projects/shop/profiles/bare";
    await ok(call(t.srv, "PUT", path, t.alex, { repo: "web", checks: [] }));
    const pdb = getProjectDb(t.srv.state.projects, t.pid);
    write(pdb, (c) => c.run("UPDATE work_tickets SET profile='bare'"));
  }
  const lander = await queueDevice(t, "lander", 3);
  const machine = await sessionOf(t.srv, await machineOf(t.srv, t.alex, 71));
  await ok(
    call(t.srv, "POST", "/v1/projects/shop/request-groups", t.alex, {
      groups: [{ requests: ["site"], reason: "One page." }],
    }),
  );
  await ok(post(t, lander, "/queue/branches", { repo: "web" }));
  await ok(post(t, lander, "/queue/branches/g1/made", { repo: "web" }));
  const db = getProjectDb(t.srv.state.projects, t.pid);
  write(db, (c) => {
    c.run("UPDATE work_requests SET issue_number=41 WHERE code='site'");
    c.run("UPDATE work_tickets SET state='done'");
    c.run("UPDATE work_requests SET state='done'");
  });
  const jobs = async (): Promise<Json[]> =>
    (await ok(post(t, lander, "/queue/groups", { repo: "web" }))).jobs as Json[];
  const send = async (report: Json): Promise<Json> =>
    ok(post(t, lander, "/queue/groups/g1/report", { repo: "web", report }));
  const verdict = (body: Json) =>
    ok(call(t.srv, "POST", "/v1/worker/projects/shop/groups/g1/review", machine, body));
  const state = async () => (await get(t, t.alex, "/request-groups/g1")).state;
  return { t, lander, machine, db, jobs, send, verdict, state };
}

type Stand = Awaited<ReturnType<typeof stand>>;

const diff = (s: Stand, head = H1) =>
  s.send({ kind: "diff", head, diff: "diff\n", tickets: FILES });
const ticketState = (s: Stand) =>
  write(s.db, (c) => c.query("SELECT state, purpose FROM work_tickets").get()) as Json;

test("the pass path: review of the whole diff, the PR after it, the CI, one merge, the issues closed", async () => {
  const s = await stand();
  const [first] = await s.jobs();
  expect(first).toMatchObject({ code: "g1", action: "diff", branch: "hmu/group/g1" });
  expect(await s.state()).toBe("group_review");
  await diff(s);
  // The Queue has nothing to do until the reviewer answers; the reviewer's job holds the whole diff.
  expect(await s.jobs()).toEqual([]);
  const wanted = (await ok(call(s.t.srv, "GET", "/v1/worker/group-review-jobs", s.machine)))
    .items as Json[];
  expect(wanted).toHaveLength(1);
  expect(wanted[0]).toMatchObject({ code: "g1", head: H1, diff: "diff\n", project: "shop" });
  expect(typeof wanted[0]?.run_limit_s).toBe("number");
  expect((await s.verdict({ head: H1, pass: true, findings: [] })).applied).toBe(true);
  expect((await s.jobs())[0]).toMatchObject({ action: "pr", head: H1 });
  await s.send({ kind: "pr", head: H1, number: 5, url: "https://github.com/Acme/Shop/pull/5" });
  expect((await s.jobs())[0]).toMatchObject({ action: "ci", pr_number: 5 });
  await s.send({ kind: "ci_green", head: H1 });
  expect((await s.jobs())[0]).toMatchObject({ action: "merge", pr_number: 5 });
  await s.send({ kind: "merged", sha: H2 });
  // Restart safety: the merge reported again is nothing new, and the issue is still to close.
  expect((await s.send({ kind: "merged", sha: H2 })).applied).toBe(false);
  expect((await s.jobs())[0]).toMatchObject({ action: "close_issues", issues: [41] });
  expect((await s.send({ kind: "issue_closed", number: 41 })).state).toBe("done");
  expect(await s.jobs()).toEqual([]);
  expect((await s.send({ kind: "issue_closed", number: 41 })).applied).toBe(true);
  expect(await s.state()).toBe("done");
});

test("no PR before a pass, and no merge before a green CI", async () => {
  const s = await stand();
  await s.jobs();
  await diff(s);
  const refused = await post(s.t, s.lander, "/queue/groups/g1/report", {
    repo: "web",
    report: { kind: "pr", head: H1, number: 5, url: "u" },
  });
  expect(refused.status).toBe(422);
  await s.verdict({ head: H1, pass: true, findings: [] });
  await s.send({ kind: "pr", head: H1, number: 5, url: "u" });
  const early = await post(s.t, s.lander, "/queue/groups/g1/report", {
    repo: "web",
    report: { kind: "merged", sha: H2 },
  });
  expect(early.status).toBe(422);
  expect(await s.state()).toBe("full_test");
});

test("c4: with the full test at the end off the merge does not wait for the CI", async () => {
  const s = await stand();
  await ok(
    call(s.t.srv, "PUT", "/v1/projects/shop/settings/group_full_test", s.t.alex, { value: false }),
  );
  await s.jobs();
  await diff(s);
  await s.verdict({ head: H1, pass: true, findings: [] });
  await s.send({ kind: "pr", head: H1, number: 5, url: "u" });
  expect((await s.jobs())[0]).toMatchObject({ action: "merge" });
  expect((await s.send({ kind: "merged", sha: H2 })).applied).toBe(true);
});

test("c3: a review finding goes back to the Ticket that landed the file and the group waits", async () => {
  const s = await stand();
  await s.jobs();
  await diff(s);
  const r = await s.verdict({
    head: H1,
    pass: false,
    findings: [{ file: "index.html", severity: "critical", why: "The title is missing." }],
  });
  expect(r).toMatchObject({ applied: true, state: "working" });
  expect(ticketState(s)).toMatchObject({ state: "ready", purpose: "fix" });
  expect((await get(s.t, s.t.alex, "/request-groups/g1")).end_note).toContain(
    "sent back to site#1",
  );
  // The group does not go on while the fix has not landed.
  expect(await s.jobs()).toEqual([]);
  expect(await s.state()).toBe("working");
  write(s.db, (c) => {
    c.run("UPDATE work_tickets SET state='done'");
    c.run("UPDATE work_requests SET state='done'");
  });
  expect((await s.jobs())[0]).toMatchObject({ action: "diff" });
  expect(await s.state()).toBe("group_review");
});

test("c3: a red CI check goes back to the Ticket whose file it names", async () => {
  const s = await stand();
  await s.jobs();
  await diff(s);
  await s.verdict({ head: H1, pass: true, findings: [] });
  await s.send({ kind: "pr", head: H1, number: 5, url: "u" });
  const red = await s.send({
    kind: "ci_red",
    head: H1,
    why: "GitHub check failed: test",
    files: ["index.html"],
  });
  expect(red.state).toBe("working");
  expect(ticketState(s)).toMatchObject({ state: "ready", purpose: "fix" });
  expect(await s.jobs()).toEqual([]);
});

test("c3: a group whose Tickets have no checks does not wait for a full test", async () => {
  const s = await stand(true);
  await s.jobs();
  await diff(s);
  await s.verdict({ head: H1, pass: true, findings: [] });
  // The setting is on (the default), yet there is no CI to wait for.
  await s.send({ kind: "pr", head: H1, number: 5, url: "u" });
  expect(await s.state()).toBe("merging");
  expect((await s.jobs())[0]).toMatchObject({ action: "merge", pr_number: 5 });
  expect((await s.send({ kind: "merged", sha: H2 })).applied).toBe(true);
  expect((await s.send({ kind: "issue_closed", number: 41 })).state).toBe("done");
});

test("c2: a group whose Tickets have checks still waits for the CI", async () => {
  const s = await stand();
  await s.jobs();
  await diff(s);
  await s.verdict({ head: H1, pass: true, findings: [] });
  await s.send({ kind: "pr", head: H1, number: 5, url: "u" });
  expect(await s.state()).toBe("full_test");
});

test("only the Queue of the repository reads the end of a group", async () => {
  const s = await stand();
  const [builder] = await runner(s.t, "builder", 1);
  expect((await post(s.t, builder, "/queue/groups", { repo: "web" })).status).toBe(403);
  expect(
    (
      await post(s.t, builder, "/queue/groups/g1/report", {
        repo: "web",
        report: { kind: "ci_green", head: H1 },
      })
    ).status,
  ).toBe(403);
});
