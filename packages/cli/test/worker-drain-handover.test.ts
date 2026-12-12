/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A rollout with a build Run in flight whose agent runs detached (a
// stream-json agent of the catalog): the drain hands it over and the worker
// exits within seconds while the agent runs on; the kept Run record and the
// handover record stay; a second worker on the same config and state adopts
// the agent, and once it finishes delivers its commit with the kept end key.
// SIGTERM and SIGINT still stop the worker at once and kill the agent's group,
// a child the agent started in it too.

import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Stop } from "../src/host-stop.ts";
import { Harness } from "./harness.ts";
import { alive } from "./runner-preserve-support.ts";
import { endsOf } from "./runner-resume-support.ts";
import { agent, git } from "./runner-support.ts";
import { sniffer } from "./sniffer-support.ts";
import {
  accept,
  claims,
  drafted,
  drainedId,
  handoverRecords,
  type Json,
  keptRuns,
  linesOf,
  pointWorker,
  requestDrain,
  runsOf,
  until,
  worker,
} from "./worker-drain-support.ts";
import { setup, show, team } from "./worker-team-support.ts";

setDefaultTimeout(300_000);

/** The agents the tests started: killed when a test ends. */
const pids: number[] = [];
afterEach(() => {
  for (const p of pids.splice(0)) {
    try {
      process.kill(p, "SIGKILL");
    } catch {
      // Gone already.
    }
  }
});

/**
 * The build agent: notes its start and pid, then works for up to 60 seconds,
 * until `go`. With `child`, it first starts a child of its own process group
 * that sleeps 60 seconds, and notes its pid.
 */
const slowBuild = (h: Harness, child = false) =>
  agent(
    h.dir,
    "build",
    [
      `echo start >> '${h.dir}/builds.log'`,
      ...(child ? [`sleep 60 &`, `echo $! > '${h.dir}/child.pid'`] : []),
      `echo $$ > '${h.dir}/build.pid'`,
      "i=0",
      `while [ ! -f '${h.dir}/go' ] && [ $i -lt 1200 ]; do sleep 0.05; i=$((i+1)); done`,
      "printf 'worker acceptance\\n' > delivered.txt",
    ].join("\n"),
  );

/** Project shop with stream-json agents, one Request accepted, and the build agent held. */
async function building(h: Harness, child = false): Promise<string> {
  const origin = await setup(h, { stream: true });
  await team(h, "shop", origin, true);
  const rev = await drafted(h, "one");
  slowBuild(h, child);
  await accept(h, "one", rev);
  return origin;
}

/** The pid the agent noted in `name` once it has (`build.pid`: the build agent's own). */
async function started(h: Harness, name = "build.pid"): Promise<number> {
  const file = join(h.dir, name);
  await until(
    `the pid in ${name}`,
    () => existsSync(file) && readFileSync(file, "utf8").trim() !== "",
  );
  const pid = Number(readFileSync(file, "utf8").trim());
  pids.push(pid);
  return pid;
}

test("a drain hands over a build Run in flight, the worker exits at once, and a second worker delivers it with the kept end key", async () => {
  const h = await Harness.start();
  const origin = await building(h);
  const s = sniffer(h.srv.url);
  const server = pointWorker(h, s.url);
  const w1 = worker(h);
  try {
    const pid = await started(h);
    const asked = requestDrain(h);
    await Promise.race([w1.done, Bun.sleep(10_000)]);
    // c1: the worker exits within 10 seconds of the request, while the agent (60 s of work) runs on.
    expect(w1.ended()).toBe(true);
    expect(Date.now() - asked).toBeLessThan(10_000);
    expect(alive(pid)).toBe(true);
    const id = drainedId(w1.said(), "handed over", "build");
    expect(w1.said()).toContain(`handed over: ${id} (build shop/builder)\n`);
    expect(w1.said()).toContain("draining ended: 1 Runs handed over, preserved or stopped");
    // c2: the kept Run record is still on disk, with no end.
    const k = keptRuns(h).get(id);
    expect(k).toBeDefined();
    expect(k?.end).toBeNull();
    // c3: the handover record names the Run and its agent.
    const recs = handoverRecords(h).filter(([, r]) => r.run === id);
    expect(recs).toHaveLength(1);
    // The claim was renewed once more, just before the worker let the Run go; nothing was claimed.
    const after = s.since(asked);
    expect(after.some((l) => l.includes(`/runs/${id}/renew `))).toBe(true);
    expect(claims(after)).toEqual([]);
    expect(after.filter((l) => l.includes(`/runs/${id}/end`))).toEqual([]);
    // c14: no agent started after the request.
    expect(linesOf(join(h.dir, "builds.log"))).toEqual(["start"]);

    // c4: a second worker on the same config and state adopts the agent and, once it
    // finishes, delivers the Run's commit.
    const w2 = worker(h);
    try {
      await until("the adoption", () => w2.said().includes("its agent is adopted in its folder"));
      expect(alive(pid)).toBe(true);
      writeFileSync(join(h.dir, "go"), "");
      const mine = () => endsOf(s.requests()).filter(([p]) => p.includes(`/runs/${id}/end`));
      await until("the end of the Run", () => mine().length > 0, 120_000);
      const [, end] = mine()[0] as [string, Json];
      expect(end.failed).toBeUndefined();
      // c5: its end carries the end key of the kept record.
      expect(end.key).toBe(k?.end_key);
      const head = String((end.result as Json).head_sha);
      expect(git(h.dir, ["--git-dir", origin, "show", `${head}:delivered.txt`])).toBe(
        "worker acceptance",
      );
      const build = runsOf(await show(h, "shop", "ticket", "one#1")).find((r) => r.id === id);
      expect(build?.head_sha).toBe(head);
      // The agent was adopted, never started again.
      expect(linesOf(join(h.dir, "builds.log"))).toEqual(["start"]);
    } finally {
      w2.stop.trigger();
      await w2.done.catch(() => {});
    }
  } finally {
    writeFileSync(join(h.dir, "go"), "");
    w1.stop.trigger();
    await w1.done.catch(() => {});
    pointWorker(h, server);
    s.stop();
  }
});

/** The process group of `pid`, as `ps` reads it. */
const groupOf = (pid: number): string =>
  new TextDecoder().decode(Bun.spawnSync(["ps", "-o", "pgid=", "-p", String(pid)]).stdout).trim();

for (const signal of ["SIGTERM", "SIGINT"] as const) {
  test(`${signal} still stops the worker at once and kills the agent's process group`, async () => {
    const h = await Harness.start();
    await building(h, true);
    // The worker listens to the signals as `hmu worker run` does.
    const w = worker(h, new Stop(true));
    try {
      const pid = await started(h);
      const child = await started(h, "child.pid");
      // The agent's child runs in the agent's process group.
      expect(groupOf(child)).not.toBe("");
      expect(groupOf(child)).toBe(groupOf(pid));
      const at = Date.now();
      // A real signal to this process, as the service manager or a terminal sends it.
      process.kill(process.pid, signal);
      await Promise.race([w.done, Bun.sleep(15_000)]);
      // c18: stopped at once, not drained: no Run is handed over or preserved.
      expect(w.ended()).toBe(true);
      expect(Date.now() - at).toBeLessThan(15_000);
      expect(w.said()).not.toContain("handed over:");
      expect(w.said()).not.toContain("preserved:");
      expect(w.said()).not.toContain("draining");
      // The agent and the child of its group are gone, well before their 60 seconds.
      await until("the agent's end", () => !alive(pid), 10_000);
      await until("the end of the agent's child", () => !alive(child), 10_000);
      expect(Date.now() - at).toBeLessThan(30_000);
    } finally {
      writeFileSync(join(h.dir, "go"), "");
      w.stop.trigger();
      await w.done.catch(() => {});
      w.stop[Symbol.dispose]();
    }
  });
}
