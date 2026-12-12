/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Real worker passes (one Lanes object over several `runWorker(once)` calls)
// where the builder's ready hint stays true but every claim answers run:null.
// The first pass opens lanes that find no work; the next passes open none for
// that role while its ready position holds. A changed position (a new Request
// wakes the planner, so the team's wake stamp changes) or 60 s on the worker
// clock open lanes again. The reason is said once per role, with the server's
// why when there is one.

import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import type { Env } from "../src/index.ts";
import { DRY_MS } from "../src/worker-dry.ts";
import { Lanes } from "../src/worker-lane-set.ts";
import { runWorker } from "../src/worker-schedule.ts";
import { Harness } from "./harness.ts";
import { ok } from "./hosting.ts";
import { setup, show, team } from "./worker-team-support.ts";

setDefaultTimeout(240_000);

type Json = Record<string, unknown>;

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

test("a role whose claims find no work gets no new lane until its position changes or 60 s pass", async () => {
  const h = await Harness.start();
  const origin = await setup(h);
  await team(h, "shop", origin, true);
  const log: string[] = [];
  const pass = async () => {
    log.push(await ok(h, ["worker", "run", "--once"]));
  };
  const draftOf = async (code: string, title: string) => {
    await ok(h, ["-p", "shop", "request", "new", "#dev", title, "--code", code]);
    let draft: Json = {};
    for (let i = 0; i < 30; i++) {
      await pass();
      draft = await show(h, "shop", "request", code);
      if ((draft.shape as Json | undefined)?.status === "draft") break;
    }
    expect((draft.shape as Json).status).toBe("draft");
    return draft;
  };
  // A Request in building: the builder's ready hint is true from now on.
  const draft = await draftOf("site", "Deliver one file");
  await ok(h, ["-p", "shop", "request", "move", "site", "building", "--if-rev", String(draft.rev)]);

  // Every claim answers run:null; the hint does not know.
  let claims = 0;
  let why: string | undefined;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new Request(input).url;
    if (init?.method === "POST" && /\/runs\/claim(\?|$)/.test(url)) {
      claims += 1;
      const reply: Json = why === undefined ? { run: null } : { run: null, why };
      return new Response(JSON.stringify(reply), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    return realFetch(input, init);
  }) as typeof fetch;

  const said: string[] = [];
  const env: Env = {
    ...h.env(h.vars),
    out: (s) => said.push(s),
    err: (s) => said.push(s),
    sleep: (ms) => Bun.sleep(Math.min(ms, 50)),
  };
  const lanes = new Lanes();
  const once = () => runWorker(env, true, false, undefined, lanes);
  const taken = () => said.filter((l) => l.startsWith("nothing taken:"));

  // The first pass opens lanes; each finds no work.
  await once();
  const first = claims;
  expect(first).toBeGreaterThanOrEqual(1);
  // Later passes: the hint holds, so no new lane for the role, however many passes.
  for (let i = 0; i < 6; i++) await once();
  expect(claims).toBe(first);
  expect(taken()).toHaveLength(1);
  expect(taken()[0]).toContain("the last claim found no work");

  // A changed ready position (a new Request wakes the planner) starts lanes again.
  await ok(h, ["-p", "shop", "request", "new", "#dev", "Deliver another file", "--code", "two"]);
  // (The planner's lane may take the room of that pass; the record is gone either way.)
  for (let i = 0; i < 5 && claims === first; i++) await once();
  expect(claims).toBeGreaterThan(first);
  // The planner's draft changes the position once more; then it holds.
  for (let i = 0; i < 4; i++) await once();
  const afterChange = claims;
  for (let i = 0; i < 4; i++) await once();
  expect(claims).toBe(afterChange);

  // 60 s on the worker clock start lanes again; now the server says why.
  why = "the Tickets of this team are held by group g1: it has no branch yet";
  h.clock.advance(DRY_MS);
  await once();
  const afterPause = claims;
  expect(afterPause).toBeGreaterThan(afterChange);
  for (let i = 0; i < 3; i++) await once();
  expect(claims).toBe(afterPause);
  // One line per distinct reason and role, not one per lane or per pass. The builder is not
  // the only role held back here: the planner's draft of "two" waits for its plan review, so
  // the reviewer's lanes find no work as well, and each role says its reason once.
  const lines = (text: string) => taken().filter((l) => l.includes(text)).length;
  const reasons = ["held by group g1", "the last claim found no work"];
  const said1 = reasons.map(lines);
  for (const n of said1) {
    expect(n).toBeGreaterThanOrEqual(1);
    expect(n).toBeLessThanOrEqual(lanes.roles.size);
  }
  for (let i = 0; i < 3; i++) await once();
  expect(reasons.map(lines)).toEqual(said1);
});
