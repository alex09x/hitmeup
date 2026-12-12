/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// What a draining worker tells the server: no pass runs during a drain, so
// this resends the last full machine report with `draining.holds` (the lanes
// still running), so the Board shows which lane holds the deploy. Best effort:
// its own session, a short bound per request, no retry, and it never changes
// the drain's result or output. It claims, installs and starts nothing. Each
// report carries a rising `seq` and the server keeps only the highest, so the
// order holds even when a request reaches the server late.

import type { Client } from "@hitmeup/client";
import type { DrainHold } from "@hitmeup/proto";
import type { Lanes } from "./worker-lane-set.ts";
import type { Machine } from "./worker-state.ts";

/** The bound of one report request, in ms. */
export const REPORT_TIMEOUT_MS = 5000;
/** How often the holds are resent while any remain, in ms. */
export const REPORT_INTERVAL_MS = 30_000;

export interface DrainReportOptions {
  intervalMs: number;
  timeoutMs: number;
  /** The worker's own session (worker-auth.ts login). */
  login: (m: Machine) => Promise<[Client, string]>;
}

const clip = (s: string, n: number): string =>
  s
    .replace(/\p{Cc}/gu, " ")
    .trim()
    .slice(0, n);

/** The lanes running now as holds: a lane named `LANE PROJECT ID` is that; others give their lane and role. */
export function holdsOf(lanes: Lanes): DrainHold[] {
  const out: DrainHold[] = [];
  for (const key of lanes.busy.keys()) {
    const [address = "", lane = ""] = key.split("\0");
    const own = lane === "";
    const name = lanes.named.get(key)?.trim();
    let hold: DrainHold;
    const parts = name?.split(/\s+/) ?? [];
    if (name !== undefined && name !== "" && parts.length >= 3) {
      hold = {
        lane: clip(parts[0] ?? "", 80),
        project: clip(parts[1] ?? "", 80),
        id: clip(parts.slice(2).join(" "), 160),
      };
    } else if (name !== undefined && name !== "") {
      hold = {
        lane: clip(own ? address : (lanes.roles.get(address) ?? lane), 80),
        id: clip(name, 160),
      };
    } else if (own) {
      hold = { lane: clip(address, 80) };
    } else {
      hold = { lane: clip(lanes.roles.get(address) ?? "agent", 80), id: clip(address, 160) };
    }
    if (hold.lane === "") hold.lane = "lane";
    if (hold.project === "") delete hold.project;
    if (hold.id === "") delete hold.id;
    out.push(hold);
  }
  return out.slice(0, 32);
}

export interface DrainReporter {
  /** The drain has begun: report the holds now and on every change. */
  begin(): void;
  /** The set of running lanes or their names may have changed. */
  poke(): void;
  /** The lanes settled: the final report without `draining`, within the bound; nothing otherwise. */
  finish(): Promise<void>;
}

export function drainReporter(
  m: Machine,
  lanes: Lanes,
  given: Partial<DrainReportOptions> & Pick<DrainReportOptions, "login">,
): DrainReporter {
  const o: DrainReportOptions = {
    intervalMs: REPORT_INTERVAL_MS,
    timeoutMs: REPORT_TIMEOUT_MS,
    ...given,
  };
  let begun = false;
  let finalSent = false;
  let last: string | undefined;
  let timer: ReturnType<typeof setInterval> | undefined;
  let session: [Client, string] | undefined;
  const inflight = new Set<Promise<void>>();
  // Rising in the order the reports are made, and above the clock so that a
  // restarted worker's reports follow those of the process it replaces.
  let seq = 0;
  const next = (): number => {
    seq = Math.max(seq + 1, Date.now());
    return seq;
  };

  const send = (body: Record<string, unknown>): void => {
    const work = (async () => {
      session ??= await o.login(m);
      await session[0].call("PUT", "/v1/worker/report", { body, timeoutMs: o.timeoutMs });
    })();
    let timeout: ReturnType<typeof setTimeout> | undefined;
    const bound = new Promise<void>((r) => {
      timeout = setTimeout(r, o.timeoutMs);
    });
    // Whatever happens to the request, the drain does not hear of it.
    const done = Promise.race([work.catch(() => {}), bound]).finally(() => {
      clearTimeout(timeout);
      inflight.delete(done);
    });
    work.catch(() => {});
    inflight.add(done);
  };

  const report = (draining: boolean, holds: DrainHold[]): boolean => {
    const full = lanes.lastReport;
    if (full === undefined) return false;
    const body: Record<string, unknown> = { ...full };
    delete body.draining;
    if (draining) body.draining = { holds };
    // The server keeps only the report with the highest `seq`, so a request
    // that is delayed on its way cannot restore a hold the final one cleared.
    body.seq = next();
    send(body);
    return true;
  };

  const poke = (force = false): void => {
    if (!begun || finalSent) return;
    const holds = holdsOf(lanes);
    if (holds.length === 0) {
      finalSent = true;
      clearInterval(timer);
      report(false, []);
      return;
    }
    const key = JSON.stringify(holds);
    if (key === last && !force) return;
    last = key;
    report(true, holds);
  };

  return {
    begin() {
      if (begun) return;
      begun = true;
      timer = setInterval(() => poke(true), o.intervalMs);
      timer.unref();
      poke();
    },
    poke: () => poke(),
    async finish() {
      clearInterval(timer);
      if (begun && lanes.busy.size === 0) poke();
      await Promise.all([...inflight]);
    },
  };
}
