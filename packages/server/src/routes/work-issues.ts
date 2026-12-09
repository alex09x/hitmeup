/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Requests that come from GitHub issues (no Rust counterpart):
// - `POST /v1/projects/{p}/repos/{name}/issues`: the worker (the machine that
//   has the gh login, so a person who owns or administers the project) hands
//   in one issue; one issue is one Request, however often it is handed in;
// - `POST …/requests/{r}/approve` and `…/reject`: a person who owns or
//   administers the project settles a Request of an external author that
//   waits. `if_rev` is the revision check of other moves; `note` is optional.

import { ApiError, ApproveBody, ulid } from "@hitmeup/proto";
import { intakeBatches } from "@hitmeup/store/src/project/intake-batches.ts";
import {
  workApproveRequest,
  workerTeamGroup,
  workRejectRequest,
  workRequestFromIssue,
} from "@hitmeup/store/src/project/work-issues.ts";
import { workRepo } from "@hitmeup/store/src/project/work-setup.ts";
import type { Context } from "hono";
import { z } from "zod";
import { jsonBody } from "../body.ts";
import { invalid } from "../errors.ts";
import { notify } from "../hub.ts";
import { groupChat } from "../messaging/chat.ts";
import type { InProject } from "../projects.ts";
import { type AppState, now as stNow } from "../state.ts";
import * as work from "../work/core.ts";
import { splitRequest } from "../work/split.ts";
import { title } from "../work/view.ts";
import { inProjectAs } from "./reading.ts";
import { codeFor, whole } from "./work-requests.ts";
import { admin, name } from "./work-setup.ts";

export const Issue = z.strictObject({
  /** The group its thread is in; when not given, the group of the repository's worker team, else `#all`. */
  chat: z.string().optional(),
  number: z.number().int().min(1),
  title: z.string(),
  text: z.string().default(""),
  url: z.string().min(1),
  author: z.string().min(1),
});

/** `POST /v1/projects/{p}/repos/{name}/issues`. */
export async function intake(c: Context, st: AppState): Promise<Response> {
  const req = await jsonBody(c, Issue);
  const n = name(c.req.param("name") ?? "", "name");
  const ip = inProjectAs(c, st);
  admin(ip);
  const [view, created] = submit(st, ip, n, req);
  return c.json(view, created ? 201 : 200);
}

/** `GET /v1/projects/{p}/issue-batches`: what each poll handed in, with the state of its Requests. */
export function batches(c: Context, st: AppState): Response {
  const ip = inProjectAs(c, st);
  admin(ip);
  return c.json({ items: intakeBatches(ip.db) });
}

/** Make the Request of one issue (or find it again) for an admin `ip`: its view, and whether it is new. */
export function submit(
  st: AppState,
  ip: InProject,
  n: string,
  req: z.infer<typeof Issue>,
  batchId: string | null = null,
): [ReturnType<typeof whole>, boolean] {
  if (workRepo(ip.db, n) === null) throw ApiError.addressNotFound(`repository ${n}`);
  if (req.chat !== undefined && !req.chat.startsWith("#")) {
    throw invalid("`chat` is a group: `#name`.");
  }
  // An explicit `chat` wins for a new Request; without one, the group of the repository's worker
  // team, else #all. The team is looked up either way: an issue handed in again moves to it.
  const team = workerTeamGroup(ip.db, n);
  const chat = groupChat(ip, req.chat ?? (team === null ? "#all" : `#${team.name}`));
  const [t, text] = splitRequest(req.title, req.text);
  const now = stNow(st);
  // The code is not made from the title: an agent reads the code before a person approves the Request.
  // It is `gh` and the issue number (gh2119), so the Tickets and the branch name show the issue;
  // codeFor adds a number when another binding's issue already has that code.
  const code = codeFor(ip, null, `gh${req.number}`);
  // Only the issue's number and author go in the line: what waits for approval stays unread.
  const said = `Request ${code}: issue #${req.number} by ${req.author}`;
  const post = work.line(ip, chat, null, said, st.msgLimits, now);
  const made = workRequestFromIssue(
    ip.db,
    {
      id: ulid(),
      code,
      title: t,
      text,
      chat_id: chat.id,
      binding: n,
      number: req.number,
      url: req.url,
      author: req.author,
    },
    work.by(ip, now),
    post,
    team?.id ?? null,
    batchId,
  );
  if (made.created) notify(st.hub, ip.project.id);
  return [whole(ip, made.request.id), made.created];
}

/** Settle the pending Request the route names; `approve` or reject it. */
async function settle(c: Context, st: AppState, approve: boolean): Promise<Response> {
  const req = await jsonBody(c, ApproveBody);
  const ip = inProjectAs(c, st);
  admin(ip);
  const now = stNow(st);
  const [r, chat] = work.request(ip, c.req.param("r") ?? "");
  const n =
    req.note === null || req.note === undefined
      ? ""
      : work.bounded(req.note, work.NOTE_MAX, "note", true);
  const verb = approve ? "approved" : "rejected";
  const body = `${r.code}: ${title(r.state)} ${verb}.${n === "" ? "" : ` ${n}`}`;
  const post = work.line(ip, chat, r.thread_id, body, st.msgLimits, now);
  // No revision named: decided on the one read just now.
  const rev = req.if_rev ?? r.rev;
  const move = approve ? workApproveRequest : workRejectRequest;
  const after = move(ip.db, r.id, rev, work.by(ip, now), post);
  notify(st.hub, ip.project.id);
  return c.json(whole(ip, after.id));
}

/** `POST /v1/projects/{p}/requests/{r}/approve`. */
export const approve = (c: Context, st: AppState): Promise<Response> => settle(c, st, true);

/** `POST /v1/projects/{p}/requests/{r}/reject`. */
export const reject = (c: Context, st: AppState): Promise<Response> => settle(c, st, false);
