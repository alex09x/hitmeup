/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// With a real server: a draining worker with a lane named
// 'group-releases PROJECT GROUP' makes the Board of the project show the
// `worker_draining` blocker naming that hold; once the lane ended and the
// worker exited, the blocker is gone.

import { expect, setDefaultTimeout, test } from "bun:test";
import { Stop } from "../src/host-stop.ts";
import type { Env } from "../src/index.ts";
import { Lanes, runWorker } from "../src/worker-schedule.ts";
import { Harness } from "./harness.ts";
import { team, setup as teamSetup, web } from "./worker-team-support.ts";

setDefaultTimeout(240_000);

type Blocker = { kind: string; text: string };

const blockers = async (h: Harness): Promise<Blocker[]> =>
  ((await web(h, "GET", "/v1/projects/shop/board")).blockers ?? []) as Blocker[];

async function until(what: string, cond: () => Promise<boolean> | boolean, ms = 15_000) {
  const end = Date.now() + ms;
  while (!(await cond())) {
    if (Date.now() > end) throw new Error(`timed out waiting for: ${what}`);
    await Bun.sleep(50);
  }
}

test("c2: the Board names the draining worker and the lane that holds it, and nothing once it ended", async () => {
  const h = await Harness.start();
  const origin = await teamSetup(h);
  await team(h, "shop", origin, true);
  const lanes = new Lanes();
  const stop = new Stop(false);
  const env: Env = { ...h.env(h.vars), out: () => {}, err: () => {} };
  const done = runWorker(env, false, false, stop, lanes, undefined, {
    intervalMs: 60_000,
    timeoutMs: 5000,
  });
  let release: () => void = () => {};
  const gate = new Promise<void>((r) => {
    release = r;
  });
  try {
    await until("a full report", () => lanes.lastReport !== undefined);
    lanes.spawn("shop/releaser\u00000", undefined, () => gate);
    lanes.name("shop/releaser\u00000", "group-releases shop G1");
    expect((await blockers(h)).filter((b) => b.kind === "worker_draining")).toEqual([]);
    stop.drain();
    await until("the blocker", async () =>
      (await blockers(h)).some(
        (b) => b.kind === "worker_draining" && b.text.includes("waits for: group-releases shop G1"),
      ),
    );
    release();
    await Promise.race([done, Bun.sleep(15_000)]);
    expect((await blockers(h)).filter((b) => b.kind === "worker_draining")).toEqual([]);
  } finally {
    release();
    stop.trigger();
    await done.catch(() => {});
  }
});
