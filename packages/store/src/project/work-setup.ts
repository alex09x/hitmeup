/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// What an authorized person of the project sets before any Run
// (hitmeup-store project/work_setup.rs): where the code is, how it is
// checked, and which machines may run.
//
// - A repository binding: a name, the git address the Runners reach, the
//   base branch.
// - A check profile: a name, a repository, the commands that check a
//   result, a time limit. Every set is a new revision; the old ones stay, so
//   a result always names the commands it was checked with. Its digest is
//   what the owner of a Runner allows on that machine.
// - A Runner: one enrolled device of an agent, authorized to take local
//   Tickets.
//
// Text, a message, a spec or an agent sets none of these.

import type { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import type { GitAuthor } from "@hitmeup/proto";
import { read, write } from "../conn.ts";
import { StoreError } from "../error.ts";
import { immediate } from "../tx.ts";
import { deviceLive } from "./agent-sessions.ts";
import { event } from "./events.ts";
import type { ProjectDb } from "./index.ts";
import { followBinding } from "./queue-devices-follow.ts";
import type { Post } from "./work.ts";
import { setting } from "./work-git-authors.ts";
import { retireDeviceTx } from "./work-run-retire.ts";
import { rule } from "./work-sender.ts";

/** A repository binding. */
export interface Repo {
  name: string;
  /** The git address every Runner of the project reaches. */
  url: string;
  /** The base branch. */
  base: string;
  author: GitAuthor | null;
  set_by: string;
  set_at: number;
}

/** One revision of a check profile. */
export interface Profile {
  name: string;
  rev: number;
  /** The repository binding it checks. */
  repo: string;
  /** JSON list of commands, each a list of arguments. */
  checks: string;
  /** Zero-based positions of checks reserved for the full test. */
  full_only: number[];
  /** The time limit of one command, seconds. */
  timeout_s: number;
  /** Digest of this revision's content (hex). */
  sha256: string;
  set_by: string;
  set_at: number;
}

/** A device allowed to run. */
export interface Runner {
  agent_id: string;
  device_id: string;
  allowed_by: string;
  allowed_at: number;
  revoked_at: number | null;
  family: string | null;
}

const PROFILE = "name, rev, repo, checks, timeout_s, sha256, set_by, set_at, full_only";
const RUNNER = "agent_id, device_id, allowed_by, allowed_at, revoked_at, family";
const REPO = "name, url, base, set_by, set_at, author_name, author_email";

type RepoRow = Omit<Repo, "author"> & { author_name: string | null; author_email: string | null };
type ProfileRow = Omit<Profile, "full_only"> & { full_only: string };

const profileRow = ({ full_only, ...p }: ProfileRow): Profile => ({
  ...p,
  full_only: JSON.parse(full_only) as number[],
});

const repoRow = ({ author_name, author_email, ...r }: RepoRow): Repo => ({
  ...r,
  author:
    author_name !== null && author_email !== null
      ? { name: author_name, email: author_email }
      : null,
});

/**
 * The digest of a profile revision: what a Runner's owner allows. `checks`
 * is the commands as compact JSON, so this is the value of proto's
 * work.profileDigest.
 */
export function profileDigest(
  name: string,
  rev: number,
  repo: string,
  checks: string,
  timeoutS: number,
): string {
  return createHash("sha256")
    .update(`${name}\n${rev}\n${repo}\n${timeoutS}\n${checks}`)
    .digest("hex");
}

/** The repository binding `name`. */
export function repoTx(c: Database, name: string): Repo | null {
  const r = c.query<RepoRow, [string]>(`SELECT ${REPO} FROM work_repos WHERE name=?1`).get(name);
  return r === null ? null : repoRow(r);
}

/** The newest revision of profile `name`. */
export function profileTx(c: Database, name: string): Profile | null {
  const row = c
    .query<ProfileRow, [string]>(
      `SELECT ${PROFILE} FROM work_profiles WHERE name=?1 ORDER BY rev DESC LIMIT 1`,
    )
    .get(name);
  return row === null ? null : profileRow(row);
}

/** Revision `rev` of profile `name`. */
export function profileRevisionTx(c: Database, name: string, rev: number): Profile | null {
  const row = c
    .query<ProfileRow, [string, number]>(
      `SELECT ${PROFILE} FROM work_profiles WHERE name=?1 AND rev=?2`,
    )
    .get(name, rev);
  return row === null ? null : profileRow(row);
}

/**
 * The live Runner record of `agentId`'s device `deviceId`: allowed to run,
 * and a device that may still sign in (a device revoked as a device runs
 * nothing, whatever this record says).
 */
export function runnerTx(c: Database, agentId: string, deviceId: string): Runner | null {
  const r = c
    .query<Runner, [string, string]>(
      `SELECT ${RUNNER} FROM work_runners WHERE agent_id=?1 AND device_id=?2 AND revoked_at IS NULL`,
    )
    .get(agentId, deviceId);
  return r !== null && deviceLive(c, agentId, deviceId) ? r : null;
}

/**
 * `by` is, NOW, a person who owns or administers the project: checked in the
 * transaction of each write here, not only before it.
 */
export function adminTx(c: Database, by: string): void {
  const is = c
    .query(
      `SELECT 1 FROM principals WHERE id=?1 AND kind='human'
           AND removed_at IS NULL AND paused_at IS NULL AND role IN ('owner','admin')`,
    )
    .get(by);
  if (is === null) throw new StoreError({ kind: "forbidden" });
}

/** Tell open pages a repository's "Waits for you" may have ended. */
export const repoWaitsTx = (c: Database, name: string, now: number) =>
  event(c, "work.waits", name, null, JSON.stringify({ kind: "repo", name }), now);

/** Set (or change) the repository binding `name`. */
export function workSetRepo(
  db: ProjectDb,
  name: string,
  url: string,
  base: string,
  author: GitAuthor | null,
  by: string,
  now: number,
): Repo {
  return write(db, (c) =>
    immediate(c, (tx) => {
      adminTx(tx, by);
      const a = setting(tx, by, repoTx(tx, name), author);
      const held = tx
        .query(
          `SELECT 1 FROM work_queue
                WHERE repo=?1 COLLATE NOCASE AND phase IN ('waiting','checking','landing','unknown')
                  AND (url<>?2 OR branch<>?3)`,
        )
        .get(name, url, base);
      if (held !== null) {
        throw rule(
          "The Queue holds an entry for this binding. Settle it or withdraw it before changing the URL or base.",
        );
      }
      if (
        tx
          .query("SELECT 1 FROM work_repos WHERE name<>?1 AND url=?2 AND base=?3")
          .get(name, url, base) !== null
      ) {
        throw rule("This repository URL and base already have a binding.");
      }
      tx.query(
        `INSERT INTO work_repos(name, url, base, set_by, set_at,author_name,author_email) VALUES (?1,?2,?3,?4,?5,?6,?7)
                 ON CONFLICT(name) DO UPDATE SET url=excluded.url, base=excluded.base,
                   set_by=excluded.set_by, set_at=excluded.set_at,author_name=excluded.author_name,author_email=excluded.author_email`,
      ).run(name, url, base, by, now, a?.name ?? null, a?.email ?? null);
      const out = repoTx(tx, name);
      if (out === null) throw new StoreError({ kind: "not_found" });
      // The Queue devices of this repository follow the binding, on every save.
      followBinding(tx, out.name, out.url, out.base);
      // The author may end a "Waits for you": open pages read again.
      repoWaitsTx(tx, name, now);
      return out;
    }),
  );
}

/** The repository binding `name`. */
export function workRepo(db: ProjectDb, name: string): Repo | null {
  return read(db, (c) => repoTx(c, name));
}

/** Every repository binding, by name. */
export function workRepos(db: ProjectDb): Repo[] {
  return read(db, (c) =>
    c.query<RepoRow, []>(`SELECT ${REPO} FROM work_repos ORDER BY name`).all().map(repoRow),
  );
}

/** A new revision of profile `name` for repository `repo` (which must be bound; `not_found` otherwise). */
export function workSetProfile(
  db: ProjectDb,
  name: string,
  repo: string,
  checks: string,
  timeoutS: number,
  by: string,
  now: number,
  fullOnly: readonly number[] = [],
): Profile {
  return write(db, (c) =>
    immediate(c, (tx) => {
      adminTx(tx, by);
      const r = repoTx(tx, repo);
      if (r === null) throw new StoreError({ kind: "not_found" });
      const rev =
        tx
          .query<{ n: number }, [string]>(
            "SELECT COALESCE(MAX(rev), 0) + 1 AS n FROM work_profiles WHERE name=?1",
          )
          .get(name)?.n ?? 1;
      const digest = profileDigest(name, rev, r.name, checks, timeoutS);
      tx.query(`INSERT INTO work_profiles(${PROFILE}) VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9)`).run(
        name,
        rev,
        r.name,
        checks,
        timeoutS,
        digest,
        by,
        now,
        JSON.stringify(fullOnly),
      );
      const out = profileTx(tx, name);
      if (out === null) throw new StoreError({ kind: "not_found" });
      return out;
    }),
  );
}

/** Profile `name`: its revision `rev`, or its newest one. */
export function workProfile(db: ProjectDb, name: string, rev: number | null): Profile | null {
  return read(db, (c) => (rev === null ? profileTx(c, name) : profileRevisionTx(c, name, rev)));
}

/** The newest revision of every profile, by name. */
export function workProfiles(db: ProjectDb): Profile[] {
  return read(db, (c) =>
    c
      .query<ProfileRow, []>(
        `SELECT ${PROFILE} FROM work_profiles p WHERE rev =
                   (SELECT MAX(rev) FROM work_profiles WHERE name = p.name) ORDER BY name`,
      )
      .all()
      .map(profileRow),
  );
}

/** Enroll a device that may sign in now as a Runner. A revoked device cannot enroll. */
export function workAllowRunner(
  db: ProjectDb,
  agentId: string,
  deviceId: string,
  family: string | null,
  by: string,
  now: number,
): Runner {
  return write(db, (c) =>
    immediate(c, (tx) => {
      adminTx(tx, by);
      if (!deviceLive(tx, agentId, deviceId)) throw new StoreError({ kind: "device_revoked" });
      if (tx.query("SELECT 1 FROM work_queue_devices WHERE device_id=?1").get(deviceId) !== null) {
        throw rule("A Queue device cannot run a build or a review.");
      }
      tx.query(
        `INSERT INTO work_runners(${RUNNER}) VALUES (?1,?2,?3,?4,NULL,?5)
                     ON CONFLICT(agent_id, device_id) DO UPDATE SET
                       allowed_by=excluded.allowed_by, allowed_at=excluded.allowed_at,
                       family=COALESCE(excluded.family, work_runners.family),
                       revoked_at=NULL`,
      ).run(agentId, deviceId, by, now, family);
      const out = runnerTx(tx, agentId, deviceId);
      if (out === null) throw new StoreError({ kind: "not_found" });
      return out;
    }),
  );
}

/**
 * End the right of device `deviceId` of `agentId` to run, as `by` asks;
 * whether it had it. In the same transaction every Run the device holds ends
 * and its Ticket goes back to Ready (`lines`: a line per Run id, where one
 * could be made): allowing the device again later gives none of them back.
 */
export function workRevokeRunner(
  db: ProjectDb,
  agentId: string,
  deviceId: string,
  by: string,
  lines: readonly (readonly [string, Post])[],
  bodyChars: number,
  now: number,
): boolean {
  return write(db, (c) =>
    immediate(c, (tx) => {
      adminTx(tx, by);
      const { changes } = tx
        .query(
          "UPDATE work_runners SET revoked_at=?3 WHERE agent_id=?1 AND device_id=?2 AND revoked_at IS NULL",
        )
        .run(agentId, deviceId, now);
      retireDeviceTx(db, tx, agentId, deviceId, by, lines, bodyChars, now);
      return changes > 0;
    }),
  );
}

/** The devices allowed to run now, of `agentId` or of every agent (null). */
export function workRunners(db: ProjectDb, agentId: string | null): Runner[] {
  return read(db, (c) =>
    c
      .query<Runner, [string | null]>(
        `SELECT ${RUNNER} FROM work_runners
                 WHERE revoked_at IS NULL AND (?1 IS NULL OR agent_id=?1)
                 ORDER BY agent_id, allowed_at`,
      )
      .all(agentId),
  );
}
