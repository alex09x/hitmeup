/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Browser sign-in with a passkey (hitmeup-server routes/login.rs):
// `POST /v1/auth/passkey/begin`, `/finish`, and `POST /v1/auth/logout`.

import { ApiError } from "@hitmeup/proto";
import { accountById, accountByUsername } from "@hitmeup/store/src/server/accounts.ts";
import { finishLogin, peekCeremony } from "@hitmeup/store/src/server/auth-finish.ts";
import { insertCeremony } from "@hitmeup/store/src/server/ceremonies.ts";
import { revokeDevice } from "@hitmeup/store/src/server/devices.ts";
import { listPasskeys } from "@hitmeup/store/src/server/passkeys.ts";
import type { Context } from "hono";
import { z } from "zod";
import { anyBrowserCaller } from "../auth.ts";
import { jsonBody } from "../body.ts";
import { ceremonyCookie, clearAll } from "../cookies.ts";
import { credentialsChanged } from "../hub.ts";
import { hit } from "../limiter.ts";
import {
  ceremonyStep,
  challengeInvalid,
  newCeremony,
  newSession,
  nonceHash,
  parseState,
  userAgent,
  usernameKey,
  withCookies,
} from "../passkey/common.ts";
import { fromStored, updated } from "../passkey/convert.ts";
import {
  type AuthState,
  assertedId,
  authenticationOptions,
  finishAuthentication,
} from "../passkey/webauthn.ts";
import { type AppState, now } from "../state.ts";
import { accountView } from "../views.ts";

const unknownUser = () =>
  ApiError.authInvalid().withHint("Check the username; a new server needs `hmud init` first.");

const BeginReq = z.object({ username: z.string() });
const FinishReq = z.object({ ceremony_id: z.string(), credential: z.looseObject({}) });

interface LoginState {
  auth: AuthState;
  account_id: string;
}

/** `POST /v1/auth/passkey/begin`: start a passkey sign-in for `username`. */
export async function begin(c: Context, st: AppState): Promise<Response> {
  const body = await jsonBody(c, BeginReq);
  const username = usernameKey(body.username);
  if (username === null) throw unknownUser();
  hit(st.limits.begins, `login:${username}`, now(st));
  const a = accountByUsername(st.db, username);
  if (a === null || a.disabled_at !== null) throw unknownUser();
  const made = await authenticationOptions(
    st,
    listPasskeys(st.db, a.id).map((k) => k.credential),
  );
  if (made === null) throw unknownUser();
  const [options, auth] = made;
  const state: LoginState = { auth, account_id: a.id };
  const [row, nonce] = newCeremony(st, "login", state, null, null);
  insertCeremony(st.db, row);
  return withCookies(c.json({ ceremony_id: row.id, options }), [ceremonyCookie(st.config, nonce)]);
}

/** `POST /v1/auth/passkey/finish`: verify the assertion; consume the ceremony, update the passkey and sign in, in one transaction. */
export async function finish(c: Context, st: AppState): Promise<Response> {
  const body = await jsonBody(c, FinishReq);
  const nonce_hash = nonceHash(c.req.raw.headers, st);
  const t = now(st);
  const key = {
    id: body.ceremony_id,
    purpose: "login" as const,
    nonce_hash,
    setup_token_hash: null,
    invite_ref: null,
    account_id: null,
  };
  const state = parseState<LoginState>(ceremonyStep(() => peekCeremony(st.db, key, t)));
  const used = assertedId(body.credential);
  const row = listPasskeys(st.db, state.account_id).find((k) => {
    try {
      return fromStored(k.credential).id === used;
    } catch {
      return false;
    }
  });
  // A passkey the account does not have fails verification, as in webauthn-rs.
  if (row === undefined) throw challengeInvalid("a passkey the account does not have");
  const result = await finishAuthentication(
    st,
    body.credential,
    state.auth,
    fromStored(row.credential),
  );
  const fresh = newSession(st, state.account_id, "full", userAgent(c.req.raw.headers));
  ceremonyStep(() =>
    finishLogin(
      st.db,
      key,
      t,
      { id: row.id, credential: updated(row.credential, result.counter, result.backedUp) },
      fresh.device,
      fresh.session,
    ),
  );
  const account = accountById(st.db, state.account_id);
  if (account === null) throw new Error("account vanished");
  return withCookies(c.json({ account: accountView(account) }), fresh.cookies);
}

/** `POST /v1/auth/logout`: end the browser session and revoke its browser device. */
export function logout(c: Context, st: AppState): Response {
  const who = anyBrowserCaller(c.req.raw.headers, st);
  revokeDevice(st.db, who.device_id, now(st));
  credentialsChanged(st.hub);
  return withCookies(c.body(null, 204), clearAll(st.config));
}
