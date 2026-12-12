/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The batch columns of the Queue (migration v133, no Rust counterpart): open
// rows of the schema before survive it; a single entry is still alone on its
// base in checking, landing or unknown; entries of one batch may share a base
// by distinct positions; leaving a batch clears both columns; the setting
// `queue_batch_max` is 1 to 10 and 4 by default.

import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { settings } from "@hitmeup/proto";
import { closeProject, openProject } from "../src/project/index.ts";
import { entry, leaveBatchTx } from "../src/project/queue.ts";
import { PROJECT } from "../src/schema/index.ts";
import { projectBelow } from "./migrate-support.ts";

const URL = "https://example.test/web.git";

let n = 0;
/** One work_queue row of the columns every schema has. */
function put(c: Database, phase: string, extra: Record<string, number | string | null> = {}) {
  n += 1;
  const row = {
    ticket_id: `T${n}`,
    accepted_rev: 1,
    candidate_id: `R${n}`,
    repo: "web",
    url: URL,
    branch: "main",
    phase,
    ...extra,
  };
  const keys = Object.keys(row);
  c.query(
    `INSERT INTO work_queue(${keys.join(",")}) VALUES (${keys.map((_, i) => `?${i + 1}`).join(",")})`,
  ).run(...(Object.values(row) as (number | string | null)[]));
}

/** A migrated file with open rows written before the migration: returns it open. */
function migrated(): Database {
  const path = projectBelow(133, (c) => {
    c.run("PRAGMA foreign_keys=OFF");
    put(c, "waiting");
    put(c, "checking", { fence: 3, device_id: "D", lease_until: 99, old_sha: "a" });
    put(c, "done", { branch: "dev" });
  });
  closeProject(openProject(path));
  return new Database(path);
}

test("an existing database with open work_queue rows migrates and keeps them", () => {
  const db = migrated();
  const v = db.query("SELECT value FROM meta WHERE key='schema_version'").get() as {
    value: string;
  };
  expect(Number(v.value)).toBe(PROJECT[PROJECT.length - 1]?.[0] ?? 0);
  expect(PROJECT.some(([version]) => version === 133)).toBe(true);
  const rows = db
    .query("SELECT phase, fence, device_id, batch_id, batch_pos FROM work_queue ORDER BY id")
    .all();
  expect(rows).toEqual([
    { phase: "waiting", fence: 0, device_id: null, batch_id: null, batch_pos: null },
    { phase: "checking", fence: 3, device_id: "D", batch_id: null, batch_pos: null },
    { phase: "done", fence: 0, device_id: null, batch_id: null, batch_pos: null },
  ]);
});

test("two single entries in checking on one base are refused as before", () => {
  const db = migrated();
  // The seeded checking entry already holds main; a second one is refused in each phase.
  for (const phase of ["checking", "landing", "unknown"])
    expect(() => put(db, phase)).toThrow(/UNIQUE/);
  // Another base and waiting entries are free.
  expect(() => put(db, "checking", { branch: "other" })).not.toThrow();
  expect(() => put(db, "waiting")).not.toThrow();
  expect(() => put(db, "done")).not.toThrow();
});

test("entries of one batch_id with distinct batch_pos may share a base; a repeated position is refused", () => {
  const db = migrated();
  db.run("DELETE FROM work_queue WHERE phase='checking'");
  put(db, "checking", { batch_id: 10, batch_pos: 0 });
  put(db, "landing", { batch_id: 10, batch_pos: 1 });
  put(db, "unknown", { batch_id: 10, batch_pos: 2 });
  expect(() => put(db, "checking", { batch_id: 10, batch_pos: 1 })).toThrow(/UNIQUE/);
  expect(() => put(db, "waiting", { batch_id: 10, batch_pos: 1 })).toThrow(/UNIQUE/);
  // A position may repeat in another batch.
  expect(() => put(db, "checking", { branch: "other", batch_id: 11, batch_pos: 0 })).not.toThrow();
  // The index does not keep a single entry off a batch's base: the claim does (a later Ticket).
});

test("leaveBatchTx clears both columns of one entry and no other", () => {
  const db = migrated();
  db.run("DELETE FROM work_queue WHERE phase='checking'");
  put(db, "checking", { batch_id: 20, batch_pos: 0 });
  put(db, "checking", { batch_id: 20, batch_pos: 1 });
  const ids = db.query("SELECT id FROM work_queue WHERE batch_id=20 ORDER BY id").all() as {
    id: number;
  }[];
  const [first, second] = ids.map((r) => r.id) as [number, number];
  expect(entry(db, first)).toMatchObject({ batch_id: 20, batch_pos: 0 });
  leaveBatchTx(db, second);
  expect(entry(db, second)).toMatchObject({ batch_id: null, batch_pos: null });
  expect(entry(db, first)).toMatchObject({ batch_id: 20, batch_pos: 0 });
});

test("queue_batch_max is an integer 1 to 10 and 4 by default", () => {
  expect(settings.defaults().queue_batch_max).toBe(4);
  for (const v of [1, 4, 10]) expect(settings.check("queue_batch_max", v).ok).toBe(true);
  for (const v of [0, 11, -1, 2.5, "4", null])
    expect(settings.check("queue_batch_max", v).ok).toBe(false);
  expect(settings.KEYS).toContain("queue_batch_max");
});
