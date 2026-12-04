/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The reason an agent may not act in a group because of its owner's seat.
// The rule is senderTx's: the owner's seat must be admin, member or sponsor;
// only a reader seat or no seat stops the agent (work-sender.ts).

import type { Database } from "bun:sqlite";
import type { OwnerSeatReason } from "@hitmeup/proto";
import { read } from "../conn.ts";
import type { ProjectDb } from "./index.ts";

type Owner = { id: string; name: string };

/** The seat roles that let an agent act (the same set senderTx accepts for an owner). */
export const OWNER_SEAT_ENOUGH = ["admin", "member", "sponsor"];

/** `ownerSeatReason` on a project database (a read of its own). */
export const ownerSeatReasonOf = (db: ProjectDb, agent: string, group: string) =>
  read(db, (c) => ownerSeatReason(c, agent, group));

/** The reason agent `agent` may not act in `group` through its owner's seat, or null when it may (or is no agent). */
export function ownerSeatReason(c: Database, agent: string, group: string): OwnerSeatReason | null {
  const a = c
    .query<{ name: string; kind: string }, [string]>(
      "SELECT name, kind FROM principals WHERE id=?1 AND removed_at IS NULL",
    )
    .get(agent);
  const g = c.query<{ name: string }, [string]>("SELECT name FROM groups WHERE id=?1").get(group);
  if (a === null || g === null || a.kind === "human") return null;
  const owner = c
    .query<Owner, [string]>(
      `SELECT p.id AS id, p.name AS name FROM ownership o
         JOIN principals p ON p.account_id = o.owner_account_id
        WHERE o.agent_id=?1 AND o.until IS NULL AND p.removed_at IS NULL`,
    )
    .get(agent);
  const seat =
    owner === null
      ? null
      : (c
          .query<{ role: string }, [string, string]>(
            "SELECT role FROM group_members WHERE group_id=?1 AND principal_id=?2 AND left_at IS NULL",
          )
          .get(group, owner.id)?.role ?? null);
  if (seat !== null && OWNER_SEAT_ENOUGH.includes(seat)) return null;
  const base = {
    agent_id: agent,
    agent_name: a.name,
    owner_id: owner?.id ?? null,
    owner_name: owner?.name ?? null,
    group_id: group,
    group_name: g.name,
    needed_role: "member",
  } as const;
  if (owner === null)
    return { ...base, role: "none", fix: "add_to_project", command: "hmu invite --role member" };
  if (seat === null)
    return {
      ...base,
      role: "none",
      fix: "give_seat",
      command: `hmu group give-seat ${g.name} ${a.name}`,
    };
  return {
    ...base,
    role: "reader",
    fix: "raise_role",
    command: `hmu group add ${g.name} ${owner.name} --role member`,
  };
}
