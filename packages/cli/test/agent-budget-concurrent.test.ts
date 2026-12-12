/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Processes that charge the same ledger lose no charge and no off record.

import { expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spend, state } from "../src/agent-budget.ts";
import { lockSync } from "../src/lock.ts";
import { prepare } from "../src/worker-state.ts";

const NOW = 1_800_000_000_000;
const setting = { keychain: "hitmeup-test", budget_usd: 200 };
const SRC = join(import.meta.dir, "../src/agent-budget.ts");

const script = `
import { spend, switchOff } from ${JSON.stringify(SRC)};
const { D: d, WHO: who, N: n } = process.env;
for (let i = 0; i < Number(n); i++) spend(d, "a", 1, ${NOW});
switchOff(d, "off-" + who, "gone " + who, ${NOW});
`;

test("charges and off records of parallel processes are all kept", async () => {
  const d = mkdtempSync(join(tmpdir(), "hmu-budget-par-"));
  const procs = [0, 1, 2, 3].map((who) =>
    Bun.spawn([process.execPath, "-e", script], {
      env: { ...process.env, D: d, WHO: String(who), N: "25" },
      stdout: "inherit",
      stderr: "inherit",
    }),
  );
  // This process charges at the same time.
  for (let i = 0; i < 25; i++) spend(d, "a", 1, NOW);
  for (const p of procs) expect(await p.exited).toBe(0);
  expect(state(d, "a", setting, NOW).spent).toBe(125);
  for (let who = 0; who < 4; who++) {
    expect(state(d, `off-${who}`, setting, NOW).off?.reason).toBe(`gone ${who}`);
  }
});

test("a charge waits while the ledger lock is held, then lands", async () => {
  const d = mkdtempSync(join(tmpdir(), "hmu-budget-hold-"));
  const held = lockSync(join(prepare(d), "budget.lock"));
  const p = Bun.spawn([process.execPath, "-e", script], {
    env: { ...process.env, D: d, WHO: "9", N: "1" },
    stdout: "inherit",
    stderr: "inherit",
  });
  await Bun.sleep(400);
  expect(state(d, "a", setting, NOW).spent).toBe(0);
  held.close();
  expect(await p.exited).toBe(0);
  expect(state(d, "a", setting, NOW).spent).toBe(1);
});
