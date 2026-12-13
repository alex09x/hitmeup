/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The lanes that run now, with the Run or Ticket each works on and the hook
// that keeps the worker's status snapshot current (worker-drain.ts).

import type { LimitsPush } from "./agent-limits-push.ts";
import type { Failure } from "./failure.ts";
import type { Unsent } from "./worker-deploy-report.ts";
import type { DrainedRun } from "./worker-drain.ts";
import type { Dry } from "./worker-dry.ts";
import { KeyCleanupRetries } from "./worker-key-retry.ts";
import { shortRole } from "./worker-lane-drain.ts";
import type { Drained } from "./worker-lanes.ts";

/** The lanes that run now. */
export class Lanes {
  readonly keyCleanup = new KeyCleanupRetries();
  /** Each running lane (`addr\0lane`), with its tool ("*") when it is an agent Run. */
  readonly busy = new Map<string, string | undefined>();
  /** The Run or Ticket id each running lane works on now, where it knows one (set from the Runner or Queue). */
  readonly named = new Map<string, string>();
  /** The role of each `<project>/<agent>` address that has lanes. */
  readonly roles = new Map<string, string>();
  /** Whether the worker is draining: it claims nothing and hands over, preserves or stops what runs. */
  draining = false;
  /** Whether a `--full` drain's wait is on: only the short roles claim (worker-full-drain.ts). */
  waiting = false;
  /** The line said when a `--full` drain reached its limit. */
  limit: string | undefined;
  /** The time of the drain request the worker acts on (ISO), once it drains on one. */
  request: string | undefined;
  /** What the drain did with each Run in flight, in order (see `drained`). */
  readonly runs: DrainedRun[] = [];
  /**
   * The lanes (`addr\0lane`) whose Run the drain dealt with while the lane goes
   * on: during a `--full` drain's wait, a long Run let go before its agent
   * started, whose claim the lane keeps renewed (runner-hold.ts). No agent runs
   * in it: it is no long work to wait for and takes no agent place.
   */
  readonly settled = new Set<string>();
  /** Whether new Runs are held back (a deploy's quiet window). Unlike a drain, the worker goes on and unsettled work is recovered. */
  holdNew = false;
  /** The deploy rules (project, digest of the argv set) already said not to be approved on this machine. */
  readonly deploySaid = new Set<string>();
  /** The finished deploys whose report the server has not acknowledged (by deploy id): sent again by a later pass. */
  readonly deployUnsent = new Map<string, Unsent>();
  /** Called when a lane starts, ends or names its work: the worker keeps its status snapshot current. */
  changed: () => void = () => {};
  readonly #tasks = new Set<Promise<void>>();
  /** The running lanes' tasks by key; each settles (never rejects) when its lane ends. */
  readonly #running = new Map<string, Promise<void>>();
  #wakeup: () => void = () => {};
  said: string | undefined;
  catalogSaid: string | undefined;
  migrationSaid: string | undefined;
  /** The missing machine settings were written to the log (once per process). */
  missingSaid = false;
  /** The roles said to have lost their grant, each with its cause. */
  readonly lost = new Map<string, string>();
  readonly floors = new Map<string, string>();
  swept: number | undefined;
  /** When each Queue role (`addr`) last had its prune-only pass scheduled. */
  readonly pruned = new Map<string, number>();
  limitsRead: number | undefined;
  /** When the worker last read the Claude week (its own time, so Codex's does not delay it). */
  claudeRead: number | undefined;
  /** What the worker last pushed of its agents' limits report, and when it tried (agent-limits-push.ts). */
  readonly limitsPush: LimitsPush = {};
  issuesRead: number | undefined;
  /** When the worker last looked at which repositories' CI is due. */
  ciAt: number | undefined;
  /** When the worker should next look at which repositories' main check is due. */
  mainAt: number | undefined;
  worktrees: string | undefined;
  /** Per role address: its last new lane ended without work (worker-dry.ts). */
  readonly dry = new Map<string, Dry>();
  readonly runtime = new Map<string, import("./worker-lane-runtime.ts").LaneRuntime>();
  readonly retired = new Set<import("./worker-lane-runtime.ts").LaneRuntime>();
  /** The last full machine report a pass built, which a drain resends with `draining` (worker-drain-report.ts). */
  lastReport: Record<string, unknown> | undefined;
  /** The failures of ended lanes, said by the loop. */
  readonly failures: string[] = [];

  /** Run `task` as lane `key`; it is free again when it ends. */
  spawn(key: string, tool: string | undefined, task: () => Promise<void>): void {
    this.busy.set(key, tool);
    this.changed();
    const p = task()
      .then(() => {
        const runtime = this.runtime.get(key);
        if (runtime !== undefined) runtime.error = undefined;
      })
      .catch((e) => {
        const message = (e as Failure).message ?? String(e);
        const runtime = this.runtime.get(key);
        if (runtime?.error === message) return;
        if (runtime !== undefined) runtime.error = message;
        this.failures.push(`${key.split("\0")[0]}: ${message}`);
      })
      .finally(() => {
        this.busy.delete(key);
        this.named.delete(key);
        this.settled.delete(key);
        this.#tasks.delete(p);
        if (this.#running.get(key) === p) this.#running.delete(key);
        this.changed();
        this.#wakeup();
      });
    this.#tasks.add(p);
    this.#running.set(key, p);
  }

  /** Resolves when lane `key` ends; at once when it does not run. */
  whenFree(key: string): Promise<void> {
    return this.#running.get(key) ?? Promise.resolve();
  }

  /** Record (or, with undefined, forget) the Run or Ticket id of lane `key`. */
  name(key: string, id: string | undefined): void {
    if (!this.busy.has(key)) return;
    if (id === undefined) this.named.delete(key);
    else this.named.set(key, id);
    this.changed();
  }

  /**
   * Record what the drain did with Run `id` of lane `key` (handed over,
   * preserved or stopped): once per Run; the record, or undefined when the Run
   * was recorded already.
   */
  drained(key: string, outcome: Drained, id: string): DrainedRun | undefined {
    if (this.busy.has(key)) this.settled.add(key);
    if (this.runs.some((r) => r.id === id)) return undefined;
    const address = key.split("\0")[0] ?? "";
    const run = { outcome, id, role: this.roles.get(address) ?? "agent", address };
    this.runs.push(run);
    this.changed();
    return run;
  }

  get empty(): boolean {
    return this.#tasks.size === 0;
  }

  /** Resolves when a lane ends. */
  ended(): Promise<void> {
    return new Promise((r) => {
      this.#wakeup = r;
    });
  }

  async settleAll(): Promise<void> {
    while (this.#tasks.size > 0) await Promise.allSettled([...this.#tasks]);
  }

  /** Agent lanes now, in all. */
  agentLanes(): number {
    return [...this.busy.values()].filter((t) => t !== undefined).length;
  }

  /**
   * The agent lanes that take an agent place: less the settled ones, whose Run
   * the drain let go before its agent started and whose claim the lane only
   * keeps renewed. What the worker's room is counted from (the agent catalog).
   */
  agentPlaces(): number {
    let n = 0;
    for (const [key, tool] of this.busy) if (tool !== undefined && !this.settled.has(key)) n += 1;
    return n;
  }

  /**
   * The role lanes (`addr\0lane`) whose role does long work (shortRole), which a
   * `--full` drain waits for; not a settled one (one the wait let go before its
   * agent started, whose lease the lane keeps).
   */
  longLanes(): string[] {
    return [...this.busy.keys()].filter((key) => {
      const [address = "", lane = ""] = key.split("\0");
      // The worker's own lanes (`name\0`) are no role's: the drain itself ends them.
      if (lane === "" || shortRole(this.roles.get(address))) return false;
      return !this.settled.has(key);
    });
  }

  /** The Run lanes now (shape, build, review): the agent lanes less the chat answers. */
  runLanes(): number {
    let n = 0;
    for (const [key, tool] of this.busy) {
      if (tool === undefined) continue;
      if (this.roles.get(key.split("\0")[0] ?? "") === "chat") continue;
      n += 1;
    }
    return n;
  }
}
