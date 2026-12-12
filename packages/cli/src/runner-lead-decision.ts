/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The lead's result file and how its one decision is read (no Rust
// counterpart): strictly (zod, `lead.Decision`), and a refusal names only
// schema fields and positions.

import { lead } from "@hitmeup/proto";
import type { z } from "zod";
import { at } from "./json.ts";
import { parseStrict, type StrictJsonError } from "./runner-strict-json.ts";
import { ValidationFailure } from "./runner-validation.ts";

/** The name of the lead's result file. */
export const LEAD_RESULT = "lead-decision.json";

/** The kinds of decision, as a refusal names them. */
const KINDS = "rewrite, split, replan, close, accept, ask";

/** The place of an issue, in schema names and positions from 1: `.tickets[2].title`. */
const placeOf = (path: readonly PropertyKey[]) =>
  path.map((p) => (typeof p === "number" ? `[${p + 1}]` : `.${String(p)}`)).join("");

/** One zod issue said by schema fields only (an unknown key is never named). */
function issueText(i: z.core.$ZodIssue): string {
  const where = `Lead decision${placeOf(i.path)}`;
  switch (i.code) {
    case "unrecognized_keys":
      return `${where} contains an unknown field.`;
    case "invalid_union": {
      const top = i.path.at(-1) === "kind" ? i.path.slice(0, -1) : i.path;
      return `Lead decision${placeOf(top)}.kind must be one of ${KINDS}.`;
    }
    case "invalid_type":
      return /received undefined$/.test(i.message)
        ? `${where} is missing.`
        : `${where} must be a ${i.expected}.`;
    case "invalid_value":
      return `${where} must be a supported choice.`;
    default:
      // Our own texts (limits, options, the split's numbers) name schema fields only.
      return `${where}: ${i.message}`;
  }
}

/**
 * The lead's result `raw` for hand-off `h`, read strictly: one decision of
 * `lead.Decision`, and an accept names the Ticket's current candidate.
 * Throws a ValidationFailure.
 */
export function parseDecision(h: unknown, raw: string): lead.Decision {
  let value: unknown;
  try {
    value = parseStrict(raw);
  } catch (e) {
    const j = e as StrictJsonError;
    throw new ValidationFailure(
      `Invalid lead JSON at line ${j.line}, column ${j.column}: ${j.kind} fault.`,
      j.message,
    );
  }
  if (value === null || typeof value !== "object" || Array.isArray(value))
    throw new ValidationFailure("Lead decision must be an object.");
  const typed = lead.Decision.safeParse(value);
  if (!typed.success) {
    const first = typed.error.issues[0];
    throw new ValidationFailure(
      first === undefined ? "Invalid lead decision: field type fault." : issueText(first),
      typed.error.message,
    );
  }
  const d = typed.data;
  if (d.kind === "accept") {
    const current = at(at(h, "ticket"), "candidate");
    if (typeof current !== "string" || current === "")
      throw new ValidationFailure(
        "Lead decision.candidate: the Ticket has no candidate to accept.",
      );
    if (d.candidate !== current)
      throw new ValidationFailure(
        "Lead decision.candidate is not the Ticket's current candidate.",
        `expected ${current}`,
      );
  }
  return d;
}
