/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A drain that comes before a build Run's agent started: during its checkout
// (the Run is preserved with its kept record and end key, never settled
// failed), during its first renewal (the Run is marked to begin again, never
// settled as interrupted), and while the worker's pass waits for the server
// (the worker does not wait for it). Each time the worker exits within
// seconds, and a second worker on the same state delivers the Run with the
// kept end key.

import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Harness } from "./harness.ts";
import { endsOf } from "./runner-resume-support.ts";
import { agent } from "./runner-support.ts";
import { sniffer } from "./sniffer-support.ts";
import {
  accept,
  claims,
  drafted,
  drainedId,
  type Json,
  keptRuns,
  linesOf,
  pointWorker,
  requestDrain,
  until,
  worker,
} from "./worker-drain-support.ts";
import { setup, team } from "./worker-team-support.ts";

setDefaultTimeout(300_000);

const path = process.env.PATH;
afterEach(() => {
  process.env.PATH = path;
});

/** Project shop with stream-json agents, one Request accepted; its build agent waits for `go`. */
async function building(h: Harness): Promise<void> {
  const origin = await setup(h, { stream: true });
  await team(h, "shop", origin, true);
  const rev = await drafted(h, "one");
  agent(
    h.dir,
    "build",
    [
      `echo start >> '${h.dir}/builds.log'`,
      "i=0",
      `while [ ! -f '${h.dir}/go' ] && [ $i -lt 1200 ]; do sleep 0.05; i=$((i+1)); done`,
      "printf 'worker acceptance\\n' > delivered.txt",
    ].join("\n"),
  );
  await accept(h, "one", rev);
}

/**
 * A `git` first on PATH that holds the first call on a Run's checkout (its
 * `agent/tree`) once `slow` exists: it notes `in-git` and waits for `go-git`.
 */
function slowGit(h: Harness): void {
  const real = Bun.which("git");
  if (real === null) throw new Error("no git");
  const bin = join(h.dir, "slow-bin");
  mkdirSync(bin, { recursive: true });
  const d = h.dir;
  writeFileSync(
    join(bin, "git"),
    [
      "#!/bin/sh",
      'case "$*" in',
      "  *agent/tree*)",
      `    if [ -f '${d}/slow' ]; then`,
      `      /bin/rm -f '${d}/slow'; /usr/bin/touch '${d}/in-git'`,
      `      while [ ! -f '${d}/go-git' ]; do /bin/sleep 0.05; done`,
      "    fi ;;",
      "esac",
      `exec '${real}' "$@"`,
      "",
    ].join("\n"),
  );
  chmodSync(join(bin, "git"), 0o755);
  process.env.PATH = `${bin}:${path ?? ""}`;
}

/** The second worker delivers Run `id` with the end key of its kept record `k`; the agent starts once. */
async function delivered(h: Harness, s: ReturnType<typeof sniffer>, id: string, k: Json) {
  const w2 = worker(h);
  try {
    await until("the build agent", () => linesOf(join(h.dir, "builds.log")).length > 0, 120_000);
    writeFileSync(join(h.dir, "go"), "");
    const mine = () => endsOf(s.requests()).filter(([p]) => p.includes(`/runs/${id}/end`));
    await until("the end of the Run", () => mine().length > 0, 120_000);
    const [, end] = mine()[0] as [string, Json];
    expect(end.failed).toBeUndefined();
    expect(end.key).toBe(k.end_key);
    expect((end.result as Json).head_sha).toBeString();
    expect(linesOf(join(h.dir, "builds.log"))).toEqual(["start"]);
  } finally {
    w2.stop.trigger();
    await w2.done.catch(() => {});
  }
}

test("a drain during a build Run's checkout preserves it with its end key; it is not settled failed", async () => {
  const h = await Harness.start();
  await building(h);
  slowGit(h);
  writeFileSync(join(h.dir, "slow"), "");
  const s = sniffer(h.srv.url);
  const server = pointWorker(h, s.url);
  const w1 = worker(h);
  try {
    await until("the checkout", () => existsSync(join(h.dir, "in-git")));
    const asked = requestDrain(h);
    // The lane hands over while the checkout is held: its Job is let go before any agent.
    await until("the drain", () => w1.said().includes("draining:"), 5_000);
    await Bun.sleep(500);
    writeFileSync(join(h.dir, "go-git"), "");
    await Promise.race([w1.done, Bun.sleep(10_000)]);
    expect(w1.ended()).toBe(true);
    expect(Date.now() - asked).toBeLessThan(10_000);
    const id = drainedId(w1.said(), "preserved", "build");
    // No end was sent, the kept record has none, and no agent started.
    expect(s.since(asked).filter((l) => l.includes(`/runs/${id}/end`))).toEqual([]);
    const k = keptRuns(h).get(id);
    expect(k?.end).toBeNull();
    expect(existsSync(join(h.dir, "builds.log"))).toBe(false);
    await delivered(h, s, id, k as Json);
  } finally {
    writeFileSync(join(h.dir, "go-git"), "");
    writeFileSync(join(h.dir, "go"), "");
    w1.stop.trigger();
    await w1.done.catch(() => {});
    pointWorker(h, server);
    s.stop();
  }
});

test("a drain during a fresh build Run's first renewal marks it to begin again", async () => {
  const h = await Harness.start();
  await building(h);
  const s = sniffer(h.srv.url);
  const server = pointWorker(h, s.url);
  s.hold("/renew HTTP");
  const w1 = worker(h);
  try {
    await until("the first renewal", () => s.holding());
    const asked = requestDrain(h);
    await Promise.race([w1.done, Bun.sleep(10_000)]);
    expect(w1.ended()).toBe(true);
    expect(Date.now() - asked).toBeLessThan(10_000);
    const id = drainedId(w1.said(), "preserved", "build");
    const k = keptRuns(h).get(id);
    expect(k?.end).toBeNull();
    expect(k?.restart).toBe(true);
    expect(existsSync(join(h.dir, "builds.log"))).toBe(false);
    s.release();
    await delivered(h, s, id, k as Json);
  } finally {
    s.release();
    writeFileSync(join(h.dir, "go"), "");
    w1.stop.trigger();
    await w1.done.catch(() => {});
    pointWorker(h, server);
    s.stop();
  }
});

test("a drain while the worker's pass waits for the server is not held up by it", async () => {
  const h = await Harness.start();
  await building(h);
  const s = sniffer(h.srv.url);
  const server = pointWorker(h, s.url);
  s.hold("PUT /v1/worker/report");
  const w = worker(h);
  try {
    await until("the report", () => s.holding());
    const asked = requestDrain(h);
    await Promise.race([w.done, Bun.sleep(10_000)]);
    expect(w.ended()).toBe(true);
    expect(Date.now() - asked).toBeLessThan(10_000);
    expect(w.said()).toContain("draining ended: 0 Runs");
    expect(claims(s.since(0))).toEqual([]);
  } finally {
    s.release();
    w.stop.trigger();
    await w.done.catch(() => {});
    pointWorker(h, server);
    s.stop();
  }
});
