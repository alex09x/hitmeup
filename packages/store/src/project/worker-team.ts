/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Worker teams (hitmeup-store project/worker_team.rs, worker_team/reads.rs
// and readiness.rs): one machine serves the five roles of a team, with
// seats and devices provisioned atomically. Authority comes from ownership
// and key possession; this API never creates server accounts.

import { read, write } from "../conn.ts";
import { StoreError } from "../error.ts";
import { immediate } from "../tx.ts";
import { event } from "./events.ts";
import { canReadSql, liveSql } from "./expiry.ts";
import { now as clock, type ProjectDb } from "./index.ts";
import { projectPauseTx } from "./pause.ts";
import { audit } from "./principals.ts";
import { projectRetention } from "./retention.ts";
import { splitHeldTx } from "./work-dispatch.ts";
import { workProfile, workRepo } from "./work-setup.ts";
import { grant, workerDeviceOwner } from "./worker-team-grants.ts";
import { firstAllowedTx, readyMoreTx } from "./worker-team-ready.ts";
import { ownerSeat, roleAgent, teamGroup } from "./worker-team-seats.ts";
import { authorizeOwner, binding, invalid, rebindTemplate, worker } from "./worker-team-setup.ts";
import {
  newId,
  WORKER_ROLES,
  type WorkerGrant,
  type WorkerTeam,
  type WorkerTeamInput,
} from "./worker-team-types.ts";

export {
  retireManagedDevice,
  revokeWorkerTeam,
  type WorkerDeviceOwner,
  workerDeviceOwner,
} from "./worker-team-grants.ts";
export * from "./worker-team-types.ts";

export interface WorkerTeamRead {
  owner_account_id: string;
  worker_id: string;
  group: string;
  team: WorkerTeam;
}

/**
 * Provision all seats and devices atomically. Both actor and owner account
 * must have active human owner/admin seats. Existing bindings, revisions and
 * native devices are preserved.
 */
export function provisionWorkerTeam(
  db: ProjectDb,
  input: WorkerTeamInput,
  now: number,
): WorkerTeam {
  if (input.public_key.length !== 32 || input.worker_id === "" || input.recipes.length !== 5) {
    throw invalid("A worker key and exactly five role recipes are required.");
  }
  for (const role of WORKER_ROLES) {
    if (input.recipes.filter((r) => r.role === role).length !== 1)
      throw invalid("Each worker role must occur exactly once.");
  }
  if ([input.repo, input.repo_url, input.base, input.profile].some((s) => s === "")) {
    throw invalid("Repository, URL, base and profile are required.");
  }
  return write(db, (c) =>
    immediate(c, (tx) => {
      const owner = authorizeOwner(tx, input.owner_account, input.actor);
      worker(tx, input);
      const [repo, profile] = binding(tx, input, now);
      const previous = tx
        .query<
          { id: string; group_id: string; profile: string; profile_rev: number },
          [string, string]
        >(
          "SELECT id,group_id,profile,profile_rev FROM worker_teams WHERE owner_account_id=?1 AND repo=?2",
        )
        .get(input.owner_account, repo.name);
      const { id: group, created } = teamGroup(
        tx,
        db.projectId,
        input.group_name ?? "dev",
        owner,
        now,
      );
      let team: string;
      if (previous !== null) {
        if (previous.group_id !== group)
          throw invalid("This team already has another group or profile binding.");
        if (previous.profile !== profile.name || previous.profile_rev !== profile.rev) {
          if (!input.rebind_template) {
            throw invalid(
              "This team already has another group or profile binding. To move it to another check template, run worker adopt with --rebind-template.",
            );
          }
          rebindTemplate(tx, previous.id, repo, profile);
          audit(tx, input.actor, "rebind_worker_template", previous.id, profile.name, now);
        }
        team = previous.id;
      } else {
        team = newId();
        tx.query(
          "INSERT INTO worker_teams(id,owner_account_id,group_id,repo,profile,profile_rev) VALUES (?1,?2,?3,?4,?5,?6)",
        ).run(team, input.owner_account, group, repo.name, profile.name, profile.rev);
      }
      ownerSeat(tx, group, owner, created, now);
      const grants: WorkerGrant[] = [];
      for (const recipe of input.recipes) {
        const agent = roleAgent(db, tx, team, group, input, recipe, now);
        grants.push(grant(tx, team, input, recipe, agent, repo, profile, now));
      }
      audit(tx, input.actor, "provision_worker_team", team, input.worker_id, now);
      return { id: team, group_id: group, repo, profile, grants };
    }),
  );
}

interface TeamRow {
  id: string;
  owner: string;
  group_id: string;
  group_name: string;
  repo: string;
  profile: string;
  rev: number;
  worker_id: string;
}

/**
 * Current machine-bound grants, only while the owner still has an active
 * human owner/admin seat. Every device passes the normal authority check.
 */
export function workerTeams(
  db: ProjectDb,
  owner: string | null,
  workerId: string | null,
): WorkerTeamRead[] {
  const rows = read(db, (c) =>
    c
      .query<TeamRow, [string | null, string | null]>(
        `SELECT DISTINCT t.id AS id,t.owner_account_id AS owner,t.group_id AS group_id,g.name AS group_name,
                t.repo AS repo,t.profile AS profile,t.profile_rev AS rev,w.worker_id AS worker_id
                FROM worker_teams t JOIN groups g ON g.id=t.group_id
                JOIN worker_team_grants x ON x.team_id=t.id
                JOIN worker_team_workers w ON w.worker_id=x.worker_id
                JOIN principals p ON p.account_id=t.owner_account_id
                WHERE (?1 IS NULL OR t.owner_account_id=?1) AND (?2 IS NULL OR w.worker_id=?2)
                AND x.retired_at IS NULL AND w.revoked_at IS NULL AND g.archived_at IS NULL
                AND p.kind='human' AND p.role IN ('owner','admin') AND p.removed_at IS NULL AND p.paused_at IS NULL
                ORDER BY t.id,w.worker_id`,
      )
      .all(owner, workerId),
  );
  const out: WorkerTeamRead[] = [];
  for (const r of rows) {
    const devices = read(db, (c) =>
      c
        .query<{ device_id: string }, [string, string]>(
          "SELECT device_id FROM worker_team_grants WHERE team_id=?1 AND worker_id=?2 AND retired_at IS NULL ORDER BY role",
        )
        .all(r.id, r.worker_id),
    );
    const grants: WorkerGrant[] = [];
    for (const { device_id: d } of devices) {
      const o = workerDeviceOwner(db, d);
      if (
        o !== null &&
        o.worker_id === r.worker_id &&
        o.owner_account_id === r.owner &&
        o.team_id === r.id &&
        o.current_grant
      ) {
        grants.push(o.current_grant);
      }
    }
    if (grants.length === 0) continue;
    grants.sort((a, b) => WORKER_ROLES.indexOf(a.role) - WORKER_ROLES.indexOf(b.role));
    const repo = workRepo(db, r.repo);
    const profile = workProfile(db, r.profile, r.rev);
    if (repo === null || profile === null) throw new StoreError({ kind: "not_found" });
    out.push({
      owner_account_id: r.owner,
      worker_id: r.worker_id,
      group: r.group_name,
      team: { id: r.id, group_id: r.group_id, repo, profile, grants },
    });
  }
  return out;
}

/** Live Runs of this project on `devices` at `now`: claimed build and review Runs, and running shape Runs. */
export function workLiveRunsOn(db: ProjectDb, devices: readonly string[], now: number): number {
  return read(
    db,
    (c) =>
      c
        .query<{ n: number }, [string, number]>(
          `SELECT (SELECT count(*) FROM work_runs WHERE state='claimed' AND lease_until>?2
                         AND device_id IN (SELECT value FROM json_each(?1)))
                      + (SELECT count(*) FROM work_shape_runs WHERE state='running' AND lease_until>?2
                         AND device_id IN (SELECT value FROM json_each(?1))) AS n`,
        )
        .get(JSON.stringify(devices), now)?.n ?? 0,
  );
}

/** Whether a team of this project is served by worker `workerId`. */
export function workerServes(db: ProjectDb, workerId: string): boolean {
  return read(
    db,
    (c) =>
      c
        .query<{ x: number }, [string]>(
          "SELECT EXISTS(SELECT 1 FROM worker_team_grants WHERE worker_id=?1 AND retired_at IS NULL) AS x",
        )
        .get(workerId)?.x === 1,
  );
}

/** Tell the streams that what worker `workerId` reports changed: `work.team`, no notice, no agent woken. */
export function workerReportChanged(db: ProjectDb, workerId: string): void {
  write(db, (c) => {
    // Keys sorted, as the Rust server writes this JSON.
    event(
      c,
      "work.team",
      workerId,
      null,
      JSON.stringify({ kind: "team", worker_id: workerId }),
      clock(db),
    );
  });
}

/**
 * The work a role could take in group ?1 (?2: the role, or the Queue's
 * repository), oldest first, that its claim checks against the group
 * (senderTx). Every other item a claim route of the role takes, landing
 * intents of the Queue among them, is found by readyMoreTx
 * (worker-team-ready.ts).
 */
const READY: Record<Exclude<WorkerGrant["role"], "chat-host">, string> = {
  coordinator: `SELECT r.id AS id,r.created_seq AS created FROM work_requests r LEFT JOIN work_shapes s ON s.request_id=r.id
                WHERE r.chat_id=?1 AND r.origin IS NULL AND r.cancel_pending=0 AND r.approval<>'pending' AND ((s.request_id IS NULL AND
                (r.state='inbox' OR (r.state='shaping' AND r.spec_rev=0 AND NOT EXISTS(SELECT 1 FROM work_tickets t WHERE t.request_id=r.id))))
                OR (r.state='shaping' AND s.status='ready')) AND ?2<>''`,
  queue: `SELECT CAST(q.id AS TEXT) AS id,min(t.created_seq,r.created_seq) AS created FROM work_queue q JOIN work_tickets t ON t.id=q.ticket_id
                JOIN work_requests r ON t.request_id=r.id WHERE r.chat_id=?1 AND q.repo=?2 AND q.phase IN ('waiting','checking')`,
  builder: dispatch(),
  reviewer: dispatch(),
};

/** Open intents of the Builder (?2='builder') or the Reviewer (?2='reviewer'). */
function dispatch(): string {
  return `SELECT d.id AS id,min(t.created_seq,r.created_seq) AS created,r.id AS request_id FROM work_dispatch d
                JOIN work_tickets t ON d.ticket_id=t.id JOIN work_requests r ON r.id=t.request_id
                WHERE r.chat_id=?1 AND d.state='open' AND d.created_at<=?3 AND (d.purpose='review')=(?2='reviewer')
                AND (d.purpose='review' OR EXISTS(SELECT 1 FROM work_profiles p JOIN work_repos repo ON repo.name=p.repo
                    WHERE p.name=t.profile AND p.rev=(SELECT max(rev) FROM work_profiles WHERE name=p.name)))`;
}

/**
 * A hint only: work grant `g` could take in `group` now. Claims and
 * renewals check their normal authorization and fence. Never wake this
 * machine merely because another group has activity.
 */
export function workerReadyHint(
  db: ProjectDb,
  group: string,
  repo: string,
  g: WorkerGrant,
  now: number,
): string | null {
  if (g.role === "chat-host") {
    const live = liveSql("m", "?2", "?3");
    const allowed = canReadSql("m", "?1");
    const retention = projectRetention(db).messages;
    const sql = `SELECT m.id AS id FROM deliveries d JOIN messages m ON m.id=d.message_id
              WHERE d.recipient_id=?1 AND d.attention='wake' AND d.state<>'acked' AND d.retired_at IS NULL
              AND ${live} AND ${allowed} ORDER BY m.seq LIMIT 1`;
    return read(
      db,
      (c) =>
        c
          .query<{ id: string }, [string, number, number | null]>(sql)
          .get(g.agent_id, now, retention)?.id ?? null,
    );
  }
  const kind = g.role;
  const role = kind === "queue" ? null : kind;
  const sql = READY[kind];
  const asker = { projectId: db.projectId, group, agent: g.agent_id, now };
  return read(db, (c) => {
    // A paused project has no new work for any project role; recovery is
    // found by the worker itself, not by this hint.
    if (projectPauseTx(c) !== null) return null;
    const params =
      role === "builder" || role === "reviewer" ? [group, role, now] : [group, role ?? repo];
    const found = c
      .query<{ id: string; created: number; request_id: string }, (string | number)[]>(sql)
      .all(...params);
    // Builder and reviewer: an intent whose Request its group holds is no work.
    const rows = role === "builder" || role === "reviewer" ? splitHeldTx(c, found).workable : found;
    // Then the other work the role's claim routes take (worker-team-ready.ts).
    return firstAllowedTx(c, asker, role, rows) ?? readyMoreTx(c, asker, repo, kind);
  });
}
