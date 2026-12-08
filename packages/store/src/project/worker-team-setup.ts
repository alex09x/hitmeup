/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// What a worker team stands on (hitmeup-store project/worker_team/setup.rs
// and rebind.rs): the owner's seat, the machine's key, the repository and
// profile binding, and moving a team to another approved check template
// (only when the machine's owner asks; planned Tickets and recorded Runs
// keep their profile).

import type { Database } from "bun:sqlite";
import { StoreError } from "../error.ts";
import { setting } from "./work-git-authors.ts";
import { applyRepoLinkTx } from "./work-repo-link.ts";
import {
  adminTx,
  type Profile,
  profileDigest,
  profileRevisionTx,
  profileTx,
  type Repo,
  repoTx,
} from "./work-setup.ts";
import type { WorkerTeamInput } from "./worker-team-types.ts";

export const invalid = (why: string) => new StoreError({ kind: "work_rule", message: why });

/** The seat of owner account `owner` (an active human owner or admin), as `actor`, an admin, asks. */
export function authorizeOwner(c: Database, owner: string, actor: string): string {
  adminTx(c, actor);
  const id = c
    .query<{ id: string }, [string]>(
      `SELECT id FROM principals WHERE account_id=?1 AND kind='human'
        AND role IN ('owner','admin') AND removed_at IS NULL AND paused_at IS NULL`,
    )
    .get(owner)?.id;
  if (id === undefined) throw new StoreError({ kind: "forbidden" });
  return id;
}

/** The machine `i.worker_id`: the same owner and key as before, or a new record. */
export function worker(c: Database, i: WorkerTeamInput): void {
  const old = c
    .query<
      { owner_account_id: string; public_key: Uint8Array; revoked_at: number | null },
      [string]
    >("SELECT owner_account_id,public_key,revoked_at FROM worker_team_workers WHERE worker_id=?1")
    .get(i.worker_id);
  if (old === null) {
    c.query(
      "INSERT INTO worker_team_workers(worker_id,owner_account_id,public_key) VALUES (?1,?2,?3)",
    ).run(i.worker_id, i.owner_account, i.public_key);
    return;
  }
  const sameKey = Buffer.from(old.public_key).equals(Buffer.from(i.public_key));
  if (old.owner_account_id !== i.owner_account || !sameKey || old.revoked_at !== null) {
    throw new StoreError({ kind: "device_revoked" });
  }
}

/** Rust's `eq_ignore_ascii_case` compares ASCII letters only. */
const asciiLower = (s: string) => s.replace(/[A-Z]/g, (ch) => ch.toLowerCase());

const sameAuthor = (a: Repo["author"], b: Repo["author"]) =>
  a === b || (a !== null && b !== null && a.name === b.name && a.email === b.email);

/** The repository and profile the team binds: the existing ones when they match, or new ones. */
export function binding(c: Database, i: WorkerTeamInput, now: number): [Repo, Profile] {
  const old = repoTx(c, i.repo);
  const author = setting(c, i.actor, old, i.author);
  let repo: Repo;
  if (old !== null) {
    if (old.url !== i.repo_url || old.base !== i.base) {
      throw invalid("Repository binding conflicts with the existing URL or base.");
    }
    if (!sameAuthor(old.author, author)) {
      c.query(
        "UPDATE work_repos SET author_name=?2,author_email=?3,set_by=?4,set_at=?5 WHERE name=?1",
      ).run(i.repo, author?.name ?? null, author?.email ?? null, i.actor, now);
    }
    repo = { ...old, author };
    if (i.link !== undefined) applyRepoLinkTx(c, i.repo, i.link, i.actor, now);
  } else {
    const duplicate = c
      .query<{ x: number }, [string, string]>(
        "SELECT EXISTS(SELECT 1 FROM work_repos WHERE url=?1 AND base=?2) AS x",
      )
      .get(i.repo_url, i.base)?.x;
    if (duplicate === 1)
      throw invalid("This URL and base already have another repository binding.");
    c.query(
      "INSERT INTO work_repos(name,url,base,set_by,set_at,author_name,author_email) VALUES (?1,?2,?3,?4,?5,?6,?7)",
    ).run(i.repo, i.repo_url, i.base, i.actor, now, author?.name ?? null, author?.email ?? null);
    const made = repoTx(c, i.repo);
    if (made === null) throw new StoreError({ kind: "not_found" });
    repo = made;
    if (i.link !== undefined) applyRepoLinkTx(c, i.repo, i.link, i.actor, now);
  }
  const existing =
    i.profile_rev === null
      ? profileTx(c, i.profile)
      : profileRevisionTx(c, i.profile, i.profile_rev);
  if (existing !== null) {
    if (
      asciiLower(existing.repo) !== asciiLower(repo.name) ||
      existing.checks !== i.checks ||
      existing.timeout_s !== i.timeout_s
    ) {
      throw invalid(
        `Profile ${existing.name} revision ${existing.rev} differs from the template that this machine trusts. ` +
          "Set the profile again so that its newest revision equals that template, " +
          "or move the team to another template with --rebind-template.",
      );
    }
    return [repo, existing];
  }
  if ((i.profile_rev !== null && i.profile_rev !== 1) || profileTx(c, i.profile) !== null) {
    throw invalid("The approved profile revision does not exist.");
  }
  const hash = profileDigest(i.profile, 1, repo.name, i.checks, i.timeout_s);
  c.query(
    "INSERT INTO work_profiles(name,rev,repo,checks,timeout_s,sha256,set_by,set_at) VALUES (?1,1,?2,?3,?4,?5,?6,?7)",
  ).run(i.profile, repo.name, i.checks, i.timeout_s, hash, i.actor, now);
  const profile = profileTx(c, i.profile);
  if (profile === null) throw new StoreError({ kind: "not_found" });
  return [repo, profile];
}

/** Move team `team` to `profile`; its Queue devices allow the new template too. */
export function rebindTemplate(c: Database, team: string, repo: Repo, profile: Profile): void {
  c.query("UPDATE worker_teams SET profile=?2,profile_rev=?3 WHERE id=?1").run(
    team,
    profile.name,
    profile.rev,
  );
  // Work planned after the switch must have an eligible Queue before the
  // Queue's next claim reports its local policy. The earlier entries stay
  // for the work that was planned with them.
  c.query(
    `UPDATE work_queue_devices SET allowed=json_insert(allowed,'$[#]',json_object(
            'profile',?2,'rev',?3,'sha256',?4,'repo',?5,'url',?6,'base',?7))
         WHERE allowed IS NOT NULL AND revoked_at IS NULL
         AND device_id IN (SELECT device_id FROM worker_team_grants
            WHERE team_id=?1 AND role=?8 AND retired_at IS NULL)
         AND NOT EXISTS(SELECT 1 FROM json_each(allowed) j
            WHERE j.value->>'profile'=?2 AND j.value->>'rev'=?3)`,
  ).run(team, profile.name, profile.rev, profile.sha256, repo.name, repo.url, repo.base, "queue");
}
