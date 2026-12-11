/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

import { expect, test } from "bun:test";
import { addToIndex, migrationPath, planRenumber } from "../src/queue-renumber.ts";

const S = "packages/store/src/schema";
const INDEX = `${S}/index.ts`;
const mig = (db: string, n: number) => migrationPath(db, n);
const range = (db: string, n: number) => Array.from({ length: n }, (_, i) => mig(db, i + 1));

test("one colliding new migration plus the index: renamed to the next free number", () => {
  const plan = planRenumber({
    conflicted: [mig("project", 3), INDEX],
    added: [mig("project", 3), INDEX],
    baseFiles: [...range("project", 3), ...range("server", 9)],
  });
  expect(plan).toEqual({
    kind: "plan",
    renames: [
      { db: "project", number: 3, toNumber: 4, from: mig("project", 3), to: mig("project", 4) },
    ],
  });
});

test("two candidate migrations against one base migration become N+1 and N+2", () => {
  const plan = planRenumber({
    conflicted: [INDEX, mig("project", 3)],
    added: [mig("project", 3), mig("project", 4)],
    baseFiles: range("project", 3),
  });
  if (plan.kind !== "plan") throw new Error("expected a plan");
  expect(plan.renames.map((r) => [r.number, r.toNumber])).toEqual([
    [3, 4],
    [4, 5],
  ]);
});

test("numbers are per database", () => {
  const plan = planRenumber({
    conflicted: [mig("server", 5), INDEX],
    added: [mig("server", 5), mig("project", 4)],
    baseFiles: [...range("server", 5), ...range("project", 3)],
  });
  if (plan.kind !== "plan") throw new Error("expected a plan");
  expect(plan.renames.map((r) => r.db)).toEqual(["server"]);
  expect(plan.renames[0]?.toNumber).toBe(6);
});

test("any other conflicted file is something else", () => {
  const base = { added: [mig("project", 3)], baseFiles: range("project", 3) };
  for (const conflicted of [
    [mig("project", 3), INDEX, "packages/cli/src/x.ts"],
    [mig("project", 3), INDEX, `${S}/project/notes.sql`],
    [mig("project", 3), INDEX, `${S}/other/v001.sql`],
  ]) {
    expect(planRenumber({ ...base, conflicted }).kind).toBe("other");
  }
});

test("the index alone, or a migration without the index, is something else", () => {
  const base = { added: [mig("project", 3)], baseFiles: range("project", 3) };
  expect(planRenumber({ ...base, conflicted: [INDEX] }).kind).toBe("other");
  expect(planRenumber({ ...base, conflicted: [mig("project", 3)] }).kind).toBe("other");
});

test("a changed existing migration is something else", () => {
  const plan = planRenumber({
    conflicted: [mig("project", 2), INDEX],
    added: [mig("project", 4)],
    baseFiles: range("project", 3),
  });
  expect(plan.kind).toBe("other");
});

test("unknown or empty conflicted paths are something else", () => {
  const base = { added: [mig("project", 3)], baseFiles: range("project", 3) };
  expect(planRenumber({ ...base, conflicted: null }).kind).toBe("other");
  expect(planRenumber({ ...base, conflicted: undefined }).kind).toBe("other");
  expect(planRenumber({ ...base, conflicted: [] }).kind).toBe("other");
});

// What scripts/gen-schema.ts writes for a set of files (databases in its order).
function gen(files: Record<string, number[]>): string {
  const head = `// header\n\nimport type { Migration } from "../migrate.ts";`;
  const pad = (n: number) => String(n).padStart(3, "0");
  const lines: string[] = [head];
  const lists: string[] = [];
  for (const db of ["server", "project", "blobs"]) {
    const vs = [...(files[db] ?? [])].sort((a, b) => a - b);
    for (const v of vs) {
      lines.push(`import ${db}${pad(v)} from "./${db}/v${pad(v)}.sql" with { type: "text" };`);
    }
    lists.push(`\nexport const ${db.toUpperCase()}: readonly Migration[] = [`);
    for (const v of vs) lists.push(`  [${v}, ${db}${pad(v)}],`);
    lists.push("];");
  }
  return `${[...lines, ...lists].join("\n")}\n`;
}

test("the index rewrite equals what gen-schema writes for the resulting files", () => {
  const base = { server: [1, 2, 3], project: [1, 2, 3, 4], blobs: [1, 2] };
  const got = addToIndex(gen(base), [{ db: "project", number: 5 }]);
  expect(got).toBe(gen({ ...base, project: [1, 2, 3, 4, 5] }));
});

test("the index rewrite works for another database and several migrations", () => {
  const base = { server: [1, 2], project: [1, 2, 3], blobs: [1, 2] };
  const got = addToIndex(gen(base), [
    { db: "blobs", number: 4 },
    { db: "blobs", number: 3 },
    { db: "server", number: 3 },
  ]);
  expect(got).toBe(gen({ server: [1, 2, 3], project: [1, 2, 3], blobs: [1, 2, 3, 4] }));
});

test("the rewrite keeps a Biome-formatted index (sorted imports, one-entry list on a line)", () => {
  const text = [
    'import type { Migration } from "../migrate.ts";',
    'import blobs001 from "./blobs/v001.sql" with { type: "text" };',
    'import project001 from "./project/v001.sql" with { type: "text" };',
    'import server001 from "./server/v001.sql" with { type: "text" };',
    "",
    "export const SERVER: readonly Migration[] = [[1, server001]];",
    "",
    "export const PROJECT: readonly Migration[] = [[1, project001]];",
    "",
    "export const BLOBS: readonly Migration[] = [[1, blobs001]];",
    "",
  ].join("\n");
  const got = addToIndex(text, [{ db: "project", number: 2 }]);
  expect(got).toBe(
    text
      .replace(
        "import server001",
        'import project002 from "./project/v002.sql" with { type: "text" };\nimport server001',
      )
      .replace("[[1, project001]];", "[\n  [1, project001],\n  [2, project002],\n];"),
  );
});

test("a duplicate number or a missing database block is refused", () => {
  const text = gen({ server: [1], project: [1], blobs: [1] });
  expect(() => addToIndex(text, [{ db: "project", number: 1 }])).toThrow();
  expect(() => addToIndex("nothing\n", [{ db: "project", number: 2 }])).toThrow();
});
