/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The caller's passkeys and recovery codes (hitmeup-server
// routes/account.rs): `GET /v1/me/passkeys`, `DELETE /v1/me/passkeys/{id}`,
// `POST /v1/me/recovery-codes`.

import { ApiError } from "@hitmeup/proto";
import { isKind } from "@hitmeup/store";
import { deletePasskey, listPasskeys } from "@hitmeup/store/src/server/passkeys.ts";
import {
  countUnusedRecoveryCodes,
  replaceRecoveryCodes,
} from "@hitmeup/store/src/server/tokens.ts";
import type { Context } from "hono";
import { accountCaller } from "../auth.ts";
import { newRecoveryCodes } from "../passkey/common.ts";
import { rfc3339 } from "../secret.ts";
import type { AppState } from "../state.ts";

/** `GET /v1/me/passkeys`: the caller's passkeys, oldest first, and the unused recovery codes. */
export function list(c: Context, st: AppState): Response {
  const who = accountCaller(c.req.raw.headers, st);
  const items = listPasskeys(st.db, who.account_id).map((p) => ({
    id: p.id,
    name: p.name,
    created_at: rfc3339(p.created_at),
    last_used_at: p.last_used_at === null ? null : rfc3339(p.last_used_at),
  }));
  return c.json({ items, unused_recovery_codes: countUnusedRecoveryCodes(st.db, who.account_id) });
}

/** `DELETE /v1/me/passkeys/{id}`: the last one stays while no unused recovery code remains. */
export function remove(c: Context, st: AppState): Response {
  const who = accountCaller(c.req.raw.headers, st);
  const id = c.req.param("id") ?? "";
  let gone: boolean;
  try {
    gone = deletePasskey(st.db, who.account_id, id);
  } catch (e) {
    if (!isKind(e, "last_passkey")) throw e;
    throw new ApiError(
      "auth.last_passkey",
      "This is the last passkey and no recovery code is left.",
    ).withHint("Add another passkey or issue new recovery codes first.");
  }
  if (!gone) throw ApiError.addressNotFound(`passkey ${id}`);
  return c.body(null, 204);
}

/** `POST /v1/me/recovery-codes`: replace the whole set; shown once, and a lost reply means calling again. */
export function newCodes(c: Context, st: AppState): Response {
  const who = accountCaller(c.req.raw.headers, st);
  const [codes, hashes] = newRecoveryCodes();
  replaceRecoveryCodes(st.db, who.account_id, hashes);
  return c.json({ recovery_codes: codes });
}
