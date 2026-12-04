/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Ceremonies, devices, browser sessions, tokens, recovery codes and
// passkeys of server.db (hitmeup-store tests/misc.rs).

import { describe, expect, test } from "bun:test";
import { accountByUsername, createAccount, disableAccount } from "../src/server/accounts.ts";
import {
  type BrowserSession,
  extendBrowserSession,
  insertBrowserSession,
  resolveBrowserSession,
  setBrowserSessionScope,
} from "../src/server/browser-sessions.ts";
import {
  type Ceremony,
  type CeremonyKey,
  consumeCeremony,
  insertCeremony,
  type Purpose,
} from "../src/server/ceremonies.ts";
import {
  autoRevokeUnusedDevices,
  createDevice,
  listDevices,
  revokeDevice,
  touchDevice,
} from "../src/server/devices.ts";
import {
  deletePasskey,
  insertPasskey,
  listPasskeys,
  passkeyByCredentialId,
  updatePasskeyAfterUse,
} from "../src/server/passkeys.ts";
import {
  burnRecoveryCode,
  insertAccountToken,
  replaceRecoveryCodes,
  resolveAccountToken,
} from "../src/server/tokens.ts";
import { account, device, h, passkey, serverDb, thrown } from "./support.ts";

const ceremony = (over: Partial<Ceremony> = {}): Ceremony => ({
  id: "C1",
  purpose: "login",
  browser_nonce_hash: h(4),
  setup_token_hash: null,
  invite_ref: null,
  account_id: null,
  state: "state-json",
  expires_at: 1000,
  ...over,
});

const key = (id: string, purpose: Purpose, nonce: Uint8Array, over: Partial<CeremonyKey> = {}) => ({
  id,
  purpose,
  nonce_hash: nonce,
  setup_token_hash: null,
  invite_ref: null,
  account_id: null,
  ...over,
});

describe("ceremonies", () => {
  test("single use, and every wrong key is rejected", () => {
    const db = serverDb();
    insertCeremony(db, ceremony());
    const bad = (k: CeremonyKey, now: number) =>
      expect(thrown(() => consumeCeremony(db, k, now)).kind).toBe("ceremony_rejected");
    bad(key("C1", "setup", h(4)), 10);
    bad(key("C1", "login", h(5)), 10);
    bad(key("C1", "login", h(4)), 1000);
    expect(consumeCeremony(db, key("C1", "login", h(4)), 10)).toBe("state-json");
    bad(key("C1", "login", h(4)), 11);
    bad(key("nope", "login", h(4)), 11);
  });

  test("the binding must match, absent ones too", () => {
    const db = serverDb();
    const bad = (k: CeremonyKey) =>
      expect(thrown(() => consumeCeremony(db, k, 10)).kind).toBe("ceremony_rejected");
    createAccount(db, account("A1", "alice"));
    createAccount(db, account("A2", "bob"));
    insertCeremony(db, ceremony({ id: "CA", purpose: "add_passkey", account_id: "A1" }));
    bad(key("CA", "add_passkey", h(4)));
    bad(key("CA", "add_passkey", h(4), { account_id: "A2" }));
    expect(consumeCeremony(db, key("CA", "add_passkey", h(4), { account_id: "A1" }), 10)).toBe(
      "state-json",
    );
    insertCeremony(db, ceremony({ id: "CS", purpose: "setup", setup_token_hash: h(1) }));
    bad(key("CS", "setup", h(4)));
    bad(key("CS", "setup", h(4), { setup_token_hash: h(2) }));
    // A binding the ceremony does not have is rejected too.
    bad(key("CS", "setup", h(4), { setup_token_hash: h(1), account_id: "A1" }));
    expect(consumeCeremony(db, key("CS", "setup", h(4), { setup_token_hash: h(1) }), 10)).toBe(
      "state-json",
    );
  });
});

const session = (hash: number, accountId: string, deviceId: string): BrowserSession => ({
  session_hash: h(hash),
  account_id: accountId,
  device_id: deviceId,
  scope: "full",
  csrf_hash: h(7),
  created_at: 1,
  expires_at: 500,
});

describe("devices and sessions", () => {
  test("revoking a device cuts its token and sessions", () => {
    const db = serverDb();
    createAccount(db, account("A1", "alice"));
    createDevice(db, device("D1", "A1", 1));
    insertAccountToken(db, h(3), "D1", 1);
    insertBrowserSession(db, { ...session(6, "A1", "D1"), scope: "recovery" });
    expect(resolveBrowserSession(db, h(6), 10)?.scope).toBe("recovery");
    setBrowserSessionScope(db, h(6), "full");
    expect(resolveBrowserSession(db, h(6), 10)?.scope).toBe("full");
    expect(resolveBrowserSession(db, h(6), 500)).toBeNull();
    expect(resolveAccountToken(db, h(3))).toEqual({ account_id: "A1", device_id: "D1" });
    revokeDevice(db, "D1", 20);
    expect(resolveAccountToken(db, h(3))).toBeNull();
    expect(resolveBrowserSession(db, h(6), 10)).toBeNull();
    expect(listDevices(db, "A1")[0]?.revoked_at).toBe(20);
    expect(thrown(() => revokeDevice(db, "DX", 20)).kind).toBe("not_found");
  });

  test("the end of a live full session moves forward, never back; a recovery session keeps its end", () => {
    const db = serverDb();
    createAccount(db, account("A1", "alice"));
    createDevice(db, device("D1", "A1", 1));
    insertBrowserSession(db, session(6, "A1", "D1"));
    insertBrowserSession(db, { ...session(8, "A1", "D1"), scope: "recovery" });
    expect(extendBrowserSession(db, h(6), 10, 900)).toBe(true);
    expect(resolveBrowserSession(db, h(6), 899)?.expires_at).toBe(900);
    // Not back, and not to the end it has.
    expect([
      extendBrowserSession(db, h(6), 10, 700),
      extendBrowserSession(db, h(6), 10, 900),
    ]).toEqual([false, false]);
    expect(resolveBrowserSession(db, h(6), 899)?.expires_at).toBe(900);
    // A session that ended stays ended; a recovery session and an unknown one do not move.
    expect(extendBrowserSession(db, h(6), 900, 2000)).toBe(false);
    expect(extendBrowserSession(db, h(8), 10, 900)).toBe(false);
    expect(resolveBrowserSession(db, h(8), 10)?.expires_at).toBe(500);
    expect(extendBrowserSession(db, h(9), 10, 900)).toBe(false);
  });

  test("a session needs an enabled account and its own live device", () => {
    const db = serverDb();
    createAccount(db, account("A1", "alice"));
    createAccount(db, account("A2", "bob"));
    createDevice(db, device("D1", "A1", 1));
    createDevice(db, device("D2", "A2", 1));
    createDevice(db, device("D3", "A1", 1));
    revokeDevice(db, "D3", 2);
    const unavailable = (s: BrowserSession) =>
      expect(thrown(() => insertBrowserSession(db, s)).kind).toBe("device_unavailable");
    // Another account's device, a revoked device, an unknown device.
    unavailable(session(10, "A1", "D2"));
    unavailable(session(11, "A1", "D3"));
    unavailable(session(12, "A1", "DX"));
    insertBrowserSession(db, session(13, "A1", "D1"));
    expect(resolveBrowserSession(db, h(13), 10)).not.toBeNull();
    disableAccount(db, "A1", 20);
    expect(resolveBrowserSession(db, h(13), 30)).toBeNull();
    unavailable(session(14, "A1", "D1"));
    expect(thrown(() => disableAccount(db, "A1", 21)).kind).toBe("not_found");
  });

  test("a token needs an enabled account; unused devices are revoked", () => {
    const db = serverDb();
    createAccount(db, { ...account("A1", "alice"), disabled_at: 5 });
    createDevice(db, device("D1", "A1", 1));
    insertAccountToken(db, h(3), "D1", 1);
    expect(resolveAccountToken(db, h(3))).toBeNull();
    createAccount(db, account("A2", "bob"));
    createDevice(db, device("D2", "A2", 1));
    createDevice(db, device("D3", "A2", 2));
    touchDevice(db, "D3", 50);
    expect(autoRevokeUnusedDevices(db, 100, 200)).toBe(2);
    const d = listDevices(db, "A2");
    expect([d[0]?.revoked_at, d[1]?.revoked_at]).toEqual([200, null]);
    expect(accountByUsername(db, "BOB")?.id).toBe("A2");
  });
});

describe("recovery codes and passkeys", () => {
  test("a code burns once, and the last passkey is guarded", () => {
    const db = serverDb();
    createAccount(db, account("A1", "alice"));
    insertPasskey(db, passkey("P1", "A1", 1));
    expect(thrown(() => deletePasskey(db, "A1", "P1")).kind).toBe("last_passkey");
    replaceRecoveryCodes(db, "A1", [h(1), h(2)]);
    replaceRecoveryCodes(db, "A1", [h(8)]);
    expect(burnRecoveryCode(db, "A1", h(1), 5)).toBe(false);
    expect(burnRecoveryCode(db, "A1", h(8), 5)).toBe(true);
    expect(burnRecoveryCode(db, "A1", h(8), 6)).toBe(false);
    expect(thrown(() => deletePasskey(db, "A1", "P1")).kind).toBe("last_passkey");
    replaceRecoveryCodes(db, "A1", [h(9)]);
    updatePasskeyAfterUse(db, "P1", '{"c":2}', 77);
    const p = passkeyByCredentialId(db, new Uint8Array(16).fill(1));
    expect([p?.credential, p?.last_used_at]).toEqual(['{"c":2}', 77]);
    expect(deletePasskey(db, "A1", "nope")).toBe(false);
    expect(deletePasskey(db, "A1", "P1")).toBe(true);
    expect(listPasskeys(db, "A1")).toEqual([]);
  });
});
