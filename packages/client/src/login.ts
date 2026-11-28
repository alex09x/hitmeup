/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Device-code login: start, then poll at the interval the server gives
// (crates/hitmeup-client/src/login.rs).

import { z } from "zod";
import type { Client } from "./client.ts";
import { ClientError } from "./error.ts";
import { Login } from "./types.ts";

/** A started login: show `user_code` and `verification_url` to the person. */
export const LoginStart = z.object({
  /** Secret polling code; never show it. */
  device_code: z.string(),
  /** `XXXX-XXXX`, shown to the person. */
  user_code: z.string(),
  /** Page where the person approves. */
  verification_url: z.string(),
  /** First polling interval, seconds. */
  interval_s: z.number().int().min(0),
  /** Lifetime of the code, seconds. */
  expires_in_s: z.number().int().min(0),
});
export type LoginStart = z.infer<typeof LoginStart>;

/** One poll's outcome: wait this many milliseconds, or the login with its token (issued once). */
export type Poll =
  | { kind: "pending"; waitMs: number }
  | { kind: "slow_down"; waitMs: number }
  | { kind: "done"; login: Login };

/** The kind of device a device-code login makes. */
export type DeviceKind = "cli" | "desktop";

/** `POST /v1/auth/device`. */
export async function startLogin(
  c: Client,
  deviceName: string,
  kind: DeviceKind = "cli",
): Promise<LoginStart> {
  const body = { client: c.clientName, device_name: deviceName, kind };
  const v = await c.call("POST", "/v1/auth/device", { body, schema: LoginStart });
  if (v === undefined) throw ClientError.protocol("empty reply to /v1/auth/device");
  return v;
}

const waitMs = (retryAfterS: number | null) => Math.max(retryAfterS ?? 5, 1) * 1000;

/** `POST /v1/auth/device/token` once. Denied, expired and consumed codes throw. */
export async function pollLogin(c: Client, deviceCode: string): Promise<Poll> {
  try {
    const body = { device_code: deviceCode };
    const login = await c.call("POST", "/v1/auth/device/token", { body, schema: Login });
    if (login === undefined) throw ClientError.protocol("empty token reply");
    return { kind: "done", login };
  } catch (e) {
    const s = e instanceof ClientError ? e.server : undefined;
    if (s?.code === "auth.pending") return { kind: "pending", waitMs: waitMs(s.retry_after_s) };
    if (s?.code === "auth.slow_down") return { kind: "slow_down", waitMs: waitMs(s.retry_after_s) };
    throw e;
  }
}

/** Real time; tests and UIs pass their own. */
export const realSleep = (ms: number) => Bun.sleep(ms);

/** Poll until the login is approved, denied or expired, waiting exactly the delay the server gives. */
export async function finishLogin(
  c: Client,
  start: LoginStart,
  sleep: (ms: number) => Promise<void> = realSleep,
): Promise<Login> {
  let delay = Math.max(start.interval_s, 1) * 1000;
  for (;;) {
    await sleep(delay);
    const p = await pollLogin(c, start.device_code);
    if (p.kind === "done") return p.login;
    delay = p.waitMs;
  }
}
