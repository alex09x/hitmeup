/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Tool arguments checked against the schema `tools/list` advertises, whole,
// before a tool does anything (crates/hmu/src/mcp_schema.rs): an object with
// only the declared properties, the required ones present, each of its
// declared type, enum, bounds, item type and count. A refused call changes
// nothing.

import { at, type Json, list } from "./json.ts";

const isObject = (v: Json): v is Record<string, Json> =>
  v !== null && typeof v === "object" && !Array.isArray(v);

function value(k: string, p: Json, v: Json): string | undefined {
  const want = at(p, "type");
  const checks: Record<string, (x: Json) => boolean> = {
    // An empty string is refused unless the schema says `minLength: 0`.
    string: (x) => typeof x === "string" && (x !== "" || at(p, "minLength") === 0),
    integer: (x) => Number.isSafeInteger(x),
    boolean: (x) => typeof x === "boolean",
    array: (x) => Array.isArray(x),
  };
  // Any other type (or none) takes every value.
  const ok = typeof want !== "string" || !Object.hasOwn(checks, want) || checks[want]?.(v) === true;
  if (!ok) return `\`${k}\` is ${want === "string" ? "a non-empty string" : String(want)}`;
  const allowed = at(p, "enum");
  if (Array.isArray(allowed) && !allowed.includes(v))
    return `\`${k}\` is one of ${JSON.stringify(allowed)}`;
  if (typeof v === "number") {
    const min = at(p, "minimum");
    const max = at(p, "maximum");
    if ((typeof min === "number" && v < min) || (typeof max === "number" && v > max)) {
      return `\`${k}\` is out of range`;
    }
  }
  if (Array.isArray(v)) {
    const few = at(p, "minItems");
    const many = at(p, "maxItems");
    if (
      (typeof few === "number" && v.length < few) ||
      (typeof many === "number" && v.length > many)
    ) {
      const why = at(p, "description");
      return `\`${k}\` has too few or too many items${typeof why === "string" ? `: ${why}` : ""}`;
    }
    for (const it of v) {
      const e = value(`${k}[]`, at(p, "items"), it);
      if (e) return e;
    }
  }
  return undefined;
}

/** What is wrong with `args` for `schema`, for the model to fix its call; undefined if nothing. */
export function checkArgs(schema: Json, args: Json): string | undefined {
  if (!isObject(args)) return "arguments are an object";
  const props = at(schema, "properties");
  for (const [k, v] of Object.entries(args)) {
    const p = at(props, k);
    if (p === undefined || p === null) return `\`${k}\` is not an argument of this tool`;
    const e = value(k, p, v);
    if (e) return e;
  }
  for (const r of list(schema, "required")) {
    if (typeof r === "string" && !Object.hasOwn(args, r)) return `\`${r}\` is required`;
  }
  return undefined;
}
