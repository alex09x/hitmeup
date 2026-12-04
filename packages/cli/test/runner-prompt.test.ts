/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The builder's work text after a result that failed a check: it names the
// check and gives the end of its output, as data.

import { describe, expect, test } from "bun:test";
import { handoffPrompt } from "../src/runner-prompt.ts";

const handoff = (more: Record<string, unknown>) => ({
  ticket: { name: "web#2", title: "The page", text: "make it", criteria: [] },
  request: { code: "web", title: "Site", spec: "the spec" },
  run: { purpose: "build" },
  profile: { checks: [["bun", "run", "check"]] },
  ...more,
});

describe("the work text after a failed check", () => {
  test("it names each failed check, its exit status and the end of its output", () => {
    const p = handoffPrompt(
      "shop/builder",
      handoff({
        last_failed: {
          run: "R1",
          checks: [
            {
              argv: ["bun", "run", "check"],
              exit: 1,
              output: "src/a.ts format\n  × Formatter would have printed the following content:\n",
            },
            { argv: ["sh", "-c", "exit 2"], exit: null, output: "" },
          ],
        },
      }),
      "/r/report.md",
    );
    expect(p).toContain(
      "The last Run of this Ticket made a result that failed a check, and that result was not kept.",
    );
    expect(p).toContain(
      "<<<\n$ bun run check (exit 1)\nsrc/a.ts format\n  × Formatter would have printed the following content:\n\n$ sh -c 'exit 2' (exit null)\n\n>>>",
    );
    // Before the Request and the rules, which stay last.
    expect(p.indexOf("The last Run of this Ticket")).toBeLessThan(p.indexOf("# The Request"));
  });

  test("a first Run, and a hand-off with no failed check, say nothing of it", () => {
    for (const more of [{}, { last_failed: null }, { last_failed: { run: "R1", checks: [] } }]) {
      expect(handoffPrompt("shop/builder", handoff(more), "/r/report.md")).not.toContain(
        "The last Run of this Ticket",
      );
    }
  });
});
