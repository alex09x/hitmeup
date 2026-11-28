/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Owner-controlled Git identity and immutable attribution for a build
// (hitmeup-store project/work_git_authors.rs).

import type { Database } from "bun:sqlite";
import { type GitAuthor, gitAuthorError, NEEDED } from "@hitmeup/proto";
import { read, write } from "../conn.ts";
import { StoreError } from "../error.ts";
import { immediate } from "../tx.ts";
import type { ProjectDb } from "./index.ts";
import type { Ticket } from "./work.ts";
import { needsConsent } from "./work-delegate.ts";
import { rule } from "./work-sender.ts";
import { profileTx, type Repo, repoTx, repoWaitsTx } from "./work-setup.ts";

/**
 * The author a repository binding keeps: the one asked for (valid; a change
 * of it needs the project's owner), else the one saved; a new binding needs
 * one.
 */
export function setting(
  c: Database,
  by: string,
  old: Repo | null,
  requested: GitAuthor | null,
): GitAuthor | null {
  const saved = old?.author ?? null;
  if (requested === null) {
    if (old === null) throw rule(NEEDED);
    return saved;
  }
  const why = gitAuthorError(requested);
  if (why !== undefined) throw rule(why);
  if (saved === null || saved.name !== requested.name || saved.email !== requested.email)
    owner(c, by);
  return { name: requested.name, email: requested.email };
}

/** `by` is, now, an active person who owns the project. */
export function owner(c: Database, by: string): void {
  const is = c
    .query(
      "SELECT 1 FROM principals WHERE id=?1 AND kind='human' AND role='owner' AND paused_at IS NULL AND removed_at IS NULL",
    )
    .get(by);
  if (is === null) throw new StoreError({ kind: "forbidden" });
}

/** The author pinned for Run `run`. */
export const pinned = (c: Database, run: string) =>
  c.query<GitAuthor, [string]>("SELECT name,email FROM work_git_authors WHERE run_id=?1").get(run);

/** Pin `author` for Run `run`. */
export function pin(c: Database, run: string, author: GitAuthor): void {
  c.query("INSERT INTO work_git_authors(run_id,name,email) VALUES (?1,?2,?3)").run(
    run,
    author.name,
    author.email,
  );
}

/** The author pinned for Run `run`. */
export function workGitAuthor(db: ProjectDb, run: string): GitAuthor | null {
  return read(db, (c) => pinned(c, run));
}

/** Set the author of repository binding `name`, as its owner, if it is still at `url` and `base`. */
export function workSetGitAuthor(
  db: ProjectDb,
  name: string,
  url: string,
  base: string,
  a: GitAuthor,
  by: string,
  now: number,
): Repo {
  return write(db, (c) =>
    immediate(c, (tx) => {
      owner(tx, by);
      const current = repoTx(tx, name);
      if (current === null) throw new StoreError({ kind: "not_found" });
      if (current.url !== url || current.base !== base)
        throw rule("The repository changed. Read its settings again.");
      setting(tx, by, current, a);
      tx.query(
        "UPDATE work_repos SET author_name=?2,author_email=?3,set_by=?4,set_at=?5 WHERE name=?1",
      ).run(name, a.name, a.email, by, now);
      const result = repoTx(tx, name);
      if (result === null) throw new StoreError({ kind: "not_found" });
      // It ends the owner's "Waits for you" of this repository.
      repoWaitsTx(tx, name, now);
      return result;
    }),
  );
}

/** A Ready Ticket whose current profile selects a repository without an author. */
export function workMissingAuthor(db: ProjectDb, t: Ticket): Repo | null {
  if (t.state !== "ready" || t.waits !== null || t.profile === null) return null;
  const profile = t.profile;
  return read(db, (c) => {
    const open = c
      .query(
        "SELECT 1 FROM work_dispatch WHERE ticket_id=?1 AND ticket_rev=?2 AND state='open' AND purpose IN ('build','fix')",
      )
      .get(t.id, t.rev);
    if (needsConsent(c, t) || open === null) return null;
    const p = profileTx(c, profile);
    if (p === null) return null;
    const r = repoTx(c, p.repo);
    return r !== null && r.author === null ? r : null;
  });
}
