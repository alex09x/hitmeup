/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// API errors on their way to the client (hitmeup-server error.rs): the
// store's rule violations become their API codes, anything else is
// `server.internal` (the cause is logged, never sent).

import { ApiError, DEFAULT_LIMITS } from "@hitmeup/proto";
import { StoreError } from "@hitmeup/store";

/** `server.internal`; the cause is logged, never sent. */
export function internal(cause: unknown): ApiError {
  console.error("internal error:", cause);
  return new ApiError("server.internal", "The server failed to handle the request.")
    .withHint("Retry later; if it persists, check the hmud log.")
    .retryAfter(null);
}

/** `request.invalid` with a reason. */
export const invalid = (reason: string) =>
  new ApiError("request.invalid", reason).withHint(
    "Fix the request body or parameters and send it again.",
  );

/** The request body is over the envelope limit. */
export const envelopeTooLarge = () =>
  new ApiError(
    "limits.envelope",
    `The request body is larger than ${DEFAULT_LIMITS.envelopeBytes} bytes.`,
  ).withHint("Send less data; put large content in an attachment.");

/** A Run that is not its Ticket's any more, as the API says it. */
export const runGone = () =>
  new ApiError(
    "work.run_gone",
    "This Run is not its Ticket's any more (the Ticket was moved, the claim expired, or the device may not run).",
  ).withHint("Stop the Run. Its result is not used.");

/** Milliseconds as whole seconds, rounded up; a negative wait is one second (Rust's `u64::try_from(..).unwrap_or(1)`). */
function seconds(ms: number): number {
  const s = Math.trunc((ms + 999) / 1000);
  return s < 0 ? 1 : s;
}

const api = (code: ConstructorParameters<typeof ApiError>[0], message: string, hint: string) =>
  new ApiError(code, message).withHint(hint);

/**
 * A store error as the API says it. `not_found` stays internal here: routes
 * map it with their own context.
 */
export function fromStore(e: StoreError): ApiError {
  const d = e.detail;
  switch (d.kind) {
    case "name_taken":
      return api("name.taken", "The name is taken.", "Choose another name.");
    case "idempotency_key_reused":
      return api(
        "idempotency.key_reused",
        "This Idempotency-Key was used with a different request.",
        "Use a new key for a new request; reuse a key only to retry the same request.",
      );
    case "forbidden":
      return ApiError.scopeForbidden();
    case "stale":
      return new ApiError(
        "work.stale",
        `This item changed since it was read (it is at revision ${d.rev} now); nothing was changed.`,
      )
        .withHint("Read it again, then decide again.")
        .withRefetch();
    case "blocked":
      // No names here: who asks may not see every Ticket it waits for.
      return api(
        "work.blocked",
        "This Ticket waits for other Tickets.",
        "It can be Ready when they are Done. To change what it waits for, edit it while it is in Backlog.",
      );
    case "work_rule":
      return new ApiError("work.move_refused", d.message);
    case "run_gone":
      return runGone();
    case "directory_changed":
      return new ApiError(
        "audience.changed",
        "The group's members or roles changed while this was being sent; nothing was sent.",
      )
        .withHint("Send it again: it will be addressed to the group as it is now.")
        .retryAfter(null);
    case "replica_read_only":
      return api(
        "feature.unavailable",
        "This group is another project's: it can't be posted to here yet.",
        "Post in the owner's project, or wait for posting through links.",
      );
    case "authority_lost":
      return ApiError.scopeForbidden().withHint(`Not allowed any more: ${d.message}.`);
    case "fanout_exceeded":
      return ApiError.fanoutExceeded(d.limit);
    case "inbox_full":
      return api(
        "limits.inbox_full",
        `The inbox of recipient ${d.recipient} is full of unhandled wake deliveries.`,
        "Wake fewer recipients (send passively), or retry after they catch up.",
      );
    case "delivery_taken":
      return new ApiError(
        "delivery.taken",
        `Another session of this agent (${d.by}) is handling this delivery.`,
      )
        .withHint(
          "Leave it to that session, or wait until its lease lapses (10 minutes without renewal), then take it.",
        )
        .withRefetch();
    case "rate_limited":
      return new ApiError(
        "rate_limit.agent",
        "This agent sent too many messages in the last 10 minutes.",
      )
        .withHint("Wait, then send one summary instead of many small messages.")
        .retryAfter(seconds(d.retry_after_ms));
    default:
      return fromStoreRest(e);
  }
}

function fromStoreRest(e: StoreError): ApiError {
  const d = e.detail;
  switch (d.kind) {
    case "enroll_rejected":
      return api(
        "enroll.code_invalid",
        "The enrollment code or nonce is wrong, used, expired or locked.",
        "Ask the agent's owner for a new code (`hmu agent enroll <project>/<agent> --code`) and start again.",
      );
    case "challenge_rejected":
      return api(
        "auth.challenge_invalid",
        "The sign-in challenge is unknown, used, expired or for another device or binding.",
        "Request a new challenge and sign it at once.",
      );
    case "blob_gone":
      return api(
        "request.invalid",
        "An attachment's content isn't stored any more.",
        "Upload the file again, then send.",
      );
    case "attachment_denied":
      return ApiError.addressNotFound(`attachment ${d.name}`);
    case "storage_full":
      return api(
        "limits.storage",
        `The project's attachment storage (${d.limit} bytes) is full.`,
        "Ask a project admin to free space (shorter attachment retention) or raise the limit.",
      );
    case "device_revoked":
      return api(
        "auth.device_revoked",
        "This device can't sign in any more: it was revoked or re-keyed.",
        "Enroll this machine again: `hmu agent enroll <project>/<agent> --replace`.",
      );
    case "agent_unavailable":
      return api(
        "auth.invalid",
        "The agent can't sign in: it is paused, its device was revoked or re-keyed, or its owner left.",
        "Ask the agent's owner to resume it or enroll this machine again.",
      );
    case "last_owner":
      return api(
        "scope.last_owner",
        "The project would have no owner.",
        "Make someone else an owner first.",
      );
    default:
      return internal(e);
  }
}

/** Any thrown value as an API error. */
export function toApi(e: unknown): ApiError {
  if (e instanceof ApiError) return e;
  if (e instanceof StoreError) return fromStore(e);
  return internal(e);
}

/** The JSON response of `e`, with `Retry-After` when it has a delay. */
export function errorResponse(e: ApiError): Response {
  const headers = new Headers({ "content-type": "application/json" });
  if (e.retryAfterS !== null) headers.set("retry-after", String(e.retryAfterS));
  return new Response(JSON.stringify(e.toJSON()), { status: e.httpStatus, headers });
}
