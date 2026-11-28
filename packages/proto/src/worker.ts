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
import { jsonMap } from "./json-map.ts";
import { providerLabel } from "./provider.ts";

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
    models: z.array(ModelOffer).max(32).default([]),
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
});

export type Price = z.infer<typeof Price>;
export type ModelOffer = z.infer<typeof ModelOffer>;
export type Recipe = z.infer<typeof Recipe>;
export type Template = z.infer<typeof Template>;
export type Parallel = z.infer<typeof Parallel>;
export type WorkerReport = z.infer<typeof WorkerReport>;

/** A report as the Rust server writes it: empty labels and lists left out. */
export function reportToWire(r: WorkerReport): unknown {
  return {
    ...r,
    recipes: r.recipes.map(({ tool, model, models, ...rest }) => ({
      ...rest,
      ...(tool === "" ? {} : { tool }),
      ...(model === "" ? {} : { model }),
      ...(models.length === 0 ? {} : { models }),
    })),
  };
}
