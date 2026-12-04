/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Why an agent may not act in a group: its owner has no seat there that
// lets it act. The server computes it; the web UI and the CLI only render it.

import { z } from "zod";

/** How the owner's seat is mended: seat the owner, raise a reader seat, or add the owner to the project first. */
export const OWNER_SEAT_FIXES = ["give_seat", "raise_role", "add_to_project"] as const;

/** The owner's current seat in the group; only a reader seat or none is not enough. */
export const OWNER_SEAT_ROLES = ["reader", "none"] as const;

export const OwnerSeatReason = z.strictObject({
  agent_id: z.string(),
  agent_name: z.string(),
  /** The owner's principal in this project; null when the owner is not a project member. */
  owner_id: z.string().nullable(),
  owner_name: z.string().nullable(),
  group_id: z.string(),
  group_name: z.string(),
  /** The owner's seat now: `reader` or `none`. */
  role: z.enum(OWNER_SEAT_ROLES),
  /** The role the owner needs for the agent to act (admin and sponsor are enough too). */
  needed_role: z.literal("member"),
  fix: z.enum(OWNER_SEAT_FIXES),
  /** The command that mends it, in the CLI's words. */
  command: z.string(),
});
export type OwnerSeatReason = z.infer<typeof OwnerSeatReason>;

/** The answer of the give-seat call: `given` (a member seat was added) or `unchanged` (the owner's seat was already enough). */
export const GiveSeatReply = z.object({
  outcome: z.enum(["given", "unchanged"]),
  agent: z.string(),
  /** The owner of the agent, who has the seat now (or had it already). */
  owner: z.string().nullish(),
  group: z.looseObject({ id: z.string(), name: z.string() }),
});
export type GiveSeatReply = z.infer<typeof GiveSeatReply>;

/** One plain sentence for a note or a line of the CLI. */
export function ownerSeatText(r: OwnerSeatReason): string {
  const owner = r.owner_name ?? "its owner";
  const who = `${r.agent_name} acts only within its owner's rights: ${owner}`;
  if (r.fix === "add_to_project")
    return `${who} is not a member of this project, so ${r.agent_name} may not act in group ${r.group_name}. Run: ${r.command}`;
  const seat = r.role === "reader" ? "only a reader seat" : "no seat";
  return `${who} has ${seat} in group ${r.group_name} (a ${r.needed_role}, admin or sponsor seat is needed). Run: ${r.command}`;
}
