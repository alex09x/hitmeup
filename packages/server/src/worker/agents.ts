/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The agent catalog of a machine, edited by the account that enrolled it
// (hitmeup-server worker_machine/agents.rs, agents/body.rs):
// - `GET /v1/me/workers/{id}/agents`: the catalog, its revision and the
//   approval of each command;
// - `POST …/agents`: a new agent, last in order; `PUT …/agents/{name}`:
//   replace one (a new `name` renames it); `DELETE …/agents/{name}?if_rev=N`;
// - `PATCH …/agents` `{if_rev, order?, concurrency?}`.
// Every change names the revision it was decided on. A new or changed
// command waits for approval on the machine. Each change tells the owner's
// open pages.

import {
  AgentModelShape as AgentModel,
  ApiError,
  ApiKey,
  type Catalog,
  Command,
  Concurrency,
  catalogError,
  catalogToWire,
  commandDigest,
  Effort,
  Protocol,
} from "@hitmeup/proto";
import { StoreError } from "@hitmeup/store";
import {
  approved,
  cloneCatalog,
  commandRev,
  putWorkerCatalog,
  type StoredCatalog,
  workerCatalog,
} from "@hitmeup/store/src/server/agent-catalog.ts";
import { agentChecks, expireAgentChecks } from "@hitmeup/store/src/server/agent-checks.ts";
import type { ServerDb } from "@hitmeup/store/src/server/index.ts";
import { worker } from "@hitmeup/store/src/server/workers.ts";
import type { Context } from "hono";
import { z } from "zod";
import { type AccountCaller, accountCaller, isLive } from "../auth.ts";
import { jsonBody } from "../body.ts";
import { invalid } from "../errors.ts";
import { type EventHub, notify } from "../hub.ts";
import { intParam } from "../routes/reading.ts";
import { rfc3339 } from "../secret.ts";
import { type AppState, now as stNow } from "../state.ts";
import { ofCatalog } from "./agent-check-view.ts";

type Json = Record<string, unknown>;

/** The largest catalog request: 32 agents of 128 models each. */
export const BODY_MAX = 1024 * 1024;

/** The hub signal of a change in any catalog of `account`'s machines, or in a check of their agents. */
export const signal = (account: string) => `agents/${account}`;

/** Expire the checks of `workerId` (all machines when null) nobody took or answered; how many machines changed. */
export function expireOverdue(
  db: ServerDb,
  hub: EventHub,
  workerId: string | null,
  now: number,
): number {
  const changed = expireAgentChecks(db, workerId, now);
  for (const id of changed) {
    const w = worker(db, id);
    if (w !== null) notify(hub, signal(w.account_id));
  }
  return changed.length;
}

/** The catalog without its checks. */
function bareView(s: StoredCatalog): Json {
  const wire = catalogToWire(s.catalog) as { agents: Json[]; concurrency: unknown };
  const agents = s.catalog.agents.map((a, i) => ({
    ...(wire.agents[i] as Json),
    digest: commandDigest(a.command, a.name),
    approval: approved(s, a) ? "approved" : "awaiting",
    // The revision its command was set at: the machine's approval names it.
    command_rev: commandRev(s, a.name),
  }));
  const v: Json = {
    worker_id: s.worker_id,
    rev: s.rev,
    agents,
    concurrency: wire.concurrency,
    updated_at: s.updated_at === null ? null : rfc3339(s.updated_at),
  };
  // What Jev reads of each effort, as the machine's migration brought it.
  if (Object.keys(s.catalog.effort_descriptions).length > 0)
    v.effort_descriptions = s.catalog.effort_descriptions;
  return v;
}

/** What the owner's page and the machine read. */
export const view = (db: ServerDb, s: StoredCatalog): Json => ({
  ...bareView(s),
  checks: ofCatalog(s, agentChecks(db, s.worker_id)),
});

const forbidden = () =>
  ApiError.scopeForbidden().withHint(
    "Only the account that enrolled this machine sees and edits its agents.",
  );

/** The caller is live and owns this live machine. */
export function owner(st: AppState, who: AccountCaller, workerId: string): void {
  if (!isLive(st, who)) throw ApiError.authInvalid();
  const w = worker(st.db, workerId);
  if (w === null || w.account_id !== who.account_id || w.revoked_at !== null) throw forbidden();
}

export const missing = (name: string) =>
  ApiError.addressNotFound("agent").withHint(
    `This machine has no agent \`${name}\`; read the catalog again.`,
  );

/** A store refusal of a catalog the route did not check itself. */
export function refused(e: unknown): never {
  if (e instanceof StoreError && e.detail.kind === "invalid") throw invalid(e.detail.message);
  throw e;
}

/** Apply `edit` to the catalog at revision `ifRev`, store and announce it. */
export function change(
  st: AppState,
  who: AccountCaller,
  workerId: string,
  ifRev: number,
  edit: (c: Catalog) => void,
): Json {
  const now = stNow(st);
  owner(st, who, workerId);
  const current = workerCatalog(st.db, workerId);
  if (current.rev !== ifRev) throw new StoreError({ kind: "stale", rev: current.rev });
  const next = cloneCatalog(current.catalog);
  edit(next);
  // Positions stay 0, 1, 2… in order, whatever was added or removed.
  next.agents.sort((a, b) => a.position - b.position);
  next.agents.forEach((a, i) => {
    a.position = i;
  });
  const bad = catalogError(next);
  if (bad !== undefined) throw invalid(bad);
  let saved: StoredCatalog;
  try {
    saved = putWorkerCatalog(st.db, who.account_id, workerId, ifRev, next, now);
  } catch (e) {
    refused(e);
  }
  notify(st.hub, signal(who.account_id));
  return view(st.db, saved);
}

const AgentBody = z.strictObject({
  if_rev: z.number().int(),
  name: z.string(),
  command: Command,
  protocol: Protocol.default("acp"),
  family: z.string(),
  description: z.string(),
  enabled: z.boolean(),
  weekly_threshold: z.number().nullish(),
  review_weekly_threshold: z.number().nullish(),
  fallback_model: z.string().nullish(),
  models: z.array(AgentModel).default(() => []),
  /** Left out: every effort is on. */
  efforts: z.array(Effort).default((): Effort[] => ["low", "medium", "high"]),
  api_key: ApiKey.nullish(),
});

function agentOf(b: z.infer<typeof AgentBody>): [number, Catalog["agents"][number]] {
  const a: Catalog["agents"][number] = {
    name: b.name,
    command: b.command,
    protocol: b.protocol,
    family: b.family,
    description: b.description,
    enabled: b.enabled,
    position: 0,
    models: b.models,
    efforts: b.efforts,
  };
  if (b.weekly_threshold !== undefined && b.weekly_threshold !== null)
    a.weekly_threshold = b.weekly_threshold;
  if (b.review_weekly_threshold != null) a.review_weekly_threshold = b.review_weekly_threshold;
  if (b.fallback_model !== undefined && b.fallback_model !== null)
    a.fallback_model = b.fallback_model;
  if (b.api_key !== undefined && b.api_key !== null) a.api_key = b.api_key;
  return [b.if_rev, a];
}

/** `GET /v1/me/workers/{id}/agents`. */
export function show(c: Context, st: AppState): Response {
  const who = accountCaller(c.req.raw.headers, st);
  const id = c.req.param("id") ?? "";
  owner(st, who, id);
  expireOverdue(st.db, st.hub, id, stNow(st));
  return c.json(view(st.db, workerCatalog(st.db, id)));
}

/** `POST /v1/me/workers/{id}/agents`. */
export async function create(c: Context, st: AppState): Promise<Response> {
  const who = accountCaller(c.req.raw.headers, st);
  const [ifRev, agent] = agentOf(await jsonBody(c, AgentBody, BODY_MAX));
  return c.json(
    change(st, who, c.req.param("id") ?? "", ifRev, (cat) => {
      if (cat.agents.some((a) => a.name === agent.name))
        throw invalid("This machine already has an agent of that name.");
      // Last in order; `change` numbers the positions again.
      agent.position = Number.MAX_SAFE_INTEGER;
      cat.agents.push(agent);
    }),
  );
}

/** `PUT /v1/me/workers/{id}/agents/{name}`. */
export async function update(c: Context, st: AppState): Promise<Response> {
  const who = accountCaller(c.req.raw.headers, st);
  const body = await jsonBody(c, AgentBody, BODY_MAX);
  const [ifRev, agent] = agentOf(body);
  const name = c.req.param("name") ?? "";
  return c.json(
    change(st, who, c.req.param("id") ?? "", ifRev, (cat) => {
      const i = cat.agents.findIndex((a) => a.name === name);
      const old = cat.agents[i];
      if (old === undefined) throw missing(name);
      if (agent.name !== name && cat.agents.some((a) => a.name === agent.name)) {
        throw invalid("This machine already has an agent of that name.");
      }
      agent.position = old.position;
      // Left out keeps the stored setting; an explicit null removes it.
      if (body.api_key === undefined && old.api_key !== undefined) agent.api_key = old.api_key;
      // A renamed agent keeps its own limit of parallel Runs.
      const per = cat.concurrency.per_agent;
      if (name in per) {
        const n = per[name] as number;
        delete per[name];
        per[agent.name] = n;
      }
      cat.agents[i] = agent;
    }),
  );
}

/** `DELETE /v1/me/workers/{id}/agents/{name}?if_rev=N`. */
export function remove(c: Context, st: AppState): Response {
  const who = accountCaller(c.req.raw.headers, st);
  const ifRev = intParam(c.req.query("if_rev"));
  if (ifRev === null) throw invalid("Give `if_rev`.");
  const name = c.req.param("name") ?? "";
  return c.json(
    change(st, who, c.req.param("id") ?? "", ifRev, (cat) => {
      const before = cat.agents.length;
      cat.agents = cat.agents.filter((a) => a.name !== name);
      if (cat.agents.length === before) throw missing(name);
      delete cat.concurrency.per_agent[name];
    }),
  );
}

const Patch = z.strictObject({
  if_rev: z.number().int(),
  order: z.array(z.string()).nullish(),
  concurrency: Concurrency.nullish(),
});

/** `PATCH /v1/me/workers/{id}/agents`. */
export async function patch(c: Context, st: AppState): Promise<Response> {
  const who = accountCaller(c.req.raw.headers, st);
  const req = await jsonBody(c, Patch, BODY_MAX);
  const order = req.order ?? null;
  const limits = req.concurrency ?? null;
  if (order === null && limits === null) throw invalid("Send `order`, `concurrency` or both.");
  return c.json(
    change(st, who, c.req.param("id") ?? "", req.if_rev, (cat) => {
      if (order !== null) {
        const want = [...order].sort();
        const have = cat.agents.map((a) => a.name).sort();
        if (want.length !== have.length || want.some((n, i) => n !== have[i])) {
          throw invalid("`order` names every agent of the machine once.");
        }
        for (const a of cat.agents) a.position = order.indexOf(a.name);
      }
      if (limits !== null) cat.concurrency = limits;
    }),
  );
}
