/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// One program run by a Runner (crates/hmu/src/runner_exec.rs): the agent, a
// check, or git. Its own process group, a cleared environment with only
// what is named (or the user's, for a machine-approved local recipe), a time
// limit, an output limit, and an end by its caller at any moment: the whole
// group is killed, nothing of it is left behind.

import { spawn } from "node:child_process";
import { maskRegistered } from "@hitmeup/proto";
import { agentCommand, type BeforeAgent, openAgentGate } from "./agent-key-process.ts";
import { childEnv, killGroup, stopGroup } from "./host-run.ts";

/** What to run. */
export interface Exec {
  /** The program and its arguments. */
  argv: string[];
  cwd: string;
  /** Variables of this process passed through by name. */
  pass?: string[];
  /** Variables set for the run. */
  set?: [string, string][];
  /** What it reads on standard input. */
  stdin?: string;
  /** A file descriptor its standard output goes to (a trusted consumer's own file). */
  stdoutFd?: number;
  /** Observe captured stdout in memory, for a protocol stream that cannot be spooled. */
  onStdout?: (bytes: Buffer) => void;
  /** Whether a cancellation should let the group flush its work before it is killed. */
  gentle?: () => boolean;
  beforeAgent?: BeforeAgent;
  timeoutMs: number;
  /** The most bytes kept of each of its outputs; more stops it. */
  maxOutput: number;
}

/** The most characters of a leading failure text that why() keeps. */
export const LEAD_MAX = 2000;
/** The most characters of output that why() shows after a leading text. */
const LEAD_TAIL = 300;

/** How it ended. */
export class Done {
  constructor(
    /** Its exit status; undefined: it did not end by itself. */
    readonly exit: number | undefined,
    readonly out: string,
    readonly err: string,
    /** Why it was stopped, when it was. */
    readonly stopped: string | undefined,
    readonly secs: number,
    /** A failure text that why() puts first and keeps whole, up to LEAD_MAX characters. */
    readonly lead?: string,
    /** A process launch or protocol startup failure. */
    readonly startup?: string,
  ) {}

  /** The same end with other output; the leading text stays. */
  withOutput(out: string, stopped: string | undefined = this.stopped): Done {
    return new Done(this.exit, out, this.err, stopped, this.secs, this.lead, this.startup);
  }

  /** The output and failure text that can leave the agent's invocation. */
  masked(): Done {
    return new Done(
      this.exit,
      maskRegistered(this.out),
      maskRegistered(this.err),
      this.stopped === undefined ? undefined : maskRegistered(this.stopped),
      this.secs,
      this.lead === undefined ? undefined : maskRegistered(this.lead),
      this.startup === undefined ? undefined : maskRegistered(this.startup),
    );
  }

  /** Whether it ended by itself with status 0. */
  ok(): boolean {
    return this.exit === 0 && this.stopped === undefined;
  }

  /** The last `max` characters of what it said (errors last). */
  tail(max: number): string {
    const out = maskRegistered(this.out).trim();
    const err = maskRegistered(this.err).trim();
    const all = [...maskRegistered(`${out}\n${err}`).trim()];
    return all.slice(Math.max(all.length - max, 0)).join("");
  }

  /** One line on how it failed. */
  why(program: string): string {
    if (this.stopped !== undefined) return maskRegistered(this.stopped);
    if (this.lead !== undefined && this.exit !== undefined) {
      const safe = maskRegistered(this.lead);
      const chars = [...safe];
      const lead = chars.length > LEAD_MAX ? `${chars.slice(0, LEAD_MAX).join("")} [cut]` : safe;
      const tail = this.tail(LEAD_TAIL);
      return tail === "" ? lead : `${lead}\n${tail}`;
    }
    if (this.exit !== undefined)
      return `${maskRegistered(program)} ended with status ${this.exit}: ${this.tail(300)}`;
    return `${maskRegistered(program)} was ended by a signal`;
  }
}

const never = new Promise<string>(() => {});

/** Run `x` in a cleared environment until it ends, its time is over, it wrote too much, or `cancel` resolves. */
export const exec = (x: Exec, cancel: Promise<string> = never) => execute(x, cancel, false);

/** Launch a program from a machine-approved local recipe in the signed-in user's environment. */
export const local = (x: Exec, cancel: Promise<string> = never) => execute(x, cancel, true);

function execute(x: Exec, cancel: Promise<string>, inherit: boolean): Promise<Done> {
  const started = performance.now();
  const secs = () => (performance.now() - started) / 1000;
  const stopped = (why: string) => new Done(undefined, "", "", why, secs());
  const [program, ...args] = x.argv;
  if (program === undefined) return Promise.resolve(stopped("no program to run"));
  const env: Record<string, string> = inherit ? childEnv() : {};
  for (const k of x.pass ?? []) {
    const v = process.env[k];
    if (v !== undefined && !k.startsWith("HMU_")) env[k] = v;
  }
  for (const [k, v] of x.set ?? []) env[k] = v;
  return new Promise((resolve) => {
    let settled = false;
    const finish = (d: Done, gentle = false) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (gentle) return void stopGroup(child.pid).then(() => resolve(d));
      killGroup(child.pid);
      resolve(d);
    };
    const gate = agentCommand(program, args, x.beforeAgent);
    const child = spawn(...gate.command, {
      cwd: x.cwd,
      env,
      detached: true,
      stdio: [
        x.stdin !== undefined || x.beforeAgent ? "pipe" : "ignore",
        x.stdoutFd ?? "pipe",
        "pipe",
      ],
    });
    const tooMuch = () =>
      finish(stopped(`${program} wrote more than ${x.maxOutput} bytes and was stopped`));
    const capture = (s: NodeJS.ReadableStream | null, observe?: (bytes: Buffer) => void) => {
      const chunks: Buffer[] = [];
      let size = 0;
      s?.on("data", (b: Buffer) => {
        const room = Math.min(Math.max(x.maxOutput - size, 0), b.length);
        if (room > 0) {
          const kept = b.subarray(0, room);
          chunks.push(kept);
          observe?.(kept);
        }
        size += b.length;
        if (room < b.length) tooMuch();
      });
      s?.on("error", (e) => finish(stopped(`Cannot read the output of ${program}: ${e.message}`)));
      const done = new Promise<void>((r) => (s === null ? r() : s.on("close", () => r())));
      return { text: () => Buffer.concat(chunks).toString("utf8"), done };
    };
    const out = capture(child.stdout, x.onStdout);
    const err = capture(child.stderr);
    const timer = setTimeout(
      () =>
        finish(
          stopped(`${program} ran longer than ${Math.floor(x.timeoutMs / 1000)} s and was stopped`),
        ),
      x.timeoutMs,
    );
    child.on("error", (e) => {
      const why = `cannot start ${program}: ${e.message}`;
      finish(new Done(undefined, "", "", why, secs(), undefined, why));
    });
    child.stdin?.on("error", () => {});
    const opened =
      x.beforeAgent === undefined
        ? Promise.resolve(undefined)
        : openAgentGate(child, x.beforeAgent);
    void opened.then((why) => {
      if (settled) return;
      if (why !== undefined) finish(new Done(undefined, "", "", why, secs(), undefined, why));
      else child.stdin?.end(x.stdin);
    });
    cancel.then((why) => finish(stopped(why), x.gentle?.()));
    child.on("exit", (code) => {
      if (settled) return;
      // Whatever it left in its group ends now: the pipes close, the readers finish.
      killGroup(child.pid);
      const drained = Promise.all([out.done, err.done]).then(() => "drained" as const);
      const late = Bun.sleep(5000).then(() => "late" as const);
      Promise.all([opened, Promise.race([drained, late])]).then(([, how]) => {
        if (how === "late") return finish(stopped(`${program} left its output open`));
        const stderr = err.text();
        const why = gate.failed(stderr) ? `cannot start ${program}` : undefined;
        finish(
          new Done(
            code ?? undefined,
            out.text(),
            why === undefined ? stderr : "",
            why,
            secs(),
            undefined,
            why,
          ),
        );
      });
    });
  });
}
