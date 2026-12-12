/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A Run handed over to the detached wrapper and adopted by a later worker (or
// adopted again after a restart) is charged once: by the worker that sees its
// end, never at the handover, and never a second time.

import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { agentDir, RECORD_FILE, readRecord } from "../src/runner-handover.ts";
import {
  apiAgent,
  CLAUDE_ARGV,
  claudeProgram,
  jobOf,
  left,
  machine,
} from "./agent-cost-support.ts";

test("c4: a handed-over Run is charged once, by the worker that adopts it, even adopted again", async () => {
  const argv = CLAUDE_ARGV(claudeProgram({ total_cost_usd: 0.2416 }, 1));
  const a = apiAgent("api-claude", argv);
  const { config } = machine(a);
  const first = jobOf(config, a, `${a.name}-small`);
  const cwd = await first.fresh("tree");
  const running = first.agent(argv, cwd, "do it", 20_000, []);
  const file = join(agentDir(cwd), RECORD_FILE);
  while (!existsSync(file)) await Bun.sleep(20);
  first.release();
  await running;
  // The worker let it go before its end: nothing is charged yet.
  expect(left(config, a)).toBe(200);
  const rec = readRecord(file);
  expect(rec?.billing).toEqual({ agent: a.name, model: `${a.name}-small` });
  if (rec === undefined) throw new Error("no handover record");
  while (!existsSync(rec.files.exit)) await Bun.sleep(20);
  // The next worker adopts it, with no billing of its own: the record names the agent.
  const second = jobOf(config, a, undefined, [], rec);
  await second.adopt(rec);
  expect(left(config, a)).toBeCloseTo(200 - 0.2416, 9);
  // A restart adopts it again: the same invocation is not charged twice.
  const third = jobOf(config, a, undefined, [], rec);
  await third.adopt(rec);
  expect(left(config, a)).toBeCloseTo(200 - 0.2416, 9);
});
