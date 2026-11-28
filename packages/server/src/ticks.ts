/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The server's background work on a timer (hitmeup-server app_ticks.rs).
// Each pass is a function of its own, so a test runs one pass when it wants
// it instead of waiting for the timer.

import { autoRevokeUnusedDevices } from "@hitmeup/store/src/server/devices.ts";
import { A2A_MS, runOnce as a2aOnce } from "./a2a/outbound.ts";
import { UNUSED_DEVICE_MS } from "./auth.ts";
import { FED_MS, fedPass } from "./fed/pass.ts";
import { collect } from "./routes/blobs.ts";
import { closeDue } from "./routes/collections.ts";
import { run as retention } from "./routes/retention.ts";
import { type AppState, now as stNow } from "./state.ts";
import { deliverDue } from "./webhooks/deliver.ts";
import { startRunSweep } from "./work/sweep.ts";
import { expireOverdue as expireChecks } from "./worker/agents.ts";

/** The sweep's period. */
export const SWEEP_MS = 60_000;
/** How often due webhooks get a worker. */
export const WEBHOOK_MS = 2_000;

/** One step of the sweep: its count, or the failure logged (a failed step never stops the others). */
function step(name: string, what: string, f: () => number): void {
  try {
    const n = f();
    if (n > 0) console.log(`${what}: ${n}`);
  } catch (e) {
    console.warn(`${name} failed:`, e);
  }
}

/** One sweep at the state's now: unused devices, retention, due collections, unneeded attachment bytes. */
export function sweepOnce(st: AppState): void {
  const now = stNow(st);
  step("unused-device sweep", "revoked devices that never signed in", () =>
    autoRevokeUnusedDevices(st.db, now - UNUSED_DEVICE_MS, now),
  );
  // Retention: what expired goes (its files are then unreferenced).
  step("retention cleanup", "retention removed messages and files", () =>
    retention(st.db, st.projects, st.hub, now),
  );
  // ask --collect: due collections close and post their digests.
  step("closing collections", "closed collections", () =>
    closeDue(st.db, st.projects, st.hub, now, st.msgLimits.inboxWake),
  );
  // Connection checks of machines' agents that nobody took or answered.
  step("agent check expiry", "expired agent checks", () => expireChecks(st.db, st.hub, null, now));
  // Attachment bytes nothing needs any more.
  step("blob collection", "collected attachment blobs", () => collect(st.db, st.projects, now));
}

/** Run the sweep every SWEEP_MS until the server stops; the stop function. */
export function startTicks(st: AppState): () => void {
  const sweep = setInterval(() => {
    if (!st.stopping) sweepOnce(st);
  }, SWEEP_MS);
  // The board sweeps its own claims more often.
  const stopRuns = startRunSweep(st);
  // Outbound webhooks: each due one gets its own worker.
  const hooks = setInterval(() => {
    if (st.stopping) return;
    try {
      deliverDue(st);
    } catch (e) {
      console.warn("webhook delivery failed:", e);
    }
  }, WEBHOOK_MS);
  // What projects owe their linked peers.
  const fed = setInterval(() => {
    if (!st.stopping) void fedPass(st);
  }, FED_MS);
  // Outbound A2A: one round at a time (a slow remote never stacks rounds).
  let a2aBusy = false;
  const a2a = setInterval(() => {
    if (st.stopping || a2aBusy) return;
    a2aBusy = true;
    a2aOnce(st)
      .catch((e) => console.warn("A2A outbound failed:", e))
      .finally(() => {
        a2aBusy = false;
      });
  }, A2A_MS);
  return () => {
    clearInterval(sweep);
    clearInterval(hooks);
    clearInterval(fed);
    clearInterval(a2a);
    stopRuns();
  };
}
