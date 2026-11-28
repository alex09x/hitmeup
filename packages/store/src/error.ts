/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The store's errors (hitmeup-store error.rs): one class, the variant in
// `detail`, the message as the Rust Display says it.

export type StoreErrorDetail =
  | { kind: "sqlite"; message: string; code?: string }
  | { kind: "io"; message: string }
  | { kind: "migration"; version: number; message: string }
  | { kind: "schema_too_new"; found: number; supported: number }
  | { kind: "not_found" }
  | { kind: "setup_token_invalid" }
  | { kind: "setup_already_done" }
  | { kind: "last_passkey" }
  | { kind: "device_code_state" }
  | { kind: "ceremony_rejected" }
  | { kind: "device_unavailable" }
  | { kind: "forbidden" }
  | { kind: "fanout_exceeded"; limit: number }
  | { kind: "inbox_full"; recipient: string }
  | { kind: "invite_used" }
  | { kind: "invite_expired" }
  | { kind: "already_member" }
  | { kind: "directory_changed" }
  | { kind: "already_linked" }
  | { kind: "ambiguous" }
  | { kind: "delivery_taken"; by: string }
  | { kind: "rate_limited"; retry_after_ms: number }
  | { kind: "enroll_rejected" }
  | { kind: "challenge_rejected" }
  | { kind: "agent_unavailable" }
  | { kind: "device_revoked" }
  | { kind: "blob_gone" }
  | { kind: "attachment_denied"; name: string }
  | { kind: "storage_full"; limit: number }
  | { kind: "last_owner" }
  | { kind: "name_taken" }
  | { kind: "idempotency_key_reused" }
  | { kind: "invalid"; message: string }
  | { kind: "stale"; rev: number }
  | { kind: "blocked"; by: string }
  | { kind: "run_gone" }
  | { kind: "work_rule"; message: string }
  | { kind: "review_policy_unavailable" }
  | { kind: "queue_policy_unavailable" }
  | { kind: "replica_read_only" }
  | { kind: "authority_lost"; message: string };

export type StoreErrorKind = StoreErrorDetail["kind"];

function describe(d: StoreErrorDetail): string {
  switch (d.kind) {
    case "sqlite":
      return `sqlite: ${d.message}`;
    case "io":
      return `io: ${d.message}`;
    case "migration":
      return `migration to v${d.version} failed: ${d.message}`;
    case "schema_too_new":
      return `database schema v${d.found} is newer than supported v${d.supported}`;
    case "not_found":
      return "not found";
    case "setup_token_invalid":
      return "setup token unknown, expired or used";
    case "setup_already_done":
      return "setup already completed";
    case "last_passkey":
      return "cannot delete the last passkey without unused recovery codes";
    case "device_code_state":
      return "device code not in a valid state for this operation";
    case "ceremony_rejected":
      return "ceremony rejected";
    case "device_unavailable":
      return "device revoked, not owned by the account, or account disabled";
    case "forbidden":
      return "not allowed";
    case "fanout_exceeded":
      return `fan-out over ${d.limit}`;
    case "inbox_full":
      return `inbox of ${d.recipient} is full`;
    case "invite_used":
      return "invite used";
    case "invite_expired":
      return "invite expired";
    case "already_member":
      return "already a member";
    case "directory_changed":
      return "the group's directory changed";
    case "already_linked":
      return "already linked";
    case "ambiguous":
      return "ambiguous";
    case "delivery_taken":
      return `delivery taken by session ${d.by}`;
    case "rate_limited":
      return `rate limited for ${d.retry_after_ms} ms`;
    case "enroll_rejected":
      return "enrollment rejected";
    case "challenge_rejected":
      return "challenge rejected";
    case "agent_unavailable":
      return "agent unavailable";
    case "device_revoked":
      return "device revoked";
    case "blob_gone":
      return "attachment content gone";
    case "attachment_denied":
      return `attachment ${d.name} not accessible`;
    case "storage_full":
      return `project storage full (${d.limit} bytes)`;
    case "last_owner":
      return "the project would have no owner left";
    case "name_taken":
      return "name already taken";
    case "idempotency_key_reused":
      return "idempotency key reused with a different request";
    case "invalid":
      return `invalid stored value: ${d.message}`;
    case "stale":
      return `the item is at revision ${d.rev} now`;
    case "blocked":
      return `blocked by ${d.by}`;
    case "run_gone":
      return "the run is gone";
    case "work_rule":
    case "authority_lost":
      return d.message;
    case "review_policy_unavailable":
      return "The review needs a Runner that allows its repository and check profile revision.";
    case "queue_policy_unavailable":
      return "This Queue device's policy does not allow the candidate's repository and check profile revision.";
    case "replica_read_only":
      return "replica group";
  }
}

export class StoreError extends Error {
  readonly detail: StoreErrorDetail;

  constructor(detail: StoreErrorDetail, options?: { cause?: unknown }) {
    super(describe(detail), options);
    this.name = "StoreError";
    this.detail = detail;
  }

  get kind(): StoreErrorKind {
    return this.detail.kind;
  }

  /** `e` as a store error: SQLite and file errors are wrapped as such. */
  static from(e: unknown): StoreError {
    if (e instanceof StoreError) return e;
    if (e instanceof Error && e.name === "SQLiteError") {
      const code = (e as Error & { code?: unknown }).code;
      return new StoreError(
        typeof code === "string"
          ? { kind: "sqlite", message: e.message, code }
          : { kind: "sqlite", message: e.message },
        { cause: e },
      );
    }
    const message = e instanceof Error ? e.message : String(e);
    return new StoreError({ kind: "io", message }, { cause: e });
  }
}

/** Whether `e` is a store error of `kind`. */
export function isKind(e: unknown, kind: StoreErrorKind): e is StoreError {
  return e instanceof StoreError && e.kind === kind;
}

/** Run `f`; any error it throws comes out as a StoreError. */
export function wrap<T>(f: () => T): T {
  try {
    return f();
  } catch (e) {
    throw StoreError.from(e);
  }
}
