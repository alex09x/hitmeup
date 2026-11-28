/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Client errors (crates/hitmeup-client/src/error.rs). A server error keeps
// every field of the `{"error": {...}}` body, so callers and agents can act
// on it.

import { errorCode } from "@hitmeup/proto";
import { z } from "zod";

/** The server's error body, complete; `status` is filled in by the client. */
export const ServerError = z.object({
  code: z.string(),
  message: z.string(),
  hint: z.string().nullable().default(null),
  retryable: z.boolean().default(false),
  refetch: z.boolean().default(false),
  retry_after_s: z.number().int().min(0).nullable().default(null),
  docs: z.string().nullable().default(null),
  status: z.number().int().default(0),
});
export type ServerError = z.infer<typeof ServerError>;
export const Envelope = z.object({ error: ServerError });

/** Whether `e` carries a code this client knows from the catalogue. */
export const knownCode = (e: ServerError) => errorCode(e.code) !== undefined;

/**
 * What went wrong in a call: the server answered with an API error, the
 * server could not be reached, the reply broke the protocol, or the local
 * configuration is wrong (a bad URL, an unreadable CA file).
 */
export type ClientErrorKind = "server" | "transport" | "protocol" | "config";

const PREFIX: Record<ClientErrorKind, string> = {
  server: "",
  transport: "cannot reach the server: ",
  protocol: "unexpected reply from the server: ",
  config: "",
};

export class ClientError extends Error {
  override readonly name = "ClientError";

  private constructor(
    readonly kind: ClientErrorKind,
    /** The text after the kind's prefix. */
    readonly detail: string,
    /** The server's error, for kind `server`. */
    readonly server?: ServerError,
  ) {
    super(`${PREFIX[kind]}${detail}`);
  }

  static fromServer(e: ServerError): ClientError {
    return new ClientError("server", `${e.code}: ${e.message}${e.hint ? ` ${e.hint}` : ""}`, e);
  }
  static transport(detail: string): ClientError {
    return new ClientError("transport", detail);
  }
  static protocol(detail: string): ClientError {
    return new ClientError("protocol", detail);
  }
  static config(detail: string): ClientError {
    return new ClientError("config", detail);
  }

  /** The server's code, or a local `client.*` code. */
  get code(): string {
    return this.server?.code ?? `client.${this.kind}`;
  }

  /** Whether the token is missing, unknown or revoked. */
  get isAuth(): boolean {
    return this.code === "auth.invalid" || this.code === "auth.required";
  }

  /**
   * Whether a proxy in front of the server answered for it while it is down:
   * 502, 503 or 504 with no API error body.
   */
  get gatewayDown(): boolean {
    return this.kind === "protocol" && gatewayDown(this.detail);
  }
}

/** Whether a protocol error text is a 502, 503 or 504 with no API error body. */
export const gatewayDown = (detail: string) =>
  ["HTTP 502 ", "HTTP 503 ", "HTTP 504 "].some((s) => detail.includes(s)) &&
  detail.endsWith("without an error body");
