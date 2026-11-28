/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The API error body: `{"error": {...}}` (crates/hitmeup-proto/src/error.rs).

import { type ErrorCode, httpStatus } from "./error-code.ts";

/** The JSON body of an API error, with its fields in the wire order. */
export interface ApiErrorBody {
  error: {
    code: ErrorCode;
    message: string;
    hint: string | null;
    retryable: boolean;
    refetch: boolean;
    retry_after_s: number | null;
    docs: string;
  };
}

/** An API error. */
export class ApiError extends Error {
  hint: string | null = null;
  /** Whether retrying the same request may succeed. */
  retryable = false;
  /** Whether the client should refetch state before retrying. */
  refetch = false;
  /** Seconds to wait before retrying. */
  retryAfterS: number | null = null;

  constructor(
    readonly code: ErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "ApiError";
  }

  /** Attach a hint: what to do next, written for an LLM reader. */
  withHint(hint: string): this {
    this.hint = hint;
    return this;
  }

  /** Mark retryable, optionally after a delay. */
  retryAfter(seconds: number | null): this {
    this.retryable = true;
    this.retryAfterS = seconds;
    return this;
  }

  /** Mark that state should be refetched. */
  withRefetch(): this {
    this.refetch = true;
    return this;
  }

  /** Documentation URL for this error's code. */
  get docs(): string {
    return `https://hitmeup.sh/errors/${this.code}`;
  }

  /** HTTP status of this error. */
  get httpStatus(): number {
    return httpStatus(this.code);
  }

  override toString(): string {
    return `${this.code}: ${this.message}`;
  }

  toJSON(): ApiErrorBody {
    return {
      error: {
        code: this.code,
        message: this.message,
        hint: this.hint,
        retryable: this.retryable,
        refetch: this.refetch,
        retry_after_s: this.retryAfterS,
        docs: this.docs,
      },
    };
  }

  /** `address.syntax` with a caller-supplied hint. */
  static addressSyntax(message: string, hint: string): ApiError {
    return new ApiError("address.syntax", message).withHint(hint);
  }

  /** Credentials missing. */
  static authRequired(): ApiError {
    return new ApiError("auth.required", "Authentication is required.").withHint(
      "Send a valid bearer token, or run `hmu login` to obtain one.",
    );
  }

  /** Credentials rejected. */
  static authInvalid(): ApiError {
    return new ApiError("auth.invalid", "The credentials are invalid.").withHint(
      "The token is unknown or revoked. Log in again to get a new one.",
    );
  }

  /** Caller lacks permission. */
  static scopeForbidden(): ApiError {
    return new ApiError("scope.forbidden", "This token may not do that.").withHint(
      "Use a token with a wider scope, or ask a project owner to grant access.",
    );
  }

  /** Address did not resolve. */
  static addressNotFound(address: string): ApiError {
    return new ApiError("address.not_found", `No such address: ${address}`).withHint(
      "Check the spelling, or list known principals and groups to find the right address.",
    );
  }

  /** Resolved to nobody. */
  static noRecipients(): ApiError {
    return new ApiError("address.no_recipients", "The address resolved to no recipients.").withHint(
      "Address at least one existing principal, group member or role holder.",
    );
  }

  /** Body over the limits. */
  static bodyTooLong(message: string): ApiError {
    return new ApiError("limits.body_too_long", message).withHint(
      "Keep the message short and attach the details as a file, then reference it in the body.",
    );
  }

  /** Too many recipients. */
  static fanoutExceeded(limit: number): ApiError {
    return new ApiError("limits.fanout", `Fan-out exceeds ${limit} recipients.`).withHint(
      "Send to a narrower group, or split the delivery into several messages.",
    );
  }

  /** Agent rate limit hit. */
  static rateLimited(retryAfterS: number): ApiError {
    return new ApiError("rate_limit.agent", "Agent message rate limit reached.")
      .withHint(
        "Wait for retry_after_s seconds, then send again; batch updates into fewer messages.",
      )
      .retryAfter(retryAfterS);
  }

  /** Hop limit hit. */
  static maxHops(limit: number): ApiError {
    return new ApiError("loop_guard.max_hops", `Message exceeded ${limit} hops.`).withHint(
      "This looks like an agent reply loop. Stop replying automatically and ask a human.",
    );
  }
}
