/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A group's members (hitmeup-server routes/group_members.rs):
// `PUT/DELETE /v1/projects/{p}/groups/{g}/members/{id}`. `if_absent` adds
// only a principal with no active seat, in the same transaction: an existing
// seat and its role are kept, whoever set them meanwhile. After a seat
// change, a review whose candidate no reviewer can take any more goes to a
// person.

import { ApiError } from "@hitmeup/proto";
import { isKind } from "@hitmeup/store";
import {
  addGroupMemberIfAbsent,
  putGroupMember,
  removeGroupMember,
} from "@hitmeup/store/src/project/groups.ts";
import type { Context } from "hono";
import { z } from "zod";
import { jsonBody } from "../body.ts";
import { notify } from "../hub.ts";
import { ownerRoleIn } from "../messaging/rights.ts";
import { type AppState, now } from "../state.ts";
import { maintain, reviewRoster } from "../work/queue.ts";
import { canManage, checkAdmission, checkRole, findGroup, view } from "./groups.ts";
import { findMember, inProject } from "./projects.ts";

const PutMemberReq = z.object({
  /** `admin`, `member` (default), `reader` or `sponsor`. */
  role: z.string().nullable().default(null),
  /** Only add: a principal already seated keeps its seat and role. */
  if_absent: z.boolean().default(false),
});

/** `PUT …/groups/{g}/members/{id}`: add a member or change a member's role (`if_absent`: only add). */
export async function putMember(c: Context, st: AppState): Promise<Response> {
  const req = await jsonBody(c, PutMemberReq);
  const role = req.role ?? "member";
  checkRole(role);
  const t = now(st);
  const ip = inProject(c, st);
  const g = findGroup(ip, c.req.param("g") ?? "");
  if (!canManage(ip, g)) throw ApiError.scopeForbidden();
  const target = findMember(ip, c.req.param("id") ?? "");
  checkAdmission(target, role, ownerRoleIn(ip.db, target, g.id));
  if (req.if_absent) addGroupMemberIfAbsent(ip.db, g.id, target.id, role, ip.me.id, t);
  else putGroupMember(ip.db, g.id, target.id, role, ip.me.id, t);
  maintain(ip.project.id, "review roster", () =>
    reviewRoster(ip.project, ip.db, st.msgLimits, t, ip),
  );
  notify(st.hub, ip.project.id);
  return c.json(view(ip.db, g));
}

/** `DELETE …/groups/{g}/members/{id}`: remove a member. Members may always remove themselves. */
export function removeMember(c: Context, st: AppState): Response {
  const t = now(st);
  const ip = inProject(c, st);
  const g = findGroup(ip, c.req.param("g") ?? "");
  const id = c.req.param("id") ?? "";
  const target = findMember(ip, id);
  if (target.id !== ip.me.id && !canManage(ip, g)) throw ApiError.scopeForbidden();
  try {
    removeGroupMember(ip.db, g.id, target.id, ip.me.id, t);
  } catch (e) {
    if (isKind(e, "not_found")) throw ApiError.addressNotFound(`${id} in #${g.name}`);
    throw e;
  }
  maintain(ip.project.id, "review roster", () =>
    reviewRoster(ip.project, ip.db, st.msgLimits, t, ip),
  );
  notify(st.hub, ip.project.id);
  return c.body(null, 204);
}
