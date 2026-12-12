/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The group merge Run, as the Queue device of the group's repository sees it
// (no Rust counterpart):
// - `POST …/queue/merges` `{repo}`: the finished merges of the repository's
//   groups, each a merge commit kept under its Run ref, for the Queue to land
//   on the group branch by fast-forward only;
// - `POST …/queue/merges/{code}/landing` `{repo, landing}`: landed, stale
//   (the branch moved: the Run is repeated, no attempt counted) or refused
//   (one failed attempt), each naming the merge commit it is about. A report
//   on a merge that is not ready with that commit changes nothing;
// - `POST …/queue/branches/{code}/conflict` `{repo, base, branch, paths}`: the
//   sync between landings found that the base does not merge into the made
//   branch: a merge Run is wanted (repeated reports change nothing).
// When a merge turns failed, the store keeps that the lead is to be told; the
// next call of any merge route (worker or Queue) posts the one line to the
// group's chat, addressed to the lead (the Coordinators who may work there).
// The line is the server's: the caller needs no seat in that chat. A reason the
// worker lane gave for not taking a merge, once it stood for the lead delay, is
// told the same way, once (request-groups-merge-refused.ts).

import { ApiError, GroupMergeLanding, GroupMergeReady, GroupSyncConflict } from "@hitmeup/proto";
import { groupLeads } from "@hitmeup/store/src/project/queue-group-conflict.ts";
import {
  mergeLanding,
  readyMerges,
  syncConflict,
} from "@hitmeup/store/src/project/request-groups-merge.ts";
import {
  refusalLine,
  refusalTells,
  refusalTold,
} from "@hitmeup/store/src/project/request-groups-merge-refused.ts";
import { mergeTells, mergeTold } from "@hitmeup/store/src/project/request-groups-merge-tell.ts";
import type { Post } from "@hitmeup/store/src/project/work.ts";
import type { Context } from "hono";
import { z } from "zod";
import { jsonBody } from "../body.ts";
import { notify } from "../hub.ts";
import { groupChat } from "../messaging/chat.ts";
import type { InProject } from "../projects.ts";
import { type AppState, now as stNow } from "../state.ts";
import * as work from "../work/core.ts";
import { mine } from "./work-queue-groups.ts";

/** Post `body` to chat `chatId`, waking the lead, through `told`; the hub hears of a written line. */
function toLead(
  ip: InProject,
  st: AppState,
  chatId: string,
  body: string,
  told: (post: Post, max: number) => string | null,
): void {
  const limits = st.msgLimits;
  try {
    const chat = groupChat(ip, chatId);
    const made = work.serverLine(ip, chat, null, body, limits, stNow(st));
    const leads = new Set(groupLeads(ip.db, chat.id));
    const post = {
      ...made,
      recipients: made.recipients.map((r) =>
        leads.has(r.principal_id) ? { ...r, attention: "wake" as const, reason: "role" } : r,
      ),
    };
    if (told(post, limits.bodyChars) !== null) notify(st.hub, ip.project.id);
  } catch (e) {
    // The chat is gone or changed under the call: the next call tries again; the card says it.
    if (!(e instanceof ApiError)) throw e;
  }
}

/**
 * Post the line of every failed merge of the project whose lead is still to
 * be told, and of every merge reason that stood for the lead delay; once each.
 */
export function tellLead(ip: InProject, st: AppState): void {
  for (const t of mergeTells(ip.db))
    toLead(ip, st, t.chat_id, `Group ${t.code}: ${t.note}`, (post, max) =>
      mergeTold(ip.db, t.code, post, max),
    );
  for (const t of refusalTells(ip.db))
    toLead(ip, st, t.chat_id, refusalLine(t), (post, max) =>
      refusalTold(ip.db, t.code, t.reason, post, max),
    );
}

const Repo = z.object({ repo: z.string() });
const Landing = z.object({ repo: z.string(), landing: GroupMergeLanding });

/** `POST /v1/projects/{p}/queue/merges`. */
export async function readyRoute(c: Context, st: AppState): Promise<Response> {
  const req = await jsonBody(c, Repo);
  const { ip, r } = mine(c, st, req.repo);
  tellLead(ip, st);
  const items = readyMerges(ip.db, r.name).flatMap((m) => {
    const { code, ...rest } = m;
    const v = GroupMergeReady.safeParse({ project: ip.project.name, group: code, ...rest });
    return v.success ? [v.data] : [];
  });
  return c.json({ repo: { name: r.name, url: r.url, base: r.base }, items });
}

/** `POST /v1/projects/{p}/queue/merges/{code}/landing`. */
export async function landingRoute(c: Context, st: AppState): Promise<Response> {
  const req = await jsonBody(c, Landing);
  const { ip, r } = mine(c, st, req.repo);
  const code = c.req.param("code") ?? "";
  const done = mergeLanding(ip.db, r.name, code, req.landing);
  if (done === null) throw ApiError.addressNotFound(`group ${code}`);
  if (done.applied) notify(st.hub, ip.project.id);
  tellLead(ip, st);
  return c.json({ code, applied: done.applied, state: done.state });
}

/** `POST /v1/projects/{p}/queue/branches/{code}/conflict`. */
export async function conflictRoute(c: Context, st: AppState): Promise<Response> {
  const req = await jsonBody(c, GroupSyncConflict);
  const { ip, r } = mine(c, st, req.repo);
  const code = c.req.param("code") ?? "";
  const conflict = { branch: req.branch, base: req.base, paths: req.paths };
  const done = syncConflict(ip.db, r.name, code, conflict);
  if (done === null) throw ApiError.addressNotFound(`group ${code} with a made branch`);
  if (done.applied) notify(st.hub, ip.project.id);
  tellLead(ip, st);
  return c.json({ code, applied: done.applied, state: done.state });
}
