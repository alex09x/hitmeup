/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Project rules in the store: the migration, the revision history (newest
// first, who and when), no revision for the same text and keys, and a project
// without rules.

import { expect, test } from "bun:test";
import { join } from "node:path";
import { open } from "../src/conn.ts";
import { isKind } from "../src/error.ts";
import { run } from "../src/migrate.ts";
import { createProject, setClock } from "../src/project/index.ts";
import { rulesCurrent, rulesRevisions, rulesSave } from "../src/project/rules.ts";
import { PROJECT } from "../src/schema/index.ts";
import { tempDir } from "./support.ts";

function project(clock = 1_000) {
  const db = createProject(join(tempDir(), "project.db"), "P1");
  let t = clock;
  setClock(db, () => t++);
  return db;
}

test("the migration applies on a database that has the earlier ones", () => {
  const path = join(tempDir(), "old.db");
  const c = open(path);
  run(
    c,
    path,
    PROJECT.filter((m) => m[0] < 91),
  );
  run(c, path, PROJECT);
  const tables = c
    .query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE name LIKE 'project_rules%'")
    .all()
    .map((r) => r.name);
  expect(tables).toContain("project_rules");
  expect(tables).toContain("project_rules_revisions");
});

test("a project without rules has none and nothing is written", () => {
  const db = project();
  expect(rulesCurrent(db)).toBeNull();
  expect(rulesRevisions(db)).toEqual([]);
});

test("saving makes revision 1, a change revision 2; history is newest first", () => {
  const db = project(1_000);
  const one = rulesSave(db, { text: "build with bun", keys: [] }, "alex");
  expect(one.revision).toBe(1);
  const two = rulesSave(db, { text: "build with bun", keys: ["release-runbook"] }, "kim");
  expect(two.revision).toBe(2);
  expect(rulesCurrent(db)).toEqual(two);
  const h = rulesRevisions(db);
  expect(h.map((r) => r.revision)).toEqual([2, 1]);
  expect(h[0]).toMatchObject({
    author: "kim",
    text: "build with bun",
    keys: ["release-runbook"],
    at: new Date(1_001).toISOString(),
  });
  expect(h[1]).toMatchObject({ author: "alex", keys: [], at: new Date(1_000).toISOString() });
});

test("identical text and keys add no revision", () => {
  const db = project();
  const a = rulesSave(db, { text: "t", keys: ["a-b", "c"] }, "alex");
  const b = rulesSave(db, { text: "t", keys: ["a-b", "c"] }, "kim");
  expect(b).toEqual(a);
  expect(rulesRevisions(db)).toHaveLength(1);
  // the same keys in another order are a change
  expect(rulesSave(db, { text: "t", keys: ["c", "a-b"] }, "kim").revision).toBe(2);
});

test("a save over a newer revision is stale; history cannot be edited", () => {
  const db = project();
  rulesSave(db, { text: "one", keys: [] }, "alex", 0);
  rulesSave(db, { text: "two", keys: [] }, "alex", 1);
  try {
    rulesSave(db, { text: "three", keys: [] }, "kim", 1);
    throw new Error("saved");
  } catch (e) {
    expect(isKind(e, "stale")).toBe(true);
  }
  expect(rulesRevisions(db)).toHaveLength(2);
  expect(() =>
    db.writer.query("UPDATE project_rules_revisions SET text='x' WHERE revision=1").run(),
  ).toThrow();
  expect(() => db.writer.query("DELETE FROM project_rules_revisions").run()).toThrow();
});
