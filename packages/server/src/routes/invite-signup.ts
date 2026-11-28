/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A new person joins from an invite (hitmeup-server routes/invite_signup.rs):
// `POST /v1/invites/{token}/passkey/begin` and `/finish` create the account
// with its first passkey (and recovery codes, shown once), sign the browser
// in, and accept the invite.
//
// - `begin` checks the invite (unused, unexpired, issuer still allowed) and
//   that the username is free, then starts a registration bound to this
//   invite and this browser.
// - `finish` first joins the project with the invite (its one-time grant is
//   consumed there, so a used, revoked or expired invite makes no account),
//   then creates the account in one server.db transaction and signs it in.
//   If the account can't be made, the join is undone.

import { ApiError, parseToken } from "@hitmeup/proto";
import { isKind, StoreError } from "@hitmeup/store";
import {
  activateSignupJoin,
  checkInvite,
  reserveSignupJoin,
  undoSignupJoin,
} from "@hitmeup/store/src/project/membership.ts";
import { principal as principalById } from "@hitmeup/store/src/project/principals.ts";
import { accountById, accountByUsername } from "@hitmeup/store/src/server/accounts.ts";
import { peekCeremony } from "@hitmeup/store/src/server/auth-finish.ts";
import { insertBrowserSession } from "@hitmeup/store/src/server/browser-sessions.ts";
import { insertCeremony } from "@hitmeup/store/src/server/ceremonies.ts";
import { createDevice } from "@hitmeup/store/src/server/devices.ts";
import { project as projectById } from "@hitmeup/store/src/server/projects.ts";
import { completeInviteSignup } from "@hitmeup/store/src/server/setup.ts";
import type { Context } from "hono";
import { jsonBody } from "../body.ts";
import { ceremonyCookie } from "../cookies.ts";
import { hit } from "../limiter.ts";
import {
  ceremonyStep,
  newCeremony,
  newSession,
  nonceHash,
  parseState,
  storeErr,
  userAgent,
  withCookies,
} from "../passkey/common.ts";
import { getProjectDb } from "../projects.ts";
import { hash } from "../secret.ts";
import { type AppState, now } from "../state.ts";
import { accountView } from "../views.ts";
import { inviteError, issuerEnabled, syncMembership } from "./membership.ts";
import { principalView } from "./projects.ts";
import {
  BeginReq,
  FinishReq,
  type NewAccountState,
  newAccount,
  newAccountNames,
  newAccountOptions,
} from "./setup.ts";

const notFound = () => inviteError(new StoreError({ kind: "not_found" }));

/** The project of an invite token and the reference a ceremony is bound to (the token's hash in hex, never the token). */
function inviteOf(token: string): [string, string] {
  const parsed = parseToken(token);
  if (parsed?.kind !== "invite") throw notFound();
  return [parsed.projectId, Buffer.from(hash(token)).toString("hex")];
}

const nameTaken = () =>
  new ApiError("name.taken", "That username is taken on this server.").withHint(
    "Choose another username, or sign in and accept the invite.",
  );

/** The project database of an invite's project, and its hash; `invite.expired` when the issuer may no longer grant it. */
function invited(st: AppState, pid: string, token: string) {
  const p = projectById(st.db, pid);
  if (p === null || p.id !== pid) throw notFound();
  const db = getProjectDb(st.projects, p.id);
  const tokenHash = hash(token);
  return { p, db, tokenHash };
}

/** `POST /v1/invites/{token}/passkey/begin`: start registering a new person's first passkey for an invite. */
export async function begin(c: Context, st: AppState): Promise<Response> {
  const token = c.req.param("token") ?? "";
  const [username, display] = newAccountNames(await jsonBody(c, BeginReq));
  hit(st.limits.begins, "invite", now(st));
  const [pid, inviteRef] = inviteOf(token);
  const { db, tokenHash } = invited(st, pid, token);
  try {
    checkInvite(db, tokenHash, now(st));
  } catch (e) {
    throw inviteError(e);
  }
  if (!issuerEnabled(st.db, db, tokenHash))
    throw inviteError(new StoreError({ kind: "invite_expired" }));
  if (accountByUsername(st.db, username) !== null) throw nameTaken();
  const [options, state] = await newAccountOptions(st, username, display);
  const [row, nonce] = newCeremony(st, "invite", state, null, null);
  row.invite_ref = inviteRef;
  insertCeremony(st.db, row);
  return withCookies(c.json({ ceremony_id: row.id, options }), [ceremonyCookie(st.config, nonce)]);
}

/** `POST /v1/invites/{token}/passkey/finish`: verify the passkey, create the account (signed in), accept the invite. */
export async function finish(c: Context, st: AppState): Promise<Response> {
  const token = c.req.param("token") ?? "";
  const body = await jsonBody(c, FinishReq);
  const [pid, inviteRef] = inviteOf(token);
  const nonce_hash = nonceHash(c.req.raw.headers, st);
  const t = now(st);
  const key = {
    id: body.ceremony_id,
    purpose: "invite" as const,
    nonce_hash,
    setup_token_hash: null,
    invite_ref: inviteRef,
    account_id: null,
  };
  const state = parseState<NewAccountState>(ceremonyStep(() => peekCeremony(st.db, key, t)));
  const made = await newAccount(st, body.credential, state, t);
  const { account } = made;
  const fresh = newSession(st, account.id, "full", userAgent(c.req.raw.headers));
  // The join is the commit of the invite's one-time grant, so it comes
  // FIRST: a used, revoked or expired invite (or an issuer who may no longer
  // grant it) refuses here and no account is made. The principal is bound
  // to the account id the ceremony reserved, and stays PROVISIONAL (not a
  // member: no deliveries, seats or counts) until the account exists.
  const { p, db, tokenHash } = invited(st, pid, token);
  if (!issuerEnabled(st.db, db, tokenHash))
    throw inviteError(new StoreError({ kind: "invite_expired" }));
  let me: ReturnType<typeof reserveSignupJoin>;
  try {
    me = reserveSignupJoin(db, tokenHash, account.id, account.username, t);
  } catch (e) {
    throw inviteError(e);
  }
  // Then the account, signed in, and the join made a membership. If the
  // account can't be made (the username was taken meanwhile, the ceremony
  // used twice), the provisional join is undone and the invite is free again.
  try {
    completeInviteSignup(st.db, inviteRef, { id: body.ceremony_id, nonce_hash }, t, made);
  } catch (e) {
    // A second finish of the same ceremony fails here while the first one's
    // account exists: its join stays.
    if (accountById(st.db, account.id) === null) undoSignupJoin(db, me.id, t);
    if (isKind(e, "name_taken")) throw nameTaken();
    throw storeErr(e);
  }
  createDevice(st.db, fresh.device);
  insertBrowserSession(st.db, fresh.session);
  activateSignupJoin(db, me.id);
  syncMembership(st.db, db, p.id, account.id);
  const joined = principalById(db, me.id) ?? me;
  return withCookies(
    c.json({
      account: accountView(account),
      recovery_codes: made.codes,
      joined: { project: { id: p.id, name: p.name }, principal: principalView(joined) },
    }),
    fresh.cookies,
  );
}
