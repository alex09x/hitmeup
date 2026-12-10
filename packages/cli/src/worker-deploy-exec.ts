/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// One step of a deploy rule run on the worker machine: an argv, no shell. The
// placeholders `{commit}`, `{repo}` and `{project}` are replaced inside each
// argument (one argument stays one argument, whatever characters it holds),
// and the same values reach the program as `HMU_DEPLOY_COMMIT`,
// `HMU_DEPLOY_REPO` and `HMU_DEPLOY_PROJECT`. The program runs in its own
// process group with the user's environment (without hitmeup's own `HMU_*`
// inputs), a time limit and a cap on the output kept. What it says is kept as
// a bounded tail: the process is not stopped for talking much.

import { spawn } from "node:child_process";
import { childEnv, killGroup } from "./host-run.ts";

/** The values a deploy command may use. */
export interface DeployVars {
  commit: string;
  repo: string;
  project: string;
}

/** The longest a step runs unless the caller says otherwise. */
export const DEPLOY_STEP_TIMEOUT_MS = 30 * 60 * 1000;
/** The most bytes of output kept (its end) unless the caller says otherwise. */
export const DEPLOY_LOG_MAX = 16 * 1024;
/** How long to wait for the output of a program that ended, when something else holds its pipes. */
const DRAIN_MS = 1000;

export interface DeployStepOptions {
  /** The folder it runs in. */
  cwd: string;
  timeoutMs?: number;
  /** The most bytes of its output kept: the last ones. */
  maxOutput?: number;
}

/** How a step ended. */
export interface StepResult {
  /** ok: exit 0; failed: another exit or a signal; timed_out: stopped by the limit; not_started: no process was made. */
  outcome: "ok" | "failed" | "timed_out" | "not_started";
  /** The exit status; undefined when it did not end by itself with one. */
  exit: number | undefined;
  /** The end of what it wrote (both outputs, in the order they came), or why it could not start. */
  log: string;
  /** Whether the log lost its beginning to the cap. */
  truncated: boolean;
  secs: number;
}

/** `argv` with the placeholders replaced, each argument on its own (a value is never read again as a placeholder). */
export const expandDeployArgv = (argv: string[], vars: DeployVars): string[] =>
  argv.map((a) => a.replace(/\{(commit|repo|project)\}/g, (_, k: keyof DeployVars) => vars[k]));

/** The environment variables a deploy command receives besides the user's own. */
export const deployEnv = (vars: DeployVars): [string, string][] => [
  ["HMU_DEPLOY_COMMIT", vars.commit],
  ["HMU_DEPLOY_REPO", vars.repo],
  ["HMU_DEPLOY_PROJECT", vars.project],
];

/** The last `max` bytes written to it. */
class Tail {
  private chunks: Buffer[] = [];
  private size = 0;
  truncated = false;
  constructor(private readonly max: number) {}

  push(b: Buffer): void {
    this.chunks.push(b);
    this.size += b.length;
    while (this.size > this.max) {
      const first = this.chunks[0];
      if (first === undefined) return;
      const over = this.size - this.max;
      if (first.length <= over) this.chunks.shift();
      else this.chunks[0] = first.subarray(over);
      this.size -= Math.min(first.length, over);
      this.truncated = true;
    }
  }

  text(): string {
    return Buffer.concat(this.chunks).toString("utf8");
  }
}

/** Run `argv` (placeholders replaced from `vars`) and tell how it ended. Never throws. */
export function runDeployStep(
  argv: string[],
  vars: DeployVars,
  opts: DeployStepOptions,
): Promise<StepResult> {
  const started = performance.now();
  const secs = () => (performance.now() - started) / 1000;
  const tail = new Tail(opts.maxOutput ?? DEPLOY_LOG_MAX);
  const [program, ...args] = expandDeployArgv(argv, vars);
  if (program === undefined || program === "") {
    return Promise.resolve<StepResult>({
      outcome: "not_started",
      exit: undefined,
      log: "no program to run",
      truncated: false,
      secs: secs(),
    });
  }
  const env = childEnv();
  for (const [k, v] of deployEnv(vars)) env[k] = v;
  return new Promise((resolve) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (outcome: StepResult["outcome"], exit: number | undefined, note?: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const log = note === undefined ? tail.text() : `${tail.text()}${note}`;
      resolve({ outcome, exit, log, truncated: tail.truncated, secs: secs() });
    };
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(program, args, {
        cwd: opts.cwd,
        env,
        detached: true,
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (e) {
      finish("not_started", undefined, `cannot start ${program}: ${(e as Error).message}`);
      return;
    }
    for (const s of [child.stdout, child.stderr]) s?.on("data", (b: Buffer) => tail.push(b));
    child.on("error", (e) => {
      killGroup(child.pid);
      finish("not_started", undefined, `cannot start ${program}: ${e.message}`);
    });
    const limit = opts.timeoutMs ?? DEPLOY_STEP_TIMEOUT_MS;
    timer = setTimeout(() => {
      killGroup(child.pid);
      finish(
        "timed_out",
        undefined,
        `\n${program} ran longer than ${limit / 1000} s and was stopped`,
      );
    }, limit);
    child.on("exit", (code, signal) => {
      // What it wrote last may still be on its way: wait for it, but not for whatever else holds the pipes.
      const closed = new Promise<void>((r) => child.on("close", () => r()));
      Promise.race([closed, Bun.sleep(DRAIN_MS)]).then(() => {
        if (code === 0) return finish("ok", 0);
        if (code === null)
          return finish("failed", undefined, `\n${program} was ended by ${signal}`);
        finish("failed", code);
      });
    });
  });
}
