/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The batch pass of the Queue worker (the merge train, no Rust counterpart).
// A claim whose entry has a batch id comes here, whatever is left of the
// batch; the members' phases decide what happens:
// - all in checking (a fresh batch, or a lone member that never recorded an
//   intent): the leases are renewed, an accepted already-done member is
//   confirmed against main as the single path does (it has no commit), the
//   chain of the others is built (prepareBatch), each
//   Ticket that left it gets the single path's step, and the intents are
//   recorded one at a time in chain order; the first that does not answer
//   `landing` ends the chain there, and the rest is released;
// - some with an intent (a replayed claim, or a recovery after the leases
//   expired): the chain is their recorded old/head, members in checking are
//   released, and landBatch decides from the base what already landed.
// Then the chain lands (landBatch) and its steps are sent one by one in item
// order; a landed member is finished through the worker's observation record,
// as a single landing is. The claim key stays until every step is sent, so a
// restart replays the open rest of the batch and ends in the same result.

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fail } from "./failure.ts";
import { at } from "./json.ts";
import { line } from "./msgfmt.ts";
import { ticketOf } from "./queue-batch-context.ts";
import { landBatch } from "./queue-batch-green.ts";
import {
  type BatchWorker,
  batchIo,
  nameOf,
  preparedBatch,
  RELEASE,
  renewAll,
  type Tally,
} from "./queue-batch-io.ts";
import type { BatchItem, BatchStep } from "./queue-batch-types.ts";
import { checkBinding } from "./queue-cleanup.ts";
import { confirmUnderLease, isAlreadyDone } from "./queue-confirm.ts";
import { config, field, noWord } from "./queue-job.ts";
import * as kept from "./runner-state.ts";
import { Watch } from "./runner-watch.ts";

type Obj = Record<string, unknown>;

/** Whether claimed entry `q` is a member of a batch: it has a batch id, whatever else is left of it. */
export const inBatch = (q: Obj): boolean => typeof at(q, "batch_id") === "number";

/**
 * Whether the claim asks for a batch: a new claim does; a saved one replays
 * as it was sent, so a key an older worker sent without the flag goes on
 * without it (the server refuses a key repeated with another flag).
 */
export function asksBatch(state: string): boolean {
  let text: string;
  try {
    text = readFileSync(join(state, "claim.json"), "utf8");
  } catch {
    return true;
  }
  try {
    return (JSON.parse(text) as Obj).batch === true;
  } catch {
    // A damaged file is refused where the claim body is read.
    return true;
  }
}

/** A member that recorded its landing intent (landing), or whose result is unknown. */
const recorded = (q: Obj) => q.phase === "landing" || q.phase === "unknown";

/** What the server said of an entry after a step: its state, or that it no longer holds it. */
function stateOf(a: Obj | undefined): string {
  if (a === undefined) return "not held any more";
  return typeof a.state === "string" ? a.state : "?";
}

function runs(n: number): string {
  if (n === 0) return "no check run";
  return n === 1 ? "one check run" : `${n} check runs`;
}

/** The one line of a batch pass. */
export const summary = (t: Tally) =>
  `batch of ${t.members}: landed ${t.landed}, returned ${t.returned}, rebuilt ${t.rebuilt}, ${runs(t.checks)}`;

/**
 * The batch pass for the claimed `members` (`[entry, ...batch]`, in landing
 * order); whether it did work (false: stopped, nothing sent, the claim kept).
 */
export async function batchPass(w: BatchWorker, members: Obj[]): Promise<boolean> {
  const id = at(members[0], "batch_id") as number;
  for (const q of members) checkBinding(w.cfg, q);
  const t: Tally = { members: members.length, landed: 0, returned: 0, rebuilt: 0, checks: 0 };
  const chain = members.some(recorded)
    ? await resumed(w, id, members, t)
    : await fresh(w, id, members, t);
  if (chain === undefined || w.stop.isPreserving) return false;
  const steps = chain.length === 0 ? [] : (await landBatch(batchIo(w, id, chain, t), chain)).steps;
  // Stopped while it landed: nothing is sent; the claim replays and the base decides again.
  if (w.stop.isHalted) return false;
  const doubt = await settle(w, chain, steps, t);
  w.say(summary(t));
  if (doubt !== undefined) throw noWord(doubt);
  kept.nextClaim(w.state);
  return true;
}

/** A batch none of whose members recorded an intent: build it and record the intents; the chain, or undefined when stopped. */
async function fresh(
  w: BatchWorker,
  id: number,
  members: Obj[],
  t: Tally,
): Promise<BatchItem[] | undefined> {
  const begun = performance.now();
  const leaseMs = at(members[0], "lease_ms");
  if (typeof leaseMs !== "number") throw config("Queue lease is missing.");
  const renewed = await renewAll(w, members, "checking");
  if (renewed === "stopped") return undefined;
  // A member the server took back is not built on: the order is built again without it.
  const held = members.filter((q, i) => {
    const a = renewed.answers[i];
    if (a?.phase === "checking") return true;
    t.rebuilt++;
    w.say(`${nameOf(q)}: not in the batch (${stateOf(a)})`);
    return false;
  });
  const watch = new Watch(begun, leaseMs);
  // An accepted already-done member has no commit: main is compared with its head, as the single path does.
  for (const q of held.filter(isAlreadyDone)) {
    const end = await confirmUnderLease(w, q, watch);
    if (end === undefined || w.stop.isPreserving) return undefined;
    const a = await w.stepOrGone(q, end);
    if (a?.state === "done") t.landed++;
    else t.returned++;
    w.say(`${nameOf(q)}: ${stateOf(a)}`);
  }
  const built = held.filter((q) => !isAlreadyDone(q));
  if (built.length === 0) return [];
  const p = await preparedBatch(w, built, watch, (s) => w.say(`batch ${id}: ${s}`));
  if (p === undefined || w.stop.isPreserving) return undefined;
  // A Ticket that left the chain goes the single path's way (a conflict: the rebase Run).
  for (const l of p.left) {
    const a = await w.stepOrGone(l.entry, l.step);
    if (a?.state === "done") t.landed++;
    else t.returned++;
    w.say(`${nameOf(l.entry)}: ${stateOf(a)}`);
  }
  return intents(w, id, p.items, t);
}

/**
 * Record the intents of `items` one at a time in chain order. The first that
 * does not answer `landing` ends the chain: the items after it are released.
 */
async function intents(
  w: BatchWorker,
  id: number,
  items: BatchItem[],
  t: Tally,
): Promise<BatchItem[]> {
  const chain: BatchItem[] = [];
  for (const [i, it] of items.entries()) {
    const body = it.intent ?? { action: "intent", old: it.old, head: it.head, checks: [] };
    const a = await w.stepOrGone(it.entry, body);
    if (a?.phase === "landing") {
      if (typeof body.checked_by === "string")
        w.say(
          `${nameOf(it.entry)}: checked by Run ${body.checked_by}; its checks are not run again`,
        );
      chain.push(it);
      continue;
    }
    t.rebuilt++;
    w.say(`${nameOf(it.entry)}: not landing (${stateOf(a)}); the entry waits`);
    const rest = items.slice(i + 1);
    for (const r of rest) {
      await w.stepOrGone(r.entry, RELEASE);
      t.rebuilt++;
    }
    w.say(
      `batch ${id}: the chain is cut at ${nameOf(it.entry)}: ${chain.length} recorded, ${rest.length} released`,
    );
    break;
  }
  return chain;
}

/** A batch with recorded intents: the chain is their old/head; members still in checking are released. */
async function resumed(w: BatchWorker, id: number, members: Obj[], t: Tally): Promise<BatchItem[]> {
  const items: BatchItem[] = [];
  let released = 0;
  for (const q of members) {
    if (recorded(q)) {
      const [old, head, ref] = [field(q, "old"), field(q, "head"), field(q, "staging_ref")];
      items.push({ entry: q, old, head, ref });
      continue;
    }
    await w.stepOrGone(q, RELEASE);
    t.rebuilt++;
    released++;
  }
  const unknown = items.filter((it) => it.entry.phase === "unknown").length;
  w.say(
    `batch ${id}: resumed with ${items.length - unknown} landing, ${unknown} unknown, ${released} released`,
  );
  return items;
}

/**
 * Send the settled steps one by one in item order. A landed member is
 * finished through the observation record (its recovery ref, the folder);
 * a member the server already released answers run_gone, which is not an
 * error. What is left in doubt (a refused or unknown push), or undefined.
 */
async function settle(
  w: BatchWorker,
  chain: BatchItem[],
  steps: BatchStep[],
  t: Tally,
): Promise<string | undefined> {
  const items = new Map(chain.map((it) => [it.entry, it]));
  const limit = Number(w.env.var("HMU_QUEUE_ENDS_AFTER_SETTLES"));
  let doubt: string | undefined;
  for (const [n, s] of steps.entries()) {
    const it = items.get(s.entry) as BatchItem;
    const action = s.step.action;
    if (action === "github_merged") {
      const landing = { ...s.entry, name: ticketOf(it), old: it.old, head: it.head };
      w.keepObservation({ ...landing, staging_ref: it.ref }, s.step);
      await w.finishObservation();
      t.landed++;
    } else {
      const a = await w.stepOrGone(s.entry, s.step);
      if (action === "github_returned") t.returned++;
      else if (action === "observed") t.rebuilt++;
      else if (action === "refused" || action === "unknown") doubt = refusal(s.step, a);
      w.say(`${ticketOf(it)}: ${stateOf(a)}`);
    }
    if (n + 1 === limit) throw fail("client.test", `ended after ${n + 1} settled steps`);
  }
  return doubt;
}

/** Why the batch is still in doubt after a refused or unknown push, as the single path says it. */
function refusal(step: Obj, answer: Obj | undefined): string {
  const why = line(typeof step.why === "string" ? step.why : "The remote refused the update.", 600);
  if (step.action !== "refused") return `Landing, result unknown. ${why}`;
  const n = typeof answer?.refusals === "number" ? answer.refusals : 0;
  return `The remote refused the update (${n} of 3). ${why}`;
}
