/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The device-code flow (hitmeup-store tests/device_codes.rs) and the
// federation nonces (tests/fed_nonces.rs).

import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { close, read } from "../src/conn.ts";
import { createAccount } from "../src/server/accounts.ts";
import {
  consumeDeviceCode,
  createDeviceCode,
  decideDeviceCode,
  type NewDeviceCode,
  pendingDeviceCode,
  recordPoll,
  userCodeExpiresAt,
} from "../src/server/device-codes.ts";
import { spendFedNonce } from "../src/server/fed-nonces.ts";
import { openServer } from "../src/server/index.ts";
import { resolveAccountToken } from "../src/server/tokens.ts";
import { account, h, serverDb, tempDir, thrown } from "./support.ts";

const code = (interval: number, over: Partial<NewDeviceCode> = {}): NewDeviceCode => ({
  device_code_hash: h(1),
  user_code: "ABCD-EFGH",
  client: "cli/1",
  device_name: "box",
  kind: "cli",
  created_at: 0,
  expires_at: 100_000,
  interval_s: interval,
  ...over,
});
const issued = { id: "D1", name: "box" };

describe("device codes", () => {
  test("a desktop code makes a desktop device; a browser kind is refused", () => {
    const db = serverDb();
    createAccount(db, account("A1", "alice"));
    createDeviceCode(db, code(5, { kind: "desktop" }));
    expect(pendingDeviceCode(db, "ABCD-EFGH", 10)?.kind).toBe("desktop");
    decideDeviceCode(db, "ABCD-EFGH", true, "A1", 10);
    expect(consumeDeviceCode(db, h(1), 20, issued, h(9)).kind).toBe("desktop");
    // Only the kinds a device-code login may make are stored.
    const bad = code(5, { device_code_hash: h(2), user_code: "WXYZ-WXYZ" });
    expect(() => createDeviceCode(db, { ...bad, kind: "browser" as "cli" })).toThrow();
  });

  test("the full flow, with a slow down", () => {
    const db = serverDb();
    createAccount(db, account("A1", "alice"));
    createDeviceCode(db, code(5));
    expect(recordPoll(db, h(1), 1000)).toBe("pending");
    expect(recordPoll(db, h(1), 2000)).toBe("slow_down");
    const interval = read(
      db,
      (c) => c.query<{ i: number }, []>("SELECT interval_s AS i FROM device_codes").get()?.i,
    );
    expect(interval).toBe(10);
    expect(recordPoll(db, h(1), 13_000)).toBe("pending");
    decideDeviceCode(db, "ABCD-EFGH", true, "A1", 14_000);
    expect(thrown(() => decideDeviceCode(db, "ABCD-EFGH", false, "A1", 14_000)).kind).toBe(
      "device_code_state",
    );
    expect(recordPoll(db, h(1), 30_000)).toBe("approved");
    const dev = consumeDeviceCode(db, h(1), 31_000, issued, h(9));
    expect([dev.account_id, dev.client, dev.name]).toEqual(["A1", "cli/1", "box"]);
    expect(resolveAccountToken(db, h(9))).toEqual({ account_id: "A1", device_id: "D1" });
    expect(() => consumeDeviceCode(db, h(1), 32_000, { ...issued, id: "D2" }, h(10))).toThrow();
    expect(recordPoll(db, h(1), 50_000)).toBe("consumed");
    const issuedId = read(
      db,
      (c) => c.query<{ d: string }, []>("SELECT issued_device_id AS d FROM device_codes").get()?.d,
    );
    expect(issuedId).toBe("D1");
    expect(userCodeExpiresAt(db, "ABCD-EFGH")).toBe(100_000);
    expect(userCodeExpiresAt(db, "NONE-NONE")).toBeNull();
  });

  test("denied, expired and unknown codes", () => {
    const db = serverDb();
    createAccount(db, account("A1", "alice"));
    createDeviceCode(db, code(5));
    decideDeviceCode(db, "ABCD-EFGH", false, "A1", 10);
    expect(recordPoll(db, h(1), 1000)).toBe("denied");
    expect(thrown(() => consumeDeviceCode(db, h(1), 20_000, issued, h(9))).kind).toBe(
      "device_code_state",
    );
    expect(recordPoll(db, h(1), 100_000)).toBe("expired");
    expect(thrown(() => recordPoll(db, h(2), 1)).kind).toBe("not_found");
  });

  test("an expired approved code cannot be consumed; an empty name takes the code's", () => {
    const db = serverDb();
    createAccount(db, account("A1", "alice"));
    createDeviceCode(db, code(5));
    decideDeviceCode(db, "ABCD-EFGH", true, "A1", 10);
    expect(() => consumeDeviceCode(db, h(1), 100_000, issued, h(9))).toThrow();
    expect(consumeDeviceCode(db, h(1), 99_999, { id: "D1", name: "" }, h(9)).name).toBe("box");
  });
});

describe("federation nonces", () => {
  test("a nonce is spent once, even after a restart", () => {
    const p = join(tempDir(), "server.db");
    const first = openServer(p);
    expect(spendFedNonce(first, "P1.k/n1", 1_060, 1_000)).toBe(true);
    expect(spendFedNonce(first, "P1.k/n1", 1_060, 1_001)).toBe(false);
    close(first);
    const db = openServer(p);
    expect(spendFedNonce(db, "P1.k/n1", 1_060, 1_002)).toBe(false);
    // Once its signature expired, the nonce is dropped.
    expect(spendFedNonce(db, "P1.k/n1", 2_000, 1_060)).toBe(true);
    close(db);
  });
});
