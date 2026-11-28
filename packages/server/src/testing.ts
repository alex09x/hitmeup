/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A real hmud for the tests of other packages (hitmeup-server testing.rs):
// it listens on 127.0.0.1 on a free port with a fresh data folder, and makes
// accounts and approves device codes without a browser or a passkey. For
// tests only: nothing in the server imports it.

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ulid } from "@hitmeup/proto";
import { close } from "@hitmeup/store";
import { type Account, createAccount } from "@hitmeup/store/src/server/accounts.ts";
import { decideDeviceCode } from "@hitmeup/store/src/server/device-codes.ts";
import { openServer } from "@hitmeup/store/src/server/index.ts";
import { router } from "./app.ts";
import { systemClock } from "./clock.ts";
import { DEFAULT_CONFIG } from "./config.ts";
import { closeAll } from "./projects.ts";
import { normalizeUserCode } from "./secret.ts";
import { type AppState, newState, now } from "./state.ts";
import { websocket } from "./stream-socket.ts";

/** A running test server. */
export interface TestHmud {
  /** `http://127.0.0.1:<port>`, also the server's public URL. */
  url: string;
  /** Its data folder, removed by `stop`. */
  dataDir: string;
  state: AppState;
  /** Create an account (`display_name` = `username`). */
  createAccount(username: string): Account;
  /** Approve a pending device code (as typed, dashes optional) as `accountId`, as the browser decision does. */
  approve(userCode: string, accountId: string): void;
  /** Deny a pending device code as `accountId`. */
  deny(userCode: string, accountId: string): void;
  /** Stop listening, close the databases and remove the data folder. */
  stop(): Promise<void>;
}

/** Start hmud on 127.0.0.1:0 with a fresh data folder and the system clock. */
export function startTestHmud(): TestHmud {
  const dataDir = mkdtempSync(join(tmpdir(), "hmud-e2e-"));
  let app: ReturnType<typeof router> | null = null;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: (req, s) =>
      app === null ? new Response("starting", { status: 503 }) : app.fetch(req, s),
    websocket,
    idleTimeout: 0,
  });
  const url = `http://127.0.0.1:${server.port}`;
  let db: ReturnType<typeof openServer>;
  let state: AppState;
  try {
    db = openServer(join(dataDir, "server.db"));
    const config = { ...DEFAULT_CONFIG, egress_allow: [], data_dir: dataDir, public_url: url };
    state = newState(config, db, systemClock);
    app = router(state);
  } catch (e) {
    // A server that cannot start leaves no port or folder behind.
    server.stop(true);
    rmSync(dataDir, { recursive: true, force: true });
    throw e;
  }
  const decide = (userCode: string, ok: boolean, accountId: string) =>
    decideDeviceCode(db, normalizeUserCode(userCode), ok, accountId, now(state));
  return {
    url,
    dataDir,
    state,
    createAccount(username) {
      const a = {
        id: ulid(),
        username,
        display_name: username,
        created_at: now(state),
        disabled_at: null,
      };
      createAccount(db, a);
      return a;
    },
    approve: (userCode, accountId) => decide(userCode, true, accountId),
    deny: (userCode, accountId) => decide(userCode, false, accountId),
    async stop() {
      state.stopping = true;
      await server.stop(true);
      closeAll(state.projects);
      close(db);
      rmSync(dataDir, { recursive: true, force: true });
    },
  };
}
