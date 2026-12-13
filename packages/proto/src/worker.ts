/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A machine's proofs and the capability metadata it publishes
// (crates/hitmeup-proto/src/worker.rs). The report holds labels and limits
// only: never an argv to run, an environment or a secret.

import { z } from "zod";
import { agentName } from "./agent.ts";
import { jsonMap } from "./json-map.ts";
import { providerLabel } from "./provider.ts";
import { ReviewRouting } from "./review-routing.ts";

/** The exact UTF-8 text an enrolled machine signs (no trailing newline). */
export function signingString(
  serverId: string,
  workerId: string,
  challenge: string,
  nonce: string,
): string {
  return ["hmu-worker-v1", serverId, workerId, challenge, nonce].join("\n");
}

/** A short label: no whitespace, paths, shell syntax or credential assignments. */
export function label(s: string): boolean {
  return s.length > 0 && s.length <= 80 && /^[A-Za-z0-9._-]+$/.test(s);
}

/** One line of at most `max` characters, with no control character. */
const line = (max: number) => z.string().refine((v) => [...v].length <= max && !/\p{Cc}/u.test(v));

const encoder = new TextEncoder();
const utf8Bytes = (s: string) => encoder.encode(s).length;

const labelSchema = z.string().refine(label);
const upTo = (min: number, max: number) => z.number().int().min(min).max(max);

/** A list price in millionths of a US dollar per million tokens. */
export const Price = z.strictObject({
  input_micros: upTo(0, 1_000_000_000),
  output_micros: upTo(0, 1_000_000_000),
});

/** One model a recipe may run, as the machine owner describes it. */
export const ModelOffer = z.strictObject({
  name: labelSchema,
  id: labelSchema,
  price: Price.optional(),
});

/**
 * A capability label, never executable configuration. `tool` and `model`
 * come from a machine that still binds a recipe to a tool; they are empty
 * from one whose agents come from its catalog.
 */
export const Recipe = z
  .strictObject({
    role: labelSchema,
    recipe: labelSchema,
    tool: z.string().default(""),
    model: z.string().default(""),
    family: labelSchema,
    models: z
      .array(ModelOffer)
      .max(32)
      .default(() => []),
  })
  .refine(
    (r) => (r.tool === "" && r.model === "") || (providerLabel(r.tool) && providerLabel(r.model)),
  );

/** Check commands the machine owner approved; none is allowed. */
export const Template = z.strictObject({
  name: labelSchema,
  checks: z
    .array(
      z
        // 2048 UTF-8 bytes, as Rust's `str::len` counts them.
        .array(z.string().refine((a) => utf8Bytes(a) <= 2048 && !a.includes("\0")))
        .min(1)
        .max(64),
    )
    .max(32),
  timeout_s: upTo(1, 86_400),
  digest: z.string().regex(/^[0-9a-fA-F]{64}$/),
});

/** How many agent Runs a machine runs at once: in all, and per tool. */
export const Parallel = z.strictObject({
  max: upTo(1, 64),
  // Keyed by tool labels; a map without a prototype (see json-map.ts).
  tools: jsonMap(upTo(1, 64))
    .refine((t) => Object.keys(t).length <= 16 && Object.keys(t).every(label))
    .default(() => Object.create(null)),
});

/** The tools whose weekly limit a machine may report. */
export const LIMIT_TOOLS = ["claude", "codex"] as const;

const share = z.number().min(0).max(1);
const unix = z.number().int().min(0).max(4_102_444_800);

/** A recipe of the machine, by role and local label. */
export const LimitRecipe = z.strictObject({
  role: z.string().refine(label),
  recipe: z.string().refine(label),
  /**
   * The share under which the machine takes no new Runs of this role on the
   * provider, by the rule of the choice for that role; absent when no agent
   * that may take the role goes to the provider.
   */
  threshold: share.optional(),
  /** The machine takes no new Runs of this role on the provider now (absent: false). */
  paused: z.boolean().optional(),
});

/** The weekly limit of one provider, as one machine last read it: numbers and short labels only. */
export const Limit = z.strictObject({
  tool: z.enum(LIMIT_TOOLS),
  /** The share of the week left; absent when not known. */
  left: share.optional(),
  /** Unix seconds when the week resets. */
  resets_at: unix.optional(),
  /** Unix seconds when the machine read it. */
  read_at: unix.optional(),
  /** The share under which the machine takes no new Runs on this provider. */
  threshold: share.optional(),
  /** The machine takes no new Runs on this provider now. */
  paused: z.boolean().default(false),
  /** Spend rate: the share of the week used per hour (>= 0). */
  spend_rate: z.number().finite().min(0).optional(),
  /**
   * What is left at the reset if the rate holds: a plain signed number, kept
   * as it is (below -1 when the rate would use more than one allowance).
   */
  forecast: z.number().finite().optional(),
  /** The share of all Runs of the last 24 hours that went to this provider. */
  run_share: share.optional(),
  /** The share of the build and fix Runs of the last 24 hours that went to this provider. */
  build_fix_share: share.optional(),
  recipes: z
    .array(LimitRecipe)
    .max(64)
    .default(() => []),
});

const usd = z.number().finite().min(0).max(1_000_000_000);

/**
 * The dollar budget of one agent that runs on an API key, as the machine's
 * ledger holds it: amounts, a rate, an expiry and a plain reason only. It
 * never carries a key or the name of a Keychain item.
 */
export const Budget = z.strictObject({
  agent: z.string().refine(agentName),
  budget_usd: usd,
  spent_usd: usd,
  /** The part of `spent_usd` that is an estimate (a Run with no reported cost). */
  estimated_usd: usd,
  left_usd: usd,
  spend_rate_usd_per_hour: usd,
  /** Unix seconds when the bonus credit ends. */
  expires_at: unix.optional(),
  /** USD left at the expiry if the rate holds, signed; only with `expires_at`. */
  forecast: z.number().finite().optional(),
  /** Why the agent is switched off, in one line; absent while it works. */
  off: line(200).optional(),
});

/** One agent a wait is for, with the provider whose week holds it back. */
export const WaitAgent = z.strictObject({
  agent: line(80),
  provider: line(80),
  /** Unix seconds when its week resets; absent when the week reports none. */
  resets_at: unix.optional(),
});

/**
 * A role that takes no new Run because every agent it may use is under its
 * weekly threshold. `family` is set for a review held for the Tickets that a
 * builder of that family made (lower-cased).
 */
export const LimitWait = z.strictObject({
  role: labelSchema,
  family: line(80).optional(),
  agents: z.array(WaitAgent).min(1).max(32),
  /** The earliest known reset, unix seconds. */
  resets_at: unix.optional(),
});

/**
 * A team's working folder this machine refused to bind (no Rust counterpart):
 * the reason, in a line, for the owner to read beside the team.
 */
export const Refusal = z.strictObject({
  project_id: labelSchema,
  repo: labelSchema,
  why: line(300),
});

/**
 * A role this machine leaves out because it cannot install it (no Rust
 * counterpart): the reason, in a line, for the owner to read beside the team.
 */
export const Unavailable = z.strictObject({
  project_id: labelSchema,
  repo: labelSchema,
  role: labelSchema,
  why: line(300),
});

/** The machine settings a worker can lack in its routing file. */
export const MISSING_KEYS = ["rules_command", "end_of_run"] as const;

/** One missing machine setting: what does not work without it and a sample line (placeholders only). */
export const Missing = z.strictObject({
  key: z.enum(MISSING_KEYS),
  effect: line(300),
  example: line(300),
});

/** What holds a draining worker: a lane still running, with the project and the item it works on. */
export const DrainHold = z.strictObject({
  lane: line(80),
  project: line(80).optional(),
  id: line(160).optional(),
});

/** A worker that hands over for a deploy: the holds it waits for. */
export const Draining = z.strictObject({
  holds: z.array(DrainHold).max(32),
});

/** Both activity displays use the interval (now - one hour, now]. */
export const LANE_HOUR_MS = 3_600_000;

const LaneActivity = z.strictObject({
  project_id: line(80),
  repo: line(160),
  role: line(40),
  lane: upTo(0, 1024),
  why: line(200).optional(),
  idle: z.array(z.number().int().nonnegative()).max(36_000),
  taken: z.array(z.number().int().nonnegative()).max(36_000),
});
export type LaneActivity = z.infer<typeof LaneActivity>;

/** Bounded metadata a machine publishes. */
export const WorkerReport = z.strictObject({
  recipes: z.array(Recipe).max(64),
  templates: z.array(Template).max(64),
  /** Execution slots: exactly one. */
  slot: z.literal(1),
  active: line(160).nullable().default(null),
  running: upTo(0, 64).optional(),
  parallel: Parallel.optional(),
  blocked: line(200).optional(),
  /** The weekly limits of the providers its recipes use. */
  limits: z.array(Limit).max(8).optional(),
  /** The dollar budgets of the agents that run on an API key; absent when none does. */
  budgets: z.array(Budget).max(32).optional(),
  /** The roles that wait for a weekly limit now; absent when none does. */
  review_routing: ReviewRouting.optional(),
  waits: z.array(LimitWait).max(32).optional(),
  /** The folders of GitHub projects this machine refused to bind, with the reasons. */
  refused: z.array(Refusal).max(64).optional(),
  /** The roles this machine could not install, with the reasons; absent when none. */
  unavailable: z.array(Unavailable).max(256).optional(),
  /** The machine settings missing in its routing file; absent when none is. */
  missing: z.array(Missing).max(8).optional(),
  /** Set while the worker drains for a deploy; absent otherwise. */
  draining: Draining.optional(),
  lane_activity: z.array(LaneActivity).max(2048).optional(),
  /**
   * The order of the drain reports of one worker: the server keeps a report
   * only when its `seq` is above the stored one's, so a delayed older report
   * cannot undo a newer one. Absent on the reports of a pass.
   */
  seq: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional(),
});

export type DrainHold = z.infer<typeof DrainHold>;
export type Draining = z.infer<typeof Draining>;
export type Missing = z.infer<typeof Missing>;
export type Unavailable = z.infer<typeof Unavailable>;
export type Price = z.infer<typeof Price>;
export type ModelOffer = z.infer<typeof ModelOffer>;
export type Recipe = z.infer<typeof Recipe>;
export type Template = z.infer<typeof Template>;
export type Parallel = z.infer<typeof Parallel>;
export type WorkerReport = z.infer<typeof WorkerReport>;
export type Limit = z.infer<typeof Limit>;
export type Budget = z.infer<typeof Budget>;
export type WaitAgent = z.infer<typeof WaitAgent>;
export type LimitWait = z.infer<typeof LimitWait>;
export type LimitRecipe = z.infer<typeof LimitRecipe>;

/** A report as the Rust server writes it: empty labels and lists left out. */
export function reportToWire(r: WorkerReport): unknown {
  return {
    ...r,
    ...(r.limits === undefined
      ? {}
      : {
          limits: r.limits.map(({ paused, recipes, ...rest }) => ({
            ...rest,
            ...(paused ? { paused } : {}),
            ...(recipes.length === 0 ? {} : { recipes }),
          })),
        }),
    recipes: r.recipes.map(({ tool, model, models, ...rest }) => ({
      ...rest,
      ...(tool === "" ? {} : { tool }),
      ...(model === "" ? {} : { model }),
      ...(models.length === 0 ? {} : { models }),
    })),
  };
}
