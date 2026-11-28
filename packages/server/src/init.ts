/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// `hmud init` (hitmeup-server init.rs): create the data directory and
// `server.db`, and print a one-time setup link while the server has no owner.

import { mkdirSync } from "node:fs";
import { close } from "@hitmeup/store";
import { countAccounts } from "@hitmeup/store/src/server/accounts.ts";
import { openServer } from "@hitmeup/store/src/server/index.ts";
import { createSetupToken } from "@hitmeup/store/src/server/setup.ts";
import { type Config, serverDbPath } from "./config.ts";
import { hash, newSecret } from "./secret.ts";

/** Setup links stay valid for one hour. */
export const SETUP_TTL_MS = 60 * 60 * 1000;

/** What `init` did: an account exists and no link was made, or a new setup link (it holds the secret: show it once). */
export type InitOutcome = { kind: "already_done" } | { kind: "setup_link"; link: string };

/** Run `init` against `config` at time `now` (unix ms). */
export function init(config: Config, now: number): InitOutcome {
  mkdirSync(config.data_dir, { recursive: true });
  const db = openServer(serverDbPath(config));
  try {
    if (countAccounts(db) > 0) return { kind: "already_done" };
    const token = newSecret();
    createSetupToken(db, hash(token), now, now + SETUP_TTL_MS);
    return { kind: "setup_link", link: `${config.public_url}/setup/${token}` };
  } finally {
    close(db);
  }
}
