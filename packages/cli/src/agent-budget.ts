/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The dollar ledger of the agents that run on an API key, kept in
// `<worker state>/budget.json` (the same persist helper as the catalog): per
// agent name the USD spent, the part of it that is an estimate, dated samples
// for the spend rate, and an optional `off` record. It holds no key, only
// amounts, times and plain reasons. An agent without the `api_key` setting is
// never closed by it.

import { join } from "node:path";
import { files } from "@hitmeup/client";
import type { Agent, ApiKey } from "@hitmeup/proto";
import { z } from "zod";
import { lockSync } from "./lock.ts";
import { loadPace } from "./route-config.ts";
import type { Cached } from "./worker-catalog.ts";
import { persist, prepare, stateDir } from "./worker-state.ts";

/** An agent with less than this left takes no work. */
export const FLOOR_USD = 5;

const FILE = "budget.json";
const LOCK = "budget.lock";
const HOUR_MS = 3_600_000;
/** Samples older than the longest pace window are dropped. */
const KEEP_MS = 168 * HOUR_MS;

const Off = z.strictObject({
  reason: z.string(),
  /** Unix ms. */
  at: z.number(),
  /** The server was told the agent is off. */
  told: z.boolean().default(false),
  /** A pulled catalog showed the agent disabled since. */
  seen: z.boolean().default(false),
});
export type Off = z.infer<typeof Off>;

const Entry = z.strictObject({
  spent: z.number().default(0),
  estimated: z.number().default(0),
  /** [unix ms, USD] of each spend. */
  samples: z.array(z.tuple([z.number(), z.number()])).default(() => []),
  /** The invocations already charged (their keys, the newest last), kept for good, so none is charged twice. */
  charged: z.array(z.string()).default(() => []),
  off: Off.optional(),
});
type Entry = z.infer<typeof Entry>;

const Ledger = z.strictObject({ agents: z.record(z.string(), Entry).default(() => ({})) });
export type Ledger = z.infer<typeof Ledger>;

/** What the machine shows of one agent's budget. */
export interface BudgetState {
  budget: number;
  spent: number;
  estimated: number;
  left: number;
  /** USD per hour over the pace window of the routing file. */
  rate: number;
  /** Unix seconds; null: the credit has no expiry. */
  expires_at: number | null;
  off: Off | null;
}

function load(config: string): Ledger {
  const v = files.loadJson(stateDir(config), FILE);
  return v === undefined ? { agents: {} } : Ledger.parse(v);
}

const save = (config: string, l: Ledger) => persist(config, FILE, JSON.stringify(l));

/**
 * Read, change and save the ledger as one step that no other process can
 * interleave with: the worker, the CLI and the Runner of one machine share the
 * file, and two that load the same ledger would overwrite each other's update.
 * The lock (flock on `budget.lock`) is held for the read-modify-write only, and
 * the file is written only when `change` altered the ledger.
 */
function update(config: string, change: (l: Ledger) => void): void {
  using _ = lockSync(join(prepare(config), LOCK));
  const l = load(config);
  const before = JSON.stringify(l);
  change(l);
  if (JSON.stringify(l) !== before) save(config, l);
}

function entry(l: Ledger, agent: string): Entry {
  const e = l.agents[agent] ?? Entry.parse({});
  l.agents[agent] = e;
  return e;
}

const cents = (x: number) => Math.round(x * 1e6) / 1e6;

function add(e: Entry, usd: number, at: number, estimated: boolean): void {
  if (!Number.isFinite(usd) || usd < 0) {
    throw new Error(`the spend of a Run is a number of dollars, 0 or more, not ${usd}`);
  }
  e.spent = cents(e.spent + usd);
  if (estimated) e.estimated = cents(e.estimated + usd);
  e.samples = [...e.samples, [at, usd] as [number, number]].filter(([t]) => t >= at - KEEP_MS);
}

/** Charge `usd` to `agent` at `at` (unix ms); `estimated` marks a guessed amount. */
export function spend(
  config: string,
  agent: string,
  usd: number,
  at: number,
  estimated = false,
): void {
  update(config, (l) => add(entry(l, agent), usd, at, estimated));
}

/**
 * Charge invocation `key` of `agent` once: false, and nothing charged, when
 * that key was charged before (a Run adopted again, a Run recorded twice).
 */
export function chargeOnce(
  config: string,
  agent: string,
  key: string,
  usd: number,
  at: number,
  estimated: boolean,
): boolean {
  let done = false;
  update(config, (l) => {
    const e = entry(l, agent);
    if (e.charged.includes(key)) return;
    add(e, usd, at, estimated);
    // Never forgotten: a detached Run can be adopted again at any later time, and
    // a record dropped for age would let it be charged a second time.
    e.charged.push(key);
    done = true;
  });
  return done;
}

/** The budget of `agent` under `setting` at `now` (unix ms). */
export function state(config: string, agent: string, setting: ApiKey, now: number): BudgetState {
  const e = load(config).agents[agent] ?? Entry.parse({});
  const hours = loadPace(config).window_hours;
  const since = now - hours * HOUR_MS;
  const recent = e.samples.filter(([t]) => t > since && t <= now).reduce((s, [, u]) => s + u, 0);
  return {
    budget: setting.budget_usd,
    spent: e.spent,
    estimated: e.estimated,
    left: cents(setting.budget_usd - e.spent),
    rate: recent / hours,
    expires_at: setting.expires_at ?? null,
    off: e.off ?? null,
  };
}

/** Switch `agent` off with a plain reason; an older record is kept (its reason stands). */
export function switchOff(config: string, agent: string, reason: string, at: number): void {
  update(config, (l) => {
    const e = entry(l, agent);
    if (e.off === undefined) e.off = { reason, at, told: false, seen: false };
  });
}

/** The server was told that `agent` is off. */
export function markTold(config: string, agent: string): void {
  update(config, (l) => {
    const o = l.agents[agent]?.off;
    if (o !== undefined) o.told = true;
  });
}

/** The off records the server was not told of yet: [agent name, reason]. */
export function untold(config: string): [string, string][] {
  const out: [string, string][] = [];
  for (const [name, e] of Object.entries(load(config).agents)) {
    if (e.off !== undefined && !e.off.told) out.push([name, e.off.reason]);
  }
  return out;
}

/** Why `agent` takes no work by the ledger (off, or left under the floor); undefined: it may. */
export function closed(config: string, agent: Agent, now: number): string | undefined {
  if (agent.api_key === undefined) return undefined;
  const s = state(config, agent.name, agent.api_key, now);
  if (s.off !== null) return `the agent ${agent.name} is switched off: ${s.off.reason}`;
  if (s.left < FLOOR_USD) {
    return `the agent ${agent.name} has ${s.left.toFixed(2)} USD left, under the floor of ${FLOOR_USD} USD`;
  }
  return undefined;
}

/**
 * The re-enable rule on a ledger: an off record is marked seen when the
 * catalog shows its agent disabled, and cleared when it then shows it enabled.
 * An agent that was always enabled keeps its record.
 */
export function noted(l: Ledger, cached: Cached): Ledger {
  const out: Ledger = structuredClone(l);
  for (const [name, e] of Object.entries(out.agents)) {
    if (e.off === undefined) continue;
    const a = cached.catalog.agents.find((x) => x.name === name);
    if (a === undefined) continue;
    if (!a.enabled) e.off.seen = true;
    else if (e.off.seen) delete e.off;
  }
  return out;
}

/** Apply `noted` to the stored ledger with a freshly pulled catalog; writes only a change. */
export function noteCatalog(config: string, cached: Cached): void {
  update(config, (l) => {
    l.agents = noted(l, cached).agents;
  });
}
