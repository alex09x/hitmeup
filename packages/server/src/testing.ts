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

import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ulid } from "@hitmeup/proto";
import { close, type ServerDb } from "@hitmeup/store";
import { insertPrincipal } from "@hitmeup/store/src/project/principals.ts";
import { type Account, createAccount } from "@hitmeup/store/src/server/accounts.ts";
import { insertBrowserSession, type Scope } from "@hitmeup/store/src/server/browser-sessions.ts";
import { decideDeviceCode } from "@hitmeup/store/src/server/device-codes.ts";
import { createDevice } from "@hitmeup/store/src/server/devices.ts";
import { openServer } from "@hitmeup/store/src/server/index.ts";
import { addMembership } from "@hitmeup/store/src/server/projects.ts";
import { router } from "./app.ts";
import { type Clock, systemClock } from "./clock.ts";
import { DEFAULT_CONFIG, sessionCookieName } from "./config.ts";
import { closeAll, getProjectDb } from "./projects.ts";
import { hash, newSecret, normalizeUserCode } from "./secret.ts";
import { type AppState, newState, now } from "./state.ts";
import { websocket } from "./stream-socket.ts";
import { startTicks } from "./ticks.ts";

/** A browser session made without a passkey: its cookie and CSRF token. */
export interface BrowserLogin {
  cookie: string;
  csrf: string;
}

/** A running test server. */
export interface TestHmud {
  /** `http://127.0.0.1:<port>`, also the server's public URL. */
  url: string;
  /** Its data folder, removed by `stop` unless the caller gave it. */
  dataDir: string;
  state: AppState;
  db: ServerDb;
  clock: Clock;
  /** Create an account (`display_name` = `username`). */
  createAccount(username: string): Account;
  /** A full or recovery browser session of `accountId`, made without a passkey. */
  browserLogin(accountId: string, scope?: Scope): BrowserLogin;
  /** Add `account` to project `projectId` as a person with `role`: the new principal's id. */
  addProjectMember(projectId: string, account: Account, role: string): string;
  /** Approve a pending device code (as typed, dashes optional) as `accountId`, as the browser decision does. */
  approve(userCode: string, accountId: string): void;
  /** Deny a pending device code as `accountId`. */
  deny(userCode: string, accountId: string): void;
  /** Stop listening and close the databases; remove the data folder it made. */
  stop(): Promise<void>;
}

export interface TestHmudOptions {
  /** A data folder to use (and keep), e.g. to start again on the same data. */
  dataDir?: string;
  /** The clock; the system clock by default. */
  clock?: Clock;
  /** Internal ranges the server may send to; the loopback by default (links between test servers). */
  egressAllow?: string[];
  /** Its public URL on `localhost` (WebAuthn needs a domain) instead of 127.0.0.1; `url` stays 127.0.0.1. */
  localhost?: boolean;
}

/** Start hmud on 127.0.0.1:0 with a fresh (or the given) data folder. */
export function startTestHmud(opts: TestHmudOptions = {}): TestHmud {
  const owned = opts.dataDir === undefined;
  const dataDir = opts.dataDir ?? mkdtempSync(join(tmpdir(), "hmud-e2e-"));
  const clock = opts.clock ?? systemClock;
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
  let db: ServerDb;
  let state: AppState;
  let stopTicks = () => {};
  try {
    mkdirSync(dataDir, { recursive: true });
    db = openServer(join(dataDir, "server.db"));
    const config = {
      ...DEFAULT_CONFIG,
      // As Rust testing.rs: peers on this machine are test targets.
      egress_allow: opts.egressAllow ?? ["127.0.0.0/8", "::1/128"],
      data_dir: dataDir,
      public_url: opts.localhost ? `http://localhost:${server.port}` : url,
    };
    state = newState(config, db, clock);
    app = router(state);
    stopTicks = startTicks(state);
  } catch (e) {
    // A server that cannot start leaves no port or folder behind.
    server.stop(true);
    if (owned) rmSync(dataDir, { recursive: true, force: true });
    throw e;
  }
  const decide = (userCode: string, ok: boolean, accountId: string) =>
    decideDeviceCode(db, normalizeUserCode(userCode), ok, accountId, now(state));
  return {
    url,
    dataDir,
    state,
    db,
    clock,
    browserLogin(accountId, scope = "full") {
      const at = now(state);
      const device = {
        id: ulid(),
        account_id: accountId,
        name: "test browser",
        client: "test",
        kind: "browser" as const,
        created_at: at,
        last_seen_at: at,
        revoked_at: null,
      };
      createDevice(db, device);
      const token = newSecret();
      const csrf = newSecret();
      insertBrowserSession(db, {
        session_hash: hash(token),
        account_id: accountId,
        device_id: device.id,
        scope,
        csrf_hash: hash(csrf),
        created_at: at,
        expires_at: at + 24 * 60 * 60 * 1000,
      });
      return { cookie: `${sessionCookieName(state.config)}=${token}`, csrf };
    },
    addProjectMember(projectId, account, role) {
      const id = ulid();
      insertPrincipal(getProjectDb(state.projects, projectId), {
        id,
        name: account.username,
        kind: "human",
        account_id: account.id,
        role,
        audit: false,
        about: null,
        created_at: now(state),
        paused_at: null,
        removed_at: null,
        roles: [],
      });
      addMembership(db, { account_id: account.id, project_id: projectId, principal_id: id });
      return id;
    },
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
      stopTicks();
      await server.stop(true);
      closeAll(state.projects);
      close(db);
      if (owned) rmSync(dataDir, { recursive: true, force: true });
    },
  };
}
