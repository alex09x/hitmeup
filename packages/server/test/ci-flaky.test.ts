/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The worker route `ci/flaky` (tests of a base rerun that passed on the same
// commit) and the Queue route `queue/flaky`, which share the Request-making
// code: one Request per distinct test, none for a test marked already.

import { expect, test } from "bun:test";
import { get, post, send } from "./board.ts";
import { machineOf, sessionOf } from "./catalog.ts";
import { queueDevice } from "./queue.ts";
import { ready } from "./runs.ts";
import { expectError } from "./support.ts";
import { call, type Json, ok, team } from "./team.ts";

const URL = "/v1/worker/projects/shop/repos/web/ci/flaky";
const SHA = "c".repeat(40);

async function stand() {
  const t = await team();
  await ready(t);
  await ok(send(t, "PUT", t.alex, "/repos/web/link", { github: "https://github.com/Acme/Shop" }));
  const machine = await sessionOf(t.srv, await machineOf(t.srv, t.alex, 71));
  const report = (body: Json, who = machine, url = URL) => call(t.srv, "POST", url, who, body);
  const flaky = async () =>
    ((await get(t, t.alex, "/requests")).items as Json[]).filter((r) =>
      String(r.title).startsWith("Flaky test:"),
    );
  const text = async (code: unknown) =>
    String((await get(t, t.alex, `/requests/${String(code)}`)).text);
  return { t, machine, report, flaky, text };
}

test("the first report makes one Request per distinct test, naming the push run and the rerun; a repeat makes none", async () => {
  const s = await stand();
  const body = {
    head_sha: SHA,
    tests: [
      { name: "parses input", check: "unit" },
      { name: "parses input" },
      { name: "writes file" },
    ],
  };
  const first = await ok(s.report(body));
  const items = first.items as Json[];
  expect(items).toHaveLength(2);
  expect(items.map((i) => i.created)).toEqual([true, true]);
  const made = await s.flaky();
  expect(made).toHaveLength(2);
  const text = await s.text(items[0]?.request);
  expect(text).toContain("push run of the base branch");
  expect(text).toContain(SHA);
  expect(text).toContain("rerun");
  expect(text).toContain("Check: unit");
  const again = await ok(s.report({ head_sha: SHA, tests: [{ name: "parses input" }] }));
  const [item] = again.items as Json[];
  expect(item).toMatchObject({ created: false, request_id: items[0]?.request_id });
  expect(Number(item?.seen)).toBeGreaterThan(1);
  expect(await s.flaky()).toHaveLength(2);
});

test("the pull_request line is in the Request text only when pr_passed is true", async () => {
  const s = await stand();
  const line = "The same commit passed in its pull_request run.";
  const yes = await ok(s.report({ head_sha: SHA, pr_passed: true, tests: [{ name: "a" }] }));
  expect(await s.text((yes.items as Json[])[0]?.request)).toContain(line);
  const no = await ok(s.report({ head_sha: SHA, pr_passed: false, tests: [{ name: "b" }] }));
  expect(await s.text((no.items as Json[])[0]?.request)).not.toContain(line);
  const none = await ok(s.report({ head_sha: SHA, tests: [{ name: "c" }] }));
  expect(await s.text((none.items as Json[])[0]?.request)).not.toContain(line);
});

test("an unauthenticated or non-admin caller, a repository without a GitHub link and a bad body are refused", async () => {
  const s = await stand();
  const body = { head_sha: SHA, tests: [{ name: "a" }] };
  const nolink = await s.report(body, s.machine, URL.replace("/web/", "/nolink/"));
  await expectError(nolink, 404, "address.not_found");
  const bob = await sessionOf(s.t.srv, await machineOf(s.t.srv, s.t.bob, 72));
  expect((await s.report(body, bob)).status).toBe(404);
  const anon = await s.t.srv.app.request(URL, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  expect(anon.status).toBeGreaterThanOrEqual(400);
  await expectError(await s.report({ head_sha: SHA, tests: [] }), 400, "request.invalid");
  await expectError(
    await s.report({ head_sha: "x", tests: [{ name: "a" }] }),
    400,
    "request.invalid",
  );
  expect(await s.flaky()).toEqual([]);
});

test("the Queue route still makes one Request per test with its own text", async () => {
  const s = await stand();
  const lander = await queueDevice(s.t, "lander", 3);
  const req = {
    repo: "web",
    ticket: "site#1",
    pr_url: "https://github.com/acme/shop/pull/3",
    tests: [{ name: "q test", check: "unit" }],
  };
  const first = await ok(post(s.t, lander, "/queue/flaky", req));
  const [item] = first.items as Json[];
  expect(item).toMatchObject({ test: "q test", created: true });
  const text = await s.text(item?.request);
  expect(text).toContain("Seen on Ticket: site#1");
  expect(text).toContain("Pull request: https://github.com/acme/shop/pull/3");
  const again = await ok(post(s.t, lander, "/queue/flaky", req));
  expect((again.items as Json[])[0]).toMatchObject({
    created: false,
    request_id: item?.request_id,
  });
  expect(await s.flaky()).toHaveLength(1);
});
