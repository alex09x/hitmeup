/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// How long an agent Run may take: the project's effective limit for the role
// of the Run, as the server's hand-off tells it (`run_limit_s`), but never
// more than the local cap the machine's owner wrote in the role file
// (`timeout_s`). A role file without a cap leaves the setting alone.

/** What a hand-off from an older server, with no limit, falls back to (s). */
export const FALLBACK_RUN_LIMIT_S = 1800;

const positive = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v > 0;

/** The wall time (ms) of a Run whose hand-off is `h`, under the role file's `cfg`. */
export function runLimitMs(cfg: { timeout_s?: number | undefined }, h: unknown): number {
  const told = (h as { run_limit_s?: unknown } | null)?.run_limit_s;
  const cap = positive(cfg.timeout_s) ? cfg.timeout_s : undefined;
  const set = positive(told) ? told : undefined;
  const s = Math.min(set ?? cap ?? FALLBACK_RUN_LIMIT_S, cap ?? Number.POSITIVE_INFINITY);
  return s * 1000;
}
