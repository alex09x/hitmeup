/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Joining and leaving (hitmeup-server routes/membership.rs):
// `POST /v1/projects/{p}/invites`, `POST /v1/invites/{token}/accept`,
// `DELETE /v1/projects/{p}/members/{id}`.
// - An invite is single use, lives 7 days, and grants a role no higher than
//   the inviter's. The token carries its project (`hmu_i_<pid>_<secret>`);
//   only its hash is stored.
// - Accepting adds the signed-in account (or brings a removed one back as the
//   same principal).
// - Removal (owners and admins; only an owner removes an owner; never the last
//   owner) ends access at once.

import { ApiError, makeToken, parseToken } from "@hitmeup/proto";
import { type Hash, isKind, type ServerDb, StoreError } from "@hitmeup/store";
import type { ProjectDb } from "@hitmeup/store/src/project/index.ts";
import {
  acceptInvite,
  activateSignupJoin,
  createInvite,
  inviteIssuerAccount,
  provisionalJoins,
  rank,
  removeMemberOnce,
  replayed,
  undoSignupJoin,
} from "@hitmeup/store/src/project/membership.ts";
import { listPrincipals, principalByAccount } from "@hitmeup/store/src/project/principals.ts";
import { accountById } from "@hitmeup/store/src/server/accounts.ts";
import {
  listProjects,
  project,
  projectMemberships,
  putMembership,
  removeMembership,
} from "@hitmeup/store/src/server/projects.ts";
import type { Context } from "hono";
import { z } from "zod";
import { accountCaller } from "../auth.ts";
import { jsonBody } from "../body.ts";
import { invalid, toApi } from "../errors.ts";
import { credentialsChanged, notify } from "../hub.ts";
import { idemKey, opRecord } from "../idem.ts";
import { getProjectDb, type Projects } from "../projects.ts";
import { hash, newSecret, rfc3339 } from "../secret.ts";
import { type AppState, now } from "../state.ts";
import { findMember, inProject, principalView } from "./projects.ts";

/** An invite lives this long. */
export const INVITE_TTL_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * Make server.db's membership index for `accountId` in `projectId` match the
 * project: an active person is listed, anyone else isn't. Each update reads
 * the project's CURRENT state, so updates in any order end right (the server
 * runs one request at a time here).
 */
export function syncMembership(
  server: ServerDb,
  db: ProjectDb,
  projectId: string,
  accountId: string,
): void {
  const p = principalByAccount(db, accountId);
  if (p !== null && p.removed_at === null) {
    putMembership(server, { account_id: accountId, project_id: projectId, principal_id: p.id });
  } else {
    removeMembership(server, accountId, projectId);
  }
}

/** What a start-up repair did: entries changed, and the projects it could not repair (each with why). */
export interface Repair {
  changed: number;
  failed: [string, ApiError][];
}

/**
 * At start: repair the membership index from the projects (a crash between a
 * project's commit and the index write leaves them apart), and undo sign-up
 * joins whose account was never made. One project failing doesn't stop the others.
 */
export function reconcileMemberships(server: ServerDb, ps: Projects, at: number): Repair {
  const r: Repair = { changed: 0, failed: [] };
  for (const p of listProjects(server)) {
    try {
      r.changed += reconcileProject(server, ps, p.id, at);
    } catch (e) {
      r.failed.push([p.id, toApi(e)]);
    }
  }
  return r;
}

function reconcileProject(server: ServerDb, ps: Projects, pid: string, at: number): number {
  let changed = 0;
  const db = getProjectDb(ps, pid);
  const indexed = projectMemberships(server, pid).map((m) => m.account_id);
  // Provisional sign-up joins left by a crash: without their account,
  // undone; with it, finished. Removed members are never provisional.
  for (const { id, account_id: a } of provisionalJoins(db)) {
    if (accountById(server, a) === null) changed += Number(undoSignupJoin(db, id, at));
    else {
      activateSignupJoin(db, id);
      changed += 1;
    }
  }
  const accounts = listPrincipals(db).flatMap((p) => (p.account_id === null ? [] : [p.account_id]));
  for (const a of indexed) if (!accounts.includes(a)) accounts.push(a);
  for (const a of accounts) {
    const p = principalByAccount(db, a);
    const active = p !== null && p.removed_at === null;
    if (active !== indexed.includes(a)) {
      syncMembership(server, db, pid, a);
      changed += 1;
    }
  }
  return changed;
}

const InviteReq = z.object({ role: z.string().nullable().default(null) });

/** `POST /v1/projects/{p}/invites`: create an invite (shown once). */
export async function invite(c: Context, st: AppState): Promise<Response> {
  const req = await jsonBody(c, InviteReq);
  const role = req.role ?? "member";
  if (rank(role) === 0) throw invalid("`role` is owner, admin or member.");
  const t = now(st);
  const base = st.config.public_url.replace(/\/+$/, "");
  const ip = inProject(c, st);
  const token = makeToken("invite", ip.project.id, newSecret());
  const expires = t + INVITE_TTL_MS;
  // The role cap is checked against the CURRENT role, in the write.
  try {
    createInvite(ip.db, hash(token), role, ip.me.id, expires, t);
  } catch (e) {
    if (isKind(e, "forbidden"))
      throw ApiError.scopeForbidden().withHint("An invite can't grant a role above your own.");
    throw e;
  }
  return c.json({ token, url: `${base}/invite/${token}`, role, expires_at: rfc3339(expires) }, 201);
}

/** The API error for an invite the store refused. */
export function inviteError(e: unknown): ApiError {
  if (isKind(e, "not_found")) {
    return new ApiError("invite.expired", "The invite is not valid on this server.").withHint(
      "Ask for a new invite link.",
    );
  }
  if (isKind(e, "invite_used")) {
    return new ApiError("invite.used", "The invite was used already.").withHint(
      "Each invite works once; ask for a new one.",
    );
  }
  if (isKind(e, "invite_expired")) {
    return new ApiError("invite.expired", "The invite expired.").withHint(
      "Invites live 7 days; ask for a new one.",
    );
  }
  if (isKind(e, "already_member")) return invalid("You are already a member of this project.");
  return toApi(e);
}

/** Whether an invite's issuer still has a usable server account: part of the issuer's current right to grant. */
export function issuerEnabled(server: ServerDb, db: ProjectDb, tokenHash: Hash): boolean {
  const a = inviteIssuerAccount(db, tokenHash);
  if (a === null) return false;
  const acc = accountById(server, a);
  return acc !== null && acc.disabled_at === null;
}

/** `POST /v1/invites/{token}/accept`: accept an invite as the signed-in account. */
export function accept(c: Context, st: AppState): Response {
  const who = accountCaller(c.req.raw.headers, st);
  const token = c.req.param("token") ?? "";
  const t = now(st);
  const parsed = parseToken(token);
  if (parsed?.kind !== "invite") throw inviteError(new StoreError({ kind: "not_found" }));
  const p = project(st.db, parsed.projectId);
  if (p === null || p.id !== parsed.projectId)
    throw inviteError(new StoreError({ kind: "not_found" }));
  const account = accountById(st.db, who.account_id);
  if (account === null) throw ApiError.authInvalid();
  const db = getProjectDb(st.projects, p.id);
  const tokenHash = hash(token);
  // A retry by the same account after success returns the same principal,
  // and repairs the index if it was left behind.
  const mine = principalByAccount(db, account.id);
  const retry = mine !== null && mine.removed_at === null;
  if (!retry && !issuerEnabled(st.db, db, tokenHash))
    throw inviteError(new StoreError({ kind: "invite_expired" }));
  let me: ReturnType<typeof acceptInvite>;
  try {
    me = acceptInvite(db, tokenHash, account.id, account.username, t);
  } catch (e) {
    throw inviteError(e);
  }
  syncMembership(st.db, db, p.id, account.id);
  return c.json({ project: { id: p.id, name: p.name }, principal: principalView(me) });
}

/** `DELETE /v1/projects/{p}/members/{id}`: access, deliveries, sessions and streams end at once; a person's agents pause. */
export function remove(c: Context, st: AppState): Response {
  const id = c.req.param("id") ?? "";
  const idem = idemKey(c.req.raw.headers, { remove: id });
  const t = now(st);
  const ip = inProject(c, st);
  const endpoint = `DELETE /v1/projects/${ip.project.id}/members/${id}`;
  const op = idem === null ? null : opRecord(idem, ip.me.id, endpoint, 204, "null", t);
  const status = (s: number) => new Response(null, { status: s >= 200 && s <= 599 ? s : 204 });
  // A retry answers before resolving the member, who is gone by now.
  if (op !== null) {
    const r = replayed(ip.db, op, t);
    if (r !== null) return status(r.status);
  }
  const target = findMember(ip, id);
  const once = removeMemberOnce(ip.db, ip.me.id, target.id, t, op);
  if ("replayed" in once) return status(once.replayed.status);
  if (target.account_id !== null) syncMembership(st.db, ip.db, ip.project.id, target.account_id);
  credentialsChanged(st.hub);
  notify(st.hub, ip.project.id);
  return c.body(null, 204);
}
