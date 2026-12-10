/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A rollout from any stored version: a project file made by the migrations
// below each PROJECT version (from an empty file up to the last version
// itself) opens and ends at the last version, with no error.

import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { join } from "node:path";
import * as migrate from "../src/migrate.ts";
import { closeProject, createProject, openProject } from "../src/project/index.ts";
import { PROJECT } from "../src/schema/index.ts";
import { projectBelow } from "./migrate-support.ts";
import { tempDir } from "./support.ts";

const LAST = PROJECT[PROJECT.length - 1]?.[0] ?? 0;

function versionOf(path: string): number {
  const raw = new Database(path);
  try {
    return migrate.currentVersion(raw);
  } finally {
    raw.close();
  }
}

test("the PROJECT versions are in order and end at a known last version", () => {
  expect(LAST).toBeGreaterThan(0);
  expect(PROJECT.map(([v]) => v)).toEqual(PROJECT.map((_, i) => i + 1));
});

test(`an empty file (no migration applied) migrates to v${LAST} through createProject`, () => {
  // Nothing below the first migration has a `meta` table, so there is no
  // project id to open the file with: createProject is how an empty file
  // gets one, and it runs every migration.
  const path = join(tempDir(), "project.db");
  new Database(path, { create: true }).close();
  expect(versionOf(path)).toBe(0);
  closeProject(createProject(path, "P"));
  expect(versionOf(path)).toBe(LAST);
});

for (const [version] of PROJECT.slice(1)) {
  test(`a project file of v${version - 1} migrates to v${LAST} through openProject`, () => {
    const path = projectBelow(version);
    expect(versionOf(path)).toBe(version - 1);
    closeProject(openProject(path));
    expect(versionOf(path)).toBe(LAST);
  });
}

test(`a project file already at v${LAST} reopens at v${LAST} through openProject`, () => {
  const path = projectBelow(LAST + 1);
  expect(versionOf(path)).toBe(LAST);
  closeProject(openProject(path));
  expect(versionOf(path)).toBe(LAST);
});
