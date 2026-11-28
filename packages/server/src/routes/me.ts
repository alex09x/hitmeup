/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The caller's account and devices (hitmeup-server routes/me.rs):
// `/v1/me`, `/v1/me/devices`.

import { ApiError } from "@hitmeup/proto";
import { listDevices, revokeDevice } from "@hitmeup/store/src/server/devices.ts";
import { listMemberships, listProjects } from "@hitmeup/store/src/server/projects.ts";
import type { Context } from "hono";
import { caller } from "../auth.ts";
import { credentialsChanged } from "../hub.ts";
import { type AppState, now } from "../state.ts";
import { accountView, deviceView, type ProjectView } from "../views.ts";

/** `GET /v1/me`: who am I. */
export function me(c: Context, st: AppState): Response {
  const who = caller(c, st);
  const names = listProjects(st.db);
  const projects: ProjectView[] = listMemberships(st.db, who.account.id).flatMap((m) => {
    const p = names.find((n) => n.id === m.project_id);
    return p === undefined ? [] : [{ id: p.id, name: p.name, principal_id: m.principal_id }];
  });
  return c.json({
    account: accountView(who.account),
    device: deviceView(who.device, who.device.id),
    projects,
  });
}

/** `GET /v1/me/devices`: the caller's devices that are not revoked, oldest first. */
export function devices(c: Context, st: AppState): Response {
  const who = caller(c, st);
  const items = listDevices(st.db, who.account.id)
    .filter((d) => d.revoked_at === null)
    .map((d) => deviceView(d, who.device.id));
  return c.json({ items });
}

/** `DELETE /v1/me/devices/{id}`: revoke one of the caller's devices; its token stops working at once. */
export function revoke(c: Context, st: AppState): Response {
  const who = caller(c, st);
  const id = c.req.param("id") ?? "";
  const own = listDevices(st.db, who.account.id).some((d) => d.id === id);
  // Other accounts' devices look the same as missing ones.
  if (!own) throw ApiError.addressNotFound(`device ${id}`);
  revokeDevice(st.db, id, now(st));
  // Open streams of that device close now.
  credentialsChanged(st.hub);
  return c.body(null, 204);
}
