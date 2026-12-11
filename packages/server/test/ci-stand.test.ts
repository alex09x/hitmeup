/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The stand's main check on the server (no Rust counterpart): a report for a
// repository without a GitHub link is taken when the project has `main_check`,
// the list of repositories the lane checks, and the stored log with the board.

import { expect, test } from "bun:test";
import { get, send } from "./board.ts";
import { machineOf, sessionOf } from "./catalog.ts";
import { ready } from "./runs.ts";
import { expectError } from "./support.ts";
import { call, type Json, ok, team } from "./team.ts";

const URL = "/v1/worker/projects/shop/repos/web/ci/base";
const sha = (c: string) => c.repeat(40);
const RULE = { argv: ["prog", "check", "--full"], profile: "check" };

async function stand(withRule = true) {
  const t = await team();
  await ready(t);
  if (withRule) await ok(send(t, "PUT", t.alex, "/settings/main_check", { value: RULE }));
  const machine = await sessionOf(t.srv, await machineOf(t.srv, t.alex, 71));
  const report = (body: Json) =>
    call(t.srv, "POST", URL, machine, { branch: "main", source: "stand", ...body });
  const green = (head: string) => report({ state: "green", head_sha: head });
  const red = (head: string) =>
    report({
      state: "red",
      head_sha: head,
      run_url: "stand",
      excerpt: "FAIL a.test.ts",
      log: "full log\nFAIL a.test.ts\n",
    });
  const fixes = async () =>
    ((await get(t, t.alex, "/requests")).items as Json[]).filter((r) => r.title === "fix main");
  const baseCi = async () => (await get(t, t.alex, "/board")).base_ci as Json[];
  return { t, machine, green, red, fixes, baseCi };
}

test("a stand report of a repository without a GitHub link keeps the state and opens one fix main", async () => {
  const s = await stand();
  await ok(s.green(sha("a")));
  expect(await s.fixes()).toEqual([]);
  expect(await ok(s.red(sha("b")))).toMatchObject({ state: "red", opened: true, source: "stand" });
  const [fix, ...rest] = await s.fixes();
  expect(rest).toEqual([]);
  expect(fix).toMatchObject({ state: "inbox", priority: "urgent" });
  const text = String((await get(s.t, s.t.alex, `/requests/${String(fix?.code)}`)).text);
  expect(text).toContain("FAIL a.test.ts");
  expect(text).toContain(`First red commit: ${sha("b")}`);
  expect(text).toContain(`Last green commit: ${sha("a")}`);
  // The same red again, and a newer red commit: the same period, no second Request.
  expect(await ok(s.red(sha("b")))).toMatchObject({ opened: false });
  expect(await ok(s.red(sha("c")))).toMatchObject({ opened: false, first_red_sha: sha("b") });
  expect(await s.fixes()).toHaveLength(1);
});

test("the same report is refused for a repository without a GitHub link when the project has no main_check", async () => {
  const s = await stand(false);
  await expectError(await s.green(sha("a")), 404, "address.not_found");
  await expectError(await s.red(sha("b")), 404, "address.not_found");
  // A rule for another repository does not cover this one.
  const other = { ...RULE, repo: "elsewhere" };
  await ok(send(s.t, "PUT", s.t.alex, "/settings/main_check", { value: other }));
  await expectError(await s.green(sha("a")), 404, "address.not_found");
  expect(await s.fixes()).toEqual([]);
  expect(await s.baseCi()).toEqual([]);
});

test("the main-check list has a repository with the rule and no link, and leaves out the others", async () => {
  const s = await stand(false);
  const list = async () =>
    (await ok(call(s.t.srv, "GET", "/v1/worker/main-check-repos", s.machine))).items as Json[];
  expect(await list()).toEqual([]);
  const rule = (value: Json) => ok(send(s.t, "PUT", s.t.alex, "/settings/main_check", { value }));
  await rule({ ...RULE, repo: "elsewhere" });
  expect(await list()).toEqual([]);
  await rule(RULE);
  const [one, ...rest] = await list();
  expect(rest).toEqual([]);
  expect(one).toMatchObject({
    project: "shop",
    repo: "web",
    has_github: false,
    check: { ...RULE, min_interval_minutes: 15, timeout_s: 1800, also_with_github: false },
  });
  expect(typeof one?.branch).toBe("string");
  // A GitHub link takes the repository out, unless the rule says also_with_github.
  await ok(
    send(s.t, "PUT", s.t.alex, "/repos/web/link", { github: "https://github.com/Acme/Shop" }),
  );
  expect(await list()).toEqual([]);
  await rule({ ...RULE, also_with_github: true });
  expect(await list()).toMatchObject([{ repo: "web", has_github: true }]);
});

test("the stored log is served by the project route and the board carries state, commit, source and log link", async () => {
  const s = await stand();
  await ok(s.green(sha("a")));
  const log = "/v1/projects/shop/repos/web/ci/log";
  await expectError(await call(s.t.srv, "GET", log, s.t.alex), 404, "address.not_found");
  const red = await ok(s.red(sha("b")));
  expect(red).toMatchObject({ run_url: log, has_log: true, log_url: log });
  const served = await call(s.t.srv, "GET", log, s.t.alex);
  expect(served.status).toBe(200);
  expect(await served.text()).toBe("full log\nFAIL a.test.ts\n");
  const [b] = await s.baseCi();
  expect(b).toMatchObject({
    repo: "web",
    state: "red",
    head_sha: sha("b"),
    source: "stand",
    has_log: true,
    log_url: log,
    run_url: log,
  });
});
