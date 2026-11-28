/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Agent sign-in on the wire (crates/hitmeup-proto/src/agent_auth.rs): the
// domain-separated strings a device key signs, the binding digest, and the
// prefixed token forms.
//
// Signed strings have one field per line, starting with the domain tag, so
// a signature for one purpose is never valid for another. Tokens that belong
// to a project carry its id, so a request without a project in its path
// still finds the project's database: `hmu_<kind>_<project_id>_<secret>`.

import { createHash } from "node:crypto";
import { canonicalJson } from "./canonical.ts";
import { isUlid } from "./ulid.ts";

/** Domain tag of an enrollment proof. */
export const ENROLL_DOMAIN = "hmu/agent-enroll/v1";
/** Domain tag of a session proof (v2: the operation and what it changes are signed too). */
export const SESSION_DOMAIN = "hmu/agent-session/v2";

/**
 * What a session signature allows: opening a session with exactly this
 * requested scope, or renewing exactly this session at this generation.
 */
export type SessionOp =
  | { op: "open"; scope?: unknown }
  | { op: "renew"; sessionId: string; generation: number };

const sha256 = (data: string | Uint8Array) => createHash("sha256").update(data).digest();

/** Hex SHA-256 of the canonical JSON of a binding; empty for none or null. */
export function bindingDigest(binding?: unknown): string {
  if (binding === undefined || binding === null) return "";
  return sha256(canonicalJson(binding)).toString("hex");
}

/** `SHA256:<hex of the first 16 bytes>` of a raw public key, for humans. */
export const fingerprint = (publicKey: Uint8Array) =>
  `SHA256:${sha256(publicKey).subarray(0, 16).toString("hex")}`;

/** The string an enrolling device signs. */
export const enrollMessage = (
  serverId: string,
  projectId: string,
  agentId: string,
  nonce: string,
  publicKey: string,
) => [ENROLL_DOMAIN, serverId, projectId, agentId, nonce, publicKey].join("\n");

/** What a device signs to open or renew a session. */
export interface SessionProof {
  serverId: string;
  projectId: string;
  agentId: string;
  deviceId: string;
  nonce: string;
  /** The challenge's expiry exactly as the server sent it. */
  expiresAt: string;
  /** bindingDigest of the requested binding, or empty for none. */
  bindingDigest: string;
  op: SessionOp;
}

/** The string a device signs to open or renew a session. */
export function sessionMessage(p: SessionProof): string {
  const [kind, detail] =
    p.op.op === "open"
      ? ["open", bindingDigest(p.op.scope)]
      : ["renew", `${p.op.sessionId}:${p.op.generation}`];
  return [
    SESSION_DOMAIN,
    p.serverId,
    p.projectId,
    p.agentId,
    p.deviceId,
    p.nonce,
    p.expiresAt,
    p.bindingDigest,
    kind,
    detail,
  ].join("\n");
}

/** What a prefixed token is, by its tag. */
const TAGS = {
  session: "a",
  service: "s",
  challenge: "c",
  invite: "i",
  /** An A2A peer's credential: valid only at the A2A gateway. */
  a2a: "x",
} as const;
export type TokenKind = keyof typeof TAGS;
const KINDS = new Map<string, TokenKind>(Object.entries(TAGS).map(([k, t]) => [t, k as TokenKind]));

/** `hmu_<kind>_<project_id>_<secret>`. */
export const makeToken = (kind: TokenKind, projectId: string, secret: string) =>
  `hmu_${TAGS[kind]}_${projectId}_${secret}`;

/**
 * The kind and project id of a prefixed token, or undefined for anything
 * else (an account token, garbage). The secret is not checked here.
 */
export function parseToken(token: string): { kind: TokenKind; projectId: string } | undefined {
  const m = /^hmu_([^_]*)_([^_]*)_(.+)$/s.exec(token);
  const kind = m && KINDS.get(m[1] as string);
  const projectId = m?.[2] as string;
  return kind && projectId.length === 26 && isUlid(projectId) ? { kind, projectId } : undefined;
}
