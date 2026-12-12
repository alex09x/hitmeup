/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The CI state of the base branch (no Rust counterpart): the machine's report
// of the branch head opens one urgent Request "fix main" per red period,
// a green head clears the state and cancels that Request unless someone took
// it, and the board carries the state: green, or red with the commit and the
// run link.

import { expect, test } from "bun:test";
import { get, reqMove, send } from "./board.ts";
import { machineOf, sessionOf } from "./catalog.ts";
import { ready } from "./runs.ts";
import { expectError } from "./support.ts";
import { call, type Json, ok, team } from "./team.ts";

const URL = "/v1/worker/projects/shop/repos/web/ci/base";
const sha = (c: string) => c.repeat(40);
const RUN = "https://github.com/acme/shop/actions/runs/77";

async function stand() {
  const t = await team();
  await ready(t);
  await ok(send(t, "PUT", t.alex, "/repos/web/link", { github: "https://github.com/Acme/Shop" }));
  const machine = await sessionOf(t.srv, await machineOf(t.srv, t.alex, 71));
  const report = (body: Json) => call(t.srv, "POST", URL, machine, body);
  const green = (head: string) => report({ branch: "main", state: "green", head_sha: head });
  const red = (head: string, more: Json = {}) =>
    report({
      branch: "main",
      state: "red",
      head_sha: head,
      run_url: RUN,
      excerpt: "FAIL packages/store/test/ci.test.ts\n  expected 1, got 2",
      ...more,
    });
  const fixes = async () =>
    ((await get(t, t.alex, "/requests")).items as Json[]).filter((r) => r.title === "fix main");
  const baseCi = async () => (await get(t, t.alex, "/board")).base_ci as Json[];
  return { t, machine, green, red, fixes, baseCi };
}

test("a red head opens one urgent Request with the excerpt and both commits; a repeated red opens none", async () => {
  const s = await stand();
  expect(await s.baseCi()).toEqual([]);
  await ok(s.green(sha("a")));
  const first = await ok(s.red(sha("b")));
  expect(first).toMatchObject({ state: "red", opened: true, closed: false });
  const [fix, ...rest] = await s.fixes();
  expect(rest).toEqual([]);
  expect(fix).toMatchObject({ state: "inbox", priority: "urgent" });
  const full = await get(s.t, s.t.alex, `/requests/${String(fix?.code)}`);
  const text = String(full.text);
  expect(text).toContain("expected 1, got 2");
  expect(text).toContain(`First red commit: ${sha("b")}`);
  expect(text).toContain(`Last green commit: ${sha("a")}`);
  expect(text).toContain(RUN);
  // The same red again, and a newer commit that is red too: the same period, no second Request.
  const again = await ok(s.red(sha("b")));
  expect(again).toMatchObject({ opened: false, request: { id: fix?.id } });
  const newer = await ok(s.red(sha("c"), { run_url: `${RUN}8` }));
  expect(newer).toMatchObject({ opened: false, first_red_sha: sha("b"), last_green_sha: sha("a") });
  expect(await s.fixes()).toHaveLength(1);
});

test("a red head with no green seen before uses the commits the watcher gives", async () => {
  const s = await stand();
  await ok(s.red(sha("d"), { first_red_sha: sha("c"), last_green_sha: sha("b") }));
  const [fix] = await s.fixes();
  const text = String((await get(s.t, s.t.alex, `/requests/${String(fix?.code)}`)).text);
  expect(text).toContain(`First red commit: ${sha("c")}`);
  expect(text).toContain(`Last green commit: ${sha("b")}`);
  const [b] = await s.baseCi();
  expect(b).toMatchObject({ first_red_sha: sha("c"), head_sha: sha("d") });
});

test("a green head clears the state and cancels the Request nobody took", async () => {
  const s = await stand();
  await ok(s.green(sha("a")));
  await ok(s.red(sha("b")));
  const done = await ok(s.green(sha("c")));
  expect(done).toMatchObject({ state: "green", closed: true, last_green_sha: sha("c") });
  expect(done.first_red_sha).toBeNull();
  const [fix] = await s.fixes();
  expect(fix?.state).toBe("cancelled");
  // Green again changes nothing; a new red period opens a new Request.
  expect(await ok(s.green(sha("c")))).toMatchObject({ closed: false });
  expect(await ok(s.red(sha("d")))).toMatchObject({ opened: true });
  expect((await s.fixes()).map((r) => r.state).sort()).toEqual(["cancelled", "inbox"]);
});

test("a Request that was taken into work stays open when the head turns green", async () => {
  const s = await stand();
  await ok(s.green(sha("a")));
  await ok(s.red(sha("b")));
  const [fix] = await s.fixes();
  await ok(reqMove(s.t, s.t.alex, String(fix?.code), "shaping"));
  const done = await ok(s.green(sha("c")));
  expect(done).toMatchObject({ state: "green", closed: false, request: { id: fix?.id } });
  expect((await s.fixes()).map((r) => r.state)).toEqual(["shaping"]);
  expect(await s.baseCi()).toMatchObject([{ state: "green", request: null }]);
});

test("the board shows green, or red since a commit with the run link", async () => {
  const s = await stand();
  await ok(s.green(sha("a")));
  const [g] = await s.baseCi();
  expect(g).toMatchObject({
    repo: "web",
    branch: "main",
    state: "green",
    head_sha: sha("a"),
    first_red_sha: null,
    run_url: null,
    request: null,
  });
  await ok(s.red(sha("b")));
  const [r] = await s.baseCi();
  const [fix] = await s.fixes();
  expect(r).toMatchObject({
    state: "red",
    first_red_sha: sha("b"),
    last_green_sha: sha("a"),
    run_url: RUN,
    request: fix?.code,
  });
  expect(typeof r?.changed_at).toBe("string");
});

test("a red report without the run link or the log excerpt is refused and opens nothing", async () => {
  const s = await stand();
  await expectError(await s.red(sha("b"), { run_url: null }), 400, "request.invalid");
  await expectError(await s.red(sha("b"), { run_url: "  " }), 400, "request.invalid");
  await expectError(await s.red(sha("b"), { excerpt: null }), 400, "request.invalid");
  await expectError(await s.red(sha("b"), { excerpt: " \n" }), 400, "request.invalid");
  const bare = await call(s.t.srv, "POST", URL, s.machine, {
    branch: "main",
    state: "red",
    head_sha: sha("b"),
  });
  await expectError(bare, 400, "request.invalid");
  expect(await s.fixes()).toEqual([]);
  expect(await s.baseCi()).toEqual([]);
});

test("a report of a repository without a GitHub link, a bad body or a non-admin machine is refused", async () => {
  const s = await stand();
  const other = await call(s.t.srv, "POST", URL.replace("/web/", "/nolink/"), s.machine, {
    branch: "main",
    state: "green",
    head_sha: sha("a"),
  });
  await expectError(other, 404, "address.not_found");
  await expectError(await s.red("not a sha"), 400, "request.invalid");
  await expectError(await s.red(sha("a"), { state: "blue" }), 400, "request.invalid");
  const bob = await sessionOf(s.t.srv, await machineOf(s.t.srv, s.t.bob, 72));
  const denied = await call(s.t.srv, "POST", URL, bob, {
    branch: "main",
    state: "green",
    head_sha: sha("a"),
  });
  expect(denied.status).toBe(404);
  expect(await s.baseCi()).toEqual([]);
});

const RERUN_LINE = "The failed jobs were rerun once and failed again.";
const PR_LINE = "The same commit passed in its pull_request run.";

test("c4: a red report after a rerun opens one fix main Request that says so and names the pull_request run", async () => {
  const s = await stand();
  await ok(s.green(sha("a")));
  const facts = { rerun: true, pr_passed: true };
  const first = await ok(s.red(sha("b"), facts));
  expect(first).toMatchObject({ state: "red", opened: true, rerun: true, pr_passed: true });
  const [fix, ...rest] = await s.fixes();
  expect(rest).toEqual([]);
  const text = String((await get(s.t, s.t.alex, `/requests/${String(fix?.code)}`)).text);
  expect(text).toContain(RERUN_LINE);
  expect(text).toContain(PR_LINE);
  // The same red again keeps the one Request; the board shows the facts of the red state.
  expect(await ok(s.red(sha("b"), facts))).toMatchObject({
    opened: false,
    request: { id: fix?.id },
  });
  expect(await ok(s.red(sha("b")))).toMatchObject({ opened: false, rerun: true, pr_passed: true });
  // A newer red head of the same period keeps the facts, with the head they were reported for.
  expect(await ok(s.red(sha("c")))).toMatchObject({
    opened: false,
    rerun: true,
    rerun_sha: sha("b"),
    pr_passed: true,
    pr_passed_sha: sha("b"),
  });
  expect(await s.fixes()).toHaveLength(1);
  expect(await s.baseCi()).toMatchObject([
    { state: "red", rerun: true, pr_passed: true, rerunning: null },
  ]);
});

test("c4: a red report without the rerun facts opens a Request with neither line", async () => {
  const s = await stand();
  const out = await ok(s.red(sha("b")));
  expect(out).toMatchObject({ opened: true, rerun: false, pr_passed: false });
  const [fix] = await s.fixes();
  const text = String((await get(s.t, s.t.alex, `/requests/${String(fix?.code)}`)).text);
  expect(text).not.toContain(RERUN_LINE);
  expect(text).not.toContain(PR_LINE);
  expect(await s.baseCi()).toMatchObject([{ state: "red", rerun: false, pr_passed: false }]);
});

test("a rerun report needs only the branch and the head, opens nothing and keeps no state", async () => {
  const s = await stand();
  const body = { branch: "main", state: "rerun", head_sha: sha("b") };
  const out = await ok(call(s.t.srv, "POST", URL, s.machine, body));
  expect(out).toMatchObject({ state: "rerun", head_sha: sha("b"), opened: false, closed: false });
  expect(await s.fixes()).toEqual([]);
  expect(await s.baseCi()).toEqual([]);
  await expectError(
    await call(s.t.srv, "POST", URL, s.machine, { ...body, rerun: "yes" }),
    400,
    "request.invalid",
  );
  // A green report then shows the state, with no hold left.
  await ok(s.green(sha("b")));
  expect(await s.baseCi()).toMatchObject([{ state: "green", rerunning: null }]);
});
