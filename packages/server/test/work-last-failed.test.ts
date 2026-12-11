/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A result whose check failed is not kept. The Run that follows it is told
// which check failed and the end of what it said, so it does not repeat it.

import { expect, test } from "bun:test";
import { write } from "@hitmeup/store/src/conn.ts";
import { getProjectDb } from "../src/projects.ts";
import { go, post, send } from "./board.ts";
import { allowed, claim, end, endBody, ready, runner } from "./runs.ts";
import { type Json, ok, team } from "./team.ts";

test("the Run after a result whose check failed is told the check and the end of what it said", async () => {
  const t = await team();
  await ready(t);
  // A profile of three checks: an end names the checks of its profile, in their order.
  const three = { repo: "web", checks: [["bun", "test"], ["bun", "run", "check"], ["later"]] };
  const list = allowed(await ok(send(t, "PUT", t.alex, "/profiles/web", three)));
  const [tok] = await runner(t, "builder", 1);
  const first = await ok(claim(t, tok, "k1", list));
  // No Run came before the first.
  expect(first.last_failed).toBeNull();
  expect(first.previous).toBeNull();
  const run = first.run as Json;
  const body = endBody(run, "e1", 1);
  const said = `src/a.ts format\n  × Formatter would have printed the following content:\n${"x".repeat(2500)}END`;
  (body.result as Json).checks = [
    { argv: ["bun", "test"], exit: 0, secs: 1, tail: "12 pass" },
    { argv: ["bun", "run", "check"], exit: 1, secs: 2, tail: said },
    { argv: ["later"], exit: null, secs: 0, tail: "A check before it failed", skipped: true },
  ];
  await ok(post(t, tok, `/runs/${String(run.id)}/end`, body));
  const second = await ok(claim(t, tok, "k2", list));
  expect((second.run as Json).purpose).toBe("build");
  // The red result was kept: the build starts from it.
  const prev = second.previous as Json;
  expect(prev.ref).toBe(run.ref);
  expect(prev.head_sha).toBe("b".repeat(40));
  expect(prev.run).toBe(run.id);
  const told = second.last_failed as Json;
  expect(told.run).toBe(run.id);
  // Only the check that failed: not the one that passed, not the one that was skipped.
  const checks = told.checks as Json[];
  expect(checks.map((c) => [c.argv, c.exit])).toEqual([[["bun", "run", "check"], 1]]);
  const output = String(checks[0]?.output);
  expect([output.length, output.endsWith("END")]).toEqual([2000, true]);
});

test("the Run after a Run that left no result, or a green one, is told nothing", async () => {
  const t = await team();
  const list = allowed(await ready(t));
  const [tok] = await runner(t, "builder", 1);
  // A Run that ends as failed, with no result and no checks.
  const first = (await ok(claim(t, tok, "k1", list))).run as Json;
  await ok(
    post(t, tok, `/runs/${String(first.id)}/end`, {
      fence: first.fence,
      key: "e1",
      failed: "the agent changed nothing",
    }),
  );
  const second = await ok(claim(t, tok, "k2", list));
  expect(second.last_failed).toBeNull();
  expect(second.previous).toBeNull();
  // A green result goes to Review; the review of it is told nothing either.
  const done = await ok(end(t, tok, second.run as Json, "e2", 0));
  expect(done.ticket_state).toBe("review");
  // A fix after the green result keeps its previous as before, and nothing failed.
  await ok(go(t, t.alex, 1, "ready"));
  const db = getProjectDb(t.srv.state.projects, t.pid);
  // A build whose Run before is green (opened as a build, as a Ticket restart does).
  write(db, (c) => c.run("UPDATE work_dispatch SET purpose='build' WHERE state='open'"));
  const third = await ok(claim(t, tok, "k3", list));
  expect((third.run as Json).purpose).toBe("build");
  expect(third.previous).toBeNull();
  expect(third.last_failed).toBeNull();
});

test("a fix after a green result keeps the green result as its previous", async () => {
  const t = await team();
  const list = allowed(await ready(t));
  const [tok] = await runner(t, "builder", 1);
  const first = await ok(claim(t, tok, "k1", list));
  await ok(end(t, tok, first.run as Json, "e1", 0));
  await ok(go(t, t.alex, 1, "ready"));
  const second = await ok(claim(t, tok, "k2", list));
  expect((second.run as Json).purpose).toBe("fix");
  expect((second.previous as Json).run).toBe((first.run as Json).id);
  expect(second.last_failed).toBeNull();
});
