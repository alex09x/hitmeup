/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// First-run setup (hitmeup-server routes/setup.rs):
// `POST /v1/setup/{token}/passkey/begin` and `/finish` create the owner
// account with its first passkey.

import { ApiError, ulid } from "@hitmeup/proto";
import { isKind } from "@hitmeup/store";
import { peekCeremony, setupTokenUsable } from "@hitmeup/store/src/server/auth-finish.ts";
import { insertBrowserSession } from "@hitmeup/store/src/server/browser-sessions.ts";
import { insertCeremony } from "@hitmeup/store/src/server/ceremonies.ts";
import { createDevice } from "@hitmeup/store/src/server/devices.ts";
import { completeSetup } from "@hitmeup/store/src/server/setup.ts";
import type { Context } from "hono";
import { z } from "zod";
import { jsonBody } from "../body.ts";
import { ceremonyCookie } from "../cookies.ts";
import { hit } from "../limiter.ts";
import {
  ceremonyStep,
  displayName,
  newCeremony,
  newRecoveryCodes,
  newSession,
  newUsername,
  nonceHash,
  parseState,
  storeErr,
  userAgent,
  withCookies,
} from "../passkey/common.ts";
import { idBytes, toStored } from "../passkey/convert.ts";
import { finishRegistration, type RegState, registrationOptions } from "../passkey/webauthn.ts";
import { hash } from "../secret.ts";
import { type AppState, now } from "../state.ts";
import { accountView } from "../views.ts";
import { alreadyDone, setupGuard } from "./pages.ts";

/** Body of the `begin` of a new account (setup and invite signup). */
export const BeginReq = z.object({
  username: z.string(),
  display_name: z.string().nullish(),
});

/** Body of the `finish` of a new account. */
export const FinishReq = z.object({
  ceremony_id: z.string(),
  credential: z.looseObject({}),
});

/** What a new-account ceremony keeps until it finishes. */
export interface NewAccountState {
  reg: RegState;
  account_id: string;
  username: string;
  display_name: string;
}

const badToken = () =>
  new ApiError("auth.invalid", "The setup link is unknown, expired or used.").withHint(
    "Run `hmud init` on the server for a new link.",
  );

/** The checked username and display name of a new-account `begin` body. */
export function newAccountNames(body: z.infer<typeof BeginReq>): [string, string] {
  const username = newUsername(body.username);
  return [username, displayName(body.display_name, username)];
}

/** Registration options for a new account, and what its ceremony keeps. */
export async function newAccountOptions(
  st: AppState,
  username: string,
  display_name: string,
): Promise<[Record<string, unknown>, NewAccountState]> {
  const account_id = ulid();
  const [options, reg] = await registrationOptions(st, account_id, username, display_name, []);
  return [options, { reg, account_id, username, display_name }];
}

/** `POST /v1/setup/{token}/passkey/begin`: start registering the owner's first passkey. */
export async function begin(c: Context, st: AppState): Promise<Response> {
  const [username, display] = newAccountNames(await jsonBody(c, BeginReq));
  hit(st.limits.begins, "setup", now(st));
  const tokenHash = hash(c.req.param("token") ?? "");
  setupGuard(st.db);
  if (!setupTokenUsable(st.db, tokenHash, now(st))) throw badToken();
  const [options, state] = await newAccountOptions(st, username, display);
  const [row, nonce] = newCeremony(st, "setup", state, tokenHash, null);
  insertCeremony(st.db, row);
  return withCookies(c.json({ ceremony_id: row.id, options }), [ceremonyCookie(st.config, nonce)]);
}

/** `POST /v1/setup/{token}/passkey/finish`: verify the passkey and create the owner, atomically. */
export async function finish(c: Context, st: AppState): Promise<Response> {
  const body = await jsonBody(c, FinishReq);
  const nonce_hash = nonceHash(c.req.raw.headers, st);
  const tokenHash = hash(c.req.param("token") ?? "");
  const t = now(st);
  setupGuard(st.db);
  const key = {
    id: body.ceremony_id,
    purpose: "setup" as const,
    nonce_hash,
    setup_token_hash: tokenHash,
    invite_ref: null,
    account_id: null,
  };
  const raw = ceremonyStep(() => peekCeremony(st.db, key, t));
  const state = parseState<NewAccountState>(raw);
  const made = await newAccount(st, body.credential, state, t);
  const { account } = made;
  const fresh = newSession(st, account.id, "full", userAgent(c.req.raw.headers));
  try {
    completeSetup(st.db, tokenHash, { id: body.ceremony_id, nonce_hash }, t, made);
  } catch (e) {
    if (isKind(e, "setup_already_done")) throw alreadyDone();
    if (isKind(e, "setup_token_invalid")) throw badToken();
    throw storeErr(e);
  }
  // The owner exists now; if signing in fails here, a normal login works.
  createDevice(st.db, fresh.device);
  insertBrowserSession(st.db, fresh.session);
  return withCookies(
    c.json({ account: accountView(account), recovery_codes: made.codes }),
    fresh.cookies,
  );
}

/** Verify a new account's registration: the account, its first passkey and its recovery codes (shown once) with their hashes. */
export async function newAccount(
  st: AppState,
  credential: unknown,
  state: NewAccountState,
  t: number,
) {
  const reg = await finishRegistration(st, credential, state.reg);
  const account = {
    id: state.account_id,
    username: state.username,
    display_name: state.display_name,
    created_at: t,
    disabled_at: null,
  };
  const passkey = {
    id: ulid(),
    account_id: account.id,
    credential_id: idBytes(reg.id),
    credential: toStored(reg),
    name: "first passkey",
    created_at: t,
    last_used_at: t,
  };
  const [codes, recovery] = newRecoveryCodes();
  return { account, passkey, recovery, codes };
}
