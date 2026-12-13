/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

import type { Done } from "./runner-exec.ts";

export class InfrastructureFailure extends Error {}

/** Recognize filesystem diagnostics and explicit build gateway availability errors. */
export function infrastructureReason(error: unknown): string | undefined {
  if (error instanceof InfrastructureFailure) return error.message;
  const text = error instanceof Error ? error.message : String(error);
  if (
    (error instanceof Error && (error as NodeJS.ErrnoException).code === "ENOSPC") ||
    /\b(?:ENOSPC|no space left on device|insufficient (?:free )?disk space)\b/i.test(text)
  )
    return "Insufficient disk space (ENOSPC).";
  if (
    /\b(?:no build nodes? (?:answered|available)|build node (?:is unavailable|unavailable)|no (?:reachable|available) build nodes?)\b/i.test(
      text,
    )
  )
    return "No build node is available.";
  return undefined;
}

/**
 * Machine interruptions are read from the stopped text and the failure text (lead, stderr) only.
 * Stdout is never scanned: a test that prints "ENOSPC" is not a disk failure.
 */
export function requireInfrastructure(done: Done, agent = false): void {
  if (done.ok()) return;
  const reason = infrastructureReason([done.stopped, done.lead, done.err].join("\n"));
  if (reason !== undefined) throw new InfrastructureFailure(reason);
  if (agent && done.startup !== undefined) throw new InfrastructureFailure(done.startup);
}
