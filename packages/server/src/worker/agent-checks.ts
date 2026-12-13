/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Connection checks of a machine's agents (hitmeup-server
// worker_machine/agents/checks.rs and check_machine.rs).
// The owner: `POST /v1/me/workers/{id}/agents/{name}/checks` `{digest}`,
// `GET …/checks/{check}`, `POST …/agents/{name}/models/apply` `{if_rev, check?}`.
// The machine: `POST /v1/worker/agent-checks/take`, `PUT /v1/worker/agent-checks/{id}`
// (a result), `POST /v1/worker/agents/{name}/found` `{digest, result}`.

import {
  ApiError,
  CheckRequest,
  CheckResultShape,
  checkResultError,
  commandDigest,
} from "@hitmeup/proto";
import { isKind, StoreError } from "@hitmeup/store";
import { agentOf, workerCatalog } from "@hitmeup/store/src/server/agent-catalog.ts";
import { isOpen } from "@hitmeup/store/src/server/agent-check-end.ts";
import { noteAgentCheck } from "@hitmeup/store/src/server/agent-check-note.ts";
import {
  agentCheck,
  agentChecks,
  createAgentCheck,
  finishAgentCheck,
  takeAgentCheck,
} from "@hitmeup/store/src/server/agent-checks.ts";
import type { Context } from "hono";
import { z } from "zod";
import { accountCaller } from "../auth.ts";
import { jsonBody } from "../body.ts";
import { invalid } from "../errors.ts";
import { notify } from "../hub.ts";
import { type AppState, now as stNow } from "../state.ts";
import { checkView } from "./agent-check-view.ts";
import {
  BODY_MAX,
  change,
  expireOverdue,
  missing,
  owner,
  refused,
  signal,
  view,
} from "./agents.ts";
import { live, workerCaller } from "./auth.ts";

const awaiting = (name: string) =>
  new ApiError(
    "agent.awaiting_approval",
    `The command of \`${name}\` is waiting for approval on the machine, so it is not checked.`,
  ).withHint("Allow the command once in the machine's terminal, then check again.");

const unknownCheck = () => ApiError.addressNotFound("check");

function resultOf(raw: unknown) {
  const r = CheckResultShape.parse(raw);
  const bad = checkResultError(r);
  if (bad !== undefined) throw invalid(bad);
  return r;
}

/** `POST /v1/me/workers/{id}/agents/{name}/checks`. */
export async function create(c: Context, st: AppState): Promise<Response> {
  const who = accountCaller(c.req.raw.headers, st);
  const req = await jsonBody(c, z.strictObject({ digest: z.string() }), BODY_MAX);
  const [workerId, name] = [c.req.param("id") ?? "", c.req.param("name") ?? ""];
  owner(st, who, workerId);
  const ask = CheckRequest.safeParse({ agent: name, digest: req.digest });
  if (!ask.success) throw invalid(ask.error.issues[0]?.message ?? "invalid check");
  let made: ReturnType<typeof createAgentCheck>;
  try {
    made = createAgentCheck(st.db, who.account_id, workerId, ask.data, stNow(st));
  } catch (e) {
    if (isKind(e, "not_found")) throw missing(name);
    refused(e);
  }
  if ("awaiting_approval" in made) throw awaiting(name);
  if ("open" in made) return c.json(checkView(made.open), 200);
  notify(st.hub, signal(who.account_id));
  return c.json(checkView(made.created), 201);
}

/** `GET /v1/me/workers/{id}/agents/{name}/checks/{check}`. */
export function one(c: Context, st: AppState): Response {
  const who = accountCaller(c.req.raw.headers, st);
  const workerId = c.req.param("id") ?? "";
  owner(st, who, workerId);
  expireOverdue(st.db, st.hub, workerId, stNow(st));
  const k = agentCheck(st.db, workerId, c.req.param("check") ?? "");
  if (k === null || k.agent !== c.req.param("name")) throw unknownCheck();
  return c.json(checkView(k));
}

/** `POST /v1/me/workers/{id}/agents/{name}/models/apply`. */
export async function apply(c: Context, st: AppState): Promise<Response> {
  const who = accountCaller(c.req.raw.headers, st);
  const req = await jsonBody(
    c,
    z.strictObject({ if_rev: z.number().int(), check: z.string().nullish() }),
    BODY_MAX,
  );
  const [workerId, name] = [c.req.param("id") ?? "", c.req.param("name") ?? ""];
  owner(st, who, workerId);
  const s = workerCatalog(st.db, workerId);
  if (s.rev !== req.if_rev) throw new StoreError({ kind: "stale", rev: s.rev });
  const agent = agentOf(s, name);
  if (agent === undefined) throw missing(name);
  const digest = commandDigest(agent.command, agent.name);
  const mine = agentChecks(st.db, workerId).filter((k) => k.agent === name);
  const named = req.check !== undefined && req.check !== null;
  const k = named
    ? mine.findLast((x) => x.id === req.check)
    : mine.findLast((x) => x.digest === digest && !isOpen(x));
  if (k === undefined) {
    throw named
      ? unknownCheck()
      : invalid("This agent has no finished check: check the connection first.");
  }
  if (k.digest !== digest)
    throw invalid("This check was made for another command of the agent: check again.");
  if (k.state !== "done" || k.result === null || !k.result.answered) {
    throw invalid("This check did not answer, so it found no models.");
  }
  const added: string[] = [];
  for (const m of k.result.models) {
    if (!agent.models.some((h) => h.id === m.id) && !added.includes(m.id)) added.push(m.id);
  }
  if (added.length === 0) return c.json({ ...view(st.db, s), added: [] });
  const v = change(st, who, workerId, req.if_rev, (cat) => {
    const a = cat.agents.find((x) => x.name === name);
    if (a === undefined) throw missing(name);
    for (const id of added) {
      if (!a.models.some((m) => m.id === id))
        a.models.push({ id, enabled: false, description: "", aliases: [], gone: false });
    }
  });
  return c.json({ ...v, added });
}

/** `POST /v1/worker/agents/{name}/found`. */
export async function found(c: Context, st: AppState): Promise<Response> {
  const who = workerCaller(c.req.raw.headers, st);
  const req = await jsonBody(
    c,
    z.strictObject({ digest: z.string(), result: z.unknown() }),
    BODY_MAX,
  );
  const result = resultOf(req.result);
  live(st, who);
  let noted: ReturnType<typeof noteAgentCheck>;
  try {
    noted = noteAgentCheck(
      st.db,
      who.worker_id,
      c.req.param("name") ?? "",
      req.digest,
      result,
      stNow(st),
    );
  } catch (e) {
    if (isKind(e, "not_found")) throw ApiError.addressNotFound("agent");
    refused(e);
  }
  if (noted.changed) notify(st.hub, signal(who.account_id));
  return c.json(checkView(noted.check));
}

/** `POST /v1/worker/agent-checks/take`. */
export function take(c: Context, st: AppState): Response {
  const who = workerCaller(c.req.raw.headers, st);
  live(st, who);
  let taken: ReturnType<typeof takeAgentCheck>;
  try {
    taken = takeAgentCheck(st.db, who.worker_id, stNow(st));
  } catch (e) {
    refused(e);
  }
  if (taken.changed) notify(st.hub, signal(who.account_id));
  if (taken.next === null) return c.body(null, 204);
  return c.json({ check: checkView(taken.next.check), agent: taken.next.agent });
}

const notRunning = (why: string) =>
  new ApiError("work.stale", why).withHint("Take the next check.");

/** `PUT /v1/worker/agent-checks/{id}`. */
export async function finish(c: Context, st: AppState): Promise<Response> {
  const who = workerCaller(c.req.raw.headers, st);
  const result = resultOf(await jsonBody(c, z.unknown(), BODY_MAX));
  live(st, who);
  let done: ReturnType<typeof finishAgentCheck>;
  try {
    done = finishAgentCheck(st.db, who.worker_id, c.req.param("id") ?? "", result, stNow(st));
  } catch (e) {
    refused(e);
  }
  if ("finished" in done) {
    notify(st.hub, signal(who.account_id));
    return c.json(checkView(done.finished));
  }
  if ("again" in done) return c.json(checkView(done.again));
  if ("missing" in done) throw unknownCheck();
  if ("not_open" in done) {
    throw notRunning(
      "This check is not running on this machine: it was not taken, it expired, or it ended with another result.",
    );
  }
  notify(st.hub, signal(who.account_id));
  throw notRunning("The agent's command changed while it was checked: the result is dropped.");
}
