/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The usage an agent's own event stream reports: Claude Code's stream-json
// `result` (total_cost_usd and its token usage) and Codex's `turn.completed`
// (tokens only). Several results of one stream add up.

import type { activity } from "@hitmeup/proto";
import type { RunUsage } from "./agent-cost-calc.ts";

type J = Record<string, unknown>;

const obj = (v: unknown): J => (v !== null && typeof v === "object" ? (v as J) : {});
const count = (v: unknown): number | undefined =>
  typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : undefined;

function add(into: RunUsage, key: keyof RunUsage, v: number | undefined): void {
  if (v !== undefined) into[key] = (into[key] ?? 0) + v;
}

/** The usage the stream `text` of an agent of `kind` reports; undefined when it reports none. */
export function streamUsage(text: string, kind: activity.Source): RunUsage | undefined {
  if (kind !== "claude_stream" && kind !== "codex_json") return undefined;
  const out: RunUsage = {};
  for (const line of text.split("\n")) {
    if (!line.includes('"usage"') && !line.includes("total_cost_usd")) continue;
    let v: J;
    try {
      v = obj(JSON.parse(line));
    } catch {
      continue;
    }
    const wanted = kind === "claude_stream" ? "result" : "turn.completed";
    if (v.type !== wanted) continue;
    if (kind === "claude_stream") add(out, "cost_usd", count(v.total_cost_usd));
    const u = obj(v.usage);
    add(out, "input_tokens", count(u.input_tokens));
    add(out, "output_tokens", count(u.output_tokens));
  }
  return Object.keys(out).length === 0 ? undefined : out;
}
