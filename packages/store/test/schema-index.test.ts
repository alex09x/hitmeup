/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Guards schema/index.ts: for each database the exported list matches the
// vNNN.sql files on disk, with no gap and no duplicate, so an index that was
// rewritten wrongly (by hand or by the Queue) fails the checks.

import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { BLOBS, PROJECT, SERVER } from "../src/schema/index.ts";

const root = join(import.meta.dir, "..", "src", "schema");

/** What is wrong between the listed numbers and the numbers on disk. */
export function indexProblems(listed: readonly number[], onDisk: readonly number[]): string[] {
  const problems: string[] = [];
  const seen = new Set<number>();
  for (const n of listed) {
    if (seen.has(n)) problems.push(`duplicate ${n}`);
    seen.add(n);
  }
  for (const n of onDisk) if (!seen.has(n)) problems.push(`missing ${n}`);
  const disk = new Set(onDisk);
  for (const n of listed) if (!disk.has(n)) problems.push(`no file for ${n}`);
  const sorted = [...new Set(listed)].sort((a, b) => a - b);
  sorted.forEach((n, i) => {
    if (n !== i + 1) problems.push(`gap before ${n}`);
  });
  if (listed.some((n, i) => i > 0 && n < (listed[i - 1] as number))) problems.push("not in order");
  return [...new Set(problems)];
}

const lists = { server: SERVER, project: PROJECT, blobs: BLOBS } as const;

for (const [db, list] of Object.entries(lists)) {
  test(`schema index lists exactly the ${db} migration files`, () => {
    const onDisk = readdirSync(join(root, db))
      .map((f) => /^v(\d{3})\.sql$/.exec(f))
      .filter((m): m is RegExpExecArray => m !== null)
      .map((m) => Number(m[1]));
    expect(
      indexProblems(
        list.map(([n]) => n),
        onDisk,
      ),
    ).toEqual([]);
    for (const [n, text] of list) {
      const file = join(root, db, `v${String(n).padStart(3, "0")}.sql`);
      expect(text === readFileSync(file, "utf8")).toBe(true);
    }
  });
}

test("the guard names a missing entry, a duplicate and a gap", () => {
  expect(indexProblems([1, 2, 3], [1, 2, 3])).toEqual([]);
  expect(indexProblems([1, 2], [1, 2, 3])).toEqual(["missing 3"]);
  expect(indexProblems([1, 2, 2, 3], [1, 2, 3])).toEqual(["duplicate 2"]);
  expect(indexProblems([1, 3], [1, 2, 3])).toContain("gap before 3");
  expect(indexProblems([1, 3], [1, 3])).toEqual(["gap before 3"]);
  expect(indexProblems([1, 2, 4], [1, 2])).toContain("no file for 4");
});
