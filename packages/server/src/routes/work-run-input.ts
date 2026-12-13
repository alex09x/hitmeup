/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// What a Runner sends with a claim and an end, and the digest a retry key
// is bound to (hitmeup-server routes/work_run_input.rs). The digest is of
// the request as Rust serializes it: absent options left out as it does.

import {
  Answer,
  ask,
  canonicalJson,
  GitAuthorShape,
  Provider,
  ReviewRouting,
  RouteShape,
  review,
  routeError,
} from "@hitmeup/proto";
import { z } from "zod";
import { invalid } from "../errors.ts";
import { hash } from "../secret.ts";
import { withShown } from "../work/runs-core.ts";

const Check = z.object({
  argv: z.array(z.string()),
  exit: z.number().int().nullable(),
  secs: z.number(),
  tail: z.string().default(""),
  skipped: z.boolean().default(false),
  /** Left for the full test by the Ticket test scope (it is also `skipped`). */
  left: z.boolean().default(false),
  /** The number of the check's activity entry; a skipped check has none. */
  entry: z.number().int().min(0).optional(),
  /** The check's command line masked for a person; `argv` stays as it is. */
  shown: z.string().optional(),
});

export const AllowedReq = z.object({
  repo: z.string(),
  url: z.string(),
  base: z.string(),
  profile: z.string(),
  rev: z.number().int(),
  sha256: z.string(),
});

export const ClaimReq = z.object({
  provider: Provider.nullish(),
  key: z.string(),
  machine: z.string().nullish(),
  allowed: z.array(AllowedReq).default(() => []),
  contained: z.boolean().default(false),
  /**
   * Builder families (lower-cased) whose Tickets this machine cannot review for
   * now, each with what it waits for (a weekly limit). Their Tickets stay in
   * Review and no Run is made. Not part of the claim's receipt.
   */
  review_routing: ReviewRouting.optional(),
  held: z.record(z.string().max(128), z.string().max(1000)).default(() => ({})),
});
export type ClaimReq = z.infer<typeof ClaimReq>;

/** A format fix the Runner made: the commits it went from and to, and the failed first attempt. */
export const FormatFixReq = z.object({
  argv: z.array(z.string()),
  from_head: z.string(),
  head: z.string(),
  entry: z.number().int().min(0),
  first: z.array(Check),
});

const ResultReq = z.object({
  format_fix: FormatFixReq.optional(),
  base_sha: z.string(),
  head_sha: z.string(),
  ref: z.string(),
  checks: z.array(Check),
  /** The Ticket test scope the checks ran in; kept with them for the review. */
  test_scope: z.enum(["affected", "full"]).optional(),
  conflicts: review.ConflictEvidence.default(() => []),
  /** The identity the build committed with, when its repository has no author (the machine's git config). */
  author: GitAuthorShape.nullish(),
});

export const EndReq = z.object({
  comment_answers: z.array(Answer).default(() => []),
  fence: z.number().int(),
  key: z.string(),
  result: ResultReq.nullish(),
  failed: z.string().nullish(),
  infrastructure: z.string().trim().min(1).max(1000).nullish(),
  /** A build or fix that asks a linked project instead of changing anything. */
  ask: ask.RunAsk.nullish(),
  /** A fix round that changed no code: the head of the candidate it sends back to review. */
  unchanged: z.object({ head_sha: z.string() }).nullish(),
  /** A build that changed nothing because main has it: the main head it checked, and where (evidence). */
  already_done: z.object({ head_sha: z.string(), evidence: z.string() }).nullish(),
  report: z.string().nullish(),
  review: review.ReviewEnd.nullish(),
  /** How the machine chose the model (display data). */
  route: RouteShape.nullish(),
});
export type EndReq = z.infer<typeof EndReq>;

/** Bind a retry key to the request's canonical inputs. */
export function receipt(key: string, req: unknown): Uint8Array {
  if (key.length < 1 || key.length > 128 || !/^[\x21-\x7e]+$/.test(key)) {
    throw invalid("`key` is 1 to 128 printable ASCII characters.");
  }
  return hash(canonicalJson(req));
}

const wireCheck = (c: z.infer<typeof Check>) => {
  const w: Record<string, unknown> = { argv: c.argv, exit: c.exit, secs: c.secs, tail: c.tail };
  if (c.skipped) w.skipped = true;
  if (c.left) w.left = true;
  return withShown(w, c);
};

export function claimReceipt(r: ClaimReq): Uint8Array {
  const w: Record<string, unknown> = { key: r.key, machine: r.machine ?? null, allowed: r.allowed };
  if (r.provider !== undefined && r.provider !== null) w.provider = r.provider;
  if (r.contained) w.contained = true;
  return receipt(r.key, w);
}

export function endReceipt(r: EndReq): Uint8Array {
  if (r.route !== undefined && r.route !== null) {
    const bad = routeError(r.route);
    if (bad !== undefined) throw invalid(bad);
  }
  const given = [
    r.result,
    r.failed,
    r.review,
    r.ask,
    r.unchanged,
    r.already_done,
    r.infrastructure,
  ].filter((x) => x !== undefined && x !== null).length;
  if (given !== 1) {
    throw invalid(
      "Give one of `result`, `review`, `ask`, `failed`, `unchanged`, `already_done` or `infrastructure`.",
    );
  }
  const w: Record<string, unknown> = {
    fence: r.fence,
    key: r.key,
    result: null,
    failed: r.failed ?? null,
    report: r.report ?? null,
  };
  if (r.infrastructure != null) w.infrastructure = r.infrastructure;
  if (r.comment_answers.length > 0) w.comment_answers = r.comment_answers;
  if (r.result !== undefined && r.result !== null) {
    const res: Record<string, unknown> = {
      base_sha: r.result.base_sha,
      head_sha: r.result.head_sha,
      ref: r.result.ref,
      checks: r.result.checks.map(wireCheck),
    };
    if (r.result.conflicts === null || r.result.conflicts.length > 0)
      res.conflicts = r.result.conflicts;
    if (r.result.author !== undefined && r.result.author !== null) res.author = r.result.author;
    if (r.result.test_scope !== undefined) res.test_scope = r.result.test_scope;
    if (r.result.format_fix !== undefined) res.format_fix = r.result.format_fix;
    w.result = res;
  }
  if (r.ask !== undefined && r.ask !== null) w.ask = r.ask;
  if (r.unchanged !== undefined && r.unchanged !== null) {
    w.unchanged = { head_sha: r.unchanged.head_sha };
  }
  if (r.already_done !== undefined && r.already_done !== null) {
    w.already_done = { head_sha: r.already_done.head_sha, evidence: r.already_done.evidence };
  }
  if (r.review !== undefined && r.review !== null) w.review = r.review;
  if (r.route !== undefined && r.route !== null) w.route = r.route;
  return receipt(r.key, w);
}
