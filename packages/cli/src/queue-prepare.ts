/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The preparation of a Queue landing under its renewed lease (crates/hmu/src/
// queue.rs): the checks run while the lease is renewed at its pace. A stop
// cuts them at once. A preserve (Stop.preserve) cuts them too, then waits a
// short while for the cut preparation to end, so that nothing of this pass
// runs on when it returns: the claim and the recovery refs stay as they are,
// for the next pass to replay.

import type { Env } from "./env.ts";
import type { Stop } from "./host-stop.ts";
import { noWord, prepareRuled } from "./queue-job.ts";
import type { RunnerConfig } from "./runner-config.ts";
import type { Watch } from "./runner-watch.ts";

type Obj = Record<string, unknown>;

/** How long a preserve waits for work it cut to end (ms). */
export const SETTLE_MS = 10_000;

/** What the preparation needs of the Queue worker. */
export interface Leased {
  readonly env: Env;
  readonly stop: Stop;
  readonly state: string;
  readonly cfg: RunnerConfig;
  readonly addr: string;
  say(t: string): void;
  step(q: Obj, body: Obj): Promise<Obj>;
}

/** Wait for `p` to end, at most `ms`; its failure is not this caller's. */
export const settled = (p: Promise<unknown>, ms = SETTLE_MS): Promise<unknown> =>
  Promise.race([p.catch(() => undefined), Bun.sleep(ms)]);

/**
 * Prepare the landing of entry `q` under its lease (`watch`): the outcome to
 * send, or undefined when the Queue was stopped or preserved (nothing is sent,
 * the claim is kept). A lease that could not be confirmed throws.
 */
export async function preparedUnderLease(
  w: Leased,
  q: Obj,
  watch: Watch,
  name: string,
): Promise<Obj | undefined> {
  let cancel: (why: string) => void = () => {};
  const cut = new Promise<string>((r) => {
    cancel = r;
  });
  const said = (t: string) => w.say(`${name}: ${t}`);
  const prepared = prepareRuled(w.state, w.cfg, w.addr, q, cut, said, w.env.configDir).then(
    (v) => ({ done: v }),
  );
  const halt = async (how: "stop" | "preserve") => {
    cancel(how === "stop" ? "the Queue was stopped" : "the Queue was stopped with its claim kept");
    if (how === "preserve") await settled(prepared);
    return undefined;
  };
  for (;;) {
    const r = await Promise.race([
      prepared,
      w.stop.halted(),
      Bun.sleep(Math.max(watch.deadline - performance.now(), 0)).then(() => "late" as const),
      w.env.sleep(watch.every).then(() => "tick" as const),
    ]);
    if (r === "stop" || r === "preserve") return halt(r);
    if (r === "late") {
      cancel("The check lease could not be confirmed.");
      throw noWord("The check lease could not be confirmed.");
    }
    if (r !== "tick") return r.done;
    const asked = performance.now();
    const renewed = await Promise.race([
      w.step(q, { action: "renew" }).then(() => "ok" as const),
      w.stop.halted(),
      Bun.sleep(Math.max(watch.deadline - performance.now(), 0)).then(() => "late" as const),
    ]);
    if (renewed === "stop" || renewed === "preserve") return halt(renewed);
    if (renewed === "late") {
      cancel("The check lease could not be confirmed.");
      throw noWord("The check lease could not be confirmed.");
    }
    watch.confirmed(asked);
  }
}
