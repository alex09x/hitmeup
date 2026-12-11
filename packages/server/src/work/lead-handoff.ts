/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// What the claim of a lead Run carries (no Rust counterpart): the Request,
// the Ticket, every build, fix and review Run of the Ticket with its notes
// and verdicts, the words of people (returns and comments), the other Tickets
// of the Request, the earlier lead rounds with the person's answers, and the
// base commit of main. Built from the store, in the shape of `lead.Handoff`.

import { ApiError, lead, work as proto, review } from "@hitmeup/proto";
import { ciBase } from "@hitmeup/store/src/project/ci-base.ts";
import type { ProjectDb } from "@hitmeup/store/src/project/index.ts";
import { workLeadOf } from "@hitmeup/store/src/project/lead-answer.ts";
import type { ClaimedLead } from "@hitmeup/store/src/project/lead-runs.ts";
import { principal } from "@hitmeup/store/src/project/principals.ts";
import { projectSettings } from "@hitmeup/store/src/project/settings.ts";
import { type Ticket, workBlockers, workLog } from "@hitmeup/store/src/project/work.ts";
import { workComments } from "@hitmeup/store/src/project/work-comments.ts";
import { type Run, workRun, workRunsOf } from "@hitmeup/store/src/project/work-runs.ts";
import { workProfile, workRepos } from "@hitmeup/store/src/project/work-setup.ts";
import { LEASE_MS } from "@hitmeup/store/src/project/work-shape-attempts.ts";
import type { z } from "zod";
import type { InProject } from "../projects.ts";
import { profileView } from "../routes/work-setup.ts";
import { seen, tickets } from "./core.ts";
import { name as shownName, words } from "./view.ts";

type HandoffWord = z.infer<typeof lead.HandoffWord>;

/** The hand-off is complete: no cap on Runs, words or note length. */
const ALL_RUNS = Number.MAX_SAFE_INTEGER;

const verdictOf = (r: Run): review.Verdict | null => {
  if (r.verdict === null) return null;
  try {
    const v = review.Verdict.safeParse(JSON.parse(r.verdict));
    return v.success ? v.data : null;
  } catch {
    return null;
  }
};

const handoffRun = (r: Run): lead.HandoffRun | null => {
  if (r.purpose !== "build" && r.purpose !== "fix" && r.purpose !== "review") return null;
  const note = r.report ?? r.why;
  return {
    id: r.id,
    purpose: r.purpose,
    state: r.state,
    note,
    verdict: verdictOf(r),
    // A review names the candidate it judged; a build or fix is the candidate it made.
    candidate: r.purpose === "review" ? r.candidate_id : r.id,
    at: r.ended_at ?? r.created_at,
  };
};

/** The criteria texts of a Ticket (stored as `[{"id","text"}]`). */
function criteriaOf(t: Ticket): string[] {
  try {
    const list: unknown = JSON.parse(t.criteria);
    if (!Array.isArray(list)) return [];
    return list.flatMap((c: unknown) => {
      const text = (c as { text?: unknown } | null)?.text;
      return typeof text === "string" ? [text] : [];
    });
  } catch {
    return [];
  }
}

/** What people wrote on the Ticket: the notes of their returns and moves, and its comments. */
function wordsOf(db: ProjectDb, t: Ticket): HandoffWord[] {
  const out: HandoffWord[] = [];
  for (const e of workLog(db, t.id)) {
    const note = e.note?.trim() ?? "";
    if (note === "" || e.op.startsWith("lead_")) continue;
    if (principal(db, e.actor_id)?.kind !== "human") continue;
    const author = shownName(db, e.actor_id) ?? e.actor_id;
    out.push({ kind: "return", author, text: note, at: e.created_at });
  }
  const threads = workComments(db, "ticket", t.id).comments;
  for (const th of Array.isArray(threads) ? (threads as { messages?: unknown }[]) : []) {
    const messages = Array.isArray(th.messages) ? (th.messages as Record<string, unknown>[]) : [];
    for (const m of messages) {
      if (typeof m.body !== "string" || m.body.trim() === "") continue;
      const author = typeof m.by === "string" ? m.by : "";
      const at = typeof m.at === "number" ? m.at : 0;
      out.push({ kind: "comment", author, text: m.body, at });
    }
  }
  return out.sort((a, b) => a.at - b.at);
}

/** The rounds before this one, as the lead reads them. */
function earlierOf(db: ProjectDb, t: Ticket): lead.HandoffRound[] {
  const known = new Set<string>(lead.HandoffRound.shape.kind.options);
  const of = workLeadOf(db, t.id);
  return (of?.rounds ?? []).flatMap((r) => {
    if (!known.has(r.kind)) return [];
    return [
      lead.HandoffRound.parse({
        round: r.round,
        kind: r.kind,
        reason: r.reason,
        question: r.question,
        options: r.options,
        answer: r.answer,
        at: r.at,
      }),
    ];
  });
}

/** The candidate's ref, head and the Ticket's profile, for a repeat request; null without a kept candidate. */
function repeatOf(db: ProjectDb, t: Ticket): lead.Handoff["repeat"] {
  const b = t.candidate_id === null ? null : workRun(db, t.candidate_id);
  if (b === null || b.ref_name === null || b.head_sha === null) return null;
  const p = t.profile === null ? null : workProfile(db, t.profile, null);
  if (p === null) return null;
  return { ref: b.ref_name, head_sha: b.head_sha, profile: profileView(p) };
}

/**
 * The base commit of main for the lead's pinned copy: the base branch's
 * newest known head, else the base of the Ticket's newest Run.
 */
function baseSha(db: ProjectDb, repo: string, runs: readonly Run[]): string {
  const head = ciBase(db, repo)?.head_sha ?? null;
  if (head !== null && head !== "") return head;
  for (const r of runs) if (r.base_sha !== null && r.base_sha !== "") return r.base_sha;
  return "";
}

/** The hand-off of claimed lead Run `snap` for the caller `ip` (a runner of the coordinator role). */
export function leadHandoff(ip: InProject, snap: ClaimedLead, now: number): lead.Handoff {
  const { run, ticket: t, request: r, rounds_max: max } = snap;
  // A claim belongs to a device; a newer session can have a narrower token. Its rights are checked again.
  const found = seen(ip, r);
  if (found === null) throw ApiError.addressNotFound("the lead Run's Request");
  const [, chat] = found;
  const [repo] = workRepos(ip.db);
  if (repo === undefined) throw ApiError.addressNotFound("the repository of the Request");
  const runs = workRunsOf(ip.db, t.id, ALL_RUNS).reverse();
  const settings = projectSettings(ip.db);
  const name = (x: Ticket) => proto.ticketName(x.code, x.n);
  return lead.Handoff.parse({
    run: {
      id: run.id,
      fence: run.fence,
      purpose: "lead",
      lease_ms: LEASE_MS,
      lease_remaining_ms: Math.max((run.lease_until ?? 0) - now, 0),
    },
    round: run.round,
    rounds_max: max,
    model: settings.lead_model,
    agent_tool_hints: settings.agent_tool_hints,
    request: {
      name: r.code,
      code: r.code,
      state: r.state,
      ...words(r, false),
      spec: r.spec,
    },
    ticket: {
      name: name(t),
      title: t.title,
      text: t.text,
      criteria: criteriaOf(t),
      profile: t.profile ?? "",
      blocked_by: workBlockers(ip.db, t.id).map((b) => b.name),
      state: t.state,
      cause: run.cause,
      candidate: run.candidate_id,
    },
    runs: runs.flatMap((x) => handoffRun(x) ?? []),
    words: wordsOf(ip.db, t),
    tickets: tickets(ip, r, chat)
      .filter((x) => x.id !== t.id)
      .map((x) => ({ name: name(x), title: x.title, state: x.state })),
    earlier: earlierOf(ip.db, t),
    repeat: repeatOf(ip.db, t),
    repo: {
      name: repo.name,
      url: repo.url,
      base: repo.base,
      base_sha: baseSha(ip.db, repo.name, [...runs].reverse()),
    },
  });
}
