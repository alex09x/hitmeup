/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The `api` section of the routing file.

import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadRouting } from "../src/route-config.ts";

const routing = (body: unknown) => {
  const c = mkdtempSync(join(tmpdir(), "api-"));
  mkdirSync(join(c, "worker"), { recursive: true });
  writeFileSync(join(c, "worker", "routing.json"), JSON.stringify(body));
  return c;
};
const agent = (over: Record<string, unknown> = {}) => ({
  name: "api-a",
  tool: "claude-code",
  family: "anthropic",
  keychain: "hitmeup-a",
  budget_usd: 200,
  expires_at: 1800000000,
  parallel: 2,
  models: [{ id: "m1", price: { input_usd: 3, output_usd: 15 } }, { id: "m2" }],
  ...over,
});

test("c4: a routing file with an api section loads; one without it loads as before", () => {
  const r = loadRouting(
    routing({ api: { agents: [agent()], prices: { m2: { input_usd: 1, output_usd: 2 } } } }),
  );
  expect(r?.api?.agents[0]?.keychain).toBe("hitmeup-a");
  expect(r?.api?.unknown_run_usd).toBe(2);
  expect(r?.api?.prices.m2?.output_usd).toBe(2);
  expect(loadRouting(routing({}))?.api).toBeUndefined();
});

test("c4: the defaults: budget 200", () => {
  const { budget_usd: _b, ...rest } = agent();
  const r = loadRouting(routing({ api: { agents: [rest] } }));
  expect(r?.api?.agents[0]?.budget_usd).toBe(200);
});

test("c4: bad values are refused with a plain message", () => {
  const cases: [Record<string, unknown>, string][] = [
    [{ agents: [agent({ keychain: "login" })] }, "hitmeup-"],
    [{ agents: [agent({ keychain: "hitmeup-a b" })] }, "hitmeup-"],
    [{ unknown_run_usd: 0 }, "unknown_run_usd"],
    [{ unknown_run_usd: -1 }, "unknown_run_usd"],
    [{ prices: { m: { input_usd: -1 } } }, "price"],
    [{ agents: [agent({ models: [{ id: "m", price: { output_usd: -2 } }] })] }, "price"],
    [{ agents: [agent({ parallel: 0 })] }, "parallel limit from 1 to 64"],
    [{ agents: [agent({ parallel: 65 })] }, "parallel limit from 1 to 64"],
    [{ agents: [agent({ budget_usd: 0 })] }, "budget"],
    [{ agents: [agent({ expires_at: 0 })] }, "expiry"],
    [{ agents: [agent({ tool: "pi" })] }, ""],
  ];
  for (const [api, text] of cases) {
    const c = routing({ api });
    expect(() => loadRouting(c)).toThrow(text);
  }
});
