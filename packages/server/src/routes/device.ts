/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Device-code login (hitmeup-server routes/device.rs): `POST /v1/auth/device`
// issues a code, `/token` polls it and gives the token once, `/decision`
// approves or denies it from a signed-in browser.

import { ApiError, type ErrorCode, ulid } from "@hitmeup/proto";
import { isKind } from "@hitmeup/store";
import { accountById } from "@hitmeup/store/src/server/accounts.ts";
import {
  consumeDeviceCode,
  createDeviceCode,
  decideDeviceCode,
  pollDeviceCode,
  userCodeExpiresAt,
} from "@hitmeup/store/src/server/device-codes.ts";
import type { Context } from "hono";
import { z } from "zod";
import { browserCaller } from "../auth.ts";
import { jsonBody } from "../body.ts";
import { internal, invalid } from "../errors.ts";
import { hit } from "../limiter.ts";
import { displayUserCode, hash, newSecret, newUserCode, normalizeUserCode } from "../secret.ts";
import { type AppState, now } from "../state.ts";
import { accountView, deviceView } from "../views.ts";

/** Lifetime of a device code. */
export const CODE_TTL_MS = 10 * 60 * 1000;
/** First polling interval. */
export const INTERVAL_S = 5;

const StartReq = z.object({
  /** Client software, e.g. `hmu/0.1.0`. */
  client: z.string(),
  /** Name for the new device, e.g. the host name. */
  device_name: z.string(),
  /** `cli` (the default) or `desktop`: the kind of the device it makes. */
  kind: z.string().default("cli"),
});

/** `field` holds 1 to `max` characters, none a control character. */
function checkLen(field: string, v: string, max: number): void {
  const chars = [...v];
  // biome-ignore lint/suspicious/noControlCharactersInRegex: Rust's char::is_control is exactly these ranges.
  const control = chars.some((ch) => /[\u{0}-\u{1f}\u{7f}-\u{9f}]/u.test(ch));
  if (chars.length === 0 || chars.length > max || control) {
    throw invalid(`\`${field}\` must be 1-${max} printable characters.`);
  }
}

/** `POST /v1/auth/device`: start a login, with a device code and a user code. */
export async function start(c: Context, st: AppState): Promise<Response> {
  const req = await jsonBody(c, StartReq);
  checkLen("client", req.client, 64);
  checkLen("device_name", req.device_name, 64);
  // Browser devices come only from a browser sign-in.
  if (req.kind !== "cli" && req.kind !== "desktop")
    throw invalid("`kind` must be `cli` or `desktop`.");
  const deviceCode = newSecret();
  const codeHash = hash(deviceCode);
  const t = now(st);
  // user_code is UNIQUE; a collision in 32^8 is rare, so retry a few times.
  let userCode: string | null = null;
  let last: unknown = null;
  for (let i = 0; i < 3 && userCode === null; i += 1) {
    const candidate = newUserCode();
    try {
      createDeviceCode(st.db, {
        device_code_hash: codeHash,
        user_code: candidate,
        client: req.client,
        device_name: req.device_name,
        kind: req.kind,
        created_at: t,
        expires_at: t + CODE_TTL_MS,
        interval_s: INTERVAL_S,
      });
      userCode = candidate;
    } catch (e) {
      last = e;
    }
  }
  if (userCode === null) throw internal(last);
  const shown = displayUserCode(userCode);
  return c.json({
    device_code: deviceCode,
    user_code: shown,
    verification_url: `${st.config.public_url}/device?code=${shown}`,
    interval_s: INTERVAL_S,
    expires_in_s: CODE_TTL_MS / 1000,
  });
}

const err = (code: ErrorCode, msg: string) => new ApiError(code, msg);

const consumed = () =>
  err("auth.consumed", "The code was already used or decided.").withHint(
    "Start the login again to get a new code.",
  );

const TokenReq = z.object({ device_code: z.string() });

/** `POST /v1/auth/device/token`: poll a device code; on approval the token, exactly once. */
export async function token(c: Context, st: AppState): Promise<Response> {
  const req = await jsonBody(c, TokenReq);
  const codeHash = hash(req.device_code);
  const t = now(st);
  const secret = newSecret();
  let polled: ReturnType<typeof pollDeviceCode>;
  try {
    polled = pollDeviceCode(st.db, codeHash, t);
  } catch (e) {
    if (isKind(e, "not_found")) throw ApiError.authInvalid();
    throw e;
  }
  // The interval in force after this poll; it only ever grows.
  const wait = Math.max(polled.interval_s, 1);
  switch (polled.state) {
    case "pending":
      throw err("auth.pending", "Waiting for approval.")
        .retryAfter(wait)
        .withHint("Poll again after retry_after_s seconds.");
    case "slow_down":
      throw err("auth.slow_down", "Polling too fast.")
        .retryAfter(wait)
        .withHint("The interval grew; poll again after retry_after_s seconds.");
    case "denied":
      throw err("auth.denied", "The login was denied.");
    case "expired":
      throw err("auth.expired", "The code expired.").withHint("Start the login again.");
    case "consumed":
      throw consumed();
    case "approved":
      break;
  }
  let device: ReturnType<typeof consumeDeviceCode>;
  try {
    // Name, client and kind come from the code.
    device = consumeDeviceCode(st.db, codeHash, t, { id: ulid(), name: "" }, hash(secret));
  } catch (e) {
    if (isKind(e, "device_code_state")) throw consumed();
    throw e;
  }
  const account = accountById(st.db, device.account_id);
  if (account === null) throw internal("approved by a missing account");
  return c.json({
    token: secret,
    device: deviceView(device, device.id),
    account: accountView(account),
  });
}

const DecisionReq = z.object({
  /** The code shown on the device, with or without the dash. */
  user_code: z.string(),
  /** `approve` or `deny`. */
  decision: z.string(),
});

/** `POST /v1/auth/device/decision`: approve or deny a pending code from a signed-in browser. */
export async function decision(c: Context, st: AppState): Promise<Response> {
  const who = browserCaller(c.req.raw.headers, st);
  const req = await jsonBody(c, DecisionReq);
  if (req.decision !== "approve" && req.decision !== "deny") {
    throw invalid("`decision` must be `approve` or `deny`.");
  }
  const t = now(st);
  // Limits guessing codes from one signed-in browser.
  hit(st.limits.decisions, who.device_id, t);
  const code = normalizeUserCode(req.user_code);
  try {
    decideDeviceCode(st.db, code, req.decision === "approve", who.account_id, t);
  } catch (e) {
    if (!isKind(e, "device_code_state")) throw e;
    const exp = userCodeExpiresAt(st.db, code);
    if (exp !== null && exp <= t) {
      throw err("auth.expired", "The code expired.").withHint(
        "Start the login on the device again.",
      );
    }
    throw consumed();
  }
  return c.body(null, 204);
}
