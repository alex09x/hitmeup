/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// What a Runner keeps on disk so that a crash or a lost answer never makes
// two Runs, loses a result, or sends one twice (crates/hmu/src/runner_state.rs):
// - `lock`: held by the one Runner process that works on this state;
// - `claim.json`: the key of the claim it asks with, kept before the first
//   ask and used until a Run was kept for it;
// - `runs/<run id>.json`: one record per Run, from its hand-off to the end.
//   `end` is saved before the result is pushed, so after a crash the Runner
//   knows the exact commit its ref must be at and sends the same end with
//   the same key. A Run with no `end` had its Runner die under it.
// Files are owner-only and replaced whole.

import { randomBytes } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { files } from "@hitmeup/client";
import { maskRegistered } from "@hitmeup/proto";
import { type FileLock, tryLock } from "./lock.ts";
import { releasePin } from "./route-gone.ts";
import { maskEndText } from "./runner-report.ts";

/** One Run of this Runner, as kept. */
export interface Kept {
  /** The hand-off the server gave. */
  handoff: Record<string, unknown>;
  /** The key of this Run's end. */
  end_key: string;
  /** The end as it will be sent, once known. */
  end: Record<string, unknown> | null;
  push_refusals: number;
  last_push_refusal: string | null;
  /**
   * Set when the server answered that the Run is gone: its end is never sent
   * again, and what is left is to keep its folder as a carry-over.
   */
  gone?: boolean;
  /** A capacity refusal before launch must be retried as a withdrawal. */
  withdraw?: true;
  /** Original folder of a Run whose salvage has been requested. */
  salvage_folder?: string;
  /**
   * Set when a drain let the Run go before any agent of it started and no work
   * of it was saved: the next worker renews it and begins it again (runner-restart.ts).
   */
  restart?: boolean;
  modelRetry?: { agent: string; refused: string[] };
}

const run = (k: Kept) => (k.handoff.run ?? {}) as Record<string, unknown>;
export const keptId = (k: Kept) => (typeof run(k).id === "string" ? (run(k).id as string) : "");
export const keptFence = (k: Kept) =>
  typeof run(k).fence === "number" ? (run(k).fence as number) : 0;
export const isShape = (k: Kept) => run(k).purpose === "shape";
export const isPlanReview = (k: Kept) => run(k).purpose === "plan_review";
/** Whether the Run of `k` is a Ticket review: the reviewer's verdict on a candidate. */
export const isReview = (k: Kept) => run(k).purpose === "review";
/** Whether the Run of `k` is a lead Run: one decision on a Ticket that reviews could not settle. */
export const isLead = (k: Kept) => run(k).purpose === "lead";
/** Whether the Run of `k` is the lead round of a plan the reviews could not settle. */
export const isPlanLead = (k: Kept) => run(k).purpose === "plan_lead";
/** Whether the Run of `k` is about a Request (a shape Run, a plan review or a plan lead round). */
export const isRequestRun = (k: Kept) => isShape(k) || isPlanReview(k) || isPlanLead(k);
/** The route family of the Run of `k`: where its claim, renewal, activity and end go. */
export function runKind(
  k: Kept,
): "shape-runs" | "plan-reviews" | "plan-leads" | "lead-runs" | "runs" {
  if (isShape(k)) return "shape-runs";
  if (isLead(k)) return "lead-runs";
  if (isPlanLead(k)) return "plan-leads";
  return isPlanReview(k) ? "plan-reviews" : "runs";
}
export function keptName(k: Kept): string {
  const o = k.handoff[isRequestRun(k) ? "request" : "ticket"] as { name?: unknown } | undefined;
  return typeof o?.name === "string" ? o.name : "?";
}

const ASKING = "claim.json";
const SHAPE_ASKING = "shape-claim.json";
export const PLAN_ASKING = "plan-review-claim.json";
export const LEAD_ASKING = "lead-claim.json";
export const PLAN_LEAD_ASKING = "plan-lead-claim.json";
const runs = (state: string) => join(state, "runs");

/** `n` random bytes as hex. */
export const randomHex = (n: number) => randomBytes(n).toString("hex");

/** Take the lock of `state` for this process; another Runner on this state is refused. */
export function lockState(state: string): FileLock {
  files.createDir(state);
  const held = tryLock(join(state, "lock"));
  if (held === undefined) {
    throw new Error(`another Runner works with ${state} already; one Runner per agent and machine`);
  }
  return held;
}

type Make = (key: string) => Record<string, unknown>;

function claimBody(
  state: string,
  name: string,
  make: Make,
  replay: boolean,
  /** Whether the body carries an `allowed` list (a plan review's or plan lead's has none). */
  listed = true,
): Record<string, unknown> {
  files.createDir(state);
  const path = join(state, name);
  let key: string;
  let text: string | undefined;
  try {
    text = readFileSync(path, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT")
      throw new Error(`${path}: ${(e as Error).message}`);
  }
  if (text === undefined) key = randomHex(16);
  else {
    let v: Record<string, unknown>;
    try {
      v = JSON.parse(text);
    } catch (e) {
      throw new Error(`${path}: ${(e as Error).message}`);
    }
    if (typeof v.key !== "string" || v.key === "")
      throw new Error(`${path}: the claim key is missing`);
    // A whole body is replayed as it was; a file of an unlisted kind is whole beyond its key.
    if (replay && (listed ? Array.isArray(v.allowed) : Object.keys(v).length > 1)) return v;
    // A pre-v59 file kept just the key.
    if (listed && !Array.isArray(v.allowed) && Object.keys(v).length !== 1) {
      throw new Error(`${path}: the claim inputs are damaged`);
    }
    key = v.key;
  }
  const body = make(key);
  files.save(state, name, JSON.stringify(body));
  return body;
}

/** The claim to send: the saved one replayed, or a new one with a new key. */
export const asking = (state: string, make: Make) => claimBody(state, ASKING, make, true);
export const shapeAsking = (state: string, make: Make) =>
  claimBody(state, SHAPE_ASKING, make, true);
export const planAsking = (state: string, make: Make) =>
  claimBody(state, PLAN_ASKING, make, true, false);
export const leadAsking = (state: string, make: Make) => claimBody(state, LEAD_ASKING, make, true);
export const planLeadAsking = (state: string, make: Make) =>
  claimBody(state, PLAN_LEAD_ASKING, make, true, false);
/** Queue claims keep the key and take policy from this invocation. */
export const queueAsking = (state: string, make: Make) => claimBody(state, ASKING, make, false);

/** Keep `k` (its Run was claimed, or its end is known now). */
export function keep(state: string, k: Kept): void {
  files.createDir(state);
  files.createDir(runs(state));
  const safe: Kept = {
    ...k,
    end: k.end === null ? null : maskEndText(k.end),
    last_push_refusal: k.last_push_refusal === null ? null : maskRegistered(k.last_push_refusal),
  };
  files.save(runs(state), `${keptId(k)}.json`, JSON.stringify(safe, null, 2));
}

/** Mark kept Run `k` to begin again in the next worker (see Kept.restart). */
export function markRestart(state: string, k: Kept): void {
  if (k.end !== null || k.restart === true) return;
  k.restart = true;
  keep(state, k);
}

/** The claim key did its work: the next claim gets a new key. */
export const nextClaim = (state: string) => files.remove(state, ASKING);
export const nextShapeClaim = (state: string) => files.remove(state, SHAPE_ASKING);
export const nextPlanClaim = (state: string) => files.remove(state, PLAN_ASKING);
export const nextLeadClaim = (state: string) => files.remove(state, LEAD_ASKING);
export const nextPlanLeadClaim = (state: string) => files.remove(state, PLAN_LEAD_ASKING);

/** The Run with id `id` is settled: its record goes. */
export const forget = (state: string, id: string) => {
  files.remove(runs(state), `${id}.json`);
  releasePin(id);
};

/** Every Run kept here, by id; a record that cannot be read stops the Runner. */
export function all(state: string): Kept[] {
  const dir = runs(state);
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw new Error(`${dir}: ${(e as Error).message}`);
  }
  return names
    .filter((n) => n.endsWith(".json") && !n.startsWith("."))
    .sort()
    .map((n) => {
      const p = join(dir, n);
      try {
        const k = JSON.parse(readFileSync(p, "utf8")) as Kept;
        k.push_refusals ??= 0;
        k.last_push_refusal ??= null;
        k.end ??= null;
        return k;
      } catch (e) {
        throw new Error(`${p}: ${(e as Error).message}`);
      }
    });
}
