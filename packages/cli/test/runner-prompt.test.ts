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
import { checkAsk } from "../src/runner-run-ask.ts";
import { shapePrompt } from "../src/runner-shape.ts";

test("shape planning keeps each Ticket independently green without release rules", () => {
  const p = shapePrompt("data.json", "result.json", '"builder"');
  expect(p).toContain(
    "each Ticket so it can land independently in main and all project tests pass after it lands",
  );
  expect(p).toContain("any regression test that fails before a fix in the same Ticket as that fix");
  expect(p).toContain("Do not make Tickets solely to add a test or perform verification");
  expect(p).toContain("every project, regardless of release or deployment rules");
});

test("shape planning writes stability criteria as repeated one-at-a-time runs", () => {
  const p = shapePrompt("data.json", "result.json", '"builder"');
  expect(p).toContain("'test X passes N times in a row, one at a time'");
  expect(p).toContain("N is at most 10");
  expect(p).toContain("the reviewer asks the Runner for exactly such a run");
  // The earlier rules stay.
  expect(p).toContain("Make at most twelve Tickets");
  expect(p).toContain("Do not include commands, addresses, or profile contents");
  expect(p).toContain("Do not write a criterion that all existing tests of the project pass");
});

const handoff = (more: Record<string, unknown>) => ({
  ticket: { name: "web#2", title: "The page", text: "make it", criteria: [] },
  request: { code: "web", title: "Site", spec: "the spec" },
  run: { purpose: "build" },
  profile: { checks: [["bun", "run", "check"]] },
  ...more,
});

describe("the builder prompt tells it to run the profile's checks first", () => {
  const rule =
    "run on the build node (with the code tools you have) the format commands and the type-check commands among the checks listed above";

  test("a profile with checks gets the instruction after the rules heading, naming no tool", () => {
    const p = handoffPrompt("shop/builder", handoff({}), "/r/report.md");
    expect(p).toContain(rule);
    expect(p.indexOf(rule)).toBeGreaterThan(p.indexOf("# Rules of this run"));
    const sentence = p.slice(p.indexOf(rule), p.indexOf("\n", p.indexOf(rule)));
    expect(sentence).not.toMatch(/biome|tsc/i);
  });

  test("a profile without checks keeps NO_CHECKS and gets no such instruction", () => {
    const p = handoffPrompt("shop/builder", handoff({ profile: { checks: [] } }), "/r/report.md");
    expect(p).toContain("No Runner check follows when you stop");
    expect(p).not.toContain("the format commands and the type-check commands");
  });
});

describe("the builder prompt on the ts profile", () => {
  const ts = handoff({ profile: { name: "ts", checks: [["bun", "run", "check"]] } });

  test("it tells the builder to install once and run only affected tests", () => {
    const p = handoffPrompt("shop/builder", ts, "/r/report.md");
    expect(p).toContain("`bun install --frozen-lockfile` once per copy of the repository");
    expect(p).toContain("run only the tests of the packages and files you changed");
    expect(p).toContain("Do not run the whole suite or a bare `bun test`");
  });

  test("it asks the report for a list of changed test files, or none", () => {
    const p = handoffPrompt("shop/builder", ts, "/r/report.md");
    expect(p).toContain("section `Test files`");
    expect(p).toContain("every test file you added or changed");
    expect(p).toContain("or `none`");
  });

  test("another profile gets the prompt it had before", () => {
    for (const profile of [{ checks: [["bun", "run", "check"]] }, { name: "rust", checks: [] }]) {
      const p = handoffPrompt("shop/builder", handoff({ profile }), "/r/report.md");
      expect(p).not.toContain("bun install");
      expect(p).not.toContain("Test files");
      expect(p).toContain("must know (a few plain lines) into the file /r/report.md\n");
    }
  });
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

  test("with the earlier result in the folder, it says so and does not say it was not kept", () => {
    const p = handoffPrompt(
      "shop/builder",
      handoff({
        previous: { ref: "refs/heads/hmu/web-1/r1", head_sha: "a".repeat(40), run: "R1" },
        last_failed: {
          run: "R1",
          checks: [{ argv: ["bun", "run", "check"], exit: 1, output: "type error in a.ts END" }],
        },
      }),
      "/r/report.md",
    );
    expect(p).toContain("That result is in this folder");
    expect(p).toContain("fix what the listed checks refused");
    expect(p).not.toContain("was not kept");
    expect(p).toContain("$ bun run check (exit 1)\ntype error in a.ts END");
  });

  test("a Request asked by another project tells its origin and every message in order", () => {
    const thread = [
      { position: 1, author: "bob", author_project: "shop-b", text: "which API?" },
      { position: 2, author: "alex", author_project: "shop-a", text: "the v1 one" },
    ];
    const ask = {
      direction: "in",
      origin: { project: "shop-a", ticket: "site#1", title: "The page", asked_by: "Alex" },
      thread,
    };
    const p = handoffPrompt("shop/builder", handoff({ ask }), "/r/report.md");
    expect(p).toContain("Project: shop-a\nIts Ticket: site#1: The page\nAsked by: Alex");
    expect(p.indexOf("1. bob (shop-b): which API?")).toBeLessThan(
      p.indexOf("2. alex (shop-a): the v1 one"),
    );
    expect(p.indexOf("# Rules of this run")).toBeGreaterThan(p.indexOf("the v1 one"));
    const done = { direction: "out", outcome: "done", commits: [{ title: "Add x", sha: "1f2e" }] };
    const q = handoffPrompt("shop/builder", handoff({ ask: { ...done, thread } }), "/r/report.md");
    expect(q).toContain("the ask ended (done)");
    expect(q).toContain("- Add x (1f2e)");
    expect(q).toContain("2. alex (shop-a): the v1 one");
    const gone = { direction: "out", outcome: "cancelled", note: "no time", thread: [] };
    expect(handoffPrompt("shop/builder", handoff({ ask: gone }), "/r/report.md")).toContain(
      "Last note: no time",
    );
    expect(handoffPrompt("shop/builder", handoff({}), "/r/report.md")).not.toContain("# This ");
    // Both at once: the incoming ask and the ended outgoing one.
    const both = handoffPrompt(
      "shop/builder",
      handoff({ ask, ask_out: { ...done, thread: [thread[1]] } }),
      "/r/report.md",
    );
    expect(both).toContain("# This Request was asked for by another project");
    expect(both).toContain("# This Ticket asked another project, and the ask ended (done)");
    expect(both).toContain("- Add x (1f2e)");
  });

  test("the hand-off lists the linked projects, and has no ask section without them", () => {
    const p = handoffPrompt(
      "shop/builder",
      handoff({ linked_projects: ["ops", "site-b"] }),
      "/r/report.md",
    );
    expect(p).toContain("can take an ask: ops, site-b.");
    expect(p).toContain("/r/ask.json");
    expect(p.indexOf("can take an ask")).toBeLessThan(p.indexOf("# Rules of this run"));
    for (const more of [{}, { linked_projects: [] }]) {
      expect(handoffPrompt("shop/builder", handoff(more), "/r/report.md")).not.toContain(
        "can take an ask",
      );
    }
  });

  test("an ask result is checked: project, title, and a linked project", () => {
    const ok = checkAsk({ project: "ops", title: " T ", text: "x" }, ["ops"]);
    expect(ok).toEqual({ project: "ops", title: "T", text: "x", previous: null });
    const ref = "01ARZ3NDEKTSV4RRFFQ69G5FAV";
    expect(checkAsk({ project: "ops", title: "T", previous: ref }, ["ops"]).previous).toBe(ref);
    expect(() => checkAsk({ project: "ops", title: "T", previous: "no" }, ["ops"])).toThrow(
      "not valid",
    );
    expect(checkAsk({ project: "ops", title: "T" }, ["ops"]).text).toBe("");
    expect(() => checkAsk({ title: "T" }, ["ops"])).toThrow("names no project");
    expect(() => checkAsk({ project: "ops" }, ["ops"])).toThrow("no title");
    expect(() => checkAsk({ project: "x", title: "T" }, ["ops"])).toThrow("not a linked project");
    expect(() => checkAsk({ project: "x", title: "T" }, [])).toThrow("this project has none");
    expect(() => checkAsk([], ["ops"])).toThrow("JSON object");
  });

  test("a first Run, and a hand-off with no failed check, say nothing of it", () => {
    for (const more of [{}, { last_failed: null }, { last_failed: { run: "R1", checks: [] } }]) {
      expect(handoffPrompt("shop/builder", handoff(more), "/r/report.md")).not.toContain(
        "The last Run of this Ticket",
      );
    }
  });
});
