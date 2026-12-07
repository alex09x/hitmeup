/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A check fact may carry the number of its entry in the Run's activity list
// and its command line masked for a person. The server keeps and returns
// both; it compares the stored argv, which stays unmasked, with the profile's
// checks; facts without them stay valid.

import { expect, test } from "bun:test";
import { get, post, send } from "./board.ts";
import { family, reviewer } from "./review.ts";
import { allowed, claim, endBody, ready, runnerDevice, tokenOf } from "./runs.ts";
import { type Json, ok, team } from "./team.ts";

const SECRET = ["env", "API_TOKEN=s3cret", "true"];
const SHOWN = "env API_TOKEN=*** true";

const facts = async (t: Awaited<ReturnType<typeof team>>, n = 0) => {
  const tk = await get(t, t.alex, "/requests/site/tickets/1");
  return ((tk.runs as Json[])[n]?.facts as Json).checks as Json[];
};

test("passed, failed and skipped checks keep their entry and shown line; argv stays as it is", async () => {
  const t = await team();
  await ready(t);
  const profile = { repo: "web", checks: [SECRET, ["bun", "run", "check"], ["later"]] };
  const list = allowed(await ok(send(t, "PUT", t.alex, "/profiles/web", profile)));
  const d = await runnerDevice(t, "builder", 1);
  const tok = await tokenOf(t, d);
  const run = (await ok(claim(t, tok, "k1", list))).run as Json;
  const body = endBody(run, "e1", 1);
  (body.result as Json).checks = [
    { argv: SECRET, entry: 3, shown: SHOWN, exit: 0, secs: 1, tail: "ok" },
    { argv: ["bun", "run", "check"], entry: 4, shown: "bun run check", exit: 1, secs: 2 },
    {
      argv: ["later"],
      shown: "later",
      exit: null,
      secs: 0,
      tail: "A check before it failed",
      skipped: true,
    },
  ];
  const ended = await ok(post(t, tok, `/runs/${String(run.id)}/end`, body));
  expect(ended.ticket_state).toBe("ready");
  const checks = await facts(t);
  expect(checks.map((c) => [c.argv, c.entry, c.shown, c.exit, c.skipped])).toEqual([
    [SECRET, 3, SHOWN, 0, undefined],
    [["bun", "run", "check"], 4, "bun run check", 1, undefined],
    [["later"], undefined, "later", null, true],
  ]);
  // The next Run is told the failed check by its unmasked command.
  const told = (await ok(claim(t, tok, "k2", list))).last_failed as Json;
  expect((told.checks as Json[]).map((c) => c.argv)).toEqual([["bun", "run", "check"]]);
});

test("a green result whose argv has a masked word is compared as it is and reaches review", async () => {
  const t = await team();
  await ready(t);
  const profile = { repo: "web", checks: [SECRET] };
  const list = allowed(await ok(send(t, "PUT", t.alex, "/profiles/web", profile)));
  const d = await runnerDevice(t, "builder", 1);
  await family(t, "builder", d.device_id, "first");
  const tok = await tokenOf(t, d);
  const rev = await reviewer(t, "reviewer", 2, "second");
  const run = (await ok(claim(t, tok, "k1", list))).run as Json;
  const body = endBody(run, "e1", 0);
  (body.result as Json).checks = [{ argv: SECRET, entry: 0, shown: SHOWN, exit: 0, secs: 1 }];
  expect((await ok(post(t, tok, `/runs/${String(run.id)}/end`, body))).ticket_state).toBe("review");
  const [c] = await facts(t);
  expect([c?.argv, c?.entry, c?.shown]).toEqual([SECRET, 0, SHOWN]);
  // The review is given the checks as they ran, with the unmasked argv.
  const h = await ok(claim(t, rev, "r1", list));
  const evidence = (h.candidate as Json).checks as Json[];
  expect(evidence.map((e) => [e.argv, e.status])).toEqual([[SECRET, "passed"]]);
});

test("a shown line that was not masked is masked when the Run is read", async () => {
  const t = await team();
  await ready(t);
  const list = allowed(
    await ok(send(t, "PUT", t.alex, "/profiles/web", { repo: "web", checks: [SECRET] })),
  );
  const tok = await tokenOf(t, await runnerDevice(t, "builder", 1));
  const run = (await ok(claim(t, tok, "k1", list))).run as Json;
  const body = endBody(run, "e1", 1);
  (body.result as Json).checks = [{ argv: SECRET, shown: SECRET.join(" "), exit: 1, secs: 1 }];
  await ok(post(t, tok, `/runs/${String(run.id)}/end`, body));
  expect((await facts(t))[0]?.shown).toBe(SHOWN);
});

test("facts without entry and shown stay valid", async () => {
  const t = await team();
  const list = allowed(await ready(t));
  const tok = await tokenOf(t, await runnerDevice(t, "builder", 1));
  const run = (await ok(claim(t, tok, "k1", list))).run as Json;
  const ended = await ok(post(t, tok, `/runs/${String(run.id)}/end`, endBody(run, "e1", 0)));
  expect(ended.ticket_state).toBe("review");
  const [c] = await facts(t);
  expect(["entry" in (c ?? {}), "shown" in (c ?? {}), c?.argv]).toEqual([false, false, ["true"]]);
});
