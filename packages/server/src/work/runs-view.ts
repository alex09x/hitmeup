/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A Run as the API shows it (hitmeup-server work/runs/serialization.rs, the
// route of routes/work_board/cards.rs and as_agent of work/runs.rs).

import { activity, mask, type Provider, Route, routeSummary } from "@hitmeup/proto";
import type { ProjectDb } from "@hitmeup/store/src/project/index.ts";
import { principal } from "@hitmeup/store/src/project/principals.ts";
import { workRunActivity } from "@hitmeup/store/src/project/work-run-activity.ts";
import { workRunRoute } from "@hitmeup/store/src/project/work-run-route.ts";
import { workRunUsage } from "@hitmeup/store/src/project/work-run-usage.ts";
import type { Run } from "@hitmeup/store/src/project/work-runs.ts";
import type { Project } from "@hitmeup/store/src/server/projects.ts";
import { internal } from "../errors.ts";
import type { InProject } from "../projects.ts";
import { rfc3339 } from "../secret.ts";
import { factsReport } from "./check-view.ts";

type Json = Record<string, unknown>;

/** How many Runs of a Ticket a view of it lists (the newest). */
export const RUNS_SHOWN = 20;

/** The newest activity entries shown with a Run. */
const ACTIVITY_SHOWN = 200;

/** One check as a Runner reports it. */
export interface Check {
  argv: string[];
  /** The exit status; null: it did not end by itself (killed, not run). */
  exit: number | null;
  secs: number;
  /** A few last lines of what it said, for a person. */
  tail?: string;
  /** The Runner skipped this check after an earlier check failed. */
  skipped?: boolean;
  /** Left for the full test by the Ticket test scope: not run, not a failure. */
  left?: boolean;
  /** The Queue cut the output to its last characters before keeping it. */
  tail_cut?: boolean;
  /** The number of the check's entry in the Run's activity list; none when it did not run. */
  entry?: number | undefined;
  /** The command line for a person: masked as the entry title is, but whole. Not compared. */
  shown?: string | undefined;
}

export const passed = (c: Check) => c.left === true || (c.exit === 0 && c.skipped !== true);

/** The route of the newest Run that has one, with its summary sentence; null when none reads as one. */
export function routeView(saved: string | null): Json | null {
  if (saved === null) return null;
  let v: unknown;
  try {
    v = JSON.parse(saved);
  } catch {
    return null;
  }
  const r = Route.safeParse(v);
  if (!r.success) return null;
  return { ...(r.data as Json), summary: routeSummary(r.data) };
}

/** The most of a failed check's output the next Run is given (characters). */
const FAILED_OUTPUT = 2000;

/**
 * The checks that failed in the result of `run`, for the Run that follows it:
 * the command, its exit status and the end of what it said. Null when no
 * check of the result failed, or the Run left no result that reads.
 */
export function failedChecks(run: Run): Json[] | null {
  if (run.facts === null) return null;
  let checks: unknown;
  try {
    checks = (JSON.parse(run.facts) as Json).checks;
  } catch {
    return null;
  }
  if (!Array.isArray(checks)) return null;
  const failed = (checks as Check[]).filter((c) => c.skipped !== true && !passed(c));
  if (failed.length === 0) return null;
  return failed.map((c) => {
    const tail = [...(c.tail ?? "")];
    return {
      argv: c.argv,
      exit: c.exit,
      output: tail.slice(Math.max(0, tail.length - FAILED_OUTPUT)).join(""),
    };
  });
}

/** The Ticket test scope the checks of `run` ran in, as kept with them; null for a result that kept none. */
export function checkScope(run: Run): "affected" | "full" | null {
  if (run.facts === null) return null;
  try {
    const s = (JSON.parse(run.facts) as Json).test_scope;
    return s === "affected" || s === "full" ? s : null;
  } catch {
    return null;
  }
}

/** The checks of a candidate as a review sees them; only executed checks can establish a result. */
export function reviewChecks(run: Run): Json[] | null {
  if (run.facts === null) return null;
  let data: Json;
  try {
    data = JSON.parse(run.facts) as Json;
  } catch (e) {
    throw internal(e);
  }
  if (!("checks" in data)) return null;
  const checks = data.checks as Check[];
  return checks.map((check) => {
    let status = "failed";
    if (check.left === true) status = "left_for_full_test";
    else if (check.skipped === true) status = "skipped";
    else if (passed(check)) status = "passed";
    // The last 600 characters of what it said.
    const tail = [...(check.tail ?? "")];
    return {
      argv: check.argv,
      status,
      exit: check.exit,
      secs: check.secs,
      output: tail.slice(Math.max(0, tail.length - 600)).join(""),
    };
  });
}

/** A Run as the API shows it, with a source's provider the caller already loaded. */
export function runWithProvider(ip: InProject, r: Run, provider: Provider | null): Json {
  let facts: unknown = null;
  if (r.facts !== null) {
    try {
      facts = JSON.parse(r.facts);
    } catch {}
  }
  if (facts !== null && typeof facts === "object" && !Array.isArray(facts)) {
    delete (facts as Json).mode;
    // The raw check output is masked here too, as on the summary, so no
    // secret-looking value leaves in `facts`.
    const checks = (facts as Json).checks;
    if (Array.isArray(checks)) {
      for (const c of checks as unknown[]) {
        if (c === null || typeof c !== "object") continue;
        const x = c as Json;
        if (typeof x.tail === "string") x.tail = x.tail.split("\n").map(mask).join("\n");
        if (typeof x.shown === "string") x.shown = activity.line(x.shown);
      }
    }
  }
  let verdict: unknown = null;
  if (r.verdict !== null) {
    try {
      verdict = JSON.parse(r.verdict);
    } catch {}
  }
  let ocr: unknown;
  if (r.ocr !== null) {
    try {
      ocr = JSON.parse(r.ocr);
    } catch {}
  }
  const a = workRunActivity(ip.db, r.id, ACTIVITY_SHOWN);
  return {
    // With its summary sentence, as on a card: the page shows that line.
    route: routeView(workRunRoute(ip.db, r.id)),
    activity:
      a.source !== null || a.total > 0
        ? { source: a.source, entries: a.entries, total: a.total }
        : null,
    // What the ACP agent reported its session uses; null when it did not.
    usage: workRunUsage(ip.db, r.id),
    id: r.id,
    fence: r.fence,
    state: r.state,
    purpose: r.purpose,
    family: r.family,
    candidate: r.candidate_id,
    provider,
    by: principal(ip.db, r.agent_id)?.name ?? null,
    machine: r.machine,
    ticket_rev: r.ticket_rev,
    criteria_rev: r.criteria_rev,
    repo: r.repo,
    base: r.base,
    profile: r.profile,
    profile_rev: r.profile_rev,
    base_sha: r.base_sha,
    head_sha: r.head_sha,
    ref: r.ref_name,
    report: r.report,
    why: r.why,
    facts,
    // The checks that failed (the end of their output, bounded and masked) and the conflict.
    ...factsReport(facts),
    verdict,
    // Only a review that came with the record has it.
    ...(ocr === undefined ? {} : { ocr }),
    lease_until: r.state === "claimed" ? rfc3339(r.lease_until) : null,
    created_at: rfc3339(r.created_at),
    ended_at: r.ended_at === null ? null : rfc3339(r.ended_at),
  };
}

/** The caller as `agentId` (for a line the server writes for a Run whose Runner is silent); null when it is gone. */
export function asAgent(project: Project, db: ProjectDb, agentId: string): InProject | null {
  const me = principal(db, agentId);
  if (me === null || me.removed_at !== null) return null;
  return { project, db, me, session_id: null, scope: null };
}
