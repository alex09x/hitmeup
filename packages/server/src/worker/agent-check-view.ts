/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A connection check as the API shows it, and the checks of a catalog
// (hitmeup-server worker_machine/agents/checks.rs, its views).

import { commandDigest, REASONS } from "@hitmeup/proto";
import type { StoredCatalog } from "@hitmeup/store/src/server/agent-catalog.ts";
import {
  type AgentCheck,
  checkResultToWire,
  isOpen,
} from "@hitmeup/store/src/server/agent-check-end.ts";
import { lastResult } from "@hitmeup/store/src/server/agent-checks.ts";
import { rfc3339 } from "../secret.ts";

type Json = Record<string, unknown>;

/** A check; `reason` is a plain sentence for a check that expired or whose agent did not answer. */
export function checkView(k: AgentCheck): Json {
  const why = k.result?.reason;
  return {
    id: k.id,
    agent: k.agent,
    digest: k.digest,
    state: k.state,
    created_at: rfc3339(k.created_at),
    taken_at: k.taken_at === null ? null : rfc3339(k.taken_at),
    finished_at: k.finished_at === null ? null : rfc3339(k.finished_at),
    result: k.result === null ? null : checkResultToWire(k.result),
    reason: k.reason ?? (why === undefined || why === null ? null : REASONS[why]),
  };
}

/** Agent name → `{open, last, found?}`: the checks of the command it has now. */
export function ofCatalog(s: StoredCatalog, checks: readonly AgentCheck[]): Json {
  const out: Json = {};
  for (const a of s.catalog.agents) {
    const digest = commandDigest(a.command, a.name);
    const mine = checks.filter((k) => k.agent === a.name && k.digest === digest);
    const open = mine.findLast((k) => isOpen(k));
    const last = mine.findLast((k) => !isOpen(k));
    if (open === undefined && last === undefined) continue;
    const v: Json = {
      open: open === undefined ? null : checkView(open),
      last: last === undefined ? null : checkView(last),
    };
    // The last check expired: the result before it still holds.
    const found = lastResult(checks, a.name, digest);
    if (found !== undefined && last !== undefined && last.id !== found.id)
      v.found = checkView(found);
    out[a.name] = v;
  }
  return out;
}
