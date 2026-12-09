/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Real worker passes with a Ticket in Review built by beta (openai). alpha
// (anthropic), the only other-family reviewer, is under its threshold. gamma
// (anthropic) is above its threshold, but the one seat of the catalog is taken
// by a slow build of another Ticket: gamma is busy, so the wait holds and no
// review Run is made. When the seat frees, exactly one review Run is made.

import { expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Stop } from "../src/host-stop.ts";
import type { Env } from "../src/index.ts";
import { save } from "../src/route-quota.ts";
import { runWorker } from "../src/worker-schedule.ts";
import { Harness } from "./harness.ts";
import { ok } from "./hosting.ts";
import { agent } from "./runner-support.ts";
import { adapter, catalogPath, setup, show, team, web } from "./worker-team-support.ts";

setDefaultTimeout(240_000);

type Json = Record<string, unknown>;
const runsOf = (t: Json) => (t.runs as Json[] | undefined) ?? [];

test("a busy reviewer above its threshold keeps the wait on until it has a place", async () => {
  const h = await Harness.start();
  const origin = await setup(h);
  await team(h, "shop", origin, true);
  const save4 = (left: number) =>
    save(h.configDir(), "alpha", {
      weekly_left: left,
      resets_at: Math.floor(Date.now() / 1000) + 3600,
      at: Date.now(),
    });
  save4(0.04);
  const said: string[] = [];
  const pass = async () => {
    said.push(await ok(h, ["worker", "run", "--once"]));
  };
  const toDraft = async (code: string, title: string) => {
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
  const building = async (code: string, draft: Json) =>
    ok(h, ["-p", "shop", "request", "move", code, "building", "--if-rev", String(draft.rev)]);

  const one = await toDraft("site", "Deliver one file");
  const two = await toDraft("two", "Deliver another file");
  await building("site", one);
  let ticket: Json = {};
  for (let i = 0; i < 20; i++) {
    await pass();
    ticket = await show(h, "shop", "ticket", "site#1");
    if (ticket.state === "review") break;
  }
  expect(ticket.state).toBe("review");
  expect(runsOf(ticket).map((r) => r.purpose)).toEqual(["build"]);

  // gamma joins above its threshold; the catalog has one seat, taken by a slow build.
  const path = catalogPath(h);
  await web(h, "POST", path, {
    if_rev: (await web(h, "GET", path)).rev,
    name: "gamma",
    command: { program: adapter(h, "gamma"), args: [] },
    family: "anthropic",
    description: "A fake anthropic agent.",
    enabled: true,
    models: [{ id: "fake-model", enabled: true }],
    fallback_model: "fake-model",
  });
  await ok(h, ["worker", "trust", "agent", "gamma", "--yes"]);
  await web(h, "PATCH", path, {
    if_rev: (await web(h, "GET", path)).rev,
    concurrency: { total: 1 },
  });
  await ok(h, ["worker", "report"]);
  const go = join(h.dir, "slow-build-go");
  const mark = join(h.dir, "slow-build-started");
  rmSync(go, { force: true });
  rmSync(mark, { force: true });
  agent(
    h.dir,
    "build",
    `printf 'worker acceptance\\n' > delivered.txt\ntouch '${mark}'\nwhile ! test -e '${go}'; do sleep 0.1; done`,
  );
  await building("two", two);

  // One worker, pass after pass: the build of "two" holds the one seat.
  const env: Env = {
    ...h.env(h.vars),
    out: (s) => said.push(s),
    err: (s) => said.push(s),
    sleep: (ms) => Bun.sleep(Math.min(ms, 200)),
  };
  const stop = new Stop(false);
  const done = runWorker(env, false, false, stop);
  try {
    for (let i = 0; i < 100 && !existsSync(mark); i++) await Bun.sleep(100);
    expect(existsSync(mark)).toBe(true);
    // The seat is taken: gamma is busy. A stored week wakes the worker for a new
    // pass; over several passes there is no review Run of site#1.
    for (let i = 0; i < 5; i++) {
      save4(0.04 + (i + 1) / 1000);
      await Bun.sleep(700);
      ticket = await web(h, "GET", "/v1/projects/shop/requests/site/tickets/1");
      expect(runsOf(ticket).map((r) => r.purpose)).toEqual(["build"]);
    }
    const log = said.join("");
    // Only the agent under its week is listed.
    expect(log).toContain("waiting for a weekly limit (review:openai)");
    expect(log).not.toContain("gamma (");

    // The seat is free: exactly one review Run.
    writeFileSync(go, "");
    for (let i = 0; i < 300; i++) {
      ticket = await web(h, "GET", "/v1/projects/shop/requests/site/tickets/1");
      if (runsOf(ticket).some((r) => r.purpose === "review")) break;
      await Bun.sleep(100);
    }
    await Bun.sleep(1500);
    ticket = await web(h, "GET", "/v1/projects/shop/requests/site/tickets/1");
    expect(runsOf(ticket).filter((r) => r.purpose === "review")).toHaveLength(1);
  } finally {
    writeFileSync(go, "");
    stop.trigger();
    await done.catch(() => {});
  }
});
