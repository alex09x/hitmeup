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

import { closeSync, mkdirSync, openSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { activity, delegation, type usage } from "@hitmeup/proto";
import { type Billing, recordRun } from "./agent-cost.ts";
import type { RunUsage } from "./agent-cost-calc.ts";
import { streamUsage } from "./agent-cost-stream.ts";
import { creditFailure } from "./agent-credit.ts";
import type { KeyAgent, KeyLaunch } from "./agent-key.ts";
import {
  clearKeyCleanup,
  hasKeyCleanup,
  identifyKey,
  type KeyCleanup,
  saveKeyCleanup,
} from "./agent-key-cleanup.ts";
import { lockAgentHome } from "./agent-key-fence.ts";
import { type BeforeAgent, keyProcess, waitForKeyGroup } from "./agent-key-process.ts";
import { at } from "./json.ts";
import { CLAUDE_LIMIT, type LimitKey, limitOfProgram } from "./limit-key.ts";
import { OutputBuffer } from "./output-buffer.ts";
import { NOT_OFFERED } from "./route-gone.ts";
import { claudeLine, claudeStream, type Seen, save as saveWeek } from "./route-quota.ts";
import { Feed } from "./run-activity.ts";
import { report, Spent } from "./run-usage.ts";
import { type Follow, runAcp, type Want } from "./runner-acp.ts";
import { ranFact, skippedFact } from "./runner-check-fact.ts";
import { listFiles, withNeighbors } from "./runner-check-neighbors.ts";
import {
  dropChanged,
  expandChanged,
  isFullOnly,
  LEFT_EMPTY_TAIL,
  leftFact,
  namesChanged,
  readPaths,
  testScope,
} from "./runner-check-scope.ts";
import type { RunnerConfig } from "./runner-config.ts";
import { launch, watch } from "./runner-detach.ts";
import { driverOf } from "./runner-driver.ts";
import type { EndCommandOptions } from "./runner-end-command.ts";
import { Done, local } from "./runner-exec.ts";
import type { Git } from "./runner-git.ts";
import { changedPaths } from "./runner-git-merge.ts";
import { agentDir, type Handover } from "./runner-handover.ts";
import { requireInfrastructure } from "./runner-infrastructure.ts";
import { type Activity, indexPath, isObj, parts, runDir, str } from "./runner-place.ts";
import { Preserved } from "./runner-preserve.ts";
import { endScope, freshScope, restartRun, type ScopeRun } from "./runner-scope.ts";
import { Tail } from "./runner-tail.ts";

/** How often new entries are sent while a program runs (ms). */
export const EVERY_MS = 2000;

function readOutput(path: string): Buffer | undefined {
  try {
    return readFileSync(path);
  } catch {
    return undefined;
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
  /**
   * A program read after the agent ran (the Codex week), when managed. Not run for an agent
   * let go (handed over) or a Run preserved: the worker that goes on with the Run runs it.
   */
  after?: (argv: string[]) => Promise<void>;
  /** The command starts an agent of the machine's catalog, which owns its session mode. */
  catalog?: boolean;
  /**
   * Set for an agent by API key: switches it off in the ledger with a plain
   * reason when its failure is an exhausted credit or a refused key.
   */
  off?: (reason: string) => void;
  /** The catalog agent and model, when the cost of each invocation goes in the ledger (agent-cost.ts). */
  billing?: Billing;
  /** The machine's config folder holding that ledger, when `limits` is not given. */
  ledger?: string;
  /** That agent runs on an API key: only its own process gets the key (agent-key.ts). */
  key?: KeyAgent;
  /** What ends the Run from outside (a lost claim, a stop). */
  cancel: Promise<string>;
  /** Whether that end is a preserve: the agent is stopped cleanly and the Run's work kept. */
  preserving?: () => boolean;
  /** The end-of-run setting and the Run log, for the scopes discarded while the Run runs. */
  end?: EndCommandOptions;
  /** Current and legacy carry-over directories. */
  salvage?: import("./salvage.ts").SalvageRoots;
  saveForRecovery?: (folder: string, start: string | null, why: string) => void;
  /** The Run was preserved earlier and goes on in its own folder (its resume record, not a fresh start). */
  resumed?: boolean;
  /**
   * The Run was handed over with its agent running (or ended) in its own
   * folder: the agent this record names is adopted (waited for), not started.
   */
  adopted?: Handover;
}

/**
 * The categories of the role's session options that a Run sets only when the
 * agent offers them. A role's `mode` is written for the agent the owner first
 * ran in that role (it names that agent's sandbox, for example full access),
 * and a catalog agent may be another one: it takes the mode when it offers it
 * and otherwise runs in its own, but the Run does not fail. Dropping the mode
 * instead leaves the agent that does offer it in its default sandbox, which
 * has no network.
 */
export function softOptions(catalog: boolean): string[] {
  return catalog ? ["mode"] : [];
}

export class Job {
  /** The Run's next activity entry number: the agent's first, then the checks'. */
  nextEntry = 0;
  /** The cost the Run's finished ACP sessions reported, added up per currency. */
  readonly spent = new Spent();
  #release: () => void = () => {};
  readonly #released = new Promise<void>((r) => {
    this.#release = r;
  });
  /** An agent of this Run was started (or adopted): from then on a release lets it run on. */
  #launched = false;
  /** Released before any agent started: the Run is preserved as far as it got, and none starts. */
  #early = false;
  /** Released at all: the `after` hook waits for the worker that goes on with the Run. */
  #let = false;
  #cleanupPending = false;

  get cleanupPending(): boolean {
    return this.#cleanupPending;
  }
  /** The reason the agent of this Run was switched off for (credit or key), once it was. */
  #off: string | undefined;
  /** The agent's answer when it did not offer the model the Run asked for (the Run did not start). */
  #notOffered: string | undefined;
  #invoked = false;
  constructor(readonly j: JobInit) {
    if (j.adopted !== undefined) this.#launched = true;
  }

  /**
   * Stop waiting for the agent that runs (or is adopted): it is not killed and
   * runs on. Before any agent started the Run is preserved instead: no agent
   * starts, and its folder (and resume record) stay as far as it got.
   */
  release(): void {
    this.#let = true;
    if (!this.#launched) this.#early = true;
    this.#release();
  }

  /** Why the agent of this Run was switched off by the API's word; the Run is made again elsewhere. */
  get switchedOff(): string | undefined {
    return this.#off;
  }

  /** The agent's words when it offers no such model; the Run is made again with another model. */
  get notOffered(): string | undefined {
    return this.#notOffered;
  }

  /** Whether an agent of this Run was started or adopted. */
  get launched(): boolean {
    return this.#launched;
  }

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

  /** Scope folders kept after an end-of-run scan error: not made again. */
  readonly kept = new Set<string>();
  get #scopes(): ScopeRun {
    const end = this.j.end ?? {};
    return { state: this.j.state, id: this.id, folder: this.folder, end, kept: this.kept };
  }

  /** The Run's folder, which holds its scopes. */
  get folder(): string {
    return runDir(this.j.state, str(this.j.handoff, "repo", "name"), this.id);
  }

  /** A fresh scope `name` in the Run's folder (see freshScope); throws (logged) over a kept one. */
  fresh(name: string): Promise<string> {
    return freshScope(name, this.#scopes);
  }

  /** A fresh start: end the old copies of the Run folder, remove it, then clear the ledger; throws (logged) over a kept folder. */
  restart(prepare?: () => void): Promise<void> {
    return restartRun(this.#scopes, prepare);
  }

  /** End the copies in scope folder `dir` (or the whole Run folder), then remove it; false when a scan error kept it. */
  drop(dir: string): Promise<boolean> {
    return endScope(dir, this.#scopes);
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

  /** Whether the agent that runs `argv` keeps one session, so a later prompt can follow its turn. */
  continues(argv: string[]): boolean {
    return driverOf(this.cfg.protocol, argv) === "acp";
  }

  canHandOver(argv: string[]): boolean {
    return this.j.key === undefined && !this.continues(argv);
  }

  /** The limit key of the agent that runs `argv`: the catalog's, else its program's. */
  #limit(argv: string[]): LimitKey | undefined {
    return this.j.limit ?? limitOfProgram(argv);
  }

  #keepWeek(kind: activity.Source, seen: ReturnType<typeof claudeLine>, argv: string[]): void {
    // An agent on an API key has no subscription week: it never writes the shared one.
    if (this.j.key !== undefined) return;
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
    follow?: Follow,
  ): Promise<Done> {
    try {
      if (this.cleanupPending) throw new Error("the API key cleanup is pending");
      const first = !this.#invoked && !this.j.resumed && this.j.adopted === undefined;
      this.#invoked = true;
      const done = await this.#agentRun(argv, cwd, stdin, timeoutMs, more, follow);
      requireInfrastructure(done, true);
      this.#noteCredit(done);
      if (
        first &&
        this.j.want?.model?.length &&
        done.stopped?.startsWith(NOT_OFFERED) === true &&
        !this.preserving
      )
        this.#notOffered = done.stopped;
      return done;
    } finally {
      await this.#after(argv);
    }
  }

  /** An agent by API key whose failure is the API's word on credit or key is switched off. */
  #noteCredit(done: Done): void {
    if (this.j.off === undefined || this.#off !== undefined || done.ok()) return;
    // A timeout or a stop is not the API's word, whatever the output held before it.
    if (this.preserving || done.stopped !== undefined) return;
    const bad = creditFailure(done.lead, done.out, done.err);
    if (bad === undefined) return;
    this.#off = bad.reason;
    this.j.off(bad.reason);
  }

  /**
   * Charge the invocation that began at `began` (ms) to the ledger when the agent
   * has the API-key setting: once, whoever records it. An invocation let go to
   * another worker is charged by the worker that adopts it. An estimate is noted
   * on the Run as an entry of its activity list. The ledger never fails a Run.
   */
  #bill(b: Billing | undefined, began: number, usage: RunUsage | undefined, feed: Feed): void {
    const config = this.j.ledger ?? this.j.limits;
    if (b === undefined || config === undefined || this.#let) return;
    try {
      const c = recordRun(config, b, `${this.id}:${began}`, usage, Date.now());
      if (c?.note !== undefined) feed.note("other", c.note, "done", Date.now());
    } catch {
      // A ledger that cannot be written is not a reason to fail the Run.
    }
  }

  /** The `after` hook for `argv`, unless the agent was let go or the Run is preserved. */
  async #after(argv: string[]): Promise<void> {
    // No weekly-limit reading after an agent on an API key: it would use the owner's sign-in.
    if (this.#let || this.preserving || this.j.key !== undefined) return;
    if (this.j.managed && this.j.after !== undefined) await this.j.after(argv);
  }

  async #agentRun(
    argv: string[],
    cwd: string,
    stdin: string | undefined,
    timeoutMs: number,
    more: [string, string][],
    follow?: Follow,
  ): Promise<Done> {
    // Looked at and noted with no wait before the start: a release comes either before it
    // (no agent starts, the Run is preserved) or after it (the agent runs on).
    if (this.preserving) throw new Preserved();
    // The one place the agent's own environment is made, for ACP and a detached start alike:
    // the key's entries go to the agent's process, never to the checks, Git or hooks.
    const agent = this.j.key;
    using fence = agent === undefined ? undefined : lockAgentHome(agent.root, agent.agent);
    let key: KeyLaunch | undefined;
    if (agent !== undefined) {
      if (fence === undefined || fence.pending())
        return new Done(undefined, "", "", "the API key agent home is busy or needs cleanup", 0);
      this.j.still?.(argv);
      const k = await agent.launch(argv);
      if ("refused" in k) return new Done(undefined, "", "", k.refused, 0);
      key = k;
      // The key was read with a wait: looked at again, with none before the start.
      if (this.preserving) throw new Preserved();
    }
    this.#launched = true;
    this.j.still?.(argv);
    const folders = [dirname(cwd), agentDir(cwd)];
    let note: KeyCleanup | undefined;
    const beforeAgent =
      agent && key && fence
        ? (pid: number) => {
            const record: KeyCleanup = {
              run: this.id,
              agent: agent.agent,
              repo: str(this.j.handoff, "repo", "name"),
              home: key.home,
              folder: this.folder,
              folders,
              service: agent.service,
              ...identifyKey(key.credential),
              process: keyProcess(pid),
              discard: false,
            };
            try {
              fence.mark(this.j.state, this.id);
              saveKeyCleanup(this.j.state, record);
            } catch (e) {
              // The gate stays shut. A failed directory sync can still have installed the note.
              this.#cleanupPending = hasKeyCleanup(this.j.state, this.id);
              throw e;
            }
            note = record;
            this.#cleanupPending = true;
          }
        : undefined;
    try {
      const env = [...more, ...(key?.set ?? [])];
      return await this.#start(argv, cwd, stdin, timeoutMs, env, beforeAgent, follow);
    } finally {
      if (key !== undefined && note !== undefined) await this.#scrub(key, note);
    }
  }

  async #scrub(key: KeyLaunch, note: KeyCleanup): Promise<void> {
    try {
      if (note.process !== null) {
        if (!(await waitForKeyGroup(note.process.pgid))) throw new Error("agent group still live");
        note.process = null;
        saveKeyCleanup(this.j.state, note);
      }
      if (await key.after(note.folders)) {
        clearKeyCleanup(this.j.state, this.id);
        this.#cleanupPending = false;
        return;
      }
    } catch {
      // The record is kept for a later pass.
    }
    throw new Error("the API key cleanup is pending");
  }

  async #start(
    argv: string[],
    cwd: string,
    stdin: string | undefined,
    timeoutMs: number,
    more: [string, string][],
    beforeAgent: BeforeAgent | undefined,
    follow?: Follow,
  ): Promise<Done> {
    const kind = driverOf(this.cfg.protocol, argv);
    this.send(kind, []);
    // The invocation's own key in the ledger: when it began (a detached agent: its record's start).
    const began = { at: Date.now() };
    if (kind === "acp")
      return this.#acp(argv, cwd, stdin, timeoutMs, more, follow, began.at, beforeAgent);
    const dir = agentDir(cwd);
    const stdout =
      kind === "none" ? join(dir, "stdout.txt") : join(dirname(cwd), "agent-output.jsonl");
    const x = {
      argv,
      cwd,
      set: this.environment(cwd, more),
      timeoutMs,
      maxOutput: this.cfg.max_output_bytes,
      ...(stdin !== undefined ? { stdin } : {}),
    };
    // A detached wrapper sends raw bytes straight to files. Keep protected output
    // in the worker's pipes and preserve the Run on a drain, as with ACP.
    // Only the agent that holds a key stays in pipes: a subscription agent of another
    // Run keeps its detached start and its handover, whatever is registered meanwhile.
    if (this.j.key !== undefined) {
      const output = new OutputBuffer();
      const done = await this.#observe(
        kind,
        argv,
        cwd,
        () => output.view(),
        () =>
          local(
            {
              ...x,
              ...(beforeAgent === undefined ? {} : { beforeAgent }),
              onStdout: (bytes) => output.push(bytes),
              gentle: () => this.preserving,
            },
            this.j.cancel,
          ),
        this.j.billing,
        began,
      );
      return done.masked();
    }
    return this.#observe(
      kind,
      argv,
      cwd,
      () => readOutput(stdout),
      () => {
        const b = this.j.billing;
        const started = launch(x, {
          run: this.id,
          kind,
          dir,
          stdout,
          ...(b ? { billing: b } : {}),
        });
        if ("format" in started) began.at = started.started;
        return "format" in started ? this.#wait(started) : Promise.resolve(started);
      },
      this.j.billing,
      began,
    );
  }

  /**
   * Take over the agent a handover record names, which another worker (or this
   * one before) started: wait for it with the record's own deadline, with the
   * same activity, weekly-limit reading and `after` hook as for an agent this
   * Job started. The Done is the same as if it had run here the whole time.
   */
  async adopt(rec: Handover): Promise<Done> {
    try {
      this.send(rec.kind, []);
      const done = await this.#observe(
        rec.kind,
        rec.argv,
        rec.cwd,
        () => readOutput(rec.files.stdout),
        () => this.#wait(rec),
        rec.billing ?? this.j.billing,
        { at: rec.started },
      );
      requireInfrastructure(done, true);
      return done;
    } finally {
      await this.#after(rec.argv);
    }
  }

  #wait(rec: Handover): Promise<Done> {
    const gentle = this.j.preserving;
    return watch(rec, {
      cancel: this.j.cancel,
      release: this.#released,
      ...(gentle ? { gentle } : {}),
    });
  }

  /** Whether the Run is being preserved (see JobInit.preserving). */
  get preserving(): boolean {
    return this.#early || this.j.preserving?.() === true;
  }

  /** Run `wait` while the agent's output feeds the activity list and the weekly limit. */
  async #observe(
    kind: Exclude<activity.Source, "acp">,
    argv: string[],
    cwd: string,
    read: () => Buffer | undefined,
    wait: () => Promise<Done>,
    billing?: Billing,
    began?: { at: number },
  ): Promise<Done> {
    if (kind === "none") {
      // No event stream: no usage to read, so the invocation is charged as an unknown one.
      const done = await wait();
      const note = new Feed(kind, cwd).startingAt(this.nextEntry);
      this.#bill(billing, began?.at ?? Date.now(), undefined, note);
      this.nextEntry = note.next();
      this.send(undefined, note.take());
      return done;
    }
    const feed = new Feed(kind, cwd).startingAt(this.nextEntry);
    let offset = 0;
    const readNew = (last: boolean) => {
      const bytes = read();
      if (bytes === undefined) return;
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
      done = await wait();
    } finally {
      clearInterval(tick);
    }
    // A Run that failed or was stopped still leaves its week.
    readNew(true);
    this.#bill(
      billing,
      began?.at ?? Date.now(),
      streamUsage(read()?.toString("utf8") ?? "", kind),
      feed,
    );
    this.nextEntry = feed.next();
    this.send(undefined, feed.take());
    let out = feed.lastMessage ?? "";
    if (kind === "claude_stream") {
      const all = read()?.toString("utf8") ?? "";
      const [text] = claudeStream(all, Date.now());
      out = text ?? feed.lastMessage ?? "";
    }
    return done.withOutput(out).masked();
  }

  /** An ACP agent: the prompt goes as the session's prompt; its updates fill the activity list. */
  async #acp(
    argv: string[],
    cwd: string,
    stdin: string | undefined,
    timeoutMs: number,
    more: [string, string][],
    follow?: Follow,
    began = Date.now(),
    beforeAgent?: BeforeAgent,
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
      if (this.j.limits === undefined || this.j.key !== undefined) return;
      const lim = this.#limit(program);
      if (claude.seen !== undefined)
        saveWeek(this.j.limits, (lim?.parser === "claude" ? lim : CLAUDE_LIMIT).key, claude.seen);
      delete claude.seen;
      if (lim?.parser !== undefined && week.seen !== undefined)
        saveWeek(this.j.limits, lim.key, week.seen);
      delete week.seen;
    };
    const parser = this.#limit(program)?.parser;
    const provider = parser === undefined ? {} : { provider: parser };
    const s = {
      cwd,
      prompt,
      ...(follow ? { follow } : {}),
      options: this.cfg.session_options,
      soft: softOptions(this.j.catalog === true),
      feed,
      week,
      claude,
      ...provider,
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
      done = await runAcp(
        program,
        set,
        s,
        timeoutMs,
        this.j.cancel,
        this.j.preserving,
        beforeAgent,
      );
    } finally {
      clearInterval(tick);
    }
    feed.flush(Date.now());
    // The session's own cost (the ACP usage cost) in dollars; the Run's sessions add up in the ledger.
    const cost = feed.usage.cost;
    this.#bill(
      this.j.billing,
      began,
      cost?.currency === "USD" ? { cost_usd: cost.amount } : undefined,
      feed,
    );
    this.nextEntry = feed.next();
    this.send(undefined, feed.take());
    // A session cut off between two ticks still holds usage: it goes now,
    // before the Run's end. The next session goes on from this one's cost,
    // the last it reported, whether or not its final update had one.
    this.sendUsage(feed);
    if (feed.usage.cost !== undefined) this.spent.add(feed.usage.cost);
    keep();
    return done.withOutput(feed.lastMessage ?? "").masked();
  }

  /**
   * The profile's checks on commit `head` of the store `m`, in order, each in a
   * clean copy (a repository of its own that reads the store's objects: a check
   * cannot change the store's configuration, hooks or refs); after a failure
   * the rest are skipped. Each check also gets `more`.
   */
  async checks(
    git: Git,
    m: string,
    base: string,
    head: string,
    more: [string, string][] = [],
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
    const affected = testScope(this.handoff) === "affected";
    for (const [step, argv] of list.entries()) {
      // Affected mode: a check the profile marks full test only is for the full test,
      // whether or not an earlier check failed.
      if (affected && isFullOnly(this.handoff, step)) {
        out.push(leftFact(argv));
        continue;
      }
      if (broken) {
        out.push(skippedFact(argv));
        continue;
      }
      const scope = await this.fresh(`check-${step}`);
      const dir = join(scope, "tree");
      await git.export(m, { dir, index: idx }, head).catch((e: Error) => {
        throw new Error(`no copy of the result for a check: ${e.message}`);
      });
      const paths = join(scope, "changed-paths.nul");
      await changedPaths(git, m, base, head, paths);
      let command = affected ? argv : dropChanged(argv);
      let skippedNeighbors: string[] = [];
      const touched = readPaths(paths);
      const listing = join(scope, "changed.txt");
      writeFileSync(listing, touched.map((p) => `${p}\n`).join(""));
      if (affected && namesChanged(argv)) {
        if (touched.length === 0) {
          await this.drop(scope);
          out.push(leftFact(argv, LEFT_EMPTY_TAIL));
          continue;
        }
        const expanded = withNeighbors(touched, listFiles(dir));
        skippedNeighbors = expanded.skipped;
        command = expandChanged(argv, expanded.paths);
      }
      const inputs: [string, string][] = [
        ["HMU_CHECK_CHANGED_PATHS", resolve(paths)],
        ["HMU_CHECK_CHANGED", resolve(listing)],
        ["HMU_CHECK_SCOPE", affected ? "affected" : "full"],
        ["HMU_CHECK_BASE", base],
        ["HMU_CHECK_HEAD", head],
        ...more,
      ];
      const [entry, done] = await this.watched(command, dir, timeoutMs, inputs);
      await this.drop(scope);
      broken = !done.ok();
      out.push(ranFact(argv, entry, done, command, skippedNeighbors));
    }
    return out;
  }

  /** One check as an entry of the Run's list (its number and how it ended): its command line, its output as it comes, then its end. */
  async watched(
    argv: string[],
    dir: string,
    timeoutMs: number,
    inputs: [string, string][],
  ): Promise<[number, Done]> {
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
    const result = done.withOutput(tail.text, stopped);
    entry.state = result.ok() ? "done" : "failed";
    this.send(undefined, [{ ...entry }]);
    requireInfrastructure(result);
    return [entry.n, result];
  }
}
