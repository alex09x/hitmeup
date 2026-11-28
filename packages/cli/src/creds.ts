/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Where `hmu` keeps its login: `<config dir>/credentials.json`, mode 0600
// (crates/hmu/src/creds.rs). The config dir is $HMU_CONFIG_DIR, else
// $XDG_CONFIG_HOME/hmu, else ~/.config/hmu.

import { join } from "node:path";
import { files } from "@hitmeup/client";
import { z } from "zod";

const FILE = "credentials.json";

/** A saved login. */
export const Credentials = z.object({
  /** Server origin. */
  server: z.string(),
  /** Bearer token (secret). */
  token: z.string(),
  /** The device the token belongs to. */
  device_id: z.string(),
  /** Username, for messages. */
  username: z.string(),
  /** Extra root CA used for this server. */
  ca_file: z.string().optional(),
});
export type Credentials = z.infer<typeof Credentials>;

/** The default config directory from the environment. */
export function defaultDir(env: (name: string) => string | undefined): string {
  const own = env("HMU_CONFIG_DIR");
  if (own !== undefined) return own;
  const xdg = env("XDG_CONFIG_HOME");
  if (xdg) return join(xdg, "hmu");
  return join(env("HOME") ?? env("USERPROFILE") ?? ".", ".config", "hmu");
}

/** The saved login, if any. */
export function load(dir: string): Credentials | undefined {
  const v = files.loadJson(dir, FILE);
  if (v === undefined) return undefined;
  const c = Credentials.safeParse(v);
  if (!c.success) throw new Error(`${join(dir, FILE)} is damaged: ${c.error.message}`);
  return c.data;
}

/** Save atomically with owner-only permissions; the last of concurrent saves wins whole. */
export function save(dir: string, c: Credentials): void {
  files.save(dir, FILE, JSON.stringify(c, null, 2));
}

/** Forget the saved login. */
export function remove(dir: string): void {
  files.remove(dir, FILE);
}
