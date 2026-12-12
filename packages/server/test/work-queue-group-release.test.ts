/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The release of a group over HTTP. After the merge and the closed issues the
// group ends done and waits for a release train (work-queue-train-release.test.ts).
// A group releasing on the old per-group path gives the machine of an admin one
// release job (rules with their entry keys, the group's Requests and issues, the
// release role's time limit), which it claims once and reports. Success ends the group as released; failure leaves it waiting
// for a person with the reason, and the person's retry keeps the recorded
// steps. A project whose setting `release_after_group_merge` is off ends the
// group as merged; the entry keys of the job are those of `release_rules_keys`.

import { expect, test } from "bun:test";
import { write } from "@hitmeup/store/src/conn.ts";
import { getProjectDb } from "../src/projects.ts";
import { get, post } from "./board.ts";
import { machineOf, sessionOf } from "./catalog.ts";
import { queueDevice } from "./queue.ts";
import { ready } from "./runs.ts";
import { call, type Json, ok, team } from "./team.ts";

const H1 = "a".repeat(40);
const H2 = "b".repeat(40);
const RULES = {
  base: 0,
  text: "Release: bump the version, CHANGELOG, tag.",
  keys: ["release-runbook"],
};

/** Group g1 through its review, CI and merge, with the issue still to close. */
async function stand(rules: Json | null, on = true) {
  const t = await team();
  await ready(t);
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
  if (rules !== null) await ok(call(t.srv, "PUT", "/v1/projects/shop/rules", t.alex, rules));
  // The project's explicit setting decides whether a release follows the merge, and which entry keys hold its rules.
  const set = (key: string, value: unknown) =>
    ok(call(t.srv, "PUT", `/v1/projects/shop/settings/${key}`, t.alex, { value }));
  if (on) {
    await set("release_after_group_merge", true);
    await set("release_rules_keys", ["release-runbook"]);
  }
  const send = (report: Json) =>
    ok(post(t, lander, "/queue/groups/g1/report", { repo: "web", report }));
  await ok(post(t, lander, "/queue/groups", { repo: "web" }));
  await send({
    kind: "diff",
    head: H1,
    diff: "diff\n",
    tickets: [{ ticket: "site#1", files: ["index.html"] }],
  });
  await ok(
    call(t.srv, "POST", "/v1/worker/projects/shop/groups/g1/review", machine, {
      head: H1,
      pass: true,
      findings: [],
    }),
  );
  await send({ kind: "pr", head: H1, number: 5, url: "https://github.com/Acme/Shop/pull/5" });
  await send({ kind: "ci_green", head: H1 });
  await send({ kind: "merged", sha: H2 });
  const state = async () => (await get(t, t.alex, "/request-groups/g1")).state;
  const jobs = async (): Promise<Json[]> =>
    (await ok(call(t.srv, "GET", "/v1/worker/group-release-jobs", machine))).items as Json[];
  const rel = (path: string, body: Json) =>
    call(t.srv, "POST", `/v1/worker/projects/shop/groups/g1/${path}`, machine, body);
  // The old per-group path: the issue closed, then g1 put `releasing` with `for_train` 0,
  // as a group that was releasing when the train came.
  const legacy = async () => {
    await send({ kind: "issue_closed", number: 41 });
    write(db, (c) =>
      c.run("UPDATE request_groups SET state='releasing', for_train=0 WHERE code='g1'"),
    );
  };
  return { t, send, state, jobs, rel, legacy };
}

test("c1: after the merge the group ends done and waits for a train; no job of its own", async () => {
  const s = await stand(RULES);
  expect(await s.state()).toBe("merging");
  expect((await s.send({ kind: "issue_closed", number: 41 })).state).toBe("done");
  // One group waits and the hours have not passed: no train yet.
  expect(await s.jobs()).toEqual([]);
  expect((await ok(s.rel("release/start", {}))).applied).toBe(false);
});

test("c1: a group releasing on the old path has one job with the rules, Requests, issues and the role's limit", async () => {
  const s = await stand(RULES);
  expect(await s.jobs()).toEqual([]);
  await s.legacy();
  const [job, ...more] = await s.jobs();
  expect(more).toEqual([]);
  expect(job).toMatchObject({
    kind: "group",
    project: "shop",
    code: "g1",
    merge_sha: H2,
    issues: [41],
    attempt: 1,
    rules: { text: RULES.text, keys: ["release-runbook"] },
  });
  expect(typeof job?.run_limit_s).toBe("number");
  expect((job?.requests as Json[]).map((r) => r.code)).toEqual(["site"]);
  // Exactly one Run: the claim is taken once.
  expect((await ok(s.rel("release/start", {}))).applied).toBe(true);
  expect((await ok(s.rel("release/start", {}))).applied).toBe(false);
  expect(await s.jobs()).toEqual([]);
});

test("c2: a successful release ends the group as released, shown on its card", async () => {
  const s = await stand(RULES);
  await s.legacy();
  await ok(s.rel("release/start", {}));
  const done = await ok(
    s.rel("release", { attempt: 1, ok: true, steps: [{ name: "tag", detail: "v1.2.0" }] }),
  );
  expect(done).toMatchObject({ applied: true, state: "done" });
  const board = await get(s.t, s.t.alex, "/request-groups/g1");
  expect(board.state).toBe("done");
  expect(typeof board.released_at).toBe("number");
  expect(board.release_steps).toEqual([{ name: "tag", detail: "v1.2.0" }]);
  expect((await ok(s.rel("release", { attempt: 1, ok: true, steps: [] }))).applied).toBe(false);
});

test("c3: a failed release waits for a person with the reason; the retry keeps the steps", async () => {
  const s = await stand(RULES);
  await s.legacy();
  await ok(s.rel("release/start", {}));
  // A failure with no reason is refused.
  expect((await s.rel("release", { attempt: 1, ok: false, steps: [] })).status).toBe(400);
  const failed = await ok(
    s.rel("release", {
      attempt: 1,
      ok: false,
      steps: [{ name: "version bump" }],
      why: "The tag push failed.",
    }),
  );
  expect(failed.state).toBe("waiting_for_person");
  const g = await get(s.t, s.t.alex, "/request-groups/g1");
  expect(g.end_note).toContain("The tag push failed.");
  expect(typeof g.release_failed_at).toBe("number");
  expect(await s.jobs()).toEqual([]);
  const retried = await ok(
    call(s.t.srv, "POST", "/v1/projects/shop/request-groups/g1/release/retry", s.t.alex, {
      if_rev: g.rev,
    }),
  );
  expect(retried.state).toBe("releasing");
  const [job] = await s.jobs();
  expect(job).toMatchObject({ attempt: 2, steps: [{ name: "version bump", detail: "" }] });
});

test("a report of another claim than the one held changes nothing", async () => {
  const s = await stand(RULES);
  await s.legacy();
  await ok(s.rel("release/start", {}));
  const late = await ok(s.rel("release", { attempt: 2, ok: true, steps: [] }));
  expect(late.applied).toBe(false);
  expect(await s.state()).toBe("releasing");
});

test("c4: with the setting off the group ends as merged, with no job, whatever the rules say", async () => {
  const s = await stand(RULES, false);
  expect((await s.send({ kind: "issue_closed", number: 41 })).state).toBe("done");
  expect(await s.jobs()).toEqual([]);
  const g = await get(s.t, s.t.alex, "/request-groups/g1");
  expect(g.released_at).toBeNull();
  expect(g.merged_at).not.toBeNull();
});

test("c6: an interrupted report before the delayed claim fences it; the next claim and success need no person", async () => {
  const s = await stand(RULES);
  await s.legacy();
  const [job] = await s.jobs();
  expect(job?.attempt).toBe(1);
  const interrupted = { attempt: 1, ok: false, interrupted: true, steps: [{ name: "tag" }] };
  expect(await ok(s.rel("release", interrupted))).toMatchObject({
    applied: true,
    state: "releasing",
  });
  // The delayed claim of the consumed attempt is refused.
  expect(await ok(s.rel("release/start", { attempt: 1 }))).toMatchObject({ applied: false });
  const [again, ...more] = await s.jobs();
  expect(more).toEqual([]);
  expect(again).toMatchObject({ attempt: 2, steps: [{ name: "tag", detail: "" }] });
  expect((await ok(s.rel("release/start", { attempt: 2 }))).applied).toBe(true);
  const done = await ok(s.rel("release", { attempt: 2, ok: true, steps: [{ name: "rollout" }] }));
  expect(done).toMatchObject({ applied: true, state: "done" });
  // A repeat of the interrupted report changes nothing.
  expect(await ok(s.rel("release", interrupted))).toMatchObject({ applied: false, state: "done" });
});

test("c7: a claim with no body and with {} is the unfenced claim", async () => {
  const a = await stand(RULES);
  await a.legacy();
  const none = (srv: typeof a.t.srv, machine: string) =>
    call(srv, "POST", "/v1/worker/projects/shop/groups/g1/release/start", machine);
  const machine = await sessionOf(a.t.srv, await machineOf(a.t.srv, a.t.alex, 71));
  expect((await ok(none(a.t.srv, machine))).applied).toBe(true);
  expect((await ok(none(a.t.srv, machine))).applied).toBe(false);
  const b = await stand(RULES);
  await b.legacy();
  expect((await ok(b.rel("release/start", {}))).applied).toBe(true);
  // An unknown key or a zero attempt in the claim is refused.
  const c = await stand(RULES);
  await c.legacy();
  expect((await c.rel("release/start", { attempt: 0 })).status).toBe(400);
  expect((await c.rel("release/start", { extra: 1 })).status).toBe(400);
  // Three projects stood up one after another: more than the default 5 s on a slow machine.
}, 20_000);

test("c7: the claim authorizes before it reads the body, and the body stays bounded", async () => {
  const a = await stand(RULES);
  await a.legacy();
  const big = { attempt: 1, pad: "x".repeat(600 * 1024) };
  const path = "/v1/worker/projects/shop/groups/g1/release/start";
  // No valid worker token: refused as unauthorized, whatever the body is.
  const nobody = await call(a.t.srv, "POST", path, "not-a-token", big);
  expect(nobody.status).toBe(401);
  // The machine itself, over the envelope limit: refused, nothing claimed.
  const machine = await sessionOf(a.t.srv, await machineOf(a.t.srv, a.t.alex, 71));
  expect((await call(a.t.srv, "POST", path, machine, big)).status).toBe(413);
  expect((await a.jobs()).length).toBe(1);
});
