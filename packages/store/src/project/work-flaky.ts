/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Flaky tests (no Rust counterpart): a test whose failed CI job passed on the
// one rerun of the same commit. The mark is one row per repository and test
// name. The first mark makes the test's one Request in the same write; a
// repeat (another Ticket, another pass, a Queue that restarted) only counts.

import { read, write } from "../conn.ts";
import { immediate } from "../tx.ts";
import type { ProjectDb } from "./index.ts";
import type { By, Post, Request } from "./work.ts";
import { type NewRequest, newRequestTx } from "./work-requests.ts";

/** What marking one test did. */
export interface FlakyMark {
  test: string;
  /** The test's one Request (made now or before). */
  request_id: string | null;
  /** Whether this mark made the Request. */
  created: boolean;
  /** How many times the test has been seen flaky, this one included. */
  seen: number;
}

/**
 * Mark `test` of repository `repo` flaky on Ticket `ticket`. When no Request
 * is kept for it yet, Request `r` is made with first line `post` in the same
 * write; otherwise they are not used.
 */
export function workMarkFlaky(
  db: ProjectDb,
  repo: string,
  test: string,
  ticket: string | null,
  by: By,
  r: NewRequest,
  post: Post,
): { mark: FlakyMark; request: Request | null } {
  return write(db, (c) =>
    immediate(c, (tx) => {
      const row = tx
        .query<{ request_id: string | null; seen: number }, [string, string]>(
          "SELECT request_id, seen FROM work_flaky_tests WHERE repo=?1 AND test=?2",
        )
        .get(repo, test);
      if (row !== null) {
        tx.query(
          `UPDATE work_flaky_tests SET seen=seen+1, last_ticket=?3, last_at=?4
            WHERE repo=?1 AND test=?2`,
        ).run(repo, test, ticket, by.now);
        const mark = { test, request_id: row.request_id, created: false, seen: row.seen + 1 };
        if (row.request_id !== null) return { mark, request: null };
        // A mark that has no Request (it was never made): make it now.
        const made = newRequestTx(db, tx, r, by, post, `flaky test ${test}`);
        tx.query("UPDATE work_flaky_tests SET request_id=?3 WHERE repo=?1 AND test=?2").run(
          repo,
          test,
          made.id,
        );
        return { mark: { ...mark, request_id: made.id, created: true }, request: made };
      }
      const made = newRequestTx(db, tx, r, by, post, `flaky test ${test}`);
      tx.query(
        `INSERT INTO work_flaky_tests(repo, test, request_id, first_ticket, last_ticket, seen,
                first_at, last_at) VALUES (?1,?2,?3,?4,?4,1,?5,?5)`,
      ).run(repo, test, made.id, ticket, by.now);
      return { mark: { test, request_id: made.id, created: true, seen: 1 }, request: made };
    }),
  );
}

/** The tests marked flaky in repository `repo`, most often seen first. */
export function workFlakyTests(
  db: ProjectDb,
  repo: string,
): { test: string; request_id: string | null; seen: number }[] {
  return read(db, (c) =>
    c
      .query<{ test: string; request_id: string | null; seen: number }, [string]>(
        "SELECT test, request_id, seen FROM work_flaky_tests WHERE repo=?1 ORDER BY seen DESC, test",
      )
      .all(repo),
  );
}
