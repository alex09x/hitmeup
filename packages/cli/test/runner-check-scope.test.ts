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
// are left for the full test; in full mode the placeholder argument is removed.

import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { EXIT_OK } from "../src/index.ts";
import {
  CHANGED_PLACEHOLDER,
  dropChanged,
  expandChanged,
  isFullOnly,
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
    expect(dropChanged(["bun", "test", CHANGED_PLACEHOLDER])).toEqual(["bun", "test"]);
    expect(dropChanged(["true"])).toEqual(["true"]);
  });

  test("a left check is skipped for the full test and is not a failure", () => {
    const f = leftFact(["true"]);
    expect([f.skipped, f.left, f.exit, f.tail]).toEqual([true, true, null, LEFT_TAIL]);
  });
});

describe("full test only checks", () => {
  test("only a position listed in full_only is left; absent or empty means none", () => {
    const h = (full_only?: number[]) => ({ profile: { checks: [["a"], ["b"]], full_only } });
    expect([0, 1].map((i) => isFullOnly(h([1]), i))).toEqual([false, true]);
    expect([0, 1].map((i) => isFullOnly(h(), i))).toEqual([false, false]);
    expect([0, 1].map((i) => isFullOnly(h([]), i))).toEqual([false, false]);
    expect(isFullOnly({}, 0)).toBe(false);
  });

  test("the agent text no longer says that unnamed checks are left", () => {
    const note = scopeNote({ test_scope: "affected" });
    expect(note).toContain("HMU_CHECK_SCOPE=affected");
    expect(note).toContain("HMU_CHECK_CHANGED");
    expect(note).not.toContain("only the checks that name");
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
  test("affected: the check with the placeholder gets the touched paths, the plain one runs as written", async () => {
    const h = await Harness.start();
    h.testScope("affected");
    await shop(h, agent(h.dir, "agent-page", "echo '<h1>web</h1>' > index.html"), checks);
    const [code, out] = await pass(h);
    expect(code).toBe(EXIT_OK);
    expect(out).toContain("ended; the Ticket is in review");
    const [ran, plain] = factsOf(await ticket(h));
    // The stored argv is the profile's; the command that ran has the paths.
    expect([ran?.argv, ran?.exit, ran?.tail]).toEqual([checks[0], 0, "seen: index.html"]);
    expect("skipped" in (ran ?? {})).toBe(false);
    expect([plain?.argv, plain?.exit, plain?.skipped, plain?.left]).toEqual([
      checks[1],
      0,
      undefined,
      undefined,
    ]);
  });

  test("affected: a plain check gets HMU_CHECK_SCOPE and a readable HMU_CHECK_CHANGED listing", async () => {
    const h = await Harness.start();
    h.testScope("affected");
    const probe = [["sh", "-c", 'echo "$HMU_CHECK_SCOPE"; cat "$HMU_CHECK_CHANGED"']];
    await shop(h, agent(h.dir, "agent-page", "echo '<h1>web</h1>' > index.html"), probe);
    await pass(h);
    const [plain] = factsOf(await ticket(h));
    expect([plain?.argv, plain?.exit, plain?.left]).toEqual([probe[0], 0, undefined]);
    expect(String(plain?.tail).split("\n")).toEqual(["affected", "index.html"]);
  });

  test("affected: after a failed check, a plain check is skipped like any other", async () => {
    const h = await Harness.start();
    h.testScope("affected");
    const red = [["sh", "-c", "exit 1", CHANGED_PLACEHOLDER], ["true"]];
    await shop(h, agent(h.dir, "agent-page", "echo '<h1>web</h1>' > index.html"), red);
    await pass(h);
    const [bad, plain] = factsOf(await ticket(h));
    expect(bad?.exit).toBe(1);
    expect([plain?.skipped, plain?.left]).toEqual([true, undefined]);
  });

  test("the scope the checks ran in is kept with them", async () => {
    const h = await Harness.start();
    h.testScope("affected");
    await shop(h, agent(h.dir, "agent-page", "echo '<h1>web</h1>' > index.html"), checks);
    await pass(h);
    expect((runOf(await ticket(h)).facts as Json).test_scope).toBe("affected");
  });

  test("full: the placeholder argument is removed and the fact records the command that ran", async () => {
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
    expect(facts[0]?.tail).toBe("seen:");
    expect(facts[0]?.argv).toEqual(checks[0]);
    expect(facts[0]?.shown).toBe("echo seen:");
    expect(facts[1]?.shown).toBe("true");
  });

  test("full: a check gets HMU_CHECK_SCOPE=full", async () => {
    const h = await Harness.start();
    h.testScope("full");
    const probe = [["sh", "-c", 'echo "$HMU_CHECK_SCOPE"']];
    await shop(h, agent(h.dir, "agent-page", "echo '<h1>web</h1>' > index.html"), probe);
    await pass(h);
    expect(factsOf(await ticket(h))[0]?.tail).toBe("full");
  });
});
