/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A JSON-RPC error of the A2A endpoint, with its HTTP status (hitmeup-server
// a2a/rpc.rs RpcError, a2a/send.rs invalid and internal).

import { errorCode } from "./codec.ts";

export class RpcError extends Error {
  constructor(
    readonly code: number,
    message: string,
    readonly status = 200,
    readonly data: unknown = null,
  ) {
    super(message);
  }

  /** A waiting send whose task did not finish in time (or the server is stopping): HTTP 503, retryable. */
  static unfinished(taskId: string): RpcError {
    return new RpcError(
      errorCode.INTERNAL_ERROR,
      `task ${taskId} is not finished yet: retry the same SendMessage, or GetTask`,
      503,
      { taskId },
    );
  }

  /** No room now (`why`): HTTP 503, retryable with the same messageId. */
  static busy(why: string): RpcError {
    return new RpcError(
      errorCode.INTERNAL_ERROR,
      `${why}: retry later with the same messageId`,
      503,
    );
  }

  /** A refused credential: HTTP 401. */
  static unauthenticated(): RpcError {
    return new RpcError(
      errorCode.INVALID_REQUEST,
      "unauthenticated: a live credential for this agent",
      401,
    );
  }

  /** A server fault (no details): HTTP 500. */
  static fault(): RpcError {
    return new RpcError(errorCode.INTERNAL_ERROR, "server error", 500);
  }
}

/** INVALID_PARAMS with `m`. */
export const invalid = (m: string) => new RpcError(errorCode.INVALID_PARAMS, m);

/** INTERNAL_ERROR naming `e`. */
export const internal = (e: unknown) =>
  new RpcError(errorCode.INTERNAL_ERROR, e instanceof Error ? e.message : String(e));
