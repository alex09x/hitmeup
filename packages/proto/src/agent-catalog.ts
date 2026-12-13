/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The catalog of one machine and its limits of parallel runs
// (crates/hitmeup-proto/src/agent-catalog.rs).

import { z } from "zod";
import { AGENTS_MAX, AgentShape, agentError, agentName, Effort } from "./agent.ts";
import { DESCRIPTION_MAX, textLine } from "./agent-text.ts";
import { jsonMap } from "./json-map.ts";

export const PARALLEL_MAX = 64;

/** How many agent Runs go at once: in all and per agent (by name). */
export const Concurrency = z.strictObject({
  total: z.number().int(),
  per_agent: jsonMap(z.number().int()).default(() => Object.create(null)),
});
export type Concurrency = z.infer<typeof Concurrency>;

export const CatalogShape = z.strictObject({
  agents: z.array(AgentShape),
  concurrency: Concurrency,
  /** What Jev reads of each effort; a level left out has the machine's own text. */
  effort_descriptions: z.partialRecord(Effort, z.string()).default(() => ({})),
});
export type Catalog = z.infer<typeof CatalogShape>;

const limitOk = (n: number) => n >= 1 && n <= PARALLEL_MAX;

/** The first rule `c` breaks, in the Rust order and words; undefined if none. */
export function concurrencyError(c: Concurrency): string | undefined {
  const names = Object.keys(c.per_agent);
  if (names.length > AGENTS_MAX || !names.every(agentName)) {
    return "Per-agent limits name at most 32 agents by label.";
  }
  if (!limitOk(c.total) || !Object.values(c.per_agent).every(limitOk)) {
    return "A limit of parallel runs is from 1 to 64.";
  }
  return undefined;
}

/** The first rule `c` breaks, in the Rust order and words; undefined if none. */
export function catalogError(c: Catalog): string | undefined {
  if (c.agents.length > AGENTS_MAX) return "Too many agents.";
  const names = new Set<string>();
  const positions = new Set<number>();
  for (const a of c.agents) {
    const e = agentError(a);
    if (e) return e;
    if (names.has(a.name) || positions.has(a.position)) {
      return "Agent names and positions are unique.";
    }
    names.add(a.name);
    positions.add(a.position);
  }
  const ce = concurrencyError(c.concurrency);
  if (ce) return ce;
  if (
    Object.values(c.effort_descriptions).some(
      (d) => d.trim() === "" || !textLine(d, DESCRIPTION_MAX),
    )
  ) {
    return "An effort description is one line of text.";
  }
  if (Object.keys(c.concurrency.per_agent).some((k) => !names.has(k))) {
    return "A per-agent limit names an agent of the catalog.";
  }
  return undefined;
}

/** A checked catalog: the shape, then the rules. */
export const Catalog = CatalogShape.superRefine((c, ctx) => {
  const e = catalogError(c);
  if (e) ctx.addIssue({ code: "custom", message: e });
});

const dropEmpty = <T extends Record<string, unknown>>(o: T, keys: (keyof T)[]) => {
  const out: Record<string, unknown> = { ...o };
  for (const k of keys) {
    const v = out[k as string];
    const empty =
      v === undefined ||
      v === "" ||
      v === false ||
      (Array.isArray(v) && v.length === 0) ||
      (typeof v === "object" && v !== null && !Array.isArray(v) && Object.keys(v).length === 0);
    if (empty) delete out[k as string];
  }
  return out;
};

/** A catalog as the Rust server writes it: empty optional fields left out. */
export function catalogToWire(c: Catalog): unknown {
  return dropEmpty(
    {
      agents: c.agents.map((a) =>
        dropEmpty(
          {
            ...a,
            command: dropEmpty(a.command, ["args"]),
            models: a.models.map((m) => dropEmpty(m, ["description", "aliases", "price", "gone"])),
          },
          ["weekly_threshold", "review_weekly_threshold", "fallback_model", "models", "api_key"],
        ),
      ),
      concurrency: dropEmpty(c.concurrency, ["per_agent"]),
      effort_descriptions: c.effort_descriptions,
    },
    ["effort_descriptions"],
  );
}
