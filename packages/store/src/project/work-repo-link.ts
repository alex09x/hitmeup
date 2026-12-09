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
// GitHub, the working folder on the owner's machine, the landing mode of the
// project, and the settings of its issues (no Rust counterpart). A binding
// that was never given a link reads as before: no link, no folder, direct
// push, issues off. `Repo` and the writes of work-setup.ts stay as they were;
// this module reads and changes the columns of v092 and v096 only.

import type { Database } from "bun:sqlite";
import {
  DEFAULT_LANDING,
  folderError,
  GITHUB_LINK_ERROR,
  GITHUB_LOGIN_ERROR,
  LANDING_ERROR,
  LandingMode,
  MAX_TRUSTED_AUTHORS,
  parseGitHubLogin,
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
  /** The issues of the repository become Requests. */
  issues_intake: boolean;
  /**
   * The GitHub logins (lower case) whose issues need no approval: the list a
   * person gave, or, while none was given, the owner of the linked repository.
   */
  trusted_authors: string[];
  /** A Request of a trusted author runs with no person (Request flag `auto`). */
  issues_auto: boolean;
}

/**
 * A change of the link: a field left out (undefined) stays; `null` clears the
 * link or the folder and puts the landing mode back to direct push, switches
 * issue intake off, and takes the trusted authors back to the default.
 */
export type RepoLinkChange = RepoLink;

/** The columns as stored: `trusted` is the JSON list, or null for the default. */
interface Row {
  github: string | null;
  folder: string | null;
  landing: LandingMode;
  issues_intake: number;
  trusted_authors: string | null;
  issues_auto: number;
}

/** What the change writes: the list is kept as given, null for the default. */
interface Next {
  github: string | null;
  folder: string | null;
  landing: LandingMode;
  intake: boolean;
  trusted: string[] | null;
  auto: boolean;
}

const rule = (message: string) => new StoreError({ kind: "work_rule", message });

const COLUMNS = "github, folder, landing, issues_intake, trusted_authors, issues_auto";

/** The login of the owner in a canonical GitHub link; the default trusted author. */
function ownerOf(github: string | null): string[] {
  const owner = github === null ? undefined : parseGitHubRepo(github)?.owner;
  return owner === undefined ? [] : [owner];
}

function listOf(json: string | null): string[] | null {
  if (json === null) return null;
  try {
    const v: unknown = JSON.parse(json);
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
}

function nextOf(r: Row): Next {
  return {
    github: r.github,
    folder: r.folder,
    landing: r.landing,
    intake: r.issues_intake !== 0,
    trusted: listOf(r.trusted_authors),
    auto: r.issues_auto !== 0,
  };
}

function stateOf(n: Next): RepoLinkState {
  return {
    github: n.github,
    folder: n.folder,
    landing: n.landing,
    issues_intake: n.intake,
    trusted_authors: n.trusted ?? ownerOf(n.github),
    issues_auto: n.auto,
  };
}

const rowOf = (c: Database, name: string): Row | null =>
  c.query<Row, [string]>(`SELECT ${COLUMNS} FROM work_repos WHERE name=?1`).get(name);

/** The link of binding `name`; null when there is no such binding. */
export function repoLinkTx(c: Database, name: string): RepoLinkState | null {
  const r = rowOf(c, name);
  return r === null ? null : stateOf(nextOf(r));
}

/** The link of binding `name`, or null when there is no such binding. */
export function workRepoLink(db: ProjectDb, name: string): RepoLinkState | null {
  return read(db, (c) => repoLinkTx(c, name));
}

/** The logins as the list stores them: checked, lower case, each once, in the order given. */
function logins(list: readonly string[]): string[] {
  if (list.length > MAX_TRUSTED_AUTHORS) throw rule(GITHUB_LOGIN_ERROR);
  const out: string[] = [];
  for (const s of list) {
    const login = parseGitHubLogin(s);
    if (login === undefined) throw rule(GITHUB_LOGIN_ERROR);
    if (!out.includes(login)) out.push(login);
  }
  return out;
}

/** The link as the change names it, checked; the link in its canonical form. */
function merged(old: Next, change: RepoLinkChange): Next {
  const n = { ...old };
  if (change.github !== undefined) {
    if (change.github === null) n.github = null;
    else {
      const r = parseGitHubRepo(change.github);
      if (r === undefined) throw rule(GITHUB_LINK_ERROR);
      n.github = r.link;
    }
  }
  if (change.folder !== undefined) {
    if (change.folder !== null) {
      const e = folderError(change.folder);
      if (e !== undefined) throw rule(e);
    }
    n.folder = change.folder;
  }
  if (change.landing !== undefined) {
    if (change.landing === null) n.landing = DEFAULT_LANDING;
    else {
      if (!LandingMode.safeParse(change.landing).success) throw rule(LANDING_ERROR);
      n.landing = change.landing;
    }
  }
  if (change.issues_intake !== undefined) n.intake = change.issues_intake === true;
  if (change.issues_auto !== undefined) n.auto = change.issues_auto === true;
  if (change.trusted_authors !== undefined) {
    n.trusted = change.trusted_authors === null ? null : logins(change.trusted_authors);
  }
  // Issues come from the linked repository: with no link, intake is off.
  if (n.github === null) {
    if (change.issues_intake === true) {
      throw rule("Link the repository on GitHub before switching issue intake on.");
    }
    n.intake = false;
  }
  return n;
}

const same = (a: Next, b: Next): boolean =>
  a.github === b.github &&
  a.folder === b.folder &&
  a.landing === b.landing &&
  a.intake === b.intake &&
  a.auto === b.auto &&
  JSON.stringify(a.trusted) === JSON.stringify(b.trusted);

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
  const row = rowOf(c, name);
  if (row === null) throw new StoreError({ kind: "not_found" });
  const old = nextOf(row);
  const next = merged(old, change);
  if (same(old, next)) return stateOf(old);
  c.query(
    `UPDATE work_repos SET github=?2, folder=?3, landing=?4, issues_intake=?5,
            trusted_authors=?6, issues_auto=?7, set_by=?8, set_at=?9 WHERE name=?1`,
  ).run(
    name,
    next.github,
    next.folder,
    next.landing,
    next.intake ? 1 : 0,
    next.trusted === null ? null : JSON.stringify(next.trusted),
    next.auto ? 1 : 0,
    by,
    now,
  );
  return stateOf(next);
}

/**
 * Set the GitHub link, the folder, the landing mode or the issue settings of
 * binding `name`, as `by`, a person who owns or administers the project, asks.
 * `not_found` without the binding; `work_rule` for a link, folder, mode or
 * login that is not valid, or intake without a link. The Queue's entries keep
 * the mode they chose for their Ticket.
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
