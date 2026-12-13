/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Work settings in two layers (no Rust counterpart): the server's global
// defaults apply to every project, and a project may override any of them.
// One zod schema per setting gives its type, its limits and its default.

import { z } from "zod";
import { CHAIN_DEPTH_LIMITS, ChainRules } from "./chain.ts";
import { DeployRule } from "./deploy.ts";
import { MainCheck } from "./main-check.ts";
import { EntryKey, RULES_KEYS_ERROR, RULES_KEYS_MAX, RULES_KEYS_UNIQUE_ERROR } from "./rules.ts";

const seconds = (min: number, max: number, dflt: number) =>
  z.number().int().min(min).max(max).default(dflt);

/** The roles of an agent Run that have a run time limit. */
export const RUN_ROLES = ["planner", "builder", "reviewer", "grouper", "release"] as const;
export type RunRole = (typeof RUN_ROLES)[number];

/** A Run's longest time, in seconds: one second to one day (as a worker role file allows). */
const runLimit = () => seconds(1, 86_400, 3_600);

/** The limits of `review_failures_before_escalation` (the fix rounds are these less one). */
export const ESCALATION_LIMITS = { min: 1, max: 10 } as const;

/** The longest `agent_tool_hints` text, in characters. */
export const AGENT_TOOL_HINTS_MAX = 4_000;

/** The limits of `lead_rounds_max`. */
export const LEAD_ROUNDS_LIMITS = { min: 1, max: 10, default: 2 } as const;

/** The limits of `group_reopens_max`. */
export const GROUP_REOPENS_LIMITS = { min: 1, max: 10, default: 3 } as const;

/** The limits of `queue_batch_max` (1: no batches). */
export const QUEUE_BATCH_LIMITS = { min: 1, max: 10, default: 4 } as const;

/** The limits of `release_train_hours` and `release_train_groups`, the release train's two due rules. */
export const RELEASE_TRAIN_LIMITS = {
  hours: { min: 1, default: 6 },
  groups: { min: 1, default: 4 },
} as const;

/** The longest `lead_model` text, in characters. */
export const LEAD_MODEL_MAX = 200;

/** The schema of each setting; `.parse(undefined)` gives its built-in default. */
export const SCHEMAS = {
  /** How often GitHub is polled for new issues and pull requests (60 s to 7 days; 2 h). */
  github_poll_interval_s: seconds(60, 604_800, 7_200),
  /** How often the CI watcher reads GitHub Actions runs of the base branch and of tags (60 s to 1 day; 5 min). */
  ci_watch_interval_s: seconds(60, 86_400, 300),
  /** Whether issues of one poll are formed into groups. */
  grouping: z.boolean().default(true),
  /** The most issues in one group. */
  group_max_issues: z.number().int().min(1).max(50).default(6),
  /** What a Ticket runs: the tests the change affects, or all of them. */
  ticket_test_scope: z.enum(["affected", "full"]).default("affected"),
  /** Whether a group ends with one full test. */
  group_full_test: z.boolean().default(true),
  /**
   * Consecutive failed reviews of a Ticket before it escalates. The fix
   * rounds of `/fix-rounds` are this minus one: with 3, a Ticket gets two
   * fix rounds and the third return pauses automatic review for a lead decision.
   */
  review_failures_before_escalation: z
    .number()
    .int()
    .min(ESCALATION_LIMITS.min)
    .max(ESCALATION_LIMITS.max)
    .default(3),
  /** Whether a person must approve a group before it starts. */
  groups_need_approval: z.boolean().default(false),
  run_limit_planner_s: runLimit(),
  run_limit_builder_s: runLimit(),
  run_limit_reviewer_s: runLimit(),
  run_limit_grouper_s: runLimit(),
  run_limit_release_s: runLimit(),
  /**
   * Whether a release follows a group's merge. Off (the default): the group
   * ends as merged and no Run starts. On: one release Run starts with the knowledge-base
   * entries of `release_rules_keys`. No text of the rules is read for words.
   */
  release_after_group_merge: z.boolean().default(false),
  /** The entry keys that hold the project's release rules (version, CHANGELOG, tag, rollout). */
  release_rules_keys: z
    .array(EntryKey)
    .max(RULES_KEYS_MAX, { error: RULES_KEYS_ERROR })
    .refine((ks) => new Set(ks).size === ks.length, { error: RULES_KEYS_UNIQUE_ERROR })
    .default(() => []),
  /** The rules that send a Request to a linked project after a release or a Done (none: nothing is sent). */
  chain_rules: ChainRules.default(() => []),
  /** The deepest chain: a Request made by a rule has the depth of its source plus one; at the limit nothing is sent. */
  chain_depth_max: z
    .number()
    .int()
    .min(CHAIN_DEPTH_LIMITS.min)
    .max(CHAIN_DEPTH_LIMITS.max)
    .default(CHAIN_DEPTH_LIMITS.default),
  /** Who approves a Request plan: a reviewer agent (`auto`) or a person (`person`). */
  plan_approval: z.enum(["auto", "person"]).default("auto"),
  /** How many times a plan reviewer may return a Request's plan to the planner (1 to 10; 3). */
  plan_review_rounds: z.number().int().min(1).max(10).default(3),
  /** Advice for builder and reviewer agents on this install: what to navigate with, where to build, how to run tests (empty: none). */
  agent_tool_hints: z
    .string()
    .max(AGENT_TOOL_HINTS_MAX, { error: `at most ${AGENT_TOOL_HINTS_MAX} characters` })
    .default(""),
  /** How the worker deploys the project by itself (null: no rule, nothing is deployed). */
  deploy_rule: DeployRule.nullable().default(null),
  /** The full check the stand runs on the head of the base branch (null: no check). */
  main_check: MainCheck.nullable().default(null),
  /** Lead rounds per Ticket before a person decides (1 to 10; 2). */
  lead_rounds_max: z
    .number()
    .int()
    .min(LEAD_ROUNDS_LIMITS.min)
    .max(LEAD_ROUNDS_LIMITS.max)
    .default(LEAD_ROUNDS_LIMITS.default),
  /** Cumulative individual and attributed group reviews per Ticket (1 to 10; 3). */
  max_review_rounds: z.number().int().min(1).max(10).default(3),
  /**
   * How many times group review may reopen one done Ticket (1 to 10; 3). Only
   * group-review reopenings count; a reopening by the group's CI does not.
   */
  group_reopens_max: z
    .number()
    .int()
    .min(GROUP_REOPENS_LIMITS.min)
    .max(GROUP_REOPENS_LIMITS.max)
    .default(GROUP_REOPENS_LIMITS.default),
  /** The model of the lead agent (empty: the strongest model, by the stronger-agent rule). */
  lead_model: z
    .string()
    .max(LEAD_MODEL_MAX, { error: `at most ${LEAD_MODEL_MAX} characters` })
    .default(""),
  /** The most Tickets the Queue lands in one batch in pr_green mode (1 to 10; 4; 1 means no batches). */
  queue_batch_max: z
    .number()
    .int()
    .min(QUEUE_BATCH_LIMITS.min)
    .max(QUEUE_BATCH_LIMITS.max)
    .default(QUEUE_BATCH_LIMITS.default),
  /** Hours after the last release at which the release train is due (at least 1; 6). */
  release_train_hours: z
    .number()
    .int()
    .min(RELEASE_TRAIN_LIMITS.hours.min)
    .default(RELEASE_TRAIN_LIMITS.hours.default),
  /** Merged groups waiting for a release at which the release train is due at once (at least 1; 4). */
  release_train_groups: z
    .number()
    .int()
    .min(RELEASE_TRAIN_LIMITS.groups.min)
    .default(RELEASE_TRAIN_LIMITS.groups.default),
} as const;

/** The name of one setting. */
export type Key = keyof typeof SCHEMAS;
/** Every setting's name, in the order they are shown. */
export const KEYS = Object.keys(SCHEMAS) as Key[];
/** A setting's name, checked. */
export const KeySchema = z.enum(KEYS as [Key, ...Key[]]);

/** The value of every setting. */
export const Settings = z.strictObject(SCHEMAS);
export type Settings = z.infer<typeof Settings>;

/** Every setting at its built-in default. */
export const defaults = (): Settings => Settings.parse({});

/** The run time limit setting of `role`. */
export const runLimitKey = (role: RunRole): Key => `run_limit_${role}_s`;

/** Whether `k` names a setting. */
export const isKey = (k: string): k is Key => Object.hasOwn(SCHEMAS, k);

/**
 * `v` as a value of setting `key`, or the reason it is not one (a wrong
 * type or out of range). `undefined` is no value: refused.
 */
export function check(
  key: Key,
  v: unknown,
): { ok: true; value: Settings[Key] } | { ok: false; why: string } {
  if (v === undefined || v === null) return { ok: false, why: `\`${key}\` needs a value.` };
  const r = SCHEMAS[key].safeParse(v);
  if (r.success) return { ok: true, value: r.data };
  const issue = r.error.issues[0];
  return { ok: false, why: `\`${key}\`: ${issue?.message ?? "not a valid value"}.` };
}

/** Where an effective value comes from. */
export const Source = z.enum(["global", "project"]);
export type Source = z.infer<typeof Source>;

/** One row of the global defaults: the value and whether the server's admin set it. */
export const GlobalRow = z.strictObject({
  key: KeySchema,
  value: z.unknown(),
  /** The built-in default. */
  default: z.unknown(),
  /** Whether the value is set on this server (not the built-in default). */
  set: z.boolean(),
});
export type GlobalRow = z.infer<typeof GlobalRow>;

/** One row of a project's settings: the effective value and where it comes from. */
export const ProjectRow = z.strictObject({
  key: KeySchema,
  value: z.unknown(),
  source: Source,
  /** The global default the row returns to when reset. */
  global: z.unknown(),
});
export type ProjectRow = z.infer<typeof ProjectRow>;

/** The body of a `PUT` of one setting. */
export const SetRequest = z.strictObject({ value: z.unknown() });
