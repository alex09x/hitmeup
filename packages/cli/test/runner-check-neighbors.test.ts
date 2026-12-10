/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Neighbor tests of a change: the pure selector, the size limit, and the one
// invocation of a check that names the changed paths.

import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { EXIT_OK } from "../src/index.ts";
import {
  NEIGHBOR_LIMIT,
  neighborTests,
  skippedNote,
  withNeighbors,
} from "../src/runner-check-neighbors.ts";
import { CHANGED_PLACEHOLDER } from "../src/runner-check-scope.ts";
import { Harness } from "./harness.ts";
import { agent, git, manualWork, pass, shopRepo, ticket } from "./runner-support.ts";

setDefaultTimeout(90_000);

type Json = Record<string, unknown>;

const tree = [
  "packages/cli/src/worker-adopt.ts",
  "packages/cli/src/worker.ts",
  "packages/cli/test/worker-adopt.test.ts",
  "packages/cli/test/adopt-more.test.ts",
  "packages/cli/test/other.test.ts",
  "packages/cli/tests/adopt-deep.test.ts",
  "packages/store/test/adopt.test.ts",
  "packages/cli/test/adopt-helper.ts",
  "README.md",
];

describe("the selector", () => {
  test("a changed source file selects the same package's tests that match by name", () => {
    expect(neighborTests(["packages/cli/src/worker-adopt.ts"], tree)).toEqual([
      "packages/cli/test/adopt-more.test.ts",
      "packages/cli/test/worker-adopt.test.ts",
      "packages/cli/tests/adopt-deep.test.ts",
    ]);
  });

  test("tests of other packages, unrelated names and helpers are not selected", () => {
    const got = neighborTests(["packages/cli/src/worker-adopt.ts"], tree);
    expect(got).not.toContain("packages/store/test/adopt.test.ts");
    expect(got).not.toContain("packages/cli/test/other.test.ts");
    expect(got).not.toContain("packages/cli/test/adopt-helper.ts");
  });

  test("changed tests stay, a deleted or non-source path adds nothing, no repeats", () => {
    const changed = [
      "packages/cli/test/adopt-more.test.ts",
      "packages/cli/src/gone.ts",
      "README.md",
      "packages/cli/src/worker-adopt.ts",
      "packages/cli/src/worker-adopt.ts",
    ];
    const { paths, skipped } = withNeighbors(changed, tree);
    expect(paths).toEqual([
      "packages/cli/test/adopt-more.test.ts",
      "packages/cli/src/gone.ts",
      "README.md",
      "packages/cli/src/worker-adopt.ts",
      "packages/cli/test/worker-adopt.test.ts",
      "packages/cli/tests/adopt-deep.test.ts",
    ]);
    expect(new Set(paths).size).toBe(paths.length);
    expect(skipped).toEqual([]);
    // A changed test alone selects nothing more.
    expect(neighborTests(["packages/cli/test/adopt-more.test.ts"], tree)).toEqual([]);
  });

  test("with more than the limit only the first by path are added; the rest are skipped", () => {
    const many = Array.from(
      { length: 23 },
      (_, i) => `packages/cli/test/a${String(i).padStart(2, "0")}-adopt.test.ts`,
    );
    const changed = ["packages/cli/src/worker-adopt.ts"];
    const { paths, skipped } = withNeighbors(changed, [...changed, ...many]);
    expect(paths).toEqual([...changed, ...many.slice(0, NEIGHBOR_LIMIT)]);
    expect(skipped).toEqual(many.slice(NEIGHBOR_LIMIT));
    expect(skippedNote(skipped)).toContain(many[22] as string);
  });
});

/** The agent changes one source file; the 22 tests that match it are in the base. */
const WRITE = "mkdir -p packages/p/src && echo x > packages/p/src/worker-adopt.ts";

/** The shop with the source file and 22 matching tests already on `main`; the work is then started. */
async function seeded(h: Harness, checks: unknown[]): Promise<void> {
  const origin = await shopRepo(h, agent(h.dir, "agent-page", WRITE), checks);
  const clone = join(h.dir, "base");
  git(h.dir, ["clone", "--quiet", "--", origin, clone]);
  mkdirSync(join(clone, "packages/p/test"), { recursive: true });
  mkdirSync(join(clone, "packages/p/src"), { recursive: true });
  writeFileSync(join(clone, "packages/p/src/worker-adopt.ts"), "export {};\n");
  for (let i = 1; i <= 22; i++)
    writeFileSync(join(clone, `packages/p/test/a${String(i).padStart(2, "0")}-adopt.test.ts`), "");
  git(clone, ["add", "--all"]);
  git(clone, ["commit", "--quiet", "-m", "tests"]);
  git(clone, ["push", "--quiet", "origin", "HEAD:main"]);
  await manualWork(h);
}

const factOf = async (h: Harness): Promise<Json> => {
  const run = ((await ticket(h)).runs as Json[])[0] as Json;
  return ((run.facts as Json).checks as Json[])[0] as Json;
};

describe("the check run", () => {
  test("one invocation holds the changed path and 20 neighbors; the others are named as skipped", async () => {
    const h = await Harness.start();
    h.testScope("affected");
    // The run appends a line to a log outside the tree: it must hold one line.
    const log = join(h.dir, "runs.log");
    const probe = [
      "sh",
      "-c",
      `echo run >> ${log}; echo "n=$#"; printf "%s\\n" "$@" | sort | uniq -d | wc -l`,
      "sh",
      CHANGED_PLACEHOLDER,
    ];
    await seeded(h, [probe]);
    const [code, out] = await pass(h);
    expect([code, out]).toEqual([
      EXIT_OK,
      expect.stringContaining("ended; the Ticket is in review"),
    ]);
    const fact = await factOf(h);
    const lines = String(fact.tail).split("\n");
    expect(fact.exit).toBe(0);
    expect(lines[0]).toBe("n=21");
    expect(lines[1]?.trim()).toBe("0");
    expect(readFileSync(log, "utf8")).toBe("run\n");
    expect(lines[2]).toBe(
      "Neighbor tests skipped for size (limit 20): packages/p/test/a21-adopt.test.ts packages/p/test/a22-adopt.test.ts",
    );
  });

  test("a check without the placeholder runs as written", async () => {
    const h = await Harness.start();
    h.testScope("affected");
    await seeded(h, [["sh", "-c", 'echo "plain $#"']]);
    await pass(h);
    const fact = await factOf(h);
    expect([fact.exit, fact.tail, fact.neighbors_skipped]).toEqual([0, "plain 0", undefined]);
  });
});
