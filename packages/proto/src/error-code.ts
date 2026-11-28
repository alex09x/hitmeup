/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The error code catalogue: each code's dotted wire string and the HTTP
// status that goes with it (crates/hitmeup-proto/src/error_code.rs).

export const ERROR_CODES = {
  "protocol.version": 426,
  "auth.required": 401,
  "auth.invalid": 401,
  "auth.pending": 428,
  "auth.expired": 410,
  "auth.slow_down": 429,
  "auth.denied": 403,
  "auth.consumed": 409,
  "auth.csrf": 403,
  "auth.recovery_only": 403,
  "auth.challenge_invalid": 401,
  "auth.ceremony_invalid": 401,
  "auth.keystore_locked": 401,
  "auth.device_revoked": 401,
  "auth.last_passkey": 409,
  "setup.already_done": 409,
  "scope.forbidden": 403,
  "scope.owner_lacks_rights": 403,
  "scope.last_owner": 409,
  "address.not_found": 404,
  "address.syntax": 400,
  "address.no_recipients": 422,
  "address.session_unavailable": 409,
  "limits.body_too_long": 413,
  "limits.envelope": 413,
  "limits.attachment_too_large": 413,
  "limits.storage": 507,
  "limits.fanout": 413,
  "limits.inbox_full": 429,
  "rate_limit.agent": 429,
  "loop_guard.max_hops": 422,
  "style.sentence_too_long": 422,
  "idempotency.key_reused": 409,
  "delivery.taken": 409,
  "audience.changed": 409,
  "delivery.expired": 410,
  "message.deleted": 410,
  "invite.used": 410,
  "invite.expired": 410,
  "enroll.code_invalid": 401,
  "enroll.locked": 423,
  "feature.unavailable": 400,
  "stream.cursor_expired": 410,
  "rate_limit.auth": 429,
  "name.taken": 409,
  "work.stale": 409,
  "work.move_refused": 422,
  "work.blocked": 409,
  "work.run_gone": 410,
  "agent.awaiting_approval": 409,
  "request.invalid": 400,
  "server.internal": 500,
} as const;

/** A stable machine-readable error code, as it is on the wire. */
export type ErrorCode = keyof typeof ERROR_CODES;

/** Every code in the catalogue, in its order. */
export const ALL_ERROR_CODES = Object.keys(ERROR_CODES) as ErrorCode[];

/** The HTTP status that goes with `code`. */
export function httpStatus(code: ErrorCode): number {
  return ERROR_CODES[code];
}

/** `s` as a code of the catalogue, or undefined. */
export function errorCode(s: string): ErrorCode | undefined {
  return Object.hasOwn(ERROR_CODES, s) ? (s as ErrorCode) : undefined;
}
