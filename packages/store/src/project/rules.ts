/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The rules of a project and their revisions: the current text and the knowledge-base
// keys it names, and an append-only history of who saved what and when.
// Saving the same text and keys again adds no revision. The store keeps only
// the keys; it never reads the entries. Who may save is checked by the caller.

import type { Database } from "bun:sqlite";
import type { Rules, RulesRevision } from "@hitmeup/proto";
import { read, write } from "../conn.ts";
import { StoreError } from "../error.ts";
import { immediate } from "../tx.ts";
import { now, type ProjectDb } from "./index.ts";

type Row = { revision: number; text: string; keys: string; author: string; at: number };

function revision(r: Row): RulesRevision {
  return {
    revision: r.revision,
    author: r.author,
    at: new Date(r.at).toISOString(),
    text: r.text,
    keys: JSON.parse(r.keys) as string[],
  };
}

function currentTx(c: Database): RulesRevision | null {
  const r = c
    .query<Row, []>(
      "SELECT revision, text, keys, author, updated_at AS at FROM project_rules WHERE id=1",
    )
    .get();
  return r === null ? null : revision(r);
}

/** The current rules, or null when the project has none. */
export function rulesCurrent(db: ProjectDb): RulesRevision | null {
  return read(db, currentTx);
}

/** Every revision of the rules, newest first (empty when none were saved). */
export function rulesRevisions(db: ProjectDb): RulesRevision[] {
  return read(db, (c) =>
    c
      .query<Row, []>(
        "SELECT revision, text, keys, author, created_at AS at FROM project_rules_revisions ORDER BY revision DESC",
      )
      .all()
      .map(revision),
  );
}

/**
 * Save the rules as `author`. Identical text and keys to the current ones
 * change nothing and return the current revision. With `base` (the revision
 * the editor saw, 0 for none) a save over a newer revision is `stale`.
 */
export function rulesSave(
  db: ProjectDb,
  rules: Rules,
  author: string,
  base: number | null = null,
): RulesRevision {
  const at = now(db);
  const keys = JSON.stringify(rules.keys);
  return write(db, (c) =>
    immediate(c, (tx) => {
      const cur = currentTx(tx);
      if (cur !== null && cur.text === rules.text && JSON.stringify(cur.keys) === keys) return cur;
      const last = cur?.revision ?? 0;
      if (base !== null && base !== last) throw new StoreError({ kind: "stale", rev: last });
      const next = last + 1;
      tx.query(
        "INSERT INTO project_rules_revisions(revision, text, keys, author, created_at) VALUES (?1,?2,?3,?4,?5)",
      ).run(next, rules.text, keys, author, at);
      tx.query(
        `INSERT INTO project_rules(id, revision, text, keys, author, updated_at) VALUES (1,?1,?2,?3,?4,?5)
         ON CONFLICT(id) DO UPDATE SET revision=excluded.revision, text=excluded.text,
           keys=excluded.keys, author=excluded.author, updated_at=excluded.updated_at`,
      ).run(next, rules.text, keys, author, at);
      return {
        revision: next,
        author,
        at: new Date(at).toISOString(),
        text: rules.text,
        keys: rules.keys,
      };
    }),
  );
}
