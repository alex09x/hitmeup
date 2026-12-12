/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A Queue pass in flight when the worker drains: its lane, run as the worker
// runs a Queue lane (worker-lane-drain.ts: its own Stop that follows the
// worker's), is stopped with its claim and recovery ref left and no end sent,
// the drain records it as `stopped` with its Ticket, and the next worker's
// pass replays the claim and lands the candidate exactly once.

import { afterAll, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { Stop } from "../src/host-stop.ts";
import { spawnRoleLane } from "../src/worker-lane-drain.ts";
import { Lanes } from "../src/worker-lane-set.ts";
import { inLane } from "../src/worker-lanes.ts";
import { actions, device, fakeQueue, TICKET } from "./queue-preserve-support.ts";

const f = fakeQueue();
afterAll(() => f.stop());

const recovery = `refs/heads/hmu/queue/${TICKET}/`;

test("a Queue pass in flight at the drain is stopped with its claim left, and the next worker lands the candidate once", async () => {
  const q = await device(f);
  // The worker: its Stop, its lanes, and the Queue role's lane 0.
  const worker = new Stop(false);
  const lanes = new Lanes();
  lanes.roles.set("shop/lander", "queue");
  const key = "shop/lander\u00000";
  // The drain request comes once the merge is prepared and the server heard of it.
  f.onStep = (a) => {
    if (a === "intent") worker.drain();
  };
  spawnRoleLane(q.env, lanes, worker, key, "queue", undefined, (own) =>
    inLane({ lane: 0, named: (id) => lanes.name(key, id) }, () => q.pass(own)),
  );
  await lanes.settleAll();
  expect(q.out.join("")).toContain("stopped: the Queue's claim is kept");
  // c11: the claim stays, to be replayed, with the recovery ref of the prepared merge; no end.
  expect(existsSync(join(q.state, "claim.json"))).toBe(true);
  const key1 = JSON.parse(readFileSync(join(q.state, "claim.json"), "utf8")) as { key: string };
  const staged = String(f.entry?.head);
  expect(await q.remote(["for-each-ref", "--format=%(refname)", recovery])).toBe(
    `${recovery}${staged}`,
  );
  expect(actions(f)).toEqual(["intent"]);
  expect(await q.remote(["rev-parse", "refs/heads/main"])).toBe(q.old);
  // The drain says what it did with the pass: stopped, with its Ticket.
  expect(lanes.runs).toEqual([
    { outcome: "stopped", id: TICKET, role: "queue", address: "shop/lander" },
  ]);
  expect(q.out.join("")).toContain(`stopped: ${TICKET} (queue shop/lander)\n`);

  // c12: the next worker's pass replays the claim (its key) and lands the candidate once.
  f.onStep = () => {};
  await q.pass(new Stop(false));
  expect(f.keys[1]).toBe(f.keys[0] as string);
  expect(f.keys[0]).toBe(key1.key);
  expect(actions(f)).toEqual(["intent", "observed"]);
  expect(await q.remote(["rev-parse", "refs/heads/main"])).toBe(staged);
  expect(await q.remote(["rev-list", `${q.old}..refs/heads/main`])).toBe(staged);
  expect(await q.remote(["for-each-ref", "--format=%(refname)", recovery])).toBe("");
  // A pass after it lands nothing more.
  await q.pass(new Stop(false));
  expect(actions(f)).toEqual(["intent", "observed"]);
  expect(await q.remote(["rev-parse", "refs/heads/main"])).toBe(staged);
}, 60_000);
