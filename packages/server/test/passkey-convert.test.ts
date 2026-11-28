/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Passkeys a Rust server stored (webauthn-rs `Passkey` JSON) sign in here,
// and the ones this server stores have the same shape. The fixtures have the
// exact shape of records a Rust server wrote, with made-up keys.

import { expect, test } from "bun:test";
import { ulid } from "@hitmeup/proto";
import { accountByUsername } from "@hitmeup/store/src/server/accounts.ts";
import { insertPasskey, listPasskeys } from "@hitmeup/store/src/server/passkeys.ts";
import { decodeCredentialPublicKey, isoBase64URL } from "@simplewebauthn/server/helpers";
import { fromStored, idBytes, toStored, updated } from "../src/passkey/convert.ts";
import { softKey } from "./authenticator.ts";
import { browser, fresh, jsonOk, setup, signIn } from "./passkey-support.ts";
import type { TestServer } from "./support.ts";

/** A made-up P-256 key (test only). */
const JWK = {
  kty: "EC",
  crv: "P-256",
  x: "RhsWric7dpmqpyhNnrAayXqRk8WuZs75muY5cf13Rcw",
  y: "KBYvavkgWI7JoQUiFazyrRdzrobDQsbUkCXALGLPYP8",
  d: "-79ljjbHwSlomPCOUTXvvUaAFkBc10ukkj88pwzXCl8",
};
const CRED_ID = "e3ckRnzCo4aLZksx9j6LmLIFlF2vCWIN8cNKnN0Py4s";

/** A device-bound passkey as webauthn-rs stored it. */
const STORED = `{"cred":{"cred_id":"${CRED_ID}","cred":{"type_":"ES256","key":{"EC_EC2":{"curve":"SECP256R1","x":"${JWK.x}","y":"${JWK.y}"}}},"counter":1,"transports":null,"user_verified":true,"backup_eligible":false,"backup_state":false,"registration_policy":"required","extensions":{"cred_protect":"Ignored","hmac_create_secret":"NotRequested","appid":"NotRequested","cred_props":{"Unsigned":{"rk":null}}},"attestation":{"data":"None","metadata":"None"},"attestation_format":"none"}}`;

/** A synced passkey (backup eligible, a 20-byte id, `rk` reported). */
const SYNCED_ID = "q2V5LXN5bmNlZC1wYXNza2V5";
const SYNCED = STORED.replace(CRED_ID, SYNCED_ID)
  .replace('"counter":1', '"counter":0')
  .replace(
    '"backup_eligible":false,"backup_state":false',
    '"backup_eligible":true,"backup_state":true',
  )
  .replace('"rk":null', '"rk":true');

/** Every key path of a JSON value, with the type of its leaf. */
function shape(v: unknown, at = ""): string[] {
  if (v !== null && typeof v === "object" && !Array.isArray(v)) {
    return Object.entries(v).flatMap(([k, x]) => shape(x, `${at}.${k}`));
  }
  return [`${at}:${v === null ? "null" : typeof v}`];
}

test("a stored record reads as its COSE key and counter", () => {
  const c = fromStored(STORED);
  expect([c.id, c.counter]).toEqual([CRED_ID, 1]);
  // The COSE map read without the library's per-key typing.
  const k = decodeCredentialPublicKey(c.publicKey) as unknown as Map<number, unknown>;
  expect([k.get(1), k.get(3), k.get(-1)]).toEqual([2, -7, 1]);
  expect(isoBase64URL.fromBuffer(k.get(-2) as Uint8Array<ArrayBuffer>)).toBe(JWK.x);
  expect(isoBase64URL.fromBuffer(k.get(-3) as Uint8Array<ArrayBuffer>)).toBe(JWK.y);
  expect(() => fromStored(STORED.replace('"ES256"', '"ES999"'))).toThrow();
  expect(() => fromStored(STORED.replace('"SECP256R1"', '"P999"'))).toThrow();
});

test("a stored record written back has the same shape", () => {
  const c = fromStored(STORED);
  const again = toStored({
    id: c.id,
    publicKey: c.publicKey,
    counter: 1,
    backupEligible: false,
    backedUp: false,
    residentKey: null,
  });
  expect(again).toBe(STORED);
  // A sign-in moves the counter only forward and keeps every other field.
  const moved = updated(STORED, 7, true);
  expect(shape(JSON.parse(moved))).toEqual(shape(JSON.parse(STORED)));
  expect(JSON.parse(moved).cred.counter).toBe(7);
  expect(JSON.parse(moved).cred.backup_state).toBe(false);
  expect(JSON.parse(updated(moved, 3, false)).cred.counter).toBe(7);
  expect(JSON.parse(updated(SYNCED, 1, false)).cred.backup_state).toBe(false);
});

for (const [name, stored, id, counter, synced] of [
  ["device-bound", STORED, CRED_ID, 1, false],
  ["synced", SYNCED, SYNCED_ID, 0, true],
] as const) {
  test(`a ${name} passkey a Rust server stored signs in and is updated in place`, async () => {
    const [srv, token] = fresh();
    const [, , codes] = await setup(srv, token);
    expect(codes.length).toBe(10);
    const account = alexId(srv);
    insertPasskey(srv.db, {
      id: ulid(),
      account_id: account,
      credential_id: idBytes(id),
      credential: stored,
      name: "rust passkey",
      created_at: srv.clock.nowMs(),
      last_used_at: null,
    });
    const key = softKey({ jwk: JWK, id, counter, synced });
    await jsonOk(await signIn(srv, browser(), key, "alex"));
    const row = listPasskeys(srv.db, account).find((p) => p.name === "rust passkey");
    if (row === undefined) throw new Error("the Rust passkey");
    expect(shape(JSON.parse(row.credential))).toEqual(shape(JSON.parse(stored)));
    const cred = JSON.parse(row.credential).cred;
    expect([cred.counter, cred.backup_state, cred.cred.key]).toEqual([
      counter + 1,
      synced,
      JSON.parse(stored).cred.cred.key,
    ]);
    expect(row.last_used_at).not.toBeNull();
  });
}

test("a new passkey is stored in the webauthn-rs shape", async () => {
  const [srv, token] = fresh();
  await setup(srv, token);
  const row = listPasskeys(srv.db, alexId(srv))[0];
  if (row === undefined) throw new Error("the owner's passkey");
  const got = JSON.parse(row.credential);
  // `rk` is what the browser reported (here false), as in the synced record.
  expect(shape(got)).toEqual(shape(JSON.parse(SYNCED)));
  expect(got.cred.cred.type_).toBe("ES256");
  expect(got.cred.extensions.cred_props.Unsigned.rk).toBe(false);
  expect(isoBase64URL.fromBuffer(row.credential_id as Uint8Array<ArrayBuffer>)).toBe(
    got.cred.cred_id,
  );
});

/** The id of `alex`. */
function alexId(srv: TestServer): string {
  const a = accountByUsername(srv.db, "alex");
  if (a === null) throw new Error("no alex");
  return a.id;
}
