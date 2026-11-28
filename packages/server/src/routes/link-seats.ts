/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Remote seats of a shared group, for the owner project's human owners and
// admins (hitmeup-server routes/fed_seats.rs delegate and
// routes/seat_approval.rs):
// - `POST /v1/projects/{p}/links/{peer}/seats` `{group, max_seats, approval}`:
//   delegate seat authority for one group to the linked project;
// - `GET …/links/{peer}/seats/{group}`: the seats waiting (owner approval
//   mode), each with the grant and approval generation an approval names;
// - `POST …/links/{peer}/seats/{group}/approve` `{principal, grant_epoch,
//   approval_gen}`: approve one; an approval of an earlier grant, or from
//   before an approval reset, finds nothing.

import { ApiError } from "@hitmeup/proto";
import { isKind } from "@hitmeup/store";
import { groupByName } from "@hitmeup/store/src/project/groups.ts";
import { activeLinkBy } from "@hitmeup/store/src/project/links.ts";
import { waitingSeats } from "@hitmeup/store/src/project/seat-reads.ts";
import { approveSeat, delegateSeats } from "@hitmeup/store/src/project/seats.ts";
import type { Context } from "hono";
import { z } from "zod";
import { jsonBody } from "../body.ts";
import { invalid } from "../errors.ts";
import type { InProject } from "../projects.ts";
import type { AppState } from "../state.ts";
import { now } from "../state.ts";
import { admin } from "./links.ts";
import { inProjectAs } from "./reading.ts";

const DelegateReq = z.object({
  group: z.string(),
  max_seats: z.number().int(),
  approval: z.string().default("delegated"),
});

const ApproveReq = z.object({
  principal: z.string(),
  grant_epoch: z.number().int(),
  approval_gen: z.number().int(),
});

const notFound = (what: string) => ApiError.addressNotFound(what);

/** The active link `peer` names (canonical ids first, then the alias) and group `group` (`#name` or name), for a human admin. */
function target(ip: InProject, peer: string, groupName: string) {
  admin(ip);
  const link = activeLinkBy(ip.db, peer);
  if (link === null) throw notFound(`link ${peer}`);
  const name = groupName.replace(/^#+/, "");
  const g = groupByName(ip.db, name);
  if (g === null) throw notFound(`group #${name}`);
  return { link, g, name };
}

/** `POST /v1/projects/{p}/links/{peer}/seats`. */
export async function delegate(c: Context, st: AppState): Promise<Response> {
  const req = await jsonBody(c, DelegateReq);
  const t = now(st);
  const ip = inProjectAs(c, st);
  // People grant other projects seats, as they make links.
  const { link, g, name } = target(ip, c.req.param("peer") ?? "", req.group);
  try {
    delegateSeats(ip.db, ip.me.id, link.id, g.id, req.max_seats, req.approval, t);
  } catch (e) {
    if (isKind(e, "not_found")) throw notFound(`#${name} shared over this link`);
    if (isKind(e, "invalid")) throw invalid((e as Error).message);
    throw e;
  }
  return c.json({ link: link.id, group: g.id, max_seats: req.max_seats, approval: req.approval });
}

/** `GET /v1/projects/{p}/links/{peer}/seats/{g}`. */
export function waiting(c: Context, st: AppState): Response {
  const ip = inProjectAs(c, st);
  const { link, g } = target(ip, c.req.param("peer") ?? "", c.req.param("g") ?? "");
  const items = waitingSeats(ip.db, link.id, g.id).map((w) => ({
    principal: w.principal_id,
    name: w.name,
    grant_epoch: w.grant_epoch,
    approval_gen: w.approval_gen,
  }));
  return c.json({ link: link.id, group: g.id, items });
}

/** `POST /v1/projects/{p}/links/{peer}/seats/{g}/approve`. */
export async function approve(c: Context, st: AppState): Promise<Response> {
  const req = await jsonBody(c, ApproveReq);
  const ip = inProjectAs(c, st);
  const { link, g } = target(ip, c.req.param("peer") ?? "", c.req.param("g") ?? "");
  try {
    approveSeat(ip.db, ip.me.id, link.id, g.id, req.principal, [req.grant_epoch, req.approval_gen]);
  } catch (e) {
    if (isKind(e, "not_found"))
      throw notFound("a waiting seat with that grant and approval generation");
    throw e;
  }
  return c.json({ approved: req.principal, group: g.id });
}
