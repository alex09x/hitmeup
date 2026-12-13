/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Batch landing ("merge train") for the pr_green mode, the GitHub side (no
// Rust counterpart). The commits of a batch are built in order, each on the
// one before it, so pushing the head of a prefix lands every Ticket of that
// prefix. One branch (hitmeup/batch-<id>) and one PR carry the head of the
// chain; its checks are awaited once; green moves the base by one
// fast-forward push. Red: bisect over prefixes (each probe is its own commit
// with its own one rerun) finds the first breaking Ticket; it returns, the
// prefix before it lands by one push, the rest goes back to waiting.
//
// Nothing of the batch is kept on this machine (only the per-commit rerun
// record of queue-rerun.ts): every pass reads the base first, so a restart
// after a push, after some of the steps or in the middle of a bisect comes
// to the same result: what is on the base is merged, the rest continues
// from the base or goes back to waiting.

import { fail } from "./failure.ts";
import type { PullRequest } from "./github.ts";
import {
  type BatchContext,
  batchContext,
  batchPull,
  merged,
  observed,
  ticketOf,
} from "./queue-batch-context.ts";
import type { BatchIo, BatchItem, BatchSettled } from "./queue-batch-types.ts";
import {
  type CheckFailure,
  type CheckWait,
  checksReturned,
  checkWait,
  pushChecked,
} from "./queue-checks.ts";
import { git_, noWord } from "./queue-job.ts";
import { updateBase } from "./runner-git-merge.ts";

type Obj = Record<string, unknown>;

/** How a part of the landing ended: all settled, stopped, or these items are decided again from the base. */
type Ended = "done" | "stopped" | { again: BatchItem[] };

const last = (chain: BatchItem[]) => chain[chain.length - 1] as BatchItem;
const first = (chain: BatchItem[]) => chain[0] as BatchItem;

/**
 * Land `items` (in landing order) as one batch. The steps are returned in
 * item order, one per item; nothing is returned when the Queue was stopped
 * (the next pass reads it all again).
 */
export async function landBatch(io: BatchIo, items: BatchItem[]): Promise<BatchSettled> {
  if (items.length === 0) return { steps: [] };
  const c = await batchContext(io, items);
  let open = items;
  for (;;) {
    const r = await round(c, open);
    if (r === "stopped") return { steps: [] };
    if (r === "done") break;
    open = r.again;
  }
  // The worker says the one result line of the batch once it has sent these steps.
  const steps = items.flatMap((it) => {
    const step = c.steps.get(it);
    return step === undefined ? [] : [{ entry: it.entry, step }];
  });
  return { steps };
}

/** Decide `open` from the base now (landed, moved, chain), then land the chain. */
async function round(c: BatchContext, open: BatchItem[]): Promise<Ended> {
  const b = await c.readBase();
  // 1. What is on the base already landed, whatever its `old` says.
  const rest: BatchItem[] = [];
  for (const it of open) {
    if (await c.onBase(it.head, b)) c.settle(it, merged(b));
    else rest.push(it);
  }
  // 2, 3. The rest continues from the base, as far as each item builds on the one before and is in the store.
  const chain: BatchItem[] = [];
  if (rest[0]?.old === b) {
    for (const it of rest) {
      const prev = chain[chain.length - 1];
      if (prev !== undefined && it.old !== prev.head) break;
      if (!(await c.staged(it))) break;
      chain.push(it);
    }
  }
  for (const it of rest.slice(chain.length)) c.settle(it, observed(b));
  // 4. Nothing to land: no PR and no push, only a stale branch goes.
  if (chain.length === 0) {
    await c.dropBranch();
    return "done";
  }
  return land(c, chain);
}

/** Renew the leases; the items after the kept ones leave the chain. */
async function keep(c: BatchContext, chain: BatchItem[]): Promise<BatchItem[] | "stopped"> {
  const k = await c.io.renew();
  if (k === "stopped") return "stopped";
  const kept = c.held(k.kept, chain);
  if (kept === chain.length) return chain;
  for (const it of chain.slice(kept)) c.settle(it, observed(c.b || first(chain).old));
  c.io.say(`batch ${c.io.batchId}: ${kept} of ${chain.length} still hold; the chain is cut`);
  return chain.slice(0, kept);
}

/** Publish the head of the chain, wait for its checks, and land it or bisect it. */
async function land(c: BatchContext, start: BatchItem[]): Promise<Ended> {
  let chain = start;
  let pr: PullRequest | undefined;
  outer: for (;;) {
    const k = await keep(c, chain);
    if (k === "stopped") return "stopped";
    chain = k;
    if (chain.length === 0) {
      await c.dropBranch();
      return "done";
    }
    const head = last(chain).head;
    await c.publish(head);
    pr ??= await batchPull(c, chain);
    const waiting: Obj = {
      action: "github_waiting",
      pr_number: pr.number,
      pr_url: pr.url,
      branch: c.branch,
      branch_url: `${c.link.link}/tree/${c.branch}`,
    };
    for (const it of chain) await c.io.report(it.entry, waiting);
    c.io.say(
      `batch ${c.io.batchId}: waiting for the checks of ${head.slice(0, 12)} (${chain.length} Tickets) on ${pr.url}`,
    );
    if (c.io.env.var("HMU_QUEUE_ENDS_AFTER_WAIT") !== undefined)
      throw fail("client.test", "ended while waiting for checks");

    const wait = checkWait(c.io);
    const w = await c.wait(chain, last(chain), pr, wait);
    if (w.kind === "stopped") return "stopped";
    if (w.kind === "ended" && w.value === "cut") continue;
    if (w.kind === "ended") return { again: chain };
    if (w.kind === "green") {
      const p = await push(c, chain, pr, wait);
      if (p === "cut") continue;
      return p;
    }
    if (w.kind === "timeout") return checksFailed(c, chain, w);

    // Red: bisect over prefixes. Prefix g is known green, prefix r known red.
    let [g, r, failure] = [0, chain.length, w];
    let greenWait = wait;
    while (r - g > 1) {
      const mid = Math.floor((g + r) / 2);
      const probe = chain[mid - 1] as BatchItem;
      await c.publish(probe.head);
      c.io.say(`batch ${c.io.batchId}: checking the first ${mid} of ${chain.length}`);
      const probeWait = checkWait(c.io);
      const v = await c.wait(chain, probe, pr, probeWait);
      if (v.kind === "stopped") return "stopped";
      if (v.kind === "ended" && v.value === "cut") continue outer;
      if (v.kind === "ended") return { again: chain };
      // A missing answer cannot narrow the search for a red prefix.
      if (v.kind === "timeout") return checksFailed(c, chain, v, probe);
      if (v.kind === "green") {
        g = mid;
        greenWait = probeWait;
      } else [r, failure] = [mid, v];
    }
    const bad = chain[r - 1] as BatchItem;
    c.settle(bad, checksReturned(failure, bad.head));
    for (const it of chain.slice(r)) c.settle(it, observed(c.b));
    chain = chain.slice(0, g);
    if (chain.length === 0) {
      await c.dropBranch();
      return "done";
    }
    // The branch goes back to the red head, so that the push of the green
    // prefix does not merge the PR: a replay after a crash finds it open.
    await c.publish(bad.head);
    const p = await push(c, chain, pr, greenWait);
    if (p === "cut") continue;
    return p;
  }
}

async function checksFailed(
  c: BatchContext,
  chain: BatchItem[],
  failure: CheckFailure,
  tip = last(chain),
): Promise<Ended> {
  for (const it of chain)
    c.settle(it, it === tip ? checksReturned(failure, tip.head) : observed(c.b));
  await c.dropBranch();
  return "done";
}

async function push(
  c: BatchContext,
  chain: BatchItem[],
  pr: PullRequest,
  wait: CheckWait,
): Promise<Ended | "cut"> {
  const tip = last(chain);
  const answer = await pushChecked(
    c.io,
    ticketOf(tip),
    wait,
    (limit) => c.wait(chain, tip, pr, limit),
    () => pushBatch(c, chain),
  );
  if (answer.kind === "pushed") return answer.value;
  if (answer.kind === "stopped") return "stopped";
  if (answer.kind === "ended") return answer.value === "cut" ? "cut" : { again: chain };
  return checksFailed(c, chain, answer);
}

/**
 * Move the base by one fast-forward push to the head of `chain`, which is
 * green, only while every item of it still holds its lease and the base is
 * the chain's first `old`; read back.
 */
async function pushBatch(
  c: BatchContext,
  chain: BatchItem[],
): Promise<{ value: Ended | "cut" } | { expected: string[] }> {
  const k = await c.io.renew();
  if (k === "stopped") return { value: "stopped" };
  if (c.held(k.kept, chain) < chain.length) return { value: "cut" };
  const old = first(chain).old;
  const head = last(chain).head;
  if ((await c.readBase()) !== old) return { value: { again: chain } };
  const pushed = await updateBase(c.git, c.m, c.remote, c.base, old, head);
  if (c.io.env.var("HMU_QUEUE_ENDS_AFTER_BATCH_PUSH") !== undefined)
    throw fail("client.test", "ended after the batch push");
  // No credentials: the push is not run again, and nothing else asks the remote in this pass.
  if (pushed?.credentials) throw noWord(pushed.why);
  let after: string;
  try {
    after = await c.readBase();
  } catch (e) {
    throw noWord(
      pushed === undefined
        ? (e as Error).message
        : `${pushed.why} Read-back: ${(e as Error).message}`,
    );
  }
  if (await git_(c.onBase(head, after))) {
    for (const it of chain) c.settle(it, merged(after));
    await c.dropBranch();
    return { value: "done" };
  }
  // Moved by someone else: decided again from the base.
  if (after !== old) return { value: { again: chain } };
  if (pushed?.expectedChecks !== undefined) return { expected: pushed.expectedChecks };
  if (pushed?.refused) {
    c.settle(first(chain), { action: "refused", base: old, why: pushed.why });
    for (const it of chain.slice(1)) c.settle(it, { action: "unknown", why: pushed.why });
    await c.dropBranch();
    return { value: "done" };
  }
  throw noWord(pushed?.why ?? "The remote still holds the expected old SHA.");
}
