/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// `POST /v1/projects/{p}/groups/{g}/owner-seat` with `{agent}`: seat the
// agent's owner in the group as member, so the agent may act there. Whoever
// may add members to the group may do it. An existing seat is never changed:
// admin, member and sponsor are reported as enough; a reader seat and an
// owner who is not a project member are refused with the reason and the
// command that mends it.

import { ApiError, ownerSeatText } from "@hitmeup/proto";
import { giveOwnerSeat } from "@hitmeup/store/src/project/give-seat.ts";
import type { Context } from "hono";
import { z } from "zod";
import { jsonBody } from "../body.ts";
import { invalid } from "../errors.ts";
import { notify } from "../hub.ts";
import { type AppState, now } from "../state.ts";
import { maintain, reviewRoster } from "../work/queue.ts";
import { canManage, findGroup, view } from "./groups.ts";
import { findMember, inProject } from "./projects.ts";

const GiveSeatReq = z.object({
  /** The agent (name, `@name` or id) whose owner needs the seat. */
  agent: z.string(),
});

export async function giveSeat(c: Context, st: AppState): Promise<Response> {
  const req = await jsonBody(c, GiveSeatReq);
  const t = now(st);
  const ip = inProject(c, st);
  const g = findGroup(ip, c.req.param("g") ?? "");
  if (!canManage(ip, g)) throw ApiError.scopeForbidden();
  const agent = findMember(ip, req.agent);
  if (agent.kind === "human") throw invalid(`${agent.name} is a person, not an agent.`);
  const r = giveOwnerSeat(ip.db, g.id, agent.id, ip.me.id, t);
  if (r.outcome === "refused") {
    throw new ApiError("scope.owner_lacks_rights", ownerSeatText(r.reason)).withHint(
      `Run: ${r.reason.command}`,
    );
  }
  if (r.outcome === "given") {
    maintain(ip.project.id, "review roster", () =>
      reviewRoster(ip.project, ip.db, st.msgLimits, t, ip),
    );
    notify(st.hub, ip.project.id);
  }
  return c.json({
    outcome: r.outcome,
    agent: agent.name,
    owner: r.owner_name,
    group: view(ip.db, g),
  });
}
