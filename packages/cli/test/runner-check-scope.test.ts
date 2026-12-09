/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The Ticket test scope in the Runner: in affected mode a check with the
// changed-paths placeholder runs once with the touched paths and the others
// are left for the full test; in full mode every check runs as written.

import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { EXIT_OK } from "../src/index.ts";
import {
  CHANGED_PLACEHOLDER,
  expandChanged,
  LEFT_TAIL,
  leftFact,
  namesChanged,
  scopeNote,
  testScope,
} from "../src/runner-check-scope.ts";
import { handoffPrompt } from "../src/runner-prompt.ts";
import { reviewPrompt } from "../src/runner-review.ts";
import { Harness } from "./harness.ts";
import { agent, pass, shop, ticket } from "./runner-support.ts";

// Process tests run real commands and servers.
setDefaultTimeout(90_000);

type Json = Record<string, unknown>;

const runOf = (t: Json) => (t.runs as Json[])[0] as Json;
const factsOf = (t: Json) => (runOf(t).facts as Json).checks as Json[];

describe("the placeholder", () => {
  test("each placeholder argument becomes the touched paths, one argument each", () => {
    expect(expandChanged(["lint", CHANGED_PLACEHOLDER, "--quiet"], ["a/x.ts", "b y.ts"])).toEqual([
      "lint",
      "a/x.ts",
      "b y.ts",
      "--quiet",
    ]);
    expect(expandChanged(["true"], ["a"])).toEqual(["true"]);
    // Only a whole argument is the placeholder.
    expect(namesChanged(["x", `--files=${CHANGED_PLACEHOLDER}`])).toBe(false);
    expect(namesChanged(["x", CHANGED_PLACEHOLDER])).toBe(true);
  });

  test("a left check is skipped for the full test and is not a failure", () => {
    const f = leftFact(["true"]);
    expect([f.skipped, f.left, f.exit, f.tail]).toEqual([true, true, null, LEFT_TAIL]);
  });
});

describe("the scope in the hand-off and the prompts", () => {
  test("a hand-off without a scope is full", () => {
    expect([
      testScope({}),
      testScope({ test_scope: "full" }),
      testScope({ test_scope: "affected" }),
    ]).toEqual(["full", "full", "affected"]);
    expect(scopeNote({})).toBe("");
  });

  test("the builder and the reviewer are told which scope ran", () => {
    const base = {
      ticket: { name: "T#1", title: "t", criteria: [] },
      request: { code: "R", title: "r", text: "x" },
      run: { purpose: "build" },
      profile: { checks: [["true"]] },
      candidate: { checks: [{ argv: ["true"], status: "left_for_full_test" }] },
    };
    for (const scope of ["affected", "full"]) {
      const h = { ...base, test_scope: scope };
      expect(handoffPrompt("b", h, "report.md")).toContain(`Check scope: ${scope}.`);
      expect(reviewPrompt(h, "v.json", "abc", [], "")).toContain(`Check scope: ${scope}.`);
    }
    expect(reviewPrompt({ ...base, test_scope: "affected" }, "v.json", "abc", [], "")).toContain(
      "left_for_full_test",
    );
  });
});

/** A change that adds index.html; the first check names the changed paths. */
const checks = [["echo", "seen:", CHANGED_PLACEHOLDER], ["true"]];

describe("the checks of a Run", () => {
  test("affected: the check with the placeholder runs once with the touched paths, the other is left", async () => {
    const h = await Harness.start();
    h.testScope("affected");
    await shop(h, agent(h.dir, "agent-page", "echo '<h1>web</h1>' > index.html"), checks);
    const [code, out] = await pass(h);
    expect(code).toBe(EXIT_OK);
    expect(out).toContain("ended; the Ticket is in review");
    const [ran, left] = factsOf(await ticket(h));
    // The stored argv is the profile's; the command that ran has the paths.
    expect([ran?.argv, ran?.exit, ran?.tail]).toEqual([checks[0], 0, "seen: index.html"]);
    expect("skipped" in (ran ?? {})).toBe(false);
    expect([left?.argv, left?.exit, left?.skipped, left?.left, left?.tail]).toEqual([
      checks[1],
      null,
      true,
      true,
      LEFT_TAIL,
    ]);
  });

  test("affected: after a failed check, a check without the placeholder is still left, not skipped", async () => {
    const h = await Harness.start();
    h.testScope("affected");
    const red = [
      ["sh", "-c", "exit 1", CHANGED_PLACEHOLDER],
      ["true"],
      ["echo", CHANGED_PLACEHOLDER],
    ];
    await shop(h, agent(h.dir, "agent-page", "echo '<h1>web</h1>' > index.html"), red);
    await pass(h);
    const [bad, plain, after] = factsOf(await ticket(h));
    expect(bad?.exit).toBe(1);
    expect([plain?.left, plain?.tail]).toEqual([true, LEFT_TAIL]);
    // A check that names the paths is skipped after the failure, as before.
    expect([after?.skipped, after?.left]).toEqual([true, undefined]);
  });

  test("the scope the checks ran in is kept with them", async () => {
    const h = await Harness.start();
    h.testScope("affected");
    await shop(h, agent(h.dir, "agent-page", "echo '<h1>web</h1>' > index.html"), checks);
    await pass(h);
    expect((runOf(await ticket(h)).facts as Json).test_scope).toBe("affected");
  });

  test("full: every check runs as written, the placeholder untouched", async () => {
    const h = await Harness.start();
    h.testScope("full");
    await shop(h, agent(h.dir, "agent-page", "echo '<h1>web</h1>' > index.html"), checks);
    const [code, out] = await pass(h);
    expect(code).toBe(EXIT_OK);
    expect(out).toContain("ended; the Ticket is in review");
    const facts = factsOf(await ticket(h));
    expect(facts.map((c) => [c.exit, c.skipped ?? false, c.left ?? false])).toEqual([
      [0, false, false],
      [0, false, false],
    ]);
    expect(facts[0]?.tail).toBe(`seen: ${CHANGED_PLACEHOLDER}`);
  });
});
