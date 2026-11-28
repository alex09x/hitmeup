/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Two servers that can link (crates/hmu/tests/harness `linked_pair`): one
// clock, an egress policy that lets them call each other on loopback, and
// the federation pass running as the real server runs it (here every
// 100 ms of real time).

import { afterAll } from "bun:test";
import { manualClock } from "@hitmeup/server/src/clock.ts";
import { newEgress } from "@hitmeup/server/src/egress.ts";
import { fedPass } from "@hitmeup/server/src/fed/pass.ts";
import { EXIT_OK } from "../src/index.ts";
import { Harness } from "./harness.ts";

/** A harness whose server links to loopback servers and runs its federation pass. */
async function linked(clock: ReturnType<typeof manualClock>): Promise<Harness> {
  const h = await Harness.start(clock);
  h.srv.state.egress = newEgress(["127.0.0.0/8"]);
  let busy = false;
  const timer = setInterval(() => {
    if (busy || h.srv.state.stopping) return;
    busy = true;
    fedPass(h.srv.state)
      .catch(() => {})
      .finally(() => {
        busy = false;
      });
  }, 100);
  // Registered here, inside the test that made it: a module-level hook of a
  // shared helper runs only for the first file that imports it.
  afterAll(() => clearInterval(timer));
  return h;
}

/** Two servers on one clock that can link. */
export async function linkedPair(): Promise<[Harness, Harness]> {
  const clock = manualClock();
  return [await linked(clock), await linked(clock)];
}

/** `hmu args…` that must succeed: its output. */
export async function ok(h: Harness, args: string[]): Promise<string> {
  const code = await h.run(args);
  if (code !== EXIT_OK) throw new Error(`hmu ${args.join(" ")}: exit ${code}: ${h.err.take()}`);
  return h.out.take();
}

/** Until `cond` holds (checked every 200 ms, at most 20 s). */
export async function until(what: string, cond: () => Promise<boolean>): Promise<void> {
  for (let i = 0; i < 100; i++) {
    if (await cond()) return;
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`never: ${what}`);
}
