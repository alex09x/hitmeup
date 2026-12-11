/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The machine settings a routing file may lack: the list, the one log block
// per process, and the optional `missing` field of the machine report.

import { expect, test } from "bun:test";
import { WorkerReport } from "@hitmeup/proto";
import { Routing } from "../src/route-config.ts";
import { type MissingState, missingSettings, sayMissing } from "../src/worker-missing.ts";

const digest = "a".repeat(64);
const base = () => ({
  recipes: [{ role: "build", recipe: "claude-builds", family: "anthropic" }],
  templates: [{ name: "hm", checks: [["bun", "test"]], timeout_s: 3000, digest }],
  slot: 1,
  active: null,
});
const full = () =>
  Routing.parse({
    rules_command: ["example-rules-program"],
    end_of_run: { commands: [["example-cleanup-program", "{path}"]], timeout_s: 60 },
  });

/** What one worker pass does with the routing file: log once, then report. */
function pass(state: MissingState, out: string[], routing: Routing | undefined) {
  const missing = missingSettings(routing);
  sayMissing(state, (s) => out.push(s), missing);
  return WorkerReport.parse({ ...base(), ...(missing.length > 0 ? { missing } : {}) });
}

test("WorkerReport takes a bounded missing list and still rejects unknown keys", () => {
  const item = { key: "end_of_run", effect: "x", example: "y" };
  expect(WorkerReport.safeParse({ ...base(), missing: [item] }).success).toBe(true);
  expect(WorkerReport.safeParse({ ...base(), missing: [{ ...item, key: "other" }] }).success).toBe(
    false,
  );
  expect(WorkerReport.safeParse({ ...base(), missing: [{ ...item, extra: 1 }] }).success).toBe(
    false,
  );
  expect(
    WorkerReport.safeParse({ ...base(), missing: [{ ...item, effect: "a\nb" }] }).success,
  ).toBe(false);
  expect(
    WorkerReport.safeParse({ ...base(), missing: [{ ...item, example: "z".repeat(301) }] }).success,
  ).toBe(false);
  expect(WorkerReport.safeParse({ ...base(), unknown: 1 }).success).toBe(false);
});

test("an empty routing file logs one block with both settings and reports them; later passes stay silent", () => {
  const state: MissingState = { missingSaid: false };
  const out: string[] = [];
  const first = pass(state, out, Routing.parse({}));
  expect(first.missing?.map((m) => m.key)).toEqual(["rules_command", "end_of_run"]);
  expect(out).toHaveLength(1);
  const block = out[0] ?? "";
  expect(block).toContain("rules_command");
  expect(block).toContain("end_of_run");
  expect(block).toContain("no machine-level command is set");
  expect(block).toContain("role file or Queue policy sets rules_command");
  expect(block).toContain("copies of finished Runs are not cleaned up");
  expect(block).toContain("example-rules-program");
  expect(block).toContain("example-cleanup-program");
  const second = pass(state, out, Routing.parse({}));
  expect(out).toHaveLength(1);
  // The report keeps carrying the list on each pass.
  expect(second.missing).toHaveLength(2);
});

test("a machine with no routing file at all lacks both settings", () => {
  expect(missingSettings(undefined).map((m) => m.key)).toEqual(["rules_command", "end_of_run"]);
});

test("with both settings present nothing is logged and the report has no missing field", () => {
  const state: MissingState = { missingSaid: false };
  const out: string[] = [];
  const r = pass(state, out, full());
  expect(out).toEqual([]);
  expect("missing" in r).toBe(false);
});

test("only the absent setting is named", () => {
  const state: MissingState = { missingSaid: false };
  const out: string[] = [];
  const r = pass(state, out, Routing.parse({ end_of_run: full().end_of_run }));
  expect(r.missing?.map((m) => m.key)).toEqual(["rules_command"]);
  expect(out[0]).not.toContain("end_of_run");
});

test("the rules_command warning appears without a routing value and says a role or policy value overrides it", () => {
  const item = missingSettings(Routing.parse({ end_of_run: full().end_of_run }))[0];
  expect(item?.key).toBe("rules_command");
  expect(item?.effect).toContain("role file or Queue policy sets rules_command still work");
  expect(missingSettings(full()).map((m) => m.key)).toEqual([]);
});
