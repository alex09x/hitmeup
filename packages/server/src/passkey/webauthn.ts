/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The WebAuthn ceremonies (webauthn-rs in the Rust server, here
// @simplewebauthn/server): registration and authentication options in the
// `{publicKey: …}` shape the pages read, and their verification with the
// same policy (user verification required, no attestation, ES256, RS256 or
// EdDSA keys, the server's rpId and origin).

import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
} from "@simplewebauthn/server";
import { publicOrigin, rpId } from "../config.ts";
import type { AppState } from "../state.ts";
import { challengeInvalid, userHandle } from "./common.ts";
import { type Credential, fromStored, type Registered } from "./convert.ts";

type Json = Record<string, unknown>;

/** How long a browser has to answer a ceremony. */
const TIMEOUT_MS = 300_000;

/** The key algorithms a passkey may use: ES256, RS256 and EdDSA, as webauthn-rs offered. */
const ALGORITHMS = [-7, -257, -8];

/** What a registration ceremony keeps until it finishes. */
export interface RegState {
  challenge: string;
}

/** What a sign-in ceremony keeps until it finishes: its challenge and the passkeys it may be answered with. */
export interface AuthState {
  challenge: string;
  credentials: string[];
}

const origin = (st: AppState) => publicOrigin(st.config.public_url);

/** Options to register a new passkey of the account, none of `exclude` (stored passkeys) again. */
export async function registrationOptions(
  st: AppState,
  accountId: string,
  username: string,
  displayName: string,
  exclude: readonly string[],
): Promise<[Json, RegState]> {
  const ids = exclude.flatMap((s) => {
    try {
      return [{ id: fromStored(s).id }];
    } catch {
      return [];
    }
  });
  const options = await generateRegistrationOptions({
    rpName: "hitmeup",
    rpID: rpId(st.config),
    userName: username,
    userID: userHandle(accountId),
    userDisplayName: displayName,
    timeout: TIMEOUT_MS,
    attestationType: "none",
    excludeCredentials: ids,
    authenticatorSelection: {
      residentKey: "discouraged",
      requireResidentKey: false,
      userVerification: "required",
    },
    supportedAlgorithmIDs: ALGORITHMS,
  });
  return [{ publicKey: options }, { challenge: options.challenge }];
}

/** A browser credential as the library reads it (the pages send `extensions` for the client results). */
function response(credential: unknown): Json {
  const c = (credential !== null && typeof credential === "object" ? credential : {}) as Json;
  return { ...c, clientExtensionResults: (c.extensions ?? c.clientExtensionResults ?? {}) as Json };
}

/** Verify a registration; what to store, or `auth.challenge_invalid`. */
export async function finishRegistration(
  st: AppState,
  credential: unknown,
  state: RegState,
): Promise<Registered> {
  const r = response(credential);
  let v: Awaited<ReturnType<typeof verifyRegistrationResponse>>;
  try {
    v = await verifyRegistrationResponse({
      response: r as never,
      expectedChallenge: state.challenge,
      expectedOrigin: origin(st),
      expectedRPID: rpId(st.config),
      requireUserVerification: true,
      supportedAlgorithmIDs: ALGORITHMS,
    });
  } catch (e) {
    throw challengeInvalid(e);
  }
  if (!v.verified || v.registrationInfo === undefined) throw challengeInvalid("not verified");
  const info = v.registrationInfo;
  const props = (r.clientExtensionResults as Json).credProps as Json | undefined;
  return {
    id: info.credential.id,
    publicKey: info.credential.publicKey,
    counter: info.credential.counter,
    backupEligible: info.credentialDeviceType === "multiDevice",
    backedUp: info.credentialBackedUp,
    residentKey: typeof props?.rk === "boolean" ? props.rk : null,
  };
}

/** Options to sign in with one of `stored` passkeys (the ones this server reads). */
export async function authenticationOptions(
  st: AppState,
  stored: readonly string[],
): Promise<[Json, AuthState] | null> {
  const creds = stored.flatMap((s) => {
    try {
      return [fromStored(s)];
    } catch {
      return [];
    }
  });
  if (creds.length === 0) return null;
  const options = await generateAuthenticationOptions({
    rpID: rpId(st.config),
    allowCredentials: creds.map((c) => ({ id: c.id })),
    userVerification: "required",
    timeout: TIMEOUT_MS,
  });
  return [
    { publicKey: options },
    { challenge: options.challenge, credentials: creds.map((c) => c.id) },
  ];
}

/** The id a browser assertion names, as base64url. */
export function assertedId(credential: unknown): string | null {
  const c = (credential !== null && typeof credential === "object" ? credential : {}) as Json;
  return typeof c.id === "string" ? c.id : null;
}

/** Verify a sign-in with `cred` (the stored passkey it names); its new counter and backup state. */
export async function finishAuthentication(
  st: AppState,
  credential: unknown,
  state: AuthState,
  cred: Credential,
): Promise<{ counter: number; backedUp: boolean }> {
  if (!state.credentials.includes(cred.id))
    throw challengeInvalid("a passkey the ceremony did not offer");
  let v: Awaited<ReturnType<typeof verifyAuthenticationResponse>>;
  try {
    v = await verifyAuthenticationResponse({
      response: response(credential) as never,
      expectedChallenge: state.challenge,
      expectedOrigin: origin(st),
      expectedRPID: rpId(st.config),
      credential: cred,
      requireUserVerification: true,
    });
  } catch (e) {
    throw challengeInvalid(e);
  }
  if (!v.verified) throw challengeInvalid("not verified");
  return {
    counter: v.authenticationInfo.newCounter,
    backedUp: v.authenticationInfo.credentialBackedUp,
  };
}
