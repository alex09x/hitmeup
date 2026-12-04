/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A worker team's group and agents (hitmeup-store
// project/worker_team/seats.rs): the team's private group, its seats, and
// the agent of each role (adopted, kept, or made). Provisioning records
// what it introduced, and takes back only that.

import type { Database } from "bun:sqlite";
import { StoreError } from "../error.ts";
import { currentOwner, defaultCapabilities } from "./agents.ts";
import { retireGroupDeliveries, retireOwnedGroupDeliveries } from "./deliveries.ts";
import type { ProjectDb } from "./index.ts";
import { insertPrincipalTx } from "./principals.ts";
import { localGroup } from "./work-sender.ts";
import { retire } from "./worker-team-grants.ts";
import { invalid } from "./worker-team-setup.ts";
import {
  type AdoptPrincipal,
  newId,
  type WorkerRecipe,
  type WorkerTeamInput,
} from "./worker-team-types.ts";

/**
 * The adopter's seat in the team's group. A group the adopt created gives its
 * creator admin; on an existing group a missing seat is made as member, and an
 * admin, member or sponsor seat is kept (all of them let the owner's agents act).
 * A reader seat is refused with the reason and the command that fixes it; it is
 * never changed here.
 */
export function ownerSeat(
  c: Database,
  group: string,
  owner: string,
  created: boolean,
  now: number,
): void {
  const seat = c
    .query<{ role: string }, [string, string]>(
      "SELECT role FROM group_members WHERE group_id=?1 AND principal_id=?2 AND left_at IS NULL",
    )
    .get(group, owner)?.role;
  if (seat === "reader") {
    const who = c
      .query<{ name: string }, [string]>("SELECT name FROM principals WHERE id=?1")
      .get(owner)?.name;
    const name = c
      .query<{ name: string }, [string]>("SELECT name FROM groups WHERE id=?1")
      .get(group)?.name;
    throw invalid(
      `${who} has only a reader seat in group ${name}, so the agents of this machine cannot act there. ` +
        `Nothing was changed. Raise the seat, then adopt again: hmu group add ${name} ${who} --role member`,
    );
  }
  if (seat !== undefined) return;
  member(c, group, owner, created ? "admin" : "member", now);
}

/** The team's group `name`: an existing normal active non-shared group, or a new private one (`created`). */
export function teamGroup(
  c: Database,
  project: string,
  name: string,
  owner: string,
  now: number,
): { id: string; created: boolean } {
  if (name === "" || name.includes("/")) throw invalid("A local private group name is required.");
  const found = c
    .query<{ id: string; archived_at: number | null }, [string]>(
      "SELECT id,archived_at FROM groups WHERE name=?1 COLLATE NOCASE",
    )
    .get(name);
  if (found !== null) {
    if (found.id === project || found.archived_at !== null || !localGroup(c, found.id)) {
      throw invalid("Worker teams require a normal active non-shared group.");
    }
    return { id: found.id, created: false };
  }
  const g = newId();
  c.query(
    "INSERT INTO groups(id,name,history,pins,created_by,created_at) VALUES (?1,?2,'all','admins',?3,?4)",
  ).run(g, name, owner, now);
  return { id: g, created: true };
}

/** A posting seat of `principal` in `group`: the one it has, or a new one with `role`. */
export function member(
  c: Database,
  group: string,
  principal: string,
  role: string,
  now: number,
): void {
  const old = c
    .query<{ role: string }, [string, string]>(
      "SELECT role FROM group_members WHERE group_id=?1 AND principal_id=?2 AND left_at IS NULL",
    )
    .get(group, principal)?.role;
  if (old !== undefined) {
    if (old !== "admin" && old !== "member") {
      throw invalid(
        "An existing group seat cannot post; change it explicitly before provisioning.",
      );
    }
    return;
  }
  c.query(
    `INSERT INTO group_members(group_id,principal_id,role,joined_at,joined_seq)
            VALUES (?1,?2,?3,?4,(SELECT COALESCE(MAX(seq),0) FROM events))`,
  ).run(group, principal, role, now);
}

/** The active member agent `selector` names, owned by account `owner`. */
function adopted(c: Database, selector: AdoptPrincipal, owner: string): string {
  const [column, value] = "id" in selector ? ["id", selector.id] : ["name", selector.name];
  const agent = c
    .query<{ id: string }, [string]>(
      `SELECT id FROM principals WHERE ${column}=?1 COLLATE BINARY
        AND kind='agent' AND role='member' AND paused_at IS NULL AND removed_at IS NULL`,
    )
    .get(value)?.id;
  if (agent === undefined || currentOwner(c, agent)?.owner_account_id !== owner) {
    throw new StoreError({ kind: "forbidden" });
  }
  return agent;
}

/** The agent of recipe `r`'s role in team `team`, with its seat, rights and role. */
export function roleAgent(
  db: ProjectDb,
  tx: Database,
  team: string,
  group: string,
  i: WorkerTeamInput,
  r: WorkerRecipe,
  now: number,
): string {
  if (r.label === "" || r.family === "") throw invalid("Every role needs a label and family.");
  const old = tx
    .query<{ agent_id: string; label: string; family: string }, [string, string]>(
      "SELECT agent_id,label,family FROM worker_team_roles WHERE team_id=?1 AND role=?2",
    )
    .get(team, r.role);
  const selected = r.adopt === null ? null : adopted(tx, r.adopt, i.owner_account);
  const changed =
    old !== null &&
    ((selected !== null && selected !== old.agent_id) ||
      old.label !== r.label ||
      old.family !== r.family);
  if (changed && !r.override_role)
    throw invalid("Changing an existing role requires override_role.");
  if (changed) {
    const devices = tx
      .query<{ device_id: string; agent_id: string }, [string, string]>(
        "SELECT device_id,agent_id FROM worker_team_grants WHERE team_id=?1 AND role=?2 AND retired_at IS NULL",
      )
      .all(team, r.role);
    for (const { device_id: d, agent_id: a } of devices) retire(db, tx, a, d, i.actor, now);
  }
  const rule = `#${i.group_name ?? "dev"}`;
  let agent: string;
  if (selected !== null) agent = selected;
  else if (old !== null) agent = adopted(tx, { id: old.agent_id }, i.owner_account);
  else {
    const taken = tx
      .query<{ x: number }, [string]>("SELECT EXISTS(SELECT 1 FROM principals WHERE name=?1) AS x")
      .get(r.label)?.x;
    if (taken === 1) throw new StoreError({ kind: "name_taken" });
    agent = newId();
    insertPrincipalTx(tx, {
      id: agent,
      name: r.label,
      kind: "agent",
      account_id: null,
      role: "member",
      audit: false,
      about: null,
      created_at: now,
      paused_at: null,
      removed_at: null,
      roles: [],
    });
    tx.query(
      "INSERT INTO ownership(agent_id,owner_account_id,epoch,since) VALUES (?1,?2,1,?3)",
    ).run(agent, i.owner_account, now);
    defaultCapabilities(tx, agent, i.actor, now);
    tx.query("INSERT INTO sender_policies(agent_id,rule) VALUES (?1,?2)").run(agent, rule);
  }
  if (old !== null && old.agent_id !== agent)
    releaseIntroduced(tx, group, old.agent_id, r.role, now);
  const hadSeat = tx
    .query<{ x: number }, [string, string]>(
      "SELECT EXISTS(SELECT 1 FROM group_members WHERE group_id=?1 AND principal_id=?2 AND left_at IS NULL) AS x",
    )
    .get(group, agent)?.x;
  member(tx, group, agent, "member", now);
  if (hadSeat !== 1)
    tx.query("INSERT OR IGNORE INTO worker_team_seats VALUES (?1,?2)").run(group, agent);
  tx.query(
    "INSERT OR IGNORE INTO capabilities(principal_id,capability,granted_by,granted_at) VALUES (?1,'post',?2,?3)",
  ).run(agent, i.actor, now);
  // No policy means unrestricted wakes. Extend an existing restrictive policy
  // for the explicitly adopted team without erasing any of its original rules.
  tx.query(
    `INSERT OR IGNORE INTO sender_policies(agent_id,rule)
        SELECT ?1,?2 WHERE EXISTS(SELECT 1 FROM sender_policies WHERE agent_id=?1)`,
  ).run(agent, rule);
  // Explicit adoption adds this role; it never erases pre-existing roles or policy.
  const { changes } = tx
    .query("INSERT OR IGNORE INTO functional_roles(principal_id,role) VALUES (?1,?2)")
    .run(agent, r.role);
  if (changes > 0)
    tx.query("INSERT OR IGNORE INTO worker_team_functional_roles VALUES (?1,?2)").run(
      agent,
      r.role,
    );
  tx.query(
    `INSERT INTO worker_team_roles(team_id,role,agent_id,label,family) VALUES (?1,?2,?3,?4,?5)
        ON CONFLICT(team_id,role) DO UPDATE SET agent_id=excluded.agent_id,label=excluded.label,family=excluded.family`,
  ).run(team, r.role, agent, r.label, r.family);
  return agent;
}

/** Remove only authority whose creation was recorded by provisioning. */
function releaseIntroduced(
  c: Database,
  group: string,
  agent: string,
  role: string,
  now: number,
): void {
  const { changes } = c
    .query(
      `UPDATE group_members SET left_at=?3 WHERE group_id=?1 AND principal_id=?2 AND left_at IS NULL
         AND EXISTS(SELECT 1 FROM worker_team_seats WHERE group_id=?1 AND principal_id=?2)
         AND NOT EXISTS(SELECT 1 FROM worker_team_grants g JOIN worker_teams t ON t.id=g.team_id
             WHERE g.agent_id=?2 AND g.retired_at IS NULL AND t.group_id=?1)`,
    )
    .run(group, agent, now);
  if (changes > 0) {
    retireGroupDeliveries(c, group, agent, now);
    retireOwnedGroupDeliveries(c, group, agent, now);
  }
  c.query(
    `DELETE FROM functional_roles WHERE principal_id=?1 AND role=?2
         AND EXISTS(SELECT 1 FROM worker_team_functional_roles WHERE principal_id=?1 AND role=?2)
         AND NOT EXISTS(SELECT 1 FROM worker_team_grants WHERE agent_id=?1 AND role=?2 AND retired_at IS NULL)`,
  ).run(agent, role);
}
