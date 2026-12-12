/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// How much of its week a provider account has left, as the provider's own
// tool says (crates/hmu/src/route_quota.rs). Kept in
// `<config>/worker/limits.json` (shares and times only).
// - Codex: `codex app-server`, method `account/rateLimits/read`; no model turn.
// - Claude Code: the `rate_limit_event` of its stream-json, or the
//   `_meta["_claude/rateLimit"]` claude-agent-acp puts on `usage_update`.
//   While the stored week is under the threshold no Run starts, so the worker
//   may also read it with one minimal turn (route-quota-claude.ts; a few
//   tokens on the account), parsed by the same functions.
// - An ACP agent that pushes `quota/status_update` (the standard method; read
//   by provider-specific pool, providerWeek) or the older `_quota/update` in
//   the ACP quotas RFD shape.

import { spawn } from "node:child_process";
import { closeSync, fsyncSync, openSync } from "node:fs";
import { join } from "node:path";
import { files } from "@hitmeup/client";
import { VERSION } from "./io.ts";

export { toolOf as tool } from "./run-activity.ts";

const FILE = "limits.json";
const WEEK_MINS = 7 * 24 * 60;

export interface Seen {
  weekly_left: number;
  resets_at: number | null;
  /** Unix ms when it was read. */
  at: number;
}

export interface Quota {
  weekly_left: number;
  resets_at: number | null;
}

/** The worker's own folder of the config. */
export const workerDir = (config: string) => join(config, "worker");

/** Save `name` in the worker's folder, its directory entry synced too. */
export function persist(config: string, name: string, body: string): void {
  const d = workerDir(config);
  files.createDir(d);
  files.save(d, name, body);
  const fd = openSync(d, "r");
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

function load(config: string): Record<string, Seen> {
  try {
    const v = files.loadJson(workerDir(config), FILE);
    return v !== null && typeof v === "object" ? (v as Record<string, Seen>) : {};
  } catch {
    return {};
  }
}

const listeners = new Set<() => void>();
/** Called when a stored week changed, so the machine's report carries it at once. */
export function onSaved(f: () => void): () => void {
  listeners.add(f);
  return () => listeners.delete(f);
}

const HISTORY = "limits-history.json";
/** How long a sample is kept (ms). */
export const HISTORY_MS = 8 * 24 * 3600 * 1000;

/** One reading of a provider's week, kept for the pace. */
export interface Sample {
  tool: string;
  weekly_left: number;
  resets_at: number | null;
  /** Unix ms when it was read. */
  at: number;
}

function loadHistory(config: string): Sample[] {
  try {
    const v = files.loadJson(workerDir(config), HISTORY);
    return Array.isArray(v) ? (v as Sample[]) : [];
  } catch {
    return [];
  }
}

/** The samples of `tool`, oldest first. */
export const history = (config: string, tool: string): Sample[] =>
  loadHistory(config)
    .filter((s) => s.tool === tool)
    .sort((a, b) => a.at - b.at);

export function save(config: string, tool: string, seen: Seen): void {
  const all = load(config);
  const old = all[tool];
  // An older reading never replaces a newer one.
  if (old !== undefined && old.at > seen.at) return;
  const changed = JSON.stringify(old) !== JSON.stringify(seen);
  all[tool] = seen;
  const kept = loadHistory(config).filter((s) => s.at >= seen.at - HISTORY_MS);
  kept.push({ tool, weekly_left: seen.weekly_left, resets_at: seen.resets_at, at: seen.at });
  persist(config, HISTORY, JSON.stringify(kept));
  persist(config, FILE, JSON.stringify(all));
  if (changed) for (const f of listeners) f();
}

/** What is stored of `tool`'s week; undefined: unknown. A week that has reset is unknown again. */
export function stored(config: string, tool: string, now: number): Quota | undefined {
  const seen = load(config)[tool];
  if (seen === undefined) return undefined;
  if (seen.resets_at !== null && seen.resets_at * 1000 <= now) return undefined;
  return { weekly_left: seen.weekly_left, resets_at: seen.resets_at };
}

/** When `tool`'s week was last read, in unix ms. */
export const readAt = (config: string, tool: string) => load(config)[tool]?.at;

type J = Record<string, unknown>;
const o = (v: unknown): J =>
  v !== null && typeof v === "object" && !Array.isArray(v) ? (v as J) : {};
const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
const clamp = (x: number) => Math.min(Math.max(x, 0), 1);

/** How long one read of the Codex app server may take (ms). */
export const CODEX_READ_MS = 10_000;

/** One read through the local Codex app server, with its usual sign-in; no model turn. */
export function codex(program: string, now: number, limitMs: number): Promise<Seen | undefined> {
  return new Promise((resolve) => {
    let done = false;
    const end = (v: Seen | undefined) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      child.kill("SIGKILL");
      resolve(v);
    };
    const child = spawn(program, ["app-server"], { stdio: ["pipe", "pipe", "ignore"] });
    const timer = setTimeout(() => end(undefined), limitMs);
    child.on("error", () => end(undefined));
    child.on("exit", () => end(undefined));
    let buf = "";
    child.stdout.on("data", (b: Buffer) => {
      buf += b.toString("utf8");
      let i = buf.indexOf("\n");
      while (i >= 0) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 1);
        try {
          const m = JSON.parse(line);
          if (m?.id === 2) return end(codexWeek(m.result, now));
        } catch {
          return end(undefined);
        }
        i = buf.indexOf("\n");
      }
    });
    child.stdin.on("error", () => {});
    for (const m of [
      { id: 1, method: "initialize", params: { clientInfo: { name: "hmu", version: VERSION } } },
      { method: "initialized" },
      { id: 2, method: "account/rateLimits/read", params: null },
    ]) {
      child.stdin.write(`${JSON.stringify(m)}\n`);
    }
  });
}

/** The weekly window of an `account/rateLimits/read` result. */
export function codexWeek(result: unknown, now: number): Seen | undefined {
  const c = o(o(result).rateLimitsByLimitId).codex;
  const snap =
    c !== null && typeof c === "object" && !Array.isArray(c) ? o(c) : o(o(result).rateLimits);
  for (const w of ["primary", "secondary"].map((k) => o(snap[k]))) {
    if (w.windowDurationMins !== WEEK_MINS) continue;
    const used = num(w.usedPercent);
    if (used === undefined) return undefined;
    const r = w.resetsAt;
    return {
      weekly_left: clamp(1 - used / 100),
      resets_at: Number.isInteger(r) ? (r as number) : null,
      at: now,
    };
  }
  return undefined;
}

/** What a Claude Code stream-json output says: its final text and its week. */
export function claudeStream(out: string, now: number): [string | undefined, Seen | undefined] {
  let text: string | undefined;
  let seen: Seen | undefined;
  for (const line of out.split("\n")) {
    let v: J;
    try {
      v = o(JSON.parse(line));
    } catch {
      continue;
    }
    if (v.type === "result") text = typeof v.result === "string" ? v.result : undefined;
    else if (v.type === "rate_limit_event") seen = claudeWeek(v.rate_limit_info, now) ?? seen;
  }
  return [text, seen];
}

/** The latest reset taken as a time: the end of year 9999, in unix seconds. */
const LAST_RESET = 253_402_300_799;

/** A reset in unix seconds: null for none known; undefined: no reading at all. */
function resetSecs(v: unknown): number | null | undefined {
  if (v === undefined || v === null) return null;
  const r = num(v);
  if (r === undefined || r < 1 || r > LAST_RESET) return undefined;
  return Math.trunc(r);
}

/** The 7-day week of a Claude rate-limit info, or undefined. */
export function claudeWeek(info: unknown, now: number): Seen | undefined {
  const i = o(info);
  const seven = o(i.unifiedWindows).seven_day;
  // The seven-day window of the unified ones, else the info itself when it is that window.
  let window = i.rateLimitType === "seven_day" ? i : undefined;
  if (seven !== null && typeof seven === "object") window = o(seven);
  if (window === undefined) return undefined;
  const used = num(window.utilization);
  if (used === undefined) return undefined;
  const resets = resetSecs(window.resetsAt);
  if (resets === undefined) return undefined;
  return { weekly_left: clamp(1 - used), resets_at: resets, at: now };
}

/** The week a stream-json line reports, when it is a `rate_limit_event`. */
export function claudeLine(line: string, now: number): Seen | undefined {
  if (!line.includes("rate_limit_event")) return undefined;
  try {
    const v = o(JSON.parse(line));
    return v.type === "rate_limit_event" ? claudeWeek(v.rate_limit_info, now) : undefined;
  } catch {
    return undefined;
  }
}

/** The week in the `data` of an ACP error (a turn refused for a limit). */
export function claudeErrorWeek(data: unknown, now: number): Seen | undefined {
  const d = o(data);
  for (const v of [
    o(d._meta)["_claude/rateLimit"],
    d["_claude/rateLimit"],
    d.rateLimit,
    d.rate_limit_info,
    data,
  ]) {
    const w = claudeWeek(v, now);
    if (w !== undefined) return w;
  }
  return undefined;
}

/** The pool of the ACP quota methods that each provider's week is read from. */
export const QUOTA_POOL = { codex: "codex", claude: "plan" } as const;

/**
 * The week of a standard `quota/status_update` (or `quota/status` result) for
 * `provider`: only that provider's own pool is read, whatever other pools the
 * payload holds, and in it the meter whose window is 7 days.
 */
export function providerWeek(
  payload: unknown,
  provider: "codex" | "claude",
  now: number,
): Seen | undefined {
  const pools = o(payload).pools;
  if (!Array.isArray(pools)) return undefined;
  const id = QUOTA_POOL[provider];
  const pool = pools.map(o).find((p) => p.poolId === id || p.id === id);
  if (pool === undefined || !Array.isArray(pool.meters)) return undefined;
  return meterWeek((pool.meters as unknown[]).map(o), now);
}

/** The week of a quota snapshot in the RFD shape: the first meter whose window is 7 days. */
export function snapshotWeek(snapshot: unknown, now: number): Seen | undefined {
  const pools = o(snapshot).pools;
  if (!Array.isArray(pools)) return undefined;
  return meterWeek(
    pools.flatMap((p) => (Array.isArray(o(p).meters) ? (o(p).meters as unknown[]) : [])).map(o),
    now,
  );
}

function meterWeek(meters: J[], now: number): Seen | undefined {
  const meter = meters.find((m) => m.window === "P7D");
  if (meter === undefined) return undefined;
  const used = num(meter.usedPercent);
  if (used === undefined) return undefined;
  const t = typeof meter.resetsAt === "string" ? Date.parse(meter.resetsAt) : Number.NaN;
  return {
    weekly_left: clamp(1 - used / 100),
    resets_at: Number.isFinite(t) ? Math.floor(t / 1000) : null,
    at: now,
  };
}
