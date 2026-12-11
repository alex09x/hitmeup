/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The automatic path of a Request with the `auto` flag (a trusted author's
// issue, project setting on; no Rust counterpart): the Request goes into
// Shaping when it is made. Its draft plan is not accepted here: under
// `plan_approval` auto a plan reviewer decides, under `person` a person does.
// Whatever needs a person (a question, a failed Shape Run, an open comment)
// leaves the Request exactly where it would stop without the flag.

import type { Database } from "bun:sqlite";
import { type By, requestTx } from "./work.ts";
import { record } from "./work-shape.ts";

/** Take the new Request `id` (in Inbox, line `line`) into Shaping, as a person would. */
export function autoShapeTx(tx: Database, id: string, by: By, line: string): void {
  const r = requestTx(tx, id);
  if (r === null || !r.auto || r.state !== "inbox") return;
  record(
    tx,
    r,
    "shaping",
    by,
    "auto_shaping",
    "A trusted author's issue runs automatically.",
    line,
  );
}
