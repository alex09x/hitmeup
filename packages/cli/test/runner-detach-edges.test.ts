/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The edges of the detached agent: an agent that ends between two looks of a
// waiter, a record that cannot be written, the check before a group is
// signalled, and a preserve that finds the agent already ended
// (runner-detach.ts, runner-handover.ts).

import { afterAll, describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { killGroup } from "../src/host-run.ts";
import { launch, watch } from "../src/runner-detach.ts";
import {
  agentDir,
  type Envelope,
  type Handover,
  inspect,
  ours,
  processStart,
  RECORD_FILE,
  readRecord,
} from "../src/runner-handover.ts";
import { InfrastructureFailure } from "../src/runner-infrastructure.ts";
import { alive, groups, pidIn, released, setup, sh, until } from "./detach-helpers.ts";

afterAll(() => {
  for (const g of groups) killGroup(g);
});

const gateDir = () => mkdtempSync(join(tmpdir(), "hmu-gate-"));
const WAIT = 'while [ ! -e "$G" ]; do sleep 0.02; done';
/** Release an agent that waits for a gate, open the gate and wait until it has ended. */
async function endedAfterRelease(script: string, timeoutMs: number, max?: number) {
  const gate = join(gateDir(), "go");
  const r = await released(sh(`${WAIT}; ${script}`), timeoutMs, {
    env: [["G", gate]],
    ...(max !== undefined ? { max } : {}),
  });
  return { r, open: () => writeFileSync(gate, "") };
}

describe("an agent that ends between two looks of the waiter", () => {
  test("over the output limit is stopped, not accepted with its status", async () => {
    const s = setup({ max: 1000 });
    const done = await s.job.agent(
      sh("head -c 5000 /dev/zero | tr '\\0' x >&2"),
      s.cwd,
      undefined,
      20_000,
      [],
    );
    expect(done.stopped).toBe("sh wrote more than 1000 bytes and was stopped");
    expect(done.err.length).toBeLessThanOrEqual(1000);
  });

  test("over the output limit is stopped when it is adopted after it ended", async () => {
    const { r, open } = await endedAfterRelease(
      "head -c 5000 /dev/zero | tr '\\0' x",
      60_000,
      1000,
    );
    open();
    await until("the agent to end", () => existsSync(r.rec.files.exit));
    const done = await r.make().adopt(r.rec);
    expect(done.stopped).toBe("sh wrote more than 1000 bytes and was stopped");
    expect(done.ok()).toBe(false);
  });

  test("past its deadline is stopped with the time-limit text, not accepted", async () => {
    const { r, open } = await endedAfterRelease("exit 0", 1000);
    await until("the deadline", () => Date.now() > r.rec.deadline + 50);
    open();
    await until("the agent to end", () => existsSync(r.rec.files.exit));
    const done = await r.make().adopt(r.rec);
    expect(done.stopped).toBe("sh ran longer than 1 s and was stopped");
  });

  test("within its deadline is adopted with its status, even when looked at later", async () => {
    const { r, open } = await endedAfterRelease("echo hi; exit 5", 1500);
    open();
    await until("the agent to end", () => existsSync(r.rec.files.exit));
    await until("the deadline", () => Date.now() > r.rec.deadline + 50);
    const done = await r.make().adopt(r.rec);
    expect([done.exit, done.stopped, done.out]).toEqual([5, undefined, "hi\n"]);
  });
});

describe("launch", () => {
  test("names an agent that ends before anyone looks at it", () => {
    for (let i = 0; i < 20; i++) {
      const dir = gateDir();
      const got = launch(
        { argv: ["true"], cwd: dir, timeoutMs: 20_000, maxOutput: 1000 },
        { run: "R1", kind: "none", dir: join(dir, "agent"), stdout: join(dir, "agent", "o") },
      );
      expect("format" in got).toBe(true);
    }
  });

  test("does not leave an agent running whose record cannot be written", async () => {
    const s = setup();
    // The record's own place is taken by a folder with something in it.
    mkdirSync(join(agentDir(s.cwd), RECORD_FILE, "x"), { recursive: true });
    const pidfile = join(s.state, "pid");
    const run = s.job.agent(sh('echo $$ > "$P"; sleep 60'), s.cwd, undefined, 60_000, [
      ["P", pidfile],
    ]);
    await expect(run).rejects.toBeInstanceOf(InfrastructureFailure);
    await expect(run).rejects.toThrow("the handover record was not written");
    expect(readRecord(s.record)).toBeUndefined();
    await Bun.sleep(300);
    if (existsSync(pidfile)) expect(alive(pidIn(pidfile))).toBe(false);
  });
});

describe("the check before a group is signalled", () => {
  const envelope = (pid: number, start: string): Envelope => ({
    format: 1,
    run: "R1",
    pid,
    pgid: pid,
    start,
  });

  test("a live process of another identity is not ours, the same one is", async () => {
    const other = spawn("sleep", ["60"], { detached: true, stdio: "ignore" });
    other.unref();
    const pid = other.pid as number;
    groups.push(pid);
    await until("the process", () => alive(pid));
    const start = processStart(pid) as string;
    expect(ours(envelope(pid, start))).toBe(true);
    expect(ours(envelope(pid, `${start} but later`))).toBe(false);
    expect(inspect(pid)).toEqual({ kind: "found", start, zombie: false });
  });

  test("a pid with no process is gone, and what is left of its group is ours", async () => {
    const short = spawn("true", [], { detached: true, stdio: "ignore" });
    const pid = short.pid as number;
    await new Promise((r) => short.on("exit", r));
    await until("the pid to be gone", () => inspect(pid).kind === "gone");
    expect(ours(envelope(pid, "any"))).toBe(true);
  });
});

describe("a preserve of a detached agent", () => {
  /** Launch `script` detached; the record that names it. */
  function started(script: string, timeoutMs = 20_000): Handover {
    const dir = gateDir();
    const got = launch(
      { argv: sh(script), cwd: dir, timeoutMs, maxOutput: 1000 },
      { run: "R1", kind: "none", dir: join(dir, "agent"), stdout: join(dir, "agent", "o") },
    );
    if (!("format" in got)) throw new Error(`not started: ${got.stopped}`);
    groups.push(got.pgid);
    return got;
  }
  /** Wait, without letting the waiter poll, until the agent of `rec` has written its status. */
  function endedUnseen(rec: Handover): void {
    const t = Date.now();
    for (;;) {
      try {
        if (readFileSync(rec.files.exit, "utf8").trim() !== "") return;
      } catch {
        // Not written yet.
      }
      if (Date.now() - t > 20_000) throw new Error("the agent never ended");
      Bun.sleepSync(5);
    }
  }

  test("that comes after the agent ended and before the waiter looked takes its exit", async () => {
    const gate = join(gateDir(), "go");
    const rec = started(`while [ ! -e '${gate}' ]; do sleep 0.02; done; echo done; exit 0`);
    let cancel: (why: string) => void = () => {};
    const done = watch(rec, {
      cancel: new Promise<string>((r) => {
        cancel = r;
      }),
      release: new Promise<void>(() => {}),
      gentle: () => true,
    });
    // The waiter's timer cannot run while this waits: the preserve comes before its next look.
    writeFileSync(gate, "");
    endedUnseen(rec);
    cancel("preserved");
    const d = await done;
    expect([d.exit, d.stopped, d.out]).toEqual([0, undefined, "done\n"]);
    expect(d.ok()).toBe(true);
  });

  test("of an agent still at work stops it", async () => {
    const rec = started("sleep 60");
    let cancel: (why: string) => void = () => {};
    const done = watch(rec, {
      cancel: new Promise<string>((r) => {
        cancel = r;
      }),
      release: new Promise<void>(() => {}),
      gentle: () => true,
    });
    cancel("preserved");
    const d = await done;
    expect(d.stopped).toBe("preserved");
    expect(d.ok()).toBe(false);
  });
});
