/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The lease of a handed-over build Run while the next Runner waits for its
// adopted agent, on clocks the test moves (the server's, and the monotonic one
// the Runner's local lease cutoff is measured on): the claim is renewed at the
// interval of an ordinary Run for as long as the agent runs, past the
// 10-minute lease; a renewal the server fails or does not answer leaves the
// agent running and the record kept, and is tried again, with no deadline.

import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Harness } from "./harness.ts";
import { cleanUp, finishing, gatedRunner, handOver, starts } from "./runner-adopt-support.ts";
import { alive, keptRecord, until } from "./runner-preserve-support.ts";
import { endsOf } from "./runner-resume-support.ts";
import { point, ticket } from "./runner-support.ts";
import { sniffer } from "./sniffer-support.ts";

setDefaultTimeout(120_000);
afterEach(cleanUp);

type Json = Record<string, unknown>;

/** The server's lease of a claim (ms). */
const LEASE = 600_000;
const MINUTE = 60_000;

/** The agent's own time limit: far beyond any wait of these tests. */
const AGENT_LIMIT = 3 * 60 * MINUTE;

/**
 * A Run handed over with its agent waiting for `go`, and a gated Runner of one
 * pass through a sniffer that has renewed the claim once and waits for the
 * clock; `renewals` counts the renewals of the Run that were sent.
 */
async function adopting(h: Harness) {
  const p = await handOver(h, finishing(h, true), { timeoutMs: AGENT_LIMIT });
  await until(() => existsSync(join(h.dir, "adopt-held")));
  const s = sniffer(h.srv.url);
  const server = point(h, s.url);
  const renewals = () =>
    s.requests().filter(([m, path]) => m === "POST" && path.endsWith(`/runs/${p.id}/renew`)).length;
  const r = gatedRunner(h);
  await until(() => r.waiting());
  expect(renewals()).toBe(1);
  /**
   * Move the clock one keeper interval: the clock after the renewal that follows
   * (`sent` counts what the renewal sends; by default the renewal requests).
   */
  const tick = async (sent = renewals) => {
    const n = sent();
    r.step();
    await until(() => sent() > n && r.waiting());
    return h.clock.nowMs();
  };
  const close = () => {
    point(h, server);
    s.stop();
  };
  return { p, s, r, renewals, tick, close };
}

test("an adopted agent that runs for 25 minutes keeps its claim renewed the whole wait, no two renewals further apart than the lease", async () => {
  const h = await Harness.start();
  const a = await adopting(h);
  try {
    const start = h.clock.nowMs();
    const times = [start];
    while (h.clock.nowMs() - start < 25 * MINUTE) {
      times.push(await a.tick());
      expect(alive(a.p.rec.pid)).toBe(true);
    }
    // The agent ends after 25 minutes; the Run goes on to its delivery.
    writeFileSync(join(h.dir, "go"), "");
    await a.r.done;
    // c8: renewals all through the wait, the last when the agent ended.
    expect(times.length).toBeGreaterThanOrEqual(1 + (25 * MINUTE) / (LEASE / 3));
    expect((times.at(-1) as number) - start).toBeGreaterThanOrEqual(25 * MINUTE);
    // c9: at the interval of an ordinary Run (a third of the lease): no gap exceeds the lease.
    const gaps = times.slice(1).map((t, i) => t - (times[i] as number));
    for (const g of gaps) expect(g).toBe(LEASE / 3);
    expect(Math.max(...gaps)).toBeLessThanOrEqual(LEASE);
    const ends = endsOf(a.s.requests()).filter(([path]) => path.includes(`/runs/${a.p.id}/end`));
    expect(ends.length).toBe(1);
    expect((ends[0] as [string, Json])[1].failed).toBeUndefined();
    expect((await ticket(h)).state).toBe("review");
  } finally {
    a.close();
  }
});

test("a renewal the server fails leaves the agent running and the record kept; the next renewal succeeds and one end is delivered", async () => {
  const h = await Harness.start();
  const a = await adopting(h);
  try {
    a.s.refuse(`/runs/${a.p.id}/renew`);
    await a.tick();
    expect(a.r.said()).toContain("the renewal did not go through; the agent runs on");
    // c10: the agent runs on.
    expect(alive(a.p.rec.pid)).toBe(true);
    // c11: the record is kept, with no end.
    const k = keptRecord(h) as Json;
    expect(k.end).toBeNull();
    expect(k.end_key).toBe(a.p.kept.end_key);
    // c12: the server answers the next renewal, and the Run is delivered once.
    a.s.refuse(undefined);
    await a.tick();
    expect(a.r.said()).toContain("the renewal goes through again");
    writeFileSync(join(h.dir, "go"), "");
    await a.r.done;
    const ends = endsOf(a.s.requests()).filter(([path]) => path.includes(`/runs/${a.p.id}/end`));
    expect(ends.length).toBe(1);
    expect((ends[0] as [string, Json])[1].key).toBe(a.p.kept.end_key);
    expect((ends[0] as [string, Json])[1].failed).toBeUndefined();
    expect(starts(h)).toBe(1);
    expect((await ticket(h)).state).toBe("review");
  } finally {
    a.close();
  }
});

test("a server that cannot be reached for 60 minutes does not stop the renewals, and the adopted agent is not killed", async () => {
  const h = await Harness.start();
  const a = await adopting(h);
  try {
    // Nothing reaches the server any more: no answer at all. A renewal that tries to
    // reach it sends at least one request (the session first, when it is due).
    a.s.cut("/v1/");
    const tried = () => a.s.requests().length;
    const before = tried();
    const start = h.clock.nowMs();
    // The Runner's local lease cutoff is measured on this clock, which the ticks move too:
    // an ordinary Run would be stopped by it 9 minutes into the outage.
    const local = performance.now();
    let tries = 0;
    while (h.clock.nowMs() - start < 60 * MINUTE) {
      await a.tick(tried);
      tries++;
      // c13: each interval the renewal is tried again, and the agent runs on.
      expect(alive(a.p.rec.pid)).toBe(true);
    }
    expect(performance.now() - local).toBeGreaterThanOrEqual(60 * MINUTE);
    // The agent's own limit is beyond the outage: only a lease cutoff could have stopped it.
    expect(a.p.rec.deadline - a.p.rec.started).toBe(AGENT_LIMIT);
    expect(tries).toBeGreaterThanOrEqual((60 * MINUTE) / (LEASE / 3));
    expect(tried() - before).toBeGreaterThanOrEqual(tries);
    expect(a.r.said()).not.toContain("stopped");
    expect(a.r.said()).not.toContain("could not be renewed in time");
    expect((keptRecord(h) as Json).end).toBeNull();
    expect(existsSync(a.p.rec.files.exit)).toBe(false);
  } finally {
    a.r.stop.trigger();
    await a.r.done.catch(() => undefined);
    a.close();
  }
});
