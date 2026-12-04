/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Give an agent's owner a seat in a group, so the agent may act there. The
// owner is seated as `member` and only when it has no seat; an existing seat
// is never changed. The check and the seat are one transaction.

import type { Database } from "bun:sqlite";
import type { OwnerSeatReason } from "@hitmeup/proto";
import { write } from "../conn.ts";
import { immediate } from "../tx.ts";
import { addGroupMemberIfAbsentTx } from "./groups.ts";
import type { ProjectDb } from "./index.ts";
import { ownerSeatReason } from "./owner-seat.ts";

/** `given`: a member seat was added; `unchanged`: the owner's seat is already enough; `refused`: nothing changed, see the reason. */
export type GiveSeat =
  | { outcome: "given"; owner_id: string; owner_name: string | null }
  | { outcome: "unchanged"; owner_name: string | null }
  | { outcome: "refused"; reason: OwnerSeatReason };

function ownerName(c: Database, agent: string): string | null {
  const r = c
    .query<{ name: string }, [string]>(
      `SELECT p.name AS name FROM ownership o
         JOIN principals p ON p.account_id = o.owner_account_id
        WHERE o.agent_id=?1 AND o.until IS NULL AND p.removed_at IS NULL`,
    )
    .get(agent);
  return r?.name ?? null;
}

/** Seat the owner of `agentId` in `groupId` as member, if it has no seat. */
export function giveOwnerSeat(
  db: ProjectDb,
  groupId: string,
  agentId: string,
  actor: string,
  now: number,
): GiveSeat {
  return write(db, (c) =>
    immediate(c, (tx): GiveSeat => {
      const reason = ownerSeatReason(tx, agentId, groupId);
      if (reason === null) return { outcome: "unchanged", owner_name: ownerName(tx, agentId) };
      if (reason.fix !== "give_seat" || reason.owner_id === null)
        return { outcome: "refused", reason };
      addGroupMemberIfAbsentTx(tx, groupId, reason.owner_id, "member", actor, now);
      return { outcome: "given", owner_id: reason.owner_id, owner_name: reason.owner_name };
    }),
  );
}
