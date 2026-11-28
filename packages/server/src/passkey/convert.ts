/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Passkeys as they are stored: the webauthn-rs `Passkey` JSON the Rust
// server wrote, and that this server writes too (so a Rust server reads
// them back). They are converted to and from the credential shape of
// @simplewebauthn/server at the edge.
//
// `{"cred": {"cred_id": b64url, "cred": {"type_": "ES256", "key": {"EC_EC2":
// {"curve": "SECP256R1", "x": b64url, "y": b64url}}}, "counter", ...}}`, or
// an `EC_OKP` (Ed25519) or `RSA` key.

import {
  cose,
  decodeCredentialPublicKey,
  isoBase64URL,
  isoCBOR,
} from "@simplewebauthn/server/helpers";

type Json = Record<string, unknown>;

/** A credential as @simplewebauthn/server verifies with it. */
export interface Credential {
  /** Its id, base64url. */
  id: string;
  /** The COSE public key. */
  publicKey: Uint8Array<ArrayBuffer>;
  counter: number;
}

/** What a registration gave, to store. */
export interface Registered {
  id: string;
  publicKey: Uint8Array;
  counter: number;
  backupEligible: boolean;
  backedUp: boolean;
  /** `credProps.rk` the browser reported, or null. */
  residentKey: boolean | null;
}

const b64 = (s: unknown) => {
  if (typeof s !== "string") throw new Error("a stored passkey field is not base64url");
  return isoBase64URL.toBuffer(s);
};

const algOf: Record<string, number> = { ES256: -7, ES384: -35, ES512: -36, EDDSA: -8, RS256: -257 };
const nameOfAlg = new Map(Object.entries(algOf).map(([k, v]) => [v, k]));
const curveOf: Record<string, number> = { SECP256R1: 1, SECP384R1: 2, SECP521R1: 3, ED25519: 6 };
const nameOfCurve = new Map(Object.entries(curveOf).map(([k, v]) => [v, k]));

/** The credential of a stored webauthn-rs passkey; throws on a shape this server does not read. */
export function fromStored(stored: string): Credential {
  const p = JSON.parse(stored) as { cred?: Json };
  const c = p.cred ?? {};
  const inner = (c.cred ?? {}) as { type_?: string; key?: Json };
  const alg = algOf[String(inner.type_)];
  if (alg === undefined) throw new Error(`a stored passkey of type ${String(inner.type_)}`);
  const key = inner.key ?? {};
  const map = new Map<number, number | Uint8Array>([[cose.COSEKEYS.alg, alg]]);
  if ("EC_EC2" in key) {
    const k = key.EC_EC2 as Json;
    map.set(cose.COSEKEYS.kty, cose.COSEKTY.EC2);
    map.set(cose.COSEKEYS.crv, curveOf[String(k.curve)] ?? Number.NaN);
    map.set(cose.COSEKEYS.x, b64(k.x));
    map.set(cose.COSEKEYS.y, b64(k.y));
  } else if ("EC_OKP" in key) {
    const k = key.EC_OKP as Json;
    map.set(cose.COSEKEYS.kty, cose.COSEKTY.OKP);
    map.set(cose.COSEKEYS.crv, curveOf[String(k.curve)] ?? Number.NaN);
    map.set(cose.COSEKEYS.x, b64(k.x));
  } else if ("RSA" in key) {
    const k = key.RSA as Json;
    map.set(cose.COSEKEYS.kty, cose.COSEKTY.RSA);
    map.set(cose.COSEKEYS.n, b64(k.n));
    map.set(cose.COSEKEYS.e, b64(k.e));
  } else throw new Error("a stored passkey key of an unknown kind");
  if ([...map.values()].some((v) => typeof v === "number" && Number.isNaN(v))) {
    throw new Error("a stored passkey curve this server does not read");
  }
  const counter = typeof c.counter === "number" ? c.counter : 0;
  return { id: String(c.cred_id), publicKey: new Uint8Array(isoCBOR.encode(map)), counter };
}

/** The webauthn-rs key of a COSE public key. */
function keyOf(publicKey: Uint8Array): [string, Json] {
  const k = decodeCredentialPublicKey(publicKey);
  const get = (n: number) => k.get(n as never) as unknown;
  const alg = nameOfAlg.get(Number(get(cose.COSEKEYS.alg)));
  if (alg === undefined) throw new Error("a credential algorithm this server does not store");
  const bytes = (n: number) => isoBase64URL.fromBuffer(get(n) as Uint8Array<ArrayBuffer>);
  const kty = Number(get(cose.COSEKEYS.kty));
  const curve = () => {
    const name = nameOfCurve.get(Number(get(cose.COSEKEYS.crv)));
    if (name === undefined) throw new Error("a credential curve this server does not store");
    return name;
  };
  if (kty === cose.COSEKTY.EC2)
    return [
      alg,
      { EC_EC2: { curve: curve(), x: bytes(cose.COSEKEYS.x), y: bytes(cose.COSEKEYS.y) } },
    ];
  if (kty === cose.COSEKTY.OKP)
    return [alg, { EC_OKP: { curve: curve(), x: bytes(cose.COSEKEYS.x) } }];
  if (kty === cose.COSEKTY.RSA)
    return [alg, { RSA: { n: bytes(cose.COSEKEYS.n), e: bytes(cose.COSEKEYS.e) } }];
  throw new Error("a credential key type this server does not store");
}

/** The webauthn-rs passkey JSON of a new registration, as the Rust server stored it. */
export function toStored(r: Registered): string {
  const [type, key] = keyOf(r.publicKey);
  return JSON.stringify({
    cred: {
      cred_id: r.id,
      cred: { type_: type, key },
      counter: r.counter,
      transports: null,
      user_verified: true,
      backup_eligible: r.backupEligible,
      backup_state: r.backedUp,
      registration_policy: "required",
      extensions: {
        cred_protect: "Ignored",
        hmac_create_secret: "NotRequested",
        appid: "NotRequested",
        cred_props: { Unsigned: { rk: r.residentKey } },
      },
      attestation: { data: "None", metadata: "None" },
      attestation_format: "none",
    },
  });
}

/** A stored passkey after a sign-in: its counter and backup state as the authenticator says now. */
export function updated(stored: string, counter: number, backedUp: boolean): string {
  const p = JSON.parse(stored) as { cred: Json };
  // As webauthn-rs update_credential: the counter only grows; the backup state follows the authenticator.
  if (typeof p.cred.counter !== "number" || counter > p.cred.counter) p.cred.counter = counter;
  if (p.cred.backup_eligible === true) p.cred.backup_state = backedUp;
  return JSON.stringify(p);
}

/** The raw credential id bytes of a base64url id. */
export const idBytes = (id: string) => new Uint8Array(isoBase64URL.toBuffer(id));
