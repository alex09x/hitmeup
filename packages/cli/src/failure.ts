/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// How a command fails (crates/hmu/src/commands.rs): an exit status, a
// one-line message, a stable code and, for server errors, the server's full
// error body, which `--json` prints for agents to act on.

import { ClientError, type ServerError } from "@hitmeup/client";
import { EXIT_AUTH, EXIT_ERROR } from "./env.ts";

export class Failure extends Error {
  override readonly name = "Failure";

  constructor(
    readonly code: number,
    message: string,
    readonly errorCode: string,
    readonly server?: ServerError,
  ) {
    super(message);
  }

  /** The `--json` form: `{"error": {...}, "exit_code": n}`, the server's body when there is one. */
  toJson(): unknown {
    const error = this.server ?? {
      code: this.errorCode,
      message: this.message,
      hint: null,
      retryable: false,
      refetch: false,
      retry_after_s: null,
    };
    return { error, exit_code: this.code };
  }
}

/** A local failure with a `client.*` code. */
export const fail = (errorCode: string, message: string) =>
  new Failure(EXIT_ERROR, message, errorCode);

export const notLoggedIn = () =>
  new Failure(
    EXIT_AUTH,
    "not logged in. Run `hmu login --server https://<your server>`.",
    "client.not_logged_in",
  );

/** A client error as a failure, with the server's body; a rejected token means log in again (exit 3). */
export function api(e: unknown): Failure {
  if (e instanceof Failure) return e;
  if (!(e instanceof ClientError)) throw e;
  if (e.isAuth) {
    const message = "the login is no longer valid (revoked or expired). Run `hmu login`.";
    return new Failure(EXIT_AUTH, message, e.code, e.server);
  }
  return new Failure(EXIT_ERROR, e.message, e.code, e.server);
}

/** `p`, with a client error turned into a failure. */
export async function call<T>(p: Promise<T>): Promise<T> {
  try {
    return await p;
  } catch (e) {
    throw api(e);
  }
}
