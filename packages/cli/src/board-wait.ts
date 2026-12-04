/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Waiting for the board to ask something of the caller, with a time bound.
// It is a bounded poll of `waiting` inside the client: the board's states and
// rights stay as they are, and a call never blocks for ever. The CLI
// (`hmu waiting --wait`) and the MCP wait tool share it.

import type { Client } from "@hitmeup/client";
import * as ops from "./board-ops.ts";
import type { Env } from "./env.ts";
import { type Json, list } from "./json.ts";

/** How often the board is read while waiting. */
export const POLL_MS = 2000;

/** The longest wait one call may ask for, in seconds (the MCP tool's cap). */
export const MAX_WAIT_S = 60;

export interface WaitOptions {
  /** The wait ends after this many seconds; 0 reads once. Required: no unbounded wait. */
  timeoutS: number;
  /** The pause between reads, in ms. */
  pollMs?: number;
}

/**
 * The `waiting` answer once it has items: at once when something already
 * waits, else after the first read that shows one. undefined: nothing
 * waited for the caller within the time bound.
 */
export async function waitForWaiting(
  c: Client,
  p: string,
  clock: Pick<Env, "sleep" | "now">,
  o: WaitOptions,
): Promise<Json | undefined> {
  const poll = o.pollMs ?? POLL_MS;
  const deadline = clock.now() + Math.max(0, o.timeoutS) * 1000;
  for (;;) {
    const v = await ops.waiting(c, p);
    if (list(v, "items").length > 0) return v;
    const left = deadline - clock.now();
    if (left <= 0) return undefined;
    await clock.sleep(Math.min(poll, left));
  }
}
