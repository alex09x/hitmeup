/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// An agent by API key that the ledger switched off: the worker pass tells the
// server, and the owner switching it on again clears the record.

import { expect, setDefaultTimeout, test } from "bun:test";
import type { Client } from "@hitmeup/client";
import { commandDigest } from "@hitmeup/proto";
import { noteCatalog, state, switchOff, untold } from "../src/agent-budget.ts";
import { chooseRun } from "../src/route-catalog.ts";
import { agentOf, loadCatalog, tellOff } from "../src/worker-catalog.ts";
import { loadPolicy, savePolicy } from "../src/worker-policy.ts";
import { catalog, edit, named } from "./agents-flow-support.ts";
import { Harness } from "./harness.ts";
import { ok } from "./hosting.ts";
import { web } from "./worker-team-support.ts";

setDefaultTimeout(60_000);

type Json = Record<string, unknown>;
const none = () => undefined;
const plan = { run: { purpose: "plan_review" }, request: { title: "t", text: "p" } };

const apiAgent = (): Json => ({
  name: "api-a",
  command: { program: "/usr/local/bin/claude-agent-acp", args: [] },
  family: "anthropic",
  description: "api agent",
  enabled: true,
  weekly_threshold: 0.1,
  fallback_model: "sonnet",
  models: [{ id: "sonnet", enabled: true, description: "fast" }],
  efforts: ["low", "medium", "high"],
  api_key: { keychain: "hitmeup-test", budget_usd: 200 },
});

async function machine(): Promise<Harness> {
  const h = await Harness.start();
  expect(await h.login()).toBe(0);
  await ok(h, ["worker", "enroll", "--name", "off-mac"]);
  const [path, c] = await catalog(h);
  await web(h, "POST", path, { ...apiAgent(), if_rev: c.rev });
  return h;
}

/** Trust the catalog's agent here, as the owner would, so that chooseRun may launch it. */
function trusted(h: Harness) {
  const config = h.configDir();
  const c = loadCatalog(config);
  if (c === undefined) throw new Error("no catalog");
  const p = loadPolicy(config);
  for (const a of c.catalog.agents) p.trust.agents[a.name] = commandDigest(a.command, a.name);
  savePolicy(config, p);
  return c;
}

test("c2: the pass tells the server, and the owner's switch-on clears the off record", async () => {
  const h = await machine();
  const config = h.configDir();
  await ok(h, ["worker", "report"]);
  expect(named((await catalog(h))[1], "api-a").enabled).toBe(true);

  switchOff(config, "api-a", "the credit is exhausted", Date.now());
  expect(untold(config)).toEqual([["api-a", "the credit is exhausted"]]);
  await ok(h, ["worker", "report"]);
  expect(untold(config)).toEqual([]);
  expect(named((await catalog(h))[1], "api-a").enabled).toBe(false);
  const cached = loadCatalog(config);
  expect(cached && agentOf(cached, "api-a")?.enabled).toBe(false);
  const closed = trusted(h);
  await expect(chooseRun(config, closed, "review", plan, none, Date.now())).rejects.toThrow(
    /api-a.*switched off/,
  );

  // Another pass with the agent still off keeps the record.
  await ok(h, ["worker", "report"]);
  expect(
    state(config, "api-a", { keychain: "hitmeup-test", budget_usd: 200 }, Date.now()).off,
  ).not.toBeNull();

  // The owner switches it on through the agent API.
  await edit(h, "api-a", (a) => {
    a.enabled = true;
  });
  await ok(h, ["worker", "report"]);
  expect(
    state(config, "api-a", { keychain: "hitmeup-test", budget_usd: 200 }, Date.now()).off,
  ).toBeNull();
  const open = trusted(h);
  const ch = await chooseRun(config, open, "review", plan, none, Date.now());
  expect(ch.route?.tool).toBe("api-a");
  ch.release?.();
});

test("c3: an unreachable server leaves the record untold and the agent closed; a later pass tells it", async () => {
  const h = await machine();
  const config = h.configDir();
  await ok(h, ["worker", "report"]);
  const cached = trusted(h);
  switchOff(config, "api-a", "wrong key", Date.now());
  const down = { call: async () => Promise.reject(new Error("unreachable")) } as unknown as Client;
  const after = await tellOff(down, config, cached);
  expect(after).toBe(cached);
  expect(untold(config)).toEqual([["api-a", "wrong key"]]);
  await expect(chooseRun(config, cached, "review", plan, none, Date.now())).rejects.toThrow(
    /api-a.*wrong key/,
  );
  await ok(h, ["worker", "report"]);
  expect(untold(config)).toEqual([]);
  expect(named((await catalog(h))[1], "api-a").enabled).toBe(false);
});

test("c3: an enabled agent that was never off is untouched, and an unseen record survives an enabled pull", async () => {
  const h = await machine();
  const config = h.configDir();
  await ok(h, ["worker", "report"]);
  const c = loadCatalog(config);
  if (c === undefined) throw new Error("no catalog");
  noteCatalog(config, c);
  expect(untold(config)).toEqual([]);
  expect(named((await catalog(h))[1], "api-a").enabled).toBe(true);
  // Off here, not yet shown disabled by the server: an enabled pull is not a switch-on.
  switchOff(config, "api-a", "local only", Date.now());
  noteCatalog(config, c);
  expect(
    state(config, "api-a", { keychain: "hitmeup-test", budget_usd: 200 }, Date.now()).off?.reason,
  ).toBe("local only");
});
