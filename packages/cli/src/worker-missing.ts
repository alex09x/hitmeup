/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The machine settings the routing file may lack (both are optional): what
// stops working without each, and a sample line with placeholders only. The
// list rides in the machine report; the worker also writes it to its log once
// per process.

import type { Missing } from "@hitmeup/proto";
import type { Routing } from "./route-config.ts";

/** Whether the missing settings of this process were already written to the log. */
export type MissingState = { missingSaid: boolean };

/** The settings the routing file lacks, in a fixed order; none when it has both. */
export function missingSettings(routing: Routing | undefined): Missing[] {
  const out: Missing[] = [];
  if (routing?.rules_command === undefined)
    out.push({
      key: "rules_command",
      effect:
        "no machine-level command is set; Runs whose role file or Queue policy sets rules_command still work, others report entries missing",
      example: '"rules_command": ["example-rules-program", "example-arg"]',
    });
  if (routing?.end_of_run === undefined)
    out.push({
      key: "end_of_run",
      effect: "copies of finished Runs are not cleaned up on this machine",
      example:
        '"end_of_run": {"commands": [["example-cleanup-program", "{path}"]], "timeout_s": 60}',
    });
  return out;
}

/** The one log block for the list, or nothing when the list is empty. */
export function missingBlock(items: Missing[]): string {
  if (items.length === 0) return "";
  const lines = ["missing machine settings in routing.json:"];
  for (const m of items) lines.push(`  ${m.key}: ${m.effect}`, `    example: ${m.example}`);
  return `${lines.join("\n")}\n`;
}

/** Write the block through `out` the first time only (per process, not per pass). */
export function sayMissing(state: MissingState, out: (s: string) => void, items: Missing[]): void {
  if (state.missingSaid || items.length === 0) return;
  state.missingSaid = true;
  out(missingBlock(items));
}
