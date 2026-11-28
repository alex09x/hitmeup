/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A test server and the helpers of the server tests (hitmeup-server
// testing.rs and tests/common/mod.rs): requests go to the router in the
// process, the clock moves only when a test moves it, and accounts, browser
// sessions and CLI tokens are written in the store directly.

import { afterAll, expect } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ulid } from "@hitmeup/proto";
import { close } from "@hitmeup/store";
import { createAgent } from "@hitmeup/store/src/project/agents.ts";
import { insertPrincipal, listPrincipals } from "@hitmeup/store/src/project/principals.ts";
import { type Account, createAccount } from "@hitmeup/store/src/server/accounts.ts";
import { insertBrowserSession, type Scope } from "@hitmeup/store/src/server/browser-sessions.ts";
import { createDevice } from "@hitmeup/store/src/server/devices.ts";
import { openServer } from "@hitmeup/store/src/server/index.ts";
import { addMembership } from "@hitmeup/store/src/server/projects.ts";
import { insertAccountToken } from "@hitmeup/store/src/server/tokens.ts";
import { router } from "../src/app.ts";
import { type ManualClock, manualClock } from "../src/clock.ts";
import { DEFAULT_CONFIG } from "../src/config.ts";
import { closeAll, getProjectDb } from "../src/projects.ts";
import { hash, newSecret } from "../src/secret.ts";
import { type AppState, newState } from "../src/state.ts";

/** A browser session made without a passkey: its cookie and CSRF token. */
export interface BrowserLogin {
  cookie: string;
  csrf: string;
}

/**
 * A fresh folder, removed after the test that made it (or after the file,
 * when made outside a test). The hook is registered here: a module-level
 * hook of a shared helper runs only for the first file that imports it.
 */
export function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "hmud-test-"));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** A server on folder `dir` (a fresh one by default), with a manual clock. */
export function testServer(dir: string = tempDir(), clock: ManualClock = manualClock()) {
  const db = openServer(join(dir, "server.db"));
  const config = { ...DEFAULT_CONFIG, egress_allow: [], data_dir: dir };
  const state: AppState = newState(config, db, clock);
  const app = router(state);
  const stops: (() => void)[] = [];
  const srv = {
    state,
    clock,
    db,
    app,
    /** Run `f` when the server stops. */
    onStop: (f: () => void) => {
      stops.push(f);
    },
    publicUrl: config.public_url,
    /** Send `init` to `path` of the router. */
    send: (path: string, init: RequestInit = {}) => Promise.resolve(app.request(path, init)),
    /** Create an account directly in the store. */
    createAccount(username: string): Account {
      const a = {
        id: ulid(),
        username,
        display_name: username,
        created_at: clock.nowMs(),
        disabled_at: null,
      };
      createAccount(db, a);
      return a;
    },
    /** A browser session for `accountId` with `scope`, made without a passkey. */
    browserLogin(accountId: string, scope: Scope): BrowserLogin {
      const now = clock.nowMs();
      const device = {
        id: ulid(),
        account_id: accountId,
        name: "test browser",
        client: "test",
        kind: "browser" as const,
        created_at: now,
        last_seen_at: now,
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
        created_at: now,
        expires_at: now + 24 * 60 * 60 * 1000,
      });
      return { cookie: `hmu_session=${token}`, csrf };
    },
    /** A CLI token for `accountId` on a new `cli` device, written as an approved device login writes it. */
    cliToken(accountId: string): string {
      const now = clock.nowMs();
      const id = ulid();
      createDevice(db, {
        id,
        account_id: accountId,
        name: "laptop",
        client: "hmu/0.1.0",
        kind: "cli",
        created_at: now,
        last_seen_at: null,
        revoked_at: null,
      });
      const token = newSecret();
      insertAccountToken(db, hash(token), id, now);
      return token;
    },
    /** Add an account to a project as a member with `role`; the new principal id. */
    addProjectMember(projectId: string, account: Account, role: string, audit = false): string {
      const pdb = getProjectDb(state.projects, projectId);
      const id = ulid();
      insertPrincipal(pdb, {
        id,
        name: account.username,
        kind: "human",
        account_id: account.id,
        role,
        audit,
        about: null,
        created_at: clock.nowMs(),
        paused_at: null,
        removed_at: null,
        roles: [],
      });
      addMembership(db, { account_id: account.id, project_id: projectId, principal_id: id });
      return id;
    },
    /** An `agent` or `service` without credentials, owned by the project's first owner; its id. */
    addAgent(projectId: string, name: string, kind: "agent" | "service"): string {
      const pdb = getProjectDb(state.projects, projectId);
      const owner = listPrincipals(pdb).find((p) => p.role === "owner" && p.account_id !== null);
      if (owner === undefined || owner.account_id === null) throw new Error("a project owner");
      const id = ulid();
      createAgent(
        pdb,
        {
          id,
          name,
          kind,
          account_id: null,
          role: "member",
          audit: false,
          about: null,
          created_at: clock.nowMs(),
          paused_at: null,
          removed_at: null,
          roles: [],
        },
        owner.account_id,
        owner.id,
        clock.nowMs(),
      );
      return id;
    },
    stop: () => {
      // As the real server: work that waits sees the stop before the files close.
      state.stopping = true;
      for (const f of stops.splice(0)) f();
      closeAll(state.projects);
      close(db);
    },
  };
  return srv;
}

export type TestServer = ReturnType<typeof testServer>;

const V1 = { "Hmu-Version": "1" };

/** POST JSON with `Hmu-Version: 1`. */
export const post = (srv: TestServer, path: string, body: unknown) =>
  srv.send(path, {
    method: "POST",
    headers: { ...V1, "content-type": "application/json" },
    body: JSON.stringify(body),
  });

/** GET with a bearer token. */
export const getAuth = (srv: TestServer, path: string, token: string) =>
  srv.send(path, { headers: { ...V1, authorization: `Bearer ${token}` } });

/** POST a decision from a browser session. */
export const decide = (srv: TestServer, b: BrowserLogin, code: string, decision: string) =>
  srv.send("/v1/auth/device/decision", {
    method: "POST",
    headers: { ...V1, "content-type": "application/json", cookie: b.cookie, "hmu-csrf": b.csrf },
    body: JSON.stringify({ user_code: code, decision }),
  });

/** The error body, after checking status and code. */
export async function expectError(
  r: Response,
  status: number,
  code: string,
): Promise<{ error: Record<string, unknown> }> {
  const body = (await r.json()) as { error: Record<string, unknown> };
  expect([r.status, body.error.code]).toEqual([status, code]);
  return body;
}

/** Start a device login: the device code and the user code. */
export async function startLogin(srv: TestServer): Promise<[string, string]> {
  const r = await post(srv, "/v1/auth/device", { client: "hmu/0.1.0", device_name: "laptop" });
  expect(r.status).toBe(200);
  const v = (await r.json()) as { device_code: string; user_code: string };
  return [v.device_code, v.user_code];
}
