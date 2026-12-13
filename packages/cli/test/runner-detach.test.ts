/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// An agent that can outlive the worker (runner-exec.ts launch/watch,
// runner-handover.ts, Job.agent / Job.adopt / Job.release): ordinary outcomes
// keep their Done, and a record names the agent for the next worker.

import { afterAll, describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { killGroup } from "../src/host-run.ts";
import { HANDED_OVER } from "../src/runner-detach.ts";
import { Git } from "../src/runner-git.ts";
import {
  agentDir,
  FORMAT,
  type Handover,
  processStart,
  RECORD_FILE,
  readEnvelope,
  readRecord,
} from "../src/runner-handover.ts";
import { InfrastructureFailure } from "../src/runner-infrastructure.ts";
import { clean } from "../src/runner-place.ts";
import { alive, config, groups, pidIn, released, setup, sh, until } from "./detach-helpers.ts";

afterAll(() => {
  for (const g of groups) killGroup(g);
});

describe("Job.agent keeps its Done", () => {
  test("c1 returns the agent's exit code", async () => {
    const s = setup();
    const done = await s.job.agent(sh("exit 3"), s.cwd, undefined, 20_000, []);
    expect([done.exit, done.stopped, done.ok()]).toEqual([3, undefined, false]);
    const ok = setup();
    expect((await ok.job.agent(sh("exit 0"), ok.cwd, undefined, 20_000, [])).ok()).toBe(true);
  });

  test("c2 returns the agent's stdout and stderr", async () => {
    const s = setup();
    const done = await s.job.agent(
      sh('echo out; echo err >&2; cat; echo "$GREETING"'),
      s.cwd,
      "from stdin\n",
      20_000,
      [["GREETING", "hello"]],
    );
    expect([done.out, done.err, done.exit]).toEqual(["out\nfrom stdin\nhello\n", "err\n", 0]);
  });

  test("c3 a timeout stops the agent's whole group with the usual text", async () => {
    const s = setup();
    const pidfile = join(s.state, "pid");
    const done = await s.job.agent(sh('sleep 60 & echo $! > "$P"; wait'), s.cwd, undefined, 1500, [
      ["P", pidfile],
    ]);
    expect(done.stopped).toBe("sh ran longer than 1 s and was stopped");
    const child = pidIn(pidfile);
    const rec = readRecord(s.record) as Handover;
    await until("the group to end", () => !alive(child) && !alive(rec.pid));
  });

  test("c4 the output limit still stops the agent", async () => {
    const s = setup({ max: 1000 });
    const done = await s.job.agent(
      sh("while :; do echo xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx; sleep 0.01; done"),
      s.cwd,
      undefined,
      20_000,
      [],
    );
    expect(done.stopped).toBe("sh wrote more than 1000 bytes and was stopped");
    const rec = readRecord(s.record) as Handover;
    await until("the agent to end", () => !alive(rec.pid));
  });

  test("c5 a cancel kills the agent's whole group", async () => {
    let cancel: (why: string) => void = () => {};
    const s = setup({
      cancel: new Promise<string>((r) => {
        cancel = r;
      }),
    });
    const pidfile = join(s.state, "pid");
    const run = s.job.agent(sh('sleep 60 & echo $! > "$P"; wait'), s.cwd, undefined, 60_000, [
      ["P", pidfile],
    ]);
    await until("the agent", () => existsSync(pidfile) && existsSync(s.record));
    const child = pidIn(pidfile);
    expect(alive(child)).toBe(true);
    cancel("the Run was cancelled");
    const done = await run;
    expect(done.stopped).toBe("the Run was cancelled");
    const rec = readRecord(s.record) as Handover;
    await until("the group to end", () => !alive(child) && !alive(rec.pid));
  });

  test("a missing program interrupts the Run with a startup reason", async () => {
    const s = setup();
    const run = s.job.agent(["/no/such/agent"], s.cwd, undefined, 20_000, []);
    await expect(run).rejects.toBeInstanceOf(InfrastructureFailure);
    await expect(run).rejects.toThrow("cannot start /no/such/agent");
  });
});

describe("a released agent", () => {
  test("c6 is still alive after the waiter is released", async () => {
    const r = await released(sh("sleep 30"));
    expect(r.gone.stopped).toBe(HANDED_OVER);
    await Bun.sleep(300);
    expect(alive(r.rec.pid)).toBe(true);
    expect(processStart(r.rec.pid)).toBe(r.rec.start);
    killGroup(r.rec.pgid);
  });

  test("c7 is adopted by a fresh Job built from the record, with the agent's exit status", async () => {
    const r = await released(sh("echo first; sleep 1; echo second; echo oops >&2; exit 4"));
    const fresh = r.make();
    const done = await fresh.adopt(readRecord(r.record) as Handover);
    expect([done.exit, done.stopped, done.ok()]).toEqual([4, undefined, false]);
    expect(done.secs).toBeGreaterThan(0.9);
  });

  test("c8 gives the full output, including what was written before the release", async () => {
    // The first line is on disk before the release; the second waits for a gate opened after it.
    const gate = join(mkdtempSync(join(tmpdir(), "hmu-gate-")), "go");
    const r = await released(
      sh('echo first; echo oops >&2; while [ ! -e "$G" ]; do sleep 0.02; done; echo second'),
      60_000,
      {
        env: [["G", gate]],
        ready: (s) => {
          const out = join(agentDir(s.cwd), "stdout.txt");
          return existsSync(out) && readFileSync(out, "utf8") === "first\n";
        },
      },
    );
    expect(r.gone.stopped).toBe(HANDED_OVER);
    expect(readFileSync(r.rec.files.stdout, "utf8")).toBe("first\n");
    writeFileSync(gate, "");
    const done = await r.make().adopt(readRecord(r.record) as Handover);
    expect([done.out, done.err, done.exit]).toEqual(["first\nsecond\n", "oops\n", 0]);
  });

  test("c9 adoption enforces the original deadline", async () => {
    const r = await released(sh("sleep 30"), 1000);
    await until("the deadline", () => Date.now() > r.rec.deadline);
    const t = Date.now();
    const done = await r.make().adopt(r.rec);
    expect(done.stopped).toBe("sh ran longer than 1 s and was stopped");
    expect(Date.now() - t).toBeLessThan(2000);
    await until("the group to end", () => !alive(r.rec.pid));
  });

  test("c10 an agent whose pid is gone with no exit file gives a failed Done", async () => {
    const r = await released(sh("sleep 30"));
    killGroup(r.rec.pgid);
    await until("the agent to end", () => !alive(r.rec.pid));
    expect(existsSync(r.rec.files.exit)).toBe(false);
    const t = Date.now();
    const done = await r.make().adopt(r.rec);
    expect([done.ok(), done.exit]).toEqual([false, undefined]);
    expect(done.why("sh")).toBe("sh was ended by a signal");
    expect(Date.now() - t).toBeLessThan(3000);
  });
});

describe("the wrapper", () => {
  test("c11 hands argv entries with spaces, quotes and $ through unchanged", async () => {
    const s = setup();
    const odd = ["a b", "it's", 'say "hi"', "$HOME", "$(echo no)", "`id`", "a;b", "-n", "*", ""];
    const done = await s.job.agent(
      sh('for a in "$@"; do printf "[%s]" "$a"; done', ...odd),
      s.cwd,
      undefined,
      20_000,
      [],
    );
    expect(done.out).toBe(odd.map((a) => `[${a}]`).join(""));
  });
});

describe("the handover record", () => {
  test("c12 is readable only by its owner", async () => {
    const r = await released(sh("sleep 30"));
    expect(statSync(r.record).mode & 0o777).toBe(0o600);
    expect(statSync(agentDir(r.cwd)).mode & 0o077).toBe(0);
    killGroup(r.rec.pgid);
  });

  test("c13 carries a format number", async () => {
    const r = await released(sh("sleep 30"));
    const raw = JSON.parse(readFileSync(r.record, "utf8")) as Record<string, unknown>;
    expect(raw.format).toBe(FORMAT);
    expect(typeof raw.format).toBe("number");
    expect(raw).toMatchObject({ run: "R1", pid: r.rec.pid, pgid: r.rec.pgid });
    killGroup(r.rec.pgid);
  });

  test("c14 is removed with the Run's folder when the Run is forgotten", async () => {
    const r = await released(sh("sleep 30"));
    killGroup(r.rec.pgid);
    expect(existsSync(r.record)).toBe(true);
    const git = new Git(["PATH", "HOME"], { name: "Test Owner", email: "owner@example.org" });
    await clean(git, config(), r.state, r.handoff);
    expect(existsSync(r.record)).toBe(false);
    expect(existsSync(r.job.folder)).toBe(false);
  });

  test("c15 has an envelope that is read from a format the code does not know", () => {
    const dir = mkdtempSync(join(tmpdir(), "hmu-detach-"));
    const path = join(dir, RECORD_FILE);
    writeFileSync(
      path,
      JSON.stringify({
        format: 99,
        run: "R9",
        pid: 4321,
        pgid: 4320,
        start: "opaque start",
        whatever: { the: ["future", "wrote"] },
      }),
    );
    expect(readEnvelope(path)).toEqual({
      format: 99,
      run: "R9",
      pid: 4321,
      pgid: 4320,
      start: "opaque start",
    });
    expect(readRecord(path)).toBeUndefined();
    writeFileSync(path, "not json");
    expect(readEnvelope(path)).toBeUndefined();
    writeFileSync(path, JSON.stringify({ format: 99, run: "R9" }));
    expect(readEnvelope(path)).toBeUndefined();
    expect(readEnvelope(join(dir, "missing.json"))).toBeUndefined();
  });

  test("c16 the checked-in record of format 1 is still read", () => {
    const path = join(import.meta.dir, "fixtures", "handover-format-1.json");
    expect(readEnvelope(path)).toEqual({
      format: 1,
      run: "01FIXTUREHANDOVERRUN",
      pid: 4242,
      pgid: 4242,
      start: "ps:Thu Dec 11 10:00:00 2026",
    });
    const rec = readRecord(path);
    expect(rec?.kind).toBe("claude_stream");
    expect(rec?.files.exit).toEndWith("/agent/exit");
    expect(rec?.deadline).toBe(1796986800000);
  });
});

describe("a pid that is another process now", () => {
  test("c17 is treated as gone, c18 and that process is not signalled", async () => {
    const other = spawn("sleep", ["60"], { detached: true, stdio: "ignore" });
    other.unref();
    const pid = other.pid as number;
    groups.push(pid);
    await until("the other process", () => alive(pid));
    // The cancel stays pending: only adoption itself can end the wait.
    const s = setup({ cancel: new Promise<string>(() => {}) });
    const rec: Handover = {
      format: 1,
      run: "R1",
      pid,
      pgid: pid,
      start: "ps:Mon Jan  1 00:00:00 2001",
      cwd: s.cwd,
      files: {
        stdin: "/dev/null",
        stdout: join(s.state, "o"),
        stderr: join(s.state, "e"),
        exit: join(s.state, "exit"),
      },
      started: Date.now(),
      deadline: Date.now() + 60_000,
      max_output: 1000,
      kind: "none",
      argv: ["sh"],
    };
    const t = Date.now();
    const done = await s.job.adopt(rec);
    expect(Date.now() - t).toBeLessThan(3000);
    // Failed because the agent is gone, not because anyone stopped it.
    expect([done.ok(), done.exit, done.stopped]).toEqual([false, undefined, undefined]);
    await Bun.sleep(300);
    expect(alive(pid)).toBe(true);
    expect(processStart(pid)).not.toBe(rec.start);
  });
});
