/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

import { maskRegistered } from "@hitmeup/proto";

// Free text shared by Run result schemas. Identifiers and fencing fields retain
// their meaning even for a short key. The verdict fields are handled by schema below.
const RESULT_TEXT = new Set([
  "body",
  "content",
  "description",
  "detail",
  "failed",
  "infrastructure",
  "message",
  "note",
  "question",
  "reason",
  "report",
  "summary",
  "tail",
  "text",
  "title",
  "why",
]);

/** Match the writable text in review.StoredVerdict without changing its shape or identifiers. */
function redactVerdict(value: unknown, mask: (text: string) => string): unknown {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return value;
  return Object.fromEntries(
    Object.entries(value).map(([name, item]) => {
      if (name === "landing_note" && typeof item === "string") return [name, mask(item)];
      if (!Array.isArray(item)) return [name, item];
      const field = name === "criteria" ? "reason" : "text";
      if (name !== "criteria" && name !== "findings" && name !== "observations")
        return [name, item];
      return [
        name,
        item.map((row: unknown) => {
          if (row === null || typeof row !== "object") return row;
          const text = Object.getOwnPropertyDescriptor(row, field)?.value;
          return typeof text === "string" ? { ...row, [field]: mask(text) } : row;
        }),
      ];
    }),
  );
}

export function redactResultText<T>(value: T, mask: (s: string) => string, field = ""): T {
  if (field === "verdict") return redactVerdict(value, mask) as T;
  if (typeof value === "string") return (RESULT_TEXT.has(field) ? mask(value) : value) as T;
  if (Array.isArray(value)) return value.map((item) => redactResultText(item, mask, field)) as T;
  if (value !== null && typeof value === "object")
    return Object.fromEntries(
      Object.entries(value).map(([name, item]) => [name, redactResultText(item, mask, name)]),
    ) as T;
  return value;
}

export function resultMatches(value: unknown, matches: (text: string) => boolean): boolean {
  if (typeof value === "string") return matches(value);
  if (Array.isArray(value)) return value.some((item) => resultMatches(item, matches));
  return (
    value !== null &&
    typeof value === "object" &&
    Object.entries(value).some(([name, item]) => matches(name) || resultMatches(item, matches))
  );
}

/** Sanitize structured results before a live follow-up can cache them. */
export function safeAgentResult<T>(value: T, field?: "verdict"): T {
  const safe = redactResultText(value, maskRegistered, field);
  if (resultMatches(safe, (text) => maskRegistered(text) !== text))
    throw new Error("The agent left an API key in a structured result.");
  return safe;
}
