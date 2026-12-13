/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The machine owner's routing file, `<config>/worker/routing.json`
// (crates/hmu/src/route_config.rs and the machine's limits of
// worker_lanes.rs): how to reach Jev, the worktrees folder, the free-space
// floor, the Codex CLI that reads the OpenAI week. Its old agent fields are
// read only by the migration into the catalog; an old file still loads.

import { existsSync, readFileSync, statfsSync, statSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import { label } from "@hitmeup/proto";
import { z } from "zod";
import { ApiConfig, apiConfigError } from "./route-api-config.ts";
import { MIN_SPAN_FLOOR_HOURS } from "./route-pace.ts";
import { RulesCommand } from "./rules-command.ts";
import { activeCatalog, concurrency } from "./worker-catalog.ts";
import { stateDir } from "./worker-state.ts";

export const FILE = "routing.json";
/** The floor of a provider the file does not name. */
export const FLOOR = 0.05;
export const REVIEW_FALLBACK_SECONDS = 300;

export const Jev = z.strictObject({
  /** A JSON file that holds the TypeSafe key; $TYPESAFE_API_KEY comes first. */
  key_file: z.string().optional(),
  /** Where the key is in that file, as a JSON pointer. */
  key_field: z.string().default("/jev/typesafeApiKey"),
  endpoint: z.string().default("https://api.typesafe.ai/v1/systemone"),
  model: z.string().default("jev-latest"),
  timeout_ms: z.number().int().default(8000),
});
export type Jev = z.infer<typeof Jev>;

/** The end-of-run step: argv commands (with `{path}` for the Run folder) and one timeout. */
export const EndOfRun = z.strictObject({
  commands: z.array(
    z
      .array(z.string(), { error: "an end-of-run command is a list of strings" })
      .min(1, { error: "an end-of-run command is not empty: its first item is the program" })
      .refine((c) => c[0] !== undefined && c[0].length > 0, {
        error: "an end-of-run command needs a program name that is not empty",
      }),
  ),
  timeout_s: z.number().int().min(1).max(3600),
});
export type EndOfRun = z.infer<typeof EndOfRun>;

/** How the pace of the weekly limits corrects the choice of a model. */
export const Pace = z.strictObject({
  weight: z.number().min(0).max(1).default(0.3),
  window_hours: z.number().min(1).max(168).default(6),
  min_span_hours: z.number().min(MIN_SPAN_FLOOR_HOURS).max(168).default(1),
});
export type Pace = z.infer<typeof Pace>;

export const Routing = z.strictObject({
  models: z.string().default(""),
  parallel: z
    .strictObject({
      max: z.number().int().optional(),
      tools: z.record(z.string(), z.number().int()).default(() => ({})),
    })
    .optional(),
  free_space_floor_gb: z.number().optional(),
  worktrees: z.string().optional(),
  salvage_retry_minutes: z.number().positive().optional(),
  salvage_max_attempts: z.number().int().positive().optional(),
  salvage_keep_days: z.number().positive().optional(),
  salvage_max_gib: z.number().positive().optional(),
  salvage_warn_entries: z.number().int().nonnegative().optional(),
  worktrees_keep_days: z.number().int().optional(),
  queue_prune_minutes: z.number().int().optional(),
  drain_timeout_minutes: z
    .number({ error: "drain_timeout_minutes must be an integer." })
    .int({ error: "drain_timeout_minutes must be an integer." })
    .optional(),
  jev: Jev.default(() => ({
    key_field: "/jev/typesafeApiKey",
    endpoint: "https://api.typesafe.ai/v1/systemone",
    model: "jev-latest",
    timeout_ms: 8000,
  })),
  floor: z.record(z.string(), z.number()).default(() => ({})),
  roles: z
    .record(z.string(), z.strictObject({ models: z.array(z.string()).optional() }))
    .default(() => ({})),
  codex: z.string().optional(),
  end_of_run: EndOfRun.optional(),
  rules_command: RulesCommand.optional(),
  pace: Pace.optional(),
  review_fallback_seconds: z.number().int().min(0).max(86400).default(REVIEW_FALLBACK_SECONDS),
  /** Agents that run on an API key with a dollar budget, and their prices. */
  api: ApiConfig.optional(),
});
export type Routing = z.infer<typeof Routing>;

/** `~/…` against $HOME. */
export function expand(path: string, v: (k: string) => string | undefined): string | undefined {
  if (!path.startsWith("~/")) return path;
  const home = v("HOME");
  return home === undefined ? undefined : join(home, path.slice(2));
}

/** The Codex CLI that reads the OpenAI weekly limit: the one the file names, else `codex` on the PATH. */
export const codexCli = (r: Routing, v: (k: string) => string | undefined) =>
  (r.codex !== undefined ? expand(r.codex, v) : undefined) ?? "codex";

/** The pace settings of a config: the file's, else the defaults. */
export const loadPace = (config: string): Pace => loadRouting(config)?.pace ?? Pace.parse({});

/** The routing file, when the owner wrote one. */
export function loadRouting(config: string): Routing | undefined {
  const path = join(stateDir(config), FILE);
  if (!existsSync(path)) return undefined;
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, "utf8"));
  } catch (e) {
    throw new Error(`${path}: ${(e as Error).message}`);
  }
  const parsed = Routing.safeParse(raw);
  if (!parsed.success) throw new Error(`${path}: ${parsed.error.issues[0]?.message}`);
  const r = parsed.data;
  const bad = (why: string) => new Error(`${path}: ${why}`);
  if (
    Object.entries(r.floor).some(([t, f]) => !label(t) || !(Number.isFinite(f) && f >= 0 && f <= 1))
  )
    throw bad("floor maps a tool to a share between 0 and 1.");
  const p = r.parallel;
  if (
    p !== undefined &&
    ((p.max !== undefined && (p.max < 1 || p.max > 64)) ||
      Object.entries(p.tools).some(([t, n]) => !label(t) || n < 1 || n > 64))
  ) {
    throw bad("parallel.max and each parallel.tools number are 1..64.");
  }
  if (
    r.free_space_floor_gb !== undefined &&
    !(Number.isFinite(r.free_space_floor_gb) && r.free_space_floor_gb >= 0)
  )
    throw bad("free_space_floor_gb is a number of GB, 0 or more.");
  if (
    r.worktrees_keep_days !== undefined &&
    (r.worktrees_keep_days < 1 || r.worktrees_keep_days > 365)
  )
    throw bad("worktrees_keep_days is 1..365.");
  if (
    r.queue_prune_minutes !== undefined &&
    (r.queue_prune_minutes < 1 || r.queue_prune_minutes > 1440)
  )
    throw bad("queue_prune_minutes is 1..1440.");
  if (
    r.drain_timeout_minutes !== undefined &&
    (r.drain_timeout_minutes < 1 || r.drain_timeout_minutes > 1440)
  )
    throw bad("drain_timeout_minutes is 1..1440.");
  if (r.jev.timeout_ms < 100 || r.jev.timeout_ms > 60_000)
    throw bad("jev.timeout_ms is 100..60000.");
  if (
    r.codex !== undefined &&
    (!(r.codex.startsWith("/") || r.codex.startsWith("~/")) || /\p{Cc}/u.test(r.codex))
  ) {
    throw bad("codex is the absolute path of the Codex CLI, or one under ~/.");
  }
  const apiBad = r.api === undefined ? undefined : apiConfigError(r.api);
  if (apiBad !== undefined) throw bad(apiBad);
  if (!r.jev.key_field.startsWith("/"))
    throw bad("jev.key_field is a JSON pointer such as /jev/typesafeApiKey.");
  for (const [role, m] of Object.entries(r.roles)) {
    if (!["shape", "build", "review"].includes(role))
      throw bad(`a role is shape, build or review, not ${role}.`);
    if (m.models !== undefined && (m.models.length === 0 || !m.models.every(label)))
      throw bad("a role's models are one or more model names.");
  }
  return r;
}

/** The Codex programs that read the week, in order: the routing file's, then `codex` on the PATH. */
export function codexPrograms(config: string, v: (k: string) => string | undefined): string[] {
  let first = "codex";
  try {
    const r = loadRouting(config);
    if (r !== undefined) first = codexCli(r, v);
  } catch {
    first = "codex";
  }
  return first === "codex" ? [first] : [first, "codex"];
}

// The machine owner's limits (worker_lanes.rs).

const GB = 1024 * 1024 * 1024;
export const MAX = 4;
export const FLOOR_GB = 10;
export const KEEP_DAYS = 7;
/** Minutes between the prune-only passes of a Queue role. */
export const PRUNE_MINUTES = 30;
export const DRAIN_TIMEOUT_MINUTES = 10;

export interface Limits {
  max: number;
  tools: Record<string, number>;
  floorBytes: number;
  /** The `worktrees` folder, expanded. */
  worktrees?: string;
  keepDays: number;
  /** Minutes between the prune-only passes of each Queue role. */
  pruneMinutes: number;
  drainTimeoutMinutes: number;
}

/** The routing file's limits; the catalog's limits of parallel Runs in place of its `parallel` once set. */
export function loadLimits(config: string, v: (k: string) => string | undefined): Limits {
  const r = loadRouting(config);
  const limits: Limits = {
    max: MAX,
    tools: {},
    floorBytes: FLOOR_GB * GB,
    keepDays: KEEP_DAYS,
    pruneMinutes: PRUNE_MINUTES,
    drainTimeoutMinutes: DRAIN_TIMEOUT_MINUTES,
  };
  if (r !== undefined) {
    limits.max = r.parallel?.max ?? MAX;
    limits.tools = r.parallel?.tools ?? {};
    limits.floorBytes = (r.free_space_floor_gb ?? FLOOR_GB) * GB;
    limits.keepDays = r.worktrees_keep_days ?? KEEP_DAYS;
    limits.pruneMinutes = r.queue_prune_minutes ?? PRUNE_MINUTES;
    limits.drainTimeoutMinutes = r.drain_timeout_minutes ?? DRAIN_TIMEOUT_MINUTES;
    if (r.worktrees !== undefined) {
      const w = expand(r.worktrees, v);
      if (w === undefined || !isAbsolute(w))
        throw new Error("worktrees is an absolute folder, or one under ~/.");
      limits.worktrees = w;
    }
  }
  const c = activeCatalog(config);
  const conc = c === undefined ? undefined : concurrency(c);
  if (conc !== undefined) {
    limits.max = conc.total;
    limits.tools = conc.per_agent;
  }
  return limits;
}

/** Free bytes for this user on the volume of `path`; `$HMU_WORKER_FREE_BYTES` stands in (tests). */
export function freeBytes(path: string, v: (k: string) => string | undefined): number | undefined {
  const stand = v("HMU_WORKER_FREE_BYTES");
  if (stand !== undefined) return Number.isFinite(Number(stand)) ? Number(stand) : undefined;
  let p = path;
  while (!existsSync(p)) {
    if (dirname(p) === p) return undefined;
    p = dirname(p);
  }
  try {
    const s = statfsSync(p);
    return s.bavail * s.bsize;
  } catch {
    return undefined;
  }
}

/** Why no new Run is claimed for lack of space on the `what` volume, if so. */
export function shortOfSpace(
  free: number | undefined,
  floor: number,
  what: string,
): string | undefined {
  if (free === undefined || free >= floor) return undefined;
  return `only ${(free / GB).toFixed(1)} GB free on the ${what} volume, under the floor of ${(floor / GB).toFixed(0)} GB; no work is taken`;
}

/** Why no new Run is claimed on this machine. */
export function limitsBlocked(
  l: Limits,
  state: string,
  v: (k: string) => string | undefined,
  space = freeBytes,
): string | undefined {
  if (l.worktrees !== undefined) {
    let dir = false;
    try {
      dir = statSync(l.worktrees).isDirectory();
    } catch {
      dir = false;
    }
    if (!dir)
      return `the worktrees folder ${l.worktrees} is not there (is its disk mounted?); no work is taken`;
  }
  const volumes = [
    [l.worktrees ?? join(state, "work"), "worktrees"],
    [state, "state"],
    ["/", "system"],
  ] as const;
  for (const [path, label] of volumes) {
    const blocked = shortOfSpace(space(path, v), l.floorBytes, label);
    if (blocked !== undefined) return blocked;
  }
  return undefined;
}
