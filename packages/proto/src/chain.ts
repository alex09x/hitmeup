/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Chain rules (no Rust counterpart): a project setting that makes a Request in
// a linked project when an event happens here (a group's release is published,
// or a Request is closed as Done). A rule names the event, the link, and the
// request text, which may hold placeholders for the facts of the event.

import { z } from "zod";
import { boundedText, NAME_MAX } from "./ask.ts";
import { TEXT_MAX } from "./shape-limits.ts";

/** The events a rule may fire on. */
export const CHAIN_EVENTS = ["group_release_published", "request_done"] as const;
export const ChainEvent = z.enum(CHAIN_EVENTS, {
  error: "A rule's event is `group_release_published` or `request_done`.",
});
export type ChainEvent = z.infer<typeof ChainEvent>;

/** The most rules one project holds. */
export const CHAIN_RULES_MAX = 20;
/** The longest rule id, in characters. */
export const CHAIN_RULE_ID_MAX = 40;
/** The chain depth limit setting: its range and default. */
export const CHAIN_DEPTH_LIMITS = { min: 1, max: 20, default: 5 } as const;

/** The placeholders of a rule text, in the order they are documented. */
export const CHAIN_PLACEHOLDERS = [
  "tag",
  "commit",
  "release_url",
  "changelog",
  "repo",
  "request",
  "result",
] as const;
export type ChainPlaceholder = (typeof CHAIN_PLACEHOLDERS)[number];

/** The facts of an event; a fact the event has no value for is absent, null or empty. */
export type ChainFacts = Partial<Record<ChainPlaceholder, string | null>>;

export const CHAIN_RULES_ERROR = `A project has at most ${CHAIN_RULES_MAX} chain rules.`;
export const CHAIN_RULE_ID_ERROR =
  "A rule id is lowercase letters, digits and dashes, starting with a letter or digit, up to 40 characters.";
export const CHAIN_RULES_UNIQUE_ERROR = "Each rule id is used once.";

const PLACEHOLDER = /\{([A-Za-z_][A-Za-z0-9_]*)\}/g;
const known = new Set<string>(CHAIN_PLACEHOLDERS);
const ID_RE = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/;

/** The placeholder names in `text` that are not known, each once, in order of appearance. */
export function unknownPlaceholders(text: string): string[] {
  const out: string[] = [];
  for (const m of text.matchAll(PLACEHOLDER)) {
    const n = m[1] as string;
    if (!known.has(n) && !out.includes(n)) out.push(n);
  }
  return out;
}

/** The text of a rule for an event: known placeholders replaced, a missing value as an empty string. */
export function renderChainText(text: string, facts: ChainFacts): string {
  return text.replace(PLACEHOLDER, (whole, name: string) =>
    known.has(name) ? (facts[name as ChainPlaceholder] ?? "") : whole,
  );
}

/** One chain rule. */
export const ChainRule = z
  .strictObject({
    id: z
      .string()
      .refine((s) => s.length <= CHAIN_RULE_ID_MAX && ID_RE.test(s) && !s.includes("--"), {
        error: CHAIN_RULE_ID_ERROR,
      }),
    event: ChainEvent,
    /** The linked project's name, as `hmu link` shows it. */
    link: boundedText("link", NAME_MAX, false),
    text: boundedText("text", TEXT_MAX, false),
  })
  .superRefine((r, ctx) => {
    const bad = unknownPlaceholders(r.text);
    if (bad.length > 0) {
      ctx.addIssue({
        code: "custom",
        path: ["text"],
        message: `\`text\` has unknown placeholders: ${bad.map((n) => `{${n}}`).join(", ")}. Known: ${CHAIN_PLACEHOLDERS.map((n) => `{${n}}`).join(", ")}.`,
      });
    }
  });
export type ChainRule = z.infer<typeof ChainRule>;

/** The setting `chain_rules`: a list of rules with distinct ids. */
export const ChainRules = z
  .array(ChainRule)
  .max(CHAIN_RULES_MAX, { error: CHAIN_RULES_ERROR })
  .refine((rs) => new Set(rs.map((r) => r.id)).size === rs.length, {
    error: CHAIN_RULES_UNIQUE_ERROR,
  });
export type ChainRules = z.infer<typeof ChainRules>;
