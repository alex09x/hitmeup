/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The steps of the Rust store the port still lacks: every `notPorted(...)`
// call in the store's sources. The list only shrinks: porting a module
// removes its entries here, and a new entry is a decision to review.

import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const src = join(import.meta.dir, "..", "src");

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const path = join(dir, e.name);
    if (e.isDirectory()) return sources(path);
    return e.name.endsWith(".ts") ? [path] : [];
  });
}

test("what still throws `not ported yet`", () => {
  const calls = sources(src)
    .filter((f) => !f.endsWith("not-ported.ts"))
    .flatMap((f) =>
      // A quoted or a template string (one that names the case it refuses).
      [...readFileSync(f, "utf8").matchAll(/notPorted\((["`])(.+?)\1\)/g)].map(
        (m) => `${f.slice(src.length + 1)}: ${m[2]}`,
      ),
    )
    .sort();
  expect(calls).toEqual([
    "project/enroll.ts: work_run_retire.retire_device_tx with a claimed Run",
    "project/fed-authority.ts: fed_authority.holds_tx for A2A posts",
    "project/fed-authority.ts: fed_authority.record_tx for A2A posts",
    "project/links.ts: work_delegate.revoke_tx with an open delegation",
  ]);
  // Every call is counted: none hides behind another quote.
  const all = sources(src)
    .filter((f) => !f.endsWith("not-ported.ts"))
    .reduce((n, f) => n + (readFileSync(f, "utf8").match(/notPorted\(/g)?.length ?? 0), 0);
  expect(all).toBe(calls.length);
});
