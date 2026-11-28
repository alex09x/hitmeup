/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// API v1 reply shapes the client reads (crates/hitmeup-client/src/types.rs).
// Unknown fields are dropped, as serde ignores them.

import { z } from "zod";

export const Account = z.object({
  id: z.string(),
  username: z.string(),
  display_name: z.string(),
  /** RFC 3339. */
  created_at: z.string(),
});
export const Device = z.object({
  id: z.string(),
  name: z.string(),
  /** Client software. */
  client: z.string(),
  /** `cli`, `desktop` or `browser`. */
  kind: z.string(),
  created_at: z.string(),
  last_seen_at: z.string().nullable(),
  /** Whether this is the calling device. */
  current: z.boolean(),
});
/** A project membership: the account's principal in the project. */
export const Project = z.object({ id: z.string(), name: z.string(), principal_id: z.string() });
/** `GET /v1/me`. */
export const Me = z.object({ account: Account, device: Device, projects: z.array(Project) });
export const Devices = z.object({ items: z.array(Device) });
/** A finished device-code login. The token is shown only this once. */
export const Login = z.object({ token: z.string(), device: Device, account: Account });

export type Account = z.infer<typeof Account>;
export type Device = z.infer<typeof Device>;
export type Project = z.infer<typeof Project>;
export type Me = z.infer<typeof Me>;
export type Login = z.infer<typeof Login>;

const PLAIN = /[A-Za-z0-9\-_.~]/;

/** Percent-encode one path segment (`#ops` as `%23ops`), byte by byte as Rust does. */
export function segment(s: string): string {
  let out = "";
  for (const b of new TextEncoder().encode(s)) {
    const c = String.fromCharCode(b);
    out += PLAIN.test(c) ? c : `%${b.toString(16).toUpperCase().padStart(2, "0")}`;
  }
  return out;
}
