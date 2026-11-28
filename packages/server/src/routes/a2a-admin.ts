/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A2A peers and exposures, for people (hitmeup-server routes/a2a_admin.rs):
// - `POST /v1/projects/{p}/a2a-peers` `{name, expires_in?}`: an owner or
//   admin issues a peer and its credential (`hmu_x_…`, shown once; valid only
//   at the A2A gateway). `GET` lists them; `DELETE …/{peer}` (id or name)
//   revokes the peer, its credentials and exposures.
// - `PUT /v1/projects/{p}/agents/{a}/a2a/{peer}`: the agent's owner exposes
//   it to the peer; `DELETE` ends that (the owner, or an owner or admin).

import { ApiError, makeToken, parseLifetime, parseName } from "@hitmeup/proto";
import {
  type A2aPeer,
  a2aPeers,
  createA2aPeer,
  exposeToA2a,
  revokeA2aPeer,
  unexposeFromA2a,
} from "@hitmeup/store/src/project/a2a.ts";
import { agentOwner } from "@hitmeup/store/src/project/agents.ts";
import type { Context } from "hono";
import { z } from "zod";
import { jsonBody } from "../body.ts";
import { invalid } from "../errors.ts";
import { type InProject, isAdmin } from "../projects.ts";
import { hash, newSecret, rfc3339 } from "../secret.ts";
import { type AppState, now } from "../state.ts";
import { findAgent } from "./agent-views.ts";
import { inProject } from "./projects.ts";

const PeerReq = z.object({ name: z.string(), expires_in: z.string().nullish() });

const view = (p: A2aPeer) => ({
  id: p.peer_id,
  name: p.label,
  issuer: p.issuer_id,
  agents: p.agents,
  created_at: rfc3339(p.created_at),
  revoked_at: p.revoked_at === null ? null : rfc3339(p.revoked_at),
});

/** The peer `key` (its id in any case, or its name). */
function findPeer(ip: InProject, key: string): A2aPeer {
  const k = key.toLowerCase();
  const p = a2aPeers(ip.db).find(
    (x) => x.peer_id.toLowerCase() === k || x.label.toLowerCase() === k,
  );
  if (p === undefined) throw ApiError.addressNotFound(`A2A peer ${key}`);
  return p;
}

/** `POST /v1/projects/{p}/a2a-peers`. */
export async function create(c: Context, st: AppState): Promise<Response> {
  const req = await jsonBody(c, PeerReq);
  const name = parseName(req.name);
  let lifetime: number | null = null;
  if (req.expires_in !== null && req.expires_in !== undefined) {
    const l = parseLifetime(req.expires_in);
    if (l === undefined || l === null) throw invalid("`expires_in` is a lifetime like 30d or 12h.");
    lifetime = l;
  }
  const t = now(st);
  const ip = inProject(c, st);
  const token = makeToken("a2a", ip.project.id, newSecret());
  const expires = lifetime === null ? null : t + lifetime;
  const id = createA2aPeer(ip.db, name, ip.me.id, hash(token), expires, t);
  const peer = findPeer(ip, id);
  return c.json(
    { ...view(peer), token, expires_at: expires === null ? null : rfc3339(expires) },
    201,
  );
}

/** `GET /v1/projects/{p}/a2a-peers` (owners and admins). */
export function list(c: Context, st: AppState): Response {
  const ip = inProject(c, st);
  if (!isAdmin(ip.me))
    throw ApiError.scopeForbidden().withHint("A2A peers are managed by owners and admins.");
  return c.json({ items: a2aPeers(ip.db).map(view) });
}

/** `DELETE /v1/projects/{p}/a2a-peers/{peer}`. */
export function revoke(c: Context, st: AppState): Response {
  const ip = inProject(c, st);
  revokeA2aPeer(ip.db, findPeer(ip, c.req.param("peer") ?? "").peer_id, ip.me.id, now(st));
  return c.body(null, 204);
}

/** `PUT /v1/projects/{p}/agents/{a}/a2a/{peer}`. */
export function expose(c: Context, st: AppState): Response {
  const ip = inProject(c, st);
  const agent = findAgent(ip, c.req.param("a") ?? "");
  const peer = findPeer(ip, c.req.param("peer") ?? "");
  exposeToA2a(ip.db, agent.id, peer.peer_id, ip.me.id, now(st));
  return c.body(null, 204);
}

/** `DELETE /v1/projects/{p}/agents/{a}/a2a/{peer}`. */
export function unexpose(c: Context, st: AppState): Response {
  const ip = inProject(c, st);
  const agent = findAgent(ip, c.req.param("a") ?? "");
  const peer = findPeer(ip, c.req.param("peer") ?? "");
  const o = agentOwner(ip.db, agent.id);
  const owner = o !== null && ip.me.account_id === o.owner_account_id;
  if (!(owner || isAdmin(ip.me))) {
    throw ApiError.scopeForbidden().withHint(
      "The agent's owner, an owner or an admin ends an exposure.",
    );
  }
  unexposeFromA2a(ip.db, agent.id, peer.peer_id, ip.me.id, now(st));
  return c.body(null, 204);
}
