/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// First-run setup and sign-up from an invite (hitmeup-store tests/setup.rs).

import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { close, read } from "../src/conn.ts";
import { countAccounts, createAccount } from "../src/server/accounts.ts";
import { insertCeremony } from "../src/server/ceremonies.ts";
import { openServer } from "../src/server/index.ts";
import { completeInviteSignup, completeSetup, createSetupToken } from "../src/server/setup.ts";
import { countUnusedRecoveryCodes } from "../src/server/tokens.ts";
import { account, h, passkey, serverDb, setupCeremony, tempDir, thrown } from "./support.ts";

const browser = (id: string, nonce = 4) => ({ id, nonce_hash: h(nonce) });
const made = (id: string, name: string, cred: number, recovery: Uint8Array[] = []) => ({
  account: account(id, name),
  passkey: passkey(`P${id}`, id, cred),
  recovery,
});

describe("first-run setup", () => {
  test("it completes once only", () => {
    const db = serverDb();
    createSetupToken(db, h(1), 0, 1000);
    createSetupToken(db, h(2), 0, 1000);
    setupCeremony(db, "C1", h(1));
    setupCeremony(db, "C1b", h(1));
    setupCeremony(db, "C2", h(2));
    completeSetup(db, h(1), browser("C1"), 10, made("A1", "root", 1, [h(7), h(8)]));
    expect(countAccounts(db)).toBe(1);
    expect(countUnusedRecoveryCodes(db, "A1")).toBe(2);
    // The setup records its account as the server's owner.
    expect(
      read(db, (c) => c.query("SELECT value FROM meta WHERE key='server_owner'").get()),
    ).toEqual({ value: "A1" });
    // Once an owner exists, every further attempt reports "already done",
    // whatever the token's state.
    const again = thrown(() => completeSetup(db, h(1), browser("C1b"), 11, made("A2", "x", 2)));
    expect(again.kind).toBe("setup_already_done");
    const other = thrown(() => completeSetup(db, h(2), browser("C2"), 11, made("A2", "x", 2)));
    expect(other.kind).toBe("setup_already_done");
    expect(countAccounts(db)).toBe(1);
  });

  test("an unknown or expired token is refused", () => {
    const db = serverDb();
    createSetupToken(db, h(1), 0, 100);
    setupCeremony(db, "C1", h(1));
    const m = made("A1", "root", 1);
    expect(thrown(() => completeSetup(db, h(9), browser("C1"), 1, m)).kind).toBe(
      "setup_token_invalid",
    );
    expect(thrown(() => completeSetup(db, h(1), browser("C1"), 100, m)).kind).toBe(
      "setup_token_invalid",
    );
    expect(countAccounts(db)).toBe(0);
  });

  test("the ceremony must match the token and the browser", () => {
    const db = serverDb();
    createSetupToken(db, h(1), 0, 1000);
    createSetupToken(db, h(2), 0, 1000);
    // A ceremony started for token 2 cannot finish setup with token 1.
    setupCeremony(db, "C2", h(2));
    const m = made("A1", "root", 1);
    expect(thrown(() => completeSetup(db, h(1), browser("C2"), 10, m)).kind).toBe(
      "ceremony_rejected",
    );
    expect(thrown(() => completeSetup(db, h(2), browser("C2", 5), 10, m)).kind).toBe(
      "ceremony_rejected",
    );
    // Rejections consumed nothing: the right request still succeeds.
    completeSetup(db, h(2), browser("C2"), 10, m);
  });

  test("a failed setup leaves the ceremony and the token unused", () => {
    const db = serverDb();
    createSetupToken(db, h(1), 0, 1000);
    setupCeremony(db, "C1", h(1));
    // The passkey belongs to another account id: the insert fails on the
    // foreign key after the ceremony was consumed inside the transaction.
    const bad = { ...made("A1", "root", 1), passkey: passkey("P1", "NOPE", 1) };
    expect(() => completeSetup(db, h(1), browser("C1"), 10, bad)).toThrow();
    expect(countAccounts(db)).toBe(0);
    completeSetup(db, h(1), browser("C1"), 11, made("A1", "root", 1));
  });

  test("two servers on one file: one setup wins", () => {
    const path = join(tempDir(), "server.db");
    const a = openServer(path);
    const b = openServer(path);
    createSetupToken(a, h(1), 0, 1000);
    createSetupToken(a, h(2), 0, 1000);
    setupCeremony(a, "C1", h(1));
    setupCeremony(a, "C2", h(2));
    completeSetup(a, h(1), browser("C1"), 5, made("A1", "A1", 1, [h(51)]));
    expect(thrown(() => completeSetup(b, h(2), browser("C2"), 5, made("A2", "A2", 2))).kind).toBe(
      "setup_already_done",
    );
    expect(countAccounts(b)).toBe(1);
    close(a);
    close(b);
  });
});

describe("sign-up from an invite", () => {
  test("a taken name is refused; the ceremony is bound to the invite", () => {
    const db = serverDb();
    createAccount(db, account("A0", "alice"));
    insertCeremony(db, {
      id: "CI",
      purpose: "invite",
      browser_nonce_hash: h(4),
      setup_token_hash: null,
      invite_ref: "inv-1",
      account_id: null,
      state: "s",
      expires_at: 1000,
    });
    expect(
      thrown(() => completeInviteSignup(db, "inv-1", browser("CI"), 10, made("A1", "ALICE", 1)))
        .kind,
    ).toBe("name_taken");
    expect(
      thrown(() => completeInviteSignup(db, "inv-2", browser("CI"), 10, made("A1", "bob", 1))).kind,
    ).toBe("ceremony_rejected");
    completeInviteSignup(db, "inv-1", browser("CI"), 10, made("A1", "bob", 1, [h(3)]));
    expect(countAccounts(db)).toBe(2);
    expect(countUnusedRecoveryCodes(db, "A1")).toBe(1);
  });
});
