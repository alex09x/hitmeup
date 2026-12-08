/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The GitHub side of a repository binding: the link to the repository on
// GitHub, the working folder on the owner's machine and the landing mode of
// the project (no Rust counterpart). A binding that was never given a link
// reads as before: no link, no folder, direct push. `Repo` and the writes of
// work-setup.ts stay as they were; this module reads and changes the three
// columns of v092 only.

import type { Database } from "bun:sqlite";
import {
  DEFAULT_LANDING,
  folderError,
  GITHUB_LINK_ERROR,
  LANDING_ERROR,
  LandingMode,
  parseGitHubRepo,
  type RepoLink,
} from "@hitmeup/proto";
import { read, write } from "../conn.ts";
import { StoreError } from "../error.ts";
import { immediate } from "../tx.ts";
import type { ProjectDb } from "./index.ts";
import { adminTx } from "./work-setup.ts";

/** What a binding holds of its GitHub link. */
export interface RepoLinkState {
  /** The canonical `https://github.com/<owner>/<name>`, or null. */
  github: string | null;
  /** The working folder on the machine, or null. */
  folder: string | null;
  /** How an accepted Ticket lands, unless the Ticket's own choice says otherwise. */
  landing: LandingMode;
}

/**
 * A change of the link: a field left out (undefined) stays; `null` clears the
 * link or the folder and puts the landing mode back to direct push.
 */
export type RepoLinkChange = RepoLink;

const rule = (message: string) => new StoreError({ kind: "work_rule", message });

/** The link of binding `name`; null when there is no such binding. */
export function repoLinkTx(c: Database, name: string): RepoLinkState | null {
  return c
    .query<RepoLinkState, [string]>("SELECT github, folder, landing FROM work_repos WHERE name=?1")
    .get(name);
}

/** The link of binding `name`, or null when there is no such binding. */
export function workRepoLink(db: ProjectDb, name: string): RepoLinkState | null {
  return read(db, (c) => repoLinkTx(c, name));
}

/** The link as the change names it, checked; the link in its canonical form. */
function merged(old: RepoLinkState, change: RepoLinkChange): RepoLinkState {
  let github = old.github;
  if (change.github !== undefined) {
    if (change.github === null) github = null;
    else {
      const r = parseGitHubRepo(change.github);
      if (r === undefined) throw rule(GITHUB_LINK_ERROR);
      github = r.link;
    }
  }
  let folder = old.folder;
  if (change.folder !== undefined) {
    if (change.folder !== null) {
      const e = folderError(change.folder);
      if (e !== undefined) throw rule(e);
    }
    folder = change.folder;
  }
  let landing = old.landing;
  if (change.landing !== undefined) {
    if (change.landing === null) landing = DEFAULT_LANDING;
    else {
      if (!LandingMode.safeParse(change.landing).success) throw rule(LANDING_ERROR);
      landing = change.landing;
    }
  }
  return { github, folder, landing };
}

/**
 * Change the link of binding `name` inside the caller's transaction (the
 * caller has checked who may); `not_found` without the binding. A change
 * that leaves the link as it is writes nothing.
 */
export function applyRepoLinkTx(
  c: Database,
  name: string,
  change: RepoLinkChange,
  by: string,
  now: number,
): RepoLinkState {
  const old = repoLinkTx(c, name);
  if (old === null) throw new StoreError({ kind: "not_found" });
  const next = merged(old, change);
  if (next.github === old.github && next.folder === old.folder && next.landing === old.landing) {
    return old;
  }
  c.query(
    "UPDATE work_repos SET github=?2, folder=?3, landing=?4, set_by=?5, set_at=?6 WHERE name=?1",
  ).run(name, next.github, next.folder, next.landing, by, now);
  return next;
}

/**
 * Set the GitHub link, the folder or the landing mode of binding `name`, as
 * `by`, a person who owns or administers the project, asks. `not_found`
 * without the binding; `work_rule` for a link, folder or mode that is not
 * valid. The Queue's entries keep the mode they chose for their Ticket.
 */
export function workSetRepoLink(
  db: ProjectDb,
  name: string,
  change: RepoLinkChange,
  by: string,
  now: number,
): RepoLinkState {
  return write(db, (c) =>
    immediate(c, (tx) => {
      adminTx(tx, by);
      return applyRepoLinkTx(tx, name, change, by, now);
    }),
  );
}
