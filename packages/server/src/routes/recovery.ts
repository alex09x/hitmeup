/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Recovery and adding passkeys (hitmeup-server routes/recovery.rs).
// `POST /v1/auth/recovery` trades one recovery code for a recovery-scope
// session, which can only add a passkey. `POST /v1/me/passkeys/begin` and
// `/finish` add a passkey; finishing raises the session to full scope.

import { ApiError, ulid } from "@hitmeup/proto";
import { isKind } from "@hitmeup/store";
import { accountById, accountByUsername } from "@hitmeup/store/src/server/accounts.ts";
import {
  finishAddPasskey,
  peekCeremony,
  startRecovery,
} from "@hitmeup/store/src/server/auth-finish.ts";
import { insertCeremony } from "@hitmeup/store/src/server/ceremonies.ts";
import { listPasskeys } from "@hitmeup/store/src/server/passkeys.ts";
import type { Context } from "hono";
import { z } from "zod";
import { anyBrowserCaller } from "../auth.ts";
import { jsonBody } from "../body.ts";
import { ceremonyCookie } from "../cookies.ts";
import { hit } from "../limiter.ts";
import {
  ceremonyStep,
  newCeremony,
  newSession,
  nonceHash,
  parseState,
  recoveryHash,
  sessionOn,
  userAgent,
  usernameKey,
  withCookies,
} from "../passkey/common.ts";
import { idBytes, toStored } from "../passkey/convert.ts";
import { finishRegistration, type RegState, registrationOptions } from "../passkey/webauthn.ts";
import { type AppState, now } from "../state.ts";

const rejected = () =>
  ApiError.authInvalid().withHint(
    "Check the username and the code; each recovery code works once.",
  );

const RecoveryReq = z.object({ username: z.string(), code: z.string() });
const FinishReq = z.object({
  ceremony_id: z.string(),
  credential: z.looseObject({}),
  name: z.string().nullish(),
});

interface AddState {
  reg: RegState;
}

/** `POST /v1/auth/recovery`: burn a recovery code and start a recovery-scope session. */
export async function recover(c: Context, st: AppState): Promise<Response> {
  const body = await jsonBody(c, RecoveryReq);
  const username = usernameKey(body.username);
  if (username === null) throw rejected();
  hit(st.limits.recovery, username, now(st));
  const a = accountByUsername(st.db, username);
  if (a === null) throw rejected();
  const fresh = newSession(st, a.id, "recovery", userAgent(c.req.raw.headers));
  try {
    startRecovery(st.db, recoveryHash(body.code), now(st), fresh.device, fresh.session);
  } catch (e) {
    if (isKind(e, "not_found") || isKind(e, "device_unavailable")) throw rejected();
    throw e;
  }
  return withCookies(c.body(null, 204), fresh.cookies);
}

/** `POST /v1/me/passkeys/begin`: start adding a passkey to the session's account. */
export async function begin(c: Context, st: AppState): Promise<Response> {
  const who = anyBrowserCaller(c.req.raw.headers, st);
  const account = accountById(st.db, who.account_id);
  if (account === null) throw ApiError.authInvalid();
  const stored = listPasskeys(st.db, account.id).map((k) => k.credential);
  const [options, reg] = await registrationOptions(
    st,
    account.id,
    account.username,
    account.display_name,
    stored,
  );
  const state: AddState = { reg };
  const [row, nonce] = newCeremony(st, "add_passkey", state, null, account.id);
  insertCeremony(st.db, row);
  return withCookies(c.json({ ceremony_id: row.id, options }), [ceremonyCookie(st.config, nonce)]);
}

/** `POST /v1/me/passkeys/finish`: verify and store the new passkey; the session becomes full scope. */
export async function finish(c: Context, st: AppState): Promise<Response> {
  const who = anyBrowserCaller(c.req.raw.headers, st);
  const body = await jsonBody(c, FinishReq);
  const nonce_hash = nonceHash(c.req.raw.headers, st);
  const t = now(st);
  const key = {
    id: body.ceremony_id,
    purpose: "add_passkey" as const,
    nonce_hash,
    setup_token_hash: null,
    invite_ref: null,
    account_id: who.account_id,
  };
  const state = parseState<AddState>(ceremonyStep(() => peekCeremony(st.db, key, t)));
  const reg = await finishRegistration(st, body.credential, state.reg);
  const given = body.name ?? "";
  const name = [...(given.trim() === "" ? "passkey" : given)].slice(0, 64).join("");
  const passkey = {
    id: ulid(),
    account_id: who.account_id,
    credential_id: idBytes(reg.id),
    credential: toStored(reg),
    name,
    created_at: t,
    last_used_at: null,
  };
  // Rotate: the (often recovery-scope) session is replaced by a fresh
  // full-scope one on the same browser device.
  const [fresh, cookies] = sessionOn(st, who.account_id, who.device_id, "full");
  ceremonyStep(() => finishAddPasskey(st.db, key, t, passkey, who.session_hash, fresh));
  return withCookies(c.body(null, 204), cookies);
}
