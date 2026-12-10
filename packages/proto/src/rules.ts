/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Project Rules: an editable text and the knowledge-base entry keys it names, kept in
// revisions, and the block of them (with the resolved entries) that goes
// into a handoff. The server stores only the keys; the machine resolves them.

import { z } from "zod";
import { TEXT_MAX } from "./shape-limits.ts";

/** The longest rules text, in characters: as long as a spec. */
export const RULES_TEXT_MAX = 64_000;
/** The most entry keys one project's rules name. */
export const RULES_KEYS_MAX = 32;
/** The longest entry key, in characters. */
export const RULES_KEY_MAX = 128;
/** The longest author name of a revision. */
export const RULES_AUTHOR_MAX = 128;
/** The longest reason a knowledge-base entry is missing. */
export const RULES_REASON_MAX = TEXT_MAX;
/**
 * The most characters of the note on missing knowledge-base entries an outcome of the
 * Queue or of a coordinator job carries. It holds every allowed key (32 keys
 * of 128 characters take 4,256 with their line marks) with a reason each;
 * the runner shortens the reasons evenly to fit, and never drops a key.
 */
export const RULES_MISSING_MAX = 16_000;
/** The longest fetched text of one knowledge-base entry in a handoff. */
export const RULES_ENTRY_MAX = 64_000;

/** The error texts of the limits. */
export const RULES_TEXT_ERROR = `Rules are up to ${RULES_TEXT_MAX} characters.`;
export const RULES_KEYS_ERROR = `Rules name at most ${RULES_KEYS_MAX} knowledge-base entry keys.`;
export const RULES_KEY_ERROR =
  "An entry key is lowercase letters, digits and dashes, starting with a letter or digit, up to 128 characters.";
export const RULES_KEYS_UNIQUE_ERROR = "Each entry key is named once.";

const KEY_RE = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/;

/** Whether `s` is a simple knowledge-base entry key (a slug such as `release-runbook`). */
export function entryKey(s: string): boolean {
  return [...s].length <= RULES_KEY_MAX && KEY_RE.test(s) && !s.includes("--");
}

/** One knowledge-base entry key. */
export const EntryKey = z.string().refine(entryKey, { error: RULES_KEY_ERROR });
export type EntryKey = z.infer<typeof EntryKey>;

const rulesText = z
  .string()
  .refine((s) => [...s].length <= RULES_TEXT_MAX, { error: RULES_TEXT_ERROR })
  .refine((s) => !s.includes("\0"), { error: "Rules have no NUL characters." });

/** The named keys: a list, in the order a person wrote it, without repeats. */
const rulesKeys = z
  .array(EntryKey)
  .max(RULES_KEYS_MAX, { error: RULES_KEYS_ERROR })
  .refine((ks) => new Set(ks).size === ks.length, { error: RULES_KEYS_UNIQUE_ERROR });

/** The rules of a project: the text and the entry keys it names. */
export const Rules = z.strictObject({
  text: rulesText.default(""),
  keys: rulesKeys.default(() => []),
});
export type Rules = z.infer<typeof Rules>;

const line = (max: number, what: string) =>
  z.string().refine((s) => s.trim() !== "" && [...s].length <= max && !/\p{Cc}/u.test(s), {
    error: `${what} is one line of up to ${max} characters.`,
  });

/** One revision of the rules: its number, who saved it, when, and what it said. */
export const RulesRevision = z.strictObject({
  revision: z.number().int().min(1),
  author: line(RULES_AUTHOR_MAX, "An author name"),
  at: z.iso.datetime({ offset: true, error: "A revision time is an RFC 3339 date and time." }),
  text: rulesText,
  keys: rulesKeys,
});
export type RulesRevision = z.infer<typeof RulesRevision>;

/** What a project's rules say now (revision 0 when none were saved) and their history. */
export const RulesHistory = z.strictObject({
  current: RulesRevision.nullable(),
  revisions: z.array(RulesRevision),
});
export type RulesHistory = z.infer<typeof RulesHistory>;

/** The request that reads the rules: with their revisions or only the current one. */
export const ReadRulesRequest = z.strictObject({
  history: z.boolean().default(false),
});
export type ReadRulesRequest = z.infer<typeof ReadRulesRequest>;

/**
 * The request that saves the rules. `base` is the revision the editor saw
 * (0 for none), so that two edits at once do not overwrite each other.
 */
export const SaveRulesRequest = z.strictObject({
  base: z.number().int().min(0),
  text: rulesText,
  keys: rulesKeys.default(() => []),
});
export type SaveRulesRequest = z.infer<typeof SaveRulesRequest>;

/** How a named knowledge-base entry stands in a handoff. */
export const RulesEntryStatus = z.enum(["found", "missing"]);
export type RulesEntryStatus = z.infer<typeof RulesEntryStatus>;

const entryText = z.string().refine((s) => [...s].length <= RULES_ENTRY_MAX, {
  error: `A knowledge-base entry is up to ${RULES_ENTRY_MAX} characters in a handoff.`,
});
const entryReason = z.string().refine((s) => s.trim() !== "" && [...s].length <= RULES_REASON_MAX, {
  error: `A missing knowledge-base entry says why, in up to ${RULES_REASON_MAX} characters.`,
});

/** An entry the machine fetched: its key and its text. */
export const RulesEntryFound = z.strictObject({
  key: EntryKey,
  status: z.literal("found"),
  text: entryText,
});
/** An entry it could not fetch: its key and why (not found, the fetch failed, timed out). */
export const RulesEntryMissing = z.strictObject({
  key: EntryKey,
  status: z.literal("missing"),
  reason: entryReason,
});
export const RulesEntry = z.discriminatedUnion("status", [RulesEntryFound, RulesEntryMissing]);
export type RulesEntry = z.infer<typeof RulesEntry>;

/**
 * The rules block of a handoff: the revision, the text, the named keys and
 * the resolved entries (one for each key, in the order of the keys).
 */
export const HandoffRules = z
  .strictObject({
    revision: z.number().int().min(1),
    text: rulesText,
    keys: rulesKeys,
    entries: z
      .array(RulesEntry)
      .max(RULES_KEYS_MAX, { error: RULES_KEYS_ERROR })
      .default(() => []),
  })
  .superRefine((r, ctx) => {
    const named = new Set(r.keys);
    const seen = new Set<string>();
    for (const e of r.entries) {
      if (!named.has(e.key) || seen.has(e.key)) {
        ctx.addIssue({
          code: "custom",
          message: "An entry belongs to a key the rules name, once.",
        });
        return;
      }
      seen.add(e.key);
    }
  });
export type HandoffRules = z.infer<typeof HandoffRules>;
