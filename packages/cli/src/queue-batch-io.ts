/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// What the batch pass of the Queue worker (queue-batch.ts) does with the
// server for every member at once (no Rust counterpart): the leases renewed
// in chain order, each with the member's own fence; the preparation of the
// chain under those leases; and the BatchIo that batch landing
// (queue-batch-green.ts) runs with.

import { at } from "./json.ts";
import { prepareBatch } from "./queue-batch-prepare.ts";
import type { BatchIo, BatchItem, BatchPrepared } from "./queue-batch-types.ts";
import { noWord } from "./queue-job.ts";
import { type Leased, settled } from "./queue-prepare.ts";
import type { Watch } from "./runner-watch.ts";

type Obj = Record<string, unknown>;

/** What the batch pass needs of the Queue worker. */
export interface BatchWorker extends Leased {
  readonly root: string;
  post(path: string, body: unknown): Promise<Obj>;
  /** One step of an entry with its own fence; undefined when the server says it is gone. */
  stepOrGone(q: Obj, body: Obj): Promise<Obj | undefined>;
  keepObservation(q: Obj, body: Obj): void;
  finishObservation(): Promise<boolean>;
}

/** What a batch pass counts for its one line. */
export interface Tally {
  members: number;
  landed: number;
  returned: number;
  rebuilt: number;
  /** The commits whose GitHub checks were awaited. */
  checks: number;
}

export const RENEW: Obj = { action: "renew" };
export const RELEASE: Obj = { action: "release" };

/** The Ticket a member is: its hand-off's name, else its entry id. */
export const nameOf = (q: Obj): string => {
  const n = at(q, "name");
  return typeof n === "string" && n !== "" ? n : `entry ${String(at(q, "id"))}`;
};

/**
 * Renew every member of `entries` in order, each with its own fence; how
 * many leading ones still hold their lease in phase `phase` (a gone entry or
 * one the server sent back ends the prefix there), or "stopped".
 */
export async function renewAll(
  w: BatchWorker,
  entries: Obj[],
  phase: string,
): Promise<{ kept: number; answers: (Obj | undefined)[] } | "stopped"> {
  const each = async () => {
    const answers: (Obj | undefined)[] = [];
    for (const q of entries) answers.push(await w.stepOrGone(q, RENEW));
    const lost = answers.findIndex((a) => a?.phase !== phase);
    return { kept: lost < 0 ? entries.length : lost, answers };
  };
  const r = await Promise.race([each(), w.stop.halted()]);
  return r === "stop" || r === "preserve" ? "stopped" : r;
}

/**
 * Prepare `entries` into a chain (prepareBatch) while their leases are
 * renewed at the pace of `watch`; undefined when the Queue was stopped or
 * preserved (nothing is sent, the claim is kept). A lease that could not be
 * confirmed in time throws.
 */
export async function preparedBatch(
  w: BatchWorker,
  entries: Obj[],
  watch: Watch,
  say: (t: string) => void,
): Promise<BatchPrepared | undefined> {
  let cancel: (why: string) => void = () => {};
  const cut = new Promise<string>((r) => {
    cancel = r;
  });
  const prepared = prepareBatch(w.state, w.cfg, w.addr, entries, cut, say, w.env.configDir).then(
    (v) => ({ done: v }),
  );
  const late = () =>
    Bun.sleep(Math.max(watch.deadline - performance.now(), 0)).then(() => "late" as const);
  const halt = async (how: "stop" | "preserve") => {
    cancel(how === "stop" ? "the Queue was stopped" : "the Queue was stopped with its claim kept");
    if (how === "preserve") await settled(prepared);
    return undefined;
  };
  const lost = () => {
    cancel("The check lease could not be confirmed.");
    return noWord("The check lease could not be confirmed.");
  };
  for (;;) {
    const r = await Promise.race([
      prepared,
      w.stop.halted(),
      late(),
      w.env.sleep(watch.every).then(() => "tick" as const),
    ]);
    if (r === "stop" || r === "preserve") return halt(r);
    if (r === "late") throw lost();
    if (r !== "tick") return r.done;
    const asked = performance.now();
    // A member gone meanwhile is found at its intent; the others' leases go on.
    const renewed = await Promise.race([
      Promise.all(entries.map((q) => w.stepOrGone(q, RENEW))).then(() => "ok" as const),
      w.stop.halted(),
      late(),
    ]);
    if (renewed === "stop" || renewed === "preserve") return halt(renewed);
    if (renewed === "late") throw lost();
    watch.confirmed(asked);
  }
}

/** The BatchIo of batch `batchId` landing `items`: steps with each entry's own fence, renewals of all. */
export function batchIo(w: BatchWorker, batchId: number, items: BatchItem[], t: Tally): BatchIo {
  return {
    env: w.env,
    state: w.state,
    cfg: w.cfg,
    batchId,
    say: (s) => {
      // Each wait for checks starts with one of these lines: the head of the chain, or a bisect probe.
      if (/: waiting for the checks of |: checking the first /.test(s)) t.checks++;
      w.say(s);
    },
    renew: async () => {
      const r = await renewAll(
        w,
        items.map((it) => it.entry),
        "landing",
      );
      return r === "stopped" ? r : { kept: r.kept };
    },
    // A member the server already released answers run_gone: not an error.
    report: async (entry, body) => (await w.stepOrGone(entry, body)) ?? {},
    flaky: (body) => w.post(`${w.root}/flaky`, body),
    stopped: w.stop.halted().then(() => {}),
  };
}
