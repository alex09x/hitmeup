/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// While a release agent holds a drain, the release lane is named by its group:
// `hmu worker drain` prints `still running: group-releases PROJECT GROUP`, the
// lane of `hmu worker status` carries the same name, and once the grace is
// over the worker log says the release was interrupted by the drain.

import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Client } from "@hitmeup/client";
import type { Env } from "../src/env.ts";
import { Stop } from "../src/host-stop.ts";
import { laneList, writeStatus } from "../src/worker-drain.ts";
import { workerDrain } from "../src/worker-drain-cmd.ts";
import { runGroupReleases } from "../src/worker-group-release-run.ts";
import { Lanes } from "../src/worker-lane-set.ts";
import { lockWorker } from "../src/worker-state.ts";

const made: string[] = [];
afterEach(() => {
  for (const d of made.splice(0)) rmSync(d, { recursive: true, force: true });
});

const JOB = {
  project: "shop",
  project_id: "P1",
  code: "g7",
  branch: "hmu/group/g7",
  merge_sha: null,
  pr_url: null,
  attempt: 1,
  requests: [],
  issues: [],
  steps: [],
  rules: { revision: 1, text: "Tag it.", keys: [] },
};

const client = {
  async call(_m: string, path: string) {
    if (path === "/v1/worker/group-release-jobs") return { items: [JOB] };
    return { applied: true, state: "releasing" };
  },
} as unknown as Client;

/** An env whose sleeps run `step` (the test worker's life). */
function env(c: string, out: string[], step: (n: number) => void): Env {
  let t = 0;
  let n = 0;
  return {
    configDir: c,
    out: (x) => out.push(x),
    err: (x) => out.push(x),
    write: () => {},
    var: () => undefined,
    openUrl: () => false,
    sleep: async () => {
      t += 1000;
      step(++n);
    },
    hostname: "box",
    prompt: () => undefined,
    now: () => t,
  };
}

test("c11: the draining release lane is named by its group in drain and status, and the log says it was interrupted", async () => {
  const c = mkdtempSync(join(tmpdir(), "hmu-release-name-"));
  made.push(c);
  const lanes = new Lanes();
  const stop = new Stop(false);
  const key = "group-releases\0";
  const log: string[] = [];
  let started: () => void = () => {};
  const running = new Promise<void>((r) => {
    started = r;
  });
  lanes.spawn(key, undefined, async () => {
    await runGroupReleases(
      client,
      c,
      () => undefined,
      stop,
      (l) => log.push(l),
      {
        bounds: { graceMs: 300, cancelWaitMs: 50, reportMs: 50 },
        resolve: async (j) => j,
        named: (id) => lanes.name(key, id),
        agent: (_p, _t, cancel) => {
          started();
          return cancel.then((why) => ({ text: "", failed: why }));
        },
      },
    );
  });
  await running;
  stop.drain();
  // What the worker's snapshot lists, for `hmu worker status` and `hmu worker drain`.
  const listed = laneList(lanes.busy.keys(), lanes.named, () => undefined);
  expect(listed).toEqual([{ role: "group-releases", address: "", id: "shop g7" }]);
  const lock = lockWorker(c);
  writeStatus(c, {
    pid: process.pid,
    draining: true,
    started: new Date().toISOString(),
    lanes: listed,
  });
  const out: string[] = [];
  await workerDrain(
    env(c, out, (n) => {
      if (n === 2) lock.close();
    }),
    { wait: true },
  );
  expect(out.join("")).toContain("still running: group-releases shop g7\n");
  await lanes.settleAll();
  expect(log.join("\n")).toContain(
    "the release of shop g7 was interrupted by the drain and will continue after the restart",
  );
  expect(lanes.named.size).toBe(0);
});
