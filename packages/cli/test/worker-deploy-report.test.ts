/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The edges of the deploy lane: a chat answer is no Run of the quiet window; a
// drain that begins while the lane logs in claims nothing; a report is bounded
// whatever the output escapes to, with an entry for every step; a report the
// server did not take is kept and sent again by a later pass.

import { expect, setDefaultTimeout, test } from "bun:test";
import type { Client } from "@hitmeup/client";
import { Stop } from "../src/host-stop.ts";
import { boundReport, REPORT_MAX_BYTES } from "../src/worker-deploy-report.ts";
import type { Ended } from "../src/worker-deploy-steps.ts";
import { Lanes } from "../src/worker-schedule.ts";
import { agentRun, fakeClock, stand } from "./worker-deploy-support.ts";

setDefaultTimeout(120_000);

test("a chat answer is not an active Run of the quiet window", async () => {
  const s = await stand();
  await s.rule({ migrations: false, quiet_threshold: 0, quiet_limit_s: 1000 });
  await s.approve();
  await s.ci("7".repeat(40), "green");
  const lanes = new Lanes();
  lanes.roles.set("other/chat", "chat");
  const release = agentRun(lanes, "other/chat");
  expect(lanes.agentLanes()).toBe(1);
  expect(lanes.runLanes()).toBe(0);
  let looks = 0;
  const clock = fakeClock(() => {
    looks += 1;
  });
  const r = await s.lane(lanes, undefined, { ...clock, pollMs: 100 });
  expect(r.n).toBe(1);
  expect(looks).toBe(0);
  expect(lanes.holdNew).toBe(false);
  expect((await s.journal())[0]).toMatchObject({ state: "deployed" });
  release();
});

test("a drain that begins while the lane logs in claims and runs nothing", async () => {
  const s = await stand();
  await s.rule({ migrations: false });
  await s.approve();
  await s.ci("8".repeat(40), "green");
  const stop = new Stop(false);
  const r = await s.lane(new Lanes(), stop, {
    renew: async () => {
      stop.drain();
      return s.client;
    },
  });
  expect(r.n).toBe(0);
  expect(s.ran()).toEqual([]);
  expect((await s.journal())[0]).toMatchObject({ state: "waiting" });
});

test("the report keeps an entry for every step and stays under the request limit", () => {
  // A control character encodes to six bytes: 4 steps of 16 KiB would not fit unbounded.
  const log = "\u0001".repeat(16 * 1024);
  const ended: Ended = {
    outcome: "failed",
    steps: [
      { step: "migrations_check", outcome: "ok", log },
      { step: "deploy", outcome: "failed", log },
      { step: "liveness_check", outcome: "skipped", log },
      { step: "rollback", outcome: "failed", log },
    ],
    reason: "\u0001".repeat(50_000),
  };
  expect(JSON.stringify({ ...ended }).length).toBeGreaterThan(262_144);
  const body = boundReport(ended);
  expect(new TextEncoder().encode(JSON.stringify(body)).length).toBeLessThanOrEqual(
    REPORT_MAX_BYTES,
  );
  expect(body.steps.map((x) => [x.step, x.outcome])).toEqual(
    ended.steps.map((x) => [x.step, x.outcome]),
  );
  // A log that fits is sent as it is.
  const small = boundReport({
    outcome: "deployed",
    steps: [{ step: "deploy", outcome: "ok", log: "fine" }],
    reason: "",
  });
  expect(small).toEqual({
    outcome: "deployed",
    steps: [{ step: "deploy", outcome: "ok", log: "fine" }],
  });
});

test("a report the server did not take is kept and sent again by a later pass, and nothing runs twice", async () => {
  const s = await stand();
  await s.rule({ migrations: false });
  await s.approve();
  await s.ci("9".repeat(40), "green");
  let down = true;
  const flaky = Object.create(s.client) as Client;
  (flaky as { call: Client["call"] }).call = ((...a: Parameters<Client["call"]>) =>
    down && String(a[1]).endsWith("/report")
      ? Promise.reject(new Error("server down"))
      : s.client.call(...a)) as Client["call"];
  const lanes = new Lanes();
  const clock = fakeClock();
  const opts = { ...clock, renew: async () => flaky };
  const first = await s.lane(lanes, undefined, opts);
  expect(first.n).toBe(0);
  expect(first.said.join("\n")).toContain("sent again at a later pass");
  expect(lanes.deployUnsent.size).toBe(1);
  expect(s.ran().map((l) => l[0])).toEqual(["deploy", "liveness"]);
  expect((await s.journal())[0]).toMatchObject({ state: "running" });
  down = false;
  const second = await s.lane(lanes, undefined, opts);
  expect(second.n).toBe(1);
  expect(lanes.deployUnsent.size).toBe(0);
  expect(s.ran().map((l) => l[0])).toEqual(["deploy", "liveness"]);
  expect((await s.journal())[0]).toMatchObject({ state: "deployed" });
});
