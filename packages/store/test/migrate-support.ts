/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// An old project file made by the real migrations: the ones below a version
// are run on a new file, so no test rewinds a current database by hand.

import type { Database } from "bun:sqlite";
import { join } from "node:path";
import { open } from "../src/conn.ts";
import * as migrate from "../src/migrate.ts";
import { PROJECT } from "../src/schema/index.ts";
import { tempDir } from "./support.ts";

/**
 * A new project file migrated by every PROJECT migration below `version`
 * (a `version` past the last one means all of them), with the project id
 * set and the file closed after `seed` (if given) has written its rows.
 * Returns the path. Nothing below the first migration has a `meta` table
 * to hold the project id, so `version` must be at least 2.
 */
export function projectBelow(version: number, seed?: (c: Database) => void): string {
  const last = PROJECT[PROJECT.length - 1]?.[0] ?? 0;
  const at = version > last ? PROJECT.length : PROJECT.findIndex(([v]) => v === version);
  if (at < 1) throw new Error(`no PROJECT migration below v${version}`);
  const path = join(tempDir(), "project.db");
  const c = open(path);
  try {
    migrate.run(c, path, PROJECT.slice(0, at));
    c.run("INSERT INTO meta(key,value) VALUES('project_id','P')");
    seed?.(c);
  } finally {
    c.close();
  }
  return path;
}
