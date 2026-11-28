/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Remote A2A agents, for owners and admins (hitmeup-server
// routes/a2a_remotes.rs):
// - `POST /v1/projects/{p}/a2a-remotes` `{name, url, token?}`: read the
//   agent's card (`url` is the card, or a base with
//   `/.well-known/agent-card.json`), through the egress policy, with the
//   token if given; its JSON-RPC interface of protocol 1.0 is the endpoint.
//   Members then DM it as `dm:@name`. The token is kept, never shown.
// - `GET` lists them; `DELETE …/{remote}` (id or name) revokes one.

import { ApiError, parseName } from "@hitmeup/proto";
import {
  type A2aRemote,
  a2aRemote,
  a2aRemotes,
  createA2aRemote,
  revokeA2aRemote,
} from "@hitmeup/store/src/project/a2a-remotes.ts";
import type { Context } from "hono";
import { z } from "zod";
import { getJson, isFailed } from "../a2a/remote-call.ts";
import { jsonBody } from "../body.ts";
import { internal, invalid } from "../errors.ts";
import { isAdmin } from "../projects.ts";
import { rfc3339 } from "../secret.ts";
import { type AppState, now } from "../state.ts";
import { inProject } from "./projects.ts";

const RemoteReq = z.object({ name: z.string(), url: z.string(), token: z.string().nullish() });

type Json = Record<string, unknown>;

const view = (r: A2aRemote) => ({
  id: r.id,
  name: r.name,
  endpoint: r.endpoint,
  card_url: r.card_url,
  has_token: r.token !== null,
  created_by: r.created_by,
  created_at: rfc3339(r.created_at),
  revoked_at: r.revoked_at === null ? null : rfc3339(r.revoked_at),
});

const adminsOnly = () =>
  ApiError.scopeForbidden().withHint("Remote A2A agents are managed by owners and admins.");

/** The card URL for `url`. */
const cardUrl = (url: string) =>
  url.endsWith(".json") ? url : `${url.replace(/\/+$/, "")}/.well-known/agent-card.json`;

/** The card's JSON-RPC endpoint of protocol 1.0, and its name and about (as the a2a-lf AgentCard reads it). */
function endpoint(card: unknown): [string, string] {
  const c = (card !== null && typeof card === "object" ? card : {}) as Json;
  // The fields a2a-lf requires (`description` defaults to "").
  const fields = ["name", "version", "supportedInterfaces", "capabilities"] as const;
  for (const k of fields) {
    if (c[k] === undefined) throw invalid(`Not an A2A agent card: missing field \`${k}\``);
  }
  const description = c.description ?? "";
  if (
    typeof c.name !== "string" ||
    typeof c.version !== "string" ||
    typeof description !== "string" ||
    !Array.isArray(c.supportedInterfaces) ||
    c.capabilities === null ||
    typeof c.capabilities !== "object"
  ) {
    throw invalid("Not an A2A agent card: invalid type");
  }
  const i = (c.supportedInterfaces as Json[]).find(
    (x) =>
      x !== null &&
      typeof x === "object" &&
      x.protocolBinding === "JSONRPC" &&
      x.protocolVersion === "1.0",
  );
  if (i === undefined || typeof i.url !== "string") {
    throw invalid("The agent offers no JSON-RPC interface of A2A 1.0.");
  }
  let u: URL;
  try {
    u = new URL(i.url);
  } catch {
    throw invalid("The card's endpoint is not a URL.");
  }
  if (u.protocol !== "http:" && u.protocol !== "https:")
    throw invalid("The card's endpoint is not http or https.");
  return [i.url, [...`${c.name}: ${description}`].slice(0, 500).join("")];
}

/** `POST /v1/projects/{p}/a2a-remotes`. */
export async function create(c: Context, st: AppState): Promise<Response> {
  const req = await jsonBody(c, RemoteReq);
  const name = parseName(req.name);
  const token =
    req.token === null || req.token === undefined || req.token === "" ? null : req.token;
  const url = cardUrl(req.url);
  // The caller's rights first (cheap), then the card (a network read).
  if (!isAdmin(inProject(c, st).me)) throw adminsOnly();
  let card: unknown;
  try {
    card = await getJson(st.egress, url, token, now(st));
  } catch (f) {
    if (isFailed(f)) throw invalid(`The agent card at ${url} could not be read: ${f.why}`);
    throw f;
  }
  const [ep, about] = endpoint(card);
  const ip = inProject(c, st);
  const id = createA2aRemote(
    ip.db,
    name,
    { endpoint: ep, card_url: url },
    token,
    about,
    ip.me.id,
    now(st),
  );
  const r = a2aRemote(ip.db, id);
  if (r === null) throw internal("the remote agent is gone");
  return c.json(view(r), 201);
}

/** `GET /v1/projects/{p}/a2a-remotes`. */
export function list(c: Context, st: AppState): Response {
  const ip = inProject(c, st);
  if (!isAdmin(ip.me)) throw adminsOnly();
  return c.json({ items: a2aRemotes(ip.db).map(view) });
}

/** `DELETE /v1/projects/{p}/a2a-remotes/{remote}`. */
export function revoke(c: Context, st: AppState): Response {
  const ip = inProject(c, st);
  const key = c.req.param("remote") ?? "";
  const r = a2aRemote(ip.db, key);
  if (r === null) throw ApiError.addressNotFound(`remote A2A agent ${key}`);
  revokeA2aRemote(ip.db, r.id, ip.me.id, now(st));
  return c.body(null, 204);
}
