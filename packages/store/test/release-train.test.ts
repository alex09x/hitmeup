/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The release train data model (migration v136, no Rust counterpart): the two
// settings, the migration that keeps the groups that exist, the groups that wait
// for a train, the due time and its reason, and the urgent flag.

import type { Database } from "bun:sqlite";
import { Database as Sqlite } from "bun:sqlite";
import { expect, test } from "bun:test";
import { settings } from "@hitmeup/proto";
import { write } from "../src/conn.ts";
import { closeProject, openProject } from "../src/project/index.ts";
import { requestGroup } from "../src/project/request-groups.ts";
import {
  groupsWaitingForTrain,
  lastReleaseAt,
  setGroupUrgent,
  trainDue,
} from "../src/project/request-groups-train.ts";
import { setProjectSetting } from "../src/project/settings.ts";
import { PROJECT } from "../src/schema/index.ts";
import { newBoard } from "./board-support.ts";
import { projectBelow } from "./migrate-support.ts";

const HOUR = 3_600_000;

let n = 0;
/** One request_groups row of the columns every schema has. */
function put(c: Database, state: string, extra: Record<string, number | string | null> = {}) {
  n += 1;
  const row = {
    id: `G${n}`,
    seq: n,
    code: `g${n}`,
    state,
    reason: "Together.",
    decision_id: "D",
    created_at: 1,
    created_by: "A",
    updated_at: 1,
    ...extra,
  };
  const keys = Object.keys(row);
  c.query(
    `INSERT INTO request_groups(${keys.join(",")}) VALUES (${keys.map((_, i) => `?${i + 1}`).join(",")})`,
  ).run(...(Object.values(row) as (number | string | null)[]));
  return row.code;
}

/** A current project with the owner OWN. */
function board() {
  const b = newBoard();
  write(b.db, (c) =>
    c.run(
      "INSERT INTO principals(id, name, kind, account_id, role, created_at) VALUES ('OWN', 'owner', 'human', 'acc', 'owner', 1)",
    ),
  );
  return b.db;
}

/** A train row that released at `at`. */
const train = (
  c: Database,
  id: string,
  state: string,
  extra: Record<string, number | null> = {},
) => {
  const row = {
    id,
    seq: n++,
    state,
    reason: "hours",
    due_at: 1,
    created_at: 1,
    updated_at: 1,
    ...extra,
  };
  const keys = Object.keys(row);
  c.query(
    `INSERT INTO release_trains(${keys.join(",")}) VALUES (${keys.map((_, i) => `?${i + 1}`).join(",")})`,
  ).run(...(Object.values(row) as (number | string | null)[]));
};

test("c1: release_train_hours and release_train_groups default to 6 and 4 and are refused below 1", () => {
  const d = settings.defaults();
  expect([d.release_train_hours, d.release_train_groups]).toEqual([6, 4]);
  expect(settings.KEYS).toContain("release_train_hours");
  expect(settings.KEYS).toContain("release_train_groups");
  for (const key of ["release_train_hours", "release_train_groups"] as const) {
    for (const v of [1, 2, 48]) expect(settings.check(key, v).ok).toBe(true);
    for (const v of [0, -1, 1.5, "3", null]) expect(settings.check(key, v).ok).toBe(false);
  }
  const db = board();
  setProjectSetting(db, "release_train_hours", 2, "OWN");
  expect(() => setProjectSetting(db, "release_train_groups", 0, "OWN")).toThrow();
});

/** A file at the schema before the train with groups in every old state; returns it migrated and open. */
function migrated() {
  const before: Record<string, unknown>[] = [];
  const path = projectBelow(136, (c) => {
    put(c, "approved");
    put(c, "working");
    put(c, "done", { merged_at: 5 });
    put(c, "done", { merged_at: 6, released_at: 9 });
    put(c, "releasing", { merged_at: 7, release_started_at: 8, release_attempts: 1 });
    put(c, "waiting_for_person", { merged_at: 7, release_failed_at: 9 });
    before.push(
      ...c.query<Record<string, unknown>, []>("SELECT * FROM request_groups ORDER BY seq").all(),
    );
  });
  return { db: openProject(path), path, before };
}

test("c2: the migration applies to a database of the previous schema and keeps every group row", () => {
  const { db, path, before } = migrated();
  expect(PROJECT.some(([v]) => v === 136)).toBe(true);
  closeProject(db);
  const raw = new Sqlite(path);
  const v = raw.query("SELECT value FROM meta WHERE key='schema_version'").get() as {
    value: string;
  };
  expect(Number(v.value)).toBe(PROJECT[PROJECT.length - 1]?.[0] ?? 0);
  const after = raw.query("SELECT * FROM request_groups ORDER BY seq").all() as Record<
    string,
    unknown
  >[];
  expect(after).toHaveLength(before.length);
  for (const [i, old] of before.entries()) {
    expect(after[i]).toMatchObject(old);
    expect(after[i]).toMatchObject({ urgent: 0, for_train: 0, train_id: null });
  }
  expect(raw.query("SELECT count(*) AS n FROM release_trains").get()).toEqual({ n: 0 });
});

test("c4: groups that were done or releasing before the migration never wait for a train", () => {
  const { db } = migrated();
  expect(groupsWaitingForTrain(db)).toEqual([]);
  expect(trainDue(db, 100 * HOUR)).toBeNull();
  // A group that ends merged afterwards (for_train 1) is the only one that waits.
  write(db, (c) => put(c, "done", { merged_at: 20, for_train: 1 }));
  expect(groupsWaitingForTrain(db).map((g) => g.state)).toEqual(["done"]);
  expect(groupsWaitingForTrain(db)).toHaveLength(1);
  // A merged group already taken by a train does not wait either.
  write(db, (c) => {
    train(c, "T1", "releasing");
    put(c, "done", { merged_at: 21, for_train: 1, train_id: "T1" });
  });
  expect(groupsWaitingForTrain(db)).toHaveLength(1);
});

test("c3: no group waiting: no due time", () => {
  const db = board();
  expect(trainDue(db, 10 * HOUR)).toBeNull();
  // Open groups and old releases do not wait.
  write(db, (c) => {
    put(c, "working", { urgent: 1 });
    put(c, "done", { merged_at: 1 });
  });
  expect(trainDue(db, 10 * HOUR)).toBeNull();
});

test("c3: the hours rule gives the last release plus N hours (trains and old group releases count)", () => {
  const db = board();
  write(db, (c) => put(c, "done", { merged_at: 2 * HOUR, for_train: 1 }));
  // No release yet: the hours count from the first waiting group's merge.
  expect(lastReleaseAt(db)).toBeNull();
  expect(trainDue(db, 3 * HOUR)).toEqual({ at: 8 * HOUR, reason: "hours" });
  // An old release of a group counts.
  write(db, (c) => put(c, "done", { merged_at: 1, released_at: 4 * HOUR }));
  expect(lastReleaseAt(db)).toBe(4 * HOUR);
  expect(trainDue(db, 5 * HOUR)).toEqual({ at: 10 * HOUR, reason: "hours" });
  // A later train release counts; one that did not release does not.
  write(db, (c) => {
    train(c, "T1", "done", { released_at: 6 * HOUR });
    train(c, "T2", "waiting_for_person", { failed_at: 9 * HOUR });
  });
  expect(lastReleaseAt(db)).toBe(6 * HOUR);
  expect(trainDue(db, 7 * HOUR)).toEqual({ at: 12 * HOUR, reason: "hours" });
  // The hours are a setting; past due stays the time it fell due.
  setProjectSetting(db, "release_train_hours", 1, "OWN");
  expect(trainDue(db, 20 * HOUR)).toEqual({ at: 7 * HOUR, reason: "hours" });
});

test("c3: M waiting groups make the train due now", () => {
  const db = board();
  write(db, (c) => {
    train(c, "T1", "done", { released_at: 10 * HOUR });
    for (const k of [1, 2, 3]) put(c, "done", { merged_at: 10 * HOUR + k, for_train: 1 });
  });
  expect(trainDue(db, 11 * HOUR)).toEqual({ at: 16 * HOUR, reason: "hours" });
  write(db, (c) => put(c, "done", { merged_at: 10 * HOUR + 4, for_train: 1 }));
  expect(trainDue(db, 11 * HOUR)).toEqual({ at: 11 * HOUR, reason: "groups" });
  // The count is a setting.
  setProjectSetting(db, "release_train_groups", 5, "OWN");
  expect(trainDue(db, 11 * HOUR)?.reason).toBe("hours");
  setProjectSetting(db, "release_train_groups", 2, "OWN");
  expect(trainDue(db, 11 * HOUR)).toEqual({ at: 11 * HOUR, reason: "groups" });
});

test("c3: both rules due (hours passed, M groups wait): now, by the groups rule", () => {
  const db = board();
  write(db, (c) => {
    train(c, "T1", "done", { released_at: 10 * HOUR });
    for (const k of [1, 2, 3, 4]) put(c, "done", { merged_at: 10 * HOUR + k, for_train: 1 });
  });
  // The last release plus 6 hours is 16h; at 20h the hours deadline is past and 4 groups wait.
  expect(trainDue(db, 20 * HOUR)).toEqual({ at: 20 * HOUR, reason: "groups" });
  // With fewer groups than the setting, the hours deadline stays the time it fell due.
  setProjectSetting(db, "release_train_groups", 5, "OWN");
  expect(trainDue(db, 20 * HOUR)).toEqual({ at: 16 * HOUR, reason: "hours" });
});

test("c3: an urgent waiting group makes the train due now", () => {
  const db = board();
  write(db, (c) => {
    train(c, "T1", "done", { released_at: 10 * HOUR });
    put(c, "done", { merged_at: 10 * HOUR + 1, for_train: 1 });
    put(c, "done", { merged_at: 10 * HOUR + 2, for_train: 1, urgent: 1 });
  });
  expect(trainDue(db, 11 * HOUR)).toEqual({ at: 11 * HOUR, reason: "urgent" });
  // An urgent group that is not merged yet does not make it due.
  write(db, (c) => c.run("UPDATE request_groups SET urgent=0"));
  write(db, (c) => put(c, "group_review", { urgent: 1 }));
  expect(trainDue(db, 11 * HOUR)?.reason).toBe("hours");
});

test("c5: the urgent flag is set and cleared on an open group and on a merged group that waits", () => {
  const db = board();
  const [open, waiting] = write(db, (c) => [
    put(c, "approved"),
    put(c, "done", { merged_at: 5, for_train: 1 }),
  ]);
  for (const code of [open, waiting] as string[]) {
    expect(requestGroup(db, code)?.urgent).toBe(false);
    const rev = requestGroup(db, code)?.rev as number;
    const on = setGroupUrgent(db, code, true, null, "OWN");
    expect(on.urgent).toBe(true);
    expect(on.rev).toBe(rev + 1);
    // The same mark again changes nothing.
    expect(setGroupUrgent(db, code, true, rev + 1, "OWN").rev).toBe(rev + 1);
    expect(setGroupUrgent(db, code, false, null, "OWN").urgent).toBe(false);
    expect(requestGroup(db, code)?.urgent).toBe(false);
  }
  // The flag of a merged group reaches the due time.
  setGroupUrgent(db, waiting as string, true, null, "OWN");
  expect(trainDue(db, 1)?.reason).toBe("urgent");
  // A stale revision and a person who does not administer the project are refused.
  expect(() => setGroupUrgent(db, open as string, true, 1, "OWN")).toThrow();
  expect(() => setGroupUrgent(db, open as string, true, null, "NOBODY")).toThrow();
  expect(() => setGroupUrgent(db, "g999", true, null, "OWN")).toThrow(/no group/);
});

test("c5: the urgent flag is refused on a group already released or taken by a train", () => {
  const db = board();
  const codes = write(db, (c) => {
    train(c, "T1", "releasing");
    return {
      oldDone: put(c, "done", { merged_at: 5 }),
      oldReleased: put(c, "done", { merged_at: 5, released_at: 9 }),
      releasing: put(c, "releasing", { merged_at: 5, release_started_at: 6 }),
      failed: put(c, "waiting_for_person", { merged_at: 5, release_failed_at: 9 }),
      inTrain: put(c, "done", { merged_at: 5, for_train: 1, train_id: "T1" }),
    };
  });
  for (const code of Object.values(codes)) {
    for (const on of [true, false]) {
      expect(() => setGroupUrgent(db, code, on, null, "OWN")).toThrow(/released|release train/);
    }
    expect(requestGroup(db, code)?.urgent).toBe(false);
  }
  // A group that waits for a person while it is still in work may be marked.
  const waiting = write(db, (c) => put(c, "waiting_for_person"));
  expect(setGroupUrgent(db, waiting, true, null, "OWN").urgent).toBe(true);
});
