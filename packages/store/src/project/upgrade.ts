/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Known `project.db` layouts that the versioned migrations alone can't tell
// apart (hitmeup-store project/upgrade.rs). Two layouts report
// `schema_version = 1`:
// - the original v1: no `group_members.joined_seq`, no `operations`; the v2
//   migration upgrades it;
// - the interim v1: v1 with `joined_seq` and `operations` already in place.
//   That IS the v2 layout, so it is adopted as v2 unchanged.
// Anything else that claims v1 but has only part of the interim changes is
// refused with a clear error instead of failing later.

import type { Database } from "bun:sqlite";
import { StoreError } from "../error.ts";
import { currentVersion } from "../migrate.ts";
import { transaction } from "../tx.ts";

function hasColumn(c: Database, table: string, column: string): boolean {
  const r = c
    .query<{ n: number }, [string, string]>(
      "SELECT COUNT(*) AS n FROM pragma_table_info(?1) WHERE name=?2",
    )
    .get(table, column);
  return (r?.n ?? 0) > 0;
}

function hasTable(c: Database, table: string): boolean {
  const r = c
    .query<{ e: number }, [string]>(
      "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name=?1) AS e",
    )
    .get(table);
  return Boolean(r?.e);
}

/** Before the migrations run: mark an interim-v1 file as v2. */
export function adoptInterimV1(c: Database): void {
  if (currentVersion(c) !== 1) return;
  const joinedSeq = hasColumn(c, "group_members", "joined_seq");
  const operations = hasTable(c, "operations");
  if (!joinedSeq && !operations) return; // the original v1
  if (joinedSeq && operations) {
    transaction(c, "DEFERRED", (tx) => {
      tx.run("UPDATE meta SET value='2' WHERE key='schema_version'");
    });
    return;
  }
  throw new StoreError({
    kind: "invalid",
    message:
      "project.db reports v1 but has an unknown layout (only part of group_members.joined_seq / " +
      "operations); restore it from a backup or recreate the project",
  });
}
