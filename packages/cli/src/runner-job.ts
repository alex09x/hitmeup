/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// What a Run on this machine works with, and how it runs programs
// (crates/hmu/src/runner_run.rs, runner_agent.rs, runner_checks.rs,
// runner_place.rs): the agent's invocation with its activity list, the
// profile's checks each in a clean copy of the result, and where a Run's
// files are.

import { closeSync, mkdirSync, openSync, readFileSync, rmSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { activity, delegation, type usage } from "@hitmeup/proto";
import { at } from "./json.ts";
import { CLAUDE_LIMIT, type LimitKey, limitOfProgram } from "./limit-key.ts";
import { claudeLine, claudeStream, type Seen, save as saveWeek } from "./route-quota.ts";
import { Feed } from "./run-activity.ts";
import { report, Spent } from "./run-usage.ts";
import { runAcp, type Want } from "./runner-acp.ts";
import type { RunnerConfig } from "./runner-config.ts";
import { driverOf } from "./runner-driver.ts";
import { Done, local } from "./runner-exec.ts";
import { type Git, mirror } from "./runner-git.ts";
import { changedPaths } from "./runner-git-merge.ts";
import { laneRoot } from "./worker-lanes.ts";

/** How often new entries are sent while a program runs (ms). */
export const EVERY_MS = 2000;

/** Where a Run's activity goes: the source once, then entries. */
export type Activity = (source: activity.Source | undefined, entries: activity.Entry[]) => void;

/** The reports for `entries`, in order: a burst goes in parts one report takes. */
export function parts(source: activity.Source | undefined, entries: activity.Entry[]) {
  const out: [activity.Source | undefined, activity.Entry[]][] =
    source !== undefined ? [[source, []]] : [];
  const room = activity.REPORT_BYTES - 16 * 1024;
  let part: activity.Entry[] = [];
  let size = 0;
  for (const e of entries) {
    const n = Buffer.byteLength(JSON.stringify(e)) + 1;
    if (part.length > 0 && (part.length === activity.MAX_BATCH || size + n > room)) {
      out.push([undefined, part]);
      part = [];
      size = 0;
    }
    size += n;
    part.push(e);
  }
  if (part.length > 0) out.push([undefined, part]);
  return out;
}

const str = (v: unknown, ...path: string[]) => {
  const x = path.reduce<unknown>((o, k) => at(o, k), v);
  return typeof x === "string" ? x : "";
};
const isObj = (v: unknown) => v !== null && typeof v === "object" && !Array.isArray(v);

/** The folder of Run `id` of repository `repo`: all that what it runs may write. */
export function runDir(state: string, repo: string, id: string): string {
  const root = laneRoot();
  const lower = id.toLowerCase();
  return root !== undefined ? join(root, repo, "runs", lower) : join(state, "work", lower);
}

/** Where the Runner keeps its own index files for Run `id` (not in the Run's folder). */
export const indexPath = (state: string, id: string, name: string) =>
  join(state, "index", `${id.toLowerCase()}.${name}`);

/** Take away what Run `handoff` left on this machine. */
export async function clean(git: Git, state: string, handoff: unknown): Promise<void> {
  const [id, repo] = [str(handoff, "run", "id"), str(handoff, "repo", "name")];
  const clone = mirror(state, repo);
  await git.drop(clone, id);
  const dir = runDir(state, repo, id);
  await git.unlink(clone, dir);
  // What a program left there that cannot be removed is no fault of the
  // settled Run (Rust ignores these errors too).
  discard(dir);
  for (const name of ["ws", "check", "review", "shape", "merge-output", "marks"]) {
    discard(indexPath(state, id, name));
  }
}

/** A folder an invocation is done with; a program left behind may still hold it. */
export function discard(path: string): void {
  try {
    rmSync(path, { recursive: true, force: true });
  } catch {
    // No fault of the finished work.
  }
}

/** The end of a check's standard output, read as it grows; only its last 64 KiB kept. */
class Tail {
  #read = 0;
  text = "";
  /** Read what is new; false: the file is over `max` bytes. */
  read(path: string, max: number): boolean {
    let size: number;
    try {
      size = statSync(path).size;
    } catch {
      return true;
    }
    if (size > max) return false;
    if (size <= this.#read) return true;
    try {
      this.text += readFileSync(path).subarray(this.#read, size).toString("utf8");
      this.#read = size;
    } catch {
      return true;
    }
    if (this.text.length > 64 * 1024) this.text = this.text.slice(this.text.length - 64 * 1024);
    return true;
  }
  output(extra: string): string | undefined {
    const all = [this.text.trimEnd(), extra.trimEnd()].filter((s) => s !== "").join("\n");
    return all.trim() === "" ? undefined : activity.output(all);
  }
}

export interface JobInit {
  cfg: RunnerConfig;
  state: string;
  addr: string;
  handoff: Record<string, unknown>;
  /** The agent's command for this Run: the recipe's, with the routed model. */
  argv: string[];
  /** Where a provider's weekly limit seen in its output is kept, if anywhere. */
  limits?: string;
  /** The key and parser of the weekly limits of the catalog agent that runs. */
  limit?: LimitKey;
  /** Whether the Run is the managed executor's (`hmu worker`). */
  managed: boolean;
  activity?: Activity;
  /** Where an ACP session's usage goes (the Run's total so far). */
  usage?: (u: usage.Usage) => void;
  want?: Want;
  /** A check that the catalog agent the command starts is still the catalog's and allowed. */
  still?: (argv: string[]) => void;
  /** A program read after the agent ran (the Codex week), when managed. */
  after?: (argv: string[]) => Promise<void>;
  /** The command starts an agent of the machine's catalog, which owns its session mode. */
  catalog?: boolean;
  /** What ends the Run from outside (a lost claim, a stop). */
  cancel: Promise<string>;
}

/**
 * The session options a Run sets: the role's, but a catalog agent owns its
 * mode, so a role's `mode` (written for another agent) is not set on it.
 */
export function sessionOptions(
  configured: Record<string, string>,
  catalog: boolean,
): Record<string, string> {
  const options = { ...configured };
  if (catalog) delete options.mode;
  return options;
}

export class Job {
  /** The Run's next activity entry number: the agent's first, then the checks'. */
  nextEntry = 0;
  /** The cost the Run's finished ACP sessions reported, added up per currency. */
  readonly spent = new Spent();
  constructor(readonly j: JobInit) {}

  get cfg() {
    return this.j.cfg;
  }
  get handoff() {
    return this.j.handoff;
  }
  get id() {
    return str(this.j.handoff, "run", "id");
  }
  get delegated() {
    return isObj(at(this.j.handoff, "delegation"));
  }

  /** A fresh folder `name` in the Run's folder. */
  fresh(name: string): string {
    const dir = join(runDir(this.j.state, str(this.j.handoff, "repo", "name"), this.id), name);
    rmSync(dir, { recursive: true, force: true });
    mkdirSync(dir, { recursive: true });
    return dir;
  }

  /** The variables an invocation in `cwd` gets: its own temporary folder and `more`. */
  environment(cwd: string, more: [string, string][]): [string, string][] {
    if (this.delegated || at(at(this.j.handoff, "run"), "purpose") === "verify")
      throw new Error(delegation.CONSENT_REQUIRED);
    const tmp = join(dirname(cwd), "tmp");
    mkdirSync(tmp);
    return [["TMPDIR", tmp], ...more];
  }

  send(source: activity.Source | undefined, entries: activity.Entry[]): void {
    if (this.j.activity === undefined) return;
    for (const [s, e] of parts(source, entries)) this.j.activity(s, e);
  }

  /** An ACP session's usage, with the Run's earlier sessions' cost added, if it said it anew. */
  sendUsage(feed: Feed): void {
    const now = feed.usage.take();
    if (now !== undefined && this.j.usage !== undefined) this.j.usage(report(this.spent, now));
  }

  /** Run `argv` in `cwd` with the signed-in user's environment, this invocation's files and `more`. */
  inside(
    argv: string[],
    cwd: string,
    stdin: string | undefined,
    timeoutMs: number,
    more: [string, string][],
    stdoutFd?: number,
  ) {
    const x = {
      argv,
      cwd,
      set: this.environment(cwd, more),
      timeoutMs,
      maxOutput: this.cfg.max_output_bytes,
      ...(stdin !== undefined ? { stdin } : {}),
      ...(stdoutFd !== undefined ? { stdoutFd } : {}),
    };
    return local(x, this.j.cancel);
  }

  /** The limit key of the agent that runs `argv`: the catalog's, else its program's. */
  #limit(argv: string[]): LimitKey | undefined {
    return this.j.limit ?? limitOfProgram(argv);
  }

  #keepWeek(kind: activity.Source, seen: ReturnType<typeof claudeLine>, argv: string[]): void {
    if (kind !== "claude_stream" || this.j.limits === undefined || seen === undefined) return;
    const lim = this.#limit(argv);
    saveWeek(this.j.limits, (lim?.parser === "claude" ? lim : CLAUDE_LIMIT).key, seen);
  }

  /** The agent's invocation; after it, however it ended, a Codex program's week is read again. */
  async agent(
    argv: string[],
    cwd: string,
    stdin: string | undefined,
    timeoutMs: number,
    more: [string, string][],
  ): Promise<Done> {
    try {
      return await this.#agentRun(argv, cwd, stdin, timeoutMs, more);
    } finally {
      if (this.j.managed && this.j.after !== undefined) await this.j.after(argv);
    }
  }

  async #agentRun(
    argv: string[],
    cwd: string,
    stdin: string | undefined,
    timeoutMs: number,
    more: [string, string][],
  ): Promise<Done> {
    this.j.still?.(argv);
    const kind = driverOf(this.cfg.protocol, argv);
    this.send(kind, []);
    if (kind === "none") return this.inside(argv, cwd, stdin, timeoutMs, more);
    if (kind === "acp") return this.#acp(argv, cwd, stdin, timeoutMs, more);
    const path = join(dirname(cwd), "agent-output.jsonl");
    const fd = openSync(path, "w");
    const feed = new Feed(kind, cwd).startingAt(this.nextEntry);
    let offset = 0;
    const readNew = (last: boolean) => {
      let bytes: Buffer;
      try {
        bytes = readFileSync(path);
      } catch {
        return;
      }
      offset = Math.min(offset, bytes.length);
      const nl = bytes.lastIndexOf(10);
      // Whole lines only, except the rest at the end of the output.
      let end = nl >= offset ? nl + 1 : undefined;
      if (last && bytes.length > offset) end = bytes.length;
      if (end === undefined) return;
      const text = bytes.subarray(offset, end).toString("utf8");
      offset = end;
      let week: ReturnType<typeof claudeLine>;
      for (const line of text.split("\n")) {
        if (line === "") continue;
        feed.line(line, Date.now());
        week = claudeLine(line, Date.now()) ?? week;
      }
      this.#keepWeek(kind, week, argv);
    };
    const tick = setInterval(() => {
      readNew(false);
      this.send(undefined, feed.take());
    }, EVERY_MS);
    let done: Done;
    try {
      done = await this.inside(argv, cwd, stdin, timeoutMs, more, fd);
    } finally {
      clearInterval(tick);
      closeSync(fd);
    }
    // A Run that failed or was stopped still leaves its week.
    readNew(true);
    this.nextEntry = feed.next();
    this.send(undefined, feed.take());
    let out = feed.lastMessage ?? "";
    if (kind === "claude_stream") {
      const [text] = claudeStream(readFileSync(path, "utf8"), Date.now());
      out = text ?? feed.lastMessage ?? "";
    }
    return new Done(done.exit, out, done.err, done.stopped, done.secs);
  }

  /** An ACP agent: the prompt goes as the session's prompt; its updates fill the activity list. */
  async #acp(
    argv: string[],
    cwd: string,
    stdin: string | undefined,
    timeoutMs: number,
    more: [string, string][],
  ): Promise<Done> {
    let program = argv;
    let prompt = stdin;
    if (prompt === undefined) {
      if (argv.length === 0) throw new Error("no ACP program to run");
      program = argv.slice(0, -1);
      prompt = argv[argv.length - 1] as string;
    }
    const set = this.environment(cwd, more);
    const feed = new Feed("acp", cwd).startingAt(this.nextEntry);
    const week: { seen?: Seen } = {};
    const claude: { seen?: Seen } = {};
    // The week the agent reported is kept as it comes, so a stopped Run keeps it too.
    const keep = () => {
      if (this.j.limits === undefined) return;
      const lim = this.#limit(program);
      if (claude.seen !== undefined)
        saveWeek(this.j.limits, (lim?.parser === "claude" ? lim : CLAUDE_LIMIT).key, claude.seen);
      delete claude.seen;
      if (lim?.parser !== undefined && week.seen !== undefined)
        saveWeek(this.j.limits, lim.key, week.seen);
      delete week.seen;
    };
    const s = {
      cwd,
      prompt,
      options: sessionOptions(this.cfg.session_options, this.j.catalog === true),
      feed,
      week,
      claude,
      ...(this.j.want ? { want: this.j.want } : {}),
      ...(this.cfg.session_meta ? { meta: this.cfg.session_meta } : {}),
    };
    const tick = setInterval(() => {
      keep();
      this.send(undefined, feed.take());
      this.sendUsage(feed);
    }, EVERY_MS);
    let done: Done;
    try {
      done = await runAcp(program, set, s, timeoutMs, this.j.cancel);
    } finally {
      clearInterval(tick);
    }
    feed.flush(Date.now());
    this.nextEntry = feed.next();
    this.send(undefined, feed.take());
    // A session cut off between two ticks still holds usage: it goes now,
    // before the Run's end. The next session goes on from this one's cost,
    // the last it reported, whether or not its final update had one.
    this.sendUsage(feed);
    if (feed.usage.cost !== undefined) this.spent.add(feed.usage.cost);
    keep();
    return new Done(done.exit, feed.lastMessage ?? "", done.err, done.stopped, done.secs);
  }

  /** The profile's checks on commit `head`, in order, each in a clean copy; after a failure the rest are skipped. */
  async checks(
    git: Git,
    m: string,
    base: string,
    head: string,
  ): Promise<Record<string, unknown>[]> {
    const p = at(this.handoff, "profile");
    const t = at(p, "timeout_s");
    const timeoutMs = (typeof t === "number" ? t : 900) * 1000;
    const list = (
      Array.isArray(at(p, "checks")) ? (at(p, "checks") as unknown[]) : []
    ) as string[][];
    const idx = indexPath(this.j.state, this.id, "check");
    const out: Record<string, unknown>[] = [];
    let broken = false;
    for (const [step, argv] of list.entries()) {
      if (broken) {
        out.push({ argv, exit: null, secs: 0.0, tail: "A check before it failed", skipped: true });
        continue;
      }
      const scope = this.fresh(`check-${step}`);
      const dir = join(scope, "tree");
      try {
        await git.export(m, { dir, index: idx }, head);
      } catch (e) {
        throw new Error(`no copy of the result for a check: ${(e as Error).message}`);
      }
      const paths = join(scope, "changed-paths.nul");
      await changedPaths(git, m, base, head, paths);
      const inputs: [string, string][] = [
        ["HMU_CHECK_CHANGED_PATHS", resolve(paths)],
        ["HMU_CHECK_BASE", base],
        ["HMU_CHECK_HEAD", head],
      ];
      const done = await this.#watched(argv, dir, timeoutMs, inputs);
      discard(scope);
      broken = !done.ok();
      out.push({
        argv,
        exit: done.stopped === undefined ? (done.exit ?? null) : null,
        secs: Math.round(done.secs * 10) / 10,
        tail: done.stopped ?? done.tail(600),
      });
    }
    return out;
  }

  /** One check as an entry of the Run's list: its command line, its output as it comes, then its end. */
  async #watched(
    argv: string[],
    dir: string,
    timeoutMs: number,
    inputs: [string, string][],
  ): Promise<Done> {
    const entry: activity.Entry = {
      n: this.nextEntry++,
      at: Date.now(),
      kind: "command",
      title: activity.title(argv.join(" ")),
      state: "running",
    };
    this.send(undefined, [{ ...entry }]);
    const path = join(dirname(dir), "check-output.txt");
    const fd = openSync(path, "w");
    const max = this.cfg.max_output_bytes;
    const tail = new Tail();
    const tooMuch = `${argv[0]} wrote more than ${max} bytes and was stopped`;
    let over: (why: string) => void = () => {};
    const cut = new Promise<string>((r) => {
      over = r;
    });
    const tick = setInterval(() => {
      if (!tail.read(path, max)) return over(tooMuch);
      const now = tail.output("");
      if (now !== entry.output) {
        if (now === undefined) delete entry.output;
        else entry.output = now;
        this.send(undefined, [{ ...entry }]);
      }
    }, EVERY_MS);
    let done: Done;
    try {
      const set = this.environment(dir, inputs);
      done = await local(
        { argv, cwd: dir, set, timeoutMs, maxOutput: max, stdoutFd: fd },
        Promise.race([this.j.cancel, cut]),
      );
    } finally {
      clearInterval(tick);
      closeSync(fd);
    }
    let stopped = done.stopped;
    if (stopped === undefined && !tail.read(path, max)) stopped = tooMuch;
    const output = tail.output(done.err);
    if (output === undefined) delete entry.output;
    else entry.output = output;
    const result = new Done(done.exit, tail.text, done.err, stopped, done.secs);
    entry.state = result.ok() ? "done" : "failed";
    this.send(undefined, [{ ...entry }]);
    return result;
  }
}
