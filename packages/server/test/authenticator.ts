/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A software passkey for the tests (as webauthn-authenticator-rs SoftPasskey
// in the Rust tests): an ES256 key that answers `navigator.credentials`
// options with the JSON the pages send (webauthn.mjs), "none" attestation,
// user present and verified.

import {
  createHash,
  createPrivateKey,
  generateKeyPairSync,
  type KeyObject,
  randomBytes,
  sign,
} from "node:crypto";
import { isoBase64URL, isoCBOR } from "@simplewebauthn/server/helpers";

type Json = Record<string, unknown>;

const b64 = (b: Uint8Array) => isoBase64URL.fromBuffer(b as Uint8Array<ArrayBuffer>);
const sha = (b: Uint8Array | string) => new Uint8Array(createHash("sha256").update(b).digest());
const cat = (...parts: Uint8Array[]) => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
};
const u32 = (n: number) =>
  new Uint8Array([(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255]);

/** Authenticator data flags. */
const UP = 0x01;
const UV = 0x04;
const BE = 0x08;
const BS = 0x10;
const AT = 0x40;

/** A software passkey. */
export interface SoftKey {
  /** Its credential id, base64url. */
  id: string;
  key: KeyObject;
  counter: number;
  /** Backup eligible and backed up (a synced passkey). */
  synced: boolean;
}

/** A fresh software passkey; `jwk` gives a known private key. */
export function softKey(
  opts: { jwk?: Json; id?: string; counter?: number; synced?: boolean } = {},
): SoftKey {
  const key =
    opts.jwk === undefined
      ? generateKeyPairSync("ec", { namedCurve: "P-256" }).privateKey
      : createPrivateKey({ key: opts.jwk as never, format: "jwk" });
  return {
    id: opts.id ?? b64(new Uint8Array(randomBytes(32))),
    key,
    counter: opts.counter ?? 0,
    synced: opts.synced ?? false,
  };
}

const flags = (k: SoftKey, extra: number) => UP | UV | extra | (k.synced ? BE | BS : 0);

function clientData(type: string, challenge: string, origin: string) {
  return new TextEncoder().encode(JSON.stringify({ type, challenge, origin, crossOrigin: false }));
}

/** The COSE public key of `k`. */
function coseKey(k: SoftKey): Uint8Array {
  const jwk = k.key.export({ format: "jwk" }) as { x: string; y: string };
  return isoCBOR.encode(
    new Map<number, number | Uint8Array>([
      [1, 2],
      [3, -7],
      [-1, 1],
      [-2, isoBase64URL.toBuffer(jwk.x)],
      [-3, isoBase64URL.toBuffer(jwk.y)],
    ]),
  );
}

/** Answer `navigator.credentials.create` options (`{publicKey: …}`) as the setup page does, from `origin`. */
export function create(k: SoftKey, options: Json, origin: string): Json {
  const pk = options.publicKey as { challenge: string; rp: { id: string } };
  const id = isoBase64URL.toBuffer(k.id);
  const authData = cat(
    sha(pk.rp.id),
    new Uint8Array([flags(k, AT)]),
    u32(k.counter),
    new Uint8Array(16),
    new Uint8Array([id.length >> 8, id.length & 255]),
    id,
    coseKey(k),
  );
  const attestation = isoCBOR.encode(
    new Map<string, unknown>([
      ["fmt", "none"],
      ["attStmt", new Map()],
      ["authData", authData],
    ]) as never,
  );
  return {
    id: k.id,
    rawId: k.id,
    type: "public-key",
    extensions: { credProps: { rk: false } },
    response: {
      attestationObject: b64(attestation),
      clientDataJSON: b64(clientData("webauthn.create", pk.challenge, origin)),
      transports: ["internal"],
    },
  };
}

/** Answer `navigator.credentials.get` options as the login page does; the counter moves on by one. */
export function get(k: SoftKey, options: Json, origin: string, rpId: string): Json {
  const pk = options.publicKey as { challenge: string };
  k.counter += 1;
  const authData = cat(sha(rpId), new Uint8Array([flags(k, 0)]), u32(k.counter));
  const cd = clientData("webauthn.get", pk.challenge, origin);
  const signature = new Uint8Array(sign("sha256", cat(authData, sha(cd)), k.key));
  return {
    id: k.id,
    rawId: k.id,
    type: "public-key",
    extensions: {},
    response: {
      authenticatorData: b64(authData),
      clientDataJSON: b64(cd),
      signature: b64(signature),
      userHandle: null,
    },
  };
}
