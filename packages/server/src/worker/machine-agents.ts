/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A machine's catalog from its own side, and who else sees it
// (hitmeup-server worker_machine/agents/machine.rs, viewers.rs).
// The machine: `GET /v1/worker/agents`, `POST /v1/worker/agents/import`,
// `POST /v1/worker/agents/{name}/approve` `{digest, command_rev?}`,
// `POST /v1/worker/agents/{name}/off` `{reason}`.
// The account: `GET /v1/me/agent-machines` (its own machines, which it
// edits, then those of others that serve its projects, read only by a key
// of their own) and `GET /v1/me/agent-machines/{key}/agents`.

import { AgentLimitsReport, ApiError, CatalogShape, catalogError } from "@hitmeup/proto";
import { isKind } from "@hitmeup/store";
import { workerTeams } from "@hitmeup/store/src/project/worker-team.ts";
import {
  approveWorkerAgent,
  disableWorkerAgent,
  workerCatalog,
  workerCatalogRevs,
} from "@hitmeup/store/src/server/agent-catalog.ts";
import { importWorkerCatalog } from "@hitmeup/store/src/server/agent-catalog-import.ts";
import { putAgentLimits, workerAgentLimits } from "@hitmeup/store/src/server/agent-limits.ts";
import type { ServerDb } from "@hitmeup/store/src/server/index.ts";
import { listMemberships } from "@hitmeup/store/src/server/projects.ts";
import { type Worker, worker, workersOf } from "@hitmeup/store/src/server/workers.ts";
import type { Context } from "hono";
import { z } from "zod";
import { type AccountCaller, accountCaller, isLive } from "../auth.ts";
import { jsonBody } from "../body.ts";
import { invalid } from "../errors.ts";
import { notify } from "../hub.ts";
import { type Projects, resolveMember } from "../projects.ts";
import { hash } from "../secret.ts";
import { type AppState, now as stNow } from "../state.ts";
import { BODY_MAX, expireOverdue, refused, signal, view } from "./agents.ts";
import { live, workerCaller } from "./auth.ts";

/** `GET /v1/worker/agents`. */
export function show(c: Context, st: AppState): Response {
  const who = workerCaller(c.req.raw.headers, st);
  live(st, who);
  return c.json(view(st.db, workerCatalog(st.db, who.worker_id)));
}

/** `POST /v1/worker/agents/import`: what its old files held, brought in approved, once per agent name. */
export async function importCatalog(c: Context, st: AppState): Promise<Response> {
  const who = workerCaller(c.req.raw.headers, st);
  const from = await jsonBody(c, CatalogShape, BODY_MAX);
  const bad = catalogError(from);
  if (bad !== undefined) throw invalid(bad);
  live(st, who);
  const before = workerCatalog(st.db, who.worker_id).rev;
  let s: ReturnType<typeof importWorkerCatalog>;
  try {
    s = importWorkerCatalog(st.db, who.worker_id, from, stNow(st));
  } catch (e) {
    refused(e);
  }
  if (s.rev !== before) notify(st.hub, signal(who.account_id));
  return c.json(view(st.db, s));
}

/** `POST /v1/worker/agents/{name}/approve`. */
export async function approve(c: Context, st: AppState): Promise<Response> {
  const who = workerCaller(c.req.raw.headers, st);
  const req = await jsonBody(
    c,
    z.strictObject({ digest: z.string(), command_rev: z.number().int().nullish() }),
    BODY_MAX,
  );
  live(st, who);
  const before = workerCatalog(st.db, who.worker_id).rev;
  let s: ReturnType<typeof approveWorkerAgent>;
  try {
    s = approveWorkerAgent(
      st.db,
      who.worker_id,
      c.req.param("name") ?? "",
      req.digest,
      req.command_rev ?? null,
      stNow(st),
    );
  } catch (e) {
    if (isKind(e, "not_found")) throw ApiError.addressNotFound("agent");
    throw e;
  }
  if (s.rev !== before) notify(st.hub, signal(who.account_id));
  return c.json(view(st.db, s));
}

/** One plain line: what the machine says of why an agent is off. */
const OffReason = z
  .string()
  .trim()
  .min(1)
  .max(500)
  .regex(/^[^\r\n]*$/, "the reason is one line");

/**
 * `POST /v1/worker/agents/{name}/off` `{reason}`: the machine switched an
 * agent by API key off; the catalog shows it disabled, as after an owner edit.
 */
export async function off(c: Context, st: AppState): Promise<Response> {
  const who = workerCaller(c.req.raw.headers, st);
  await jsonBody(c, z.strictObject({ reason: OffReason }), BODY_MAX);
  live(st, who);
  const before = workerCatalog(st.db, who.worker_id).rev;
  let s: ReturnType<typeof disableWorkerAgent>;
  try {
    s = disableWorkerAgent(st.db, who.worker_id, c.req.param("name") ?? "", stNow(st));
  } catch (e) {
    if (isKind(e, "not_found")) throw ApiError.addressNotFound("agent");
    refused(e);
  }
  if (s.rev !== before) notify(st.hub, signal(who.account_id));
  return c.json(view(st.db, s));
}

/** The largest limits report: 32 agents, each with its Runs by project. */
export const LIMITS_BODY_MAX = 512 * 1024;

/**
 * `PUT /v1/agent-limits` (and `/v1/worker/agents/limits`): the machine's
 * latest limits report. A name outside its catalog refuses all of it.
 */
export async function putLimits(c: Context, st: AppState): Promise<Response> {
  const who = workerCaller(c.req.raw.headers, st);
  const report = await jsonBody(c, AgentLimitsReport, LIMITS_BODY_MAX);
  live(st, who);
  try {
    putAgentLimits(st.db, who.worker_id, report, stNow(st));
  } catch (e) {
    if (isKind(e, "not_found")) throw ApiError.addressNotFound("agent");
    throw e;
  }
  notify(st.hub, signal(who.account_id));
  return c.json({ ok: true });
}

/** The key a viewer knows another account's machine by. */
export function viewerKey(workerId: string): string {
  const hex = Buffer.from(hash(`hitmeup agent machine v1:${workerId}`)).toString("hex");
  return `v${hex.slice(0, 32)}`;
}

/** The live machines of other accounts that serve an active project where `who` is an active member. */
export function shared(db: ServerDb, projects: Projects, who: AccountCaller): Worker[] {
  const out: Worker[] = [];
  for (const m of listMemberships(db, who.account_id)) {
    const ip = resolveMember(db, projects, who.account_id, m.project_id);
    if (
      ip === null ||
      ip.project.state !== "active" ||
      ip.me.paused_at !== null ||
      ip.me.removed_at !== null
    )
      continue;
    for (const t of workerTeams(ip.db, null, null)) {
      const w = worker(db, t.worker_id);
      if (
        w === null ||
        w.revoked_at !== null ||
        w.account_id !== t.owner_account_id ||
        w.account_id === who.account_id
      ) {
        continue;
      }
      if (!out.some((o) => o.id === w.id)) out.push(w);
    }
  }
  return out;
}

/** The change counters of the machines `who` sees read only, by viewer key. */
export function sharedRevs(
  db: ServerDb,
  projects: Projects,
  who: AccountCaller,
): Map<string, number> {
  const out = new Map<string, number>();
  for (const w of shared(db, projects, who))
    out.set(viewerKey(w.id), workerCatalogRevs(db, w.account_id).get(w.id) ?? 0);
  return out;
}

function liveAccount(c: Context, st: AppState): AccountCaller {
  const who = accountCaller(c.req.raw.headers, st);
  if (!isLive(st, who)) throw ApiError.authInvalid();
  return who;
}

/** `GET /v1/me/agent-machines`. */
export function machines(c: Context, st: AppState): Response {
  const who = liveAccount(c, st);
  const items: Record<string, unknown>[] = [];
  for (const w of workersOf(st.db, who.account_id)) {
    if (w.revoked_at === null) items.push({ id: w.id, name: w.name, can_edit: true });
  }
  for (const w of shared(st.db, st.projects, who))
    items.push({ id: viewerKey(w.id), name: w.name, can_edit: false });
  return c.json({ items });
}

/** `GET /v1/me/agent-machines/{key}/agents`. */
export function agents(c: Context, st: AppState): Response {
  const who = liveAccount(c, st);
  const k = c.req.param("key") ?? "";
  const own = worker(st.db, k);
  let w: Worker;
  let canEdit: boolean;
  if (own !== null && own.account_id === who.account_id && own.revoked_at === null)
    [w, canEdit] = [own, true];
  else {
    const found = shared(st.db, st.projects, who).find((x) => viewerKey(x.id) === k);
    if (found === undefined) throw ApiError.addressNotFound("machine");
    [w, canEdit] = [found, false];
  }
  expireOverdue(st.db, st.hub, w.id, stNow(st));
  const v = view(st.db, workerCatalog(st.db, w.id));
  const limits = workerAgentLimits(st.db, w.id);
  for (const a of v.agents as { name: string; limits?: unknown }[]) {
    const l = limits.get(a.name);
    if (l !== undefined) a.limits = l;
  }
  // The viewer knows the machine by its key only.
  if (!canEdit) v.worker_id = k;
  v.can_edit = canEdit;
  return c.json(v);
}
