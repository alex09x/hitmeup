/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Checking an agent's connection, and the approval of its command
// (crates/hitmeup-proto/src/agent-check.rs).

import { z } from "zod";
import { Effort, effortsOk, MODELS_MAX } from "./agent.ts";
import { modelId } from "./agent-model.ts";
import { textLine } from "./agent-text.ts";
import { label } from "./worker.ts";

/** Whether the machine owner allowed this exact command. */
export const Approval = z.enum(["waiting", "approved"]);
export type Approval = z.infer<typeof Approval>;

/** Why an agent did not answer, and the words the web shows for it. */
export const REASONS = {
  program_missing: "The program is not on the machine.",
  not_executable: "The program is there but cannot be run.",
  no_acp_answer: "The program started but did not answer over ACP.",
  timeout: "The agent did not answer in time.",
  crashed: "The agent stopped unexpectedly.",
  not_approved: "The command waits for approval on the machine.",
  other: "The agent could not be checked.",
} as const;
export const Reason = z.enum(
  Object.keys(REASONS) as [keyof typeof REASONS, ...(keyof typeof REASONS)[]],
);
export type Reason = z.infer<typeof Reason>;

/** A request to check one agent; `digest` is the command's digest the web saw. */
export const CheckRequest = z
  .strictObject({ agent: z.string(), digest: z.string() })
  .refine((r) => label(r.agent) && /^[0-9a-fA-F]{64}$/.test(r.digest), {
    error: "A check names an agent and the digest of its command.",
  });
export type CheckRequest = z.infer<typeof CheckRequest>;

/** A model the agent offered. */
export const Offered = z.strictObject({
  id: z.string(),
  name: z.string().default(""),
  /** The full model name an alias (opus, sonnet, ...) stands for, when the agent says it. */
  full: z.string().optional(),
});

export const CheckResultShape = z.strictObject({
  answered: z.boolean(),
  version: z.string().optional(),
  models: z.array(Offered).default(() => []),
  efforts: z.array(Effort).default(() => []),
  reason: Reason.optional(),
});
export type CheckResult = z.infer<typeof CheckResultShape>;

/** The first rule `r` breaks, in the Rust order and words; undefined if none. */
export function checkResultError(r: CheckResult): string | undefined {
  if (r.answered === (r.reason !== undefined)) {
    return "A check that answered has no reason; one that did not has one.";
  }
  if (r.version !== undefined && (r.version === "" || !textLine(r.version, 80))) {
    return "The version is one short line.";
  }
  if (
    r.models.length > MODELS_MAX ||
    r.models.some(
      (m) => !modelId(m.id) || !textLine(m.name, 120) || (m.full !== undefined && !modelId(m.full)),
    )
  ) {
    return "The offered models are bounded.";
  }
  if (!effortsOk(r.efforts)) return "Each effort is listed once.";
  return undefined;
}

export const CheckResult = CheckResultShape.superRefine((r, ctx) => {
  const e = checkResultError(r);
  if (e) ctx.addIssue({ code: "custom", message: e });
});
