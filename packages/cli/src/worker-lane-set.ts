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

import type { Failure } from "./failure.ts";
import type { Unsent } from "./worker-deploy-report.ts";
import type { DrainedRun } from "./worker-drain.ts";
import type { Dry } from "./worker-dry.ts";
import type { Drained } from "./worker-lanes.ts";

/** The lanes that run now. */
export class Lanes {
  /** Each running lane (`addr\0lane`), with its tool ("*") when it is an agent Run. */
  readonly busy = new Map<string, string | undefined>();
  /** The Run or Ticket id each running lane works on now, where it knows one (set from the Runner or Queue). */
  readonly named = new Map<string, string>();
  /** The role of each `<project>/<agent>` address that has lanes. */
  readonly roles = new Map<string, string>();
  /** Whether the worker is draining: it claims nothing and hands over, preserves or stops what runs. */
  draining = false;
  /** The time of the drain request the worker acts on (ISO), once it drains on one. */
  request: string | undefined;
  /** What the drain did with each Run in flight, in order (see `drained`). */
  readonly runs: DrainedRun[] = [];
  /** Whether new Runs are held back (a deploy's quiet window). Unlike a drain, the worker goes on and unsettled work is recovered. */
  holdNew = false;
  /** The deploy rules (project, digest of the argv set) already said not to be approved on this machine. */
  readonly deploySaid = new Set<string>();
  /** The finished deploys whose report the server has not acknowledged (by deploy id): sent again by a later pass. */
  readonly deployUnsent = new Map<string, Unsent>();
  /** Called when a lane starts, ends or names its work: the worker keeps its status snapshot current. */
  changed: () => void = () => {};
  readonly #tasks = new Set<Promise<void>>();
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
  issuesRead: number | undefined;
  /** When the worker last looked at which repositories' CI is due. */
  ciAt: number | undefined;
  /** When the worker should next look at which repositories' main check is due. */
  mainAt: number | undefined;
  worktrees: string | undefined;
  /** Per role address: its last new lane ended without work (worker-dry.ts). */
  readonly dry = new Map<string, Dry>();
  /** Per role address: the hold-back reason already said. */
  readonly drySaid = new Map<string, Set<string>>();
  /** The failures of ended lanes, said by the loop. */
  readonly failures: string[] = [];

  /** Run `task` as lane `key`; it is free again when it ends. */
  spawn(key: string, tool: string | undefined, task: () => Promise<void>): void {
    this.busy.set(key, tool);
    this.changed();
    const p = task()
      .catch((e) => {
        this.failures.push(`${key.split("\0")[0]}: ${(e as Failure).message ?? String(e)}`);
      })
      .finally(() => {
        this.busy.delete(key);
        this.named.delete(key);
        this.#tasks.delete(p);
        this.changed();
        this.#wakeup();
      });
    this.#tasks.add(p);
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
