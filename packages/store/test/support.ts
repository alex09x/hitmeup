/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Helpers of the store tests.

import { afterAll } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { StoreError } from "../src/error.ts";
import type { Account } from "../src/server/accounts.ts";
import { insertCeremony } from "../src/server/ceremonies.ts";
import type { Device } from "../src/server/devices.ts";
import { openServer, type ServerDb } from "../src/server/index.ts";
import type { Passkey } from "../src/server/passkeys.ts";

/**
 * A new empty folder, removed after the test that made it (or after the
 * file, when made outside a test). The hook is registered here: a
 * module-level hook of a shared helper runs only for the first file that
 * imports it.
 */
export function tempDir(): string {
  const d = mkdtempSync(join(tmpdir(), "hitmeup-store-"));
  afterAll(() => rmSync(d, { recursive: true, force: true }));
  return d;
}

/** A fresh server.db. */
export function serverDb(): ServerDb {
  return openServer(join(tempDir(), "server.db"));
}

/** The 32-byte hash of `n` bytes all `n`. */
export function h(n: number): Uint8Array {
  return new Uint8Array(32).fill(n);
}

export function account(id: string, name: string): Account {
  return { id, username: name, display_name: name, created_at: 1, disabled_at: null };
}

export function passkey(id: string, accountId: string, cred: number): Passkey {
  return {
    id,
    account_id: accountId,
    credential_id: new Uint8Array(16).fill(cred),
    credential: "{}",
    name: "key",
    created_at: 1,
    last_used_at: null,
  };
}

export function device(id: string, accountId: string, createdAt: number): Device {
  return {
    id,
    account_id: accountId,
    name: "laptop",
    client: "hitmeup-cli/0.1",
    kind: "cli",
    created_at: createdAt,
    last_seen_at: null,
    revoked_at: null,
  };
}

/** A live setup ceremony `id` bound to setup token `token` and nonce h(4). */
export function setupCeremony(db: ServerDb, id: string, token: Uint8Array): void {
  insertCeremony(db, {
    id,
    purpose: "setup",
    browser_nonce_hash: h(4),
    setup_token_hash: token,
    invite_ref: null,
    account_id: null,
    state: "setup-state",
    expires_at: 1000,
  });
}

/** The store error `f` throws (it must throw one). */
export function thrown(f: () => unknown): StoreError {
  try {
    f();
  } catch (e) {
    if (e instanceof StoreError) return e;
    throw e;
  }
  throw new Error("expected a store error");
}
