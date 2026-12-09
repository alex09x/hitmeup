/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A fix round that changes no code, through `hmu runner` against a real
// server and git remote: the build goes to Review, the review returns the
// Ticket for a fix, and the fix agent writes the marker and a new report. The
// Ticket is back in Review with the same candidate and the new report.

import { expect, setDefaultTimeout, test } from "bun:test";
import { EXIT_OK } from "../src/index.ts";
import { Harness } from "./harness.ts";
import { ok } from "./hosting.ts";
import { agent, pass, results, shop, ticket } from "./runner-support.ts";

setDefaultTimeout(90_000);

type Json = Record<string, unknown>;

test("a fix round with no code change puts the same candidate back in Review", async () => {
  const h = await Harness.start();
  // The first Run builds the page; a Run that finds the page already there is the fix.
  const body = [
    "if [ -f index.html ]; then",
    '  echo unchanged > "$(dirname "$HMU_RUN_REPORT")/unchanged"',
    '  echo "the full report" > "$HMU_RUN_REPORT"',
    "else",
    "  echo '<h1>web</h1>' > index.html",
    '  echo "built" > "$HMU_RUN_REPORT"',
    "fi",
  ].join("\n");
  const origin = await shop(h, agent(h.dir, "agent-fix", body), [["test", "-f", "index.html"]]);
  const [code] = await pass(h);
  expect(code).toBe(EXIT_OK);
  const first = await ticket(h);
  expect(first.state).toBe("review");
  const build = (first.runs as Json[])[0] as Json;
  const refs = results(origin);
  expect(refs.length).toBe(1);

  // The review returned the Ticket: Ready, with the build as its fix source.
  await ok(h, ["-p", "shop", "ticket", "move", "site#1", "ready"]);
  const [code2, out] = await pass(h);
  expect(code2).toBe(EXIT_OK);
  expect(out).toContain("ended with the code unchanged");
  expect(out).toContain("the Ticket is in review");

  const t = await ticket(h);
  expect(t.state).toBe("review");
  const runs = t.runs as Json[];
  expect(runs.length).toBe(2);
  const fix = runs.find((r) => r.id !== build.id) as Json;
  expect(fix.state).toBe("done");
  expect(fix.head_sha).toBe(build.head_sha);
  expect(fix.report).toBe("the full report");
  // No second ref was pushed: the candidate is the same one.
  expect(results(origin)).toEqual(refs);
});
