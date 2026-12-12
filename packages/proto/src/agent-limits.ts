/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The limits report of a machine's agents: the worker builds one entry per
// agent of its catalog and PUTs the report; the server keeps the latest per
// machine and agent and returns it with the catalog; the web draws it.
// Subscription agents carry the weekly share left and a forecast, agents by
// API key carry a dollar budget, every agent carries its Runs of the last
// 24 hours, and an agent that takes no work because of a limit says why.

import { z } from "zod";
import { AGENTS_MAX, agentName } from "./agent.ts";
import { textLine } from "./agent-text.ts";
import { jsonMap } from "./json-map.ts";

/** The route the worker PUTs its report to (machine-authenticated). */
export const AGENT_LIMITS_PATH = "/v1/agent-limits";

export const LIMITS_PROJECTS_MAX = 256;
export const LIMITS_NAME_MAX = 64;
export const LIMITS_TEXT_MAX = 200;
export const LIMITS_MONEY_MAX = 1_000_000_000;
export const LIMITS_COUNT_MAX = 1_000_000_000;
export const LIMITS_HOURS_MAX = 100_000;
/** The lowest signed forecast, in percent points. */
export const LIMITS_FORECAST_MIN = -100_000;

const percent = z
  .number()
  .min(0, "A percent is from 0 to 100.")
  .max(100, "A percent is from 0 to 100.");
const money = z
  .number()
  .min(0, "An amount of money is from 0 to 1000000000.")
  .max(LIMITS_MONEY_MAX, "An amount of money is from 0 to 1000000000.");
const count = z.number().int().min(0).max(LIMITS_COUNT_MAX);
const seconds = z.number().int().min(0);
const hours = z.number().min(0).max(LIMITS_HOURS_MAX);

export const ForecastKind = z.enum(["burns_out", "runs_out_early"]);
export type ForecastKind = z.infer<typeof ForecastKind>;

/** A subscription agent (Claude, Codex): the weekly share and where it goes. */
export const SubscriptionShape = z.strictObject({
  /** Percent of the week's allowance left. */
  weekly_left: percent,
  /** Unix seconds of the reset. */
  resets_at: seconds,
  /** Percent points spent per hour over the last hours. */
  pace_per_hour: percent,
  /** Signed percent points left at the reset; negative: spent before it. */
  forecast_left: z.number().min(LIMITS_FORECAST_MIN).max(100),
  /** Absent in the ordinary case: neither a burn-out nor an early end. */
  forecast_kind: ForecastKind.optional(),
  /** For `runs_out_early`: the hours before the reset it runs out. */
  forecast_hours: hours.optional(),
  /** The share (percent) under which the agent takes no work. */
  floor: percent,
});
export type Subscription = z.infer<typeof SubscriptionShape>;

export const SubscriptionError =
  "A forecast of running out early has hours; a forecast without that category has none.";

export const Subscription = SubscriptionShape.superRefine((s, ctx) => {
  const early = s.forecast_kind === "runs_out_early";
  if (early !== (s.forecast_hours !== undefined)) {
    ctx.addIssue({ code: "custom", message: SubscriptionError, path: ["forecast_hours"] });
  }
});

export const KeyState = z.enum(["working", "off"]);
export const OffReason = z.enum(["credit_ended", "bad_key"]);

/** An agent by API key: its dollar budget. */
export const KeyBudgetShape = z.strictObject({
  budget_usd: money,
  spent_usd: money,
  left_usd: money,
  rate_usd_per_hour: money,
  /** Unix seconds when a bonus ends, when there is one. */
  bonus_until: seconds.optional(),
  state: KeyState,
  /** Why it is off; present exactly when `state` is `off`. */
  off_reason: OffReason.optional(),
});
export type KeyBudget = z.infer<typeof KeyBudgetShape>;

export const KeyBudgetError = "A switched-off key says why; a working key does not.";

export const KeyBudget = KeyBudgetShape.superRefine((k, ctx) => {
  if ((k.state === "off") !== (k.off_reason !== undefined)) {
    ctx.addIssue({ code: "custom", message: KeyBudgetError, path: ["off_reason"] });
  }
});

const projectName = (s: string) => s.length >= 1 && s.length <= LIMITS_NAME_MAX;

/** The Runs of the last 24 hours, in all, by role and by project. */
export const Runs24hShape = z.strictObject({
  total: count,
  by_role: z.strictObject({ build: count, fix: count, review: count }),
  by_project: jsonMap(count),
});
export type Runs24h = z.infer<typeof Runs24hShape>;

export const Runs24hError = `Runs are counted for at most ${LIMITS_PROJECTS_MAX} projects, each named by 1 to ${LIMITS_NAME_MAX} characters.`;

export const Runs24h = Runs24hShape.superRefine((r, ctx) => {
  const names = Object.keys(r.by_project);
  if (names.length > LIMITS_PROJECTS_MAX || !names.every(projectName)) {
    ctx.addIssue({ code: "custom", message: Runs24hError, path: ["by_project"] });
  }
});

export const HeldReason = z.enum(["floor", "budget", "pace", "bad_key"]);
/**
 * Why an agent takes no work, and the line the page shows. The reasons are
 * floor (weekly threshold), budget (API-key dollars), pace (spend rate) and
 * bad_key (a switched-off key, from apikeys2). bad_key was not in the first
 * spec; it is recorded here and in packages/cli/WORKER.md.
 */
export const HeldShape = z.strictObject({
  reason: HeldReason,
  text: z.string(),
});
export const Held = HeldShape.superRefine((h, ctx) => {
  if (h.text.trim() === "" || !textLine(h.text, LIMITS_TEXT_MAX)) {
    ctx.addIssue({
      code: "custom",
      message: `A reason text is one line of 1 to ${LIMITS_TEXT_MAX} characters.`,
      path: ["text"],
    });
  }
});
export type Held = z.infer<typeof HeldShape>;

/** What one agent's limits are. */
export const AgentLimitsShape = z.strictObject({
  subscription: Subscription.optional(),
  key_budget: KeyBudget.optional(),
  runs_24h: Runs24h,
  held: Held.optional(),
});
export type AgentLimits = z.infer<typeof AgentLimitsShape>;

export const AgentLimitsError = `A limits report names at most ${AGENTS_MAX} agents by label.`;

/** The report of one machine: when it was made (unix seconds) and each agent's entry. */
export const AgentLimitsReportShape = z.strictObject({
  at: seconds,
  agents: jsonMap(AgentLimitsShape),
});
export type AgentLimitsReport = z.infer<typeof AgentLimitsReportShape>;

export const AgentLimitsReport = AgentLimitsReportShape.superRefine((r, ctx) => {
  const names = Object.keys(r.agents);
  if (names.length > AGENTS_MAX || !names.every(agentName)) {
    ctx.addIssue({ code: "custom", message: AgentLimitsError, path: ["agents"] });
  }
});
