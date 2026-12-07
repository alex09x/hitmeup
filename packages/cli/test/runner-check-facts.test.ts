/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The fact of each check the Runner ran names its entry in the Run's list
// (`entry`) and its command line masked as that entry's title (`shown`); a
// skipped check has no entry but its shown line. The stored argv is the
// profile's, unmasked: the server compares it with the profile's checks.

import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { activity } from "@hitmeup/proto";
import { EXIT_OK } from "../src/index.ts";
import { ranFact, SKIPPED_TAIL, skippedFact } from "../src/runner-check-fact.ts";
import { Done } from "../src/runner-exec.ts";
import { Harness } from "./harness.ts";
import { agent, pass, shop, ticket } from "./runner-support.ts";

// Process tests run real commands and servers.
setDefaultTimeout(90_000);

type Json = Record<string, unknown>;

/** A check whose argv carries a secret word. */
const secret = (...rest: string[]) => ["env", "API_TOKEN=s3cret", ...rest];
const runOf = (t: Json) => (t.runs as Json[])[0] as Json;

describe("a check's fact", () => {
  test("a check that ran keeps its entry, a masked shown line and its argv as it is", () => {
    const argv = secret("-H", "Authorization:", "hunter2", "true");
    const passed = ranFact(argv, 7, new Done(0, "ok\n", "", undefined, 1.04));
    expect(passed).toEqual({
      argv,
      entry: 7,
      shown: "env API_TOKEN=*** -H Authorization: *** true",
      exit: 0,
      secs: 1,
      tail: "ok",
    });
    // Masked as the entry title is, word after word, not each element alone.
    expect(passed.shown).toBe(activity.title(argv.join(" ")));
    const failed = ranFact(argv, 8, new Done(2, "no\n", "", undefined, 0.3));
    expect([failed.entry, failed.exit, failed.shown, failed.argv]).toEqual([
      8,
      2,
      passed.shown,
      argv,
    ]);
  });

  test("a long command line is shown whole, masked, where the title is cut", () => {
    const argv = secret("x".repeat(300));
    const f = ranFact(argv, 0, new Done(0, "", "", undefined, 0));
    expect(f.shown).toBe(`env API_TOKEN=*** ${"x".repeat(300)}`);
    expect(activity.title(argv.join(" ")).length).toBe(activity.TITLE_MAX);
  });

  test("a skipped check has no entry but its shown line", () => {
    const argv = secret("true");
    const f = skippedFact(argv);
    expect(f).toEqual({
      argv,
      shown: "env API_TOKEN=*** true",
      exit: null,
      secs: 0,
      tail: SKIPPED_TAIL,
      skipped: true,
    });
    expect("entry" in f).toBe(false);
  });
});

/** The entry of the Run's list with number `n`. */
const entryOf = (run: Json, n: unknown) =>
  ((run.activity as Json).entries as Json[]).find((e) => e.n === n);

test("passed, failed and skipped checks name their entries and mask a secret word", async () => {
  const h = await Harness.start();
  // A page with no heading: the first check passes, the second fails.
  const checks = [
    secret("test", "-f", "index.html"),
    secret("grep", "-q", "<h1>", "index.html"),
    secret("true"),
  ];
  await shop(h, agent(h.dir, "agent-plain", "echo page > index.html"), checks);
  const [code, out] = await pass(h);
  expect(code).toBe(EXIT_OK);
  expect(out).toContain("ended; the Ticket is in ready");
  const run = runOf(await ticket(h));
  const facts = (run.facts as Json).checks as Json[];
  // The argv the server compared with the profile: unmasked.
  expect(facts.map((c) => c.argv)).toEqual(checks);
  expect(facts.map((c) => [c.exit, c.skipped ?? false])).toEqual([
    [0, false],
    [1, false],
    [null, true],
  ]);
  for (const [i, c] of facts.entries()) {
    expect(c.shown).toBe(activity.title((checks[i] as string[]).join(" ")));
    expect(String(c.shown)).toContain("API_TOKEN=***");
    expect(String(c.shown)).not.toContain("s3cret");
  }
  // Each check that ran is its entry of the list, by number.
  for (const c of facts.slice(0, 2)) {
    expect(typeof c.entry).toBe("number");
    expect(entryOf(run, c.entry)?.title).toBe(c.shown);
  }
  expect([entryOf(run, facts[0]?.entry)?.state, entryOf(run, facts[1]?.entry)?.state]).toEqual([
    "done",
    "failed",
  ]);
  expect("entry" in (facts[2] ?? {})).toBe(false);
});

test("a green result whose check has a masked word in argv still reaches review", async () => {
  const h = await Harness.start();
  const checks = [secret("test", "-f", "index.html")];
  await shop(h, agent(h.dir, "agent-page", "echo '<h1>web</h1>' > index.html"), checks);
  const [code, out] = await pass(h);
  expect(code).toBe(EXIT_OK);
  expect(out).toContain("ended; the Ticket is in review");
  const [c] = (runOf(await ticket(h)).facts as Json).checks as Json[];
  expect([c?.argv, c?.exit, c?.shown]).toEqual([
    checks[0],
    0,
    "env API_TOKEN=*** test -f index.html",
  ]);
});
