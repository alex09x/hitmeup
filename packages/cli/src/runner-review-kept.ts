/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The verdict a Ticket review Run took, kept by the worker for its recovery (no
// Rust counterpart). Once the Run's end has a verdict (from the reviewer's file
// or from its last message), the worker writes it beside the review scope, in
// the Run folder: `review.verdict.json` for scope `review/`. The scope may be
// one the reviewer made read-only; the Run folder is the worker's. If the
// server then says the Run is gone, the folder is a carry-over that holds the
// verdict, and a Run that goes on from it (the same Run resumed, or the next
// review Run of the Ticket with the same start) skips the reviewer and sends
// the kept verdict. A reviewer that starts again in the scope drops it first.

import { rmSync, writeFileSync } from "node:fs";
import { basename, dirname } from "node:path";
import { review } from "@hitmeup/proto";
import { closeDir, openDir, type Pinned, readNamed } from "./runner-report.ts";
import { criterionIds, readVerdict } from "./runner-review.ts";

/** The kept verdict file of review scope `scope`: beside it, in the Run folder. */
export const keptVerdictPath = (scope: string): string => `${scope}.verdict.json`;

/** Keep verdict `v` of review scope `scope`; throws when it cannot be written. */
export function keepVerdict(scope: string, v: review.Verdict): void {
  const path = keptVerdictPath(scope);
  try {
    // Made new, never written through a link that may be there.
    rmSync(path, { force: true });
    writeFileSync(path, JSON.stringify(v), { flag: "wx" });
  } catch (e) {
    throw new Error(
      `the verdict could not be kept for the Run's recovery: ${(e as Error).message}`,
    );
  }
}

/** Drop the kept verdict of review scope `scope` before a reviewer works there again. */
export function dropKept(scope: string): void {
  rmSync(keptVerdictPath(scope), { force: true });
}

/**
 * The kept verdict of review scope `scope`, checked against the criteria of
 * hand-off `h`; undefined when there is none or it does not hold. Read as the
 * Run's end reads a file: a regular file with one name, never through a link.
 */
export function keptVerdict(h: unknown, scope: string): review.Verdict | undefined {
  let open: Pinned;
  try {
    open = openDir(dirname(scope));
  } catch {
    return undefined;
  }
  try {
    const text = readNamed(open, basename(keptVerdictPath(scope)), 8 * review.VERDICT_BYTES);
    return readVerdict(h, text, criterionIds(h));
  } catch {
    return undefined;
  } finally {
    closeDir(open);
  }
}
