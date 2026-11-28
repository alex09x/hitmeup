/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Idempotent operations (hitmeup-store tests/operations.rs), the project
// registry (tests/misc.rs) and the sign-in finish steps.

import type { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { StoreError } from "../src/error.ts";
import { countAccounts, createAccount } from "../src/server/accounts.ts";
import {
  finishAddPasskey,
  finishLogin,
  peekCeremony,
  setupTokenUsable,
  startRecovery,
} from "../src/server/auth-finish.ts";
import type { BrowserSession } from "../src/server/browser-sessions.ts";
import { resolveBrowserSession } from "../src/server/browser-sessions.ts";
import { insertCeremony } from "../src/server/ceremonies.ts";
import { listDevices } from "../src/server/devices.ts";
import {
  getOperation,
  type OnceKey,
  purgeExpiredOperations,
  putOperation,
  runOnce,
} from "../src/server/operations.ts";
import { insertPasskey, listPasskeys } from "../src/server/passkeys.ts";
import {
  addMembership,
  createProject,
  listMemberships,
  listProjects,
  membership,
  project,
  registerProject,
} from "../src/server/projects.ts";
import { createSetupToken } from "../src/server/setup.ts";
import { replaceRecoveryCodes } from "../src/server/tokens.ts";
import { account, device, h, passkey, serverDb, thrown } from "./support.ts";

const bytes = (s: string) => new TextEncoder().encode(s);
const key = (digest: string): OnceKey => ({
  principal: "A1",
  endpoint: "accounts",
  key: "k1",
  digest: bytes(digest),
});

/** A mutation: insert account `id`, reply 201 with the id. */
const create = (id: string) => (tx: Database) => {
  tx.query("INSERT INTO accounts(id, username, display_name, created_at) VALUES (?1,?1,?1,1)").run(
    id,
  );
  return { value: id, status: 201, response: `{"id":"${id}"}` };
};

describe("idempotent operations", () => {
  test("a replay and a reused key", () => {
    const db = serverDb();
    expect(runOnce(db, key("d1"), 10, 1000, create("X1"))).toEqual({ done: "X1" });
    const again = runOnce(db, key("d1"), 20, 1000, () => {
      throw new Error("a replay must not run the mutation");
    });
    expect(again).toEqual({ replayed: { status: 201, response: '{"id":"X1"}' } });
    expect(thrown(() => runOnce(db, key("other"), 20, 1000, create("X2"))).kind).toBe(
      "idempotency_key_reused",
    );
    // After expiry the key is free again.
    expect(runOnce(db, key("other"), 1010, 1000, create("X3"))).toEqual({ done: "X3" });
    expect(countAccounts(db)).toBe(2);
  });

  test("a failed mutation rolls back and records nothing", () => {
    const db = serverDb();
    expect(() =>
      runOnce(db, key("d1"), 10, 1000, (tx) => {
        create("X1")(tx);
        throw new StoreError({ kind: "invalid", message: "boom" });
      }),
    ).toThrow("boom");
    expect(countAccounts(db)).toBe(0);
    expect(getOperation(db, "A1", "accounts", "k1", 10)).toBeNull();
    expect(runOnce(db, key("d1"), 11, 1000, create("X1"))).toEqual({ done: "X1" });
  });

  test("records expire and are replaced only then", () => {
    const db = serverDb();
    const op = {
      principal: "A1",
      endpoint: "POST /x",
      key: "k",
      request_digest: new Uint8Array(32).fill(1),
      status: 201,
      response: "{}",
      expires_at: 100,
    };
    expect(putOperation(db, op, 0)).toBe(true);
    expect(putOperation(db, { ...op, status: 500 }, 50)).toBe(false);
    expect(getOperation(db, "A1", "POST /x", "k", 99)?.status).toBe(201);
    expect(getOperation(db, "A1", "POST /x", "k", 100)).toBeNull();
    expect(purgeExpiredOperations(db, 100)).toBe(1);
    expect(putOperation(db, op, 200)).toBe(true);
  });
});

describe("projects", () => {
  test("names are unique in any case; memberships are indexed", () => {
    const db = serverDb();
    createAccount(db, account("A1", "alice"));
    createProject(db, "PR1", "Alpha", 1);
    expect(() => createProject(db, "PR2", "alpha", 2)).toThrow();
    addMembership(db, { account_id: "A1", project_id: "PR1", principal_id: "PN1" });
    expect(listProjects(db)[0]?.state).toBe("active");
    expect(listMemberships(db, "A1")).toHaveLength(1);
    expect(project(db, "ALPHA")?.id).toBe("PR1");
  });

  test("register: once per key, the name taken, by id or by name", () => {
    const db = serverDb();
    createAccount(db, account("A1", "alice"));
    const id = "01HZZZZZZZZZZZZZZZZZZZZZZZ";
    const p = { id, name: "Shop", created_at: 5, state: "active" as const };
    const creator = { account_id: "A1", project_id: id, principal_id: "PN1" };
    const op = {
      principal: "A1",
      endpoint: "POST /v1/projects",
      key: "k",
      digest: bytes("d"),
      status: 201,
      response: '{"id":"x"}',
      expires_at: 1000,
    };
    expect(registerProject(db, p, creator, op)).toEqual({ done: null });
    expect(registerProject(db, p, creator, op)).toEqual({
      replayed: { status: 201, response: '{"id":"x"}' },
    });
    expect(thrown(() => registerProject(db, { ...p, id: "P2", name: "SHOP" }, creator)).kind).toBe(
      "name_taken",
    );
    expect(project(db, id.toLowerCase())?.name).toBe("Shop");
    expect(project(db, "shop")?.id).toBe(id);
    expect(membership(db, "A1", id)?.principal_id).toBe("PN1");
  });
});

const session = (over: Partial<BrowserSession> = {}): BrowserSession => ({
  session_hash: h(6),
  account_id: "A1",
  device_id: "B1",
  scope: "full",
  csrf_hash: h(7),
  created_at: 1,
  expires_at: 500,
  ...over,
});

describe("sign-in finish steps", () => {
  test("login, recovery and adding a passkey, each in one transaction", () => {
    const db = serverDb();
    createAccount(db, account("A1", "alice"));
    insertPasskey(db, passkey("P1", "A1", 1));
    const base = {
      browser_nonce_hash: h(4),
      setup_token_hash: null,
      invite_ref: null,
      state: "st",
      expires_at: 1000,
    };
    insertCeremony(db, { ...base, id: "CL", purpose: "login", account_id: null });
    const login = {
      id: "CL",
      purpose: "login" as const,
      nonce_hash: h(4),
      setup_token_hash: null,
      invite_ref: null,
      account_id: null,
    };
    expect(peekCeremony(db, login, 10)).toBe("st");
    const browser = { ...device("B1", "A1", 10), kind: "browser" as const };
    finishLogin(db, login, 10, { id: "P1", credential: '{"c":1}' }, browser, session());
    expect(resolveBrowserSession(db, h(6), 11)?.scope).toBe("full");
    expect(thrown(() => peekCeremony(db, login, 11)).kind).toBe("ceremony_rejected");
    // Recovery burns a code once.
    replaceRecoveryCodes(db, "A1", [h(8)]);
    const recovered = session({ session_hash: h(16), device_id: "B2", scope: "recovery" });
    const b2 = { ...browser, id: "B2" };
    expect(
      thrown(() => startRecovery(db, h(8), 20, b2, { ...recovered, scope: "full" })).kind,
    ).toBe("invalid");
    startRecovery(db, h(8), 20, b2, recovered);
    expect(thrown(() => startRecovery(db, h(8), 21, { ...b2, id: "B3" }, recovered)).kind).toBe(
      "not_found",
    );
    // Adding a passkey turns the recovery session into a full one.
    insertCeremony(db, { ...base, id: "CA", purpose: "add_passkey", account_id: "A1" });
    const add = { ...login, id: "CA", purpose: "add_passkey" as const, account_id: "A1" };
    const full = session({ session_hash: h(17), device_id: "B2" });
    finishAddPasskey(db, add, 30, passkey("P2", "A1", 2), h(16), full);
    expect(resolveBrowserSession(db, h(16), 31)).toBeNull();
    expect(resolveBrowserSession(db, h(17), 31)?.scope).toBe("full");
    expect(listPasskeys(db, "A1")).toHaveLength(2);
    expect(listDevices(db, "A1").map((d) => d.id)).toEqual(["B1", "B2"]);
  });

  test("a setup token is usable until used or expired", () => {
    const db = serverDb();
    createSetupToken(db, h(1), 0, 100);
    expect(setupTokenUsable(db, h(1), 99)).toBe(true);
    expect(setupTokenUsable(db, h(1), 100)).toBe(false);
    expect(setupTokenUsable(db, h(2), 1)).toBe(false);
  });
});
