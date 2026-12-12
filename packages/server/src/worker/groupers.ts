/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The grouper's routes for the machine (no Rust counterpart). The machine
// acts for its account, which must own or administer the project:
// - `GET /v1/worker/group-jobs`: every batch of those projects with Requests
//   waiting for grouping: each issue's title and text, the size limit, the
//   run time limit of the grouper role and the project's rules;
// - `POST /v1/worker/projects/{p}/batches/{b}/groups` `{groups: [{requests, reason}]}`:
//   the grouper's decision, Requests named by code. An answer that leaves out
//   or repeats a Request, or has a group over the size limit, is refused
//   (`work.move_refused`) and makes no group. An entry may carry `join: <code>`
//   of an open group (listed in the job as `open_groups`) with a reason;
// - `POST …/batches/{b}/groups/fallback` `{why, joins?}`: the attempts failed; each
//   waiting Request becomes a group of its own, the reason saying so, unless
//   `joins` ({request, group, reason}) puts it in an open group.

import { ApiError, groups } from "@hitmeup/proto";
import { read } from "@hitmeup/store/src/conn.ts";
import {
  batchesToGroup,
  decideBatch,
  groupAlone,
} from "@hitmeup/store/src/project/request-groups-decide.ts";
import { openGroupsTx } from "@hitmeup/store/src/project/request-groups-join.ts";
import { projectSettings } from "@hitmeup/store/src/project/settings.ts";
import { listMemberships } from "@hitmeup/store/src/server/projects.ts";
import type { Context } from "hono";
import { z } from "zod";
import { jsonBody } from "../body.ts";
import { notify } from "../hub.ts";
import { type InProject, isAdmin, resolveMember } from "../projects.ts";
import type { AppState } from "../state.ts";
import { rulesBlock } from "../work/rules.ts";
import { runLimit } from "../work/run-limit.ts";
import { workerCaller, workerLive } from "./auth.ts";

/** A project the machine's account administers, or the same refusal as for a project that is not there. */
export function adminOf(c: Context, st: AppState): InProject {
  const who = workerCaller(c.req.raw.headers, st);
  if (!workerLive(st, who)) throw ApiError.authInvalid();
  const ip = resolveMember(st.db, st.projects, who.account_id, c.req.param("p") ?? "");
  if (ip === null || ip.project.state !== "active" || !isAdmin(ip.me) || ip.me.paused_at !== null)
    throw ApiError.addressNotFound(`project ${c.req.param("p") ?? ""}`);
  return ip;
}

/** `GET /v1/worker/group-jobs`. */
export function jobs(c: Context, st: AppState): Response {
  const who = workerCaller(c.req.raw.headers, st);
  if (!workerLive(st, who)) throw ApiError.authInvalid();
  const items: Record<string, unknown>[] = [];
  for (const m of listMemberships(st.db, who.account_id)) {
    const ip = resolveMember(st.db, st.projects, who.account_id, m.project_id);
    if (ip === null || ip.project.state !== "active" || !isAdmin(ip.me) || ip.me.paused_at !== null)
      continue;
    const waiting = batchesToGroup(ip.db);
    if (waiting.length === 0) continue;
    const max = projectSettings(ip.db).group_max_issues;
    for (const b of waiting) {
      items.push({
        project: ip.project.name,
        project_id: ip.project.id,
        batch: b.batch,
        max_issues: max,
        open_groups: read(ip.db, openGroupsTx),
        ...runLimit(ip, "grouper"),
        issues: b.pending.map((p) => ({
          code: p.code,
          number: p.issue_number,
          title: p.title,
          text: p.text,
        })),
        ...rulesBlock(ip.db),
      });
    }
  }
  return c.json({ items });
}

const Answer = z.strictObject({
  groups: z.array(groups.GrouperGroup).min(1).max(groups.MAX_DECISION_GROUPS),
});

/** `POST /v1/worker/projects/{p}/batches/{b}/groups`. */
export async function decide(c: Context, st: AppState): Promise<Response> {
  const req = await jsonBody(c, Answer, 4 * 1024 * 1024);
  const ip = adminOf(c, st);
  const items = decideBatch(ip.db, c.req.param("b") ?? "", req.groups, ip.me.id);
  notify(st.hub, ip.project.id);
  return c.json({ items }, 201);
}

const Fallback = z.strictObject({
  why: z.string().max(1000),
  joins: z.array(groups.FallbackJoin).max(groups.MAX_DECISION_GROUPS).optional(),
});

/** `POST /v1/worker/projects/{p}/batches/{b}/groups/fallback`. */
export async function fallback(c: Context, st: AppState): Promise<Response> {
  const req = await jsonBody(c, Fallback, 8192);
  const ip = adminOf(c, st);
  const items = groupAlone(ip.db, c.req.param("b") ?? "", req.why, ip.me.id, req.joins);
  notify(st.hub, ip.project.id);
  return c.json({ items }, 201);
}
