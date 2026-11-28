/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A JSON object whose keys are names people choose: an agent may be called
// `__proto__` or `constructor`. zod's record refuses an object that has an own
// `__proto__` key, and a plain object would turn that key into its prototype.
// This schema takes any JSON object, checks every value, and gives a map
// without a prototype, where each key is an own property.

import { z } from "zod";

/** A JSON object of `value`s, keyed by any string, as a prototype-free map. */
export function jsonMap<T extends z.ZodType>(value: T) {
  return z.unknown().transform((input, ctx) => {
    if (typeof input !== "object" || input === null || Array.isArray(input)) {
      ctx.addIssue({ code: "custom", message: "Expected an object." });
      return z.NEVER;
    }
    const out: Record<string, z.output<T>> = Object.create(null);
    for (const [k, v] of Object.entries(input)) {
      const r = value.safeParse(v);
      if (!r.success) {
        ctx.addIssue({
          code: "custom",
          message: `${k}: ${r.error.issues[0]?.message ?? "invalid"}`,
          path: [k],
        });
        return z.NEVER;
      }
      Object.defineProperty(out, k, {
        value: r.data,
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
    return out;
  });
}
