/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The failed checks and the conflict of a Run or of the Queue's refusal, as
// the Ticket card carries them in JSON: bounded, masked, with an explicit
// `truncated` mark (the same rules as the text card, proto check-report.ts).

import { checkReport } from "@hitmeup/proto";
import type { ProjectDb } from "@hitmeup/store/src/project/index.ts";
import { queueRefusal } from "@hitmeup/store/src/project/queue.ts";
import type { Ticket } from "@hitmeup/store/src/project/work.ts";

type Json = Record<string, unknown>;

const object = (v: unknown): Json => (v !== null && typeof v === "object" ? (v as Json) : {});

/** The failed checks and the conflict a facts object names. */
export function factsReport(facts: unknown) {
  const f = object(facts);
  return {
    failed_checks: checkReport.failed(f.checks),
    conflict: checkReport.conflicted(f.conflicts),
  };
}

/** What the Queue kept of refusing Ticket `t`'s candidate; null when it kept nothing for it now. */
export function refusalView(db: ProjectDb, t: Ticket): Json | null {
  const r = queueRefusal(db, t);
  if (r === null) return null;
  let facts: unknown = null;
  try {
    facts = JSON.parse(r.facts);
  } catch {}
  const { failed_checks, conflict } = factsReport(facts);
  if (failed_checks.length === 0 && conflict.length === 0) return null;
  return { candidate: r.candidate, failed_checks, conflict };
}
