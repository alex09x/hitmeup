/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The worker under a drain, with real Runs: a build is in progress, the drain
// request arrives, a Ticket that becomes ready afterwards is not taken, the
// build reaches its end and its result is written to the server, and
// runWorker returns after its two log lines.

import { expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Stop } from "../src/host-stop.ts";
import type { Env } from "../src/index.ts";
import { REQUEST_FILE } from "../src/worker-drain.ts";
import { runWorker } from "../src/worker-schedule.ts";
import { persist } from "../src/worker-state.ts";
import { Harness } from "./harness.ts";
import { ok } from "./hosting.ts";
import { agent } from "./runner-support.ts";
import { setup, show, step, team } from "./worker-team-support.ts";

setDefaultTimeout(240_000);

type Json = Record<string, unknown>;
const runsOf = (t: Json) => (t.runs as Json[] | undefined) ?? [];

/** A Request planned by the worker; its draft's rev. */
async function drafted(h: Harness, code: string): Promise<string> {
  await ok(h, ["-p", "shop", "request", "new", "#dev", "Deliver one file", "--code", code]);
  let draft: Json = {};
  for (let i = 0; i < 30; i++) {
    await step(h);
    draft = await show(h, "shop", "request", code);
    if ((draft.shape as Json | undefined)?.status === "draft") break;
  }
  expect((draft.shape as Json).status).toBe("draft");
  return String(draft.rev);
}

const accept = (h: Harness, code: string, rev: string) =>
  ok(h, ["-p", "shop", "request", "move", code, "building", "--if-rev", rev]);

async function until(what: string, f: () => boolean, ms = 60_000): Promise<void> {
  const end = Date.now() + ms;
  while (!f()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await Bun.sleep(50);
  }
}

test("drain with real Runs: the build ends and is recorded, the new ready Ticket is left", async () => {
  const h = await Harness.start();
  const origin = await setup(h);
  const log = join(h.dir, "builds.log");
  const go = join(h.dir, "go");
  agent(
    h.dir,
    "build",
    `echo start >> '${log}'\nwhile ! test -e '${go}'; do sleep 0.1; done\nprintf 'worker acceptance\\n' > delivered.txt`,
  );
  await team(h, "shop", origin, true);
  const first = await drafted(h, "one");
  const second = await drafted(h, "two");
  await accept(h, "one", first);

  const said: string[] = [];
  const env: Env = {
    ...h.env(h.vars),
    out: (s) => said.push(s),
    err: (s) => said.push(s),
    sleep: (ms) => Bun.sleep(Math.min(ms, 200)),
  };
  const stop = new Stop(false);
  const done = runWorker(env, false, false, stop);
  const started = () =>
    existsSync(log) ? readFileSync(log, "utf8").split("\n").filter(Boolean) : [];
  try {
    await until("the build to start", () => started().length === 1);
    const request = JSON.stringify({ pid: process.pid, requested: new Date().toISOString() });
    persist(h.configDir(), REQUEST_FILE, request);
    await until("the drain to be noticed", () => said.join("").includes("draining:"));
    expect(stop.isDraining).toBe(true);
    // A Ticket becomes ready during the drain, and a second request changes nothing.
    await accept(h, "two", second);
    persist(h.configDir(), REQUEST_FILE, request);
    await Bun.sleep(2500);
    expect(started()).toEqual(["start"]);
    expect(runsOf(await show(h, "shop", "ticket", "two#1"))).toEqual([]);
    // The build is still in progress: the worker has not returned.
    let returned = false;
    void done.then(() => {
      returned = true;
    });
    await Bun.sleep(100);
    expect(returned).toBe(false);
    writeFileSync(go, "");
    await done;
  } finally {
    writeFileSync(go, "");
    stop.trigger();
    await done.catch(() => {});
  }
  const text = said.join("");
  expect(text.split("\n").filter((l) => l.startsWith("draining:"))).toHaveLength(1);
  expect(text.split("\n").filter((l) => l.startsWith("draining ended:"))).toHaveLength(1);
  // The Run in progress ended normally and its result is on the server.
  const build = runsOf(await show(h, "shop", "ticket", "one#1")).find(
    (r) => r.purpose === "build",
  ) as Json;
  expect(build).toBeDefined();
  expect(typeof build.head_sha).toBe("string");
  // Nothing new was started: no review of it, no build of the other Ticket.
  expect(runsOf(await show(h, "shop", "ticket", "one#1")).map((r) => r.purpose)).toEqual(["build"]);
  expect(runsOf(await show(h, "shop", "ticket", "two#1"))).toEqual([]);
  expect(started()).toEqual(["start"]);
});
