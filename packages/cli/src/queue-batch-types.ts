/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Batch landing ("merge train") contract for the pr_green mode: the types that
// batch preparation, batch landing and the worker share. Types only.

import type { Env } from "./env.ts";
import type { RunnerConfig } from "./runner-config.ts";

type Obj = Record<string, unknown>;

/** One Ticket of the chain after its commit was built. */
export interface BatchItem {
  /** The claim hand-off object of the entry (id, fence, name, repo, phase, batch_id, batch_pos, ...). */
  entry: Obj;
  /** The commit it was built on: the base for the first item, the previous item's head for the next. */
  old: string;
  /** The built commit. */
  head: string;
  /** The staging recovery ref of `head`. */
  ref: string;
  /** The `intent` step body the preparation ended in (its checks); none for a resumed item. */
  intent?: Obj;
}

/** A Ticket that left the chain while it was built. */
export interface BatchLeft {
  entry: Obj;
  /** The exact step body the single-Ticket path sends for it: `red`, `recheck` or `contained`. */
  step: Obj;
}

/** The result of preparing a batch; `items` are in landing order. */
export interface BatchPrepared {
  items: BatchItem[];
  left: BatchLeft[];
}

/**
 * One step body for one entry. A step for an entry the server already
 * released may be answered with run_gone; the sender tolerates that.
 */
export interface BatchStep {
  entry: Obj;
  step: Obj;
}

/**
 * The final step of every item that the server did not already release:
 * `github_merged` (with the base observed after the push), `github_returned`
 * with reason `checks` and the failing check names, `observed` with
 * `contains_head: false` (back to waiting, rebuilt in the next round), or
 * `refused`/`unknown` for the push outcomes the single path knows.
 */
export interface BatchSettled {
  steps: BatchStep[];
}

/** What batch landing needs from its worker. */
export interface BatchIo {
  env: Env;
  state: string;
  cfg: RunnerConfig;
  /** Names the branch and the PR of the batch. */
  batchId: number;
  say(text: string): void;
  /**
   * Renew every member's lease in chain order. `kept` is the number of leading
   * items (of the items handed to landBatch, in their order, the ones already
   * on the base included) that still hold their lease in phase landing; items
   * after the first one that does not are no longer part of the chain.
   */
  renew(): Promise<{ kept: number } | "stopped">;
  /** One step for one entry, with that entry's own fence; returns the server reply. */
  report(entry: Obj, body: Obj): Promise<Obj>;
  /** Report the tests that failed and then passed on the one rerun (as in GreenIo). */
  flaky(body: Obj): Promise<Obj>;
  stopped: Promise<unknown>;
}
