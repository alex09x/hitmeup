/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A Queue device's step on its landing entry, as it sends it
// (hitmeup-server routes/work_queue/action.rs, reuse.rs). The Queue lands a
// candidate on the Runner's own checks only when the server proves it from
// its records: the very commit and base, the profile revision, every check
// passed, on a machine of the same owner.

import { GroupConflict, oneLine, RULES_MISSING_MAX, review, ulid } from "@hitmeup/proto";
import { StoreError } from "@hitmeup/store";
import { agentOwner } from "@hitmeup/store/src/project/agents.ts";
import type { Entry, Step } from "@hitmeup/store/src/project/queue.ts";
import { type Run, workRun } from "@hitmeup/store/src/project/work-runs.ts";
import { workProfile } from "@hitmeup/store/src/project/work-setup.ts";
import { z } from "zod";
import { invalid } from "../errors.ts";
import type { InProject } from "../projects.ts";
import { bounded, cut } from "../work/core.ts";
import {
  acceptedByPerson,
  type Check,
  facts as factsOf,
  green,
  sha,
  withShown,
} from "../work/runs-core.ts";

export const CheckReq = z.object({
  argv: z.array(z.string()),
  exit: z.number().int().nullable(),
  secs: z.number(),
  tail: z.string().default(""),
  skipped: z.boolean().default(false),
  /** The number of the check's activity entry; a skipped check has none. */
  entry: z.number().int().min(0).optional(),
  /** The check's command line masked for a person; `argv` stays as it is. */
  shown: z.string().optional(),
});

/** A check as Rust serializes it: `skipped` only when true; `entry` and `shown` when given. */
export const wireCheck = (c: z.infer<typeof CheckReq>) => {
  const w: Record<string, unknown> = { argv: c.argv, exit: c.exit, secs: c.secs, tail: c.tail };
  if (c.skipped) w.skipped = true;
  return withShown(w, c);
};

/** The most characters of a check's output the Queue keeps when it refuses a candidate. */
const RED_TAIL = 16 * 1024;

/** A link the Queue reports: https, one token, short. */
const link = z
  .string()
  .max(500)
  .regex(/^https:\/\/[^\s]+$/, "Give an https link.");

/** The knowledge-base entries of the project's rules the Queue could not fetch, each with its reason: kept whole. */
const rulesMissing = z
  .string()
  .refine((t) => [...t].length <= RULES_MISSING_MAX, {
    error: `The note on missing knowledge-base entries is up to ${RULES_MISSING_MAX} characters.`,
  })
  .nullish();

export const Action = z.discriminatedUnion("action", [
  z.object({ action: z.literal("renew") }),
  z.object({
    action: z.literal("intent"),
    old: z.string(),
    head: z.string(),
    checks: z.array(CheckReq),
    /** The candidate Run whose own checks of this very commit the Queue lands on; then it ran none. */
    checked_by: z.string().nullish(),
    rules_missing: rulesMissing,
  }),
  z.object({
    action: z.literal("recheck"),
    old: z.string(),
    head: z.string(),
    checks: z.array(CheckReq),
    conflicts: review.ConflictEvidence.default(() => []),
    rules_missing: rulesMissing,
  }),
  z.object({
    action: z.literal("red"),
    why: z.string(),
    manual: z.boolean().default(false),
    /** The checks that did not pass, with the end of their output. */
    checks: z.array(CheckReq).default(() => []),
    /** The base the candidate did not merge with, and the conflicted files. */
    conflicts: review.ConflictEvidence.default(() => []),
    /** The base did not merge into the group branch: the Ticket waits for the lead. */
    group_conflict: GroupConflict.optional(),
    rules_missing: rulesMissing,
  }),
  z.object({ action: z.literal("unknown"), why: z.string().nullish() }),
  z.object({ action: z.literal("refused"), base: z.string(), why: z.string() }),
  z.object({ action: z.literal("contained"), base: z.string() }),
  z.object({ action: z.literal("observed"), base: z.string(), contains_head: z.boolean() }),
  // A batch member whose chain was cut before its intent: back to waiting.
  z.object({ action: z.literal("release") }),
  // An accepted already-done candidate: main is still at its head, or main moved to `base`.
  z.object({ action: z.literal("confirm"), head_sha: z.string() }),
  z.object({ action: z.literal("main_moved"), base: z.string() }),
  // GitHub landing: a PR waits, it merged, it came back, the branch alone was pushed, the folder note.
  z.object({
    action: z.literal("github_waiting"),
    pr_number: z.number().int().min(1),
    pr_url: link,
    branch: z.string().min(1).max(200),
    branch_url: link.nullish(),
  }),
  z.object({ action: z.literal("github_merged"), base: z.string() }),
  z.object({
    action: z.literal("github_returned"),
    reason: z.enum(["closed", "checks", "required_checks", "conflict"]),
    why: z.string(),
  }),
  z.object({
    action: z.literal("github_branch"),
    branch: z.string().min(1).max(200),
    branch_url: link,
  }),
  z.object({ action: z.literal("folder_note"), note: z.string().min(1) }),
]);
export type Action = z.infer<typeof Action>;

/** The note on missing knowledge-base entries of action `a`, as kept: one bounded text, or undefined. */
const missingOf = (a: { rules_missing?: string | null | undefined }) => {
  const t = a.rules_missing?.trim() ?? "";
  return t === "" ? undefined : cut(t, RULES_MISSING_MAX);
};

/** `w` with the note on missing knowledge-base entries of `a` (only when there is one: Rust has no such field). */
function withMissing(
  w: Record<string, unknown>,
  a: { rules_missing?: string | null | undefined },
): Record<string, unknown> {
  const m = missingOf(a);
  if (m !== undefined) w.rules_missing = m;
  return w;
}

/** Facts JSON `facts` with the note on missing knowledge-base entries of `a`, when there is one. */
function factsWithMissing(
  facts: string | null,
  a: { rules_missing?: string | null | undefined },
): string | null {
  const m = missingOf(a);
  if (m === undefined) return facts;
  return JSON.stringify({ ...(facts === null ? {} : JSON.parse(facts)), rules_missing: m });
}

/** The action as Rust serializes it (for the retry key's digest). */
export function wireAction(a: Action): Record<string, unknown> {
  switch (a.action) {
    case "intent": {
      const w: Record<string, unknown> = {
        action: a.action,
        old: a.old,
        head: a.head,
        checks: a.checks.map(wireCheck),
      };
      if (a.checked_by !== undefined && a.checked_by !== null) w.checked_by = a.checked_by;
      return withMissing(w, a);
    }
    case "recheck": {
      const w: Record<string, unknown> = {
        action: a.action,
        old: a.old,
        head: a.head,
        checks: a.checks.map(wireCheck),
      };
      if (a.conflicts === null || a.conflicts.length > 0) w.conflicts = a.conflicts;
      return withMissing(w, a);
    }
    case "red": {
      const w: Record<string, unknown> = { action: a.action, why: a.why };
      if (a.manual) w.manual = true;
      if (a.checks.length > 0) w.checks = a.checks.map(wireCheck);
      if (a.conflicts === null || a.conflicts.length > 0) w.conflicts = a.conflicts;
      if (a.group_conflict !== undefined) w.group_conflict = a.group_conflict;
      return withMissing(w, a);
    }
    case "unknown":
      return a.why === undefined || a.why === null
        ? { action: a.action }
        : { action: a.action, why: a.why };
    default:
      return { ...a };
  }
}

/** What a remote said, as one line nobody is mentioned in. */
function remoteWords(s: string): string {
  const t = oneLine(s).replaceAll("@", "＠").replaceAll("%", "％");
  return t === "" ? "The remote gave no reason." : cut(t, 600);
}

const ownerOf = (ip: InProject, id: string) => agentOwner(ip.db, id)?.owner_account_id ?? null;

/** The candidate Run `c`'s own checks, when the Queue (the caller) may land on them. */
export function ownChecks(ip: InProject, c: Run, profileChecks: string): Check[] | null {
  let checks: Check[];
  try {
    const f = JSON.parse(c.facts ?? "null") as { checks?: unknown } | null;
    const parsed = z.array(CheckReq).safeParse(f?.checks);
    if (!parsed.success) return null;
    checks = parsed.data;
  } catch {
    return null;
  }
  // A profile with no checks: its Run's empty list is all of them.
  let ok = false;
  try {
    ok = green(checks, profileChecks);
  } catch {
    ok = false;
  }
  if (!ok) return null;
  const mine = ownerOf(ip, ip.me.id);
  if (mine === null || ownerOf(ip, c.agent_id) !== mine) return null;
  return checks;
}

/** What the Queue's hand-off says of it: null, or the Run, the commit and base it checked, and its checks. */
export function offer(ip: InProject, c: Run, profileChecks: string) {
  const checks = ownChecks(ip, c, profileChecks);
  if (checks === null) return null;
  return {
    run: c.id,
    base: c.base_sha,
    head: c.head_sha,
    profile_rev: c.profile_rev,
    checks: checks.map((x) => wireCheck({ tail: "", skipped: false, ...x })),
  };
}

function proved(
  ip: InProject,
  c: Run,
  profileChecks: string,
  by: string,
  old: string,
  head: string,
): Check[] {
  const no = (why: string) => invalid(`The candidate's own checks cannot be used: ${why}.`);
  if (by !== c.id) throw no("it names another Run");
  if (c.head_sha !== head) throw no("the commit is not the one its Run checked");
  if (c.base_sha !== old) throw no("the base moved since its Run");
  const own = ownChecks(ip, c, profileChecks);
  if (own === null) throw no("they did not all pass, or another owner ran them");
  return own;
}

/** The store's step for `action` on entry `q`, checked here. */
export function prepare(ip: InProject, q: Entry, a: Action): Step {
  switch (a.action) {
    case "renew":
      return { kind: "renew" };
    case "unknown":
      return {
        kind: "unknown",
        why: a.why === undefined || a.why === null ? null : remoteWords(a.why),
      };
    case "red": {
      // Only what failed, and the end of each output: the card shows no more.
      const checks = a.checks
        .filter((c) => c.skipped || c.exit !== 0)
        .slice(0, 20)
        .map((c): Check & { tail: string } => {
          const chars = [...c.tail];
          // A cut here is marked, so the card never shows a clipped output as whole.
          if (chars.length <= RED_TAIL) return c;
          return { ...c, tail: chars.slice(-RED_TAIL).join(""), tail_cut: true };
        });
      const keep = checks.length > 0 || a.conflicts === null || a.conflicts.length > 0;
      return {
        kind: "red",
        why: bounded(a.why, 2000, "why", false),
        manual: a.manual,
        ...(a.group_conflict === undefined ? {} : { group: a.group_conflict }),
        // The knowledge-base entries of the rules that were missing stay with the refusal too.
        facts: factsWithMissing(keep ? factsOf(checks, a.conflicts, null) : null, a),
      };
    }
    case "refused":
      return { kind: "refused", base: sha(a.base, "base"), why: remoteWords(a.why) };
    case "contained":
      return { kind: "contained", base: sha(a.base, "base") };
    case "observed":
      return { kind: "observed", base: sha(a.base, "base"), contains_head: a.contains_head };
    case "release":
      return { kind: "release" };
    case "confirm":
      return { kind: "confirm", head: sha(a.head_sha, "head_sha") };
    case "main_moved":
      return { kind: "main_moved", base: sha(a.base, "base") };
    case "github_waiting":
      return {
        kind: "gh_waiting",
        branch: a.branch,
        branch_url: a.branch_url ?? null,
        pr_number: a.pr_number,
        pr_url: a.pr_url,
      };
    case "github_merged":
      return { kind: "gh_merged", base: sha(a.base, "base") };
    case "github_returned":
      return { kind: "gh_returned", reason: a.reason, why: remoteWords(a.why) };
    case "github_branch":
      return { kind: "gh_branch", branch: a.branch, branch_url: a.branch_url };
    case "folder_note":
      return { kind: "folder_note", note: remoteWords(a.note) };
    default: {
      const c = workRun(ip.db, q.candidate);
      const p = c === null ? null : workProfile(ip.db, c.profile, c.profile_rev);
      if (c === null || p === null) throw new StoreError({ kind: "not_found" });
      // A person's Accept of a conflict resolution is its check: a recheck for it would
      // reopen review for the same evidence, so it lands as an intent (its checks must pass).
      const accepted = acceptedByPerson(ip.db, q.ticket, c);
      const recheck = a.action === "recheck" && !accepted;
      const conflicts: review.ConflictEvidence = recheck ? a.conflicts : [];
      const reviewId = recheck ? ulid() : null;
      const by = a.action === "intent" ? (a.checked_by ?? null) : null;
      const [old, head] = [sha(a.old, "old"), sha(a.head, "head")];
      // The Runner's own checks of this very commit: proved here.
      let checks: Check[] = a.checks;
      if (by !== null) checks = proved(ip, c, p.checks, by, old, head);
      const manualRecheck =
        reviewId !== null && review.requiresPerson(review.boundedEvidence(conflicts));
      if (!green(checks, p.checks) && !manualRecheck) {
        throw invalid("All candidate checks must pass before a landing intent or a new review.");
      }
      let facts = factsOf(checks, conflicts, reviewId !== null ? c : null);
      if (by !== null) facts = JSON.stringify({ ...JSON.parse(facts), checked_by: by });
      // The knowledge-base entries of the rules the Queue could not fetch, each with its reason.
      facts = factsWithMissing(facts, a) ?? facts;
      return reviewId === null
        ? { kind: "intent", old, head, checks: facts }
        : { kind: "recheck", id: reviewId, old, head, facts };
    }
  }
}
