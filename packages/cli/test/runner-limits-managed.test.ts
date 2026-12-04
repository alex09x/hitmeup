/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A managed role whose recipe says acp, with a selected Claude stream-json
// command: its weekly event is read as a stream, kept under the agent's key and
// shown in the machine report (it was dropped when the ACP driver took it).

import { expect, test } from "bun:test";
import { addLimits } from "../src/route-limits.ts";
import { stored } from "../src/route-quota.ts";
import { report } from "../src/worker-policy.ts";
import { catalogAgent, machineOf, runManaged, streamer } from "./runner-limits-support.ts";

test("an acp recipe with a stream-json command stores the week and the report shows it", async () => {
  const argv = [streamer(0.7), "-p", "--output-format", "stream-json", "--verbose"];
  const a = catalogAgent("claude", "claude", argv);
  const { config, c, p } = machineOf(a);
  expect(stored(config, "claude", Date.now())).toBeUndefined();
  await runManaged(config, a, argv, "acp");
  expect(stored(config, "claude", Date.now())?.weekly_left).toBeCloseTo(0.3, 5);
  const r = report(p);
  addLimits(r, config, c, p, Date.now());
  const limits = r.limits as { tool: string; left: number; threshold: number }[];
  expect(limits).toHaveLength(1);
  expect(limits[0]).toMatchObject({ tool: "claude", threshold: 0.2 });
  expect(limits[0]?.left).toBeCloseTo(0.3, 5);
});

test("the same command under a plain recipe stores the same week", async () => {
  const argv = [streamer(0.5), "-p", "--output-format", "stream-json"];
  const a = catalogAgent("claude", "claude", argv);
  const { config } = machineOf(a);
  await runManaged(config, a, argv, "plain");
  expect(stored(config, "claude", Date.now())?.weekly_left).toBeCloseTo(0.5, 5);
});
