/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The landing Queue's routes (hitmeup-server routes/work_queue.rs):
// - `PUT /v1/projects/{p}/queue/devices/{agent}/{device}` `{repo}`: an
//   admin enrolls a Queue device for a repository base;
// - `POST …/queue/claim` `{repo, key, allowed?, batch?}`: the device takes the
//   next entry of that base, with `batch: true` a batch of them, answered as
//   `{entry, batch}` (`?replay_only=true`: only a lost answer again);
// - `POST …/queue/branches` `{repo}` and `POST …/queue/branches/{code}/made`
//   `{repo}`: the groups whose branch the device has still to make from the
//   base, and the report that one is made;
// - `POST …/queue/{id}/step` `{key, fence, action, …}`: renew, an intent, a
//   recheck, red, unknown, refused, observed.

import { ApiError, REBUILD, work } from "@hitmeup/proto";
import { isKind, StoreError } from "@hitmeup/store";
import { PROJECT_PAUSED_WHY, projectPause } from "@hitmeup/store/src/project/pause.ts";
import {
  type Caller,
  type Entry,
  intent,
  LEASE_MS,
  queueAuthorizedEntry,
  queueEnrolled,
  queueNow,
  queuePeek,
  stagingRef,
} from "@hitmeup/store/src/project/queue.ts";
import {
  type Claimed,
  queueBeginClaimMode,
  queueClaim,
  queueMayAct,
} from "@hitmeup/store/src/project/queue-claim.ts";
import { queueStep } from "@hitmeup/store/src/project/queue-finish.ts";
import { queueEnroll } from "@hitmeup/store/src/project/queue-intake.ts";
import { queueEffectiveLanding } from "@hitmeup/store/src/project/queue-landing.ts";
import { queueProfileWaits } from "@hitmeup/store/src/project/queue-policy.ts";
import { requestGroup } from "@hitmeup/store/src/project/request-groups.ts";
import {
  branchBehind,
  branchMade,
  madeBranches,
  pendingBranches,
} from "@hitmeup/store/src/project/request-groups-branch.ts";
import { startApprovedGroups } from "@hitmeup/store/src/project/request-groups-order.ts";
import { workRequest, workTicketById, workTickets } from "@hitmeup/store/src/project/work.ts";
import { carriesProof, workOutbound } from "@hitmeup/store/src/project/work-delegate.ts";
import { workGitAuthor } from "@hitmeup/store/src/project/work-git-authors.ts";
import { workRun } from "@hitmeup/store/src/project/work-runs.ts";
import { workProfile, workRepos } from "@hitmeup/store/src/project/work-setup.ts";
import type { Context } from "hono";
import { z } from "zod";
import { jsonBody } from "../body.ts";
import { invalid } from "../errors.ts";
import { notify } from "../hub.ts";
import { type InProject, isAdmin } from "../projects.ts";
import { type AppState, now as stNow } from "../state.ts";
import { ticket } from "../work/core.ts";
import { landingNote } from "../work/landing-note.ts";
import { admit, maintain, post } from "../work/queue.ts";
import { rulesBlock } from "../work/rules.ts";
import { acceptedByPerson, evidence } from "../work/runs-core.ts";
import { findAgent } from "./agent-views.ts";
import { inProjectAs, intParam } from "./reading.ts";
import { batchAsk, claimReply, noEntry } from "./work-queue-batch.ts";
import { Action, offer, prepare, wireAction } from "./work-queue-step.ts";
import { AllowedReq, receipt } from "./work-run-input.ts";
import { profileView } from "./work-setup.ts";

function caller(ip: InProject): Caller {
  if (ip.me.kind !== "agent" || ip.session_id === null) throw ApiError.scopeForbidden();
  return { agent: ip.me.id, session: ip.session_id };
}

/** `PUT /v1/projects/{p}/queue/devices/{agent}/{device}`. */
export async function enroll(c: Context, st: AppState): Promise<Response> {
  const req = await jsonBody(c, z.object({ repo: z.string() }));
  const now = stNow(st);
  const ip = inProjectAs(c, st);
  if (ip.me.kind !== "human" || !isAdmin(ip.me)) throw ApiError.scopeForbidden();
  const agent = findAgent(ip, c.req.param("agent") ?? "");
  const d = (c.req.param("device") ?? "").toUpperCase();
  const r = queueEnroll(ip.db, agent.id, d, req.repo, ip.me.id);
  maintain(ip.project.id, "admit Queue", () => admit(ip.project, ip.db, st.msgLimits, now));
  notify(st.hub, ip.project.id);
  return c.json({
    repo: r.name,
    url: r.url,
    base: r.base,
    device_id: d,
    note: "hmu cannot verify exclusive Queue write access. The repository owner must enforce it on the remote base branch.",
  });
}

/** The longest Ticket text a hand-off carries (characters). */
const HANDOFF_TEXT_MAX = 4000;

/** What a Queue device is handed for entry `q`; null when its Ticket is not there for it. */
function handoff(ip: InProject, q: Entry): Record<string, unknown> | null {
  const base: Record<string, unknown> = {
    id: q.id,
    fence: q.fence,
    phase: q.phase,
    repo: { name: q.repo, url: q.url, base: q.branch },
    // A Ticket of a group lands on the group's branch, made from the base when the group started.
    ...(q.group_branch === null ? {} : { group_branch: q.group_branch }),
    // The batch the entry lands in (the lead entry's id and the 0-based position); null for a single entry.
    batch_id: q.batch_id,
    batch_pos: q.batch_pos,
    old: q.old,
    head: q.head,
    staging_ref: stagingRef(q),
    // How this entry lands: its Ticket's mode, else the repository's (an optional field).
    landing: queueEffectiveLanding(ip.db, q.id) ?? "direct",
    lease_ms: LEASE_MS,
    lease_remaining_ms: Math.max((q.until ?? 0) - queueNow(ip.db), 0),
    ...rulesBlock(ip.db),
  };
  if (intent(q)) {
    if (workGitAuthor(ip.db, q.candidate) === null)
      Object.assign(base, { read_only: true, hold_reason: REBUILD });
    const d = workOutbound(ip.db, q.ticket);
    if (d !== null && carriesProof(d)) base.read_only = true;
    return base;
  }
  const t0 = workTicketById(ip.db, q.ticket);
  if (t0 === null) throw new StoreError({ kind: "not_found" });
  let t: typeof t0;
  try {
    t = ticket(ip, t0.request_id, t0.n)[0];
  } catch (e) {
    if (e instanceof ApiError && e.code === "address.not_found") return null;
    throw e;
  }
  const cand = workRun(ip.db, q.candidate);
  const p = cand === null ? null : workProfile(ip.db, cand.profile, cand.profile_rev);
  if (cand === null || p === null) throw new StoreError({ kind: "not_found" });
  const out = workOutbound(ip.db, t.id);
  const request = workRequest(ip.db, t0.request_id);
  const issue = request?.issue_number ?? null;
  const issueUrl = request?.issue_url ?? null;
  const siblings = workTickets(ip.db, t0.request_id);
  const remaining = siblings.some(
    (other) => other.id !== t0.id && !["done", "cancelled", "superseded"].includes(other.state),
  );
  const note = landingNote(ip.db, t.id, cand.id);
  return {
    ...base,
    ...(issue === null ? {} : { issue, issue_final: !remaining }),
    ...(issue === null || issueUrl === null ? {} : { issue_url: issueUrl }),
    request_code: t.code,
    ticket_n: t.n,
    ticket_count: siblings.length,
    ...(t.text === "" ? {} : { text: t.text.slice(0, HANDOFF_TEXT_MAX) }),
    author: workGitAuthor(ip.db, cand.id),
    ticket_id: t.id,
    name: work.ticketName(t.code, t.n),
    title: t.title,
    profile: profileView(p),
    source: {
      base: cand.base_sha,
      head: cand.head_sha,
      ref: cand.ref_name,
      conflicts: evidence(cand),
      person_accepted: acceptedByPerson(ip.db, q.ticket, cand),
      ...(note === undefined ? {} : { landing_note: note }),
      delegated: out !== null && carriesProof(out),
      checked: offer(ip, cand, p.checks),
      // No commit: the Queue confirms main is still at `head`, or says it moved.
      ...(cand.already_done === 1 ? { already_done: { evidence: cand.evidence } } : {}),
    },
  };
}

const ClaimReq = z.object({
  repo: z.string(),
  key: z.string(),
  allowed: z.array(AllowedReq).default(() => []),
  // The worker lands batches: the claim may take more waiting entries with the first one.
  batch: z.boolean().optional(),
});

const POLICY_UNAVAILABLE = new StoreError({ kind: "queue_policy_unavailable" }).message;

/** `POST /v1/projects/{p}/queue/claim`. */
export async function claim(c: Context, st: AppState): Promise<Response> {
  const replayOnly = c.req.query("replay_only") === "true";
  const req = await jsonBody(c, ClaimReq);
  const wire: Record<string, unknown> = { repo: req.repo, key: req.key };
  if (req.allowed.length > 0) wire.allowed = req.allowed;
  const asked = req.batch === true;
  // A repeat of the key must ask for a batch the way the first claim did (the key keeps the flag).
  const digest = receipt(req.key, asked ? { ...wire, batch: true } : wire);
  const how = { batch: asked };
  const policy = JSON.stringify(req.allowed);
  if (req.allowed.length > 128 || policy.length > 128 * 1024)
    throw invalid("The Queue policy is too large.");
  const limits = st.msgLimits;
  const now = stNow(st);
  const ip = inProjectAs(c, st);
  const who = caller(ip);
  if (!queueEnrolled(ip.db, who, req.repo)) throw ApiError.scopeForbidden();
  const refusal = (e: unknown) => {
    if (isKind(e, "queue_policy_unavailable")) return c.json(noEntry(e.message));
    if (isKind(e, "forbidden")) return c.json(noEntry());
    throw e;
  };
  try {
    const q = queueBeginClaimMode(ip.db, who, req.repo, req.key, policy, replayOnly, how);
    if (q !== null) return c.json(claimReply(q, (e) => handoff(ip, e)));
    if (replayOnly) return c.json(noEntry());
  } catch (e) {
    return refusal(e);
  }
  if (projectPause(ip.db) !== null) return c.json(noEntry(PROJECT_PAUSED_WHY));
  if (maintain(ip.project.id, "admit Queue", () => admit(ip.project, ip.db, limits, now)) !== 0) {
    notify(st.hub, ip.project.id);
  }
  const peek = queuePeek(ip.db, req.repo);
  let line = null;
  if (peek !== null) {
    const t = workTicketById(ip.db, peek.ticket);
    if (t === null) throw new StoreError({ kind: "not_found" });
    let visible = true;
    if (!intent(peek)) {
      try {
        ticket(ip, t.request_id, t.n);
      } catch {
        visible = false;
      }
    }
    line = visible ? post(ip, t, t.thread_id, limits, now) : null;
  }
  const pair = peek !== null && line !== null ? ([peek.id, line] as const) : null;
  const may = (q: Entry) => queueMayAct(ip.db, who, q, policy);
  const ask = asked ? batchAsk(ip, peek, limits, now, may) : null;
  let taken: Claimed | null;
  try {
    taken = queueClaim(
      ip.db,
      who,
      req.repo,
      { key: req.key, digest },
      policy,
      pair,
      limits.bodyChars,
      ask,
    );
  } catch (e) {
    return refusal(e);
  }
  if (taken !== null) notify(st.hub, ip.project.id);
  else if (queueProfileWaits(ip.db, who, req.repo)) return c.json(noEntry(POLICY_UNAVAILABLE));
  return c.json(claimReply(taken, (e) => handoff(ip, e)));
}

const BranchReq = z.object({ repo: z.string(), branch: z.string().optional() });

/**
 * `POST /v1/projects/{p}/queue/branches` `{repo}`: the started groups of the
 * device's repository whose branch is not made yet, with the repository's
 * binding. The Queue makes each branch from the base and reports it made.
 */
export async function branches(c: Context, st: AppState): Promise<Response> {
  const req = await jsonBody(c, BranchReq);
  const ip = inProjectAs(c, st);
  if (!queueEnrolled(ip.db, caller(ip), req.repo)) throw ApiError.scopeForbidden();
  if (startApprovedGroups(ip.db) > 0) notify(st.hub, ip.project.id);
  const repo = workRepos(ip.db).find((r) => r.name.toLowerCase() === req.repo.toLowerCase());
  if (repo === undefined) throw new StoreError({ kind: "not_found" });
  const binding = { name: repo.name, url: repo.url, base: repo.base };
  if (projectPause(ip.db) !== null) return c.json({ repo: binding, groups: [], made: [] });
  return c.json({
    repo: binding,
    // The owner of each branch: the Queue records it on the remote when it makes the branch and
    // adopts a branch of that name only when the record is this project's and this group's.
    groups: pendingBranches(ip.db, repo.name).map((g) => ({
      ...g,
      project: ip.project.id,
      group: requestGroup(ip.db, g.code)?.id,
    })),
    // The made branches of started groups: the Queue brings them up to date with the base.
    made: madeBranches(ip.db, repo.name),
  });
}

/** `POST /v1/projects/{p}/queue/branches/{code}/made` `{repo}`: the branch of a group is made (again: nothing changes). */
export async function branchDone(c: Context, st: AppState): Promise<Response> {
  const req = await jsonBody(c, BranchReq);
  const ip = inProjectAs(c, st);
  if (!queueEnrolled(ip.db, caller(ip), req.repo)) throw ApiError.scopeForbidden();
  const code = c.req.param("code") ?? "";
  const done = branchMade(ip.db, req.repo, code, req.branch);
  if (done) notify(st.hub, ip.project.id);
  return c.json({ code, made: done });
}

const BehindReq = z.object({
  repo: z.string(),
  behind: z.number().int().min(0).max(1_000_000),
  base: z.string().min(1).max(255),
  /** The commit of the base the count was measured against (an older Queue sends none). */
  commit: z.string().min(1).max(128).optional(),
});

/**
 * `POST /v1/projects/{p}/queue/branches/{code}/behind` `{repo, behind, base, commit?}`: how many
 * commits of the base the group's branch lacks, as the Queue measured it after its sync, and the
 * base commit it measured against. Refused (not found)
 * for a group that is not of the device's repository or has no made branch.
 */
export async function branchBehindRoute(c: Context, st: AppState): Promise<Response> {
  const req = await jsonBody(c, BehindReq);
  const ip = inProjectAs(c, st);
  if (!queueEnrolled(ip.db, caller(ip), req.repo)) throw ApiError.scopeForbidden();
  const code = c.req.param("code") ?? "";
  const changed = branchBehind(ip.db, req.repo, code, req.behind, req.base, req.commit);
  if (changed === null) throw ApiError.addressNotFound(`group ${code} with a made branch`);
  if (changed) notify(st.hub, ip.project.id);
  return c.json({ code, behind: req.behind, changed });
}

const Change = z.intersection(z.object({ key: z.string(), fence: z.number().int() }), Action);

/** `POST /v1/projects/{p}/queue/{id}/step`. */
export async function step(c: Context, st: AppState): Promise<Response> {
  const id = intParam(c.req.param("id"));
  if (id === null) throw invalid("Give a Queue entry number.");
  const req = await jsonBody(c, Change, st.msgLimits.envelopeBytes + 12 * 1024);
  const digest = receipt(req.key, { key: req.key, fence: req.fence, ...wireAction(req) });
  const limits = st.msgLimits;
  const now = stNow(st);
  const ip = inProjectAs(c, st);
  const who = caller(ip);
  const q = queueAuthorizedEntry(ip.db, id, who);
  if (q === null) throw new StoreError({ kind: "run_gone" });
  const t = workTicketById(ip.db, q.ticket);
  const r = t === null ? null : workRequest(ip.db, t.request_id);
  if (t === null || r === null) throw new StoreError({ kind: "not_found" });
  const ticketLine = req.action === "renew" ? null : post(ip, t, t.thread_id, limits, now);
  const requestLine = [
    "observed",
    "contained",
    "confirm",
    "github_merged",
    "github_branch",
  ].includes(req.action)
    ? post(ip, t, r.thread_id, limits, now)
    : null;
  const prepared = prepare(ip, q, req);
  const v = queueStep(ip.db, id, req.fence, who, { key: req.key, digest }, prepared, {
    ticket: ticketLine,
    request: requestLine,
    max: limits.bodyChars,
  });
  notify(st.hub, ip.project.id);
  return c.json(JSON.parse(v));
}
