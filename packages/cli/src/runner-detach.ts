/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// An agent that can outlive the worker that started it (the non-ACP agent of
// Job.agent): launched detached through a fixed wrapper with its input, output
// and exit status in files, named by a handover record (runner-handover.ts),
// and waited for by whoever holds the record.

import { spawn } from "node:child_process";
import {
  accessSync,
  closeSync,
  constants,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { delimiter, join, resolve } from "node:path";
import type { activity } from "@hitmeup/proto";
import { childEnv, killGroup, stopGroup } from "./host-run.ts";
import { Done, type Exec } from "./runner-exec.ts";
import { FORMAT, type Handover, inspect, ours, writeRecord } from "./runner-handover.ts";

/**
 * What the wrapper runs: the agent's argv comes as positional arguments, never
 * as text of the script. Its input, output and error are files; its exit
 * status is written last, whole, to the exit file.
 */
const WRAPPER = [
  "in=$1 out=$2 err=$3 st=$4; shift 4",
  '"$@" <"$in" >"$out" 2>"$err"',
  "code=$?",
  'printf "%s\\n" "$code" >"$st.tmp" && mv "$st.tmp" "$st"',
].join("\n");

/** How often a waiter looks at the exit file, the clock and the output sizes (ms). */
export const POLL_MS = 50;
/** How often a waiter checks that the pid is still the same process (ms). */
const IDENTITY_MS = 1000;

/** What the stop text of an agent that was handed over without being stopped says. */
export const HANDED_OVER = "the agent was handed over to another worker";

/** Where a detached agent's files go and what it is. */
export interface Detach {
  /** The Run's id. */
  run: string;
  /** How its output is read; `none` keeps the output as the Done's. */
  kind: Exclude<activity.Source, "acp">;
  /** The agent folder: the record, the input, the error and the exit status. */
  dir: string;
  /** Where its standard output goes. */
  stdout: string;
  /** The catalog agent and model, kept in the record so whoever adopts the Run bills it. */
  billing?: { agent: string; model?: string | undefined };
}

/** What ends the wait from outside. */
export interface Ending {
  /** The Run is over (a lost claim, a stop): the group is killed. */
  cancel: Promise<string>;
  /** Stop waiting; the agent runs on. */
  release: Promise<void>;
  /** Whether a cancel stops the group cleanly (TERM, then KILL) and waits for it: a preserve. */
  gentle?: () => boolean;
}

function startable(program: string, cwd: string, env: Record<string, string>): boolean {
  const places = program.includes("/")
    ? [resolve(cwd, program)]
    : (env.PATH ?? "").split(delimiter).map((d) => join(d === "" ? cwd : d, program));
  return places.some((p) => {
    try {
      accessSync(p, constants.X_OK);
      return statSync(p).isFile();
    } catch {
      return false;
    }
  });
}

/**
 * Start `x` detached through the wrapper: its own process group, input from a
 * file, output and error to files, and its exit status in a file. The worker
 * may end and the agent runs on. Returns the handover record that names it
 * (written to the agent folder), or the Done of a program that cannot start.
 * An agent that cannot be named by a record is not left running.
 */
export function launch(x: Exec, d: Detach): Handover | Done {
  const started = Date.now();
  const stopped = (why: string) => new Done(undefined, "", "", why, 0, undefined, why).masked();
  const [program] = x.argv;
  if (program === undefined) return stopped("no program to run");
  const env: Record<string, string> = childEnv();
  for (const k of x.pass ?? []) {
    const v = process.env[k];
    if (v !== undefined && !k.startsWith("HMU_")) env[k] = v;
  }
  for (const [k, v] of x.set ?? []) env[k] = v;
  if (!startable(program, x.cwd, env))
    return stopped(`cannot start ${program}: spawn ${program} ENOENT`);
  const files = {
    stdin: x.stdin === undefined ? "/dev/null" : join(d.dir, "stdin.txt"),
    stdout: resolve(d.stdout),
    stderr: join(d.dir, "stderr.txt"),
    exit: join(d.dir, "exit"),
  };
  try {
    mkdirSync(d.dir, { recursive: true, mode: 0o700 });
    if (x.stdin !== undefined) writeFileSync(files.stdin, x.stdin, { mode: 0o600 });
    for (const f of [files.stdout, files.stderr]) closeSync(openSync(f, "w", 0o600));
  } catch (e) {
    return stopped(`cannot start ${program}: ${(e as Error).message}`);
  }
  let child: ReturnType<typeof spawn>;
  try {
    child = spawn(
      "sh",
      ["-c", WRAPPER, "hmu-agent", files.stdin, files.stdout, files.stderr, files.exit, ...x.argv],
      { cwd: x.cwd, env, detached: true, stdio: "ignore" },
    );
  } catch (e) {
    return stopped(`cannot start ${program}: ${(e as Error).message}`);
  }
  child.on("error", () => {});
  child.unref();
  const pid = child.pid;
  if (pid === undefined) return stopped(`cannot start ${program}: the wrapper did not start`);
  const start = startOf(pid, files.exit);
  if (start === undefined) {
    killGroup(pid);
    return stopped(`cannot start ${program}: the wrapper cannot be identified`);
  }
  const record: Handover = {
    format: FORMAT,
    run: d.run,
    pid,
    pgid: pid,
    start,
    cwd: resolve(x.cwd),
    files,
    started,
    deadline: started + x.timeoutMs,
    max_output: x.maxOutput,
    kind: d.kind,
    argv: x.argv,
    ...(d.billing ? { billing: d.billing } : {}),
  };
  try {
    writeRecord(d.dir, record);
  } catch (e) {
    // Nobody could ever wait for, time or stop an agent without its record.
    killGroup(pid);
    return stopped(
      `cannot start ${program}: the handover record was not written: ${(e as Error).message}`,
    );
  }
  return record;
}

/**
 * The identity of the wrapper `pid` just started. The wrapper may already have
 * ended (a zombie still has an identity); a lookup that failed is tried again.
 * When the wrapper is gone its exit file is the answer, so a placeholder names
 * it (it matches no process, so nothing is ever signalled by it).
 */
function startOf(pid: number, exitFile: string): string | undefined {
  for (let i = 0; i < 5; i++) {
    const now = inspect(pid);
    if (now.kind === "found") return now.start;
    if (now.kind === "gone") break;
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
  }
  return exitOf(exitFile) === "none" ? undefined : "exited";
}

/** At most `max` bytes of the file, read without loading the rest. */
function readText(path: string, max: number): string {
  let fd: number | undefined;
  try {
    fd = openSync(path, "r");
    const buf = Buffer.alloc(Math.min(max, statSync(path).size));
    const n = readSync(fd, buf, 0, buf.length, 0);
    return buf.subarray(0, n).toString("utf8");
  } catch {
    return "";
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function exitOf(path: string): number | undefined | "none" {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch {
    return "none";
  }
  const n = Number.parseInt(text.trim(), 10);
  return Number.isNaN(n) ? undefined : n;
}

const sizeOf = (path: string): number => {
  try {
    return statSync(path).size;
  } catch {
    return 0;
  }
};

const modified = (path: string): number => {
  try {
    return statSync(path).mtimeMs;
  } catch {
    return 0;
  }
};

/**
 * Wait for the agent `rec` names until it ends (its exit file), its pid is gone
 * with no exit file (a failed Done), its original deadline passes, it writes
 * too much, `ending.cancel` resolves (the whole group is killed), or
 * `ending.release` resolves (nothing is killed). An agent that wrote too much
 * or ended after its deadline is stopped even if it had ended by the time
 * anyone looked. A pid that now belongs to another process is gone, and that
 * process is never signalled.
 */
export function watch(rec: Handover, ending: Ending): Promise<Done> {
  const [program = "the agent"] = rec.argv;
  const secs = () => (Date.now() - rec.started) / 1000;
  const stopped = (why: string) => new Done(undefined, "", "", why, secs());
  const max = rec.max_output;
  return new Promise((resolveDone) => {
    let settled = false;
    let timer: ReturnType<typeof setInterval> | undefined;
    let checked = 0;
    let same = true;
    const finish = (d: Done, kill: boolean, gentle = false) => {
      if (settled) return;
      settled = true;
      clearInterval(timer);
      const safe = d.masked();
      if (kill && ours(rec)) {
        // A preserve: TERM, then KILL, and the Done only once the group is gone.
        if (gentle) return void stopGroup(rec.pgid).then(() => resolveDone(safe));
        killGroup(rec.pgid);
      }
      resolveDone(safe);
    };
    const ended = (code: number | undefined, gentle = false) => {
      const out = rec.kind === "none" ? readText(rec.files.stdout, max) : "";
      const err = readText(rec.files.stderr, max);
      const startup =
        (code === 126 || code === 127) &&
        /^hmu-agent:.*(?:not found|permission denied|cannot execute)/im.test(err)
          ? `cannot start ${program}: ${err.trim()}`
          : undefined;
      finish(new Done(code, out, err, undefined, secs(), undefined, startup), true, gentle);
    };
    const alive = (): boolean => {
      try {
        process.kill(rec.pid, 0);
      } catch (e) {
        return (e as NodeJS.ErrnoException).code !== "ESRCH";
      }
      const now = Date.now();
      if (now - checked >= IDENTITY_MS) {
        checked = now;
        const i = inspect(rec.pid);
        // A lookup that failed says nothing: the last answer stands.
        if (i.kind === "gone") same = false;
        else if (i.kind === "found") same = !i.zombie && i.start === rec.start;
      }
      return same;
    };
    const late = () => {
      const s = Math.floor((rec.deadline - rec.started) / 1000);
      return stopped(`${program} ran longer than ${s} s and was stopped`);
    };
    const tooMuch = () => stopped(`${program} wrote more than ${max} bytes and was stopped`);
    const big = [rec.files.stderr, ...(rec.kind === "none" ? [rec.files.stdout] : [])];
    // Every read of the exit file goes through these checks, the late one too.
    const settle = (code: number | undefined, gentle = false) => {
      // Over the output limit counts whether or not the agent has ended since.
      if (big.some((f) => sizeOf(f) > max)) return finish(tooMuch(), true, gentle);
      // An agent that ended after its deadline did not end in time, whoever was waiting.
      if (modified(rec.files.exit) > rec.deadline) return finish(late(), true, gentle);
      ended(code, gentle);
    };
    const poll = () => {
      if (settled) return;
      const code = exitOf(rec.files.exit);
      if (code !== "none") return settle(code);
      if (big.some((f) => sizeOf(f) > max)) return finish(tooMuch(), true);
      if (Date.now() >= rec.deadline) return finish(late(), true);
      if (alive()) return;
      // It may have written its status just before it ended.
      const last = exitOf(rec.files.exit);
      if (last !== "none") return settle(last);
      finish(new Done(undefined, "", readText(rec.files.stderr, max), undefined, secs()), true);
    };
    ending.cancel.then((why) => {
      const gentle = ending.gentle?.() === true;
      // A preserve that finds the agent already ended (between two polls) takes its exit, under the usual rules.
      const code = gentle && !settled ? exitOf(rec.files.exit) : "none";
      if (code !== "none") return settle(code, true);
      finish(stopped(why), true, gentle);
    });
    ending.release.then(() => finish(stopped(HANDED_OVER), false));
    timer = setInterval(poll, POLL_MS);
    poll();
  });
}
