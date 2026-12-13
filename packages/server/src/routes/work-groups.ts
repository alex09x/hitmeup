/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Groups of Requests (no Rust counterpart; not the chat groups of `/groups`):
// - `GET /v1/projects/{p}/request-groups` and `…/request-groups/{g}`: the
//   groups with their Requests, the reason of each decision and the state
//   (any member reads);
// - `POST …/request-groups` `{batch?, groups: [{requests, reason}]}`: a
//   decision makes groups; each is `proposed` when the project requires
//   approval, else `approved`;
// - `POST …/request-groups/{g}/approve` `{if_rev?}`: a person approves a
//   proposed group;
// - `POST …/request-groups/{g}/release/retry` `{if_rev?}`: a person retries
//   the failed release of a group (the steps already recorded are kept);
// - `POST …/requests/{r}/group/move` `{to, reason?, if_rev?}` and
//   `POST …/requests/{r}/group/take-out` `{reason?, if_rev?}`.
// - `POST …/request-groups/{g}/resume` `{if_rev?, note?}`: a person resumes a
//   group that waits on its branch (the store decides from the Queue's last
//   measurement; the note goes to the group journal);
// - `GET …/release-train` (status), `POST …/release-train/now` (start the
//   train at once; refused when nothing waits or a train is open) and
//   `POST …/request-groups/{g}/urgent` `{urgent, if_rev?}` (the hotfix mark; a
//   marked group makes the train due at once): a person who owns or
//   administers the project or the lead agent.
// Only a person who owns or administers the project changes groups (the
// store checks it again in its transaction). A group in work refuses changes
// of its Requests (`work.move_refused`); a group over the project's maximum
// size is refused the same way.

import { ApiError, groups } from "@hitmeup/proto";
import { requestGroup, requestGroups } from "@hitmeup/store/src/project/request-groups.ts";
import {
  cancelGroupMerge,
  mergeGroups,
} from "@hitmeup/store/src/project/request-groups-combine.ts";
import { moveToGroup, takeOutOfGroup } from "@hitmeup/store/src/project/request-groups-move.ts";
import { retryRelease as retryGroupRelease } from "@hitmeup/store/src/project/request-groups-release.ts";
import { resumeGroup } from "@hitmeup/store/src/project/request-groups-resume.ts";
import { setGroupUrgent } from "@hitmeup/store/src/project/request-groups-train.ts";
import { startTrainNow } from "@hitmeup/store/src/project/request-groups-train-start.ts";
import { trainStatus as trainStatusOf } from "@hitmeup/store/src/project/request-groups-train-status.ts";
import { approveGroup, createGroups } from "@hitmeup/store/src/project/request-groups-write.ts";
import type { Context } from "hono";
import { jsonBody } from "../body.ts";
import { notify } from "../hub.ts";
import type { AppState } from "../state.ts";
import { chainView } from "../work/ask-view.ts";
import { inProjectAs } from "./reading.ts";

/** `GET /v1/projects/{p}/request-groups`. */
export function list(c: Context, st: AppState): Response {
  const db = inProjectAs(c, st).db;
  return c.json({
    items: requestGroups(db).map((g) => ({ ...g, chain: chainView(db, "group", g.id) })),
  });
}

/** `GET /v1/projects/{p}/request-groups/{g}`. */
export function get(c: Context, st: AppState): Response {
  const ip = inProjectAs(c, st);
  const key = c.req.param("g") ?? "";
  const g = requestGroup(ip.db, key);
  if (g === null) throw ApiError.addressNotFound(`group ${key}`);
  return c.json({ ...g, chain: chainView(ip.db, "group", g.id) });
}

/** `POST /v1/projects/{p}/request-groups`. */
export async function create(c: Context, st: AppState): Promise<Response> {
  const req = await jsonBody(c, groups.Decision);
  const ip = inProjectAs(c, st);
  const items = createGroups(ip.db, req.batch ?? null, req.groups, ip.me.id);
  notify(st.hub, ip.project.id);
  return c.json({ items }, 201);
}

/** `POST /v1/projects/{p}/request-groups/{g}/approve`. */
export async function approve(c: Context, st: AppState): Promise<Response> {
  const req = await jsonBody(c, groups.ApproveBody);
  const ip = inProjectAs(c, st);
  const g = approveGroup(ip.db, c.req.param("g") ?? "", req.if_rev ?? null, ip.me.id);
  notify(st.hub, ip.project.id);
  return c.json(g);
}

/** `POST /v1/projects/{p}/request-groups/{g}/release/retry`: a person retries a failed release. */
export async function retryRelease(c: Context, st: AppState): Promise<Response> {
  const req = await jsonBody(c, groups.RetryBody);
  const ip = inProjectAs(c, st);
  const g = retryGroupRelease(ip.db, c.req.param("g") ?? "", req.if_rev ?? null, ip.me.id);
  notify(st.hub, ip.project.id);
  return c.json(g);
}

/**
 * `POST /v1/projects/{p}/request-groups/{g}/resume` `{if_rev?, note?}`: a person resumes a waiting
 * group. The group view comes back with `pending`: true while the wait stands until the Queue's
 * new measurement.
 */
export async function resume(c: Context, st: AppState): Promise<Response> {
  const req = await jsonBody(c, groups.ResumeBody);
  const ip = inProjectAs(c, st);
  const r = resumeGroup(
    ip.db,
    c.req.param("g") ?? "",
    req.if_rev ?? null,
    req.note ?? null,
    ip.me.id,
  );
  notify(st.hub, ip.project.id);
  return c.json({ ...r.group, pending: r.pending });
}

/** `GET /v1/projects/{p}/release-train`: the waiting groups, the due time, the open train (any member reads). */
export function trainStatus(c: Context, st: AppState): Response {
  return c.json(trainStatusOf(inProjectAs(c, st).db));
}

/** `POST /v1/projects/{p}/release-train/now`: a person who administers the project or the lead agent starts the train. */
export function releaseNow(c: Context, st: AppState): Response {
  const ip = inProjectAs(c, st);
  const train = startTrainNow(ip.db, ip.me.id);
  notify(st.hub, ip.project.id);
  return c.json(train, 201);
}

/** `POST /v1/projects/{p}/request-groups/{g}/urgent` `{urgent, if_rev?}`: set or clear the hotfix mark. */
export async function urgent(c: Context, st: AppState): Promise<Response> {
  const req = await jsonBody(c, groups.UrgentBody);
  const ip = inProjectAs(c, st);
  const g = setGroupUrgent(ip.db, c.req.param("g") ?? "", req.urgent, req.if_rev ?? null, ip.me.id);
  notify(st.hub, ip.project.id);
  return c.json(g);
}

/** `POST /v1/projects/{p}/requests/{r}/group/move`. */
export async function move(c: Context, st: AppState): Promise<Response> {
  const req = await jsonBody(c, groups.MoveBody);
  const ip = inProjectAs(c, st);
  const g = moveToGroup(
    ip.db,
    c.req.param("r") ?? "",
    req.to,
    req.reason ?? null,
    req.if_rev ?? null,
    ip.me.id,
  );
  notify(st.hub, ip.project.id);
  return c.json(g);
}

/** `POST /v1/projects/{p}/request-groups/{g}/merge`. */
export async function merge(c: Context, st: AppState): Promise<Response> {
  const req = await jsonBody(c, groups.MergeBody);
  const ip = inProjectAs(c, st);
  const result = mergeGroups(ip.db, c.req.param("g") ?? "", req.to, ip.me.id);
  notify(st.hub, ip.project.id);
  return c.json(result, result.status === "pending" ? 202 : 200);
}

/** `POST /v1/projects/{p}/request-groups/{g}/merge/cancel`. */
export async function cancelMerge(c: Context, st: AppState): Promise<Response> {
  const ip = inProjectAs(c, st);
  const result = cancelGroupMerge(ip.db, c.req.param("g") ?? "", ip.me.id);
  notify(st.hub, ip.project.id);
  return c.json(result);
}

/** `POST /v1/projects/{p}/requests/{r}/group/take-out`. */
export async function takeOut(c: Context, st: AppState): Promise<Response> {
  const req = await jsonBody(c, groups.TakeOutBody);
  const ip = inProjectAs(c, st);
  const g = takeOutOfGroup(
    ip.db,
    c.req.param("r") ?? "",
    req.reason ?? null,
    req.if_rev ?? null,
    ip.me.id,
  );
  notify(st.hub, ip.project.id);
  return c.json(g);
}
