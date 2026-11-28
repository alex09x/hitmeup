/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// An ACP agent's usage through a real Runner (the usage case of
// crates/hmu/tests/cli_runner/activity.rs): its tokens and cost show on the
// Run and in `hmu ticket show`, and a Run whose agent said none shows none.

import { expect, setDefaultTimeout, test } from "bun:test";
import { chmodSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { EXIT_OK } from "../src/index.ts";
import { Harness } from "./harness.ts";
import { ok } from "./hosting.ts";
import { pass, shop, ticket } from "./runner-support.ts";

// Process tests run real commands and servers.
setDefaultTimeout(90_000);

type Json = Record<string, unknown>;

const pageChecks = () => [
  ["test", "-f", "index.html"],
  ["grep", "-q", "<h1>", "index.html"],
];

/** A wrapper that starts the fixture ACP agent with FIXTURE_ACP_USAGE as `usage` says (empty: none). */
function acpWithUsage(h: Harness, usage: string): string {
  const fixture = join(import.meta.dir, "fixtures/fixture-acp.ts");
  const wrapper = join(h.dir, "run-agent.sh");
  const env = usage === "" ? "" : `FIXTURE_ACP_USAGE=${usage} `;
  writeFileSync(wrapper, `#!/bin/sh\nexec env ${env}'${process.execPath}' '${fixture}' "$@"\n`);
  chmodSync(wrapper, 0o755);
  return wrapper;
}

const cases: [string, Json | null, string | null][] = [
  [
    "cost",
    { used: 300, size: 1000, cost: { amount: 0.5, currency: "USD" } },
    "  context: 300 of 1,000 tokens, cost 0.5 USD\n",
  ],
  ["tokens", { used: 300, size: 1000 }, "  context: 300 of 1,000 tokens\n"],
  ["", null, null],
];

for (const [usage, expected, shownLine] of cases) {
  test(`an ACP agent's usage (${usage || "none"}) shows on the Run and in the Ticket view only when it said one`, async () => {
    const h = await Harness.start();
    await shop(h, acpWithUsage(h, usage), pageChecks());
    const file = join(h.configDir(), "runner/shop/builder.json");
    const cfg = JSON.parse(readFileSync(file, "utf8")) as Json;
    cfg.protocol = "acp";
    writeFileSync(file, JSON.stringify(cfg));
    expect((await pass(h))[0]).toBe(EXIT_OK);
    const t = await ticket(h);
    expect(((t.runs as Json[])[0] as Json).usage).toEqual(expected);
    const shown = await ok(h, ["-p", "shop", "ticket", "show", "site#1"]);
    if (shownLine === null) expect(shown).not.toContain("context:");
    else expect(shown).toContain(shownLine);
  });
}
