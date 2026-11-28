/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// What the window imports bundles for a browser: no `node:` or `bun:`
// module and no `Bun.` global is reached from src/view.ts.

import { expect, setDefaultTimeout, test } from "bun:test";
import { join } from "node:path";

// A real bundle.
setDefaultTimeout(60_000);

test("view.ts bundles for the browser without Node or Bun", async () => {
  const out = await Bun.build({
    entrypoints: [join(import.meta.dir, "../src/view.ts")],
    target: "browser",
    // Anything that needs Node or Bun fails the build instead of a shim.
    external: [],
  });
  expect(out.logs.filter((l) => l.level === "error").map((l) => l.message)).toEqual([]);
  expect(out.success).toBe(true);
  const code = await out.outputs[0]?.text();
  expect(code).toBeDefined();
  for (const banned of ["node:", "bun:", "Bun."]) {
    expect([banned, code?.includes(banned)]).toEqual([banned, false]);
  }
});
